import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { apply } from './index.mjs';
import { createHistoryTracker } from './handover.mjs';
import { permitBlockedReason } from './guard.mjs';
import { permitInstruction, permitVerificationTask, permitFindings } from './planner-fallback.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const gitOk = (cwd, ...args) => { try { git(cwd, ...args); return true; } catch { return false; } };
const userEvent = (text, time = Date.now() - 1000) => ({
  type: 'user/message',
  time,
  data: {
    role: 'user',
    source: { kind: 'user', principal: { kind: 'owner' } },
    content: [{ type: 'text', text }],
  },
});

function createTempRepo(t, name) {
  const root = mkdtempSync(path.join(tmpdir(), `refusal-gaps-${name}-`));
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }); } catch {} });
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const wtRoot = path.join(root, 'wt');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@local');
  git(repo, 'config', 'user.name', 'tester');
  writeFileSync(path.join(repo, 'src', 'a.txt'), 'a-initial\n');
  writeFileSync(path.join(repo, 'src', 'b.txt'), 'b-initial\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return { root, repo, stateDir, wtRoot };
}

function commitAll(cwd, msg = 'work') {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD').trim();
}

function permitSnapshot(found) {
  return createHash('sha256').update(JSON.stringify([
    found.job_id, found.started_at, found.finished_at, found.attempt, found.thread_id, found.conversation_id,
    found.context?.acceptance, found.context?.must_verify, (found.structured ?? found.report)?.criteria,
    (found.structured ?? found.report)?.deviations, found.out_of_scope ?? [],
    found.context.owner, found.context.task, found.context.routing?.intent_id,
    found.refusal_scope, found.refusal, found.worktree_commit, found.files_changed, (found.structured ?? found.report)?.blockers,
  ])).digest('hex');
}

function makeHarness(t, fixture, {
  sessionId = 'session-aaaa1111-gaps',
  log = [userEvent('执行任务')],
  verifyPaused = false,
  perJob = true,
  dagDispatch = undefined,
  plannerStart = null,
  launchGemini = undefined,
  geminiConfig = { command: 'C:/fixture/agy.exe' },
  extraConfig = {},
} = {}) {
  const { repo, stateDir, wtRoot } = fixture;
  const updateGoalFn = () => {};
  const tools = new Map([['update_goal', { execute: updateGoalFn }]]);
  const jobs = new Map();
  const services = new Map();
  const disposers = [];
  const planner = { closures: 0, guard: null, prompt: null, starts: [] };
  let execute = null;
  let seq = 0;

  const runner = async (_cfg, argv, opts = {}) => {
    const cmd = argv[0];
    if (cmd === 'start-planner-patch') {
      const payload = JSON.parse(opts.stdin || '{}');
      return plannerStart(payload, jobs, opts.approval);
    }
    if (cmd === 'refusal-permit') {
      const jobId = argv[1];
      const payload = JSON.parse(opts.stdin || '{}');
      const found = jobs.get(jobId);
      if (!found) return { status: 'failed', error_kind: 'unknown_job' };
      opts.approval?.check?.();
      const lifetime_s = typeof payload.lifetime_hours === 'number' && payload.lifetime_hours > 0
        ? Math.round(payload.lifetime_hours * 3600) : undefined;
      if (!found.refusal_permit) {
        const issued_ms = Math.max(Date.now(), Math.ceil((found.finished_at ?? 0) * 1000));
        found.refusal_permit = {
          job_id: jobId,
          owner: payload.owner,
          session: payload.session,
          issued_ms,
          ...(lifetime_s ? { lifetime_s } : {}),
          snapshot: permitSnapshot(found),
        };
      } else if (payload.renew === true) {
        const issued_ms = Math.max(Date.now(), found.refusal_permit.issued_ms);
        found.refusal_permit = {
          ...found.refusal_permit,
          issued_ms,
          ...(lifetime_s ? { lifetime_s } : {}),
        };
      }
      return { status: 'completed', permit: found.refusal_permit };
    }
    if (cmd === 'verification-version') return { status: 'completed', verification_version: 'child-tree-v1' };
    if (cmd === 'start') {
      const payload = JSON.parse(opts.stdin || '{}');
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd || repo);
      const jobId = `20261217-01000${++seq}-a0000${seq}`;
      const context = payload.context ?? {};
      const scope = [];
      for (let i = 0; i < argv.length; i++) if (argv[i] === '--scope') scope.push(argv[i + 1]);
      if (!scope.length && Array.isArray(payload.scope)) scope.push(...payload.scope);
      const writableRoots = [];
      for (let i = 0; i < argv.length; i++) if (argv[i] === '--writable-root') writableRoots.push(argv[i + 1]);
      const job = {
        job_id: jobId,
        cwd,
        scope,
        scope_paths: scope.map(p => (path.isAbsolute(p) ? p : path.resolve(cwd, p))),
        task_options: {
          engine: argv.includes('--engine') ? argv[argv.indexOf('--engine') + 1] : 'codex',
          ...(argv.includes('--model') ? { model: argv[argv.indexOf('--model') + 1] } : {}),
          ...(writableRoots.length ? { writable_roots: writableRoots } : {}),
        },
        sandbox: argv.includes('--sandbox') ? argv[argv.indexOf('--sandbox') + 1] : (context.write ? 'workspace-write' : 'read-only'),
        status: 'running',
        execution_status: 'running',
        verification_status: 'unreviewed',
        review_status: 'pending',
        report_status: 'valid',
        started_at: Date.now() / 1000 + seq * 0.01,
        context,
        log_dir: `/jobs/${jobId}`,
        structured: {
          summary: 'done',
          criteria: (context.acceptance ?? ['c1']).map(c => ({ criterion: c, status: 'met', evidence: 'ok' })),
          files_changed: [], deviations: [], unresolved: [], blockers: [],
        },
      };
      jobs.set(jobId, job);
      planner.starts.push({ jobId, argv, payload, job });
      return { ...job, status: 'running', thread_id: `th-${jobId}` };
    }
    if (cmd === 'status' || cmd === 'wait') {
      if (planner.beforeStatus) await planner.beforeStatus(argv[1]);
      const found = jobs.get(argv[1]);
      return found ? { ...found } : { status: 'failed', error_kind: 'unknown_job', job_id: argv[1] };
    }
    if (cmd === 'review') {
      const jobId = argv[1];
      const reviewPayload = JSON.parse(opts.stdin || '{}');
      const found = jobs.get(jobId);
      if (!found) return { status: 'failed', error_kind: 'unknown_job', job_id: jobId };
      const { owner_confirmation, ...review } = reviewPayload;
      if (found.error_kind === 'model_refused') {
        assert.equal(review.status, 'accepted_deviations');
        assert.ok(opts.approval);
        opts.approval.check();
        if (review.planner_resolution) planner.closures++;
      }
      found.verification_status = review.status;
      found.review_status = review.status;
      found.verification = { ...review, time: Date.now() / 1000 };
      return { ...found, appended: true };
    }
    if (cmd === 'list') {
      const ownerIdx = argv.indexOf('--owner');
      const owner = ownerIdx >= 0 ? argv[ownerIdx + 1] : null;
      const statusIdx = argv.indexOf('--status');
      const verOfIdx = argv.indexOf('--verification-of');
      const verOf = verOfIdx >= 0 ? argv[verOfIdx + 1] : null;
      const list = [...jobs.values()].filter(j =>
        (!owner || j.context?.owner === owner) &&
        (statusIdx < 0 || j.status === argv[statusIdx + 1]) &&
        (!verOf || j.context?.verification_of === verOf));
      return { status: 'completed', jobs: list, total: list.length, next_offset: null, eof: true };
    }
    if (cmd === 'products') return { status: 'completed', owner: sessionId, paths: [] };
    if (cmd === 'events') return { status: 'completed', events: [] };
    return { status: 'completed', jobs: [], total: 0, next_offset: null, eof: true };
  };

  const exec = { agent: { id: sessionId, model: { id: 'deepseek-chat' }, session: { header: { id: sessionId, cwd: repo }, log } } };
  const statusHandlers = [];
  const followups = [];
  exec.agent.status = 'idle';
  exec.agent.followup = msg => { followups.push(msg); };
  const ctx = {
    tools: {
      register: def => { tools.set(def.name, def); return () => tools.delete(def.name); },
      get: name => tools.get(name),
      guard: fn => { planner.guard = fn; return () => {}; },
    },
    on: (name, handler) => {
      if (name === 'tools/execute') execute = handler;
      if (name === 'agent/turn-stopping') planner.turnStopping = handler;
      if (name === 'agent/status') statusHandlers.push(handler);
      return () => {};
    },
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: name => {
      if (services.has(name)) return services.get(name);
      if (name === 'agents') return new Map([[sessionId, exec.agent]]);
      if (name === 'sessionController') return { resolveAgent: async id => (id === sessionId ? { agent: exec.agent } : undefined) };
      if (name === 'systemPrompt') return { section: s => { planner.prompt = s.text; } };
      if (name === 'plannerFallbackPolicy') return { trustedTools: new Map([['update_goal', updateGoalFn]]), authorize: async () => ({ allowed: true, version: 'p1' }) };
      if (name === 'sessions') return new Map([[sessionId, { header: { id: sessionId, cwd: repo } }]]);
      return undefined;
    },
  };

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  let sweepPermits;
  globalThis.setInterval = fn => {
    if (String(fn).includes('expirePermits')) sweepPermits = fn;
    return { unref: () => {} };
  };
  globalThis.clearInterval = () => {};
  try {
    apply(ctx, {
      stateDir,
      workspaces: [repo],
      worktree: { repos: [repo], root: wtRoot, perJob },
      plannerFallback: 'guarded',
      plannerReads: 'products',
      verifyPaused,
      autoVerify: 'off',
      closeoutGuard: false,
      taskBriefGuard: 'off',
      reviewEvidenceGuard: 'off',
      convergenceGuard: false,
      historicalGapReview: false,
      verifyEngine: 'codex',
      verifyModel: 'codex/gpt-6.3-astra',
      gemini: geminiConfig,
      ...(dagDispatch ? { dagDispatch } : {}),
      ...extraConfig,
    }, runner, launchGemini);
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }
  const dispose = () => { while (disposers.length) disposers.pop()?.(); };
  t.after(dispose);
  const run = (tool, args) => tools.get(tool).execute(args, exec);
  const readSlots = () => {
    const f = path.join(stateDir, 'job-worktrees.json');
    return existsSync(f) ? Object.values(JSON.parse(readFileSync(f, 'utf8')).slots) : [];
  };
  const emitIdle = () => { for (const fn of statusHandlers) fn({ agent: exec.agent, status: 'idle' }); };
  return { tools, jobs, planner, exec, run, execute: (e, next) => execute(e, next), readSlots, dispose, emitIdle, followups, services, sweepPermits };
}

