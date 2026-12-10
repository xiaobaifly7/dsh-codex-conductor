import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { createMergeHealthStore } from './purpose.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-autoresolve-r264-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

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
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nline2\nline3\n');
  writeFileSync(path.join(repo, 'other.txt'), 'other-init\n');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(repo, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  commitAll(repo, 'init: add initial files');
  return { base, repo, stateDir, wtRoot };
}

function createTwoTempRepos(name) {
  const base = path.join(tmp, name);
  const repoA = path.join(base, 'repoA');
  const repoB = path.join(base, 'repoB');
  const stateDir = path.join(base, 'state');
  const wtRoot = path.join(base, 'wts');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (const r of [repoA, repoB]) {
    writeFileSync(path.join(r, 'README.md'), 'title\nline2\nline3\n');
    git(r, 'init', '-q', '-b', 'main');
    git(r, 'config', 'core.autocrlf', 'false');
    commitAll(r, 'init: add README.md');
  }
  return { base, repoA, repoB, stateDir, wtRoot };
}

function formatJobId(seq, nowMs = Date.now()) {
  const d = new Date(nowMs + seq * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const hms = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${ymd}-${hms}-r${String(seq).padStart(5, '0')}`;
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
  repos = null,
  stateDir,
  wtRoot,
  sessionId,
  log,
  perJob = true,
  defaultEngine = 'codex',
  autoVerify = 'off',
  taskBriefGuard = 'block',
}) {
  const repoList = Array.isArray(repos) && repos.length ? repos : [repo];
  const primaryRepo = repoList[0];
  const tools = new Map();
  const jobs = new Map();
  const notifications = [];
  const seqBox = { value: 0 };
  const pendingHandlers = [];
  const autoResolveStarts = [];
  const verifyStarts = [];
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
      'worktree_verify_owner', 'worktree_verify_slot', 'intent_id', 'parent_job_id',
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
      const payload = JSON.parse(opts.stdin || '{}');
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd || primaryRepo);
      const seq = ++seqBox.value;
      const jobId = formatJobId(seq);
      const context = payload.context ?? {};
      const scope = [];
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
        files_changed: [...scope],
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
          files_changed: [...scope],
          deviations: [],
          unresolved: [],
          blockers: [],
        },
        report: {
          summary: 'done',
          criteria: (context.acceptance ?? ['c1']).map((c) => ({ criterion: c, status: 'met', evidence: 'verified evidence' })),
          files_changed: [...scope],
          deviations: [],
          unresolved: [],
          blockers: [],
        },
      };
      jobs.set(jobId, job);
      if (context.routing?.auto_resolve === true) autoResolveStarts.push(job);
      if (context.verification_of) verifyStarts.push(job);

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
      const list = [...jobs.values()].filter((j) =>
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
    session: { header: { id: sessionId, cwd: primaryRepo }, log },
    followup: (msg) => notifications.push(msg),
  };
  const agentsMap = new Map([[sessionId, agent]]);

  const ctx = {
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard: () => () => {},
    },
    systemPrompt: { section: () => () => {} },
    on: () => () => {},
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => d?.();
    },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: (name) => {
      if (name === 'sessions') return new Map([[sessionId, { header: { id: sessionId, cwd: primaryRepo } }]]);
      if (name === 'agents') return agentsMap;
      if (name === 'sessionController') {
        return {
          resolveAgent: async (id) => (agentsMap.has(id) ? { agent: agentsMap.get(id) } : { error: { code: 'session/not-found' } }),
        };
      }
      if (name === 'sessionQuery') {
        return { readSession: async () => ({ events: log }) };
      }
      if (name === 'systemPrompt') return ctx.systemPrompt;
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
    apply(ctx, {
      ownerDecisions: 'owner', // Existing contradiction cases exercise the owner-decision mode.
      stateDir,
      workspaces: repoList,
      worktree: { repos: repoList, root: wtRoot, perJob },
      defaultEngine,
      closeoutGuard: false,
      autoVerify,
      taskBriefGuard,
      reviewEvidenceGuard: 'off',
      convergenceGuard: false,
      historicalGapReview: false,
    }, runner);
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

  const exec = { agent };

  const runAndCompleteWrite = async (runArgs, editFn) => {
    pendingHandlers.push(async ({ job, cwd, commit }) => {
      if (editFn) await editFn({ job, cwd });
      const sha = commit();
      job.worktree_commit = sha;
      job.status = 'completed';
      job.execution_status = 'completed';
      job.finished_at = job.started_at + 1;
    });
    const started = await tools.get('codex_run').execute({
      write: true,
      cwd: runArgs.cwd || primaryRepo,
      acceptance: ['改动准确生效并已提交'],
      ...runArgs,
    }, exec);
    const settled = await tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, exec);
    return { jobId: started.job_id, job: jobs.get(started.job_id), started, settled };
  };

  const reviewJob = async (jobId, status = 'verified', notes = 'checked') => {
    const target = jobs.get(jobId);
    const accLen = target?.context?.acceptance?.length || 1;
    const criterionStatus = status === 'needs_changes' ? 'not_met' : 'met';
    if (status === 'verified' && Array.isArray(target?.context?.must_verify) && target.context.must_verify.length) {
      pendingHandlers.push(async ({ job: vJob }) => {
        vJob.status = 'completed';
        vJob.execution_status = 'completed';
        vJob.finished_at = vJob.started_at + 1;
        vJob.structured = {
          summary: 'independent verification passed',
          criteria: (vJob.context?.acceptance ?? []).map((c) => ({ criterion: c, status: 'met', evidence: 'verified by independent codex_verify' })),
          files_changed: [],
          deviations: [],
          unresolved: [],
          blockers: [],
        };
        vJob.report = vJob.structured;
      });
      const ver = await tools.get('codex_verify').execute({ job_id: jobId, wait_seconds: 0 }, exec);
      await tools.get('codex_status').execute({ job_id: ver.job_id, wait_seconds: 0 }, exec);
    }
    return tools.get('codex_review').execute({
      job_id: jobId,
      status,
      notes,
      criteria: Array.from({ length: accLen }, (_, idx) => ({ index: idx + 1, status: criterionStatus, evidence: notes })),
    }, exec);
  };

  const readJson = (name, fallback) => {
    const f = path.join(stateDir, name);
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : fallback;
  };

  return {
    tools,
    jobs,
    exec,
    agent,
    log,
    autoResolveStarts,
    verifyStarts,
    notifications,
    pendingHandlers,
    dispose: () => { for (const d of disposers) d(); },
    runAndCompleteWrite,
    reviewJob,
    readMergeHealth: () => readJson('merge-health.json', { entries: {} }),
    readAutoResolveStore: () => readJson('intent-autoresolve.json', { entries: {} }),
    readJobWorktrees: () => readJson('job-worktrees.json', { slots: {} }),
    readIntentCommits: () => readJson('intent-commits.json', { repos: {} }),
  };
}

function makeContradictionReport(arJob, detail = 'I1 要求第 2 行为 A，I2 要求第 2 行为 B，原话未说明怎么合并') {
  return {
    summary: `双方要求矛盾：${detail}`,
    criteria: arJob.context.acceptance.map((c) => ({ criterion: c, status: 'blocked', evidence: detail })),
    files_changed: [],
    deviations: [],
    unresolved: [detail],
    blockers: [{
      id: 'AUTO_RESOLVE_CONTRADICTORY_INTENTS',
      kind: 'task_conflict',
      message: `AUTO_RESOLVE_CONTRADICTORY_INTENTS: ${detail}`,
      question: 'shared.txt 第 2 行请决定保留 A、保留 B 还是合并写法',
      resolution: '',
    }],
  };
}

// ============================================================================
// 必须修 1 + 建议 3：矛盾后死锁（completed 退出 + 丢弃槽位提交 + append 后完整推进结案）
// ============================================================================
test('must-fix #1A (completed exit): contradiction discards slot commit, closes job, and recovers cleanly after append -> main has A+B and I1/I2 both done', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mf1-completed');
  const sessionId = 'session-r264-mf1a';
  const log = [userEvent('把 shared.txt 第 2 行改成 A；另外把 shared.txt 第 2 行改成 B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改成A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);

  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });

  await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');
  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);

  const arJob1 = h.autoResolveStarts[0];
  // Simulate executor mistakenly committing a single-sided merge before reporting contradiction
  try { git(arJob1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(arJob1.cwd, 'shared.txt'), 'line1\nB\nline3\n');
  arJob1.worktree_commit = commitAll(arJob1.cwd, `${arJob1.job_id}: single-sided B before contradiction`);
  arJob1.status = 'completed';
  arJob1.execution_status = 'completed';
  arJob1.report = makeContradictionReport(arJob1);
  arJob1.structured = arJob1.report;

  await h.tools.get('codex_status').execute({ job_id: arJob1.job_id, wait_seconds: 0 }, h.exec);

  // Slot commit must be discarded & slot recycled to idle; main must stay A; I2 must be waiting_user
  assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line1\nA\nline3\n');
  const slotsAfterContra = Object.values(h.readJobWorktrees().slots ?? {});
  assert.equal(slotsAfterContra.some((s) => s.status !== 'idle'), false, 'contradiction slot must be discarded and recycled to idle');
  const listWaiting = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listWaiting.intents.find((i) => i.id === 'I2').state, 'waiting_user');

  // User replies with merge rule -> planner appends to I2 -> calls codex_worktree(merge)
  log.push(userEvent('第 2 行写成 A+B'));
  await h.tools.get('codex_intent').execute({ action: 'append', intent_id: 'I2', quote: '第 2 行写成 A+B' }, h.exec);

  const mergeRes = await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  assert.equal(h.autoResolveStarts.length, 2, `append + merge must dispatch new auto-resolve job (got mergeRes: ${JSON.stringify(mergeRes)})`);

  const arJob2 = h.autoResolveStarts[1];
  assert.equal(arJob2.context.routing.auto_resolve_attempt, 1, 'attempt counter must reset to 1 after new append');
  assert.match(arJob2.context.task, /第 2 行写成 A\+B/, 'new auto-resolve prompt must include newly appended quote');

  // Executor resolves conflict to A+B and commits
  try { git(arJob2.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(arJob2.cwd, 'shared.txt'), 'line1\nA+B\nline3\n');
  arJob2.worktree_commit = commitAll(arJob2.cwd, `${arJob2.job_id}: resolve to A+B`);
  arJob2.status = 'completed';
  arJob2.execution_status = 'completed';

  await h.tools.get('codex_status').execute({ job_id: arJob2.job_id, wait_seconds: 0 }, h.exec);
  const revAr2 = await h.reviewJob(arJob2.job_id, 'verified', 'A+B ok');
  assert.match(revAr2.next, /自动合并回/);

  assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line1\nA+B\nline3\n', 'main shared.txt line 2 must be A+B');
  const listFinal = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listFinal.intents.find((i) => i.id === 'I1').state, 'done', 'I1 must be done');
  assert.equal(listFinal.intents.find((i) => i.id === 'I2').state, 'done', 'I2 must be done');
});

// ============================================================================
// 必须修 1（failed 退出变体）：矛盾单以 failed 退出后 append 也能完整走通
// ============================================================================
test('must-fix #1B (failed exit variant): contradiction job exiting failed does not deadlock findUnsupersededFailedWriteJobs after append', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mf1-failed');
  const sessionId = 'session-r264-mf1b';
  const log = [userEvent('把 shared.txt 第 2 行改成 A；另外把 shared.txt 第 2 行改成 B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改成A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);

  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });

  await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');
  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);

  const arJob1 = h.autoResolveStarts[0];
  arJob1.status = 'failed';
  arJob1.execution_status = 'failed';
  arJob1.report = makeContradictionReport(arJob1);
  arJob1.structured = arJob1.report;

  await h.tools.get('codex_status').execute({ job_id: arJob1.job_id, wait_seconds: 0 }, h.exec);
  const listWaiting = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listWaiting.intents.find((i) => i.id === 'I2').state, 'waiting_user');

  log.push(userEvent('第 2 行写成 A+B'));
  await h.tools.get('codex_intent').execute({ action: 'append', intent_id: 'I2', quote: '第 2 行写成 A+B' }, h.exec);

  const mergeRes = await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  assert.equal(h.autoResolveStarts.length, 2, `failed contradiction must not deadlock mergeIntentGate (mergeRes: ${JSON.stringify(mergeRes)})`);

  const arJob2 = h.autoResolveStarts[1];
  try { git(arJob2.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(arJob2.cwd, 'shared.txt'), 'line1\nA+B\nline3\n');
  arJob2.worktree_commit = commitAll(arJob2.cwd, `${arJob2.job_id}: resolve A+B`);
  arJob2.status = 'completed';
  arJob2.execution_status = 'completed';

  await h.tools.get('codex_status').execute({ job_id: arJob2.job_id, wait_seconds: 0 }, h.exec);
  await h.reviewJob(arJob2.job_id, 'verified', 'A+B ok');

  assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line1\nA+B\nline3\n');
  const listFinal = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listFinal.intents.find((i) => i.id === 'I1').state, 'done');
  assert.equal(listFinal.intents.find((i) => i.id === 'I2').state, 'done');
});

// ============================================================================
// 建议 3（矛盾终态）：矛盾期间合并同会话其他目的不重派、不覆写 merge-health；对方目的 append 也能解锁重置
// ============================================================================
test('suggestion #3 (contradictory terminal state): merging sibling intent I3 during contradiction does not re-dispatch I2 or overwrite merge-health; counterpart append resets attempts', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('sug3-terminal');
  const sessionId = 'session-r264-sug3';
  const log = [userEvent('把 shared.txt 第 2 行改成 A；把 shared.txt 第 2 行改成 B；把 other.txt 改成 C')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改成A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 other.txt 改成 C', tag: 'other改C' }, h.exec);

  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });
  const jobI3 = await h.runAndCompleteWrite({ intent_id: 'I3', task: '改 other.txt 为 C', scope: ['other.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'other.txt'), 'C\n');
  });

  await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');
  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);

  const arJob1 = h.autoResolveStarts[0];
  arJob1.status = 'completed';
  arJob1.execution_status = 'completed';
  arJob1.report = makeContradictionReport(arJob1);
  arJob1.structured = arJob1.report;
  await h.tools.get('codex_status').execute({ job_id: arJob1.job_id, wait_seconds: 0 }, h.exec);

  // Verify autoResolveStore persisted contradictory terminal status
  const arStoreData = h.readAutoResolveStore();
  const i2Entry = Object.values(arStoreData.entries ?? {}).find((e) => e.intent_id === 'I2');
  const i2Conflict = Object.values(i2Entry?.conflicts ?? {})[0];
  assert.equal(i2Conflict?.status, 'contradictory', 'autoResolveStore must record contradictory terminal status');

  // Now merge sibling intent I3 via codex_worktree(merge) while I2 has NO new append
  await h.reviewJob(jobI3.jobId, 'verified', 'I3 ok');
  await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);

  assert.equal(readFileSync(path.join(repo, 'other.txt'), 'utf8'), 'C\n', 'I3 must merge cleanly');
  assert.equal(h.autoResolveStarts.length, 1, 'merging sibling intent must NOT re-dispatch auto-resolve for contradictory I2');
  const mhEntry = Object.values(h.readMergeHealth().entries ?? {}).find((e) => e.intent_id === 'I2');
  assert.equal(mhEntry?.status, 'blocked');
  assert.equal(mhEntry?.reason, 'auto_resolve_contradictory_intents', 'merge-health contradiction reason must NOT be overwritten');
  const mhStore = createMergeHealthStore(stateDir);
  assert.equal(mhStore.retryableIntentEntries().some((e) => e.intent_id === 'I2'), false);

  // Appending merge rule to COUNTERPART intent I1 must also reset I2's contradiction & attempts
  log.push(userEvent('第 2 行写成 A+B'));
  await h.tools.get('codex_intent').execute({ action: 'append', intent_id: 'I1', quote: '第 2 行写成 A+B' }, h.exec);
  await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);

  assert.equal(h.autoResolveStarts.length, 2, 'counterpart intent append must unlock I2 auto-resolve');
  assert.equal(h.autoResolveStarts[1].context.routing.auto_resolve_attempt, 1);
  assert.match(h.autoResolveStarts[1].context.task, /第 2 行写成 A\+B/);
});

// ============================================================================
// 必须修 2（反例 A）：成功合成 A+B 但文本里提及该代码 → 必须正常合并；review notes 提及也不误判
// ============================================================================
test('must-fix #2A (false positive): valid A+B resolution mentioning AUTO_RESOLVE_CONTRADICTORY_INTENTS in summary/evidence merges normally, and review notes mentioning it still retries attempt 2', async () => {
  // Part 1: summary & evidence mention marker while resolving A+B cleanly
  const { repo, stateDir, wtRoot } = createTempRepo('mf2-false-pos');
  const sessionId = 'session-r264-mf2a1';
  const log = [userEvent('把 shared.txt 第 2 行改成 A；把 shared.txt 第 2 行改成 B；冲突时写成 A+B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改成A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'append', intent_id: 'I2', quote: '冲突时写成 A+B' }, h.exec);

  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });
  await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');
  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);

  const arJob = h.autoResolveStarts[0];
  try { git(arJob.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(arJob.cwd, 'shared.txt'), 'line1\nA+B\nline3\n');
  arJob.worktree_commit = commitAll(arJob.cwd, `${arJob.job_id}: resolve to A+B`);
  arJob.status = 'completed';
  arJob.execution_status = 'completed';
  arJob.report = {
    summary: '已按原话合并为 A+B，双方不矛盾，未触发 AUTO_RESOLVE_CONTRADICTORY_INTENTS',
    criteria: arJob.context.acceptance.map((c) => ({
      criterion: c,
      status: 'met',
      evidence: '已合并为 A+B，未触发 AUTO_RESOLVE_CONTRADICTORY_INTENTS',
    })),
    files_changed: ['shared.txt'],
    deviations: [],
    unresolved: [],
    blockers: [],
  };
  arJob.structured = arJob.report;

  const settled = await h.tools.get('codex_status').execute({ job_id: arJob.job_id, wait_seconds: 0 }, h.exec);
  assert.doesNotMatch(settled.next || '', /两个目的对同一处的要求互相矛盾/, 'must NOT falsely flag contradiction from summary/evidence text');
  const revAr = await h.reviewJob(arJob.job_id, 'verified', 'A+B verified');
  assert.match(revAr.next, /自动合并回/);
  assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line1\nA+B\nline3\n');

  // Part 2: review needs_changes notes mentioning AUTO_RESOLVE_CONTRADICTORY_INTENTS must NOT skip attempt 2
  const env2 = createTempRepo('mf2-false-pos-review');
  const h2 = createPluginHarness({
    repo: env2.repo,
    stateDir: env2.stateDir,
    wtRoot: env2.wtRoot,
    sessionId: 'session-r264-mf2a2',
    log: [userEvent('把 shared.txt 第 2 行改成 A；把 shared.txt 第 2 行改成 B')],
  });
  await h2.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改成A' }, h2.exec);
  await h2.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h2.exec);
  const j1 = await h2.runAndCompleteWrite({ intent_id: 'I1', task: '修改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n');
  });
  const j2 = await h2.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });
  await h2.reviewJob(j1.jobId, 'verified', 'ok');
  await h2.reviewJob(j2.jobId, 'verified', 'ok');
  assert.equal(h2.autoResolveStarts.length, 1);
  const ar1 = h2.autoResolveStarts[0];
  try { git(ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(ar1.cwd, 'shared.txt'), 'line1\nA+B\nline3\n');
  ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: attempt 1`);
  ar1.status = 'completed';
  ar1.execution_status = 'completed';
  await h2.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h2.exec);
  await h2.reviewJob(ar1.job_id, 'needs_changes', '不属于 AUTO_RESOLVE_CONTRADICTORY_INTENTS，请补全格式');
  assert.equal(h2.autoResolveStarts.length, 2, 'review notes mentioning marker must NOT falsely trigger contradiction and skip attempt 2');
});

