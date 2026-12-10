import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { computeIntentState, USER_ONLY_MERGE_REASONS } from './intent.mjs';
import { createMergeHealthStore } from './purpose.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-autoresolve-both-sides-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

const commitAll = (dir, message) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD').trim();
};

function createTempRepo(name) {
  const base = path.join(tmp, name);
  const repo = path.join(base, 'repo');
  const stateDir = path.join(base, 'state');
  const wtRoot = path.join(base, 'wts');
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nline2\nline3\n');
  writeFileSync(path.join(repo, 'other.txt'), 'other-init\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  commitAll(repo, 'init: add shared.txt and other.txt');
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
  defaultEngine = 'codex',
  autoVerify = 'off',
  taskBriefGuard = 'block',
}) {
  const tools = new Map();
  const jobs = new Map();
  const intervals = [];
  const notifications = [];
  const seqBox = { value: 0 };
  const pendingHandlers = [];
  const autoResolveStarts = [];
  const verifyStarts = [];
  let webHandler = null;
  let promptProvider = null;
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
      const payload = JSON.parse(opts.stdin || '{}');
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd || repo);
      const seq = ++seqBox.value;
      const jobId = formatJobId(seq);
      const context = payload.context ?? {};
      const scope = payload.scope ?? [];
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
    session: { header: { id: sessionId, cwd: repo }, log },
    followup: (msg) => notifications.push(msg),
  };
  const agentsMap = new Map([[sessionId, agent]]);

  const ctx = {
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard: () => () => {},
    },
    systemPrompt: {
      section: (def) => {
        if (def?.name === 'codex-conductor:planner') promptProvider = def.text;
        return () => {};
      },
    },
    on: () => () => {},
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => d?.();
    },
    inject: (deps, fn) => {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        const res = fn(ctx);
        if (typeof res === 'function') disposers.push(res);
      }
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} },
    get: (name) => {
      if (name === 'sessions') return new Map([[sessionId, { header: { id: sessionId, cwd: repo } }]]);
      if (name === 'agents') return agentsMap;
      if (name === 'sessionController') {
        return {
          resolveAgent: async (id) => (agentsMap.has(id) ? { agent: agentsMap.get(id) } : { error: { code: 'session/not-found' } }),
        };
      }
      if (name === 'sessionQuery') {
        return { readSession: async () => ({ events: log }) };
      }
      if (name === 'webServer') {
        return {
          register: (def) => {
            webHandler = def.handler;
            return () => { webHandler = null; };
          },
        };
      }
      if (name === 'systemPrompt') return ctx.systemPrompt;
      if (name === 'settings') return {};
      if (name === 'connection') return { requestRejection: () => undefined };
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
      ownerDecisions: 'owner', // Existing contradiction cases exercise the owner-decision mode.
      stateDir,
      workspaces: [repo],
      worktree: { repos: [repo], root: wtRoot, perJob },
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
      cwd: repo,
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
    return tools.get('codex_review').execute({
      job_id: jobId,
      status,
      notes,
      criteria: Array.from({ length: accLen }, (_, idx) => ({ index: idx + 1, status: criterionStatus, evidence: notes })),
    }, exec);
  };

  const fetchPanelIntents = async () => {
    assert.ok(webHandler, 'panel web handler should be registered');
    let statusCode = 200;
    let body = '';
    await webHandler(
      { method: 'GET', url: `/dsh-codex-conductor/session/intents?session_id=${encodeURIComponent(sessionId)}` },
      {
        set statusCode(v) { statusCode = v; },
        get statusCode() { return statusCode; },
        setHeader: () => {},
        end: (chunk) => { body += String(chunk ?? ''); },
      },
    );
    assert.equal(statusCode, 200);
    return JSON.parse(body);
  };

  const getSystemPrompt = () => (typeof promptProvider === 'function' ? promptProvider({ scope: { id: sessionId } }) : '');

  return {
    tools,
    jobs,
    exec,
    agent,
    autoResolveStarts,
    verifyStarts,
    notifications,
    dispose: () => { for (const d of disposers) d(); },
    runAndCompleteWrite,
    reviewJob,
    fetchPanelIntents,
    getSystemPrompt,
    readMergeHealth: () => {
      const f = path.join(stateDir, 'merge-health.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { entries: {} };
    },
  };
}