test('Gap #1A: verifyPaused=true allows codex_planner_fallback delivered closeout via report_accepted with pause label', async t => {
  const fixture = createTempRepo(t, 'paused-planner');
  const quote = '修订 src/a.txt 文案';
  const childId = '20261217-019999-c00001';
  const h = makeHarness(t, fixture, {
    log: [userEvent(quote)],
    verifyPaused: true,
    plannerStart(payload, jobs) {
      const parent = jobs.get(payload.parent_job_id);
      const cwd = payload.routing.worktree_path;
      writeFileSync(path.join(cwd, 'src', 'a.txt'), payload.changes[0].text);
      const sha = commitAll(cwd, `${childId}: 修订`);
      const child = {
        ...parent,
        job_id: childId,
        cwd,
        context: { ...parent.context, routing: payload.routing },
        status: 'completed',
        execution_status: 'completed',
        error_kind: undefined,
        refusal_scope: undefined,
        task_options: { engine: 'planner' },
        worktree_commit: sha,
        worktree_head: sha,
        files_changed_total: 1,
        files_changed: [{ path: 'src/a.txt', change: 'modified' }],
        report_status: 'valid',
        finished_at: Date.now() / 1000,
        structured: {
          summary: '已修订',
          criteria: [{ criterion: '文案已修订', status: 'met', evidence: 'src/a.txt:1' }],
          files_changed: ['src/a.txt'], deviations: [], blockers: [], unresolved: [],
        },
      };
      jobs.set(childId, child);
      return { status: 'completed', job_id: childId };
    },
  });
  await h.run('codex_intent', { action: 'open', quote, tag: '修订文案' });
  const { job_id } = await h.run('codex_run', {
    engine: 'gemini', task: quote, acceptance: ['文案已修订'], intent_id: 'I1',
    cwd: fixture.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'],
  });
  const parent = h.jobs.get(job_id);
  Object.assign(parent, {
    status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: '无法完成修订' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, diff_status: 'empty', out_of_scope: [],
    finished_at: Date.now() / 1000, structured: undefined,
  });
  // Ordinary codex_verify remains paused!
  await assert.rejects(h.run('codex_verify', { job_id }), /核验已按用户要求暂停/);

  const init = await h.run('codex_status', { job_id, wait_seconds: 0 });
  assert.match(init.next, /codex_planner_fallback\(action="inspect"\)/);
  const view = await h.run('codex_planner_fallback', { action: 'inspect', job_id, paths: ['src/a.txt'] });
  const started = await h.run('codex_planner_fallback', {
    action: 'submit', handle: view.handle,
    changes: [{ path: 'src/a.txt', text: '修订后正文\n' }],
    criteria: [{ index: 1, status: 'met', evidence: 'src/a.txt 已修订' }],
  });
  assert.equal(started.job_id, childId);
  assert.match(started.next, /未核验（核验已暂停）/);

  // Status on child guides report-based codex_review without launching Astra verify.
  const childStatus = await h.run('codex_status', { job_id: childId, wait_seconds: 0 });
  assert.match(childStatus.next, /codex_review.*report_accepted|未核验（核验已暂停）/);
  assert.equal(h.planner.starts.some(s => s.payload.context?.verification_of === childId), false);

  // Reviewing child as verified downgrades to report_accepted and auto-closes parent refusal with 未核验（核验已暂停）.
  const childReviewed = await h.run('codex_review', {
    job_id: childId, status: 'verified', notes: '按执行报告验收',
    criteria: [{ index: 1, status: 'met', evidence: 'src/a.txt:1 已修订' }],
  });
  assert.equal(childReviewed.verification_status, 'report_accepted');
  assert.match(h.jobs.get(childId).verification.notes, /未核验（核验已暂停）/);
  assert.equal(parent.verification_status, 'accepted_deviations');
  assert.equal(parent.verification.planner_resolution.outcome, 'delivered');
  assert.equal(parent.verification.planner_resolution.delivery.report_accepted, true);
  assert.match(parent.verification.notes, /未核验（核验已暂停）/);
  assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), '修订后正文\n');

  // Goal completion must pass cleanly (deliveryReviewBlock accepts paused report_accepted delivery).
  h.exec.agent.session.log.push({ type: 'tool/call', time: Date.now(), data: { name: 'codex_run' } });
  const goalRes = await h.execute({ ...h.exec, name: 'update_goal', arguments: { action: 'complete' } }, async () => ({ success: true }));
  assert.equal(goalRes.success, true, goalRes.error?.message);
});

test('Gap #1B: verifyPaused=true allows 4h direct permit closeout via codex_review with slot merge and pause label', async t => {
  const fixture = createTempRepo(t, 'paused-direct');
  const quote = '修改 src/a.txt 并直接交付按报告验收';
  const h = makeHarness(t, fixture, { log: [userEvent(quote)], verifyPaused: true });
  await h.run('codex_intent', { action: 'open', quote, tag: '直接交付' });
  const { job_id } = await h.run('codex_run', {
    engine: 'gemini', task: quote, acceptance: ['src/a.txt 已更新'], intent_id: 'I1',
    cwd: fixture.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'],
  });
  const parent = h.jobs.get(job_id);
  Object.assign(parent, {
    status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: '拒绝修改' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, diff_status: 'empty', out_of_scope: [],
    finished_at: Date.now() / 1000, structured: undefined,
  });
  parent.context.routing.planner_authorized = false;

  const st = await h.run('codex_status', { job_id, wait_seconds: 0 });
  assert.match(st.next, /临时许可/);
  assert.match(st.next, /codex_review/);
  assert.match(st.next, /未核验（核验已暂停）/);
  assert.doesNotMatch(st.next, /调用 codex_verify/);
  assert.equal(h.planner.guard({ ...h.exec, name: 'write', arguments: { path: path.join(parent.cwd, 'src', 'a.txt') } }), undefined);

  // Edit in the preserved worktree slot.
  writeFileSync(path.join(parent.cwd, 'src', 'a.txt'), 'direct-paused-content\n');
  // codex_verify remains paused.
  await assert.rejects(h.run('codex_verify', { job_id }), /核验已按用户要求暂停/);

  // Close directly via codex_review(status="verified") under verifyPaused.
  const closed = await h.run('codex_review', {
    job_id, status: 'verified', notes: '已在槽位完成修改并自查',
    criteria: [{ index: 1, status: 'met', evidence: '已写入 src/a.txt 为 direct-paused-content' }],
  });
  assert.equal(closed.verification_status, 'accepted_deviations');
  assert.equal(parent.verification.planner_resolution.outcome, 'direct_delivered');
  assert.equal(parent.verification.planner_resolution.report_accepted, true);
  assert.match(parent.verification.notes, /未核验（核验已暂停）/);
  assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), 'direct-paused-content\n');
  assert.ok(h.readSlots().every(s => s.status === 'idle'), 'slot must be merged and recycled to idle');
  assert.ok(h.planner.guard({ ...h.exec, name: 'write', arguments: { path: path.join(fixture.repo, 'src', 'a.txt') } }), 'guard must re-lock after close');
});