// ============================================================================
// 必须修 2（反例 B）：已提交单边结果 + schema_invalid 纯文本声明矛盾 → 绝不得合并
// ============================================================================
test('must-fix #2B (schema_invalid): auto-resolve job committing one-sided result with schema_invalid final_message must NOT merge into intent branch or main', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mf2-schema-invalid');
  const sessionId = 'session-r264-mf2b';
  const log = [userEvent('把 shared.txt 第 2 行改成 A；另外把 shared.txt 第 2 行改成 B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改成A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);

  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '修改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });
  await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');
  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);

  const arJob = h.autoResolveStarts[0];
  const intentBranch = arJob.context.routing.worktree_intent_branch;
  const intentHeadBefore = git(repo, 'rev-parse', `refs/heads/${intentBranch}`).trim();

  // Executor commits a one-sided B merge, then returns non-JSON final_message (schema_invalid)
  try { git(arJob.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(arJob.cwd, 'shared.txt'), 'line1\nB\nline3\n');
  const badSha = commitAll(arJob.cwd, `${arJob.job_id}: one-sided B`);
  arJob.worktree_commit = badSha;
  arJob.status = 'failed';
  arJob.execution_status = 'failed';
  arJob.error_kind = 'schema_invalid';
  arJob.error = 'Final message is not valid JSON: Unexpected token A';
  arJob.report_status = 'invalid';
  arJob.final_message = 'AUTO_RESOLVE_CONTRADICTORY_INTENTS: I1 要求 A，I2 要求 B，无法合并';
  delete arJob.structured;
  delete arJob.report;

  await h.tools.get('codex_status').execute({ job_id: arJob.job_id, wait_seconds: 0 }, h.exec);

  const intentHeadAfter = git(repo, 'rev-parse', `refs/heads/${intentBranch}`).trim();
  assert.equal(intentHeadAfter, intentHeadBefore, 'schema_invalid auto-resolve commit must NEVER be merged into intent branch');
  assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line1\nA\nline3\n', 'main must remain untouched');
  assert.equal(h.autoResolveStarts.length, 2, 'schema_invalid auto-resolve must enter existing auto-resolve failure path and retry attempt 2');
});

// ============================================================================
// 必须修 3（反例 A1）：其他会话/外部提交伪造提交主题（合并目的 I1 / <job_id>:）不得归属本会话目的
// ============================================================================
test('must-fix #3A (forged commit subject): external commit forging "合并目的 I1" or "<job_id>:" subject must NOT attribute unrelated/unmerged I1 as counterpart', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mf3-forged-subject');
  const sessionId = 'session-r264-mf3a';
  const log = [userEvent('把 other.txt 改成 secret-I1-quote；另外把 shared.txt 第 2 行改成 B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 other.txt 改成 secret-I1-quote', tag: 'other改成I1' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);

  // I1 runs a write job on other.txt (NOT merged to main yet!)
  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '修改 other.txt 内容为 i1-other', scope: ['other.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'other.txt'), 'i1-other\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });

  // External commit on main modifies shared.txt with forged subjects mimicking both MERGE_INTENT_SUBJECT_RE and JOB_COMMIT_SUBJECT_RE
  const i1Branch = jobI1.job.context.routing.worktree_intent_branch;
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nEXTERNAL-1\nline3\n');
  commitAll(repo, `合并目的 I1（${i1Branch}，forged）`);
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nEXTERNAL-2\nline3\n');
  commitAll(repo, `${jobI1.jobId}: forged job prefix`);

  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);
  assert.doesNotMatch(
    h.autoResolveStarts[0].context.task,
    /secret-I1-quote/,
    'forged commit subjects must NEVER pull unrelated/unmerged I1 quote into I2 auto-resolve prompt',
  );
});