test('real-accept regression #1: when I1 already merged into main touching shared.txt line 2, I2 conflict auto-resolve prompt includes I1 verbatim reference block, merge rules, and "不得只保留一边" rule (excluding unrelated merged intents)', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('both-sides-real-accept');
  const sessionId = 'session-b8e82251-reg1';
  const utterance =
    '请做三件事：把 shared.txt 第 2 行改成 A，末尾加 A-done；把 shared.txt 第 2 行改成 B，末尾加 B-done；另外把 other.txt 改成 other-done。' +
    '这两个要求不互斥，如果合并时第 2 行冲突，就合并成同时满足两边的写法，比如第 2 行写成 A+B，末尾两边都保留。';
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log: [userEvent(utterance)] });

  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: '把 shared.txt 第 2 行改成 A，末尾加 A-done',
    tag: '第2行改成A',
  }, h.exec);
  // Put the cross-intent merge rule on I1 to verify counterpart reference carries it into I2's auto-resolve prompt
  await h.tools.get('codex_intent').execute({
    action: 'append',
    intent_id: 'I1',
    quote: '如果合并时第 2 行冲突，就合并成同时满足两边的写法，比如第 2 行写成 A+B，末尾两边都保留',
  }, h.exec);
  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: '把 shared.txt 第 2 行改成 B，末尾加 B-done',
    tag: '第2行改成B',
  }, h.exec);
  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: '把 other.txt 改成 other-done',
    tag: '改other',
  }, h.exec);

  // I1, I2, I3 all branch from the same initial main baseline
  const jobI1 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '修改 shared.txt 第 2 行为 A 并在末尾追加 A-done',
    scope: ['shared.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\nA-done\n');
  });
  const jobI2 = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '修改 shared.txt 第 2 行为 B 并在末尾追加 B-done',
    scope: ['shared.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\nB-done\n');
  });
  const jobI3 = await h.runAndCompleteWrite({
    intent_id: 'I3',
    task: '修改 other.txt 为 other-done',
    scope: ['other.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'other.txt'), 'other-done\n');
  });

  // I1 and I3 merge into main first
  const revI1 = await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');
  assert.match(revI1.next, /自动合并回/);
  const revI3 = await h.reviewJob(jobI3.jobId, 'verified', 'I3 ok');
  assert.match(revI3.next, /自动合并回/);
  assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line1\nA\nline3\nA-done\n');

  // I2 conflicts on shared.txt -> auto-resolve job dispatched
  const revI2 = await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.match(revI2.next, /自动派出第 1\/2 次解冲突写单/);
  assert.equal(h.autoResolveStarts.length, 1);

  const arTask = h.autoResolveStarts[0].context.task;
  // Must include own intent I2 reference
  assert.match(arTask, /把 shared\.txt 第 2 行改成 B，末尾加 B-done/, 'auto-resolve task must include own intent I2 quote');
  // Must include counterpart intent I1 reference block (both its main quote and appended conflict-merge quote)
  assert.match(arTask, /对方目的/, 'auto-resolve task must include counterpart intent reference section');
  assert.match(arTask, /I1/, 'counterpart section must identify I1');
  assert.match(arTask, /把 shared\.txt 第 2 行改成 A，末尾加 A-done/, 'auto-resolve task must include counterpart intent I1 original quote');
  assert.match(arTask, /比如第 2 行写成 A\+B，末尾两边都保留/, 'auto-resolve task must include counterpart intent I1 merge-rule quote');
  // Must NOT include unrelated merged intent I3 that only touched other.txt
  assert.doesNotMatch(arTask, /把 other\.txt 改成 other-done/, 'unrelated merged intent I3 touching only other.txt must not be attached');
  // Must explicitly state the merge & contradiction rules
  assert.match(arTask, /必须同时保留各方目的的要求/, 'task must state rule to preserve all sides requirements');
  assert.match(arTask, /任何一方.*原话.*怎么合|原话里写了怎么合/, 'task must state rule to follow explicit merge instructions in any side quote');
  assert.match(arTask, /不得只保留一边/, 'task must state rule forbidding keeping only one side on contradiction');
  assert.match(arTask, /AUTO_RESOLVE_CONTRADICTORY_INTENTS/, 'task must give explicit contradiction failure code/marker');
});

