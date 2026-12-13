import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { apply } from './index.mjs';
import * as intentMod from './intent.mjs';
import { auditIntentCommits, findUnexpectedDeletions } from './worktree.mjs';

const tempRoots = [];
test.after(() => {
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=tester', '-c', 'user.email=tester@example.com', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function createTempRepo(prefix) {
  const base = mkdtempSync(path.join(os.tmpdir(), `dsh-ar-rev-${prefix}-`));
  tempRoots.push(base);
  const repo = path.join(base, 'repo');
  const stateDir = path.join(base, 'state');
  const wtRoot = path.join(base, 'wt');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  writeFileSync(path.join(repo, 'src', 'shared.txt'), 'line1-initial\nline2-initial\n');
  writeFileSync(path.join(repo, 'src', 'protected.txt'), 'keep-me\n');
  writeFileSync(path.join(repo, 'src', 'obsolete.txt'), 'old-on-main\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return { base, repo, stateDir, wtRoot };
}

function commitAll(dir, msg) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

function formatJobId(seq, nowMs = Date.now(), suffix = null) {
  const d = new Date(nowMs + seq * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const hms = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${ymd}-${hms}-${suffix ?? `r${String(seq).padStart(5, '0')}`}`;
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

function createPluginHarness({
  repo,
  stateDir,
  wtRoot,
  sessionId,
  log,
  configOverrides = {},
  statusOverride = null,
  beforeStart,
  jobs = new Map(),
  loadPlugin = apply,
  seqBox = { value: 0 },
}) {
  const tools = new Map();
  const autoResolveStarts = [];
  const verifyStarts = [];
  const notifications = [];
  const disposers = [];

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
      'worktree_repo', 'worktree_base', 'verification_base', 'worktree_trusted_merge_refs', 'worktree_lock_all',
      'worktree_verify_owner', 'worktree_verify_slot', 'intent_id',
      'auto_resolve', 'auto_resolve_conflict_key', 'auto_resolve_kind', 'auto_resolve_attempt',
      'auto_resolve_target_branch', 'auto_resolve_source_job_id', 'auto_resolve_source_slot_id', 'auto_resolve_source_commit',
    ]) {
      if (routing[key]) listedCtx[key] = routing[key];
    }
    return { ...j, context: listedCtx };
  };

  const normalizeCompletedJob = (j) => {
    if ((j.execution_status ?? j.status) === 'completed' && !Number.isFinite(j.finished_at)) {
      j.finished_at = Math.max(Math.ceil(Date.now() / 1000), (j.started_at ?? 0) + 1);
    }
    return j;
  };

  const runner = async (_cfg, argv, opts = {}) => {
    const cmd = argv[0];
    if (cmd === 'start') {
      await beforeStart?.();
      const payload = JSON.parse(opts.stdin || '{}');
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd || repo);
      const seq = ++seqBox.value;
      const jobId = formatJobId(seq);
      const context = payload.context ?? {};
      const scope = Array.isArray(payload.scope) ? [...payload.scope] : [];
      for (let i = 0; i < argv.length - 1; i++) {
        if (argv[i] === '--scope') scope.push(argv[i + 1]);
      }
      const engineIdx = argv.indexOf('--engine');
      const engine = engineIdx >= 0 ? argv[engineIdx + 1] : (payload.engine ?? 'codex');
      const job = {
        job_id: jobId,
        cwd,
        log_dir: path.join(stateDir, 'logs', jobId),
        sandbox: context.write === false ? 'read-only' : 'workspace-write',
        engine,
        scope,
        scope_paths: scope.map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p))),
        files_changed: [],
        task_options: {
          engine,
          ...(payload.writable_roots ? { writable_roots: payload.writable_roots } : {}),
        },
        parent_job_id: context.continuation?.parent_job_id ?? context.routing?.parent_job_id ?? null,
        status: 'running',
        execution_status: 'running',
        verification_status: 'unreviewed',
        review_status: 'pending',
        report_status: 'valid',
        started_at: Math.floor(Date.now() / 1000) + seqBox.value,
        context,
        structured: {
          summary: 'done',
          criteria: (context.acceptance ?? ['c1']).map((c) => ({ criterion: c, status: 'met', evidence: 'verified evidence' })),
          files_changed: [],
          deviations: [],
          unresolved: [],
          blockers: [],
        },
        report: {
          summary: 'done',
          criteria: (context.acceptance ?? ['c1']).map((c) => ({ criterion: c, status: 'met', evidence: 'verified evidence' })),
          files_changed: [],
          deviations: [],
          unresolved: [],
          blockers: [],
        },
      };
      jobs.set(jobId, job);
      if (context.routing?.auto_resolve === true) autoResolveStarts.push(job);
      if (context.verification_of) verifyStarts.push(job);
      return { ...job, status: 'started', thread_id: `th-${jobId}` };
    }
    if (cmd === 'status' || cmd === 'wait') {
      const jobId = argv[1];
      if (typeof statusOverride === 'function') {
        const overridden = await statusOverride(jobId, jobs.get(jobId));
        if (overridden !== undefined) return overridden;
      }
      const found = jobs.get(jobId);
      if (!found) return { status: 'failed', error_kind: 'unknown_job', job_id: jobId };
      return { ...normalizeCompletedJob(found) };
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
      const verOfIdx = argv.indexOf('--verification-of');
      const verOfFilter = verOfIdx >= 0 ? argv[verOfIdx + 1] : null;
      const parentIdx = argv.indexOf('--parent-job');
      const list = [...jobs.values()].filter((j) =>
        (parentIdx < 0 || j.parent_job_id === argv[parentIdx + 1]) &&
        (!owner || j.context?.owner === owner) &&
        (!statusFilter || (j.execution_status ?? j.status) === statusFilter) &&
        (!verOfFilter || j.context?.verification_of === verOfFilter));
      return { status: 'completed', jobs: list.map((j) => toListedJob(normalizeCompletedJob(j))), total: list.length, next_offset: null, eof: true };
    }
    if (cmd === 'events') return { status: 'completed', events: [] };
    return { status: 'completed', jobs: [], total: 0, next_offset: null, eof: true };
  };

  const agent = {
    id: sessionId,
    status: 'idle',
    session: { header: { id: sessionId, cwd: repo }, log },
    followup: (msg) => notifications.push(msg),
  };
  const agentsMap = new Map([[sessionId, agent]]);

  const ctx = {
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard: () => () => {},
    },
    on: () => () => {},
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => d?.();
    },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: (name) => {
      if (name === 'sessions') return new Map([[sessionId, { header: { id: sessionId, cwd: repo } }]]);
      if (name === 'agents') return agentsMap;
      if (name === 'sessionController') {
        return {
          resolveAgent: async (id) => (agentsMap.has(id) ? { agent: agentsMap.get(id) } : { error: { code: 'session/not-found' } }),
        };
      }
      if (name === 'sessionQuery') return { readSession: async () => ({ events: log }) };
      if (name === 'settings') return {};
      if (name === 'connection') return { requestRejection: () => undefined };
      return undefined;
    },
  };

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = () => ({ unref: () => {} });
  globalThis.clearInterval = () => {};
  try {
    loadPlugin(ctx, {
      stateDir,
      workspaces: [repo],
      defaultEngine: 'codex',
      autoVerify: { mode: 'off', riskTier: false, riskTierSample: 0 },
      closeoutGuard: false,
      convergenceGuard: false,
      dispatchConsistency: false,
      taskBriefGuard: 'block',
      repeatFailureGuard: false,
      reviewEvidenceGuard: 'off',
      historicalGapReview: false,
      worktree: { repos: [repo], root: wtRoot, perJob: true },
      ...configOverrides,
    }, runner);
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

  const exec = { agent };
  const readJson = (name, fallback = {}) => {
    const f = path.join(stateDir, name);
    if (!existsSync(f)) return fallback;
    return JSON.parse(readFileSync(f, 'utf8'));
  };

  const runAndCompleteWrite = async ({ intent_id, task, scope, acceptance = ['改动已提交且验收通过'], must_verify }, mutateFn) => {
    const startRes = await tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      task,
      scope,
      acceptance,
      ...(must_verify ? { must_verify } : {}),
      ...(intent_id ? { intent_id } : {}),
    }, exec);
    const job = jobs.get(startRes.job_id);
    assert.ok(job, `job ${startRes.job_id} must exist`);
    await mutateFn({ job, cwd: job.cwd });
    job.worktree_commit = commitAll(job.cwd, `${job.job_id}: ${task}`);
    job.status = 'completed';
    job.execution_status = 'completed';
    job.finished_at = Math.max(Math.ceil(Date.now() / 1000), job.started_at + 1);
    const settleRes = await tools.get('codex_status').execute({ job_id: job.job_id, wait_seconds: 0 }, exec);
    return { jobId: job.job_id, job, startRes, settleRes };
  };

  const reviewJob = async (jobId, status = 'verified', notes = 'checked') => {
    const job = jobs.get(jobId);
    const criteria = (job?.context?.acceptance ?? ['ok']).map((criterion) => ({
      criterion,
      status: status === 'needs_changes' ? 'not_met' : 'met',
      evidence: notes,
    }));
    return tools.get('codex_review').execute({ job_id: jobId, status, notes, criteria }, exec);
  };

  return {
    tools,
    jobs,
    autoResolveStarts,
    verifyStarts,
    notifications,
    exec,
    runAndCompleteWrite,
    reviewJob,
    readAutoResolve: () => readJson('intent-autoresolve.json', { version: 1, entries: {} }),
    readJobWorktrees: () => readJson('job-worktrees.json', { slots: {} }),
    readIntentCommits: () => readJson('intent-commits.json', { repos: {} }),
    readMergeHealth: () => readJson('merge-health.json', { entries: {} }),
    writeJobWorktrees: (obj) => writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify(obj, null, 2)),
    dispose: () => { for (const d of disposers) { try { d(); } catch {} } },
  };
}

async function deliveryHarness(context, name, overrides = {}) {
  const quote = '实现并行任务X和任务Y';
  const options = { ...createTempRepo(name), sessionId: 'session-777bb111-case', log: [userEvent(quote)], seqBox: { value: 0 } };
  const harness = createPluginHarness({ ...options, ...overrides });
  context.after(harness.dispose);
  await harness.tools.get('codex_intent').execute({ action: 'open', quote, tag: '并行XY' }, harness.exec);
  const start = async (file, task, instance = harness) => {
    const result = await instance.tools.get('codex_run').execute({
      write: true, cwd: options.repo, intent_id: 'I1', task: `在 ${file} 实现任务 ${task}`, scope: [file], acceptance: [`任务 ${task} 生效`],
    }, instance.exec);
    return instance.jobs.get(result.job_id);
  };
  const settle = job => harness.tools.get('codex_status').execute({ job_id: job.job_id, wait_seconds: 0 }, harness.exec);
  return { options, harness, start, settle };
}

test('auto-resolve preserves an unstaged manual conflict draft in the source slot', context => checkSourceDraft(context, false));
test('2741 #6 auto-resolve preserves a manual edit saved immediately before source abort', context => checkSourceDraft(context, true));

async function checkSourceDraft(context, saveAtAbort) {
  const { harness, start, settle } = await deliveryHarness(context, 'manual');
  const file = 'src/shared.txt';
  const first = await start(file, 'X'), second = await start(file, 'Y');
  for (const [job, text] of [[first, 'X'], [second, 'Y']]) {
    writeFileSync(path.join(job.cwd, file), `${text}\nline2-initial\n`);
    job.worktree_commit = commitAll(job.cwd, `${job.job_id}: ${text}`);
    job.status = job.execution_status = 'completed';
    await settle(job);
  }
  const resolve = harness.autoResolveStarts[0];
  assert.ok(resolve);
  const draft = path.join(second.cwd, file);
  const manual = Buffer.from('manual draft\n');
  if (!saveAtAbort) writeFileSync(draft, manual);
  assert.match(git(second.cwd, 'status', '--porcelain'), /UU/);
  assert.throws(() => git(resolve.cwd, 'merge', '--no-edit', second.context.routing.worktree_branch));
  writeFileSync(path.join(resolve.cwd, file), 'X\nY\nline2-initial\n');
  resolve.worktree_commit = commitAll(resolve.cwd, `${resolve.job_id}: resolve`);
  resolve.status = resolve.execution_status = 'completed';
  const sourceSlot = () => Object.values(harness.readJobWorktrees().slots).find(slot => slot.path === second.cwd);
  const target = sourceSlot().intent_branch;
  let saved = !saveAtAbort;
  if (saveAtAbort) {
    const original = childProcess.execFile;
    const hook = context.mock.method(childProcess, 'execFile', (command, args, ...rest) => {
      if (!saved && args.includes(second.cwd) && args.includes('diff') && args.includes('--quiet') && args.includes('--no-ext-diff')) {
        const done = rest.pop();
        return original(command, args, ...rest, (error, ...outputs) => {
          if (!error) {
            writeFileSync(draft, manual);
            saved = true;
          }
          done(error, ...outputs);
        });
      }
      return original(command, args, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await settle(resolve);
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  } else {
    await settle(resolve);
  }
  assert.equal(git(second.cwd, 'merge-base', resolve.worktree_commit, target), resolve.worktree_commit);
  assert.equal(saved, true);
  assert.deepEqual(readFileSync(draft), manual);
  assert.match(git(second.cwd, 'status', '--porcelain'), /UU/);
  assert.notEqual(sourceSlot().status, 'idle');
}

test('auto-resolve retains both owners when a continued job conflicts', async context => {
  const { harness, start, settle } = await deliveryHarness(context, 'inherited-conflict');
  const file = 'src/shared.txt';
  const first = await start(file, 'X'), parent = await start(file, 'Y');
  const finish = async (job, text) => {
    writeFileSync(path.join(job.cwd, file), `${text}\nline2-initial\n`);
    job.worktree_commit = job.worktree_head = commitAll(job.cwd, job.job_id);
    job.status = job.execution_status = 'completed';
    await settle(job);
  };
  Object.assign(parent, { report_status: 'valid', out_of_scope: [], files_changed: [{ path: file, change: 'modified' }],
    worktree_delivery_paths: [] });
  parent.structured.criteria[0].status = parent.report.criteria[0].status = 'not_met';
  writeFileSync(path.join(parent.cwd, 'peer.txt'), 'untracked');
  writeFileSync(path.join(parent.cwd, file), 'Y0\nline2-initial\n');
  git(parent.cwd, 'add', '--', file);
  git(parent.cwd, 'commit', '-q', '-m', 'parent');
  parent.worktree_commit = parent.worktree_head = git(parent.cwd, 'rev-parse', 'HEAD').trim();
  parent.status = parent.execution_status = 'completed';
  await settle(parent);
  unlinkSync(path.join(parent.cwd, 'peer.txt'));
  const resumed = await harness.tools.get('codex_continue').execute({ job_id: parent.job_id, resolution: '补上遗漏的任务要求' }, harness.exec);
  const child = harness.jobs.get(resumed.job_id);
  assert.equal(child.cwd, parent.cwd);
  assert.equal(child.context.routing.worktree_base, parent.worktree_commit);
  await finish(first, 'X');
  await finish(child, 'Y');
  const resolve = harness.autoResolveStarts[0];
  assert.throws(() => git(resolve.cwd, 'merge', '--no-edit', child.context.routing.worktree_branch));
  await finish(resolve, 'X\nY');
  const { commits } = Object.values(harness.readIntentCommits().repos)[0];
  for (const job of [parent, child, resolve]) assert.equal(commits[job.worktree_commit].job_id, job.job_id);
});

test('timeout delivery paths never move incomplete ignored files, including during reconciliation', async context => {
  const { options, harness, start, settle } = await deliveryHarness(context, 'timeout');
  const file = 'src/result.json';
  writeFileSync(path.join(options.repo, '.gitignore'), `${file}\n`);
  commitAll(options.repo, 'ignore');
  const job = await start(file, 'X');
  writeFileSync(path.join(job.cwd, file), '{"incomplete":');
  Object.assign(job, { status: 'failed', execution_status: 'failed', error_kind: 'timeout',
    files_changed: [{ path: file, change: 'added' }], files_changed_total: 1,
    worktree_delivery_paths: [file], worktree_head: git(job.cwd, 'rev-parse', 'HEAD') });
  await settle(job);
  await harness.tools.get('codex_worktree').execute({ action: 'status' }, harness.exec);
  assert.equal(existsSync(path.join(options.repo, file)), false);
  assert.equal(readFileSync(path.join(job.cwd, file), 'utf8'), '{"incomplete":');
  assert.equal(Object.values(harness.readJobWorktrees().slots).find(slot => slot.path === job.cwd).status, 'retained');
});

test('reload never lends an unregistered start slot to a second writer', async context => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { options, harness, start } = await deliveryHarness(context, 'reload', {
    beforeStart() { entered.resolve(); return release.promise; },
  });
  const pending = start('src/one.txt', 'X');
  await entered.promise;
  const [slot] = Object.values(harness.readJobWorktrees().slots);
  assert.equal(slot.status, 'in_use');
  assert.equal(slot.job_id, null);
  harness.dispose();
  const current = createPluginHarness({ ...options, jobs: harness.jobs, loadPlugin: (await import('./index.mjs?reload-slot')).apply });
  context.after(current.dispose);
  let second, during;
  try {
    await current.tools.get('codex_worktree').execute({ action: 'status' }, current.exec);
    during = Object.values(current.readJobWorktrees().slots).find(item => item.path === slot.path);
    second = await start('src/two.txt', 'Y', current);
  } finally { release.resolve(); }
  const first = await pending;
  assert.equal(during.status, 'in_use');
  assert.notEqual(first.cwd, second.cwd);
  // 0.9.275: an unloaded instance no longer writes slot records, so the reloaded one registers the job on its next reconcile.
  assert.equal(Object.values(current.readJobWorktrees().slots).find(item => item.path === slot.path).job_id, null);
  await current.tools.get('codex_worktree').execute({ action: 'status' }, current.exec);
  const slots = Object.values(current.readJobWorktrees().slots);
  for (const job of [first, second]) {
    assert.equal(slots.find(item => item.path === job.cwd)?.job_id, job.job_id);
    assert.equal(git(job.cwd, 'symbolic-ref', '--short', 'HEAD'), job.context.routing.worktree_branch);
  }
});

// ============================================================================
// Review #1: Merge commit deletion bypass (Counterexamples A, B, C + positive)
// ============================================================================
test('review #1 (worktree): findUnexpectedDeletions blocks A (merge+rm main file & merge -s ours), B (orphan & forged branch), C (side-branch deletion), and allows normal main merge', async () => {
  const setup = (label) => {
    const { repo } = createTempRepo(label);
    const c0 = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', '-b', 'intent/t/I1');
    writeFileSync(path.join(repo, 'src', 'shared.txt'), 'from-intent\n');
    const intentBase = commitAll(repo, 'j1: edit shared');
    git(repo, 'checkout', '-q', 'main');
    writeFileSync(path.join(repo, 'src', 'shared.txt'), 'from-main\n');
    writeFileSync(path.join(repo, 'src', 'other_main.txt'), 'added-on-main\n');
    unlinkSync(path.join(repo, 'src', 'obsolete.txt'));
    const mainHead = commitAll(repo, 'main: edit shared, add other_main, rm obsolete');
    git(repo, 'checkout', '-q', '-b', 'job/t/ar', intentBase);
    return { repo, c0, intentBase, mainHead };
  };

  // Counterexample A1: git merge main + rm other_main.txt (added on main)
  {
    const { repo, mainHead } = setup('r1-a1');
    try { git(repo, 'merge', '--no-edit', 'main'); } catch {}
    writeFileSync(path.join(repo, 'src', 'shared.txt'), 'merged\n');
    unlinkSync(path.join(repo, 'src', 'other_main.txt'));
    const msha = commitAll(repo, 'ar1: merge main and drop other_main');
    const singleDel = await findUnexpectedDeletions(repo, 'intent/t/I1', 'job/t/ar', {
      worktreePath: repo, convPath: repo, cwd: repo, scope: ['src/shared.txt'], excludeRefs: [mainHead],
    });
    assert.deepEqual(singleDel, ['src/other_main.txt'], 'single-job mode must block deleting main-added file during merge');
    const jobsDel = await findUnexpectedDeletions(repo, 'main', 'job/t/ar', {
      worktreePath: repo, convPath: repo, cwd: repo,
      jobsById: new Map([
        ['j1', { scope: ['src/shared.txt'], cwd: repo, worktreePath: repo, convPath: repo }],
        ['ar1', { scope: ['src/shared.txt'], cwd: repo, worktreePath: repo, convPath: repo }],
      ]),
      commitAttribution: new Map([
        [git(repo, 'rev-parse', 'intent/t/I1'), { job_id: 'j1' }],
        [msha, { job_id: 'ar1' }],
      ]),
    });
    assert.deepEqual(jobsDel, ['src/other_main.txt'], 'jobsById mode must block deleting main-added file during merge');
  }

  // Counterexample A2: git merge -s ours main (drops other_main.txt)
  {
    const { repo, mainHead } = setup('r1-a2');
    git(repo, 'merge', '-s', 'ours', '--no-edit', 'main');
    const singleDel = await findUnexpectedDeletions(repo, 'intent/t/I1', 'job/t/ar', {
      worktreePath: repo, convPath: repo, cwd: repo, scope: ['src/shared.txt'], excludeRefs: [mainHead],
    });
    assert.deepEqual(singleDel, ['src/other_main.txt'], 'merge -s ours must be caught by merge-tree baseline diff');
  }

  // Counterexample B1: forged orphan commit merged to drop protected.txt
  {
    const { repo, mainHead } = setup('r1-b1');
    git(repo, 'checkout', '--orphan', 'forged-orphan');
    git(repo, 'rm', '-rf', '-q', '.');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'shared.txt'), 'orphan\n');
    commitAll(repo, 'forged orphan');
    git(repo, 'checkout', '-q', 'job/t/ar');
    try { git(repo, 'merge', '--allow-unrelated-histories', '--no-edit', 'forged-orphan'); } catch {}
    writeFileSync(path.join(repo, 'src', 'shared.txt'), 'resolved\n');
    if (existsSync(path.join(repo, 'src', 'protected.txt'))) unlinkSync(path.join(repo, 'src', 'protected.txt'));
    commitAll(repo, 'ar1: merge orphan dropping protected');
    const singleDel = await findUnexpectedDeletions(repo, 'intent/t/I1', 'job/t/ar', {
      worktreePath: repo, convPath: repo, cwd: repo, scope: ['src/shared.txt'], excludeRefs: [mainHead],
    });
    assert.ok(singleDel.includes('src/protected.txt'), `orphan merge dropping protected.txt must be blocked, got ${JSON.stringify(singleDel)}`);
  }

  // Counterexample B2 & C: forged side branch from earlier ancestor deleting protected.txt, merged into job branch
  {
    const { repo, c0, mainHead } = setup('r1-b2-c');
    git(repo, 'checkout', '-q', '-b', 'forged-side', c0);
    unlinkSync(path.join(repo, 'src', 'protected.txt'));
    commitAll(repo, 'forged side deletes protected');
    git(repo, 'checkout', '-q', 'job/t/ar');
    git(repo, 'merge', '--no-ff', '--no-edit', 'forged-side');
    const delWithTrusted = await findUnexpectedDeletions(repo, 'intent/t/I1', 'job/t/ar', {
      worktreePath: repo, convPath: repo, cwd: repo, scope: ['src/shared.txt'], excludeRefs: [mainHead],
    });
    assert.ok(delWithTrusted.includes('src/protected.txt'), `untrusted side branch deletion must be blocked: ${JSON.stringify(delWithTrusted)}`);
    // Legacy conv path (no excludeRefs)
    const delLegacy = await findUnexpectedDeletions(repo, 'intent/t/I1', 'job/t/ar', {
      worktreePath: repo, convPath: repo, cwd: repo, scope: ['src/shared.txt'],
    });
    assert.ok(delLegacy.includes('src/protected.txt'), `legacy conv path without excludeRefs must block side-branch deletion: ${JSON.stringify(delLegacy)}`);
  }

  // Positive control: normal merge of main carrying main's obsolete.txt deletion and keeping other_main.txt
  {
    const { repo, mainHead } = setup('r1-ok');
    try { git(repo, 'merge', '--no-edit', 'main'); } catch {}
    writeFileSync(path.join(repo, 'src', 'shared.txt'), 'from-main\nfrom-intent\n');
    commitAll(repo, 'ar1: clean conflict resolve');
    const singleDel = await findUnexpectedDeletions(repo, 'intent/t/I1', 'job/t/ar', {
      worktreePath: repo, convPath: repo, cwd: repo, scope: ['src/shared.txt'], excludeRefs: [mainHead],
    });
    assert.deepEqual(singleDel, [], 'legitimate main merge carrying main deletion must pass');
  }
});

// ============================================================================
// Review #2: Attempt 2 verification_base anchoring & auditIntentCommits superseding check
// ============================================================================
test('review #2: attempt 2 anchors verification_base to pre-attempt-1 baseline, verification prompt covers cumulative diff, and auditIntentCommits checks baseline (incl. non-FF conductor merge)', async () => {
  // Part A: End-to-end verification_base propagation + verification prompt cumulative diff range
  const { repo, stateDir, wtRoot } = createTempRepo('r2-e2e');
  const sessionId = 'session-rev2-e2e';
  const log = [userEvent('目的A改共享文件，目的B也改共享文件')];
  const h = createPluginHarness({
    repo, stateDir, wtRoot, sessionId, log,
    configOverrides: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 } },
  });
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B也改共享文件', tag: 'B改共享' }, h.exec);

  const jobA = await h.runAndCompleteWrite(
    { intent_id: 'I1', task: 'A 修改 src/shared.txt', scope: ['src/shared.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-A\nline2-initial\n'),
  );
  const jobB = await h.runAndCompleteWrite(
    { intent_id: 'I2', task: 'B 修改 src/shared.txt', scope: ['src/shared.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-B\nline2-initial\n'),
  );
  await h.reviewJob(jobA.jobId, 'verified', 'A ok');
  await h.reviewJob(jobB.jobId, 'verified', 'B ok');

  assert.equal(h.autoResolveStarts.length, 1);
  const ar1 = h.autoResolveStarts[0];
  const ar1Base = ar1.context.routing.worktree_base;
  assert.ok(ar1Base, 'ar1 must have worktree_base');

  // ar1 resolves conflict AND sneaks an out-of-scope edit to src/protected.txt
  try { git(ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(ar1.cwd, 'src', 'shared.txt'), 'bad-ar1\nline2-initial\n');
  writeFileSync(path.join(ar1.cwd, 'src', 'protected.txt'), 'sneaky-out-of-scope-edit\n');
  ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: ar1 with out-of-scope edit`);
  ar1.status = 'completed';
  ar1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);
  await h.reviewJob(ar1.job_id, 'needs_changes', 'ar1 私自改动了 src/protected.txt');

  assert.equal(h.autoResolveStarts.length, 2);
  const ar2 = h.autoResolveStarts[1];
  assert.equal(ar2.context.routing.verification_base, ar1Base, 'ar2 routing.verification_base must anchor to ar1 worktree_base');

  // Complete ar2 -> autoVerify dispatches verification for ar2 with cumulative git diff ar1Base..ar2Commit
  writeFileSync(path.join(ar2.cwd, 'src', 'shared.txt'), 'from-A\nfrom-B\nline2-initial\n');
  writeFileSync(path.join(ar2.cwd, 'src', 'protected.txt'), 'keep-me\n');
  ar2.worktree_commit = commitAll(ar2.cwd, `${ar2.job_id}: ar2 fix and revert out-of-scope`);
  ar2.status = 'completed';
  ar2.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: ar2.job_id, wait_seconds: 0 }, h.exec);

  const ar2Verify = h.verifyStarts.find((v) => v.context.verification_of === ar2.job_id);
  assert.ok(ar2Verify, 'ar2 must have an auto-dispatched verification job');
  assert.match(
    ar2Verify.context.task,
    new RegExp(`${ar1Base}\\.\\.${ar2.worktree_commit}`),
    `ar2 verification prompt must cover cumulative range ${ar1Base}..${ar2.worktree_commit}`,
  );
  h.dispose();

  // Part B: auditIntentCommits unit test — rejects superseding when verification_base is too late, and covers non-FF conductor merge ("合并任务 ar1")
  const { repo: uRepo } = createTempRepo('r2-unit');
  git(uRepo, 'checkout', '-q', '-b', 'intent/u/I1');
  writeFileSync(path.join(uRepo, 'src', 'shared.txt'), 'j1\n');
  const baseBeforeAr1 = commitAll(uRepo, 'j1: base edit');

  // Create ar1 branch from baseBeforeAr1 (modifying shared.txt + out-of-scope protected.txt)
  git(uRepo, 'checkout', '-q', '-b', 'job/u/ar1', baseBeforeAr1);
  writeFileSync(path.join(uRepo, 'src', 'shared.txt'), 'ar1\n');
  writeFileSync(path.join(uRepo, 'src', 'protected.txt'), 'sneaky\n');
  const ar1Commit = commitAll(uRepo, 'ar1: sneaky edit');

  // Advance intent/u/I1 with another verified job jOther so merging ar1 creates a non-FF conductor merge commit "合并任务 ar1"
  git(uRepo, 'checkout', '-q', 'intent/u/I1');
  writeFileSync(path.join(uRepo, 'src', 'other.txt'), 'other\n');
  const jOtherCommit = commitAll(uRepo, 'jOther: unrelated edit');
  git(uRepo, 'merge', '--no-ff', '-m', '合并任务 ar1（job/u/ar1 -> intent/u/I1）', 'job/u/ar1');
  const conductorMergeSha = git(uRepo, 'rev-parse', 'HEAD');

  // ar2 starts from conductorMergeSha and edits only shared.txt (leaving sneaky edit unverified if verification_base === conductorMergeSha!)
  writeFileSync(path.join(uRepo, 'src', 'shared.txt'), 'ar2\n');
  const ar2Commit = commitAll(uRepo, 'ar2: edit shared only');

  const commitAttribution = new Map([
    [baseBeforeAr1, { job_id: 'j1', intent_id: 'I1' }],
    [jOtherCommit, { job_id: 'jOther', intent_id: 'I1' }],
    [ar1Commit, { job_id: 'ar1', intent_id: 'I1' }],
    [ar2Commit, { job_id: 'ar2', intent_id: 'I1' }],
  ]);

  // Without anchored verification_base (ar2 only verified conductorMergeSha..ar2Commit): MUST REJECT both ar1Commit and conductorMergeSha!
  const badJobs = new Map([
    ['j1', { status: 'completed', verification_status: 'verified', write: true, intent_id: 'I1' }],
    ['jOther', { status: 'completed', verification_status: 'verified', write: true, intent_id: 'I1' }],
    ['ar1', {
      status: 'completed', verification_status: 'needs_changes', write: true, auto_resolve: true,
      worktree_commit: ar1Commit, worktree_base: baseBeforeAr1, superseded_by: 'ar2', superseded_by_commit: ar2Commit, intent_id: 'I1',
    }],
    ['ar2', {
      status: 'completed', verification_status: 'verified', write: true, auto_resolve: true,
      worktree_commit: ar2Commit, worktree_base: conductorMergeSha, intent_id: 'I1',
    }],
  ]);
  const badAudit = await auditIntentCommits(uRepo, 'main', 'intent/u/I1', { jobsById: badJobs, commitAttribution, allowedIntents: ['I1'] });
  assert.equal(badAudit.ok, false, 'auditIntentCommits must reject ar2 superseding ar1 when verification_base is later than ar1 parent');
  assert.ok(badAudit.unverified.some((u) => u.sha === ar1Commit), 'ar1Commit must be flagged unverified');
  assert.ok(badAudit.unverified.some((u) => u.sha === conductorMergeSha), 'non-FF conductor merge commit for ar1 must also be flagged unverified');

  // With anchored verification_base === baseBeforeAr1 (covers ar1 and conductor merge): MUST PASS!
  const goodJobs = new Map(badJobs);
  goodJobs.set('ar2', {
    status: 'completed', verification_status: 'verified', write: true, auto_resolve: true,
    worktree_commit: ar2Commit, worktree_base: conductorMergeSha, verification_base: baseBeforeAr1, intent_id: 'I1',
  });
  const goodAudit = await auditIntentCommits(uRepo, 'main', 'intent/u/I1', { jobsById: goodJobs, commitAttribution, allowedIntents: ['I1'] });
  assert.equal(goodAudit.ok, true, `auditIntentCommits must pass when verification_base anchors before ar1 (including non-FF conductor merge), got: ${goodAudit.message}`);
});

