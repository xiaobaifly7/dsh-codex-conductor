import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { buildSessionIntents, computeIntentState } from './intent.mjs';
import { auditIntentCommits, mergeIntentToMain, mergeJobToIntent, openWorktree, ensureIntentBranch, acquireJobWorktree } from './worktree.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-intent-autoresolve-test-')));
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
  writeFileSync(path.join(repo, 'src', 'main-only-obsolete.txt'), 'will-be-deleted-on-main\n');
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
  stateDir,
  wtRoot,
  sessionId,
  log,
  perJob = true,
  defaultEngine = 'codex',
  autoVerify = 'off',
  sharedJobs = null,
  sharedSeq = null,
  sharedNotifications = null,
  closeoutGuard = false,
  taskBriefGuard = 'off',
  convergenceGuard = false,
}) {
  const tools = new Map();
  const jobs = sharedJobs ?? new Map();
  const intervals = [];
  const notifications = sharedNotifications ?? [];
  const seqBox = sharedSeq ?? { value: 0 };
  const pendingHandlers = [];
  const autoResolveStarts = [];
  const verifyStarts = [];
  let webHandler = null;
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
    followup: (msg) => {
      notifications.push(msg);
    },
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
        return {
          readSession: async () => ({ events: log }),
        };
      }
      if (name === 'webServer') {
        return {
          register: (def) => {
            webHandler = def.handler;
            return () => { webHandler = null; };
          },
        };
      }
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
      stateDir,
      workspaces: [repo],
      worktree: { repos: [repo], root: wtRoot, perJob },
      defaultEngine,
      ...(defaultEngine === 'gemini' ? { gemini: { command: 'C:\\fake\\agy.exe', model: 'gemini-test' } } : {}),
      closeoutGuard,
      autoVerify,
      taskBriefGuard,
      reviewEvidenceGuard: 'off',
      convergenceGuard,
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
    // When reviewing a job with must_verify as verified, ensure an independent verification job completed with met criteria.
    if (status === 'verified' && Array.isArray(target?.context?.must_verify) && target.context.must_verify.length) {
      let verJob = [...jobs.values()].find((j) => j.context?.verification_of === jobId);
      if (!verJob) {
        const startedVer = await tools.get('codex_verify').execute({ job_id: jobId, wait_seconds: 0 }, exec);
        verJob = jobs.get(startedVer.job_id);
      }
      if (verJob && verJob.status !== 'completed') {
        verJob.status = 'completed';
        verJob.execution_status = 'completed';
        verJob.finished_at = Math.max(verJob.started_at + 1, (target.finished_at ?? target.started_at ?? 0) + 2);
        await tools.get('codex_status').execute({ job_id: verJob.job_id, wait_seconds: 0 }, exec);
      }
    }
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

  return {
    tools,
    jobs,
    exec,
    agent,
    intervals,
    pendingHandlers,
    autoResolveStarts,
    verifyStarts,
    notifications,
    seqBox,
    dispose: () => { for (const d of disposers) d(); },
    runAndCompleteWrite,
    reviewJob,
    fetchPanelIntents,
    readMergeHealth: () => {
      const f = path.join(stateDir, 'merge-health.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { entries: {} };
    },
    readAutoResolve: () => {
      const f = path.join(stateDir, 'intent-autoresolve.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { entries: {} };
    },
    readJobWorktrees: () => {
      const f = path.join(stateDir, 'job-worktrees.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { slots: {} };
    },
    readIntentCommits: () => {
      const f = path.join(stateDir, 'intent-commits.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { repos: {} };
    },
  };
}

test('autoresolve #1: two intents edit same file -> later intent auto-resolves using defaultEngine, merges main (including unattributed main commit & main deletion), auto-verifies, passes audit, merges to main with both changes, and resets count', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('ar1-two-intents-resolve');
  const sessionId = 'session-aa11bb22-ar1';
  const log = [userEvent('目的A在共享文件顶部加入配置A，目的B在共享文件加入功能B开关')];
  const h = createPluginHarness({
    repo,
    stateDir,
    wtRoot,
    sessionId,
    log,
    perJob: true,
    defaultEngine: 'gemini',
    autoVerify: 'flagged',
    closeoutGuard: true,
    taskBriefGuard: 'block',
    convergenceGuard: true,
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A在共享文件顶部加入配置A', tag: '加入配置A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B在共享文件加入功能B开关', tag: '功能B开关' }, h.exec);

  // Both intents start from initial main and modify src/shared.txt
  const jobA = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '更新 src/shared.txt 加入配置A',
    scope: ['src/shared.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'configA=true\nline2-initial\n');
  });
  const jobB = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '更新 src/shared.txt 加入功能B开关',
    scope: ['src/shared.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'featureB=enabled\nline2-initial\n');
  });

  // Review I1 -> I1 merges into main cleanly
  const revA = await h.reviewJob(jobA.jobId, 'verified', 'I1 verified');
  assert.match(revA.next, /自动合并回/);
  assert.equal(readFileSync(path.join(repo, 'src', 'shared.txt'), 'utf8'), 'configA=true\nline2-initial\n');

  // Add an external unattributed commit directly on main (AND delete an unrelated obsolete file on main!)
  // to prove auditIntentCommits + findUnexpectedDeletions exclude commits already on main.
  rmSync(path.join(repo, 'src', 'main-only-obsolete.txt'));
  writeFileSync(path.join(repo, 'src', 'main-extra.txt'), 'direct-commit-on-main\n');
  const directMainSha = commitAll(repo, 'external manual commit on main (not in intent-commits.json)');

  // Review I2 -> mergeIntentToMain conflicts with main on src/shared.txt -> auto-dispatches conflict-resolution write job!
  const revB = await h.reviewJob(jobB.jobId, 'verified', 'I2 verified');
  assert.match(revB.next, /发生冲突/);
  assert.match(revB.next, /自动派出第 1\/2 次解冲突写单/);
  assert.equal(h.autoResolveStarts.length, 1, 'must auto-dispatch exactly 1 conflict-resolution write job');

  const arJob = h.autoResolveStarts[0];
  assert.equal(arJob.engine, 'gemini', 'auto-resolve job must use plugin defaultEngine, not hardcoded codex');
  assert.equal(arJob.context.write, true);
  assert.equal(arJob.context.routing.intent_id, 'I2');
  assert.equal(arJob.context.routing.worktree_intent_branch, 'intent/aa11bb22/I2');
  assert.equal(arJob.context.routing.auto_resolve, true);
  assert.equal(arJob.context.routing.auto_resolve_attempt, 1);
  assert.match(arJob.context.task, /目的B在共享文件加入功能B开关/, 'task must include intent user original quote');
  assert.match(arJob.context.task, /保留双方的改动意图/);
  assert.match(arJob.context.task, /git merge.*main/);
  assert.match(arJob.context.task, /测试/);
  assert.deepEqual(arJob.context.must_verify, [1, 2], 'auto-resolve write job must enforce auto-verification');

  // Slot must be cut from intent/aa11bb22/I2 (seeing I2's commit, not main's)
  assert.equal(readFileSync(path.join(arJob.cwd, 'src', 'shared.txt'), 'utf8'), 'featureB=enabled\nline2-initial\n');

  // Status display during auto-resolve: both codex_intent list and panel /session/intents must show 受阻（自动解冲突第 1 次）
  const listDuring = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  const i2During = listDuring.intents.find((i) => i.id === 'I2');
  assert.equal(i2During.state, 'blocked');
  assert.equal(i2During.state_label, '受阻（自动解冲突第 1 次）');

  const panelDuring = await h.fetchPanelIntents();
  const panelI2During = panelDuring.intents.find((i) => i.id === 'I2');
  assert.equal(panelI2During.state, 'blocked');
  assert.equal(panelI2During.state_label, '受阻（自动解冲突第 1 次）');

  // Simulate executor resolving conflict: git merge main -> conflict -> combine both intents -> commit
  try {
    git(arJob.cwd, 'merge', '--no-edit', 'main');
  } catch {
    // Expected merge conflict on src/shared.txt
  }
  assert.match(readFileSync(path.join(arJob.cwd, 'src', 'shared.txt'), 'utf8'), /^<{7} /m);
  writeFileSync(path.join(arJob.cwd, 'src', 'shared.txt'), 'configA=true\nfeatureB=enabled\nline2-initial\n');
  const mergeSha = commitAll(arJob.cwd, `${arJob.job_id}: resolve merge conflict preserving I1 and I2`);
  arJob.worktree_commit = mergeSha;
  arJob.status = 'completed';
  arJob.execution_status = 'completed';

  // Settle auto-resolve job -> merges into intent/aa11bb22/I2, records trusted attribution (WITHOUT attributing directMainSha), and triggers auto-verify!
  const settleRes = await h.tools.get('codex_status').execute({ job_id: arJob.job_id, wait_seconds: 0 }, h.exec);
  assert.match(settleRes.next, /并回目的分支 intent\/aa11bb22\/I2/);
  assert.ok(h.verifyStarts.some((v) => v.context.verification_of === arJob.job_id), 'auto-verify must be dispatched for auto-resolve write job');

  const intentCommits = Object.values(h.readIntentCommits().repos ?? {})[0]?.commits ?? {};
  assert.equal(intentCommits[mergeSha]?.job_id, arJob.job_id, 'merge resolution commit must be attributed to auto-resolve job');
  assert.equal(intentCommits[directMainSha], undefined, 'commit already on main must NOT be spuriously attributed to auto-resolve job');

  // Complete verification job and review arJob as verified -> auditIntentCommits passes (main commits excluded) & merges into main!
  const verJob = h.verifyStarts.find((v) => v.context.verification_of === arJob.job_id);
  verJob.status = 'completed';
  verJob.execution_status = 'completed';
  verJob.finished_at = Math.max(verJob.started_at + 1, (arJob.finished_at ?? arJob.started_at ?? 0) + 2);

  const revAr = await h.reviewJob(arJob.job_id, 'verified', 'conflict resolved cleanly preserving both intents');
  assert.match(revAr.next, /自动合并回/);

  // Main now contains BOTH I1's change AND I2's change AND directMainSha's file!
  assert.equal(readFileSync(path.join(repo, 'src', 'shared.txt'), 'utf8'), 'configA=true\nfeatureB=enabled\nline2-initial\n');
  assert.equal(readFileSync(path.join(repo, 'src', 'main-extra.txt'), 'utf8'), 'direct-commit-on-main\n');
  assert.equal(existsSync(path.join(repo, 'src', 'main-only-obsolete.txt')), false);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/aa11bb22/I2'), false, 'merged intent branch must be deleted');

  // Attempt count must be cleared after successful merge
  assert.equal(Object.keys(h.readAutoResolve().entries).length, 0, 'auto-resolve counter must reset to 0 after intent merges');
  const listAfter = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.deepEqual(listAfter.intents.map((i) => [i.id, i.state, i.state_label]), [
    ['I1', 'done', '完成'],
    ['I2', 'done', '完成'],
  ]);
});

test('autoresolve #2: mergeJobToIntent (intra-intent) preserves the conflict slot and merges the resolution to main', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('ar2-job-to-intent');
  const sessionId = 'session-bb22cc33-ar2';
  const log = [userEvent('重构共享模块支持特性X和特性Y')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '重构共享模块支持特性X和特性Y', tag: '共享模块XY' }, h.exec);

  // Start two parallel write jobs J1 and J2 on I1 before either completes (both cut from initial intent/bb22cc33/I1)
  const startJ1 = await h.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现特性X', scope: ['src/shared.txt'], acceptance: ['特性X生效'],
  }, h.exec);
  const startJ2 = await h.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task: '在 src/shared.txt 实现特性Y', scope: ['src/shared.txt'], acceptance: ['特性Y生效'],
  }, h.exec);
  const j1 = h.jobs.get(startJ1.job_id);
  const j2 = h.jobs.get(startJ2.job_id);

  // J1 commits and settles first -> merges cleanly into intent/bb22cc33/I1
  writeFileSync(path.join(j1.cwd, 'src', 'shared.txt'), 'featureX=1\nline2-initial\n');
  j1.worktree_commit = commitAll(j1.cwd, `${j1.job_id}: add feature X`);
  j1.status = 'completed';
  j1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);

  // J2 commits conflicting edit to src/shared.txt and settles -> mergeJobToIntent conflicts -> auto-resolve dispatched!
  writeFileSync(path.join(j2.cwd, 'src', 'shared.txt'), 'featureY=1\nline2-initial\n');
  j2.worktree_commit = commitAll(j2.cwd, `${j2.job_id}: add feature Y`);
  j2.status = 'completed';
  j2.execution_status = 'completed';
  const settleJ2 = await h.tools.get('codex_status').execute({ job_id: j2.job_id, wait_seconds: 0 }, h.exec);
  assert.match(settleJ2.next, /发生冲突/);
  assert.match(settleJ2.next, /自动派出第 1\/2 次解冲突写单/);
  assert.equal(h.autoResolveStarts.length, 1);

  const arJob = h.autoResolveStarts[0];
  const j2Branch = j2.context.routing.worktree_branch;
  assert.equal(arJob.context.routing.intent_id, 'I1');
  assert.equal(arJob.context.routing.auto_resolve_kind, 'job_to_intent');
  assert.equal(arJob.context.routing.auto_resolve_target_branch, j2Branch);
  assert.match(arJob.context.task, new RegExp(j2Branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(arJob.context.task, /重构共享模块支持特性X和特性Y/);
  // Slot must be cut from intent/bb22cc33/I1 (contains featureX=1)
  assert.equal(readFileSync(path.join(arJob.cwd, 'src', 'shared.txt'), 'utf8'), 'featureX=1\nline2-initial\n');

  // Resolve conflict by merging j2Branch into arJob's slot
  try {
    git(arJob.cwd, 'merge', '--no-edit', j2Branch);
  } catch {
    // Expected conflict
  }
  writeFileSync(path.join(arJob.cwd, 'src', 'shared.txt'), 'featureX=1\nfeatureY=1\nline2-initial\n');
  arJob.worktree_commit = commitAll(arJob.cwd, `${arJob.job_id}: merge feature Y into intent I1`);
  arJob.status = 'completed';
  arJob.execution_status = 'completed';

  await h.tools.get('codex_status').execute({ job_id: arJob.job_id, wait_seconds: 0 }, h.exec);

  const slotsAfter = Object.values(h.readJobWorktrees().slots);
  const source = slotsAfter.find(slot => slot.job_id === j2.job_id);
  assert.equal(source.status, 'retained');
  assert.equal(source.retained_reason, 'merged_conflict');
  assert.equal(source.merge_status, 'merged');
  assert.match(git(j2.cwd, 'status', '--porcelain'), /UU/);

  // Verify J1, J2, and arJob -> I1 merges cleanly to main with both X and Y!
  await h.reviewJob(j1.job_id, 'verified', 'J1 verified');
  await h.reviewJob(j2.job_id, 'verified', 'J2 verified');
  const revAr = await h.reviewJob(arJob.job_id, 'verified', 'auto-resolve verified');
  assert.match(revAr.next, /自动合并回/);
  assert.equal(readFileSync(path.join(repo, 'src', 'shared.txt'), 'utf8'), 'featureX=1\nfeatureY=1\nline2-initial\n');
  assert.equal(Object.keys(h.readAutoResolve().entries).length, 0);
});