test('real-accept regression #2: fallback resolves counterpart merged intents touching conflict files when intent-commits & merge message cannot match', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('both-sides-fallback');
  const sessionId = 'session-b8e82251-reg2';
  const utterance = '把 shared.txt 第 2 行改成 A；把 shared.txt 第 2 行改成 B；把 other.txt 改成 C';
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log: [userEvent(utterance)] });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改B' }, h.exec);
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
  await h.reviewJob(jobI3.jobId, 'verified', 'I3 ok');

  // Remove only I1/I3 entries from intent-commits.json (keeping I2's commit attribution valid for auditIntentCommits).
  // Since commit-subject matching is no longer trusted, missing intent-commits attribution forces the fallback path,
  // which verifies positive git ancestry (jobI1.worktree_commit in main and not in I2 baseline) and real changed files.
  const icFile = path.join(stateDir, 'intent-commits.json');
  const icData = JSON.parse(readFileSync(icFile, 'utf8'));
  for (const bucket of Object.values(icData.repos ?? {})) {
    for (const [sha, rec] of Object.entries(bucket.commits ?? {})) {
      if (rec?.intent_id !== 'I2') delete bucket.commits[sha];
    }
  }
  writeFileSync(icFile, JSON.stringify(icData, null, 2));

  const revI2 = await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.match(revI2.next, /自动派出第 1\/2 次解冲突写单/);
  assert.equal(h.autoResolveStarts.length, 1);

  const arTask = h.autoResolveStarts[0].context.task;
  assert.match(arTask, /把 shared\.txt 第 2 行改成 A/, 'fallback must still attach merged same-session intent I1 that modified shared.txt');
  assert.doesNotMatch(arTask, /把 other\.txt 改成 C/, 'fallback must not attach I3 which only modified other.txt');
});

