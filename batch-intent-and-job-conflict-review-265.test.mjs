import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-batch-job-conflict-review-265-')));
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
  writeFileSync(path.join(repo, 'shared2.txt'), 'line1\nline2\nline3\n');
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

function makeJobContradictionReport(arJob, detail = '本单要求 shared2.txt 第 2 行改成 Y，已合入单要求第 2 行改成 X，原话未说明怎么合并') {
  const criteria = (arJob.context?.acceptance ?? ['c1', 'c2']).map((c) => ({
    criterion: c,
    status: 'blocked',
    evidence: `存在直接矛盾：${detail}`,
  }));
  return {
    summary: `AUTO_RESOLVE_CONTRADICTORY_JOBS: ${detail}`,
    criteria,
    files_changed: [],
    deviations: [],
    unresolved: [detail],
    blockers: [{
      id: 'AUTO_RESOLVE_CONTRADICTORY_JOBS',
      kind: 'task_conflict',
      message: `AUTO_RESOLVE_CONTRADICTORY_JOBS: ${detail}`,
      question: '同一目的里的两张任务单对 shared2.txt 第 2 行要求互相矛盾，请决定保留哪边或如何合并？',
      resolution: '',
    }],
  };
}

function createPluginHarness({
  repo,
  stateDir,
  wtRoot,
  sessionId,
  log,
  perJob = true,
  autoVerify = 'off',
  taskBriefGuard = 'block',
}) {
  const tools = new Map();
  const jobs = new Map();
  const startedJobs = [];
  const notifications = [];
  const seqBox = { value: 0 };
  const pendingHandlers = [];
  const autoResolveStarts = [];
  const disposers = [];
  const waitJobCalls = [];
  const hooks = {
    failOwnerListCount: 0,
    omitJobIdsFromList: new Set(),
    omitAutoResolveFlagInList: new Set(),
    waitJobOverride: null,
  };

  const toListedJob = (j) => {
    const routing = j.context?.routing ?? {};
    const listedCtx = {
      owner: j.context?.owner,
      write: j.context?.write,
      task: typeof j.context?.task === 'string' ? j.context.task.trim().split(/\r?\n/)[0].slice(0, 160) : '',
      ...(j.context?.verification_of && !hooks.omitAutoResolveFlagInList.has(j.job_id)
        ? { verification_of: j.context.verification_of }
        : {}),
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
      if (key === 'auto_resolve' && hooks.omitAutoResolveFlagInList.has(j.job_id)) continue;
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
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd || repo);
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
      startedJobs.push(job);
      if (context.routing?.auto_resolve === true) autoResolveStarts.push(job);

      const handler = pendingHandlers.shift();
      if (handler) {
        await handler({ job, cwd, commit: (msg) => commitAll(cwd, msg ?? `${jobId}: ${(job.context?.task || 'task').slice(0, 60)}`) });
      }
      return { ...job, status: 'started', thread_id: `th-${jobId}` };
    }
    if (cmd === 'status' || cmd === 'wait') {
      const jobId = argv[1];
      waitJobCalls.push(jobId);
      if (typeof hooks.waitJobOverride === 'function') {
        const overridden = hooks.waitJobOverride(jobId);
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
      if (hooks.failOwnerListCount > 0 && owner && !statusFilter) {
        hooks.failOwnerListCount -= 1;
        return { status: 'failed', error_kind: 'runner_busy', error: 'simulated transient ownerJobs failure' };
      }
      const verOfIdx = argv.indexOf('--verification-of');
      const verOfFilter = verOfIdx >= 0 ? argv[verOfIdx + 1] : null;
      const list = [...jobs.values()].filter((j) =>
        !hooks.omitJobIdsFromList.has(j.job_id) &&
        (!owner || j.context?.owner === owner) &&
        (!statusFilter || (j.execution_status ?? j.status) === statusFilter) &&
        (!verOfFilter || j.context?.verification_of === verOfFilter));
      return { status: 'completed', jobs: list.map((j) => toListedJob(normalizeCompletedJob(j))), total: list.length, next_offset: null, eof: true };
    }
    if (cmd === 'events') return { status: 'completed', events: [] };
    if (cmd === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    if (cmd === 'products') return { status: 'completed', owner: argv[2], paths: [] };
    return { status: 'completed', jobs: [], total: 0, next_offset: null, eof: true };
  };

  const agent = {
    id: sessionId,
    status: 'idle',
    session: { header: { id: sessionId, cwd: repo }, log },
  };
  const sessionController = {
    resolveAgent: (id) => (id === sessionId ? agent : null),
    sendMessage: async (targetId, message, opts) => {
      notifications.push({ targetId, message, opts });
      return { status: 'sent' };
    },
  };
  const ctx = {
    logger: { warn() {}, info() {} },
    tools: {
      register(tool) { tools.set(tool.name, tool); },
      guard() {},
    },
    systemPrompt: { section() { return () => {}; } },
    on() { return () => {}; },
    get(key) {
      if (key === 'sessionController') return sessionController;
      if (key === 'agents') return new Map([[sessionId, agent]]);
      return undefined;
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => d?.();
    },
  };

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = () => ({ unref: () => {} });
  globalThis.clearInterval = () => {};
  try {
    apply(ctx, {
      ownerDecisions: 'owner', // Existing contradiction cases exercise the owner-decision mode.
      workspaces: [repo],
      stateDir,
      autoVerify,
      closeoutGuard: false,
      taskBriefGuard,
      reviewEvidenceGuard: 'off',
      convergenceGuard: false,
      historicalGapReview: false,
      worktree: {
        repos: [repo],
        root: wtRoot,
        perJob,
      },
    }, runner);
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

  const exec = { agent };
  const readJson = (name, fallback) => {
    try { return JSON.parse(readFileSync(path.join(stateDir, name), 'utf8')); } catch { return fallback; }
  };
  const writeJson = (name, value) => {
    writeFileSync(path.join(stateDir, name), JSON.stringify(value, null, 2));
  };

  const reviewJob = async (jobId, status = 'verified', notes = 'ok') => {
    const job = jobs.get(jobId);
    if (status === 'verified' && Array.isArray(job?.context?.must_verify) && job.context.must_verify.length) {
      pendingHandlers.push(async ({ job: vJob }) => {
        vJob.status = 'completed';
        vJob.execution_status = 'completed';
        vJob.finished_at = vJob.started_at + 1;
        vJob.structured = {
          summary: 'independent verification passed',
          criteria: (vJob.context?.acceptance ?? []).map((c) => ({ criterion: c, status: 'met', evidence: 'verified' })),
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
    const criteria = (job?.context?.acceptance ?? ['c1']).map((c, idx) => ({
      index: idx + 1,
      status: status === 'needs_changes' ? 'not_met' : 'met',
      evidence: `${c}: ok`,
    }));
    return tools.get('codex_review').execute({ job_id: jobId, status, criteria, notes }, exec);
  };

  return {
    tools,
    jobs,
    startedJobs,
    notifications,
    pendingHandlers,
    autoResolveStarts,
    waitJobCalls,
    hooks,
    exec,
    reviewJob,
    readJson,
    writeJson,
    dispose: () => { for (const d of disposers) { try { d(); } catch {} } },
  };
}

function repoCommitsMap(icData, repo) {
  const norm = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  for (const [k, v] of Object.entries(icData?.repos ?? {})) {
    if (norm(k) === norm(repo) || (v?.repo && norm(v.repo) === norm(repo))) {
      if (v && typeof v === 'object' && v.commits && typeof v.commits === 'object') return v.commits;
    }
  }
  return null;
}

// ============================================================================
// 必须修 1: loadFullJob 必须校验 owns(owner, full.context?.owner)，排除自动解冲突/核验单，
//           且 ownerJobs 失败时已合入单解析必须 fail-closed 返回空
// ============================================================================
test('must-fix #1: loadFullJob enforces owns & excludes auto-resolve/verify jobs; ownerJobs failure fails closed', async (t) => {
  await t.test('1A: cross-session waitJob leak via intent-commits and sourceJobId must be blocked', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('mf1a');
    const log = [userEvent('修改 shared2.txt 的第 2 行')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf1a-A', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 的第 2 行' }, h.exec);

      // Register a secret job owned by session B in the shared runner store
      const secretJobId = '20261208-000001-secretB';
      h.jobs.set(secretJobId, {
        job_id: secretJobId,
        cwd: repo,
        status: 'completed',
        execution_status: 'completed',
        verification_status: 'verified',
        started_at: 100,
        finished_at: 101,
        context: {
          owner: 'sess-mf1a-B',
          write: true,
          task: 'SECRET-SESSION-B-TASK-CONTENT',
          acceptance: ['SECRET-SESSION-B-ACCEPTANCE'],
        },
      });

      // J1 finishes immediately; J2 commits on its slot but stays 'running' until after we poison intent-commits.json
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX-A\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: X-A`);
        job.status = 'completed';
        job.execution_status = 'completed';
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nY-A\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: Y-A`);
      });

      const s1 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: '把 shared2.txt 第 2 行改成 X-A',
        scope: ['shared2.txt'], acceptance: ['shared2.txt 第 2 行为 X-A'],
      }, h.exec);
      const s2 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: '把 shared2.txt 第 2 行改成 Y-A',
        scope: ['shared2.txt'], acceptance: ['shared2.txt 第 2 行为 Y-A'],
      }, h.exec);

      await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(s1.job_id, 'verified', 'ok');

      // Poison intent-commits.json so J1's merged commit points to session B's secret job with session_id spoofed to A
      const ic = h.readJson('intent-commits.json', { repos: {} });
      const commits = repoCommitsMap(ic, repo);
      assert.ok(commits && Object.keys(commits).length > 0, 'intent-commits.json must have committed sha entry');
      for (const sha of Object.keys(commits)) {
        commits[sha] = { ...commits[sha], job_id: secretJobId, intent_id: 'I1', session_id: 'sess-mf1a-A' };
      }
      h.writeJson('intent-commits.json', ic);

      // Now complete J2 and also test loadFullJob(sourceJobId) rejecting cross-session waitJob result
      const j2Obj = h.jobs.get(s2.job_id);
      j2Obj.status = 'completed';
      j2Obj.execution_status = 'completed';
      let s2WaitCount = 0;
      h.hooks.waitJobOverride = (jobId) => {
        if (jobId === s2.job_id) {
          s2WaitCount += 1;
          if (s2WaitCount >= 2) {
            return {
              ...j2Obj,
              context: {
                ...j2Obj.context,
                owner: 'sess-mf1a-B',
                task: 'SECRET-INCOMING-SESSION-B-TASK',
                acceptance: ['SECRET-INCOMING-SESSION-B-ACC'],
              },
            };
          }
        }
        return undefined;
      };

      await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1, 'must dispatch AR1');
      assert.ok(s2WaitCount >= 2, 'loadFullJob(sourceJobId) must have been called');
      const ar1Task = h.autoResolveStarts[0].context.task;
      assert.doesNotMatch(ar1Task, /SECRET-SESSION-B-TASK-CONTENT|SECRET-SESSION-B-ACCEPTANCE/,
        'must NOT leak another session job via intent-commits + waitJob');
      assert.doesNotMatch(ar1Task, /SECRET-INCOMING-SESSION-B-TASK|SECRET-INCOMING-SESSION-B-ACC/,
        'loadFullJob must check owns(owner, full.context?.owner) on waitJob result');
    } finally {
      h.dispose();
    }
  });

  await t.test('1B: ownerJobs failure fails closed (no global waitJob for merged jobs) and AR/verify jobs are excluded', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('mf1b');
    const log = [userEvent('修改 shared2.txt 第 2 行')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf1b', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 第 2 行' }, h.exec);

      // J1 completes immediately; J2 & J3 commit on their slots but remain 'running' until their turns
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX1\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: X1`);
        job.status = 'completed';
        job.execution_status = 'completed';
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX2\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: X2`);
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX3\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: X3`);
      });

      const s1 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J1-MERGED-TASK-MARKER 修改 shared2.txt 第 2 行为 X1',
        scope: ['shared2.txt'], acceptance: ['第 2 行为 X1'],
      }, h.exec);
      const s2 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J2-MERGED-TASK-MARKER 修改 shared2.txt 第 2 行为 X2',
        scope: ['shared2.txt'], acceptance: ['第 2 行为 X2'],
      }, h.exec);
      const s3 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J3-INCOMING-TASK-MARKER 修改 shared2.txt 第 2 行为 X3',
        scope: ['shared2.txt'], acceptance: ['第 2 行为 X3'],
      }, h.exec);

      // J1 merges cleanly
      await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(s1.job_id, 'verified', 'ok');

      // Complete J2 -> conflicts -> AR1 dispatched
      const j2Obj = h.jobs.get(s2.job_id);
      j2Obj.status = 'completed';
      j2Obj.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1);

      // Resolve AR1 and merge into intent branch (records AR1 in intent-commits.json)
      const ar1 = h.autoResolveStarts[0];
      try { git(ar1.cwd, 'merge', '--no-edit', ar1.context.routing.auto_resolve_target_branch); } catch {}
      writeFileSync(path.join(ar1.cwd, 'shared2.txt'), 'line1\nX1+X2\nline3\n');
      ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: resolve X1+X2`);
      ar1.status = 'completed';
      ar1.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(ar1.job_id, 'verified', 'AR1 ok');

      // Complete J3 while ownerJobs (list --owner) fails transiently!
      const j3Obj = h.jobs.get(s3.job_id);
      j3Obj.status = 'completed';
      j3Obj.execution_status = 'completed';
      h.hooks.failOwnerListCount = 1;
      h.waitJobCalls.length = 0;
      await h.tools.get('codex_status').execute({ job_id: s3.job_id, wait_seconds: 0 }, h.exec);
      h.hooks.failOwnerListCount = 0;

      assert.equal(h.autoResolveStarts.length, 2, 'J3 conflict must dispatch AR2');
      const ar2Task = h.autoResolveStarts[1].context.task;
      const refBlock = ar2Task.match(/<<<CONFLICTING_JOBS_REFERENCE_START>>>([\s\S]*?)<<<CONFLICTING_JOBS_REFERENCE_END>>>/)?.[1] ?? '';
      assert.doesNotMatch(refBlock, new RegExp(ar1.job_id),
        'must NOT leak previous AR1 into AR2 conflicting-jobs reference block when ownerJobs fails');
      assert.doesNotMatch(refBlock, /自动解决合并冲突（第 1\/2 次尝试）/,
        'must NOT leak previous AR1 prompt into AR2 conflicting-jobs reference block when ownerJobs fails');
      assert.doesNotMatch(refBlock, /J1-MERGED-TASK-MARKER|J2-MERGED-TASK-MARKER/,
        'when ownerJobs fails, merged-job resolution must fail-closed and return empty');
      assert.equal(h.waitJobCalls.includes(ar1.job_id), false,
        'when ownerJobs fails, must NOT fall back to global waitJob lookup for merged jobs');
    } finally {
      h.dispose();
    }
  });

  await t.test('1C: loadFullJob excludes auto-resolve and verification jobs when full waitJob record has flag even if list summary omits it', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('mf1c');
    const log = [userEvent('修改 shared2.txt 第 2 行')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf1c', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 第 2 行' }, h.exec);

      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX1\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: X1`);
        job.status = 'completed';
        job.execution_status = 'completed';
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX2\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: X2`);
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX3\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: X3`);
      });

      const s1 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J1-REAL-TASK-1C 修改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J1-ACC-1C'],
      }, h.exec);
      const s2 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J2-REAL-TASK-1C 修改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J2-ACC-1C'],
      }, h.exec);
      const s3 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J3-REAL-TASK-1C 修改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J3-ACC-1C'],
      }, h.exec);

      await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(s1.job_id, 'verified', 'ok');

      const j2Obj = h.jobs.get(s2.job_id);
      j2Obj.status = 'completed';
      j2Obj.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1);

      const ar1 = h.autoResolveStarts[0];
      try { git(ar1.cwd, 'merge', '--no-edit', ar1.context.routing.auto_resolve_target_branch); } catch {}
      writeFileSync(path.join(ar1.cwd, 'shared2.txt'), 'line1\nX1+X2\nline3\n');
      ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: resolve`);
      ar1.status = 'completed';
      ar1.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(ar1.job_id, 'verified', 'AR1 ok');

      // Simulate list summary omitting auto_resolve flag while full waitJob record still has it
      h.hooks.omitAutoResolveFlagInList.add(ar1.job_id);
      const j3Obj = h.jobs.get(s3.job_id);
      j3Obj.status = 'completed';
      j3Obj.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: s3.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 2);
      const ar2Task = h.autoResolveStarts[1].context.task;
      const refBlock = ar2Task.match(/<<<CONFLICTING_JOBS_REFERENCE_START>>>([\s\S]*?)<<<CONFLICTING_JOBS_REFERENCE_END>>>/)?.[1] ?? '';
      assert.doesNotMatch(refBlock, new RegExp(ar1.job_id),
        'loadFullJob must exclude auto-resolve job from waitJob result even if list summary omitted auto_resolve flag');
      assert.doesNotMatch(refBlock, /自动解决合并冲突（第 1\/2 次尝试）/,
        'loadFullJob must exclude auto-resolve job prompt even if list summary omitted auto_resolve flag');
    } finally {
      h.dispose();
    }
  });
});

