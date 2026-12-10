import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { USER_ONLY_MERGE_REASONS, computeIntentState } from './intent.mjs';
import { createMergeHealthStore } from './purpose.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-batch-job-conflict-265-')));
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
  return `${ymd}-${hms}-b${String(seq).padStart(5, '0')}`;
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
  let promptProvider = null;

  const toListedJob = (j) => {
    const routing = j.context?.routing ?? {};
    const listedCtx = {
      owner: j.context?.owner,
      write: j.context?.write,
      // Mimic codex_runner.py list_jobs: first line of task only, no acceptance array
      task: typeof j.context?.task === 'string' ? j.context.task.trim().split(/\r?\n/)[0].slice(0, 160) : '',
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
    systemPrompt: {
      section(def) {
        if (def?.name === 'codex-conductor:planner') promptProvider = def.text;
        return () => {};
      },
    },
    on() { return () => {}; },
    get(key) {
      if (key === 'sessionController') return sessionController;
      if (key === 'agents') return new Map([[sessionId, agent]]);
      if (key === 'systemPrompt') return ctx.systemPrompt;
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

  const reviewJob = async (jobId, status = 'verified', notes = 'ok') => {
    const job = jobs.get(jobId);
    if (status === 'verified' && Array.isArray(job?.context?.must_verify) && job.context.must_verify.length) {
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
    exec,
    reviewJob,
    getSystemPrompt: () => (typeof promptProvider === 'function' ? promptProvider({ scope: { id: sessionId, session: { header: { id: sessionId, cwd: repo }, log } } }) : ''),
    readMergeHealth: () => {
      try { return JSON.parse(readFileSync(path.join(stateDir, 'merge-health.json'), 'utf8')); } catch { return { entries: {} }; }
    },
    readAutoResolveStore: () => {
      try { return JSON.parse(readFileSync(path.join(stateDir, 'intent-autoresolve.json'), 'utf8')); } catch { return { entries: {}, closed_contradiction_jobs: {} }; }
    },
    readJobWorktrees: () => {
      try { return JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')); } catch { return { slots: {} }; }
    },
    dispose: () => { for (const d of disposers) { try { d(); } catch {} } },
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

// ============================================================================
// Test 1: Scenario B — 2 unfinished intents, codex_run_batch with only top-level
// intent_id + 2 write jobs MUST reject; per-job intent_id attaches to I1 and I2.
// ============================================================================
test('Scenario B: >=2 unfinished intents + >=2 write jobs in codex_run_batch rejects top-level-only intent_id and accepts per-job intent_id', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('scenario-b-batch-intent');
  const sessionId = 'session-scenario-b';
  const log = [userEvent('shared2.txt 第 2 行改成 X，末尾加 X-done；另外把 shared2.txt 第 2 行改成 Y，末尾加 Y-done')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  try {
    await h.tools.get('codex_intent').execute({
      action: 'open',
      quote: 'shared2.txt 第 2 行改成 X，末尾加 X-done',
      tag: '改X加Xdone',
    }, h.exec);
    await h.tools.get('codex_intent').execute({
      action: 'open',
      quote: '把 shared2.txt 第 2 行改成 Y，末尾加 Y-done',
      tag: '改Y加Ydone',
    }, h.exec);

    const batchTool = h.tools.get('codex_run_batch');

    // 1) Only top-level intent_id="I1" for 2 write jobs -> MUST be rejected with clear guidance and start 0 jobs
    await assert.rejects(
      () => batchTool.execute({
        intent_id: 'I1',
        jobs: [
          {
            task: '把 shared2.txt 第 2 行改成 X，并在末尾追加一行 X-done',
            acceptance: ['shared2.txt 第 2 行为 X 且末尾有 X-done'],
            write: true,
            cwd: repo,
            scope: ['shared2.txt'],
          },
          {
            task: '把 shared2.txt 第 2 行改成 Y，并在末尾追加一行 Y-done',
            acceptance: ['shared2.txt 第 2 行为 Y 且末尾有 Y-done'],
            write: true,
            cwd: repo,
            scope: ['shared2.txt'],
          },
        ],
      }, h.exec),
      (err) => {
        assert.match(
          err.message,
          /本会话有多个目的，批量派单请给每张单分别写 intent_id（例如 jobs\[0\]\.intent_id="I1"、jobs\[1\]\.intent_id="I2"）/,
        );
        return true;
      },
    );
    assert.equal(h.startedJobs.length, 0, 'rejected batch must not start any job');

    // 2) Partial explicit (jobs[0] has intent_id, jobs[1] relies on top-level) -> ALSO rejected
    await assert.rejects(
      () => batchTool.execute({
        intent_id: 'I1',
        jobs: [
          {
            intent_id: 'I1',
            task: '把 shared2.txt 第 2 行改成 X，并在末尾追加一行 X-done',
            acceptance: ['shared2.txt 第 2 行为 X 且末尾有 X-done'],
            write: true,
            cwd: repo,
            scope: ['shared2.txt'],
          },
          {
            task: '把 shared2.txt 第 2 行改成 Y，并在末尾追加一行 Y-done',
            acceptance: ['shared2.txt 第 2 行为 Y 且末尾有 Y-done'],
            write: true,
            cwd: repo,
            scope: ['shared2.txt'],
          },
        ],
      }, h.exec),
      /本会话有多个目的，批量派单请给每张单分别写 intent_id/,
    );
    assert.equal(h.startedJobs.length, 0);

    // 3) Per-job intent_id: jobs[0] -> I1, jobs[1] -> I2 -> dispatches both to respective intents
    const res = await batchTool.execute({
      jobs: [
        {
          intent_id: 'I1',
          task: '把 shared2.txt 第 2 行改成 X，并在末尾追加一行 X-done',
          acceptance: ['shared2.txt 第 2 行为 X 且末尾有 X-done'],
          write: true,
          cwd: repo,
          scope: ['shared2.txt'],
        },
        {
          intent_id: 'I2',
          task: '把 shared2.txt 第 2 行改成 Y，并在末尾追加一行 Y-done',
          acceptance: ['shared2.txt 第 2 行为 Y 且末尾有 Y-done'],
          write: true,
          cwd: repo,
          scope: ['shared2.txt'],
        },
      ],
    }, h.exec);

    assert.equal(res.succeeded, 2);
    assert.equal(res.failed, 0);
    const job0 = h.jobs.get(res.results[0].job_id);
    const job1 = h.jobs.get(res.results[1].job_id);
    assert.equal(job0.context.routing.intent_id, 'I1', 'jobs[0] must bind to I1');
    assert.equal(job1.context.routing.intent_id, 'I2', 'jobs[1] must bind to I2');
    assert.match(job0.context.routing.worktree_intent_branch, /\/I1$/);
    assert.match(job1.context.routing.worktree_intent_branch, /\/I2$/);

    // 4) Invalid jobs[i].intent_id uses the same validation as codex_run (rejects bad item, keeps valid item)
    const mixedInvalid = await batchTool.execute({
      jobs: [
        {
          intent_id: 'I99',
          task: '尝试挂到不存在的目的 I99 修改 other.txt',
          acceptance: ['更新完成'],
          write: true,
          cwd: repo,
          scope: ['other.txt'],
        },
        {
          intent_id: 'I2',
          task: '在目的 I2 下更新 other.txt 补充说明内容',
          acceptance: ['更新完成'],
          write: true,
          cwd: repo,
          scope: ['other.txt'],
        },
      ],
    }, h.exec);
    assert.equal(mixedInvalid.failed, 1);
    assert.equal(mixedInvalid.succeeded, 1);
    assert.match(mixedInvalid.results[0].error, /目的 I99 不存在/);
    assert.equal(h.jobs.get(mixedInvalid.results[1].job_id).context.routing.intent_id, 'I2');
  } finally {
    h.dispose();
  }
});

// ============================================================================
// Test 2: Exemptions (single unfinished intent, read-only jobs, single-writer batch)
// + tool descriptions & planner rules sync.
// ============================================================================
test('batch intent guard exemptions (single intent / read-only / single write job) and planner/tool doc sync', async () => {
  // Part A: Single unfinished intent session with 2 write jobs + top-level intent_id succeeds
  {
    const { repo, stateDir, wtRoot } = createTempRepo('exempt-single-intent');
    const h = createPluginHarness({
      repo,
      stateDir,
      wtRoot,
      sessionId: 'session-exempt-single',
      log: [userEvent('把 shared2.txt 和 other.txt 都更新一下')],
    });
    try {
      await h.tools.get('codex_intent').execute({
        action: 'open',
        quote: '把 shared2.txt 和 other.txt 都更新一下',
        tag: 'shared2更新',
      }, h.exec);

      const res = await h.tools.get('codex_run_batch').execute({
        intent_id: 'I1',
        jobs: [
          { task: '更新 shared2.txt 添加第一部分内容', acceptance: ['shared2.txt 更新完成'], write: true, cwd: repo, scope: ['shared2.txt'] },
          { task: '更新 other.txt 添加第二部分内容', acceptance: ['other.txt 更新完成'], write: true, cwd: repo, scope: ['other.txt'] },
        ],
      }, h.exec);
      assert.equal(res.succeeded, 2);
      assert.equal(h.jobs.get(res.results[0].job_id).context.routing.intent_id, 'I1');
      assert.equal(h.jobs.get(res.results[1].job_id).context.routing.intent_id, 'I1');
    } finally {
      h.dispose();
    }
  }

  // Part B: 2 unfinished intents — read-only batch and single-writer batch are unaffected; also verify doc/prompt sync
  {
    const { repo, stateDir, wtRoot } = createTempRepo('exempt-multi-intent');
    const h = createPluginHarness({
      repo,
      stateDir,
      wtRoot,
      sessionId: 'session-exempt-multi',
      log: [userEvent('改 shared2.txt；另外改 other.txt')],
    });
    try {
      await h.tools.get('codex_intent').execute({ action: 'open', quote: '改 shared2.txt', tag: '改shared2' }, h.exec);
      await h.tools.get('codex_intent').execute({ action: 'open', quote: '改 other.txt', tag: '改other' }, h.exec);

      const batchTool = h.tools.get('codex_run_batch');

      // 2 read-only jobs without any intent_id -> allowed
      const roRes = await batchTool.execute({
        jobs: [
          { task: '只读检查 shared2.txt 的当前内容并记录行数', acceptance: ['给出 shared2.txt 内容'], write: false, cwd: repo },
          { task: '只读检查 other.txt 的当前内容并记录行数', acceptance: ['给出 other.txt 内容'], write: false, cwd: repo },
        ],
      }, h.exec);
      assert.equal(roRes.succeeded, 2);

      // 1 write job + 1 read-only job with top-level intent_id -> allowed (only 1 write job in batch)
      const singleWriterRes = await batchTool.execute({
        intent_id: 'I2',
        jobs: [
          { task: '只读核对 shared2.txt 是否存在多余空行', acceptance: ['给出核对结果'], write: false, cwd: repo },
          { task: '更新 other.txt 的内容并保持格式整洁', acceptance: ['other.txt 更新完成'], write: true, cwd: repo, scope: ['other.txt'] },
        ],
      }, h.exec);
      assert.equal(singleWriterRes.succeeded, 2);
      assert.equal(h.jobs.get(singleWriterRes.results[1].job_id).context.routing.intent_id, 'I2');

      // 2 explicit write jobs + 1 read-only job without intent_id -> allowed (read-only exempt)
      const mixedExplicitRes = await batchTool.execute({
        jobs: [
          { intent_id: 'I1', task: '更新 shared2.txt 内容供核对并保持格式', acceptance: ['shared2.txt 更新完成'], write: true, cwd: repo, scope: ['shared2.txt'] },
          { intent_id: 'I2', task: '再次更新 other.txt 补充注释并核对', acceptance: ['other.txt 注释补充完成'], write: true, cwd: repo, scope: ['other.txt'] },
          { task: '只读查看仓库文件列表并汇报结果', acceptance: ['列出仓库主要文件'], write: false, cwd: repo },
        ],
      }, h.exec);
      assert.equal(mixedExplicitRes.succeeded, 3, `expected 3 succeeded, got ${JSON.stringify(mixedExplicitRes.results)}`);

      // Tool descriptions, docs/planner-intents.md, and PLANNER_WORKFLOW system prompt all sync the rule
      assert.match(batchTool.description, /jobs\[i\]\.intent_id|jobs\[0\]\.intent_id/);
      assert.match(batchTool.parameters.properties.intent_id.description, /jobs\[i\]\.intent_id/);
      const intentsDoc = readFileSync(new URL('./docs/planner-intents.md', import.meta.url), 'utf8');
      assert.match(intentsDoc, /codex_run_batch/);
      assert.match(intentsDoc, /jobs\[i\]\.intent_id|每张写入单.*intent_id/);
      const sysPrompt = h.getSystemPrompt();
      assert.match(sysPrompt, /codex_run_batch/);
      assert.match(sysPrompt, /jobs\[i\]\.intent_id|每张写入单.*intent_id/);
    } finally {
      h.dispose();
    }
  }
});

// ============================================================================
// Test 3: job_to_intent conflict — prompt includes both conflicting jobs' briefs
// & keep-both-sides rules; structured contradiction -> waiting_user with new copy,
// slot discarded & not merged; after append, retries auto-resolve and merges cleanly.
// ============================================================================
test('job_to_intent conflict: includes both job briefs, enters waiting_user with new copy on contradiction, discards slot, and retries after append', async () => {
  // Unit assertions on new reason code in intent.mjs and purpose.mjs
  assert.ok(USER_ONLY_MERGE_REASONS.has('auto_resolve_contradictory_jobs'), 'auto_resolve_contradictory_jobs must be in USER_ONLY_MERGE_REASONS');
  const unitState = computeIntentState(
    { id: 'I1', lifecycle: 'active', tag: '改shared2' },
    { mergeIssues: [{ status: 'blocked', reason: 'auto_resolve_contradictory_jobs', files: ['shared2.txt'] }] },
  );
  assert.equal(unitState.state, 'waiting_user');
  assert.match(unitState.reason, /同一目的里的两张任务单对同一处的要求互相矛盾，需你决定/);

  const { repo, stateDir, wtRoot } = createTempRepo('job-to-intent-contra');
  const sessionId = 'session-j2i-contra';
  const log = [userEvent('修改 shared2.txt 的第 2 行和末尾标记')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  try {
    await h.tools.get('codex_intent').execute({
      action: 'open',
      quote: '修改 shared2.txt 的第 2 行和末尾标记',
      tag: '改shared2',
    }, h.exec);

    // Two parallel write jobs under the SAME intent I1, branching from the same base
    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nX\nline3\nX-done\n');
      job.worktree_commit = commit();
      job.status = 'completed';
      job.execution_status = 'completed';
      job.finished_at = job.started_at + 1;
    });
    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nY\nline3\nY-done\n');
      job.worktree_commit = commit();
      job.status = 'completed';
      job.execution_status = 'completed';
      job.finished_at = job.started_at + 1;
    });

    const s1 = await h.tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      intent_id: 'I1',
      task: '把 shared2.txt 第 2 行改成 X，末尾加 X-done',
      scope: ['shared2.txt'],
      acceptance: ['shared2.txt 第 2 行为 X 且末尾有 X-done'],
    }, h.exec);
    const s2 = await h.tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      intent_id: 'I1',
      task: '把 shared2.txt 第 2 行改成 Y，末尾加 Y-done',
      scope: ['shared2.txt'],
      acceptance: ['shared2.txt 第 2 行为 Y 且末尾有 Y-done'],
    }, h.exec);

    // Settle J1 -> merges X into intentBranch
    await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
    await h.reviewJob(s1.job_id, 'verified', 'J1 ok');

    // Settle J2 -> conflicts on job_to_intent -> dispatches AR1
    await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
    assert.equal(h.autoResolveStarts.length, 1, 'job_to_intent conflict must dispatch AR1');

    const ar1 = h.autoResolveStarts[0];
    assert.equal(ar1.context.routing.auto_resolve_kind, 'job_to_intent');
    const ar1Task = ar1.context.task;
    // Must contain own intent verbatim quote
    assert.match(ar1Task, /修改 shared2\.txt 的第 2 行和末尾标记/);
    // Must contain BOTH conflicting jobs' brief points (task + acceptance) in read-only reference block
    assert.match(ar1Task, /把 shared2\.txt 第 2 行改成 X，末尾加 X-done/, 'must include already-merged job J1 task');
    assert.match(ar1Task, /shared2\.txt 第 2 行为 X 且末尾有 X-done/, 'must include already-merged job J1 acceptance');
    assert.match(ar1Task, /把 shared2\.txt 第 2 行改成 Y，末尾加 Y-done/, 'must include incoming job J2 task');
    assert.match(ar1Task, /shared2\.txt 第 2 行为 Y 且末尾有 Y-done/, 'must include incoming job J2 acceptance');
    // Must include keep-both-sides + same-intent contradiction rule (and NOT cross-intent wording)
    assert.match(ar1Task, /同时保留/);
    assert.match(ar1Task, /不得只保留一边/);
    assert.match(ar1Task, /AUTO_RESOLVE_CONTRADICTORY_JOBS/);
    assert.doesNotMatch(ar1Task, /对方目的|两个目的|AUTO_RESOLVE_CONTRADICTORY_INTENTS/);

    // Simulate executor mistakenly committing a single-sided change before reporting structured contradiction
    const intentBranch = ar1.context.routing.worktree_intent_branch;
    const intentHeadBeforeAr1 = git(repo, 'rev-parse', `refs/heads/${intentBranch}`).trim();
    try { git(ar1.cwd, 'merge', '--no-edit', ar1.context.routing.auto_resolve_target_branch); } catch {}
    writeFileSync(path.join(ar1.cwd, 'shared2.txt'), 'line1\nX\nline3\nX-done\n');
    ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: single-sided X before contradiction`);
    ar1.status = 'completed';
    ar1.execution_status = 'completed';
    ar1.report = makeJobContradictionReport(ar1);
    ar1.structured = ar1.report;

    const ar1Status = await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);
    assert.match(ar1Status.next || '', /同一目的里的两张任务单对同一处的要求互相矛盾，需你决定/);

    // AR1's slot must be discarded & recycled to idle; intentBranch must NOT advance; main untouched!
    assert.equal(git(repo, 'rev-parse', `refs/heads/${intentBranch}`).trim(), intentHeadBeforeAr1, 'contradiction commit must NOT merge into intentBranch');
    assert.equal(readFileSync(path.join(repo, 'shared2.txt'), 'utf8'), 'line1\nline2\nline3\n', 'main must remain untouched');
    const ar1SlotId = ar1.context.routing.worktree_job_id;
    const slotsAfterContra = Object.values(h.readJobWorktrees().slots ?? {});
    assert.equal(slotsAfterContra.some((s) => s.owner === ar1SlotId && s.status !== 'idle'), false, 'AR1 slot must be discarded and recycled to idle');

    // Check merge-health, retryableIntentEntries, and codex_intent(list)
    const mhEntry = Object.values(h.readMergeHealth().entries ?? {}).find((e) => e.intent_id === 'I1' && e.source === 'intent_merge');
    assert.equal(mhEntry?.status, 'blocked');
    assert.equal(mhEntry?.reason, 'auto_resolve_contradictory_jobs');
    assert.match(mhEntry?.message || '', /同一目的里的两张任务单对同一处的要求互相矛盾，需你决定/);
    const mhStore = createMergeHealthStore(stateDir);
    assert.equal(mhStore.retryableIntentEntries().some((e) => e.reason === 'auto_resolve_contradictory_jobs'), false);

    const listWaiting = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    const i1Waiting = listWaiting.intents.find((i) => i.id === 'I1');
    assert.equal(i1Waiting.state, 'waiting_user');
    assert.equal(i1Waiting.state_label, '等你');
    assert.match(i1Waiting.reason, /同一目的里的两张任务单对同一处的要求互相矛盾，需你决定/);

    // Calling codex_worktree(merge) BEFORE append must NOT re-dispatch or overwrite merge-health
    await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
    assert.equal(h.autoResolveStarts.length, 1, 'must NOT re-dispatch before user appends new quote');
    const mhStillContra = Object.values(h.readMergeHealth().entries ?? {}).find((e) => e.intent_id === 'I1' && e.source === 'intent_merge');
    assert.equal(mhStillContra?.reason, 'auto_resolve_contradictory_jobs');

    // User replies with merge rule -> planner appends to I1 -> codex_worktree(merge) dispatches AR2!
    log.push(userEvent('第 2 行写成 X+Y，末尾 X-done 和 Y-done 都保留'));
    await h.tools.get('codex_intent').execute({
      action: 'append',
      intent_id: 'I1',
      quote: '第 2 行写成 X+Y，末尾 X-done 和 Y-done 都保留',
    }, h.exec);

    const mergeAfterAppend = await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
    assert.equal(h.autoResolveStarts.length, 2, `append + merge must dispatch AR2 (got: ${JSON.stringify(mergeAfterAppend)})`);

    const ar2 = h.autoResolveStarts[1];
    assert.equal(ar2.context.routing.auto_resolve_kind, 'job_to_intent');
    assert.equal(ar2.context.routing.auto_resolve_attempt, 1, 'attempt must reset to 1 after append');
    assert.match(ar2.context.task, /第 2 行写成 X\+Y，末尾 X-done 和 Y-done 都保留/, 'AR2 prompt must carry newly appended quote');
    assert.match(ar2.context.task, /把 shared2\.txt 第 2 行改成 X，末尾加 X-done/);
    assert.match(ar2.context.task, /把 shared2\.txt 第 2 行改成 Y，末尾加 Y-done/);

    // Executor resolves conflict cleanly to X+Y + X-done + Y-done and commits
    try { git(ar2.cwd, 'merge', '--no-edit', ar2.context.routing.auto_resolve_target_branch); } catch {}
    writeFileSync(path.join(ar2.cwd, 'shared2.txt'), 'line1\nX+Y\nline3\nX-done\nY-done\n');
    ar2.worktree_commit = commitAll(ar2.cwd, `${ar2.job_id}: resolve to X+Y`);
    ar2.status = 'completed';
    ar2.execution_status = 'completed';

    await h.tools.get('codex_status').execute({ job_id: ar2.job_id, wait_seconds: 0 }, h.exec);
    // J2's conflict slot must be recycled after AR2 merges into intentBranch; review J2 and AR2 to merge to main
    await h.reviewJob(s2.job_id, 'verified', 'J2 merged via AR2');
    const revAr2 = await h.reviewJob(ar2.job_id, 'verified', 'AR2 X+Y ok');
    assert.match(revAr2.next || '', /自动合并回/);

    assert.equal(readFileSync(path.join(repo, 'shared2.txt'), 'utf8'), 'line1\nX+Y\nline3\nX-done\nY-done\n');
    const listFinal = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    assert.equal(listFinal.intents.find((i) => i.id === 'I1').state, 'done');
  } finally {
    h.dispose();
  }
});

// ============================================================================
// Test 4: job_to_intent contradiction exiting failed (no deadlock after append)
// ============================================================================
test('job_to_intent contradiction exiting failed: enters waiting_user without attempt 2 and recovers cleanly after append', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('job-to-intent-contra-failed');
  const sessionId = 'session-j2i-contra-failed';
  const log = [userEvent('整理 shared2.txt 内容')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log });

  try {
    await h.tools.get('codex_intent').execute({
      action: 'open',
      quote: '整理 shared2.txt 内容',
      tag: '整理shared2',
    }, h.exec);

    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nALPHA\nline3\n');
      job.worktree_commit = commit();
      job.status = 'completed';
      job.execution_status = 'completed';
      job.finished_at = job.started_at + 1;
    });
    h.pendingHandlers.push(async ({ job, cwd, commit }) => {
      writeFileSync(path.join(cwd, 'shared2.txt'), 'line1\nBETA\nline3\n');
      job.worktree_commit = commit();
      job.status = 'completed';
      job.execution_status = 'completed';
      job.finished_at = job.started_at + 1;
    });

    const s1 = await h.tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      intent_id: 'I1',
      task: '将 shared2.txt 第 2 行修改为 ALPHA',
      scope: ['shared2.txt'],
      acceptance: ['第 2 行为 ALPHA'],
    }, h.exec);
    const s2 = await h.tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      intent_id: 'I1',
      task: '将 shared2.txt 第 2 行修改为 BETA',
      scope: ['shared2.txt'],
      acceptance: ['第 2 行为 BETA'],
    }, h.exec);

    await h.tools.get('codex_status').execute({ job_id: s1.job_id, wait_seconds: 0 }, h.exec);
    await h.reviewJob(s1.job_id, 'verified', 's1 ok');
    await h.tools.get('codex_status').execute({ job_id: s2.job_id, wait_seconds: 0 }, h.exec);
    assert.equal(h.autoResolveStarts.length, 1);

    const ar1 = h.autoResolveStarts[0];
    ar1.status = 'failed';
    ar1.execution_status = 'failed';
    ar1.report = makeJobContradictionReport(ar1, '一张单要求第 2 行为 ALPHA，另一张单要求 BETA');
    ar1.structured = ar1.report;

    await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);
    // Must NOT dispatch attempt 2
    assert.equal(h.autoResolveStarts.length, 1, 'failed contradiction must enter waiting_user directly without attempt 2');

    const listWaiting = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    const i1Waiting = listWaiting.intents.find((i) => i.id === 'I1');
    assert.equal(i1Waiting.state, 'waiting_user');
    assert.match(i1Waiting.reason, /同一目的里的两张任务单对同一处的要求互相矛盾，需你决定/);

    // Append rule and merge -> dispatches AR2 and completes without failed-write deadlock
    log.push(userEvent('第 2 行合并为 ALPHA+BETA'));
    await h.tools.get('codex_intent').execute({ action: 'append', intent_id: 'I1', quote: '第 2 行合并为 ALPHA+BETA' }, h.exec);
    await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
    assert.equal(h.autoResolveStarts.length, 2);

    const ar2 = h.autoResolveStarts[1];
    try { git(ar2.cwd, 'merge', '--no-edit', ar2.context.routing.auto_resolve_target_branch); } catch {}
    writeFileSync(path.join(ar2.cwd, 'shared2.txt'), 'line1\nALPHA+BETA\nline3\n');
    ar2.worktree_commit = commitAll(ar2.cwd, `${ar2.job_id}: resolve ALPHA+BETA`);
    ar2.status = 'completed';
    ar2.execution_status = 'completed';

    await h.tools.get('codex_status').execute({ job_id: ar2.job_id, wait_seconds: 0 }, h.exec);
    await h.reviewJob(s2.job_id, 'verified', 's2 ok');
    await h.reviewJob(ar2.job_id, 'verified', 'ar2 ok');

    assert.equal(readFileSync(path.join(repo, 'shared2.txt'), 'utf8'), 'line1\nALPHA+BETA\nline3\n');
    const listFinal = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    assert.equal(listFinal.intents.find((i) => i.id === 'I1').state, 'done');
  } finally {
    h.dispose();
  }
});