test('review278 M2: a conflict an unloaded instance left in the slot still ends as merged_conflict after the new instance settles it', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('ar2-pending-conflict');
  const sessionId = 'session-cc33dd44-ar2p';
  const log = [userEvent('重构共享模块支持特性X和特性Y')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '重构共享模块支持特性X和特性Y', tag: '共享模块XY' }, h.exec);
  const run = task => h.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task, scope: ['src/shared.txt'], acceptance: ['共享特性生效'],
  }, h.exec);
  const j1 = h.jobs.get((await run('在 src/shared.txt 实现特性X')).job_id);
  const j2 = h.jobs.get((await run('在 src/shared.txt 实现特性Y')).job_id);
  writeFileSync(path.join(j1.cwd, 'src', 'shared.txt'), 'featureX=1\nline2-initial\n');
  j1.worktree_commit = commitAll(j1.cwd, `${j1.job_id}: add feature X`);
  j1.status = j1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);

  writeFileSync(path.join(j2.cwd, 'src', 'shared.txt'), 'featureY=1\nline2-initial\n');
  j2.worktree_commit = commitAll(j2.cwd, `${j2.job_id}: add feature Y`);
  j2.status = j2.execution_status = 'completed';
  // The old instance started the conflicting merge in the slot, then was unloaded before writing the slot record.
  const intentHead = git(repo, 'rev-parse', 'refs/heads/intent/cc33dd44/I1').trim();
  try {
    git(j2.cwd, 'merge', '--no-overwrite-ignore', '--no-ff', '--no-commit', intentHead);
  } catch {
    // Expected conflict
  }
  const settleJ2 = await h.tools.get('codex_status').execute({ job_id: j2.job_id, wait_seconds: 0 }, h.exec);
  assert.match(settleJ2.next, /发生冲突/);
  const pendingSlot = Object.values(h.readJobWorktrees().slots).find(slot => slot.job_id === j2.job_id);
  assert.equal(pendingSlot.status, 'conflict');
  assert.ok(pendingSlot.retained_detail?.conflictState, 'the new instance records the conflict state from MERGE_HEAD');

  const arJob = h.autoResolveStarts[0];
  try {
    git(arJob.cwd, 'merge', '--no-edit', j2.context.routing.worktree_branch);
  } catch {
    // Expected conflict
  }
  writeFileSync(path.join(arJob.cwd, 'src', 'shared.txt'), 'featureX=1\nfeatureY=1\nline2-initial\n');
  arJob.worktree_commit = commitAll(arJob.cwd, `${arJob.job_id}: merge feature Y into intent I1`);
  arJob.status = arJob.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: arJob.job_id, wait_seconds: 0 }, h.exec);

  const source = Object.values(h.readJobWorktrees().slots).find(slot => slot.job_id === j2.job_id);
  assert.equal(source.status, 'retained');
  assert.equal(source.retained_reason, 'merged_conflict');
  await h.reviewJob(j1.job_id, 'verified', 'J1 verified');
  await h.reviewJob(j2.job_id, 'verified', 'J2 verified');
  const revAr = await h.reviewJob(arJob.job_id, 'verified', 'auto-resolve verified');
  assert.match(revAr.next, /自动合并回/);
});