// ============================================================================
// 必须修 2: 主路径改为正向匹配 linkedIntent === cid；intent_id 为 null 或
//           job 不在本会话登记里的记录一律排除
// ============================================================================
test('must-fix #2: main path requires linkedIntent === cid and excludes null intent_id or unregistered jobs', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mf2');
  const log = [userEvent('修改 shared2.txt 第 2 行')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf2', log });
  try {
    await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 第 2 行' }, h.exec);

    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nJ1-VAL\nline3\n');
      job.worktree_commit = commit(`${job.job_id}: J1-VAL`);
      job.status = 'completed';
      job.execution_status = 'completed';
    });
    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nJ2-VAL\nline3\n');
      job.worktree_commit = commit(`${job.job_id}: J2-VAL`);
    });

    const s1 = await h.tools.get('codex_run').execute({
      write: true, cwd: repo, intent_id: 'I1',
      task: 'J1-CONFIRMED-INTENT-TASK 改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J1-CONFIRMED-ACC'],
    }, h.exec);
    const s2 = await h.tools.get('codex_run').execute({
      write: true, cwd: repo, intent_id: 'I1',
      task: 'J2-INCOMING-TASK 改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J2-INCOMING-ACC'],
    }, h.exec);

    await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
    await h.reviewJob(s1.job_id, 'verified', 'ok');

    // Add two extra commits on intentBranch touching shared2.txt via a temporary worktree
    const intentBranch = h.jobs.get(s1.job_id).context.routing.worktree_intent_branch;
    const auxWt = path.join(wtRoot, 'aux-mf2');
    git(repo, 'worktree', 'add', auxWt, intentBranch);
    writeFileSync(path.join(auxWt, 'shared2.txt'), 'line1\nJ1-VAL-NULL-ATTR\nline3\n');
    const nullAttrSha = commitAll(auxWt, 'null intent attribution commit');
    writeFileSync(path.join(auxWt, 'shared2.txt'), 'line1\nJ1-VAL-UNREG-ATTR\nline3\n');
    const unregAttrSha = commitAll(auxWt, 'unregistered job attribution commit');
    git(repo, 'worktree', 'remove', '--force', auxWt);

    // Case A: job in session registry with NO intent_id (legacy) and intent_id: null in intent-commits.json
    const nullJobId = '20261208-000010-nulljob';
    h.jobs.set(nullJobId, {
      job_id: nullJobId,
      cwd: repo,
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'verified',
      started_at: 100,
      finished_at: 101,
      context: {
        owner: 'sess-mf2',
        write: true,
        task: 'NULL-INTENT-LEAK-MARKER',
        acceptance: ['NULL-INTENT-ACC'],
      },
    });
    // Case B: job NOT in session registry (omitted from list) even though intent-commits says intent_id: I1
    const unregJobId = '20261208-000011-unregjob';
    h.jobs.set(unregJobId, {
      job_id: unregJobId,
      cwd: repo,
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'verified',
      started_at: 102,
      finished_at: 103,
      context: {
        owner: 'sess-mf2',
        write: true,
        task: 'UNREGISTERED-JOB-LEAK-MARKER',
        acceptance: ['UNREGISTERED-JOB-ACC'],
      },
    });
    h.hooks.omitJobIdsFromList.add(unregJobId);

    const ic = h.readJson('intent-commits.json', { repos: {} });
    const commits = repoCommitsMap(ic, repo);
    assert.ok(commits, 'intent-commits.json must have repo commits map');
    commits[nullAttrSha] = { job_id: nullJobId, intent_id: null, session_id: 'sess-mf2' };
    commits[unregAttrSha] = { job_id: unregJobId, intent_id: 'I1', session_id: 'sess-mf2' };
    h.writeJson('intent-commits.json', ic);

    const j2Obj = h.jobs.get(s2.job_id);
    j2Obj.status = 'completed';
    j2Obj.execution_status = 'completed';
    await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
    assert.equal(h.autoResolveStarts.length, 1);
    const ar1Task = h.autoResolveStarts[0].context.task;
    assert.match(ar1Task, /J1-CONFIRMED-INTENT-TASK/, 'confirmed I1 job J1 must still be included');
    assert.doesNotMatch(ar1Task, /NULL-INTENT-LEAK-MARKER/, 'record with linkedIntent === null must be excluded');
    assert.doesNotMatch(ar1Task, /UNREGISTERED-JOB-LEAK-MARKER/, 'record whose job is not in session registry must be excluded');
  } finally {
    h.dispose();
  }
});