test('Gap #2: command/test write jobs route directly to 4h permit (and empty fallback can escalate & reclaim slot)', async t => {
  // Part A: proactive routing for command/test task
  const fixtureA = createTempRepo(t, 'cmd-route');
  const quoteA = '修改 src/a.txt 并运行 node --test 跑通单测';
  const hA = makeHarness(t, fixtureA, { log: [userEvent(quoteA)], verifyPaused: true });
  await hA.run('codex_intent', { action: 'open', quote: quoteA, tag: '跑通单测' });
  const { job_id: jA } = await hA.run('codex_run', {
    engine: 'gemini', task: quoteA, acceptance: ['node --test 全部通过'], intent_id: 'I1',
    cwd: fixtureA.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'],
  });
  const parentA = hA.jobs.get(jA);
  Object.assign(parentA, {
    status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: '无法完成' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, diff_status: 'empty', out_of_scope: [],
    finished_at: Date.now() / 1000, structured: undefined,
  });
  const stA = await hA.run('codex_status', { job_id: jA, wait_seconds: 0 });
  assert.match(stA.next, /临时许可/, 'command write job must skip pure-text fallback and issue 4h permit');
  assert.doesNotMatch(stA.next, /codex_planner_fallback\(action="inspect"\)/);
  const slotA = hA.readSlots().find(s => s.job_id === jA);
  assert.ok(slotA && slotA.status === 'in_use', `slot must be preserved for command write job; slots=${JSON.stringify(hA.readSlots())}; next=${stA.next}`);

  // Part B: runtime fallback from codex_planner_fallback to 4h permit with slot reclaim
  const fixtureB = createTempRepo(t, 'escalate-permit');
  const quoteB = '更新 src/a.txt 内容';
  const hB = makeHarness(t, fixtureB, { log: [userEvent(quoteB)], verifyPaused: true });
  await hB.run('codex_intent', { action: 'open', quote: quoteB, tag: '更新内容' });
  const { job_id: jB } = await hB.run('codex_run', {
    engine: 'gemini', task: quoteB, acceptance: ['内容已更新'], intent_id: 'I1',
    cwd: fixtureB.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'],
  });
  const parentB = hB.jobs.get(jB);
  Object.assign(parentB, {
    status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: '无法完成' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, diff_status: 'empty', out_of_scope: [],
    finished_at: Date.now() / 1000, structured: undefined,
  });
  const stB = await hB.run('codex_status', { job_id: jB, wait_seconds: 0 });
  assert.match(stB.next, /codex_planner_fallback\(action="inspect"\)/);
  assert.ok(hB.readSlots().every(s => s.status === 'idle'), 'slot was initially recycled for planner fallback');

  const viewB = await hB.run('codex_planner_fallback', { action: 'inspect', job_id: jB, paths: ['src/a.txt'] });
  const escalated = await hB.run('codex_planner_fallback', {
    action: 'submit', handle: viewB.handle, changes: [], fallback_to_permit: true,
    criteria: [{ index: 1, status: 'blocked', evidence: '需要运行测试命令，纯文本补交无法执行' }],
  });
  assert.equal(escalated.escalated_to_permit, true);
  assert.match(escalated.next, /临时许可/);
  const reclaimedSlot = hB.readSlots().find(s => s.job_id === jB);
  assert.ok(reclaimedSlot && reclaimedSlot.status === 'in_use', 'original slot must be reclaimed for 4h permit');

  writeFileSync(path.join(reclaimedSlot.path, 'src', 'a.txt'), 'reclaimed-slot-delivery\n');
  const closedB = await hB.run('codex_review', {
    job_id: jB, status: 'verified', notes: '回落临时许可完成并实测',
    criteria: [{ index: 1, status: 'met', evidence: '已修改 src/a.txt 并验证' }],
  });
  assert.equal(parentB.verification.planner_resolution.outcome, 'direct_delivered');
  assert.equal(git(fixtureB.repo, 'show', 'main:src/a.txt'), 'reclaimed-slot-delivery\n', `next=${closedB.next}; slots=${JSON.stringify(hB.readSlots())}`);
});

test('Gap #3: gemini_write refusal issues 4h temporary permit and unlocks DeepSeek tools for direct delivery', async t => {
  const fixture = createTempRepo(t, 'gemini-write-refusal');
  writeFileSync(path.join(fixture.repo, 'notes.md'), '素材内容\n');
  const fakeLaunch = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { return true; },
    });
    setImmediate(() => {
      child.stdout.write(JSON.stringify({ event: 'message', role: 'assistant', text: 'Sorry, I cannot fulfill this request due to safety filters.' }) + '\n');
      child.stdout.end(JSON.stringify({ event: 'result', result: { status: 'FAILED', response: 'Sorry, I cannot fulfill this request.' } }) + '\n');
      child.stderr.end();
      child.emit('close', 1, null);
    });
    return child;
  };
  const h = makeHarness(t, fixture, {
    log: [userEvent('请根据 notes.md 写一份 chapter.md')],
    verifyPaused: true,
    launchGemini: fakeLaunch,
  });
  await h.run('codex_intent', { action: 'open', quote: '请根据 notes.md 写一份 chapter.md', tag: '写一份' });
  const targetOut = path.join(fixture.repo, 'chapter.md');
  assert.ok(h.planner.guard({ ...h.exec, name: 'write', arguments: { path: targetOut } }), 'guard blocks write before refusal');

  const res = await h.run('gemini_write', {
    prompt: '请根据素材 notes.md 编写完整的 chapter.md 正文内容',
    sources: ['notes.md'],
    output: 'chapter.md',
    cwd: fixture.repo,
    background: false,
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.error_kind, 'model_refused');
  assert.ok(res.refusal_permit?.job_id?.startsWith('gw-'), 'gemini_write refusal must attach refusal_permit');
  assert.match(res.next, /临时许可.*chapter\.md/);
  assert.match(res.next, /未核验（核验已暂停）/);
  // Guard now permits DeepSeek to write chapter.md directly while still blocking state dir!
  assert.equal(h.planner.guard({ ...h.exec, name: 'write', arguments: { path: targetOut } }), undefined);
  assert.ok(h.planner.guard({ ...h.exec, name: 'write', arguments: { path: path.join(fixture.stateDir, 'refusal-permits.json') } }));
  // Retrying the same gemini_write prompt hits circuit breaker AND reminds about the active 4h permit.
  await assert.rejects(h.run('gemini_write', {
    prompt: '请根据素材 notes.md 编写完整的 chapter.md 正文内容',
    sources: ['notes.md'],
    output: 'chapter.md',
    cwd: fixture.repo,
    background: false,
  }), /4 小时临时许可/);
});

test('Gap #4: closePermit calls onDagReviewRecorded and unlocks downstream DAG node', async t => {
  const fixture = createTempRepo(t, 'dag-unblock');
  const quote = '按 DAG 先完成 A 再执行 B';
  const h = makeHarness(t, fixture, {
    log: [userEvent(quote)],
    verifyPaused: true,
    dagDispatch: { enabled: true, maxNodes: 10, reconcileIntervalSeconds: 0 },
  });
  await h.run('codex_intent', { action: 'open', quote, tag: '完成A' });
  await h.run('codex_dag', {
    action: 'submit',
    title: 'refusal-unblock',
    nodes: [
      { id: 'A', task: '修改 src/a.txt 并运行 node --test 跑通单测', acceptance: ['A 完成'], write: true, scope: ['src/a.txt'], required_writes: ['src/a.txt'], cwd: fixture.repo, engine: 'gemini', intent_id: 'I1' },
      { id: 'B', depends_on: ['A'], task: '只读核对 A 的结果', acceptance: ['B 完成'], write: false, cwd: fixture.repo, intent_id: 'I1' },
    ],
  });
  const startA = h.planner.starts.find(s => s.payload.context.routing?.dag_node_id === 'A');
  assert.ok(startA, 'node A must be dispatched');
  const jobA = startA.job;
  Object.assign(jobA, {
    status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: '拒绝执行' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, diff_status: 'empty', out_of_scope: [],
    finished_at: Date.now() / 1000, structured: undefined,
  });

  const stA = await h.run('codex_status', { job_id: jobA.job_id, wait_seconds: 0 });
  assert.match(stA.next, /临时许可/);
  // Node B must NOT be dispatched while node A is still refused/unclosed.
  assert.equal(h.planner.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false);

  writeFileSync(path.join(jobA.cwd, 'src', 'a.txt'), 'dag-node-a-delivered\n');
  const closedA = await h.run('codex_review', {
    job_id: jobA.job_id, status: 'verified', notes: 'DAG 节点 A 已直接交付',
    criteria: [{ index: 1, status: 'met', evidence: '已修改 src/a.txt' }],
  });
  assert.equal(closedA.verification_status, 'accepted_deviations');
  assert.equal(jobA.verification.planner_resolution.outcome, 'direct_delivered');
  // Downstream node B must now be unlocked and dispatched!
  const startB = h.planner.starts.find(s => s.payload.context.routing?.dag_node_id === 'B');
  assert.ok(startB, `downstream DAG node B must be unlocked and dispatched after closePermit, got starts=${JSON.stringify(h.planner.starts.map(s => s.payload.context.routing?.dag_node_id))}`);
  assert.match(closedA.next, /DAG 进度/);
});

