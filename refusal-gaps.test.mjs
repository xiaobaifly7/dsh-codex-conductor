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
      if (!found.refusal_permit) {
        const issued_ms = Math.max(Date.now(), Math.ceil((found.finished_at ?? 0) * 1000));
        found.refusal_permit = {
          job_id: jobId,
          owner: payload.owner,
          session: payload.session,
          issued_ms,
          snapshot: createHash('sha256').update(JSON.stringify([
            found.job_id, found.started_at, found.finished_at, found.attempt, found.thread_id, found.conversation_id,
            found.context?.acceptance, found.context?.must_verify, (found.structured ?? found.report)?.criteria,
            (found.structured ?? found.report)?.deviations, found.out_of_scope ?? [],
            found.context.owner, found.context.task, found.context.routing?.intent_id,
            found.refusal_scope, found.refusal, found.worktree_commit, found.files_changed, (found.structured ?? found.report)?.blockers,
          ])).digest('hex'),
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
      const verOfIdx = argv.indexOf('--verification-of');
      const verOf = verOfIdx >= 0 ? argv[verOfIdx + 1] : null;
      const list = [...jobs.values()].filter(j =>
        (!owner || j.context?.owner === owner) &&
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
      if (name === 'agent/status') statusHandlers.push(handler);
      return () => {};
    },
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: name => {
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
  globalThis.setInterval = () => ({ unref: () => {} });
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
  return { tools, jobs, planner, exec, run, execute: (e, next) => execute(e, next), readSlots, dispose, emitIdle, followups };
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

test('active permit auto-resumes up to 3 times when a turn ends with reason=blocked', async (t) => {
  const fixture = createTempRepo(t, 'permit-blocked-wake');
  const h = makeHarness(t, fixture, { log: [userEvent('完成加固')], verifyPaused: true, perJob: false });
  const job_id = '20261218-035304-blk1';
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

  // Normal turn/end does NOT auto-resume.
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