// ============================================================================
// Review #3: Slot persistence of auto_resolve_source_* + retryBlockedMerges + fail-closed
// ============================================================================
test('review #3: retryBlockedMerges preserves j2 attribution and the conflict slot, and missing metadata fails closed', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('r3-slot-meta');
  const sessionId = 'session-rev3-meta';
  const log = [userEvent('实现并行任务X和任务Y')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '实现并行任务X和任务Y', tag: '并行XY' }, h.exec);

  const s1 = await h.tools.get('codex_run').execute({ write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现并行任务 X', scope: ['src/shared.txt'], acceptance: ['任务 X 改动生效'] }, h.exec);
  const s2 = await h.tools.get('codex_run').execute({ write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现并行任务 Y', scope: ['src/shared.txt'], acceptance: ['任务 Y 改动生效'] }, h.exec);
  const j1 = h.jobs.get(s1.job_id);
  const j2 = h.jobs.get(s2.job_id);

  writeFileSync(path.join(j1.cwd, 'src', 'shared.txt'), 'X\nline2-initial\n');
  j1.worktree_commit = commitAll(j1.cwd, `${j1.job_id}: X`);
  j1.status = 'completed'; j1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);

  writeFileSync(path.join(j2.cwd, 'src', 'shared.txt'), 'Y\nline2-initial\n');
  j2.worktree_commit = commitAll(j2.cwd, `${j2.job_id}: Y`);
  j2.status = 'completed'; j2.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j2.job_id, wait_seconds: 0 }, h.exec);

  assert.equal(h.autoResolveStarts.length, 1);
  const ar1 = h.autoResolveStarts[0];

  // Verify acquirePerJobSlot persisted auto_resolve_source_* onto ar1's slot
  const slotsBefore = h.readJobWorktrees();
  const arSlotEntry = Object.entries(slotsBefore.slots).find(([, s]) => s.job_id === ar1.job_id);
  assert.ok(arSlotEntry, 'ar1 slot must exist');
  const [arSlotKey, arSlot] = arSlotEntry;
  assert.equal(arSlot.auto_resolve_source_job_id, j2.job_id, 'slot must persist auto_resolve_source_job_id');
  assert.equal(arSlot.auto_resolve_source_commit, j2.worktree_commit, 'slot must persist auto_resolve_source_commit');
  assert.ok(arSlot.auto_resolve_source_slot_id, 'slot must persist auto_resolve_source_slot_id');

  // Resolve conflict in ar1's worktree, then put ar1's slot into merge_blocked (so retryBlockedMerges calls mergeSlotToTarget(cur) WITHOUT jobValue!)
  try { git(ar1.cwd, 'merge', '--no-edit', j2.context.routing.worktree_branch); } catch {}
  writeFileSync(path.join(ar1.cwd, 'src', 'shared.txt'), 'X\nY\nline2-initial\n');
  const ar1Commit = commitAll(ar1.cwd, `${ar1.job_id}: resolve XY`);
  ar1.worktree_commit = ar1Commit;
  slotsBefore.slots[arSlotKey] = {
    ...arSlot,
    status: 'merge_blocked',
    commit: ar1Commit,
    retained_reason: 'ref_update_failed',
  };
  h.writeJobWorktrees(slotsBefore);

  // Run an unrelated job j3 on I1 whose settleJobWorktree triggers retryBlockedMerges(cur.repo, cur.conv_branch, intentBranch)
  await h.runAndCompleteWrite(
    { intent_id: 'I1', task: '新增独立文件 src/independent.txt', scope: ['src/independent.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'independent.txt'), 'indep\n'),
  );

  // Check attribution: j2.worktree_commit MUST be attributed to j2.job_id, NOT ar1.job_id!
  const commitsStore = h.readIntentCommits();
  const allAttr = Object.values(commitsStore.repos || {}).flatMap((r) => Object.entries(r.commits || {}));
  const j2Attr = allAttr.find(([sha]) => sha === j2.worktree_commit);
  assert.ok(j2Attr, 'j2.worktree_commit must be recorded in intent-commits.json');
  assert.equal(j2Attr[1].job_id, j2.job_id, `j2 commit must be attributed to ${j2.job_id}, not ${j2Attr[1].job_id}`);

  const slotsAfter = Object.values(h.readJobWorktrees().slots);
  assert.equal(slotsAfter.find(slot => slot.job_id === j2.job_id)?.retained_reason, 'merged_conflict');

  // Fail-closed test: a merge_blocked job_to_intent auto-resolve slot missing source metadata must NOT merge!
  const s4 = await h.tools.get('codex_run').execute({ write: true, cwd: repo, intent_id: 'I1', task: '准备缺失元数据 fail-closed 测试提交', scope: ['src/missing.txt'], acceptance: ['测试文件已提交'] }, h.exec);
  const j4 = h.jobs.get(s4.job_id);
  writeFileSync(path.join(j4.cwd, 'src', 'missing.txt'), 'm\n');
  const j4Commit = commitAll(j4.cwd, `${j4.job_id}: missing meta`);
  const rawSlots = h.readJobWorktrees();
  const j4Key = Object.keys(rawSlots.slots).find((k) => rawSlots.slots[k].job_id === j4.job_id);
  rawSlots.slots[j4Key] = {
    ...rawSlots.slots[j4Key],
    status: 'merge_blocked',
    commit: j4Commit,
    auto_resolve: true,
    auto_resolve_kind: 'job_to_intent',
    auto_resolve_source_job_id: null,
    auto_resolve_source_commit: null,
  };
  h.writeJobWorktrees(rawSlots);

  await h.runAndCompleteWrite(
    { intent_id: 'I1', task: '触发 fail-closed 检查', scope: ['src/trigger.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'trigger.txt'), 't\n'),
  );
  const j4After = h.readJobWorktrees().slots[j4Key];
  assert.equal(j4After.status, 'merge_blocked', 'auto-resolve slot missing source metadata must fail-closed and stay merge_blocked');
  assert.equal(j4After.retained_reason, 'missing_auto_resolve_source');
  h.dispose();
});

// ============================================================================
// Review #4: M2 credential/redactLiterals blocking + M4 high_risk tagging
// ============================================================================
test('review #4: auto-resolve enforces M2 (blocks plaintext credentials and redactLiterals -> waiting_user) and keeps M4 high_risk tagging', async () => {
  // Part A: Plaintext token in verbatim quote -> must NOT dispatch, must become waiting_user
  {
    const { repo, stateDir, wtRoot } = createTempRepo('r4-m2-token');
    const sessionId = 'session-rev4-m2';
    const secretToken = 'ghp_Kp9mQx7rTv2wZb4nJc8hDf6yLg5sWa3eNu9q';
    const log = [userEvent(`目的A改共享文件；目的B改共享文件并接入令牌 ${secretToken}`)];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

    await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
    await h.tools.get('codex_intent').execute({ action: 'open', quote: `目的B改共享文件并接入令牌 ${secretToken}`, tag: 'B改共享令牌' }, h.exec);

    const jobA = await h.runAndCompleteWrite(
      { intent_id: 'I1', task: 'A 修改 src/shared.txt', scope: ['src/shared.txt'] },
      ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-A\nline2-initial\n'),
    );
    const jobB = await h.runAndCompleteWrite(
      { intent_id: 'I2', task: 'B 修改 src/shared.txt', scope: ['src/shared.txt'] },
      ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-B\nline2-initial\n'),
    );
    await h.reviewJob(jobA.jobId, 'verified', 'A ok');
    const revB = await h.reviewJob(jobB.jobId, 'verified', 'B ok');

    assert.equal(h.autoResolveStarts.length, 0, 'must NOT dispatch auto-resolve job when verbatim quote contains plaintext credential');
    assert.match(revB.next, /M2|敏感内容|waiting_user|等你/);
    assert.ok(!revB.next.includes(secretToken), 'error message must not echo raw secret token');
    const listed = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    assert.equal(listed.intents.find((i) => i.id === 'I2').state, 'waiting_user');
    h.dispose();
  }

  // Part B: redactLiterals hit -> must NOT dispatch, must become waiting_user
  {
    const { repo, stateDir, wtRoot } = createTempRepo('r4-m2-redact');
    const sessionId = 'session-rev4-redact';
    const log = [userEvent('目的A改共享文件；目的B改共享文件连接 corp-secret-host.internal')];
    const h = createPluginHarness({
      repo, stateDir, wtRoot, sessionId, log,
      configOverrides: { redactLiterals: ['corp-secret-host.internal'] },
    });

    await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
    await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B改共享文件连接 corp-secret-host.internal', tag: 'B改共享连接' }, h.exec);

    const jobA = await h.runAndCompleteWrite(
      { intent_id: 'I1', task: 'A 修改 src/shared.txt', scope: ['src/shared.txt'] },
      ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-A\nline2-initial\n'),
    );
    const jobB = await h.runAndCompleteWrite(
      { intent_id: 'I2', task: 'B 修改 src/shared.txt', scope: ['src/shared.txt'] },
      ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-B\nline2-initial\n'),
    );
    await h.reviewJob(jobA.jobId, 'verified', 'A ok');
    await h.reviewJob(jobB.jobId, 'verified', 'B ok');

    assert.equal(h.autoResolveStarts.length, 0, 'must NOT dispatch auto-resolve when verbatim quote hits redactLiterals');
    const listed = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    assert.equal(listed.intents.find((i) => i.id === 'I2').state, 'waiting_user');
    h.dispose();
  }

  // Part C: M4 co-occurrence (concrete target + concrete how, no M2 secret) -> dispatches AND tags routing.high_risk === true
  {
    const { repo, stateDir, wtRoot } = createTempRepo('r4-m4-highrisk');
    const sessionId = 'session-rev4-m4';
    const quoteM4 = '目的B改共享文件并确认 demo.exe 这个程序具体是如何判断校验逻辑';
    const log = [userEvent(`目的A改共享文件；${quoteM4}`)];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

    await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
    await h.tools.get('codex_intent').execute({ action: 'open', quote: quoteM4, tag: 'B改共享判断' }, h.exec);

    const jobA = await h.runAndCompleteWrite(
      { intent_id: 'I1', task: 'A 修改 src/shared.txt', scope: ['src/shared.txt'] },
      ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-A\nline2-initial\n'),
    );
    const jobB = await h.runAndCompleteWrite(
      { intent_id: 'I2', task: 'B 修改 src/shared.txt', scope: ['src/shared.txt'] },
      ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-B\nline2-initial\n'),
    );
    await h.reviewJob(jobA.jobId, 'verified', 'A ok');
    await h.reviewJob(jobB.jobId, 'verified', 'B ok');

    assert.equal(h.autoResolveStarts.length, 1, 'M4 is soft warning so auto-resolve should still dispatch');
    assert.equal(h.autoResolveStarts[0].context.routing.high_risk, true, 'M4 must tag routing.high_risk=true on auto-resolve job');
    h.dispose();
  }
});

// ============================================================================
// Review #5: Fail-closed when waitJob transiently fails or returns unknownState
// ============================================================================
test('review #5: transient waitJob error or unknownState keeps active_job_id and does NOT dispatch a duplicate auto-resolve job', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('r5-failclosed');
  const sessionId = 'session-rev5-fc';
  const log = [userEvent('实现并行任务X、任务Y和任务Z')];
  let failArId = null;
  let failMode = null;

  const h = createPluginHarness({
    repo, stateDir, wtRoot, sessionId, log,
    statusOverride: (jobId) => {
      if (failArId && jobId === failArId) {
        if (failMode === 'unknown') return { status: 'unknown', error_kind: 'bridge_error', error: 'wsl transient timeout', job_id: jobId };
        if (failMode === 'throw') throw new Error('transient network error');
      }
      return undefined;
    },
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '实现并行任务X、任务Y和任务Z', tag: '并行XYZ' }, h.exec);

  // Start three parallel write jobs on I1 from the same base
  const s1 = await h.tools.get('codex_run').execute({ write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现并行任务 X', scope: ['src/shared.txt'], acceptance: ['任务 X 生效'] }, h.exec);
  const s2 = await h.tools.get('codex_run').execute({ write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现并行任务 Y', scope: ['src/shared.txt'], acceptance: ['任务 Y 生效'] }, h.exec);
  const s3 = await h.tools.get('codex_run').execute({ write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现并行任务 Z', scope: ['src/shared.txt'], acceptance: ['任务 Z 生效'] }, h.exec);
  const s4 = await h.tools.get('codex_run').execute({ write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现并行任务 W', scope: ['src/shared.txt'], acceptance: ['任务 W 生效'] }, h.exec);
  const j1 = h.jobs.get(s1.job_id);
  const j2 = h.jobs.get(s2.job_id);
  const j3 = h.jobs.get(s3.job_id);
  const j4 = h.jobs.get(s4.job_id);

  // J1 merges cleanly into intent branch
  writeFileSync(path.join(j1.cwd, 'src', 'shared.txt'), 'X\nline2-initial\n');
  j1.worktree_commit = commitAll(j1.cwd, `${j1.job_id}: X`);
  j1.status = 'completed'; j1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);

  // J2 hits conflict -> dispatches ar1 (active_job_id = ar1.job_id)
  writeFileSync(path.join(j2.cwd, 'src', 'shared.txt'), 'Y\nline2-initial\n');
  j2.worktree_commit = commitAll(j2.cwd, `${j2.job_id}: Y`);
  j2.status = 'completed'; j2.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j2.job_id, wait_seconds: 0 }, h.exec);

  assert.equal(h.autoResolveStarts.length, 1);
  const ar1 = h.autoResolveStarts[0];
  failArId = ar1.job_id;

  // J3 hits conflict while waitJob(ar1) returns unknownState -> MUST fail-closed, keep active_job_id, and NOT dispatch a 2nd job!
  failMode = 'unknown';
  writeFileSync(path.join(j3.cwd, 'src', 'shared.txt'), 'Z\nline2-initial\n');
  j3.worktree_commit = commitAll(j3.cwd, `${j3.job_id}: Z`);
  j3.status = 'completed'; j3.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j3.job_id, wait_seconds: 0 }, h.exec);
  assert.equal(h.autoResolveStarts.length, 1, 'unknownState must fail-closed and NOT dispatch a second auto-resolve job');
  const recAfterUnknown = Object.values(h.readAutoResolve().entries)[0]?.conflicts;
  assert.equal(Object.values(recAfterUnknown)[0].active_job_id, ar1.job_id, 'active_job_id must NOT be cleared on unknownState');

  // J4 hits conflict while waitJob(ar1) throws transient error -> MUST ALSO fail-closed!
  failMode = 'throw';
  writeFileSync(path.join(j4.cwd, 'src', 'shared.txt'), 'W\nline2-initial\n');
  j4.worktree_commit = commitAll(j4.cwd, `${j4.job_id}: W`);
  j4.status = 'completed'; j4.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j4.job_id, wait_seconds: 0 }, h.exec);
  assert.equal(h.autoResolveStarts.length, 1, 'transient waitJob error must fail-closed and NOT dispatch a second auto-resolve job');
  const recAfterThrow = Object.values(h.readAutoResolve().entries)[0]?.conflicts;
  assert.equal(Object.values(recAfterThrow)[0].active_job_id, ar1.job_id, 'active_job_id must NOT be cleared on transient error');
  h.dispose();
});

// ============================================================================
// Review #6: Stale attempt-1 failure must NOT overwrite running attempt-2
// ============================================================================
test('review #6: stale attempt-1 failure event is ignored by markAttemptFailed and onAutoResolveJobFailed without overwriting running attempt-2', async () => {
  // Part A: Direct store test on markAttemptFailed
  const { repo, stateDir, wtRoot } = createTempRepo('r6-stale');
  const store = intentMod.createAutoResolveStore(stateDir);
  const key = intentMod.autoResolveConflictKey('intent_to_main', ['src/shared.txt']);
  store.beginAttempt({
    sessionId: 's1', repo, convBranch: 'conv/s1', intentId: 'I1', intentBranch: 'intent/s1/I1',
    kind: 'intent_to_main', files: ['src/shared.txt'], targetBranch: 'main', jobId: 'ar-1', conflictKey: key,
  });
  store.markAttemptFailed({
    repo, convBranch: 'conv/s1', intentId: 'I1', conflictKey: key, jobId: 'ar-1', failureReason: 'first failed',
  });
  store.beginAttempt({
    sessionId: 's1', repo, convBranch: 'conv/s1', intentId: 'I1', intentBranch: 'intent/s1/I1',
    kind: 'intent_to_main', files: ['src/shared.txt'], targetBranch: 'main', jobId: 'ar-2', conflictKey: key,
  });

  // Late failure event for ar-1 arrives while ar-2 (attempts=2) is resolving!
  const afterStale = store.markAttemptFailed({
    repo, convBranch: 'conv/s1', intentId: 'I1', conflictKey: key, jobId: 'ar-1', failureReason: 'late ar-1 failure',
  });
  assert.equal(afterStale.status, 'resolving', 'stale ar-1 failure must NOT overwrite ar-2 status to exhausted');
  assert.equal(afterStale.active_job_id, 'ar-2', 'stale ar-1 failure must NOT clear ar-2 active_job_id');
  assert.equal(afterStale.last_failure, 'first failed', 'stale ar-1 failure must NOT mutate last_failure');

  // Part B: End-to-end late review/failure on ar1 while ar2 is running
  const sessionId = 'session-rev6-e2e';
  const log = [userEvent('目的A改共享文件，目的B也改共享文件')];
  const h = createPluginHarness({ repo, stateDir: path.join(stateDir, 'e2e'), wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B也改共享文件', tag: 'B改共享' }, h.exec);

  const jobA = await h.runAndCompleteWrite(
    { intent_id: 'I1', task: 'A 修改 src/shared.txt', scope: ['src/shared.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-A\nline2-initial\n'),
  );
  const jobB = await h.runAndCompleteWrite(
    { intent_id: 'I2', task: 'B 修改 src/shared.txt', scope: ['src/shared.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-B\nline2-initial\n'),
  );
  await h.reviewJob(jobA.jobId, 'verified', 'A ok');
  await h.reviewJob(jobB.jobId, 'verified', 'B ok');

  const ar1 = h.autoResolveStarts[0];
  try { git(ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(ar1.cwd, 'src', 'shared.txt'), 'bad1\n');
  ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: bad1`);
  ar1.status = 'completed'; ar1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);
  await h.reviewJob(ar1.job_id, 'needs_changes', 'ar1 failed');

  assert.equal(h.autoResolveStarts.length, 2);
  const ar2 = h.autoResolveStarts[1];

  // Late duplicate needs_changes review arrives for ar1 while ar2 is still running!
  await h.reviewJob(ar1.job_id, 'needs_changes', 'late duplicate failure for ar1');
  const recNow = Object.values(Object.values(h.readAutoResolve().entries)[0].conflicts)[0];
  assert.equal(recNow.status, 'resolving', 'late ar1 failure must not mark running ar2 exhausted');
  assert.equal(recNow.active_job_id, ar2.job_id, 'ar2 must remain the active_job_id');
  assert.equal(h.autoResolveStarts.length, 2);
  h.dispose();
});

// ============================================================================
// Review #7: job_to_intent key includes sourceJobId + intent-level total cap 4
// ============================================================================
test('review #7: job_to_intent conflictKey includes sourceJobId and intent-level total cap of 4 stops unlimited retries across changing file sets', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('r7-caps');

  // Part A: job_to_intent key differentiates sourceJobId
  const keyJ2 = intentMod.autoResolveConflictKey('job_to_intent', ['src/shared.txt'], { sourceJobId: 'job-2' });
  const keyJ3 = intentMod.autoResolveConflictKey('job_to_intent', ['src/shared.txt'], { sourceJobId: 'job-3' });
  assert.notEqual(keyJ2, keyJ3, 'job_to_intent conflictKey must include sourceJobId');

  // Part B: End-to-end total cap of 4 across changing file sets (file1 x2 + file2 x2 = 4 -> file3 hits total cap immediately!)
  writeFileSync(path.join(repo, 'src', 'f1.txt'), 'init1\n');
  writeFileSync(path.join(repo, 'src', 'f2.txt'), 'init2\n');
  writeFileSync(path.join(repo, 'src', 'f3.txt'), 'init3\n');
  commitAll(repo, 'add f1 f2 f3');

  const sessionId = 'session-rev7-cap';
  const log = [userEvent('目的A改多个文件，目的B也改多个文件')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改多个文件', tag: 'A多文件' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B也改多个文件', tag: 'B多文件' }, h.exec);

  // Set up I2 conflicting on f1.txt (exhausts 2 attempts), then f2.txt (exhausts 2 attempts), then f3.txt (must hit intent total cap 4 with 0 new dispatches!)
  const store = intentMod.createAutoResolveStore(stateDir);
  const jobA = await h.runAndCompleteWrite(
    { intent_id: 'I1', task: '目的 A 修改 src/f3.txt 文件内容', scope: ['src/f3.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'f3.txt'), 'A-f3\n'),
  );
  const jobB = await h.runAndCompleteWrite(
    { intent_id: 'I2', task: '目的 B 修改 src/f3.txt 文件内容', scope: ['src/f3.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'f3.txt'), 'B-f3\n'),
  );
  await h.reviewJob(jobA.jobId, 'verified', 'A ok');

  // Record 4 prior attempts on I2 across two different conflict keys (f1.txt x2, f2.txt x2)
  const convBranch = jobB.job.context.routing.worktree_conv_branch;
  const intentBranch = jobB.job.context.routing.worktree_intent_branch;
  for (const [idx, file] of [['1', 'src/f1.txt'], ['2', 'src/f1.txt'], ['3', 'src/f2.txt'], ['4', 'src/f2.txt']]) {
    const ck = intentMod.autoResolveConflictKey('intent_to_main', [file]);
    store.beginAttempt({
      sessionId, repo, convBranch, intentId: 'I2', intentBranch,
      kind: 'intent_to_main', files: [file], targetBranch: 'main', jobId: `prior-ar-${idx}`, conflictKey: ck,
    });
    store.markAttemptFailed({
      repo, convBranch, intentId: 'I2', conflictKey: ck, jobId: `prior-ar-${idx}`, failureReason: `fail ${idx}`,
    });
  }
  assert.equal(store.getTotalAttempts?.(repo, convBranch, 'I2'), 4, 'total attempts across keys must be 4');

  // Now I2 hits a brand-new conflict file src/f3.txt -> must immediately hit total cap 4 -> waiting_user, 0 new jobs!
  const revB = await h.reviewJob(jobB.jobId, 'verified', 'B ok');
  assert.equal(h.autoResolveStarts.length, 0, '5th attempt on new conflict key must be blocked by intent total cap of 4');
  assert.match(revB.next, /总上限 4 次|waiting_user|等你/);
  const listed = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listed.intents.find((i) => i.id === 'I2').state, 'waiting_user');

  // Dropping intent resets total_attempts to 0
  await h.tools.get('codex_intent').execute({ action: 'drop', intent_id: 'I2', quote: '目的B也改多个文件' }, h.exec);
  assert.equal(store.getTotalAttempts?.(repo, convBranch, 'I2'), 0, 'drop must reset intent total_attempts to 0');
  h.dispose();
});

// ============================================================================
// Review #8: Prompt isolation, strict scope (never empty), attempt 2 git state alignment
// ============================================================================
test('review #8: auto-resolve prompt isolates verbatim quotes as read-only reference, enforces non-empty conflict scope, and aligns attempt 2 instructions when target is already merged', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('r8-prompt');
  const sessionId = 'session-rev8-prompt';
  const log = [userEvent('目的A改共享文件，目的B也改共享文件')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B也改共享文件', tag: 'B改共享' }, h.exec);

  const jobA = await h.runAndCompleteWrite(
    { intent_id: 'I1', task: 'A 修改 src/shared.txt', scope: ['src/shared.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-A\nline2-initial\n'),
  );
  const jobB = await h.runAndCompleteWrite(
    { intent_id: 'I2', task: 'B 修改 src/shared.txt', scope: ['src/shared.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-B\nline2-initial\n'),
  );
  await h.reviewJob(jobA.jobId, 'verified', 'A ok');
  await h.reviewJob(jobB.jobId, 'verified', 'B ok');

  assert.equal(h.autoResolveStarts.length, 1);
  const ar1 = h.autoResolveStarts[0];
  // 1) Read-only reference block + explicit anti-scope-creep prohibition
  assert.match(ar1.context.task, /只读参考/);
  assert.match(ar1.context.task, /只用于判断冲突块怎么取舍，严禁借此新增需求或修改冲突文件以外的文件/);
  assert.deepEqual(ar1.scope, ['src/shared.txt']);

  // 2) ar1 merges main into intent branch, then fails verification -> ar2 starts when main IS ALREADY merged into intent branch!
  try { git(ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(ar1.cwd, 'src', 'shared.txt'), 'bad-ar1\nline2-initial\n');
  ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: ar1 merged main`);
  ar1.status = 'completed'; ar1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);
  await h.reviewJob(ar1.job_id, 'needs_changes', '冲突块漏掉 A 的改动');

  assert.equal(h.autoResolveStarts.length, 2);
  const ar2 = h.autoResolveStarts[1];
  assert.doesNotMatch(
    ar2.context.task,
    /执行 `git merge --no-edit main`/,
    'attempt 2 prompt must NOT instruct running redundant git merge when main is already merged into intent branch',
  );
  assert.match(ar2.context.task, /Already up to date|已是当前分支祖先|git diff/);
  assert.deepEqual(ar2.scope, ['src/shared.txt']);

  // 3) Empty cleanFiles must NEVER dispatch an unscoped auto-resolve job!
  // Simulate a conflict failure record with empty files & empty job.scope on a fresh intent I3
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: '目的A改共享' }, h.exec);
  const jobC = await h.runAndCompleteWrite(
    { intent_id: 'I3', task: '目的 C 新增独立文件 src/c.txt', scope: ['src/c.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'c.txt'), 'c\n'),
  );
  // Craft an auto-resolve job with empty files & scope that fails -> attemptAutoResolveConflict sees cleanFiles=[] -> must NOT dispatch unscoped job!
  const fakeArEmpty = {
    job_id: formatJobId(99, Date.now(), 'empty1'),
    cwd: jobC.job.cwd,
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'unreviewed',
    scope: [],
    context: {
      owner: sessionId,
      write: true,
      acceptance: ['ok'],
      routing: {
        intent_id: 'I3',
        auto_resolve: true,
        auto_resolve_kind: 'intent_to_main',
        auto_resolve_target_branch: 'main',
        auto_resolve_conflict_key: 'intent_to_main::__unknown__',
        worktree_repo: repo,
        worktree_conv_branch: jobC.job.context.routing.worktree_conv_branch,
        worktree_intent_branch: jobC.job.context.routing.worktree_intent_branch,
      },
    },
  };
  h.jobs.set(fakeArEmpty.job_id, fakeArEmpty);
  const arStore = intentMod.createAutoResolveStore(stateDir);
  arStore.beginAttempt({
    sessionId, repo, convBranch: jobC.job.context.routing.worktree_conv_branch, intentId: 'I3',
    intentBranch: jobC.job.context.routing.worktree_intent_branch, kind: 'intent_to_main',
    files: [], targetBranch: 'main', jobId: fakeArEmpty.job_id, conflictKey: 'intent_to_main::__unknown__',
  });
  const countBefore = h.autoResolveStarts.length;
  await h.reviewJob(fakeArEmpty.job_id, 'needs_changes', 'no files recorded');
  assert.equal(h.autoResolveStarts.length, countBefore, 'empty conflict files must NEVER dispatch an unscoped auto-resolve job');
  h.dispose();
});

// ============================================================================
// Review #9: job_to_intent auto-resolve dispatches autoVerify for source job j2 after merge
// ============================================================================
test('review #9: job_to_intent auto-resolve automatically dispatches independent verification for source job j2 after merging j2 into intent branch', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('r9-j2-autoverify');
  const sessionId = 'session-rev9-j2v';
  const log = [userEvent('重构共享模块支持特性X和特性Y')];
  const h = createPluginHarness({
    repo, stateDir, wtRoot, sessionId, log,
    configOverrides: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 } },
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '重构共享模块支持特性X和特性Y', tag: '共享XY' }, h.exec);

  const s1 = await h.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现特性 X', scope: ['src/shared.txt'], acceptance: ['特性X生效且验证通过'], must_verify: [1],
  }, h.exec);
  const s2 = await h.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现特性 Y', scope: ['src/shared.txt'], acceptance: ['特性Y生效且验证通过'], must_verify: [1],
  }, h.exec);
  const j1 = h.jobs.get(s1.job_id);
  const j2 = h.jobs.get(s2.job_id);

  // J1 settles cleanly
  writeFileSync(path.join(j1.cwd, 'src', 'shared.txt'), 'featureX=1\nline2-initial\n');
  j1.worktree_commit = commitAll(j1.cwd, `${j1.job_id}: X`);
  j1.status = 'completed'; j1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);

  // J2 conflicts -> skipAutoVerify=true (NOT verified yet!), dispatches ar1
  writeFileSync(path.join(j2.cwd, 'src', 'shared.txt'), 'featureY=1\nline2-initial\n');
  j2.worktree_commit = commitAll(j2.cwd, `${j2.job_id}: Y`);
  j2.status = 'completed'; j2.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j2.job_id, wait_seconds: 0 }, h.exec);
  assert.equal(h.verifyStarts.some((v) => v.context.verification_of === j2.job_id), false, 'j2 must NOT be auto-verified while still in conflict');
  assert.equal(h.autoResolveStarts.length, 1);

  // ar1 resolves conflict and merges j2 into intent branch -> j2 MUST automatically get independent verification dispatched!
  const ar1 = h.autoResolveStarts[0];
  try { git(ar1.cwd, 'merge', '--no-edit', j2.context.routing.worktree_branch); } catch {}
  writeFileSync(path.join(ar1.cwd, 'src', 'shared.txt'), 'featureX=1\nfeatureY=1\nline2-initial\n');
  ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: merge Y into I1`);
  ar1.status = 'completed'; ar1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);

  const j2Verify = h.verifyStarts.find((v) => v.context.verification_of === j2.job_id);
  assert.ok(j2Verify, 'source job j2 must automatically receive independent verification after job_to_intent auto-resolve merges it');
  h.dispose();
});