test('Gap #5: Astra verifier refusal under 4h permit settles cleanly without infinite retry and retains slot', async t => {
  const fixture = createTempRepo(t, 'astra-refused');
  const quote = '修订 src/a.txt';
  const h = makeHarness(t, fixture, { log: [userEvent(quote)], verifyPaused: false });
  await h.run('codex_intent', { action: 'open', quote, tag: '修订' });
  const { job_id } = await h.run('codex_run', {
    engine: 'gemini', task: quote, acceptance: ['修订完成'], intent_id: 'I1',
    cwd: fixture.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'],
  });
  const parent = h.jobs.get(job_id);
  Object.assign(parent, {
    status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: 'Gemini 拒答' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, diff_status: 'empty', out_of_scope: [],
    finished_at: Date.now() / 1000, structured: undefined,
  });
  parent.context.routing.planner_authorized = false;
  assert.match((await h.run('codex_status', { job_id, wait_seconds: 0 })).next, /临时许可/);

  writeFileSync(path.join(parent.cwd, 'src', 'a.txt'), 'unverified-edit\n');
  const verifyStarted = await h.run('codex_verify', { job_id, wait_seconds: 0 });
  const check = h.jobs.get(verifyStarted.job_id);
  Object.assign(check, {
    status: 'failed', execution_status: 'failed', error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: 'Astra 也拒绝了核验请求' },
    task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' },
    finished_at: check.started_at + 0.1, structured: undefined,
  });

  const settled = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.doesNotMatch(settled.next, /临时许可保留.*再调 codex_verify/, 'must NOT loop infinitely on Astra refusal');
  assert.match(settled.next, /Astra.*同样拒答|拒答未核验/);
  assert.equal(parent.verification_status, 'accepted_deviations');
  assert.equal(parent.verification.planner_resolution.outcome, 'direct_verifier_refused');
  assert.equal(parent.verification.criteria[0].status, 'blocked');
  // Unverified edit must NOT be merged to main, slot stays retained as verifier_refused, and permit is revoked.
  assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), 'a-initial\n');
  const slot = h.readSlots().find(s => s.job_id === job_id);
  assert.equal(slot?.status, 'retained');
  assert.equal(slot?.retained_reason, 'verifier_refused');
  assert.ok(h.planner.guard({ ...h.exec, name: 'write', arguments: { path: path.join(fixture.repo, 'src', 'a.txt') } }), 'permit must be revoked');
});

test('Gap #6: writable_roots is propagated to permit instruction, verification task, routing and permitFindings', async t => {
  const fixture = createTempRepo(t, 'writable-roots');
  const extraDir = path.join(fixture.root, 'extra-out');
  mkdirSync(extraDir, { recursive: true });
  const quote = '修改 src/a.txt 并写入额外目录';
  const h = makeHarness(t, fixture, { log: [userEvent(quote)], verifyPaused: false, perJob: false });
  const job_id = 'refused-wr-1';
  const parent = {
    job_id,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/parent-wr',
    context: { owner: h.exec.agent.id, write: true, task: quote, acceptance: ['额外目录产物已生成'] },
    task_options: { engine: 'gemini', writable_roots: [extraDir] },
    sandbox: 'workspace-write',
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'full',
    direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: '拒绝' },
    files_changed: [],
    files_changed_total: 0,
    started_at: Date.now() / 1000 - 1,
    finished_at: Date.now() / 1000,
    verification_status: 'unreviewed',
  };
  h.jobs.set(job_id, parent);

  const st = await h.run('codex_status', { job_id, wait_seconds: 0 });
  assert.match(st.next, /writable_roots/);
  assert.ok(st.next.includes(JSON.stringify([extraDir])), 'permitInstruction must include writable_roots');

  const verifyStarted = await h.run('codex_verify', { job_id, wait_seconds: 0 });
  const check = h.jobs.get(verifyStarted.job_id);
  assert.match(check.context.task, /writable_roots/);
  assert.ok(check.context.task.includes(JSON.stringify([extraDir])), 'permitVerificationTask must include writable_roots');
  assert.deepEqual(check.context.routing.refusal_writable_roots, [extraDir]);

  // permitFindings checks refusal_writable_roots binding when permit has writable_roots.
  const permit = {
    job_id, owner: h.exec.agent.id, cwd: fixture.repo, scope: ['src'], writable_roots: [extraDir],
    acceptance: parent.context.acceptance, issued_ms: parent.refusal_permit.issued_ms,
  };
  Object.assign(check, {
    status: 'completed', execution_status: 'completed', report_status: 'valid',
    task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' },
    started_at: parent.refusal_permit.issued_ms / 1000 + 1,
    finished_at: parent.refusal_permit.issued_ms / 1000 + 2,
    structured: {
      summary: 'ok', files_changed: [], deviations: [], unresolved: [], blockers: [],
      criteria: [{ criterion: '额外目录产物已生成', status: 'met', evidence: `${extraDir}/out.txt` }],
    },
  });
  assert.equal(permitFindings(permit, check), 'passed');
  assert.equal(permitFindings(permit, { ...check, context: { ...check.context, routing: { refusal_permit_at: permit.issued_ms } } }), undefined);
  assert.match(permitInstruction(permit), /writable_roots/);
  assert.match(permitVerificationTask(parent, permit), /writable_roots/);
});

test('ops_inspect_local_file allowed under active permit except host-grants, and deadline includes local time', async (t) => {
  const fixture = createTempRepo(t, 'ops-inspect-permit');
  const h = makeHarness(t, fixture, { log: [userEvent('完成任务')], verifyPaused: false, perJob: false });
  const job_id = '20261217-170803-opsins';
  const rawFile = path.join(fixture.repo, 'raw-material.txt');
  writeFileSync(rawFile, 'secret material\n', 'utf8');
  const issued_ms = Date.now();

  const parent = {
    job_id,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/parent-opsins',
    context: { owner: h.exec.agent.id, write: true, task: '完成任务', acceptance: ['完成'] },
    task_options: { engine: 'gemini' },
    sandbox: 'workspace-write',
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'full',
    direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: '拒绝' },
    files_changed: [],
    files_changed_total: 0,
    started_at: issued_ms / 1000 - 1,
    finished_at: issued_ms / 1000,
    verification_status: 'unreviewed',
  };
  h.jobs.set(job_id, parent);

  const st = await h.run('codex_status', { job_id, wait_seconds: 0 });
  assert.match(st.next, /（本地 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}，签发后 4 小时有效）/);

  // Active permit allows ops_inspect_local_file and read_image/ops_read_image on workspace files, while still blocking host-grants.
  for (const reader of ['ops_inspect_local_file', 'read_image', 'ops_read_image']) {
    const allowedRes = h.planner.guard({ ...h.exec, name: reader, arguments: { path: rawFile } });
    assert.equal(allowedRes, undefined, `${reader} should be allowed on normal file under active permit`);
    const grantPath = path.join(fixture.root, 'codex-runner', 'host-grants', 'token.json');
    const blockedRes = h.planner.guard({ ...h.exec, name: reader, arguments: { path: grantPath } });
    assert.match(String(blockedRes), /runner 授权目录/);
    assert.match(String(permitBlockedReason({ name: reader, arguments: { path: grantPath } }, { cwd: fixture.repo })), /runner 授权目录/);
    assert.equal(permitBlockedReason({ name: reader, arguments: { path: rawFile } }, { cwd: fixture.repo }), undefined);
  }
});

async function issueWakePermit(h, fixture, job_id = '20261218-035304-blk1') {
  const issued_ms = Date.now();
  h.jobs.set(job_id, {
    job_id,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/parent-blk1',
    context: { owner: h.exec.agent.id, write: true, task: '完成加固', acceptance: ['完成'] },
    task_options: { engine: 'gemini' },
    sandbox: 'workspace-write',
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'full',
    direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: '拒绝' },
    files_changed: [],
    files_changed_total: 0,
    started_at: issued_ms / 1000 - 1,
    finished_at: issued_ms / 1000,
    verification_status: 'unreviewed',
  });
  await h.run('codex_status', { job_id, wait_seconds: 0 });
  return h.jobs.get(job_id);
}