// ============================================================================
// 必须修 3（反例 A2）：relink 后作废目的不得回落归属旧 intent_branch；无 session_id 旧记录不可确认则排除
// ============================================================================
test('must-fix #3B (relink->drop & untrusted legacy commit attribution): relinked-then-dropped job must NOT fall back to stale intent_branch, and foreign legacy record must be excluded', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mf3-relink-drop');
  const sessionId = 'session-r264-mf3b';
  const log = [userEvent('把 shared.txt 第 2 行改成 A-stale-I1；把 shared.txt 第 2 行改成 B；把 other.txt 改成 C；I3 不做了')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A-stale-I1', tag: '第2行改成A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 other.txt 改成 C', tag: 'other改成C' }, h.exec);

  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '修改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });

  // I1 merges to main -> intent-commits.json records jobI1 under I1 + intent/<tag>/I1
  await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');

  // Relink already-merged jobI1 to I3, then drop I3!
  await h.tools.get('codex_intent').execute({ action: 'relink', job_id: jobI1.jobId, intent_id: 'I3' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'drop', intent_id: 'I3', quote: 'I3 不做了' }, h.exec);

  // Also inject a foreign commit on main whose intent-commits record has NO session_id and unknown foreign job_id
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nA-foreign\nline3\n');
  const foreignSha = commitAll(repo, 'foreign commit');
  const icFile = path.join(stateDir, 'intent-commits.json');
  const icMut = JSON.parse(readFileSync(icFile, 'utf8'));
  const firstKey = Object.keys(icMut.repos)[0];
  icMut.repos[firstKey].commits[foreignSha] = {
    job_id: '20261208-000000-foreign99',
    intent_id: 'I1',
    intent_branch: jobI1.job.context.routing.worktree_intent_branch,
    merged_at: new Date().toISOString(),
  };
  writeFileSync(icFile, JSON.stringify(icMut, null, 2));

  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);
  assert.doesNotMatch(
    h.autoResolveStarts[0].context.task,
    /A-stale-I1/,
    'relinked-to-dropped job and foreign legacy intent-commits record must NOT fall back to I1',
  );
  // Also verify intent-commits.json wrote session_id
  const icData = h.readIntentCommits();
  const bucket = Object.values(icData.repos ?? {})[0];
  const recI1 = bucket?.commits?.[jobI1.job.worktree_commit];
  assert.equal(recI1?.session_id, sessionId, 'recordIntentCommits must store session_id');
});