test('real-accept regression #3: contradictory-intents failure reason puts intent into waiting_user ("等你") with new Chinese copy and skips retry', async () => {
  // Part A: unit check on intent.mjs reason code and label
  assert.ok(USER_ONLY_MERGE_REASONS.has('auto_resolve_contradictory_intents'), 'auto_resolve_contradictory_intents must be in USER_ONLY_MERGE_REASONS');
  const unitState = computeIntentState(
    { id: 'I2', tag: '第2行改成B', lifecycle: 'active' },
    {
      mergeIssues: [{ status: 'blocked', reason: 'auto_resolve_contradictory_intents', files: ['shared.txt'] }],
    },
  );
  assert.equal(unitState.state, 'waiting_user');
  assert.equal(unitState.state_label, '等你');
  assert.match(unitState.reason, /两个目的对同一处的要求互相矛盾，需你决定/);
  assert.match(unitState.reason, /shared\.txt/);

  // Part B: end-to-end auto-resolve contradiction on completed job with task_conflict + marker (executor aborts merge cleanly)
  const { repo, stateDir, wtRoot } = createTempRepo('both-sides-contradiction');
  const sessionId = 'session-b8e82251-reg3';
  const utterance = '把 shared.txt 第 2 行改成 A；另外把 shared.txt 第 2 行改成 B';
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log: [userEvent(utterance)], autoVerify: 'flagged' });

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

  const arJob = h.autoResolveStarts[0];
  // Executor attempts merge, sees genuine contradiction with no merge instruction, aborts merge, reports contradiction
  try { git(arJob.cwd, 'merge', '--no-edit', 'main'); } catch {}
  git(arJob.cwd, 'merge', '--abort');
  arJob.status = 'completed';
  arJob.execution_status = 'completed';
  arJob.report = {
    summary: 'AUTO_RESOLVE_CONTRADICTORY_INTENTS: I1 要求第 2 行改成 A，I2 要求第 2 行改成 B，原话未说明如何合并',
    criteria: arJob.context.acceptance.map((c) => ({ criterion: c, status: 'blocked', evidence: '两边要求互相矛盾，已中止合并等待用户决定' })),
    files_changed: [],
    deviations: [],
    unresolved: ['shared.txt 第 2 行 I1(A) 与 I2(B) 互相矛盾'],
    blockers: [{
      id: 'AUTO_RESOLVE_CONTRADICTORY_INTENTS',
      kind: 'task_conflict',
      message: 'I1 要求第 2 行改为 A，I2 要求改为 B，原话未写合并方式',
      question: 'shared.txt 第 2 行请决定保留 A、保留 B 还是合并写法',
      resolution: '',
    }],
  };
  arJob.structured = arJob.report;

  const settled = await h.tools.get('codex_status').execute({ job_id: arJob.job_id, wait_seconds: 0 }, h.exec);
  assert.match(settled.next, /两个目的对同一处的要求互相矛盾，需你决定/);
  assert.equal(h.autoResolveStarts.length, 1, 'contradictory intents must NOT dispatch a second auto-resolve attempt');
  assert.equal(h.verifyStarts.some((v) => v.context.verification_of === arJob.job_id), false, 'contradictory auto-resolve job must NOT trigger auto-verify');
  assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line1\nA\nline3\n', 'main must not be overwritten with single-sided result');

  const mhEntries = Object.values(h.readMergeHealth().entries ?? {});
  const i2Health = mhEntries.find((e) => e.intent_id === 'I2');
  assert.ok(i2Health, 'merge-health must record I2 contradiction');
  assert.equal(i2Health.status, 'blocked');
  assert.equal(i2Health.reason, 'auto_resolve_contradictory_intents');

  const mhStore = createMergeHealthStore(stateDir);
  assert.equal(
    mhStore.retryableIntentEntries().some((e) => e.reason === 'auto_resolve_contradictory_intents'),
    false,
    'auto_resolve_contradictory_intents must not be auto-retried by periodic merge retry',
  );

  const listAfter = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  const i2List = listAfter.intents.find((i) => i.id === 'I2');
  assert.equal(i2List.state, 'waiting_user');
  assert.equal(i2List.state_label, '等你');
  assert.match(i2List.reason, /两个目的对同一处的要求互相矛盾，需你决定/);

  const panelAfter = await h.fetchPanelIntents();
  const i2Panel = panelAfter.intents.find((i) => i.id === 'I2');
  assert.equal(i2Panel.state, 'waiting_user');
  assert.equal(i2Panel.state_label, '等你');
  assert.match(i2Panel.reason, /两个目的对同一处的要求互相矛盾，需你决定/);
});

test('real-accept regression #4: planner rules in docs/planner-intents.md, system prompt, and codex_intent tool description require appending cross-intent instructions to every affected intent', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('both-sides-planner-rules');
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-b8e82251-reg4', log: [userEvent('测试规划规则')] });

  const intentsDoc = readFileSync(new URL('./docs/planner-intents.md', import.meta.url), 'utf8');
  assert.match(intentsDoc, /同时作用于多个目的/);
  assert.match(intentsDoc, /append/);

  const sysPrompt = h.getSystemPrompt();
  assert.match(sysPrompt, /同时作用于多个目的/);
  assert.match(sysPrompt, /append/);

  const intentDesc = h.tools.get('codex_intent').description;
  assert.match(intentDesc, /同时作用于多个目的/);
  assert.match(intentDesc, /append/);
});