// ============================================================================
// 必须修 3: git 出错在主路径和退回路径都立即 fail-closed 返回空列表（不 break 返残缺集）；
//           退回路径先过滤 failed/cancelled 与无效提交，单张失效提交 continue 不影响后续正常单
// ============================================================================
test('must-fix #3: git errors fail closed (no fallback or partial list); invalid/failed/GCd candidates do not truncate later valid jobs', async (t) => {
  await t.test('3A: main path git log error fails closed instead of falling through to fallback path', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('mf3a');
    const log = [userEvent('修改 shared2.txt 第 2 行')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf3a', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 第 2 行' }, h.exec);

      // J1 runs first & merges; J2 forks from main and stays running until ready
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nJ1-FIRST-STEP\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J1`);
        job.status = 'completed';
        job.execution_status = 'completed';
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nJ2-CONFLICT\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J2`);
      });

      const s1 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J1-SHOULD-NOT-FALLBACK-ON-MAIN-GIT-ERR 改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J1-ACC'],
      }, h.exec);
      const s2 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J2-INCOMING-3A 改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J2-ACC'],
      }, h.exec);

      await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(s1.job_id, 'verified', 'J1 ok');

      // Add an intermediate commit C_bad + top commit C_top on intentBranch (neither in sessionJobList!)
      // Corrupt C_bad's tree so `git log incomingRef..intentRef -- shared2.txt` exits 128,
      // while J1's tree and intentBranch HEAD's tree stay intact!
      const intentBranch = h.jobs.get(s1.job_id).context.routing.worktree_intent_branch;
      const auxWt = path.join(wtRoot, 'aux-mf3a');
      git(repo, 'worktree', 'add', auxWt, intentBranch);
      writeFileSync(path.join(auxWt, 'shared2.txt'), 'line1\nMID-CORRUPT-STEP\nline3\n');
      const badSha = commitAll(auxWt, 'intermediate commit with tree to delete');
      const badTree = git(repo, 'rev-parse', `${badSha}^{tree}`).trim();
      writeFileSync(path.join(auxWt, 'shared2.txt'), 'line1\nTOP-INTACT-STEP\nline3\n');
      commitAll(auxWt, 'top commit with intact tree');
      git(repo, 'worktree', 'remove', '--force', auxWt);

      const treeObjPath = path.join(repo, '.git', 'objects', badTree.slice(0, 2), badTree.slice(2));
      assert.ok(existsSync(treeObjPath), 'badTree loose object must exist');
      chmodSync(treeObjPath, 0o666);
      rmSync(treeObjPath, { force: true });

      const j2Obj = h.jobs.get(s2.job_id);
      j2Obj.status = 'completed';
      j2Obj.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1);
      const ar1Task = h.autoResolveStarts[0].context.task;
      assert.doesNotMatch(ar1Task, /J1-SHOULD-NOT-FALLBACK-ON-MAIN-GIT-ERR/,
        'main path git log failure must fail-closed with empty merged list instead of falling through to fallback path');
    } finally {
      h.dispose();
    }
  });

  await t.test('3B: fallback path git error fails closed instead of breaking with partial merged list', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('mf3b');
    const log = [userEvent('修改 shared2.txt 第 2 行')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf3b', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 第 2 行' }, h.exec);

      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nJ1-PARTIAL\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J1`);
        job.status = 'completed';
        job.execution_status = 'completed';
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nJ2-INCOMING\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J2`);
      });

      const s1 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J1-PARTIAL-LIST-LEAK-MARKER 改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J1-ACC'],
      }, h.exec);
      const s2 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J2-INCOMING-3B 改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J2-ACC'],
      }, h.exec);

      await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(s1.job_id, 'verified', 'J1 ok');

      // Create an unmerged commit on a side branch and corrupt its loose commit object so checking it fails with exit 128
      const sideWt = path.join(wtRoot, 'side-corrupt-3b');
      git(repo, 'worktree', 'add', '-b', 'side-corrupt', sideWt, 'main');
      writeFileSync(path.join(sideWt, 'other.txt'), 'side-corrupt-content\n');
      const corruptSha = commitAll(sideWt, 'side corrupt commit');
      git(repo, 'worktree', 'remove', '--force', sideWt);
      const corruptObjPath = path.join(repo, '.git', 'objects', corruptSha.slice(0, 2), corruptSha.slice(2));
      assert.ok(existsSync(corruptObjPath), 'corruptSha loose object must exist');
      chmodSync(corruptObjPath, 0o666);
      writeFileSync(corruptObjPath, 'NOT-VALID-ZLIB-CORRUPT-OBJECT');

      // Register J_corrupt AFTER J1 in jobs map (so fallback adds J1 first, then hits git error on J_corrupt)
      const corruptJobId = '20261208-235950-corrupt';
      h.jobs.set(corruptJobId, {
        job_id: corruptJobId,
        cwd: repo,
        status: 'completed',
        execution_status: 'completed',
        verification_status: 'verified',
        worktree_commit: corruptSha,
        started_at: Math.floor(Date.now() / 1000) + 1000,
        finished_at: Math.floor(Date.now() / 1000) + 1001,
        context: {
          owner: 'sess-mf3b',
          write: true,
          intent_id: 'I1',
          routing: { intent_id: 'I1', worktree_repo: repo },
          task: 'CORRUPT-JOB-3B',
          acceptance: ['CORRUPT-ACC'],
        },
      });

      // Clear intent-commits.json so main path succeeds with 0 hits and enters fallback path
      h.writeJson('intent-commits.json', { version: 1, repos: {} });

      const j2Obj = h.jobs.get(s2.job_id);
      j2Obj.status = 'completed';
      j2Obj.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1);
      const ar1Task = h.autoResolveStarts[0].context.task;
      assert.doesNotMatch(ar1Task, /J1-PARTIAL-LIST-LEAK-MARKER/,
        'fallback path git error on later candidate must fail-closed with empty merged list, not break and return partial [J1]');
    } finally {
      h.dispose();
    }
  });

  await t.test('3C: fallback path filters failed/cancelled & invalid commits and continues past single GCd commit to keep later J1', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('mf3c');
    const log = [userEvent('修改 shared2.txt 第 2 行')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf3c', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 第 2 行' }, h.exec);

      // Put a failed job with missing commit AND a completed job with GC'd commit BEFORE J1 in jobs map!
      const failedJobId = '20261208-000001-failed0';
      h.jobs.set(failedJobId, {
        job_id: failedJobId,
        cwd: repo,
        status: 'failed',
        execution_status: 'failed',
        worktree_commit: '1111111111111111111111111111111111111111',
        started_at: 10,
        context: {
          owner: 'sess-mf3c',
          write: true,
          intent_id: 'I1',
          routing: { intent_id: 'I1', worktree_repo: repo },
          task: 'FAILED-JOB-0',
          acceptance: ['FAILED-ACC'],
        },
      });
      const gcdJobId = '20261208-000002-gcd0000';
      h.jobs.set(gcdJobId, {
        job_id: gcdJobId,
        cwd: repo,
        status: 'completed',
        execution_status: 'completed',
        verification_status: 'verified',
        worktree_commit: '2222222222222222222222222222222222222222',
        started_at: 20,
        finished_at: 21,
        context: {
          owner: 'sess-mf3c',
          write: true,
          intent_id: 'I1',
          routing: { intent_id: 'I1', worktree_repo: repo },
          task: 'GCD-JOB-0',
          acceptance: ['GCD-ACC'],
        },
      });

      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nJ1-AFTER-GC\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J1`);
        job.status = 'completed';
        job.execution_status = 'completed';
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nJ2-AFTER-GC\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J2`);
      });

      const s1 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J1-SURVIVES-MISSING-PRIOR-COMMITS 改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J1-SURVIVES-ACC'],
      }, h.exec);
      const s2 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J2-INCOMING-3C 改 shared2.txt', scope: ['shared2.txt'], acceptance: ['J2-ACC'],
      }, h.exec);

      await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(s1.job_id, 'verified', 'J1 ok');

      // Clear intent-commits.json to force fallback path
      h.writeJson('intent-commits.json', { version: 1, repos: {} });

      const j2Obj = h.jobs.get(s2.job_id);
      j2Obj.status = 'completed';
      j2Obj.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1);
      const ar1Task = h.autoResolveStarts[0].context.task;
      assert.match(ar1Task, /J1-SURVIVES-MISSING-PRIOR-COMMITS/,
        'missing/GCd commit on an earlier candidate must only skip that candidate (continue) and NOT drop later valid J1');
    } finally {
      h.dispose();
    }
  });
});