// ============================================================================
// 必须修 3（反例 B1）：跨仓库同名文件（repoB 的 I1 改 README.md 不得混入 repoA 的 I2）
// ============================================================================
test('must-fix #3C (cross-repo same filename): I1 modifying README.md in repoB must NOT leak into I2 conflict on README.md in repoA', async () => {
  const { repoA, repoB, stateDir, wtRoot } = createTwoTempRepos('mf3-cross-repo');
  const sessionId = 'session-r264-mf3c';
  const log = [userEvent('在 repoB 把 README.md 第 2 行改成 REPO_B_ONLY；在 repoA 把 README.md 第 2 行改成 REPO_A_ONLY')];
  const h = createPluginHarness({ repos: [repoA, repoB], stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '在 repoB 把 README.md 第 2 行改成 REPO_B_ONLY', tag: 'repoB改成B' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '在 repoA 把 README.md 第 2 行改成 REPO_A_ONLY', tag: 'repoA改成A' }, h.exec);

  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', cwd: repoB, task: '修改 repoB 的 README.md 第 2 行', scope: ['README.md'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'README.md'), 'title\nREPO_B_ONLY\nline3\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', cwd: repoA, task: '修改 repoA 的 README.md 第 2 行', scope: ['README.md'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'README.md'), 'title\nREPO_A_ONLY\nline3\n');
  });

  await h.reviewJob(jobI1.jobId, 'verified', 'I1 repoB ok');
  // External commit on repoA main creates conflict on README.md -> enters fallback path
  writeFileSync(path.join(repoA, 'README.md'), 'title\nEXTERNAL_REPO_A\nline3\n');
  commitAll(repoA, 'external update README.md in repoA');

  await h.reviewJob(jobI2.jobId, 'verified', 'I2 repoA ok');
  if (h.autoResolveStarts.length === 0) {
    await h.tools.get('codex_worktree').execute({ action: 'merge', repo: repoA }, h.exec);
  }
  assert.equal(h.autoResolveStarts.length, 1);
  assert.doesNotMatch(
    h.autoResolveStarts[0].context.task,
    /REPO_B_ONLY/,
    'repoB intent I1 must NOT leak into repoA auto-resolve prompt via fallback',
  );
});