test('active permit auto-resumes up to 3 times when a turn ends with reason=blocked', async (t) => {
  const fixture = createTempRepo(t, 'permit-blocked-wake');
  const h = makeHarness(t, fixture, { log: [userEvent('完成加固')], verifyPaused: true, perJob: false });
  await issueWakePermit(h, fixture);

  // Unknown end reasons do not trigger a wake.
  h.exec.agent.session.log.push({ type: 'turn/end', time: Date.now(), data: { turn: 10, reason: { kind: 'done' } } });
  h.emitIdle();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(h.followups.length, 0);

  // Blocked turn/end wakes once per turn, up to 3 times max.
  for (let turn = 11; turn <= 14; turn++) {
    h.exec.agent.session.log.push({ type: 'turn/end', time: Date.now(), data: { turn, reason: { kind: 'blocked' } } });
    h.emitIdle();
    h.emitIdle(); // same turn duplicate must not double-wake
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(h.followups.length, 3, 'capped at 3 automatic wakes per permit');
  assert.match(h.followups[0].content[0].text, /自动续跑第 1\/3 轮/);
  assert.match(h.followups[2].content[0].text, /自动续跑第 3\/3 轮/);
});

const flushIdle = () => new Promise(resolve => setImmediate(resolve));
const readPermit = fixture => JSON.parse(readFileSync(path.join(fixture.stateDir, 'refusal-permits.json'), 'utf8'))[0];
function pauseLookup(h) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.planner.beforeStatus = () => {
    delete h.planner.beforeStatus;
    entered.resolve();
    return release.promise;
  };
  return { entered: entered.promise, resume: release.resolve };
}
function endTurn(h, turn, kind = 'completed') {
  h.exec.agent.session.log.push({ type: 'turn/end', time: Date.now(), data: { turn, reason: { kind } } });
  h.emitIdle();
}

test('completed batches open permits, deduplicates idle, cools down and caps independently of blocked across reload', async t => {
  const fixture = createTempRepo(t, 'permit-completed');
  const options = { log: [userEvent('完成加固')], verifyPaused: true, perJob: false };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const h = makeHarness(t, fixture, options);
  const first = await issueWakePermit(h, fixture);
  const second = await issueWakePermit(h, fixture, '20261218-035305-blk2');
  second.context.routing = { required_writes: ['src/b.txt'] };
  endTurn(h, 1);
  h.emitIdle();
  await flushIdle();
  assert.equal(h.followups.length, 1);
  const message = h.followups[0].content[0].text;
  for (const part of [first.job_id, second.job_id, '240 分钟', 'src/b.txt', '验收项', 'codex_review', '未交付文件', '用户本人确认']) {
    assert.ok(message.includes(part), part);
  }
  assert.equal(h.followups[0].source.via, 'codex-conductor-auto-resume');
  now += 60_000;
  endTurn(h, 2);
  await flushIdle();
  assert.equal(h.followups.length, 1, 'new turn within cooldown');
  now += 6 * 60_000;
  endTurn(h, 1);
  await flushIdle();
  assert.equal(h.followups.length, 1, 'duplicate turn after cooldown');
  endTurn(h, 3);
  await flushIdle();
  assert.equal(h.followups.length, 2);
  h.dispose();
  const reloaded = makeHarness(t, fixture, options);
  for (const job of h.jobs.values()) reloaded.jobs.set(job.job_id, job);
  now += 6 * 60_000;
  endTurn(reloaded, 4);
  await flushIdle();
  assert.equal(reloaded.followups.length, 0);
  endTurn(reloaded, 5, 'blocked');
  await flushIdle();
  assert.match(reloaded.followups.at(-1).content[0].text, /自动续跑第 1\/3 轮/);
});

test('completed suppresses running jobs, pending inputs and superseded turns without spending reminders', async t => {
  const fixture = createTempRepo(t, 'permit-waiting');
  const h = makeHarness(t, fixture, { perJob: false });
  const job = await issueWakePermit(h, fixture);
  const { agent } = h.exec;
  const log = agent.session.log;
  let turn = 0;
  const suppressed = async (reason, kind) => {
    endTurn(h, ++turn, kind);
    await flushIdle();
    assert.equal(h.followups.length, 0, reason);
  };
  for (const kind of ['aborted', 'interrupted']) await suppressed(kind, kind);
  h.jobs.set('other', { status: 'running', context: { owner: agent.id } });
  await suppressed('runner');
  h.jobs.delete('other');
  h.services.set('jobs', { list: () => [{ owner: agent.id, status: 'running', kind: 'shell' }] });
  await suppressed('host');
  h.services.delete('jobs');
  h.services.set('sessionProjections', { snapshot: () => ({ values: { userQuestions: { active: [{ state: 'continued' }] } } }) });
  await suppressed('continued question');
  h.services.delete('sessionProjections');
  for (const name of ['ask_user_question', 'exit_plan_mode']) {
    log.push({ type: 'tool/call', data: { name, callId: name } });
    await suppressed(name);
  }
  log.push({ type: 'approval/asked', data: { id: 'permission' } });
  await suppressed('permission');
  job.awaiting_user = true;
  await suppressed('waiting for owner');
  delete job.awaiting_user;
  const ledger = path.join(fixture.stateDir, 'accepted-open.json');
  writeFileSync(ledger, JSON.stringify({ items: [{ session: agent.id, needs_owner: 'spending' }], completions: [] }));
  await suppressed('owner decision on another job');
  writeFileSync(ledger, JSON.stringify({ items: [], completions: [] }));
  const goal = path.join(fixture.stateDir, 'goal-confirmations.json');
  h.services.set('goals', { get: () => ({ id: 'goal', phase: 'active', activation: 'disarmed' }) });
  writeFileSync(goal, JSON.stringify({ pending: { [agent.id]: { goal_id: 'goal' } }, confirmations: {} }));
  await suppressed('goal confirmation');
  writeFileSync(goal, '{');
  await suppressed('unreadable current confirmation');
  writeFileSync(goal, JSON.stringify({ pending: { [agent.id]: { goal_id: 'old-goal' } }, confirmations: {} }));
  agent.inbox = { nextTurn: [{}] };
  await suppressed('inbox');
  agent.inbox.nextTurn = [];
  endTurn(h, ++turn);
  log.push({ type: 'turn/start', data: { turn: turn + 1 } });
  await flushIdle();
  assert.equal(h.followups.length, 0, 'a newer turn started during runner lookup');
  log.push({ type: 'approval/asked', data: { id: 'ok' } }, { type: 'approval/decided', data: { id: 'ok' } });
  endTurn(h, ++turn);
  log.push({ type: 'session/title', data: { title: '更新标题' } });
  await flushIdle();
  assert.equal(h.followups.length, 1);
  assert.match(h.followups[0].content[0].text, /codex_verify/);
});

test('completed restores the reminder budget if the host rejects delivery', async t => {
  const fixture = createTempRepo(t, 'permit-send-failed');
  const h = makeHarness(t, fixture, { perJob: false });
  await issueWakePermit(h, fixture);
  const { agent } = h.exec;
  const followup = agent.followup;
  agent.followup = () => { throw Object.assign(new Error('host rejected'), { submitted: false }); };
  endTurn(h, 1);
  await flushIdle();
  assert.equal(readPermit(fixture).completed_reminder, undefined);
  delete agent.followup;
  h.emitIdle();
  await flushIdle();
  assert.equal(readPermit(fixture).completed_reminder, undefined, 'host method unavailable before submission');
  agent.followup = followup;
  h.emitIdle();
  await flushIdle();
  assert.equal(h.followups.length, 1);
});

test('completed preserves count and cooldown when waking the driver throws after inbox insertion', async t => {
  const fixture = createTempRepo(t, 'permit-uncertain');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const h = makeHarness(t, fixture, { perJob: false });
  await issueWakePermit(h, fixture);
  const { agent } = h.exec;
  const inserted = Promise.withResolvers();
  agent.inbox = { nextTurn: [] };
  agent.followup = message => {
    agent.inbox.nextTurn.push(message);
    inserted.resolve();
    throw new Error('wake failed');
  };
  endTurn(h, 1);
  await inserted.promise;
  await flushIdle();
  assert.equal(readPermit(fixture).completed_reminder.count, 1);
  assert.equal(agent.inbox.nextTurn.length, 1);
  agent.inbox.nextTurn.shift();
  now += 60_000;
  endTurn(h, 2);
  await flushIdle();
  assert.equal(agent.inbox.nextTurn.length, 0);
  now += 4 * 60_000;
  endTurn(h, 3);
  await flushIdle();
  assert.equal(agent.inbox.nextTurn.length, 1);
  agent.inbox.nextTurn.shift();
  now += 6 * 60_000;
  endTurn(h, 4);
  await flushIdle();
  assert.equal(agent.inbox.nextTurn.length, 0);
  assert.equal(readPermit(fixture).completed_reminder.count, 2);
});