// ============================================================================
// 必须修 4: mergeIntent 重入 job_to_intent 解冲突必须同时核对 job_id/分支/槽位
//           （对不上走新冲突首次解冲突），且透传 conflict_key 保证原话未变守卫生效
// ============================================================================
test('must-fix #4: mergeIntent strictly matches job_id+branch+slot_id (dispatches fresh on mismatch) and forwards conflict_key', async (t) => {
  await t.test('4A: reused slot_id for new job J3 must NOT match stale J2 contradictory/reset record and must dispatch fresh for J3', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('mf4a');
    const log = [userEvent('修改 shared2.txt 和 other.txt')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf4a', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '修改shared2', quote: '修改 shared2.txt 和 other.txt' }, h.exec);

      // J1 modifies both shared2.txt and other.txt and merges to intentBranch
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX-S1\nline3\n');
        writeFileSync(path.join(cwd, 'other.txt'), 'other-from-J1\n');
        job.worktree_commit = commit(`${job.job_id}: J1`);
        job.status = 'completed';
        job.execution_status = 'completed';
      });
      // J2 modifies shared2.txt (conflicts)
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nY-S2\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J2`);
      });

      const s1 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J1 修改 shared2.txt 和 other.txt', scope: ['shared2.txt', 'other.txt'], acceptance: ['J1 ok'],
      }, h.exec);
      const s2 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: 'J2 修改 shared2.txt 内容', scope: ['shared2.txt'], acceptance: ['J2 ok'],
      }, h.exec);

      await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(s1.job_id, 'verified', 'J1 ok');

      // Complete & settle J2 -> conflict -> AR1 dispatched -> AR1 reports contradiction
      const j2Obj = h.jobs.get(s2.job_id);
      j2Obj.status = 'completed';
      j2Obj.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1);
      const ar1 = h.autoResolveStarts[0];
      ar1.status = 'completed';
      ar1.execution_status = 'completed';
      ar1.report = makeJobContradictionReport(ar1);
      ar1.structured = ar1.report;
      await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);

      // Now simulate J2 was resolved manually and its slot-1 was recycled & reused by a brand new job J3
      // conflicting on other.txt with a new branch B_J3!
      const jwt = h.readJson('job-worktrees.json', { slots: {} });
      const j2SlotKey = Object.keys(jwt.slots).find((k) => jwt.slots[k].job_id === s2.job_id);
      assert.ok(j2SlotKey, 'must find J2 conflict slot');
      const j2Slot = jwt.slots[j2SlotKey];
      const reusedSlotId = j2Slot.slot_id;

      // Create real branch B_J3 with a conflicting commit on other.txt from main
      const j3Branch = `${j2Slot.branch}-j3`;
      const j3Wt = path.join(wtRoot, 'j3-reuse-4a');
      git(repo, 'worktree', 'add', '-b', j3Branch, j3Wt, 'main');
      writeFileSync(path.join(j3Wt, 'other.txt'), 'other-from-J3\n');
      const j3Commit = commitAll(j3Wt, 'J3: edit other.txt');
      git(repo, 'worktree', 'remove', '--force', j3Wt);

      const j3Id = '20261208-000099-j3reuse';
      h.jobs.set(j3Id, {
        job_id: j3Id,
        cwd: j2Slot.path,
        status: 'completed',
        execution_status: 'completed',
        verification_status: 'unreviewed',
        worktree_commit: j3Commit,
        started_at: Math.floor(Date.now() / 1000) + 50,
        finished_at: Math.floor(Date.now() / 1000) + 51,
        context: {
          owner: 'sess-mf4a',
          write: true,
          intent_id: 'I1',
          routing: { intent_id: 'I1', worktree_repo: repo },
          task: 'J3 修改 other.txt 为 other-from-J3',
          acceptance: ['other.txt 含 other-from-J3'],
        },
      });
      jwt.slots[j2SlotKey] = {
        ...j2Slot,
        slot_id: reusedSlotId,
        job_id: j3Id,
        branch: j3Branch,
        commit: j3Commit,
        status: 'conflict',
        conflict_files: ['other.txt'],
      };
      h.writeJson('job-worktrees.json', jwt);

      // Trigger mergeIntent while stale J2 record is still 'contradictory' in autoResolveStore
      await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
      assert.equal(h.autoResolveStarts.length, 2,
        'J3 reusing slot-1 must NOT be blocked by J2 contradictory record; must dispatch fresh AR for J3');
      const arJ3 = h.autoResolveStarts[1];
      assert.equal(arJ3.context.routing.auto_resolve_source_job_id, j3Id, 'fresh AR must target J3, not stale J2');
      assert.equal(arJ3.context.routing.auto_resolve_target_branch, j3Branch, 'fresh AR must merge J3 branch, not stale J2 branch');
      assert.deepEqual(arJ3.scope, ['other.txt'], 'fresh AR scope must be J3 conflict files [other.txt], not J2 [shared2.txt]');
    } finally {
      h.dispose();
    }
  });

  await t.test('4B: mergeIntent passes rec.conflict_key so unchanged-quote guard still holds when rec.source_job_id is null', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('mf4b');
    const log = [userEvent('修改 shared2.txt 第 2 行')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-mf4b', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 第 2 行' }, h.exec);

      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX-4B\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J1`);
        job.status = 'completed';
        job.execution_status = 'completed';
      });
      h.pendingHandlers.push(async ({ job, cwd, commit }) => {
        writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nY-4B\nline3\n');
        job.worktree_commit = commit(`${job.job_id}: J2`);
      });

      const s1 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: '把 shared2.txt 第 2 行改成 X-4B', scope: ['shared2.txt'], acceptance: ['X-4B'],
      }, h.exec);
      const s2 = await h.tools.get('codex_run').execute({
        write: true, cwd: repo, intent_id: 'I1',
        task: '把 shared2.txt 第 2 行改成 Y-4B', scope: ['shared2.txt'], acceptance: ['Y-4B'],
      }, h.exec);

      await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(s1.job_id, 'verified', 'J1 ok');

      const j2Obj = h.jobs.get(s2.job_id);
      j2Obj.status = 'completed';
      j2Obj.execution_status = 'completed';
      await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1);
      const ar1 = h.autoResolveStarts[0];
      ar1.status = 'completed';
      ar1.execution_status = 'completed';
      ar1.report = makeJobContradictionReport(ar1);
      ar1.structured = ar1.report;
      await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);

      // Simulate legacy/incomplete contradictory record where source_job_id is null and key is 'job_to_intent::shared2.txt'
      const arData = h.readJson('intent-autoresolve.json', { entries: {} });
      const entryKey = Object.keys(arData.entries)[0];
      assert.ok(entryKey, 'must have autoResolve entry');
      const oldKey = Object.keys(arData.entries[entryKey].conflicts)[0];
      const oldRec = arData.entries[entryKey].conflicts[oldKey];
      const legacyKey = 'job_to_intent::shared2.txt';
      delete arData.entries[entryKey].conflicts[oldKey];
      arData.entries[entryKey].conflicts[legacyKey] = {
        ...oldRec,
        conflict_key: legacyKey,
        source_job_id: null,
      };
      h.writeJson('intent-autoresolve.json', arData);

      // Call codex_worktree(merge) WITHOUT appending any new user quote!
      await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
      assert.equal(h.autoResolveStarts.length, 1,
        'must pass rec.conflict_key so hasQuoteSnapshotChanged blocks re-dispatch when quotes are unchanged');
      const mhEntry = Object.values(h.readJson('merge-health.json', { entries: {} }).entries ?? {})
        .find((e) => e.intent_id === 'I1' && e.source === 'intent_merge');
      assert.equal(mhEntry?.reason, 'auto_resolve_contradictory_jobs',
        'merge-health must NOT be overwritten when quotes are unchanged');
    } finally {
      h.dispose();
    }
  });
});