test('review278 M2: a slot edited after the conflict landed gets no conflict state', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('ar2-pending-conflict-edited');
  const sessionId = 'session-dd44ee55-ar2e';
  const log = [userEvent('重构共享模块支持特性X和特性Y')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '重构共享模块支持特性X和特性Y', tag: '共享模块XY' }, h.exec);
  const run = task => h.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task, scope: ['src/shared.txt'], acceptance: ['共享特性生效'],
  }, h.exec);
  const j1 = h.jobs.get((await run('在 src/shared.txt 实现特性X')).job_id);
  const j2 = h.jobs.get((await run('在 src/shared.txt 实现特性Y')).job_id);
  writeFileSync(path.join(j1.cwd, 'src', 'shared.txt'), 'featureX=1\nline2-initial\n');
  j1.worktree_commit = commitAll(j1.cwd, `${j1.job_id}: add feature X`);
  j1.status = j1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);
  writeFileSync(path.join(j2.cwd, 'src', 'shared.txt'), 'featureY=1\nline2-initial\n');
  j2.worktree_commit = commitAll(j2.cwd, `${j2.job_id}: add feature Y`);
  j2.status = j2.execution_status = 'completed';
  const intentHead = git(repo, 'rev-parse', 'refs/heads/intent/dd44ee55/I1').trim();
  try {
    git(j2.cwd, 'merge', '--no-overwrite-ignore', '--no-ff', '--no-commit', intentHead);
  } catch {
    // Expected conflict
  }
  writeFileSync(path.join(j2.cwd, 'src', 'shared.txt'), 'hand edited\n');
  await h.tools.get('codex_status').execute({ job_id: j2.job_id, wait_seconds: 0 }, h.exec);
  const slot = Object.values(h.readJobWorktrees().slots).find(item => item.job_id === j2.job_id);
  assert.equal(slot.status, 'conflict');
  assert.equal(slot.retained_detail?.conflictState, undefined);
});