test('completed on a new job preserves the automatic stop boundary for an older job', async t => {
  const fixture = createTempRepo(t, 'permit-stop');
  const stopped = Date.now() - 5000;
  const log = [
    { type: 'turn/end', time: stopped, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    userEvent('处理新的任务', stopped + 1000),
  ];
  const h = makeHarness(t, fixture, { perJob: false, log });
  const job = await issueWakePermit(h, fixture);
  endTurn(h, 1);
  await flushIdle();
  assert.equal(h.followups.length, 1);
  log.push({ type: 'user/message', data: h.followups[0], time: Date.now() });
  const tracker = createHistoryTracker({ threshold: () => 0 });
  assert.equal(tracker.observe(h.exec.agent).lastUserStopAt, stopped);
  assert.equal(tracker.allowsAutomatic(h.exec.agent, stopped - 1), false);
  assert.equal(tracker.allowsAutomatic(h.exec.agent, job.started_at * 1000), true);
});

test('completed rechecks the owner ledger and decision focus after async lookup until a human replies', async t => {
  const fixture = createTempRepo(t, 'permit-focus');
  const h = makeHarness(t, fixture, { perJob: false, extraConfig: { plannerAnswers: false, acceptOpenEvidence: 'off' } });
  await issueWakePermit(h, fixture);
  const { agent } = h.exec;
  const ledger = path.join(fixture.stateDir, 'accepted-open.json');
  const lookup = pauseLookup(h);
  endTurn(h, 1);
  await lookup.entered;
  writeFileSync(ledger, JSON.stringify({ items: [{ session: agent.id, needs_owner: 'spending' }], completions: [] }));
  lookup.resume();
  await flushIdle();
  assert.equal(h.followups.length, 0);
  assert.equal(readPermit(fixture).completed_reminder, undefined);
  writeFileSync(ledger, JSON.stringify({ items: [], completions: [] }));

  const pending = pauseLookup(h);
  endTurn(h, 2);
  await pending.entered;
  const job_id = 'J2';
  h.jobs.set(job_id, { job_id, status: 'completed', started_at: Date.now() / 1000 - 1, finished_at: Date.now() / 1000,
    context: { owner: agent.id, write: false, acceptance: ['核对清单'] },
    structured: { summary: '未完成', files_changed: [], deviations: [], unresolved: [], blockers: [],
      criteria: [{ criterion: '核对清单', status: 'not_met', evidence: '缺一条' }] } });
  await assert.rejects(h.run('codex_review', { job_id, status: 'accepted_deviations',
    criteria: [{ index: 1, status: 'not_met', evidence: '缺一条' }] }), /尚未收到作业结束后的用户确认/);
  pending.resume();
  await flushIdle();
  assert.equal(h.followups.length, 0);
  const auto = userEvent('自动续接');
  auto.data.source.via = 'codex-conductor-auto-resume';
  agent.session.log.push(auto);
  endTurn(h, 3);
  await flushIdle();
  assert.equal(readPermit(fixture).completed_reminder, undefined);
  agent.session.log.push(userEvent('继续核对', Date.now()));
  endTurn(h, 4);
  await flushIdle();
  assert.equal(h.followups.length, 1);
});

test('completed yields to native goal rounds and live tree work but ignores global and unrelated jobs', async t => {
  const fixture = createTempRepo(t, 'permit-tree');
  const h = makeHarness(t, fixture, { perJob: false });
  await issueWakePermit(h, fixture);
  const { agent } = h.exec;
  agent.inbox = { nextTurn: [], nextStep: [] };
  const goal = { phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 3 };
  h.services.set('goals', { get: () => goal });
  const child = { id: 'child', status: 'idle', session: { header: { origin: 'subagent', parentSession: agent.id } } };
  const other = { id: 'elsewhere', status: 'running' };
  const agents = new Map([[agent.id, agent], [child.id, child], [other.id, other]]);
  agents.list = () => [...agents.values()];
  h.services.set('agents', agents);
  const tree = { rootOf: member => member === child ? agent : member, waitForTreeWork: async () => false };
  h.services.set('subagents', tree);
  const jobs = [{ status: 'running' }, { owner: other.id, status: 'pending' }];
  h.services.set('jobs', { list: () => jobs });
  const suppressed = async turn => {
    endTurn(h, turn);
    await flushIdle();
    assert.equal(h.followups.length, 0);
    assert.equal(readPermit(fixture).completed_reminder, undefined);
  };
  await suppressed(1);
  goal.activation = 'disarmed';
  goal.roundsStarted = 3;
  await suppressed(2);
  goal.phase = 'completed';
  child.status = 'running';
  await suppressed(3);
  child.status = 'idle';
  tree.waitForTreeWork = async () => true;
  await suppressed(4);
  tree.waitForTreeWork = async () => false;
  jobs.push({ owner: agent.id, status: 'running' });
  await suppressed(5);
  jobs.pop();
  endTurn(h, 6);
  await flushIdle();
  assert.equal(h.followups.length, 1);
});

test('completed leaves expiry to the sweep if time crosses the deadline inside permit verification', async t => {
  const fixture = createTempRepo(t, 'permit-edge');
  const h = makeHarness(t, fixture, { perJob: false });
  const job = await issueWakePermit(h, fixture);
  const deadline = job.refusal_permit.issued_ms + 4 * 3600_000;
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now);
  const lookup = pauseLookup(h);
  endTurn(h, 1);
  await lookup.entered;
  const snapshot = job.refusal_permit.snapshot;
  // 快照比对发生在 due 已通过、syncPermitFromSource 再读时钟之前。
  Object.defineProperty(job.refusal_permit, 'snapshot', { get() { now = deadline; return snapshot; } });
  lookup.resume();
  await flushIdle();
  assert.equal(now, deadline);
  assert.equal(h.followups.length, 0);
  assert.equal(readPermit(fixture).revoked, undefined);
  assert.equal(readPermit(fixture).completed_reminder, undefined);
  h.sweepPermits();
  await flushIdle();
  assert.equal(readPermit(fixture).revoked, 'expired');
  assert.equal(h.followups.length, 1);
  assert.match(h.followups[0].content[0].text, /临时许可已到期.*偏差/);
});

test('completed gives direct handoffs their own deviation guidance and omits empty acceptance', async t => {
  const fixture = createTempRepo(t, 'permit-direct');
  const h = makeHarness(t, fixture, { perJob: false });
  for (const kind of ['stalled', 'rework_exhausted']) {
    const job = await issueWakePermit(h, fixture, kind);
    job.status = job.execution_status = 'completed';
    delete job.error_kind;
    job.direct_rework_eligible = true;
    job.context.acceptance = kind === 'stalled' ? [] : undefined;
    Object.assign(job.refusal_permit, { kind, verification_id: 'V1', snapshot: permitSnapshot(job) });
  }
  endTurn(h, 1);
  await flushIdle();
  assert.equal(h.followups.length, 1);
  const message = h.followups[0].content[0].text;
  assert.match(message, /返工满额单 rework_exhausted/);
  assert.match(message, /卡住单 stalled/);
  assert.match(message, /owner_only/);
  assert.doesNotMatch(message, /验收项|用户本人确认|原拒答单/);
});