// ============================================================================
// 建议 1: codex_run_batch 守卫对空串/null 占位整批拒绝；存在未合并旧 conv 分支时
//         与单张 codex_run 续接规则一致（不死结）
// ============================================================================
test('suggestion #1: batch guard rejects empty/null intent_id as whole batch and aligns with single codex_run on pending legacy conv', async (t) => {
  await t.test('1A: empty string or null jobs[1].intent_id rejects entire batch with multi-intent error (0 jobs dispatched)', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('sug1a');
    const log = [userEvent('做任务一和任务二')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-sug1a', log });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '任务一', quote: '做任务一' }, h.exec);
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '任务二', quote: '任务二' }, h.exec);

      await assert.rejects(
        () => h.tools.get('codex_run_batch').execute({
          jobs: [
            { write: true, cwd: repo, intent_id: 'I1', task: '改 shared2.txt 文件', scope: ['shared2.txt'], acceptance: ['shared2.txt 已更新'] },
            { write: true, cwd: repo, intent_id: '', task: '改 other.txt 文件', scope: ['other.txt'], acceptance: ['other.txt 已更新'] },
          ],
        }, h.exec),
        /本会话有多个目的，批量派单请给每张单分别写 intent_id.*jobs\[1\]/,
        'empty string intent_id must be rejected by batch guard with multi-intent message',
      );
      assert.equal(h.startedJobs.length, 0, 'empty string must reject entire batch without dispatching jobs[0]');

      await assert.rejects(
        () => h.tools.get('codex_run_batch').execute({
          jobs: [
            { write: true, cwd: repo, intent_id: 'I1', task: '改 shared2.txt 文件', scope: ['shared2.txt'], acceptance: ['shared2.txt 已更新'] },
            { write: true, cwd: repo, intent_id: null, task: '改 other.txt 文件', scope: ['other.txt'], acceptance: ['other.txt 已更新'] },
          ],
        }, h.exec),
        /本会话有多个目的，批量派单请给每张单分别写 intent_id.*jobs\[1\]/,
        'null intent_id must be rejected by batch guard with multi-intent message',
      );
      assert.equal(h.startedJobs.length, 0, 'null intent_id must reject entire batch without dispatching jobs[0]');
    } finally {
      h.dispose();
    }
  });

  await t.test('1B: pending unmerged legacy conv branch with >=2 queued intents allows batch without intent_id (no deadlock)', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('sug1b');
    const log = [userEvent('先做旧分支，再开新目的甲和新目的乙')];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-sug1b', log });
    try {
      // Create an open legacy conv/<tag> worktree with an unmerged commit ahead of main
      const legacyBranch = 'conv/sess-sug1b';
      const legacyPath = path.join(wtRoot, 'legacy-conv');
      git(repo, 'worktree', 'add', '-b', legacyBranch, legacyPath, 'main');
      writeFileSync(path.join(legacyPath, 'legacy.txt'), 'legacy-unmerged\n');
      commitAll(legacyPath, 'legacy unmerged commit on conv branch');
      const wtKey = `sess-sug1b::${path.resolve(repo).toLowerCase()}`;
      h.writeJson('session-worktrees.json', {
        [wtKey]: {
          session_id: 'sess-sug1b',
          repo,
          path: legacyPath,
          branch: legacyBranch,
          base_branch: 'main',
          status: 'open',
          created_at: Date.now(),
        },
      });

      // Open 2 queued intents (neither has an intent branch yet)
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '新目的甲', quote: '再开新目的甲' }, h.exec);
      await h.tools.get('codex_intent').execute({ action: 'open', tag: '新目的乙', quote: '新目的乙' }, h.exec);

      // Confirm that passing intent_id WOULD be rejected by the legacy-conv guard (proving the deadlock if batch guard demanded intent_id)
      const withIntentRes = await h.tools.get('codex_run_batch').execute({
        jobs: [
          { write: true, cwd: repo, intent_id: 'I1', task: '带目的1尝试改 shared2.txt', scope: ['shared2.txt'], acceptance: ['shared2.txt 已更新'] },
          { write: true, cwd: repo, intent_id: 'I2', task: '带目的2尝试改 other.txt', scope: ['other.txt'], acceptance: ['other.txt 已更新'] },
        ],
      }, h.exec);
      assert.match(withIntentRes.results[0].error || '', /旧分支 .* 还有未合并改动/);
      assert.match(withIntentRes.results[1].error || '', /旧分支 .* 还有未合并改动/);

      // Dispatching batch of 2 write jobs WITHOUT intent_id must NOT deadlock; must follow single codex_run legacy conv continuation
      const res = await h.tools.get('codex_run_batch').execute({
        jobs: [
          { write: true, cwd: repo, task: '在旧分支继续改 shared2.txt', scope: ['shared2.txt'], acceptance: ['shared2.txt 已更新'] },
          { write: true, cwd: repo, task: '在旧分支继续改 other.txt', scope: ['other.txt'], acceptance: ['other.txt 已更新'] },
        ],
      }, h.exec);
      assert.equal(res.results.length, 2);
      assert.ok(res.results[0].job_id, `jobs[0] must dispatch cleanly: ${JSON.stringify(res.results[0])}`);
      assert.ok(res.results[1].job_id, `jobs[1] must dispatch cleanly: ${JSON.stringify(res.results[1])}`);
    } finally {
      h.dispose();
    }
  });
});