test('autoresolve #3: auto-resolve fails verification twice -> intent becomes waiting_user ("等你"), notifies planner, and stops dispatching further jobs', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('ar3-fail-twice-waiting-user');
  const sessionId = 'session-cc33dd44-ar3';
  const log = [userEvent('目的A改共享文件，目的B也改共享文件')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B也改共享文件', tag: 'B改共享' }, h.exec);

  const jobA = await h.runAndCompleteWrite({
    intent_id: 'I1', task: 'A 修改 src/shared.txt', scope: ['src/shared.txt'],
  }, ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-A\nline2-initial\n'));
  const jobB = await h.runAndCompleteWrite({
    intent_id: 'I2', task: 'B 修改 src/shared.txt', scope: ['src/shared.txt'],
  }, ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-B\nline2-initial\n'));

  await h.reviewJob(jobA.jobId, 'verified', 'A verified');
  await h.reviewJob(jobB.jobId, 'verified', 'B verified');

  assert.equal(h.autoResolveStarts.length, 1, 'attempt 1 must be dispatched');
  const ar1 = h.autoResolveStarts[0];

  // Attempt #1 completes a bad resolution (e.g. drops A's intent) and fails verification (needs_changes)
  try { git(ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(ar1.cwd, 'src', 'shared.txt'), 'only-B-dropped-A\nline2-initial\n');
  ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: attempt 1 bad merge`);
  ar1.status = 'completed';
  ar1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);

  const revFail1 = await h.reviewJob(ar1.job_id, 'needs_changes', '丢失了目的A的改动意图');
  assert.match(revFail1.next, /自动派出第 2\/2 次解冲突写单/);
  assert.equal(h.autoResolveStarts.length, 2, 'attempt 2 must be dispatched automatically after attempt 1 fails verification');

  const ar2 = h.autoResolveStarts[1];
  assert.equal(ar2.context.routing.auto_resolve_attempt, 2);
  assert.match(ar2.context.task, /丢失了目的A的改动意图/, 'attempt 2 prompt must include attempt 1 failure reason');

  const listAttempt2 = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  const i2Attempt2 = listAttempt2.intents.find((i) => i.id === 'I2');
  assert.equal(i2Attempt2.state, 'blocked');
  assert.equal(i2Attempt2.state_label, '受阻（自动解冲突第 2 次）');

  // Attempt #2 ALSO fails verification -> must become waiting_user ("等你"), notify planner, and NEVER dispatch a 3rd job!
  writeFileSync(path.join(ar2.cwd, 'src', 'shared.txt'), 'still-broken\nline2-initial\n');
  ar2.worktree_commit = commitAll(ar2.cwd, `${ar2.job_id}: attempt 2 still bad`);
  ar2.status = 'completed';
  ar2.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: ar2.job_id, wait_seconds: 0 }, h.exec);

  const revFail2 = await h.reviewJob(ar2.job_id, 'needs_changes', '仍然破坏了测试');
  assert.match(revFail2.next, /连续失败 2 次/);
  assert.match(revFail2.next, /waiting_user|等你/);
  assert.match(revFail2.next, /src\/shared\.txt/);
  assert.match(revFail2.next, /仍然破坏了测试/);
  assert.equal(h.autoResolveStarts.length, 2, 'must NOT dispatch a 3rd auto-resolve job');

  // Verify intent state in both codex_intent list and panel API is waiting_user ("等你")
  const listExhausted = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  const i2Exhausted = listExhausted.intents.find((i) => i.id === 'I2');
  assert.equal(i2Exhausted.state, 'waiting_user');
  assert.equal(i2Exhausted.state_label, '等你');

  const panelExhausted = await h.fetchPanelIntents();
  assert.equal(panelExhausted.intents.find((i) => i.id === 'I2').state, 'waiting_user');

  // Verify merge-health records auto_resolve_exhausted with files & failure reason
  const health = Object.values(h.readMergeHealth().entries).find((e) => e.source === 'intent_merge' && e.intent_id === 'I2');
  assert.equal(health.reason, 'auto_resolve_exhausted');
  assert.deepEqual(health.files, ['src/shared.txt']);
  assert.match(health.message, /仍然破坏了测试/);

  // Item 5a: exhaustion was already delivered in codex_review's receipt (revFail2.next),
  // so no redundant queued [codex-conductor] wakeup is injected into the session inbox.
  assert.equal(h.notifications.length, 0, 'exhaustion already delivered in codex_review receipt must not inject a duplicate wakeup');

  // Retrying merge manually or via periodic reconcile must NOT dispatch a 3rd job or spam notifications
  await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  assert.equal(h.autoResolveStarts.length, 2, 'manual merge retry must not exceed max 2 auto-resolve attempts');
  assert.equal(h.notifications.length, 0, 'exhaustion notification must not spam planner repeatedly');
});

test('autoresolve #4: attempt count persists across plugin restart (re-apply) and attempt 2 passing verification supersedes attempt 1 needs_changes', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('ar4-restart-persistence');
  const sessionId = 'session-dd44ee55-ar4';
  const log = [userEvent('目的1修改共享文件，目的2也修改共享文件，目的3也修改共享文件')];
  const sharedJobs = new Map();
  const sharedSeq = { value: 0 };
  const sharedNotifications = [];

  // --- First plugin instance ---
  const h1 = createPluginHarness({
    repo, stateDir, wtRoot, sessionId, log, perJob: true, sharedJobs, sharedSeq, sharedNotifications,
  });
  await h1.tools.get('codex_intent').execute({ action: 'open', quote: '目的1修改共享文件', tag: '目的1改共享' }, h1.exec);
  await h1.tools.get('codex_intent').execute({ action: 'open', quote: '目的2也修改共享文件', tag: '目的2改共享' }, h1.exec);
  await h1.tools.get('codex_intent').execute({ action: 'open', quote: '目的3也修改共享文件', tag: '目的3改共享' }, h1.exec);

  const job1 = await h1.runAndCompleteWrite({
    intent_id: 'I1', task: 'I1 修改 src/shared.txt', scope: ['src/shared.txt'],
  }, ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-I1\nline2-initial\n'));
  const job2 = await h1.runAndCompleteWrite({
    intent_id: 'I2', task: 'I2 修改 src/shared.txt', scope: ['src/shared.txt'],
  }, ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-I2\nline2-initial\n'));
  const job3 = await h1.runAndCompleteWrite({
    intent_id: 'I3', task: 'I3 修改 src/shared.txt', scope: ['src/shared.txt'],
  }, ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'from-I3\nline2-initial\n'));

  await h1.reviewJob(job1.jobId, 'verified', 'I1 ok');
  await h1.reviewJob(job2.jobId, 'verified', 'I2 ok');
  assert.equal(h1.autoResolveStarts.length, 1);
  const i2Ar1 = h1.autoResolveStarts[0];

  // Complete I2 attempt #1 (bad) and settle, then dispose plugin (simulate restart!) BEFORE review
  try { git(i2Ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(i2Ar1.cwd, 'src', 'shared.txt'), 'bad-I2-attempt1\nline2-initial\n');
  i2Ar1.worktree_commit = commitAll(i2Ar1.cwd, `${i2Ar1.job_id}: bad attempt 1`);
  i2Ar1.status = 'completed';
  i2Ar1.execution_status = 'completed';
  await h1.tools.get('codex_status').execute({ job_id: i2Ar1.job_id, wait_seconds: 0 }, h1.exec);
  h1.dispose();

  // --- Second plugin instance (re-apply on same stateDir & jobs) ---
  const h2 = createPluginHarness({
    repo, stateDir, wtRoot, sessionId, log, perJob: true, sharedJobs, sharedSeq, sharedNotifications,
  });
  // Persisted count must still show attempt 1 resolving after restart
  const listAfterRestart = await h2.tools.get('codex_intent').execute({ action: 'list' }, h2.exec);
  assert.equal(listAfterRestart.intents.find((i) => i.id === 'I2').state_label, '受阻（自动解冲突第 1 次）');

  // Now fail I2 attempt #1 under restarted plugin -> must dispatch attempt #2 (NOT attempt #1 again!)
  const revI2Fail1 = await h2.reviewJob(i2Ar1.job_id, 'needs_changes', '重启后判第一次未通过');
  assert.match(revI2Fail1.next, /自动派出第 2\/2 次解冲突写单/);
  assert.equal(h2.autoResolveStarts.length, 1);
  const i2Ar2 = h2.autoResolveStarts[0];
  assert.equal(i2Ar2.context.routing.auto_resolve_attempt, 2);

  // Now I2 attempt #2 fixes the conflict and PASSES verification -> must supersede attempt #1 and merge cleanly to main!
  writeFileSync(path.join(i2Ar2.cwd, 'src', 'shared.txt'), 'from-I1\nfrom-I2\nline2-initial\n');
  i2Ar2.worktree_commit = commitAll(i2Ar2.cwd, `${i2Ar2.job_id}: attempt 2 good resolution`);
  i2Ar2.status = 'completed';
  i2Ar2.execution_status = 'completed';
  await h2.tools.get('codex_status').execute({ job_id: i2Ar2.job_id, wait_seconds: 0 }, h2.exec);
  const revI2Pass2 = await h2.reviewJob(i2Ar2.job_id, 'verified', 'attempt 2 verified');
  assert.match(revI2Pass2.next, /自动合并回/, `attempt 2 passing verification must supersede attempt 1 and merge, got: ${revI2Pass2.next}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'shared.txt'), 'utf8'), 'from-I1\nfrom-I2\nline2-initial\n');

  // Now verify restart exhaustion persistence on I3:
  await h2.reviewJob(job3.jobId, 'verified', 'I3 ok');
  const i3Ar1 = h2.autoResolveStarts[1];
  try { git(i3Ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(i3Ar1.cwd, 'src', 'shared.txt'), 'bad-I3-1\n');
  i3Ar1.worktree_commit = commitAll(i3Ar1.cwd, `${i3Ar1.job_id}: I3 bad 1`);
  i3Ar1.status = 'completed';
  i3Ar1.execution_status = 'completed';
  await h2.tools.get('codex_status').execute({ job_id: i3Ar1.job_id, wait_seconds: 0 }, h2.exec);
  await h2.reviewJob(i3Ar1.job_id, 'needs_changes', 'I3 第一次失败');
  const i3Ar2 = h2.autoResolveStarts[2];
  assert.equal(i3Ar2.context.routing.auto_resolve_attempt, 2);
  h2.dispose();

  // --- Third plugin instance (re-apply again while I3 attempt #2 is active) ---
  const h3 = createPluginHarness({
    repo, stateDir, wtRoot, sessionId, log, perJob: true, sharedJobs, sharedSeq, sharedNotifications,
  });
  const listBeforeFail2 = await h3.tools.get('codex_intent').execute({ action: 'list' }, h3.exec);
  assert.equal(listBeforeFail2.intents.find((i) => i.id === 'I3').state_label, '受阻（自动解冲突第 2 次）');

  writeFileSync(path.join(i3Ar2.cwd, 'src', 'shared.txt'), 'bad-I3-2\n');
  i3Ar2.worktree_commit = commitAll(i3Ar2.cwd, `${i3Ar2.job_id}: I3 bad 2`);
  i3Ar2.status = 'completed';
  i3Ar2.execution_status = 'completed';
  await h3.tools.get('codex_status').execute({ job_id: i3Ar2.job_id, wait_seconds: 0 }, h3.exec);
  await h3.reviewJob(i3Ar2.job_id, 'needs_changes', 'I3 第二次失败');

  assert.equal(h3.autoResolveStarts.length, 0, 'after restart, failing attempt #2 must NOT dispatch a 3rd job');
  const listEnd = await h3.tools.get('codex_intent').execute({ action: 'list' }, h3.exec);
  assert.equal(listEnd.intents.find((i) => i.id === 'I3').state, 'waiting_user');
  assert.equal(listEnd.intents.find((i) => i.id === 'I3').state_label, '等你');
  h3.dispose();
});

test('autoresolve #5: same intent never has two auto-resolve jobs running simultaneously (in-flight, running, or awaiting verification)', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('ar5-single-flight');
  const sessionId = 'session-ee55ff66-ar5';
  const log = [userEvent('目的A改共享文件，目的B也改共享文件')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的A改共享文件', tag: 'A改共享' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '目的B也改共享文件', tag: 'B改共享' }, h.exec);

  const jobA = await h.runAndCompleteWrite({
    intent_id: 'I1', task: 'A 修改 src/shared.txt', scope: ['src/shared.txt'],
  }, ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'A-change\nline2-initial\n'));
  const jobB = await h.runAndCompleteWrite({
    intent_id: 'I2', task: 'B 修改 src/shared.txt', scope: ['src/shared.txt'],
  }, ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'B-change\nline2-initial\n'));

  await h.reviewJob(jobA.jobId, 'verified', 'A ok');
  await h.reviewJob(jobB.jobId, 'verified', 'B ok');
  assert.equal(h.autoResolveStarts.length, 1);

  // While attempt #1 is still running, fire concurrent codex_worktree merge calls
  await Promise.all([
    h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec),
    h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec),
  ]);
  assert.equal(h.autoResolveStarts.length, 1, 'must NOT dispatch a second auto-resolve job while first is running');

  // Even after attempt #1 completes execution and is awaiting verification (unreviewed), must NOT dispatch a second one
  const ar1 = h.autoResolveStarts[0];
  try { git(ar1.cwd, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(ar1.cwd, 'src', 'shared.txt'), 'A-change\nB-change\nline2-initial\n');
  ar1.worktree_commit = commitAll(ar1.cwd, `${ar1.job_id}: resolved`);
  ar1.status = 'completed';
  ar1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: ar1.job_id, wait_seconds: 0 }, h.exec);

  await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  assert.equal(h.autoResolveStarts.length, 1, 'must NOT dispatch a second auto-resolve job while first is awaiting verification');
});