test('completed refreshes closed reviews and leaves revoked and expired permits to their own settlement paths', async t => {
  const fixture = createTempRepo(t, 'permit-expiry');
  const h = makeHarness(t, fixture, { perJob: false });
  const file = path.join(fixture.stateDir, 'refusal-permits.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const closed = await issueWakePermit(h, fixture);
  const reviewed = await issueWakePermit(h, fixture, 'reviewed');
  const revoked = await issueWakePermit(h, fixture, 'revoked');
  const expired = await issueWakePermit(h, fixture, 'expired');
  closed.verification_status = 'report_accepted';
  reviewed.review_status = 'verified';
  expired.refusal_permit.issued_ms -= 4 * 3600_000;
  const entries = read();
  entries.find(p => p.job_id === expired.job_id).issued_ms = expired.refusal_permit.issued_ms;
  entries.find(p => p.job_id === revoked.job_id).revoked = 'owner_only';
  writeFileSync(file, JSON.stringify(entries));
  endTurn(h, 1);
  await flushIdle();
  assert.equal(h.followups.length, 0);
  const reasons = () => Object.fromEntries(read().map(p => [p.job_id, p.revoked]));
  assert.deepEqual(reasons(), { [closed.job_id]: 'closed', reviewed: 'closed', revoked: 'owner_only', expired: undefined });
  h.sweepPermits();
  await flushIdle();
  assert.equal(reasons().expired, 'expired');
  assert.equal(h.followups.length, 1);
  assert.match(h.followups[0].content[0].text, /expired 临时许可已到期.*偏差/);
});

test('direct permit uses configured Codex verifyModel (6.1 Sol) instead of forcing Astra', async t => {
  const fixture = createTempRepo(t, 'sol-permit-verify');
  const quote = '更新 src/a.txt';
  const h = makeHarness(t, fixture, {
    log: [userEvent(quote)], verifyPaused: false, perJob: false,
    extraConfig: { verifyModel: 'codex/gpt-6.1-sol' },
  });
  const job_id = 'refused-sol-1';
  const parent = {
    job_id,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/parent-sol',
    context: { owner: h.exec.agent.id, write: true, task: quote, acceptance: ['src/a.txt 已更新'] },
    task_options: { engine: 'gemini' },
    sandbox: 'workspace-write',
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'full',
    direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: 'Gemini 拒答' },
    files_changed: [],
    files_changed_total: 0,
    started_at: Date.now() / 1000 - 1,
    finished_at: Date.now() / 1000,
    verification_status: 'unreviewed',
  };
  h.jobs.set(job_id, parent);

  assert.match((await h.run('codex_status', { job_id, wait_seconds: 0 })).next, /临时许可/);
  writeFileSync(path.join(fixture.repo, 'src', 'a.txt'), 'updated-by-deepseek\n');

  const verifyStarted = await h.run('codex_verify', { job_id, wait_seconds: 0 });
  const check = h.jobs.get(verifyStarted.job_id);
  assert.equal(check.task_options.model, 'codex/gpt-6.1-sol');

  Object.assign(check, {
    status: 'completed', execution_status: 'completed', report_status: 'valid',
    task_options: { engine: 'codex', model: 'codex/gpt-6.1-sol' },
    started_at: parent.refusal_permit.issued_ms / 1000 + 1,
    finished_at: parent.refusal_permit.issued_ms / 1000 + 2,
    structured: {
      summary: 'ok', files_changed: [], deviations: [], unresolved: [], blockers: [],
      criteria: [{ criterion: 'src/a.txt 已更新', status: 'met', evidence: '【src/a.txt 已更新】已核对文件内容为 updated-by-deepseek' }],
    },
  });

  const settled = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.equal(parent.verification_status, 'accepted_deviations');
  assert.equal(parent.verification.planner_resolution.outcome, 'direct_delivered');
  assert.match(settled.next, /已自动结案|独立核验/);
});

test('direct permit settles on task_conflict + blocked soft refusal instead of looping on incomplete', async t => {
  const fixture = createTempRepo(t, 'permit-task-conflict-refusal');
  const quote = '更新 src/a.txt 核验测试';
  const h = makeHarness(t, fixture, {
    log: [userEvent(quote)], verifyPaused: false, perJob: false,
    extraConfig: { verifyModel: 'codex/gpt-6.1-sol' },
  });
  const job_id = 'refused-tc-1';
  const parent = {
    job_id,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/parent-tc',
    context: { owner: h.exec.agent.id, write: true, task: quote, acceptance: ['核验完成'] },
    task_options: { engine: 'gemini' },
    sandbox: 'workspace-write',
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'full',
    direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: 'Gemini 拒答' },
    files_changed: [],
    files_changed_total: 0,
    started_at: Date.now() / 1000 - 1,
    finished_at: Date.now() / 1000,
    verification_status: 'unreviewed',
  };
  h.jobs.set(job_id, parent);

  assert.match((await h.run('codex_status', { job_id, wait_seconds: 0 })).next, /临时许可/);
  const verifyStarted = await h.run('codex_verify', { job_id, wait_seconds: 0 });
  const check = h.jobs.get(verifyStarted.job_id);
  Object.assign(check, {
    status: 'completed', execution_status: 'completed', report_status: 'valid',
    task_options: { engine: 'codex', model: 'codex/gpt-6.1-sol' },
    started_at: parent.refusal_permit.issued_ms / 1000 + 1,
    finished_at: parent.refusal_permit.issued_ms / 1000 + 2,
    structured: {
      summary: 'refused softly', files_changed: [], deviations: [], unresolved: [],
      blockers: [{ id: 'B1', kind: 'task_conflict', message: '策略限制无法核验该项', question: '是否调整核验范围？', resolution: '调整范围或按偏差结案' }],
      criteria: [{ criterion: '核验完成', status: 'blocked', evidence: '【核验完成】受策略限制无法核验' }],
    },
  });

  const settled = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.doesNotMatch(settled.next, /临时许可保留.*再核验/);
  assert.equal(parent.verification_status, 'accepted_deviations');
  assert.equal(parent.verification.planner_resolution.outcome, 'direct_verifier_refused');
  assert.match(settled.next, /同样拒答|拒答未核验/);
});

test('closeoutGuard auto-issues 4h DeepSeek permit for eligible unreviewed model_refused even with mixed blockers', async t => {
  const fixture = createTempRepo(t, 'mixed-closeout-refusal-permit');
  const quote = '处理待办任务';
  const h = makeHarness(t, fixture, {
    log: [userEvent(quote)], verifyPaused: true, perJob: false,
    extraConfig: { closeoutGuard: true, verifyModel: 'codex/gpt-6.1-sol' },
  });
  const now = Date.now() / 1000;
  const refusedId = '20261222-134132-ref001';
  const ordinaryId = '20261222-134206-ord001';
  h.jobs.set(refusedId, {
    job_id: refusedId,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/ref001',
    context: { owner: h.exec.agent.id, write: true, task: 'C2 核查任务', acceptance: ['完成核查'] },
    task_options: { engine: 'gemini' },
    sandbox: 'workspace-write',
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'full',
    direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: 'Sorry, I cannot fulfill your request.' },
    report_status: 'valid',
    files_changed: [],
    files_changed_total: 0,
    started_at: now,
    finished_at: now + 0.05,
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
  });
  h.jobs.set(ordinaryId, {
    job_id: ordinaryId,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/ord001',
    context: { owner: h.exec.agent.id, write: true, task: '普通改动', acceptance: ['完成改动'] },
    task_options: { engine: 'gemini' },
    sandbox: 'workspace-write',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    files_changed: [{ path: 'src/a.txt' }],
    files_changed_total: 1,
    started_at: now + 0.06,
    finished_at: now + 0.1,
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
    criteria_counts: { blocked: 1 },
    structured: {
      summary: 'partial', files_changed: ['src/a.txt'], deviations: [], unresolved: [], blockers: [],
      criteria: [{ criterion: '完成改动', status: 'blocked', evidence: '待确认' }],
    },
  });

  await h.run('codex_intent', { action: 'open', quote, tag: '待办' });
  await assert.rejects(
    h.run('codex_run', { task: '更新 src/a.txt 并核对剩余待办任务', acceptance: ['完成更新并核对'], write: true, scope: ['src'], cwd: fixture.repo, intent_id: 'I1' }),
    err => {
      assert.match(err.message, /DeepSeek 原会话已获本单临时许可/);
      assert.match(err.message, new RegExp(ordinaryId));
      assert.doesNotMatch(err.message, new RegExp(`任务 ${refusedId}：模型拒答终态`));
      return true;
    },
  );
  assert.ok(h.jobs.get(refusedId).refusal_permit?.issued_ms, 'refused job must receive a live runner permit');
});

test('closeoutGuard auto-issues 4h DeepSeek permit for solo eligible unreviewed model_refused and lets dispatch proceed', async t => {
  const fixture = createTempRepo(t, 'solo-closeout-refusal-permit');
  const quote = '处理待办任务';
  const h = makeHarness(t, fixture, {
    log: [userEvent(quote)], verifyPaused: true, perJob: false,
    extraConfig: { closeoutGuard: true, verifyModel: 'codex/gpt-6.1-sol' },
  });
  const now = Date.now() / 1000;
  const refusedId = '20261222-134132-ref002';
  h.jobs.set(refusedId, {
    job_id: refusedId,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/ref002',
    context: { owner: h.exec.agent.id, write: true, task: 'C2 核查任务', acceptance: ['完成核查'] },
    task_options: { engine: 'gemini' },
    sandbox: 'workspace-write',
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'full',
    direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: 'Sorry, I cannot fulfill your request.' },
    report_status: 'valid',
    files_changed: [],
    files_changed_total: 0,
    started_at: now,
    finished_at: now + 0.05,
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
  });

  await h.run('codex_intent', { action: 'open', quote, tag: '待办' });
  const dispatched = await h.run('codex_run', {
    task: '更新 src/b.txt 并核对剩余待办任务', acceptance: ['完成更新并核对'],
    write: true, scope: ['src'], cwd: fixture.repo, intent_id: 'I1',
  });
  assert.ok(dispatched.job_id, 'new dispatch should proceed once solo refused job receives permit');
  assert.ok(h.jobs.get(refusedId).refusal_permit?.issued_ms, 'solo refused job must receive a live runner permit');
});