// ============================================================================
// 必须修 3（反例 B2）：未合并目的（无目的分支）与缺失基线/git 报错不得误判已合并或全部纳入
// ============================================================================
test('must-fix #3D (unmerged intent & missing baseline/git error): missing intent branch must NOT infer merged, and missing baseline must return empty counterparts', async () => {
  // Part 1: I1 has a verified write job on an unmerged branch (no refs/heads/intent/<tag>/I1), I2 conflicts with external commit
  const { repo, stateDir, wtRoot } = createTempRepo('mf3-unmerged-branch');
  const sessionId = 'session-r264-mf3d1';
  const log = [userEvent('把 shared.txt 第 2 行改成 UNMERGED_I1_QUOTE；把 shared.txt 第 2 行改成 B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 UNMERGED_I1_QUOTE', tag: '第2行改成I1' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);

  // Create an unmerged commit on a side branch and register a verified job for I1 pointing to it (NO intent/<tag>/I1 branch!)
  git(repo, 'checkout', '-q', '-b', 'legacy-unmerged-branch');
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nUNMERGED_I1\nline3\n');
  const unmergedSha = commitAll(repo, 'legacy unmerged commit');
  git(repo, 'checkout', '-q', 'main');

  const fakeJobId = formatJobId(90);
  h.jobs.set(fakeJobId, {
    job_id: fakeJobId,
    cwd: repo,
    scope: ['shared.txt'],
    scope_paths: [path.join(repo, 'shared.txt')],
    files_changed: ['shared.txt'],
    worktree_commit: unmergedSha,
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'verified',
    review_status: 'verified',
    report_status: 'valid',
    started_at: Math.floor(Date.now() / 1000) - 10,
    finished_at: Math.floor(Date.now() / 1000) - 5,
    context: { owner: sessionId, write: true, intent_id: 'I1', routing: { intent_id: 'I1', worktree_repo: repo } },
  });

  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nEXTERNAL\nline3\n');
  commitAll(repo, 'external main edit');

  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);
  assert.doesNotMatch(
    h.autoResolveStarts[0].context.task,
    /UNMERGED_I1_QUOTE/,
    'unmerged intent without intent branch must NOT be inferred as merged',
  );

  // Part 2: missing baselineRef on attempt 2 (targetAlreadyMerged=true, verification_base missing/corrupt) must return empty list instead of sweeping pre-baseline intents
  const env2 = createTempRepo('mf3-missing-baseline');
  const h2 = createPluginHarness({
    repo: env2.repo,
    stateDir: env2.stateDir,
    wtRoot: env2.wtRoot,
    sessionId: 'session-r264-mf3d2',
    log: [userEvent('把 shared.txt 第 2 行改成 PRE_BASELINE_I1；把 shared.txt 第 2 行改成 B')],
  });
  await h2.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 PRE_BASELINE_I1', tag: '第2行改成I1' }, h2.exec);
  const jPre = await h2.runAndCompleteWrite({ intent_id: 'I1', task: '修改 shared.txt 第 2 行为 PRE_A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nPRE_A\nline3\n');
  });
  await h2.reviewJob(jPre.jobId, 'verified', 'I1 merged before I2 baseline');

  // Now open I2 AFTER I1 is already in main
  await h2.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h2.exec);
  const j2 = await h2.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });
  writeFileSync(path.join(env2.repo, 'shared.txt'), 'line1\nEXT_AFTER\nline3\n');
  commitAll(env2.repo, 'external conflict after I2 baseline');

  await h2.reviewJob(j2.jobId, 'verified', 'I2 ok');
  assert.equal(h2.autoResolveStarts.length, 1);

  // Attempt 1 merges main into intent branch, then we corrupt verification_base to a missing SHA and fail review -> attempt 2
  const ar1 = h2.autoResolveStarts[0];
  try { git(ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(ar1.cwd, 'shared.txt'), 'line1\nEXT_AFTER+B\nline3\n');
  ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: attempt 1`);
  ar1.status = 'completed';
  ar1.execution_status = 'completed';
  await h2.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h2.exec);

  // Corrupt verification_base to a nonexistent commit SHA to simulate missing baseline / git error
  ar1.context.routing.verification_base = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  await h2.reviewJob(ar1.job_id, 'needs_changes', 'rework');
  assert.equal(h2.autoResolveStarts.length, 2);
  assert.doesNotMatch(
    h2.autoResolveStarts[1].context.task,
    /PRE_BASELINE_I1/,
    'missing baseline / git error must return empty counterpart list instead of sweeping pre-baseline intents',
  );
});

// ============================================================================
// 必须修 3（反例 B3）：基线前已合入目的 + 后续未合入写单，不得跨单混算纳入
// ============================================================================
test('must-fix #3E (pre-baseline intent mixed with later unmerged job): pre-baseline merged job1 + unmerged job2 must NOT include I1 as counterpart', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mf3-prebaseline-mix');
  const sessionId = 'session-r264-mf3e';
  const log = [userEvent('把 shared.txt 第 2 行改成 PRE_BASE_MIX_I1；把 shared.txt 第 2 行改成 B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 PRE_BASE_MIX_I1', tag: '第2行改成I1' }, h.exec);
  const jobI1Merged = await h.runAndCompleteWrite({ intent_id: 'I1', task: '修改 shared.txt 第 2 行为 PRE_A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nPRE_A\nline3\n');
  });
  await h.reviewJob(jobI1Merged.jobId, 'verified', 'I1 job1 merged before I2');

  // Open & run I2 AFTER I1 job1 is already in main (so jobI1Merged is in I2's baseline!)
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });

  // Add a second verified-but-UNMERGED job2 to I1 (not in main, not in I2's baseline!)
  git(repo, 'checkout', '-q', '-b', 'i1-later-unmerged');
  writeFileSync(path.join(repo, 'other.txt'), 'i1-job2-unmerged\n');
  const unmergedJob2Sha = commitAll(repo, 'i1 job2 unmerged');
  git(repo, 'checkout', '-q', 'main');
  const job2Id = formatJobId(91);
  h.jobs.set(job2Id, {
    job_id: job2Id,
    cwd: repo,
    scope: ['other.txt'],
    scope_paths: [path.join(repo, 'other.txt')],
    files_changed: ['other.txt'],
    worktree_commit: unmergedJob2Sha,
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'verified',
    review_status: 'verified',
    report_status: 'valid',
    started_at: Math.floor(Date.now() / 1000),
    finished_at: Math.floor(Date.now() / 1000) + 1,
    context: { owner: sessionId, write: true, intent_id: 'I1', routing: { intent_id: 'I1', worktree_repo: repo } },
  });

  // External commit on main creates conflict on shared.txt -> enters fallback path
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nEXT_CONFLICT\nline3\n');
  commitAll(repo, 'external conflict on shared.txt');

  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);
  assert.doesNotMatch(
    h.autoResolveStarts[0].context.task,
    /PRE_BASE_MIX_I1/,
    'must NOT mix isMerged from pre-baseline job1 with !inBase from unmerged job2',
  );
});

// ============================================================================
// 建议 1：M2 拦截提示文案写明是本目的还是对方目的 I<N> 的原话触发
// ============================================================================
test('suggestion #1 (M2 source attribution): M2 block notice names whether counterpart intent I1 or own intent I2 triggered M2', async () => {
  // Case A: counterpart intent I1 triggers M2 while I2 is clean
  const { repo, stateDir, wtRoot } = createTempRepo('sug1-m2-counterpart');
  const fakeSecret = '-----BEGIN OPENSSH PRIVATE KEY-----';
  const h = createPluginHarness({
    repo,
    stateDir,
    wtRoot,
    sessionId: 'session-r264-sug1a',
    log: [userEvent(`把 shared.txt 第 2 行改成带密钥 ${fakeSecret} 的配置；把 shared.txt 第 2 行改成 B`)],
    taskBriefGuard: 'block',
  });
  await h.tools.get('codex_intent').execute({ action: 'open', quote: `把 shared.txt 第 2 行改成带密钥 ${fakeSecret} 的配置`, tag: '第2行改配置' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);
  const j1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '修改 shared.txt 第 2 行配置占位', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA-cfg\nline3\n');
  });
  const j2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });
  await h.reviewJob(j1.jobId, 'verified', 'ok');
  const rev2 = await h.reviewJob(j2.jobId, 'verified', 'ok');
  assert.equal(h.autoResolveStarts.length, 0);
  assert.match(rev2.next, /对方目的\s*I1/, `M2 block notice must specify counterpart intent I1 (got: ${rev2.next})`);

  // Case B: own intent I2 triggers M2 while I1 is clean
  const env2 = createTempRepo('sug1-m2-own');
  const h2 = createPluginHarness({
    repo: env2.repo,
    stateDir: env2.stateDir,
    wtRoot: env2.wtRoot,
    sessionId: 'session-r264-sug1b',
    log: [userEvent(`把 shared.txt 第 2 行改成 A；把 shared.txt 第 2 行改成带密钥 ${fakeSecret} 的值`)],
    taskBriefGuard: 'block',
  });
  await h2.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改成A' }, h2.exec);
  await h2.tools.get('codex_intent').execute({ action: 'open', quote: `把 shared.txt 第 2 行改成带密钥 ${fakeSecret} 的值`, tag: '第2行改值' }, h2.exec);
  const j1b = await h2.runAndCompleteWrite({ intent_id: 'I1', task: '修改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n');
  });
  const j2b = await h2.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行配置占位', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB-cfg\nline3\n');
  });
  await h2.reviewJob(j1b.jobId, 'verified', 'ok');
  const rev2b = await h2.reviewJob(j2b.jobId, 'verified', 'ok');
  assert.equal(h2.autoResolveStarts.length, 0);
  assert.match(rev2b.next, /本目的\s*I2/, `M2 block notice must specify own intent I2 (got: ${rev2b.next})`);
});

// ============================================================================
// 建议 2：退回路径中文文件名用 git diff-tree -z 正确命中，且优先真实改动文件而非 scope
// ============================================================================
test('suggestion #2 (diff-tree -z Chinese filename & real changed files over scope): fallback matches docs/中文.md via diff-tree -z and excludes I3 that only touched other.txt despite broad scope', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('sug2-chinese-diff', { 'docs/中文.md': 'line1\n初始\nline3\n' });
  const sessionId = 'session-r264-sug2';
  const log = [userEvent('把 docs/中文.md 第 2 行改成 甲方案；把 docs/中文.md 第 2 行改成 乙方案；把 other.txt 改成 丙方案')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 docs/中文.md 第 2 行改成 甲方案', tag: '中文改成甲' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 docs/中文.md 第 2 行改成 乙方案', tag: '中文改成乙' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 other.txt 改成 丙方案', tag: 'other改成丙' }, h.exec);

  const runWithPlainCommit = async (runArgs, editFn, msg) => {
    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      if (editFn) await editFn({ job, cwd });
      const sha = commit(msg);
      job.worktree_commit = sha;
      job.status = 'completed';
      job.execution_status = 'completed';
      job.finished_at = job.started_at + 1;
    });
    const started = await h.tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      acceptance: ['改动准确生效并已提交'],
      ...runArgs,
    }, h.exec);
    await h.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, h.exec);
    return { jobId: started.job_id, job: h.jobs.get(started.job_id) };
  };

  // I1 uses directory scope ['docs'] and empty files_changed (simulating >50 files truncation)
  const jobI1 = await runWithPlainCommit({ intent_id: 'I1', task: '修改 docs/中文.md 第 2 行为甲方案', scope: ['docs'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'docs', '中文.md'), 'line1\n甲方案\nline3\n');
  }, 'plain edit chinese doc');
  jobI1.job.files_changed = [];

  // I3 declares broad scope including docs/中文.md, but ONLY actually modifies other.txt
  const jobI3 = await runWithPlainCommit({ intent_id: 'I3', task: '修改 other.txt 内容为丙方案', scope: ['docs/中文.md', 'other.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'other.txt'), '丙方案\n');
  }, 'plain edit other doc');
  jobI3.job.files_changed = ['other.txt'];

  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '修改 docs/中文.md 第 2 行为乙方案', scope: ['docs/中文.md'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'docs', '中文.md'), 'line1\n乙方案\nline3\n');
  });

  await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');
  await h.reviewJob(jobI3.jobId, 'verified', 'I3 ok');

  // Remove I1 & I3 from intent-commits.json and rewrite the outer merge commit with plain message
  // while preserving jobI1.worktree_commit and jobI3.worktree_commit as real ancestors of main,
  // so BOTH f9dbd18 and fixed code MUST enter the fallback path!
  const icFile = path.join(stateDir, 'intent-commits.json');
  const icData = JSON.parse(readFileSync(icFile, 'utf8'));
  for (const bucket of Object.values(icData.repos ?? {})) {
    for (const [sha, rec] of Object.entries(bucket.commits ?? {})) {
      if (rec?.intent_id !== 'I2') delete bucket.commits[sha];
    }
  }
  writeFileSync(icFile, JSON.stringify(icData, null, 2));
  const baseSha = git(repo, 'rev-list', '--max-parents=0', 'HEAD').trim();
  const mainTree = git(repo, 'rev-parse', 'HEAD^{tree}').trim();
  const plainMerge = git(
    repo,
    'commit-tree',
    mainTree,
    '-p', baseSha,
    '-p', jobI1.job.worktree_commit,
    '-p', jobI3.job.worktree_commit,
    '-m', 'external plain merge',
  ).trim();
  git(repo, 'reset', '--hard', plainMerge);

  await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 1);

  assert.deepEqual(
    h.autoResolveStarts[0].scope,
    ['docs/中文.md'],
    'auto-resolve scope must be unquoted UTF-8 path docs/中文.md',
  );
  const arTask = h.autoResolveStarts[0].context.task;
  assert.match(arTask, /甲方案/, 'fallback must match Chinese filename docs/中文.md via git diff-tree -z');
  assert.doesNotMatch(arTask, /丙方案/, 'fallback must prioritize real changed files over declared scope and exclude I3');
});

// ============================================================================
// 建议 4：job_to_intent 冲突（同一目的内两张写单）任务书不出现“两个目的互相矛盾”的规则和文案
// ============================================================================
test('suggestion #4 (job_to_intent copy): same-intent parallel write conflict prompt omits cross-intent contradiction wording and marker', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('sug4-job-to-intent');
  const sessionId = 'session-r264-sug4';
  const log = [userEvent('完善 shared.txt 第 2 行内容')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '完善 shared.txt 第 2 行内容', tag: '完善shared' }, h.exec);

  // Start two parallel write jobs on the SAME intent I1 from the same base
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\npart-1\nline3\n');
    job.worktree_commit = commit();
    job.status = 'completed';
    job.execution_status = 'completed';
    job.finished_at = job.started_at + 1;
  });
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\npart-2\nline3\n');
    job.worktree_commit = commit();
    job.status = 'completed';
    job.execution_status = 'completed';
    job.finished_at = job.started_at + 1;
  });

  // Start J1 (write lock on shared.txt); let's use different scope/cwd or settle J1 after J2 branches from same base!
  // Start J1 with write=true, do NOT settle yet so intentBranch hasn't advanced; start J2 with scope=['other.txt']? No, J2 needs write on shared.txt.
  // To have J1 and J2 branch from the same base without write-lock collision, J1 has scope ['shared.txt'] and we settle J1 AFTER J2 starts with broad/disjoint or we simulate J2 branching before J1 merges!
  // Actually, write-lock only blocks while J1 is running! Once J1 finishes (status='completed'), J1 no longer holds write-lock,
  // yet J1 hasn't been settled into intentBranch until codex_status(J1) runs!
  const s1 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I1',
    task: '修改 shared.txt 第 2 行为 part-1',
    scope: ['shared.txt'],
    acceptance: ['写入完成'],
  }, h.exec);
  // J1 is already completed in mock handler, NOT yet settled -> intentBranch is still at initial base!
  const s2 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I1',
    task: '修改 shared.txt 第 2 行为 part-2',
    scope: ['shared.txt'],
    acceptance: ['写入完成'],
  }, h.exec);

  // Settle J1 first (merges part-1 into intentBranch)
  await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
  // Settle J2 next -> conflicts on job_to_intent -> dispatches auto-resolve job with kind='job_to_intent'
  await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);

  assert.equal(h.autoResolveStarts.length, 1, 'job_to_intent conflict must dispatch auto-resolve job');
  const arJob = h.autoResolveStarts[0];
  assert.equal(arJob.context.routing.auto_resolve_kind, 'job_to_intent');
  const arTask = arJob.context.task;
  const arAcc = (arJob.context.acceptance || []).join('\n');
  // 0.9.265 adds same-intent AUTO_RESOLVE_CONTRADICTORY_JOBS handling to job_to_intent while still omitting cross-intent wording/marker.
  assert.doesNotMatch(arTask, /对方目的|两个目的|AUTO_RESOLVE_CONTRADICTORY_INTENTS/, 'job_to_intent task must not mention cross-intent contradiction');
  assert.doesNotMatch(arAcc, /对方目的|两个目的|AUTO_RESOLVE_CONTRADICTORY_INTENTS/, 'job_to_intent acceptance must not mention cross-intent contradiction');
});