test('autoresolve #6: legacy conv/<tag> path without intent_id does NOT trigger auto-resolve and keeps exact legacy conflict behavior', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('ar6-legacy-conv-unchanged');
  const sessionId = 'session-ff667788-ar6';
  const log = [];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  // No codex_intent opened -> legacy conv/<tag> path
  const job = await h.runAndCompleteWrite({
    task: '更新 src/shared.txt（旧路径）',
    scope: ['src/shared.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'shared.txt'), 'legacy-conv-change\nline2-initial\n');
  });
  assert.equal(job.job.context.routing.worktree_intent_branch, undefined);

  // Create a conflicting commit directly on main
  writeFileSync(path.join(repo, 'src', 'shared.txt'), 'direct-main-change\nline2-initial\n');
  commitAll(repo, 'conflicting change on main');

  // Verify legacy job -> mergeConversation conflicts in conv_wt, must NOT dispatch any auto-resolve write job!
  const rev = await h.reviewJob(job.jobId, 'verified', 'legacy verified');
  assert.match(rev.next, /有冲突/);
  assert.equal(h.autoResolveStarts.length, 0, 'legacy conv/<tag> conflict must NOT trigger auto-resolve');
  assert.equal(Object.keys(h.readAutoResolve().entries).length, 0, 'legacy path must NOT write intent-autoresolve.json');

  // Also test legacy Stage B (job -> conv) conflict does NOT trigger auto-resolve
  const { repo: repo2, stateDir: sd2, wtRoot: wt2 } = createTempRepo('ar6b-legacy-job-to-conv');
  const h2 = createPluginHarness({ repo: repo2, stateDir: sd2, wtRoot: wt2, sessionId: 'session-ff667799-ar6b', log, perJob: true });
  const s1 = await h2.tools.get('codex_run').execute({
    write: true, cwd: repo2, task: '旧路径并行单1修改共享文件', scope: ['src/shared.txt'], acceptance: ['单1改动完成'],
  }, h2.exec);
  const s2 = await h2.tools.get('codex_run').execute({
    write: true, cwd: repo2, task: '旧路径并行单2修改共享文件', scope: ['src/shared.txt'], acceptance: ['单2改动完成'],
  }, h2.exec);
  const lj1 = h2.jobs.get(s1.job_id);
  const lj2 = h2.jobs.get(s2.job_id);
  writeFileSync(path.join(lj1.cwd, 'src', 'shared.txt'), 'legacy-1\nline2-initial\n');
  lj1.worktree_commit = commitAll(lj1.cwd, `${lj1.job_id}: l1`);
  lj1.status = 'completed';
  lj1.execution_status = 'completed';
  await h2.tools.get('codex_status').execute({ job_id: lj1.job_id, wait_seconds: 0 }, h2.exec);

  writeFileSync(path.join(lj2.cwd, 'src', 'shared.txt'), 'legacy-2\nline2-initial\n');
  lj2.worktree_commit = commitAll(lj2.cwd, `${lj2.job_id}: l2`);
  lj2.status = 'completed';
  lj2.execution_status = 'completed';
  const settleLj2 = await h2.tools.get('codex_status').execute({ job_id: lj2.job_id, wait_seconds: 0 }, h2.exec);
  assert.match(settleLj2.next, /发生冲突/);
  assert.equal(h2.autoResolveStarts.length, 0, 'legacy job->conv conflict must NOT trigger auto-resolve');
  assert.equal(Object.keys(h2.readAutoResolve().entries).length, 0);
});