test('real-accept regression #5: M2 credential guard also scans counterpart intent verbatim quotes before auto-resolve dispatch', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('both-sides-m2-counterpart');
  const sessionId = 'session-b8e82251-reg5';
  const fakeSecret = '-----BEGIN OPENSSH PRIVATE KEY-----';
  const utterance = `把 shared.txt 第 2 行改成带密钥 ${fakeSecret} 的配置；把 shared.txt 第 2 行改成 B`;
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log: [userEvent(utterance)], taskBriefGuard: 'block' });

  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: `把 shared.txt 第 2 行改成带密钥 ${fakeSecret} 的配置`,
    tag: '第2行改配置',
  }, h.exec);
  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: '把 shared.txt 第 2 行改成 B',
    tag: '第2行改成B',
  }, h.exec);

  const jobI1 = await h.runAndCompleteWrite({ intent_id: 'I1', task: '修改 shared.txt 第 2 行配置占位符', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA-config\nline3\n');
  });
  const jobI2 = await h.runAndCompleteWrite({ intent_id: 'I2', task: '修改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n');
  });

  await h.reviewJob(jobI1.jobId, 'verified', 'I1 ok');
  const revI2 = await h.reviewJob(jobI2.jobId, 'verified', 'I2 ok');
  assert.equal(h.autoResolveStarts.length, 0, 'must NOT auto-dispatch when counterpart quote triggers M2 credential guard');
  assert.match(revI2.next, /M2|敏感内容/);

  const listAfter = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  const i2 = listAfter.intents.find((i) => i.id === 'I2');
  assert.equal(i2.state, 'waiting_user');
});

test('real-accept regression #6: auto-resolve job exiting failed with AUTO_RESOLVE_CONTRADICTORY_INTENTS enters waiting_user without attempt 2', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('both-sides-contradiction-failed');
  const sessionId = 'session-b8e82251-reg6';
  const utterance = '把 shared.txt 第 2 行改成 A；另外把 shared.txt 第 2 行改成 B';
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log: [userEvent(utterance)] });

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

  const arJob = h.autoResolveStarts[0];
  arJob.status = 'failed';
  arJob.execution_status = 'failed';
  arJob.error = 'I1 要求第 2 行为 A，I2 要求第 2 行为 B，无法同时保留';
  arJob.report = {
    summary: '双方要求矛盾，无法同时保留',
    criteria: arJob.context.acceptance.map((c) => ({ criterion: c, status: 'blocked', evidence: '两边要求互相矛盾' })),
    files_changed: [],
    deviations: [],
    unresolved: ['shared.txt 第 2 行 I1(A) 与 I2(B) 互相矛盾'],
    blockers: [{
      id: 'AUTO_RESOLVE_CONTRADICTORY_INTENTS',
      kind: 'task_conflict',
      message: 'I1 要求第 2 行为 A，I2 要求第 2 行为 B，无法同时保留',
      question: 'shared.txt 第 2 行请决定保留 A、保留 B 还是合并写法',
      resolution: '',
    }],
  };
  arJob.structured = arJob.report;

  const settled = await h.tools.get('codex_status').execute({ job_id: arJob.job_id, wait_seconds: 0 }, h.exec);
  assert.match(settled.next, /两个目的对同一处的要求互相矛盾，需你决定/);
  assert.equal(h.autoResolveStarts.length, 1, 'failed contradiction must NOT dispatch attempt 2');

  const listAfter = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  const i2 = listAfter.intents.find((i) => i.id === 'I2');
  assert.equal(i2.state, 'waiting_user');
  assert.equal(i2.state_label, '等你');
  assert.match(i2.reason, /两个目的对同一处的要求互相矛盾，需你决定/);
});