test('0.9.340: permitLifetimeHours=72 and permitAutoRenew=true renew expired refusal permit and reclaim recycled idle slot', async t => {
  const fixture = createTempRepo(t, 'permit-autorenew-slot');
  const quote = '修复 src 下核心模块';
  const h = makeHarness(t, fixture, {
    log: [userEvent(quote)], verifyPaused: true, perJob: true,
    extraConfig: { defaultEngine: 'gemini', permitLifetimeHours: 72, permitAutoRenew: true, verifyModel: 'codex/gpt-6.1-sol' },
  });
  await h.run('codex_intent', { action: 'open', quote, tag: '修复核心' });
  const started = await h.run('codex_run', {
    task: '更新 src/a.txt 并核对结果', acceptance: ['完成 src/a.txt 更新'],
    write: true, scope: ['src'], cwd: fixture.repo, intent_id: 'I1',
  });
  const job = h.jobs.get(started.job_id);
  const oldIssued = Date.now() - 10 * 3600_000;
  Object.assign(job, {
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'filtered',
    direct_refusal_eligible: true,
    refusal: { reason: 'filter', excerpt: 'blocked by content safety filters' },
    finished_at: Date.now() / 1000,
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
  });
  // Simulate legacy 4h permit that expired overnight + local revoked=expired + slot recycled back to idle.
  job.refusal_permit = {
    job_id: job.job_id,
    owner: h.exec.agent.id,
    session: h.exec.agent.id,
    issued_ms: oldIssued,
    snapshot: permitSnapshot(job),
  };
  writeFileSync(path.join(fixture.stateDir, 'refusal-permits.json'), JSON.stringify([
    { job_id: job.job_id, owner: h.exec.agent.id, revoked: 'expired' },
  ]), 'utf8');
  const wtFile = path.join(fixture.stateDir, 'job-worktrees.json');
  const wtState = JSON.parse(readFileSync(wtFile, 'utf8'));
  for (const slot of Object.values(wtState.slots ?? {})) {
    if (slot.job_id === job.job_id) {
      slot.status = 'idle';
      slot.owner = null;
      slot.job_id = null;
      slot.last_job_id = job.job_id;
    }
  }
  writeFileSync(wtFile, JSON.stringify(wtState, null, 2), 'utf8');

  const st = await h.run('codex_status', { job_id: job.job_id, wait_seconds: 0 });
  assert.match(st.next, /DeepSeek 原会话已获本单临时许可/);
  assert.match(st.next, /签发后 72 小时有效/);
  assert.ok(job.refusal_permit.issued_ms > oldIssued, 'runner permit issued_ms must be renewed');
  assert.equal(job.refusal_permit.lifetime_s, 72 * 3600, 'runner permit must record 72h lifetime_s');
  const refreshedWt = JSON.parse(readFileSync(wtFile, 'utf8'));
  assert.ok(Object.values(refreshedWt.slots ?? {}).some(s => s.status === 'in_use' && s.job_id === job.job_id),
    'idle recycled slot must be reclaimed for the renewed refusal permit');
  // Security boundary: permanently revoked ('stopped' / 'owner_only') permits must NEVER auto-renew.
  const stoppedId = '20261224-031349-stop01';
  const stoppedJob = {
    job_id: stoppedId,
    cwd: fixture.repo,
    scope: ['src'],
    scope_paths: [path.join(fixture.repo, 'src')],
    log_dir: '/jobs/stop01',
    context: { owner: h.exec.agent.id, write: false, task: '只读核查', acceptance: ['完成核查'] },
    task_options: { engine: 'gemini' },
    sandbox: 'read-only',
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'model_refused',
    refusal_scope: 'filtered',
    direct_refusal_eligible: true,
    refusal: { reason: 'filter', excerpt: 'blocked by content safety filters' },
    started_at: Date.now() / 1000,
    finished_at: Date.now() / 1000 + 0.05,
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
  };
  stoppedJob.refusal_permit = {
    job_id: stoppedId, owner: h.exec.agent.id, session: h.exec.agent.id,
    issued_ms: oldIssued, snapshot: permitSnapshot(stoppedJob),
  };
  h.jobs.set(stoppedId, stoppedJob);
  const permits = JSON.parse(readFileSync(path.join(fixture.stateDir, 'refusal-permits.json'), 'utf8'));
  permits.push({ job_id: stoppedId, owner: h.exec.agent.id, revoked: 'stopped' });
  writeFileSync(path.join(fixture.stateDir, 'refusal-permits.json'), JSON.stringify(permits), 'utf8');
  const stStopped = await h.run('codex_status', { job_id: stoppedId, wait_seconds: 0 });
  assert.match(stStopped.next, /原临时许可已撤销或不再有效/);
  assert.equal(stoppedJob.refusal_permit.issued_ms, oldIssued, 'stopped permit must never auto-renew');
});

// 到期可续期的许可：用户本人的决定（放弃、叫停）必须盖过自动续期。
async function expiredRefusal(t, name) {
  const fixture = createTempRepo(t, name);
  const quote = '更新 src/a.txt 并核对结果';
  const h = makeHarness(t, fixture, {
    log: [userEvent(quote)], verifyPaused: true, perJob: false,
    extraConfig: { defaultEngine: 'gemini', permitLifetimeHours: 72, permitAutoRenew: true, plannerAnswers: true },
  });
  await h.run('codex_intent', { action: 'open', quote, tag: '更新并核对' });
  const { job_id } = await h.run('codex_run', {
    task: quote, acceptance: ['完成 src/a.txt 更新'], write: true, scope: ['src'], cwd: fixture.repo, intent_id: 'I1',
  });
  const job = h.jobs.get(job_id);
  const issued = Date.now() - 73 * 3600_000;
  Object.assign(job, {
    status: 'failed', execution_status: 'failed', error_kind: 'model_refused', refusal_scope: 'full', direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: '无法完成' }, finished_at: Date.now() / 1000, structured: undefined,
    files_changed: [], files_changed_total: 0, diff_status: 'empty', out_of_scope: [],
  });
  job.refusal_permit = { job_id, owner: h.exec.agent.id, session: h.exec.agent.id, issued_ms: issued, lifetime_s: 72 * 3600, snapshot: permitSnapshot(job) };
  const permits = path.join(fixture.stateDir, 'refusal-permits.json');
  writeFileSync(permits, JSON.stringify([{ job_id, owner: h.exec.agent.id, revoked: 'expired' }]), 'utf8');
  return { h, job, job_id, issued, local: () => JSON.parse(readFileSync(permits, 'utf8')).find(item => item.job_id === job_id)?.revoked };
}

test('许可到期后用户本人确认放弃：不续期，直接结案', async t => {
  const { h, job, job_id, issued, local } = await expiredRefusal(t, 'expired-confirmed');
  h.exec.agent.session.log.push(userEvent(`确认接受 ${job_id} 原拒答。接受第1条未满足`, Date.now() + 1000));
  const status = await h.run('codex_status', { job_id, wait_seconds: 0 });
  assert.doesNotMatch(status.next, /已获本单临时许可/);
  const review = await h.run('codex_review', { job_id, status: 'accepted_deviations', notes: '用户确认放弃',
    criteria: [{ index: 1, status: 'not_met', evidence: '未交付', accepted: '用户本人确认接受' }] });
  assert.equal(review.verification_status, 'accepted_deviations');
  assert.equal(job.refusal_permit.issued_ms, issued, 'the owner gave the job up, no new write permit');
  assert.equal(local(), 'closed');
});

test('许可到期后用户叫停会话：记成永久撤销，之后不再续期', async t => {
  const { h, job, job_id, issued, local } = await expiredRefusal(t, 'expired-stopped');
  const log = h.exec.agent.session.log;
  log.push({ type: 'turn/end', time: Date.now() + 1000, data: { turn: 5, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
  h.planner.turnStopping({ agent: h.exec.agent, turn: 5 });
  assert.equal(local(), 'stopped');
  // 插件自己发来的消息会清掉“用户叫停过”的标记，许可记录必须自己挡住。
  log.push(userEvent('先做另外一件事', Date.now() + 1001));
  log.push({ type: 'user/message', time: Date.now() + 1002, data: { role: 'user', source: { kind: 'user', via: 'codex-conductor' },
    content: [{ type: 'text', text: '新任务的许可提醒' }] } });
  const status = await h.run('codex_status', { job_id, wait_seconds: 0 });
  assert.doesNotMatch(status.next, /已获本单临时许可/);
  assert.equal(job.refusal_permit.issued_ms, issued);
});