test('autoresolve #7: auditIntentCommits unit test — merge commit bringing main into intent branch excludes commits already on main while still rejecting unverified non-main commits', async () => {
  const { repo } = createTempRepo('ar7-audit-merge-main');
  const conv = await openWorktree({ repo, owner: 'session-1234abcd-ar7', maxUntracked: 10 });
  const ensured = await ensureIntentBranch({ repo, convBranch: conv.branch, intentId: 'I2', baseBranch: 'main' });

  // Commit directly on main (unattributed, not in intent-commits.json) + delete an obsolete file on main
  writeFileSync(path.join(repo, 'src', 'shared.txt'), 'from-main\nline2-initial\n');
  rmSync(path.join(repo, 'src', 'main-only-obsolete.txt'));
  const mainCommitSha = commitAll(repo, 'manual commit on main with no job_id');

  // Job J_orig commits on intent/I2
  const slot1 = await acquireJobWorktree({ repo, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/1234abcd/j1', existingSlots: [] });
  writeFileSync(path.join(slot1.path, 'src', 'shared.txt'), 'from-I2\nline2-initial\n');
  const origSha = commitAll(slot1.path, 'job-orig: edit shared');
  const m1 = await mergeJobToIntent({
    repo, intentBranch: ensured.branch, jobPath: slot1.path, jobBranch: slot1.branch, jobId: 'job-orig', jobBase: slot1.base,
    baseBranch: 'main', expectedCommit: origSha, requireExpectedCommit: true, scope: ['src/shared.txt'],
  });
  assert.equal(m1.status, 'merged');

  // Auto-resolve job J_res branches from intent/I2, merges main, resolves conflict, commits
  const slot2 = await acquireJobWorktree({ repo, convBranch: conv.branch, baseCommit: origSha, jobBranch: 'job/1234abcd/j2', existingSlots: [] });
  try { git(slot2.path, 'merge', '--no-edit', 'main'); } catch {}
  writeFileSync(path.join(slot2.path, 'src', 'shared.txt'), 'from-main\nfrom-I2\nline2-initial\n');
  const resolveSha = commitAll(slot2.path, 'job-res: resolve merge with main');
  const m2 = await mergeJobToIntent({
    repo, intentBranch: ensured.branch, jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'job-res', jobBase: slot2.base,
    baseBranch: 'main', expectedCommit: resolveSha, requireExpectedCommit: true, scope: ['src/shared.txt'],
  });
  assert.equal(m2.status, 'merged', `mergeJobToIntent must allow main's deletion while merging resolve commit: ${JSON.stringify(m2)}`);
  assert.deepEqual(m2.merged_commits, [resolveSha], 'merged_commits must exclude mainCommitSha');

  const jobsById = new Map([
    ['job-orig', { job_id: 'job-orig', status: 'completed', write: true, verification_status: 'verified', intent_id: 'I2', scope: ['src/shared.txt'], cwd: repo }],
    ['job-res', { job_id: 'job-res', status: 'completed', write: true, verification_status: 'verified', auto_resolve: true, worktree_commit: resolveSha, intent_id: 'I2', scope: ['src/shared.txt'], cwd: repo }],
  ]);
  const commitAttribution = {
    [origSha]: { job_id: 'job-orig', intent_id: 'I2' },
    [resolveSha]: { job_id: 'job-res', intent_id: 'I2' },
  };
  // Audit must PASS even though mainCommitSha is unattributed (it is already in baseRef 'main')
  const auditOk = await auditIntentCommits(repo, 'main', ensured.branch, {
    jobsById,
    commitAttribution,
    allowedIntents: ['I2'],
  });
  assert.equal(auditOk.ok, true, `audit must pass when main commits are in baseRef: ${JSON.stringify(auditOk)}`);
  assert.equal(auditOk.checked, 2, 'only origSha and resolveSha are in main..intentBranch');

  // If resolveSha is NOT verified yet, audit must still REJECT it!
  jobsById.get('job-res').verification_status = 'unreviewed';
  const auditUnverified = await auditIntentCommits(repo, 'main', ensured.branch, {
    jobsById,
    commitAttribution,
    allowedIntents: ['I2'],
  });
  assert.equal(auditUnverified.ok, false);
  assert.equal(auditUnverified.reason, 'unverified_commits');
  assert.equal(auditUnverified.unverified[0]?.sha, resolveSha);

  // Restore verified and verify mergeIntentToMain succeeds cleanly
  jobsById.get('job-res').verification_status = 'verified';
  const merged = await mergeIntentToMain({
    repo, intentBranch: ensured.branch, baseBranch: 'main', intentId: 'I2',
    jobsById, commitAttribution, allowedIntents: ['I2'],
  });
  assert.equal(merged.status, 'merged', `mergeIntentToMain must succeed: ${JSON.stringify(merged)}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'shared.txt'), 'utf8'), 'from-main\nfrom-I2\nline2-initial\n');
  assert.ok(mainCommitSha);
});