// ============================================================================
// 建议 2: 同目的矛盾转等你后，codex_status 对原冲突单的回执改为提示
//         “等待用户决定怎么合”，不再提示派解冲突写单
// ============================================================================
test('suggestion #2: codex_status for original conflicting job prompts waiting for user decision instead of dispatching conflict-resolve job', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('sug2');
  const log = [userEvent('修改 shared2.txt 第 2 行')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'sess-sug2', log });
  try {
    await h.tools.get('codex_intent').execute({ action: 'open', tag: '改shared2', quote: '修改 shared2.txt 第 2 行' }, h.exec);

    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX-S2\nline3\n');
      job.worktree_commit = commit(`${job.job_id}: J1`);
      job.status = 'completed';
      job.execution_status = 'completed';
    });
    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nY-S2\nline3\n');
      job.worktree_commit = commit(`${job.job_id}: J2`);
    });

    const s1 = await h.tools.get('codex_run').execute({
      write: true, cwd: repo, intent_id: 'I1',
      task: '把 shared2.txt 第 2 行改成 X-S2', scope: ['shared2.txt'], acceptance: ['X-S2'],
    }, h.exec);
    const s2 = await h.tools.get('codex_run').execute({
      write: true, cwd: repo, intent_id: 'I1',
      task: '把 shared2.txt 第 2 行改成 Y-S2', scope: ['shared2.txt'], acceptance: ['Y-S2'],
    }, h.exec);

    await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
    await h.reviewJob(s1.job_id, 'verified', 'J1 ok');

    const j2Obj = h.jobs.get(s2.job_id);
    j2Obj.status = 'completed';
    j2Obj.execution_status = 'completed';
    await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
    assert.equal(h.autoResolveStarts.length, 1);
    const ar1 = h.autoResolveStarts[0];
    ar1.status = 'completed';
    ar1.execution_status = 'completed';
    ar1.report = makeJobContradictionReport(ar1);
    ar1.structured = ar1.report;
    await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);

    // Now query codex_status for the original conflicting job J2 again!
    const j2Status = await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
    const receipt = `${j2Status.next || ''}\n${j2Status.rendered || ''}`;
    assert.match(receipt, /等待用户决定怎么合/, 'receipt must tell planner to wait for user decision');
    assert.doesNotMatch(receipt, /派一单解冲突写单|直接对 .* 调 codex_continue/,
      'receipt must NOT prompt dispatching another conflict-resolution write job or codex_continue for the conflict');
  } finally {
    h.dispose();
  }
});
