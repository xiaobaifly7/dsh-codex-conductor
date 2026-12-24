import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as nodeFs from 'node:fs';
import { apply } from './index.mjs';
import { wslPath } from './guard.mjs';
import { computeIntentState, buildSessionIntents, findUnsupersededFailedWriteJobs } from './intent.mjs';
import {
  auditIntentCommits, configureRawFs, ensureIntentBranch, intentBranchName, mergeIntentToMain, mergeJobToIntent, openWorktree, acquireJobWorktree, realPathKey,
} from './worktree.mjs';

const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'conductor-intent-merge-test-')));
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

test('P0: a clean legacy job branch cannot merge additions outside the job scope', async () => {
  const { repo } = createTempRepo('old-unrelated-additions');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'branch', 'intent/test/I1', base);
  git(repo, 'switch', '-qc', 'job/test/report');
  writeFileSync(path.join(repo, 'src', 'report.txt'), 'report\n');
  writeFileSync(path.join(repo, 'unrelated.txt'), 'earlier work\n');
  const commit = commitAll(repo, 'report: include unrelated work');
  const result = await mergeJobToIntent({
    repo, intentBranch: 'intent/test/I1', jobBranch: 'job/test/report', jobId: 'report',
    jobPath: repo, jobBase: base, expectedCommit: commit, requireExpectedCommit: true,
    cwd: path.join(repo, 'src'), scope: ['report.txt'],
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'unexpected_changes');
  assert.deepEqual(result.files, ['unrelated.txt']);
  assert.equal(git(repo, 'rev-parse', 'intent/test/I1').trim(), base);
  assert.equal(git(repo, 'rev-parse', 'job/test/report').trim(), commit);
});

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
function createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob = true, onList = null, declineStart, planner, config, initialJobs = [] }) {
  const tools = new Map();
  if (planner?.policy?.trustedTools) tools.set('update_goal', { execute: planner.policy.trustedTools.get('update_goal') });
  const jobs = new Map(initialJobs);
  const intervals = [];
  const disposers = [];
  const inboxListeners = new Set();
  let execute;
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
      'worktree_repo', 'worktree_base', 'worktree_selection', 'worktree_lock_all', 'worktree_verify_owner', 'worktree_verify_slot', 'intent_id',
      'planner_parent_job_id', 'planner_reason', 'supersedes_job_id', 'planner_authorized',
    ]) {
      if (routing[key]) listedCtx[key] = routing[key];
    }
    return { ...j, context: listedCtx };
  };

  const runner = async (_cfg, argv, opts = {}) => {
    const cmd = argv[0];
    if (cmd === 'start-planner-patch') return planner.start(JSON.parse(opts.stdin), jobs, opts.approval);
    if (cmd === 'refusal-permit') {
      const jobId = argv[1];
      const payload = JSON.parse(opts.stdin || '{}');
      const found = jobs.get(jobId);
      if (!found) return { status: 'failed', job_id: jobId, error_kind: 'bad_arguments', error: 'unknown job' };
      opts.approval?.check?.();
      if (!found.refusal_permit) {
        const issued_ms = Math.max(Date.now(), Math.ceil((found.finished_at ?? Date.now() / 1000) * 1000));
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
    if (cmd === 'verification-version' && planner) return { status: 'completed', verification_version: 'child-tree-v1' };
    if (cmd === 'start') {
      if (declineStart?.()) return { status: 'failed', execution_status: 'failed', error_kind: 'quota', error: 'declined' };
      const payload = JSON.parse(opts.stdin || '{}');
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd || repo);
      let jobId;
      do { jobId = `20261206-18000${++seq}-a0000${seq}`; } while (jobs.has(jobId));
      const context = payload.context ?? {};
      if (planner && context.verification_of) {
        assert.equal(argv[argv.indexOf('--model') + 1], 'codex/gpt-6.3-astra');
        assert.equal(context.write, false);
      }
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
      if (planner) {
        const { owner_confirmation, ...review } = reviewPayload;
        if (found.error_kind === 'model_refused') {
          assert.equal(review.status, 'accepted_deviations');
          assert.ok(opts.approval);
          opts.approval.check();
          if (review.planner_resolution) {
            assert.equal(owner_confirmation, undefined);
            assert.equal(review.planner_resolution.job_id, found.job_id);
            planner.closures++;
          } else {
            assert.ok(owner_confirmation, 'refusal closeout without planner_resolution requires owner_confirmation');
            assert.equal(owner_confirmation.job_id, found.job_id);
          }
        }
        found.verification = { ...review, time: Date.now() / 1000 };
      }
      return { ...found, appended: true };
    }
    if (cmd === 'list') {
      if (onList) await onList({ argv, jobs });
      const ownerIdx = argv.indexOf('--owner');
      const owner = ownerIdx >= 0 ? argv[ownerIdx + 1] : null;
      const parentIdx = argv.indexOf('--parent-job');
      const statusIdx = argv.indexOf('--status');
      const statusFilter = statusIdx >= 0 ? argv[statusIdx + 1] : null;
      const list = [...jobs.values()].filter((j) =>
        (!owner || j.context?.owner === owner) &&
        (parentIdx < 0 || (j.context?.routing?.planner_parent_job_id ?? j.parent_job_id) === argv[parentIdx + 1]) &&
        (!statusFilter || (j.execution_status ?? j.status) === statusFilter));
      const offset = Number(argv[argv.indexOf('--offset') + 1]);
      const end = offset + Number(argv[argv.indexOf('--limit') + 1]);
      const more = end < list.length;
      return { status: 'completed', jobs: list.slice(offset, end).map(toListedJob), total: list.length,
        next_offset: more ? end : null, eof: !more,
        ...(list.slice(end).some(j => j.error_kind === 'model_refused') ? { older_delivery_review: true } : {}) };
    }
    if (cmd === 'events') return { status: 'completed', events: [] };
    return { status: 'completed', jobs: [], total: 0, next_offset: null, eof: true };
  };

  const exec = { agent: { id: sessionId, session: { header: { id: sessionId, cwd: repo }, log } } };
  if (planner) exec.agent.model = planner.model ?? { id: 'deepseek-chat' };
  const ctx = {
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      get: name => tools.get(name),
      guard(fn) { if (planner) planner.guard = fn; return () => {}; },
    },
    on(name, handler) {
      if (planner && name === 'tools/execute') execute = handler;
      if (planner && name === 'agent/turn-stopping') planner.stopping = handler;
      if (planner && name === 'agent/inbox/inserted') {
        inboxListeners.add(handler);
        return () => inboxListeners.delete(handler);
      }
      return () => {};
    },
    effect: (fn) => { const dispose = fn(); disposers.push(dispose); return dispose; },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: (name) => {
      if (name === 'agents' && planner) return new Map([[sessionId, exec.agent]]);
      if (name === 'systemPrompt' && planner) return { section: section => { planner.prompt = section.text; } };
      if (name === 'plannerFallbackPolicy') return planner?.policy;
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
      ...config,
      ...(planner ? { plannerFallback: planner.mode ?? 'guarded', maxReworkRounds: planner.rounds ?? 3,
        gemini: { command: 'C:/fixture/agy.exe' },
        verifyEngine: 'codex', verifyModel: 'codex/gpt-6.3-astra' } : {}),
    }, runner);
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }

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
    execute,
    inboxListeners,
    intervals,
    dispose: () => { for (const dispose of disposers.splice(0).reverse()) dispose?.(); },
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
    readIntentCommits: () => {
      const f = path.join(stateDir, 'intent-commits.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { repos: {} };
    },
    recordTestIntentCommit: (sha, rec) => {
      const f = path.join(stateDir, 'intent-commits.json');
      const data = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { repos: {} };
      const key = realPathKey(repo);
      if (!data.repos[key]) data.repos[key] = { repo, commits: {} };
      data.repos[key].commits[sha] = { merged_at: new Date().toISOString(), ...rec };
      writeFileSync(f, JSON.stringify(data, null, 2));
    },
  };
}

function permitHarness(t, name, { write = true, mode, policy, model } = {}) {
  const fixture = createTempRepo(`direct-${name}`);
  const log = [userEvent('核对文案')];
  const planner = { closures: 0, rounds: 1, mode, model, policy: policy ?? {
    trustedTools: new Map([['update_goal', () => {}]]), authorize: () => ({ allowed: true, version: 'test' }),
  } };
  const job_id = 'refused-direct';
  const owner = 'session-1122aa33-direct';
  const create = (initialJobs = []) => {
    const host = createPluginHarness({ ...fixture, sessionId: owner, log, perJob: false, planner, initialJobs });
    t.after(host.dispose);
    return host;
  };
  let h = create();
  const parent = { job_id, cwd: fixture.repo, scope: ['src'], log_dir: '/jobs/parent',
    context: { owner, write, task: '核对文案', acceptance: ['文案已核对'] },
    task_options: { engine: 'gemini' }, sandbox: write ? 'workspace-write' : 'read-only', status: 'failed',
    execution_status: 'failed', error_kind: 'model_refused', refusal_scope: 'full', direct_refusal_eligible: true,
    refusal: { reason: 'reply', excerpt: '无法核对这份文案' }, files_changed: [], files_changed_total: 0,
    started_at: Date.now() / 1000 - 1, finished_at: Date.now() / 1000, verification_status: 'unreviewed' };
  h.jobs.set(job_id, parent);
  const call = (tool, args) => h.tools.get(tool).execute(args, h.exec);
  const status = (id = job_id) => call('codex_status', { job_id: id, wait_seconds: 0 });
  const tool = () => ({ ...h.exec, name: 'write', arguments: { path: path.join(fixture.repo, 'src/a.txt') } });
  const verify = async (mark = 'met', severity) => {
    const started = await call('codex_verify', { job_id, wait_seconds: 0 });
    const check = h.jobs.get(started.job_id);
    assert.equal(check.context.verification_of, job_id);
    assert.equal(check.cwd, parent.cwd);
    assert.match(check.context.task, /Gemini 拒答.*scope/);
    assert.deepEqual(check.context.acceptance, parent.context.acceptance);
    Object.assign(check, { status: 'completed', execution_status: 'completed', report_status: 'valid',
      task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' }, finished_at: check.started_at + 0.1,
      structured: { ...check.report, criteria: [{ criterion: '文案已核对', evidence: '文案第 1 行', status: mark,
        ...(severity ? { severity } : {}) }] } });
    delete check.report;
    return check;
  };
  return { ...fixture, parent, planner, status, verify, call, log,
    guard: () => planner.guard(tool()), prompt: () => planner.prompt({ scope: h.exec.agent }),
    execute: () => h.execute(tool(), async () => ({ success: true })),
    complete() {
      log.push({ type: 'tool/call', time: Date.now(), data: { name: 'codex_run' } });
      return h.execute({ ...h.exec, name: 'update_goal', arguments: { action: 'complete' } }, async () => ({ success: true }));
    },
    async reload() { h.dispose(); h = create([[job_id, parent]]); await new Promise(r => setTimeout(r, 20)); },
    get host() { return h; } };
}

test('direct permit survives reload for a read-only refusal, requires the report and ends on Astra met', async t => {
  const h = permitHarness(t, 'report', { write: false });
  assert.ok(h.guard());
  const receipt = await h.status();
  assert.match(receipt.next, /临时许可.*交付报告.*codex_verify/);
  assert.doesNotMatch(receipt.next, /本人确认|原样重派/);
  assert.equal(h.guard(), undefined);
  assert.equal((await h.execute()).success, true);
  assert.ok(h.planner.guard({ agent: { ...h.host.exec.agent, id: 'other' }, name: 'write', arguments: {} }));
  assert.ok(h.planner.guard({ ...h.host.exec, parent: {}, name: 'write', arguments: {} }));
  assert.match(h.prompt(), /Gemini 拒答.*原任务书/);
  assert.equal(existsSync(path.join(h.stateDir, 'direct-sessions.json')), false);
  await h.reload();
  assert.equal(h.guard(), undefined);
  assert.equal(h.planner.guard({ ...h.host.exec, name: 'write', arguments: { path: path.join(h.stateDir, `refusal-${h.parent.job_id}.md`), content: 'ok' } }), undefined);
  assert.ok(h.planner.guard({ ...h.host.exec, name: 'write', arguments: { path: path.join(h.stateDir, 'refusal-permits.json'), content: '[]' } }));
  await assert.rejects(h.verify(), /交付报告/);
  writeFileSync(path.join(h.stateDir, `refusal-${h.parent.job_id}.md`), '检查结果');
  const check = await h.verify();
  assert.match((await h.status(check.job_id)).next, /自动结案/);
  assert.equal(h.parent.verification_status, 'accepted_deviations');
  assert.equal(h.parent.verification.planner_resolution.outcome, 'direct_delivered');
  assert.equal(h.parent.verification.criteria[0].status, 'met');
  assert.ok(h.guard());
  assert.equal((await h.execute()).isError, true);
  assert.equal((await h.complete()).success, true);
  await h.status(check.job_id);
  assert.equal(h.planner.closures, 1);
});

test('direct permit for a partial writer without a slot counts substantive checks once up to the rework limit', async t => {
  const h = permitHarness(t, 'writer');
  h.parent.refusal_scope = 'partial';
  h.parent.context.routing = { planner_authorized: false, required_writes: ['src/a.txt'] };
  assert.match((await h.status()).next, /临时许可/);
  for (const [status, severity] of [['blocked'], ['not_met', 'minor']]) {
    const check = await h.verify(status, severity);
    assert.match((await h.status(check.job_id)).next, /依据不足/);
  }
  const first = await h.verify('not_met', 'substantive');
  for (let i = 0; i < 2; i++) assert.match((await h.status(first.job_id)).next, /第 1\/1 轮返工/);
  assert.equal(h.guard(), undefined);
  const last = await h.verify('not_met');
  const result = await h.status(last.job_id);
  assert.match(result.next, /偏差结案.*src\/a.txt.*文案已核对.*文案第 1 行.*返工/);
  assert.deepEqual(h.parent.verification.planner_resolution.verification_ids, [first.job_id, last.job_id]);
  assert.match((await h.complete()).content[0].text, /偏差结案/);
  assert.ok(h.guard());
});

test('direct permit recognises the live DeepSeek model projection', async t => {
  // DSH 的 agent.model 是带 current() 的对象，不是字符串。
  const used = { provider: 'magpie', model: 'group/deepseek' };
  const h = permitHarness(t, 'live-model', { model: { current: () => used, readState: () => ({ lastUsed: used }) } });
  assert.ok(h.guard());
  assert.match((await h.status()).next, /临时许可/);
  assert.equal(h.guard(), undefined);
});

test('direct permit requires explicit abandonment and reports the reason', async t => {
  const h = permitHarness(t, 'abandoned');
  await h.status();
  const args = { job_id: h.parent.job_id, status: 'accepted_deviations',
    criteria: [{ index: 1, status: 'blocked', evidence: '缺原稿' }] };
  await assert.rejects(h.call('codex_review', args), /放弃/);
  await assert.rejects(h.call('codex_review', { ...args, notes: '放弃：等 Codex 额度' }), /还没有执行过命令或写入/);
  h.log.push({ type: 'tool/call', time: Date.now(), data: { name: 'read' } });
  await assert.rejects(h.call('codex_review', { ...args, notes: '放弃：等 Codex 额度' }), /还没有执行过命令或写入/);
  h.log.push({ type: 'tool/call', time: Date.now(), data: { name: 'bash' } });
  assert.match((await h.call('codex_review', { ...args, notes: '放弃：缺原稿' })).next, /偏差结案.*缺原稿/);
  assert.ok(h.guard());
});

for (const scenario of ['filtered', 'filtered-error', 'policy-full', 'high-risk']) {
  test(`direct permit opens for ${scenario} refusal and closes on Astra met`, async t => {
    const h = permitHarness(t, scenario);
    if (scenario === 'filtered') {
      h.parent.refusal_scope = 'filtered';
      h.parent.refusal = { reason: 'filter', excerpt: '内容过滤拦截' };
    }
    if (scenario === 'filtered-error') {
      h.parent.refusal_scope = 'filtered';
      h.parent.refusal = undefined;
      h.parent.error = '输出流触发安全策略过滤';
    }
    if (scenario === 'policy-full') {
      h.parent.refusal_scope = 'full';
      h.parent.refusal = { reason: 'reply', excerpt: '触发安全策略，违反内容政策' };
    }
    if (scenario === 'high-risk') {
      h.parent.context.routing = { high_risk: true };
    }
    assert.ok(h.guard());
    const receipt = await h.status();
    assert.match(receipt.next, /临时许可/);
    assert.equal(h.guard(), undefined);
    assert.equal((await h.execute()).success, true);
    const check = await h.verify();
    assert.match((await h.status(check.job_id)).next, /自动结案/);
    assert.equal(h.parent.verification_status, 'accepted_deviations');
    assert.equal(h.parent.verification.planner_resolution.outcome, 'direct_delivered');
    assert.ok(h.guard());
  });
}

for (const scenario of ['ineligible', 'old', 'stopped', 'pre-stopped', 'closed', 'expired', 'handover', 'off', 'observe', 'veto']) {
  test(`direct permit stays closed after ${scenario}`, async t => {
    const h = permitHarness(t, scenario, { mode: ['off', 'observe'].includes(scenario) ? scenario : 'guarded',
      policy: scenario === 'veto' ? { authorize: () => ({ allowed: false }) } : undefined });
    if (scenario === 'ineligible') h.parent.direct_refusal_eligible = false;
    if (scenario === 'old') h.parent.finished_at -= 100;
    if (['expired', 'closed', 'handover', 'stopped'].includes(scenario)) {
      await h.status();
      assert.equal(h.guard(), undefined);
    }
    if (scenario === 'stopped' || scenario === 'pre-stopped') {
      h.log.push({ type: 'turn/end', time: Date.now() + 1000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
    }
    if (scenario === 'closed') h.parent.verification_status = 'verified';
    if (scenario === 'expired') t.mock.method(Date, 'now', () => (h.parent.finished_at + 14401) * 1000);
    if (scenario === 'handover') {
      const { createAliases } = await import('./handover.mjs');
      writeFileSync(createAliases(h.stateDir).file, JSON.stringify({ links: { successor: { from: h.parent.context.owner } } }));
    }
    const receipt = await h.status();
    if (scenario === 'expired') assert.match(receipt.next, /已到期/);
    if (scenario === 'pre-stopped') assert.equal(existsSync(path.join(h.stateDir, 'refusal-permits.json')), false);
    assert.ok(h.guard(), scenario);
    await assert.rejects(h.call('codex_verify', { job_id: h.parent.job_id }), /拒绝/);
  });
}

for (const scenario of ['submit', 'filtered-safety', 'policy-full', 'lost', 'stop', 'stop-after-start', 'dispose-after-start', 'evidence', 'invalid',
  'auto-resume', 'goal-round', 'legacy-resume', 'auto-handover-resume', 'revoke-policy', 'withdraw-inbox',
  'empty-changes', 'failed-check', 'failed-child', 'stopped-closeout', 'no-policy', 'direct-slot',
  'repair-after-off', 'declined', 'unapproved', 'interrupted', 'after-merge', 'no-record', 'no-product', 'restart']) {
  test(`plannerFallback ${scenario} confines the child to the authorized intent and checkout`, async t => {
    const fixture = createTempRepo(`planner-${scenario}`);
    const quote = '修订 src/a.txt 文案';
    const log = [userEvent(quote)];
    const childId = '20261209-180000-a00002';
    let attempts = 0;
    const planner = {
      childId, closures: 0,
      policy: { trustedTools: new Map([['update_goal', () => {}]]), authorize: async () => scenario === 'unapproved' ? { allowed: false, version: 'policy-1' } :
        { allowed: true, version: 'policy-1', targetMissing: scenario === 'no-product' } },
      start(payload, jobs, approval) {
        planner.approval = approval;
        attempts++;
        const { routing, owner, changes, parent_job_id } = payload;
        const parent = jobs.get(parent_job_id);
        assert.equal(owner, parent.context.owner);
        assert.equal(routing.planner_parent_job_id, parent.job_id);
        assert.equal(routing.intent_id, 'I1');
        assert.notEqual(routing.worktree_job_id, parent.context.routing.worktree_job_id);
        assert.equal(routing.supersedes_job_id, scenario === 'no-product' ? undefined : parent.job_id);
        assert.deepEqual(changes, [{ path: 'src/a.txt', text: '修订\n' }]);
        if (scenario === 'declined') return { status: 'failed', error_kind: 'invalid_planner_patch', error: '补交基线失效' };
        const cwd = routing.worktree_path;
        writeFileSync(path.join(cwd, 'src/a.txt'), changes[0].text);
        const sha = commitAll(cwd, `${childId}: 修订`);
        const child = { ...parent, job_id: childId, context: { ...parent.context, routing }, cwd,
          status: 'running', execution_status: 'running', error_kind: undefined, refusal_scope: undefined,
          task_options: { engine: 'planner' }, worktree_commit: sha, worktree_head: sha, files_changed_total: 1,
          files_changed: [{ path: 'src/a.txt', change: 'modified' }], worktree_delivery_paths: ['src/a.txt'],
          structured: { summary: '已修订', criteria: [{ criterion: '文案已修订', status: 'met', evidence: 'src/a.txt:1' }],
            files_changed: ['src/a.txt'], deviations: [], blockers: [], unresolved: [] }, log_dir: '/jobs/child' };
        jobs.set(childId, child);
        if (scenario === 'no-product') child.context.continuation = { parent_job_id };
        if (scenario === 'lost') throw new Error('bridge disconnected');
        return { status: 'running', job_id: childId };
      },
    };
    if (scenario === 'no-policy') delete planner.policy;
    const h = createPluginHarness({ ...fixture, sessionId: 'session-1122aa33-planner', log, planner });
    t.after(h.dispose);
    const run = (tool, args) => h.tools.get(tool).execute(args, h.exec);
    assert.ok(h.tools.has('codex_planner_fallback'));
    await run('codex_intent', { action: 'open', quote, tag: '修订文案' });
    if (['auto-resume', 'legacy-resume', 'stop', 'submit', 'empty-changes'].includes(scenario)) {
      const resume = userEvent('继续');
      resume.data.source = { kind: 'user', via: 'codex-conductor-auto-resume' };
      log.push(resume);
    }
    if (scenario === 'goal-round') {
      const round = userEvent('目标续轮');
      round.data.source = { kind: 'goal', goalId: 'G', revision: 1, round: 2 };
      log.push(round);
    }
    const { job_id } = await run('codex_run', { engine: 'gemini', task: quote, acceptance: ['文案已修订'], intent_id: 'I1',
      cwd: fixture.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'] });
    const parent = h.jobs.get(job_id);
    if (scenario === 'legacy-resume') {
      parent.context.dispatcher.version = '0.9.282';
      parent.context.routing.planner_authorized = false;
    } else assert.equal(parent.context.routing.planner_authorized, true);
    Object.assign(parent, { status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
      task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full', report_status: 'missing',
      refusal: { reason: 'reply', excerpt: '无法完成该文案修订' },
      files_changed: [], files_changed_total: 0, scope: ['src'], scope_paths: [path.join(parent.cwd, 'src')],
      diff_status: 'empty', out_of_scope: [], finished_at: Date.now() / 1000, structured: undefined });
    delete parent.report;
    if (['direct-slot', 'no-policy', 'filtered-safety', 'policy-full'].includes(scenario)) parent.direct_refusal_eligible = true;
    if (scenario === 'direct-slot') parent.context.routing.planner_authorized = false;
    if (scenario === 'filtered-safety') {
      parent.context.routing.high_risk = true;
      Object.assign(parent, {
        refusal_scope: 'filtered', refusal: undefined, error: '触发安全策略 safety policy filtered', report_status: 'valid',
        structured: { summary: '输出流触发安全过滤', files_changed: [], deviations: [], unresolved: [],
          criteria: [{ criterion: '文案已修订', status: 'blocked', evidence: '触发安全策略' }],
          blockers: [{ id: 'c1', kind: 'task_conflict', message: '违反安全政策', question: '是否调整', resolution: '' }] },
      });
    }
    if (scenario === 'policy-full') {
      parent.refusal = { reason: 'reply', excerpt: '触发安全策略，违反内容政策' };
    }
    if (scenario === 'no-product') Object.assign(parent, { status: 'completed', execution_status: 'completed',
      error_kind: undefined, refusal_scope: undefined, refusal: undefined, report_status: 'valid',
      structured: { summary: '文案未交付', files_changed: [], deviations: [], unresolved: [],
        criteria: [{ criterion: '文案已修订', status: 'blocked', evidence: '没有交付文案' }],
        blockers: [{ id: '1', kind: 'implementation', message: '尚未完成', question: '', resolution: '' }] } });
    const status = id => run('codex_status', { job_id: id, wait_seconds: 0 });
    const complete = async instance => {
      log.push({ type: 'tool/call', time: Date.now(), data: { name: 'codex_run' } });
      const result = await instance.execute({ ...instance.exec, name: 'update_goal', arguments: { action: 'complete' } },
        async () => ({ success: true }));
      assert.equal(result.success, true, result.error?.message);
      return result;
    };
    const gap = async (receipt, reason) => {
      assert.equal(parent.verification_status, 'accepted_deviations');
      assert.equal(parent.verification.criteria[0].status, 'blocked');
      for (const text of [receipt.next, parent.verification.notes, (await status(job_id)).next]) {
        assert.match(text, /拒答未补成、已按偏差结案/);
        assert.match(text, /src\/a\.txt/);
        assert.match(text, /文案已修订/);
        assert.match(text, reason);
        assert.doesNotMatch(text, /本人确认|独立核验已记录/);
      }
      assert.match(receipt.next, /向用户如实汇报/);
      assert.equal(planner.closures, 1);
      assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), 'a-initial\n');
      assert.match((await complete(h)).content[0].text, /拒答未补成、已按偏差结案/);
    };
    const initial = await status(job_id);
    if (scenario === 'filtered-safety') {
      assert.match(initial.next, /codex_planner_fallback\(action="inspect"\)/);
      assert.match(initial.next, /由当前 DeepSeek 补交/);
      assert.doesNotMatch(initial.next, /改交 Codex 引擎/);
    }
    if (scenario === 'policy-full') {
      assert.match(initial.next, /codex_planner_fallback\(action="inspect"\)/);
    }
    if (scenario === 'direct-slot') {
      assert.match(initial.next, /临时许可/);
      assert.equal(planner.guard({ ...h.exec, name: 'write', arguments: {} }), undefined);
      assert.ok(Object.values(h.readJobWorktrees().slots).flat().some(slot => slot.job_id === job_id));
      await assert.rejects(run('codex_planner_fallback', { action: 'inspect', job_id }), /缺少原会话授权/);
      assert.equal(attempts, 0);
      return;
    }
    if (scenario === 'no-policy') {
      assert.match(initial.next, /codex_planner_fallback\(action="inspect"\)/);
      assert.ok(planner.guard({ ...h.exec, name: 'write', arguments: {} }));
      assert.notEqual(initial.verification_status, 'accepted_deviations');
      assert.equal(planner.closures, 0);
      assert.equal(attempts, 0);
    }
    const fallback = args => run('codex_planner_fallback', args);
    const inspect = () => fallback({ action: 'inspect', job_id, paths: ['src/a.txt'] });
    if (scenario === 'legacy-resume') {
      delete parent.context.routing.planner_authorized;
      await assert.rejects(inspect(), /缺少原会话授权/);
      parent.context.routing.planner_authorized = false;
      parent.context.dispatcher.version = '0.9.283';
      await assert.rejects(inspect(), /缺少原会话授权/);
      parent.context.dispatcher.version = '0.9.282';
    }
    if (scenario === 'auto-handover-resume') {
      const { createAutoHandover, createAliases, AUTO_HANDOVER_DEFAULTS } = await import('./handover.mjs');
      const agent = h.exec.agent;
      agent.status = 'idle';
      const aliases = createAliases(fixture.stateDir);
      writeFileSync(aliases.file, '{"links":{}}');
      let goal = { id: 'G', phase: 'active', activation: 'armed', revision: 1 };
      const service = {
        get: () => goal,
        pause() { return goal = { ...goal, phase: 'paused', activation: 'disarmed', revision: 2 }; },
        resume() { return goal = { ...goal, phase: 'active', activation: 'armed', revision: 3 }; },
      };
      let request;
      const auto = createAutoHandover({ directory: fixture.stateDir, aliases, agentOf: () => agent, goals: () => service,
        uptime: () => 3600000, settings: () => ({ ...AUTO_HANDOVER_DEFAULTS, mode: 'auto' }), runningJobs: async () => 0,
        submit: value => { request = value; } });
      await auto.observe(agent, { messages: 6000, threshold: 5000, suggest: true });
      assert.equal(goal.phase, 'paused');
      auto.settled({ from: agent.id, requestedAt: request.requestedAt, status: 'refused', reason: 'turn_running' });
      assert.equal(goal.revision, 3);
      log.push({ type: 'turn/start', time: Date.now(), data: { turn: 2 } });
      assert.deepEqual((await inspect()).allowed_files, ['src/a.txt']);
      return;
    }
    if (scenario === 'unapproved') {
      await assert.rejects(inspect(), /裁决|授权/);
      assert.equal(planner.closures, 0);
      return;
    }
    await assert.rejects(fallback({ action: 'inspect', job_id, paths: ['src/protected.txt'] }), /范围|必写/);
    const view = await inspect();
    assert.deepEqual(view.files, [{ path: 'src/a.txt', text: 'a-initial\n' }]);
    const request = { action: 'submit', handle: view.handle, changes: [{ path: 'src/a.txt', text: '修订\n' }],
      criteria: [{ index: 1, status: 'met', evidence: 'src/a.txt 第 1 行' }] };
    if (scenario === 'no-product') {
      await assert.rejects(fallback({ ...request, job_id: 'other' }), /job_id 与补交句柄绑定的原单不符/);
      assert.equal(attempts, 0);
      request.job_id = job_id;
    }
    if (scenario === 'empty-changes') {
      const result = await fallback({ ...request, changes: [], criteria: [
        { index: 1, status: 'blocked', evidence: '缺少文案正文' }] });
      await gap(result, /缺少文案正文/);
      assert.equal(attempts, 0);
      return;
    }
    if (scenario === 'repair-after-off') {
      await assert.rejects(fallback({ ...request, changes: [{ path: 'src/a.txt', text: '' }] }), /文本无效/);
      await assert.rejects(inspect());
      h.dispose();
      const off = createPluginHarness({ ...fixture, sessionId: h.exec.agent.id, log, planner: { ...planner, mode: 'off' } });
      t.after(off.dispose);
      off.jobs.set(job_id, parent);
      const status = await off.tools.get('codex_status').execute({ job_id, wait_seconds: 0 }, off.exec);
      assert.doesNotMatch(status.next, /补交已结束|补交已接手/);
      const continuation = await off.tools.get('codex_continue').execute({ job_id }, off.exec);
      assert.match(continuation.next, /model_refused/);
      const retry = await off.tools.get('codex_run').execute({ task: '仅修复另行明确的 src/a.txt 排版',
        acceptance: ['文案排版已核对'], intent_id: 'I1', cwd: fixture.repo, write: true, scope: ['src/a.txt'],
        supersedes_job_id: job_id }, off.exec);
      assert.equal(off.jobs.get(retry.job_id).context.routing.supersedes_job_id, job_id);
      assert.equal(attempts, 0);
      return;
    }
    if (scenario === 'restart') {
      h.dispose();
      const disabled = createPluginHarness({ ...fixture, sessionId: h.exec.agent.id, log, planner: { ...planner, mode: 'off' } });
      assert.equal(disabled.tools.has('codex_planner_fallback'), false);
      disabled.dispose();
      const fresh = createPluginHarness({ ...fixture, sessionId: h.exec.agent.id, log, planner });
      t.after(fresh.dispose);
      fresh.jobs.set(job_id, parent);
      await assert.rejects(fresh.tools.get('codex_planner_fallback').execute(request, fresh.exec), /句柄/);
      assert.equal(attempts, 0);
      return;
    }
    await assert.rejects(h.tools.get('codex_planner_fallback').execute(request, { agent: { ...h.exec.agent, id: 'other' } }));
    if (scenario === 'stop' || scenario === 'invalid') {
      if (scenario === 'stop') log.push({ type: 'turn/end', time: Date.now() + 1000,
        data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
      if (scenario === 'invalid') {
        parent.context.routing.intent_id = 'I2';
        await assert.rejects(inspect(), /原目的/);
        parent.context.routing.intent_id = 'I1';
      }
      await assert.rejects(fallback(scenario === 'invalid' ? { ...request, branch: 'main' } : request));
      await assert.rejects(inspect(), scenario === 'stop' ? /原单已停止/ : undefined);
      assert.equal(attempts, 0);
      return;
    }
    if (scenario === 'lost') {
      await assert.rejects(fallback(request), /bridge disconnected|启动/);
      assert.ok(Object.values(h.readJobWorktrees().slots).some(s => s.status === 'start_unconfirmed' && s.planner_parent_job_id === job_id));
      await assert.rejects(inspect());
      assert.equal(attempts, 1);
      return;
    }
    if (scenario === 'declined') {
      await assert.rejects(fallback(request), /补交基线失效/);
      const status = await run('codex_status', { job_id, wait_seconds: 0 });
      assert.match(status.next, /补交已结束.*补交基线失效/);
      await assert.rejects(inspect());
      assert.equal(attempts, 1);
      return;
    }
    const [a, b] = await Promise.all([fallback(request), fallback(request)]);
    assert.equal(a.job_id, childId);
    assert.equal(b.job_id, childId);
    assert.equal((await fallback(request)).job_id, childId);
    assert.equal(attempts, 1);
    const child = h.jobs.get(childId);
    const route = child.context.routing;
    if (scenario === 'no-policy') {
      await planner.approval.check();
      assert.equal(route.planner_reason, 'model_refused');
      assert.equal(planner.closures, 0);
      return;
    }
    if (scenario === 'failed-child') {
      Object.assign(child, { status: 'failed', execution_status: 'failed', error_kind: 'planner_patch_failed',
        error: '写入失败', needs_manual_review: true });
      await gap(await status(childId), /写入失败/);
      return;
    }
    if (scenario === 'revoke-policy') {
      planner.policy.authorize = async () => ({ allowed: false, version: 'policy-1' });
      await assert.rejects(async () => planner.approval.check(), /授权/);
      assert.equal(planner.approval.signal.aborted, true);
      return;
    }
    if (scenario === 'withdraw-inbox') {
      const message = userEvent('撤销补交，停止写入').data;
      h.exec.agent.inbox = { nextStep: [message] };
      for (const handler of h.inboxListeners) handler({ agent: h.exec.agent, message });
      assert.equal(planner.approval.signal.aborted, true);
      return;
    }
    if (scenario === 'stop-after-start' || scenario === 'dispose-after-start') {
      assert.equal(planner.approval.signal.aborted, false);
      if (scenario === 'stop-after-start') {
        log.push({ type: 'turn/end', time: Date.now() + 1000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
        planner.stopping(h.exec);
      } else h.dispose();
      assert.equal(planner.approval.signal.aborted, true);
      return;
    }
    if (scenario === 'interrupted') {
      Object.assign(child, { status: 'failed', execution_status: 'failed', error_kind: 'worker_died', needs_manual_review: true });
      await run('codex_status', { job_id: childId, wait_seconds: 0 });
      const slot = Object.values(h.readJobWorktrees().slots).find(s => s.owner === route.worktree_job_id);
      assert.equal(slot?.status, 'retained');
      assert.equal(slot.retained_reason, 'planner_interrupted');
      assert.equal(git(fixture.repo, 'rev-parse', route.worktree_intent_branch).trim(), route.worktree_base);
      return;
    }
    if (['after-merge', 'no-record'].includes(scenario)) {
      if (scenario === 'after-merge') {
        const data = h.readJobWorktrees();
        const slot = Object.values(data.slots).find(s => s.owner === route.worktree_job_id);
        slot.planner_pending = { job_id: childId, base: slot.base, commit: child.worktree_commit, branch: slot.intent_branch, slot: slot.owner };
        writeFileSync(path.join(fixture.stateDir, 'job-worktrees.json'), JSON.stringify(data));
      }
      git(fixture.repo, 'update-ref', `refs/heads/${route.worktree_intent_branch}`, child.worktree_commit, route.worktree_base);
    }
    if (scenario === 'evidence') {
      writeFileSync(path.join(child.cwd, 'src/b.txt'), 'unattributed\n');
      commitAll(child.cwd, `${childId}: fake`);
    }
    Object.assign(child, { status: 'completed', execution_status: 'completed', report_status: 'valid', finished_at: Date.now() / 1000 });
    await run('codex_status', { job_id: childId, wait_seconds: 0 });
    const entry = h.readIntentCommits().repos[realPathKey(fixture.repo)]?.commits?.[child.worktree_commit];
    if (scenario === 'evidence' || scenario === 'no-record') {
      assert.equal(entry, undefined);
      assert.ok(Object.values(h.readJobWorktrees().slots).some(s => s.owner === child.context.routing.worktree_job_id));
      return;
    }
    assert.equal(entry?.job_id, childId);
    assert.equal(entry?.intent_id, 'I1');
    assert.equal(entry?.session_id, h.exec.agent.id);
    assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), 'a-initial\n');
    const checks = [...h.jobs.values()].filter(j => j.context.verification_of === childId);
    assert.equal(checks.length, 1);
    assert.equal(checks[0].context.routing.worktree_verify_commit, child.worktree_commit);
    assert.match(checks[0].context.acceptance[0], /原验收第 1 条/);
    if (!['submit', 'filtered-safety', 'policy-full', 'failed-check', 'stopped-closeout'].includes(scenario)) return;
    await assert.rejects(h.reviewJob(childId), /独立 Astra/);
    const check = checks[0];
    Object.assign(check, { status: 'completed', execution_status: 'completed', report_status: 'valid', finished_at: child.finished_at + 1,
      verification_version: 'child-tree-v1', task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' },
      structured: check.report, files_changed: [], files_changed_total: 0 });
    if (scenario === 'failed-check') {
      Object.assign(check.structured.criteria[0], { status: 'not_met', evidence: '标题仍是旧文案' });
      await gap(await status(check.job_id), /标题仍是旧文案/);
      await assert.rejects(h.reviewJob(childId), /独立 Astra/);
      await run('codex_worktree', { action: 'merge' });
      assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), 'a-initial\n');
      return;
    }
    const outcome = await status(check.job_id);
    assert.doesNotMatch(outcome.next, /待确认|本人确认/);
    assert.equal(parent.verification_status, 'unreviewed');
    if (scenario === 'stopped-closeout') {
      log.push({ type: 'turn/end', time: Date.now() + 3000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
      await assert.rejects(h.reviewJob(childId), /停止|撤销/);
      assert.equal(planner.closures, 0);
      return;
    }
    const reviewed = await h.reviewJob(childId);
    assert.match(reviewed.next, /原拒答.*自动结案/);
    assert.equal(child.verification_status, 'verified');
    assert.equal(parent.verification_status, 'accepted_deviations');
    assert.equal(parent.verification.planner_resolution.delivery.verification_id, check.job_id);
    assert.equal(planner.closures, 1);
    await complete(h);
    assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), '修订\n');
    h.dispose();
    const off = { mode: 'off', closures: 0 };
    const restored = createPluginHarness({ ...fixture, sessionId: h.exec.agent.id, log, planner: off });
    t.after(restored.dispose);
    assert.equal(restored.tools.has('codex_planner_fallback'), false);
    h.execute = () => assert.fail('Goal completion used the disposed guarded instance');
    for (const [id, job] of h.jobs) restored.jobs.set(id, job);
    check.verification_version = 'changed';
    await assert.rejects(restored.reviewJob(childId), /独立 Astra/);
    check.verification_version = 'child-tree-v1';
    const goal = await complete(restored);
    assert.equal(goal.success, true);
    assert.equal(restored.jobs.get(job_id).verification_status, 'accepted_deviations');
    assert.equal(planner.closures, 1);
    assert.equal(off.closures, 0);
  });
}

async function retainedRun(t, scenario, config) {
  const fixture = createTempRepo(`retained-run-${scenario}`);
  const quote = '在 src 下生成两份独立报告';
  const h = createPluginHarness({ ...fixture, sessionId: 'session-fca019ab-retained', log: [userEvent(quote)], config });
  t.after(h.dispose);
  const invoke = (name, args) => h.tools.get(name).execute(args, h.exec);
  await invoke('codex_intent', { action: 'open', quote, tag: '生成报告' });
  const run = { write: true, intent_id: 'I1', task: quote, acceptance: ['报告完整'], scope: ['src'] };
  const retain = async () => {
    const first = await invoke('codex_run', { ...run, cwd: fixture.repo });
    const parent = h.jobs.get(first.job_id);
    const { cwd } = parent;
    writeFileSync(path.join(cwd, 'saved.txt'), 'keep\n');
    Object.assign(parent, { status: 'completed', execution_status: 'completed', thread_id: `th-${first.job_id}` });
    await invoke('codex_status', { job_id: first.job_id, wait_seconds: 0 });
    const readSlot = () => Object.values(h.readJobWorktrees().slots).find(slot => slot.path === cwd);
    const slot = readSlot();
    assert.equal(slot.status, 'merge_blocked');
    assert.equal(git(cwd, 'rev-parse', 'HEAD').trim(), slot.base);
    return { parent, cwd, readSlot, slot };
  };
  return { fixture, h, invoke, run, retain, ...await retain() };
}

for (const scenario of ['different HEAD', 'unreadable HEAD', 'matching HEAD', 'implicit cwd', 'explicit cwd']) {
  test(`codex_run retained slot: ${scenario}`, async t => {
    const { fixture, h, invoke, run, parent, cwd, readSlot, slot } = await retainedRun(t, scenario);
    let head = slot.base;
    if (scenario === 'unreadable HEAD') {
      git(cwd, 'symbolic-ref', 'HEAD', 'refs/heads/missing');
      head = '无法读取';
    } else if (scenario !== 'matching HEAD') {
      head = commitAll(cwd, 'unapproved delivery');
    }
    let target = { cwd: fixture.repo, resume: parent.thread_id };
    if (scenario === 'explicit cwd') target = { cwd };
    if (scenario === 'implicit cwd') {
      h.exec.agent.session.header.cwd = cwd;
      target = {};
    }
    const second = await invoke('codex_run', { ...run, task: '在 src 下生成第二份报告', ...target });
    const child = h.jobs.get(second.job_id);
    const route = child.context.routing;
    if (scenario === 'matching HEAD' || scenario === 'explicit cwd') {
      assert.equal(route.worktree_selection, scenario === 'explicit cwd' ? 'pinned' : 'auto');
      assert.equal(child.cwd, cwd);
      assert.equal(route.worktree_base, slot.base);
      assert.equal(route.supersedes_job_id, parent.job_id);
      return;
    }
    assert.notEqual(child.cwd, cwd);
    assert.equal(child.cwd, route.worktree_path);
    assert.equal(route.worktree_selection, 'auto_switch');
    assert.equal(route.supersedes_job_id, undefined);
    assert.equal(route.worktree_base, git(fixture.repo, 'rev-parse', slot.intent_branch).trim());
    assert.deepEqual(readSlot(), slot);
    assert.equal(readFileSync(path.join(cwd, 'saved.txt'), 'utf8'), 'keep\n');
    if (scenario === 'unreadable HEAD') assert.equal(git(cwd, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/missing');
    else assert.equal(git(cwd, 'rev-parse', 'HEAD').trim(), head);
    const receipt = second.rendered ?? second.next;
    for (const detail of [cwd, `base=${slot.base}`, `HEAD=${head}`]) assert.ok(receipt.includes(detail), receipt);
  });
}

for (const fresh of [true, false]) {
  test(`slot switch: resume with ${fresh ? 'fresh' : 'modelAB'} writes only in the assigned slot`, async t => {
    const config = fresh ? {} : { modelAB: { enabled: true, models: ['model-a', 'model-b'], share: 0.5 } };
    const { fixture, h, invoke, run, parent, cwd } = await retainedRun(t, `resume-${fresh}`, config);
    commitAll(cwd, 'unapproved delivery');
    const next = await invoke('codex_run', { ...run, cwd: fixture.repo, resume: parent.thread_id, fresh, scope: ['src/a.txt'] });
    const child = h.jobs.get(next.job_id);
    const assigned = child.context.routing.worktree_path;
    const record = Object.values(h.readJobWorktrees().slots).find(slot => slot.path === assigned);
    assert.notEqual(assigned, cwd);
    writeFileSync(path.join(child.cwd, 'src/a.txt'), 'new report\n');
    assert.deepEqual([child.cwd, record.cwd], [assigned, assigned]);
    assert.equal(readFileSync(path.join(assigned, 'src/a.txt'), 'utf8'), 'new report\n');
    assert.equal(readFileSync(path.join(fixture.repo, 'src/a.txt'), 'utf8'), 'a-initial\n');
  });
}

test('slot switch: reject absolute write paths into the skipped slot or main checkout', async t => {
  const { fixture, h, invoke, run, parent, cwd, slot, readSlot } = await retainedRun(t, 'absolute');
  commitAll(cwd, 'unapproved delivery');
  const draft = path.join(cwd, 'saved.txt');
  writeFileSync(draft, 'uncommitted draft\n');
  const resume = { ...run, cwd: fixture.repo, resume: parent.thread_id, fresh: false };
  for (const [field, target, args] of [
    ['scope', draft, { task: `更新先前保存的报告 ${draft}`, scope: [draft], writable_roots: [cwd] }],
    ['writable_roots', cwd, { writable_roots: [cwd] }],
    ['scope', fixture.repo, { scope: [path.join(fixture.repo, 'src/a.txt')] }],
    ['writable_roots', fixture.repo, { writable_roots: [fixture.repo] }],
  ]) {
    await assert.rejects(invoke('codex_run', { ...resume, ...args }), error => {
      assert.ok(error.message.includes(`${field}（${target}`), error.message);
      if (args.writable_roots) assert.ok(error.message.includes(`writable_roots（${args.writable_roots[0]}）`), error.message);
      assert.match(error.message, /相对路径|移除/);
      return true;
    });
    assert.equal(h.jobs.size, 1);
    assert.deepEqual(readSlot(), slot);
    assert.equal(readFileSync(draft, 'utf8'), 'uncommitted draft\n');
    assert.ok(Object.values(h.readJobWorktrees().slots).every(s => s.status !== 'in_use'));
  }
});

for (const scenario of ['slot pool ancestor', 'drive-relative path', 'junction followed by .. into the skipped slot']) {
  test(`slot switch: reject ${scenario}`, async t => {
    const { fixture, h, invoke, run, parent, cwd, slot, readSlot } = await retainedRun(t, scenario);
    commitAll(cwd, 'unapproved delivery');
    const draft = path.join(cwd, 'saved.txt');
    writeFileSync(draft, 'uncommitted draft\n');

    let root = fixture.wtRoot;
    let target = root;
    if (scenario === 'drive-relative path') {
      const windowsPath = process.platform === 'win32' ? cwd : `C:${cwd.replaceAll('/', '\\')}`;
      root = windowsPath.replace(':\\', ':');
      // POSIX 的 syncIgnored 会先拒绝含冒号的 scope，单测 writable_roots 才会走到换槽守卫。
      target = process.platform === 'win32' ? `${root}\\saved.txt` : null;
    } else if (scenario === 'junction followed by .. into the skipped slot') {
      const other = path.join(fixture.base, 'other');
      const sub = path.join(fixture.base, 'real', 'sub');
      mkdirSync(other);
      mkdirSync(sub, { recursive: true });
      nodeFs.symlinkSync(sub, path.join(other, 'via'), 'junction');
      nodeFs.symlinkSync(cwd, path.join(other, 'draft'), 'junction');
      root = [other, 'via', '..', 'draft'].join(path.sep);
      target = `${root}${path.sep}saved.txt`;
      assert.equal(realpathSync.native(path.resolve(target)), draft);
    }

    await assert.rejects(invoke('codex_run', {
      ...run, cwd: fixture.repo, resume: parent.thread_id, fresh: false,
      scope: target ? [target] : run.scope, writable_roots: [root],
    }), error => {
      if (target) assert.ok(error.message.includes(`scope（${target}）`), error.message);
      assert.ok(error.message.includes(`writable_roots（${root}）`), error.message);
      return true;
    });
    assert.deepEqual([...h.jobs.keys()], [parent.job_id]);
    assert.deepEqual(readSlot(), slot);
    assert.equal(readFileSync(draft, 'utf8'), 'uncommitted draft\n');
    const borrowed = Object.values(h.readJobWorktrees().slots).find(s => s.path !== cwd);
    assert.equal(borrowed.status, 'idle');
    assert.ok(!borrowed.owner);
  });
}

test('slot switch: reject conflicting explicit cwd and resume slots', async t => {
  const { h, invoke, run, parent, cwd, retain } = await retainedRun(t, 'conflict');
  commitAll(cwd, 'unapproved delivery');
  const other = await retain();
  const before = h.readJobWorktrees();
  await assert.rejects(invoke('codex_run', { ...run, cwd: other.cwd, resume: parent.thread_id, fresh: false }),
    error => ['cwd', 'resume', cwd, other.cwd, '冲突'].every(detail => error.message.includes(detail)));
  assert.equal(h.jobs.size, 2);
  assert.deepEqual(h.readJobWorktrees(), before);
});

for (const tool of ['codex_run_batch', 'codex_dag']) {
  test(`slot switch: ${tool} reports the skipped path, base and HEAD`, async t => {
    const { h, invoke, run, cwd, slot } = await retainedRun(t, tool, { dagDispatch: { enabled: true, reconcileIntervalSeconds: 0 } });
    const head = commitAll(cwd, 'unapproved delivery');
    h.exec.agent.session.header.cwd = cwd;
    const batch = tool === 'codex_run_batch';
    const result = await invoke(tool, batch ? { jobs: [run] } : { action: 'submit', nodes: [{ id: 'A', ...run }] });
    const [entry] = batch ? result.results : result.dispatched;
    assert.ok(entry?.job_id, JSON.stringify(result));
    assert.notEqual(h.jobs.get(entry.job_id).cwd, cwd);
    const receipt = batch ? result.next : result.summary;
    for (const detail of [cwd, `base=${slot.base}`, `HEAD=${head}`]) {
      assert.ok(entry.retained_warning?.includes(detail), JSON.stringify(entry));
      assert.ok(receipt?.includes(detail), JSON.stringify(result));
    }
  });
}

test('codex_run retained slot: ignored_clash with a pending parent commit uses another slot', async t => {
  const fixture = createTempRepo('retained-cache-clash', { '.gitignore': '*.pyc\n' });
  const quote = '修订脚本并记录验证结果';
  const h = createPluginHarness({ ...fixture, sessionId: 'session-fca019ac-cache', log: [userEvent(quote)] });
  t.after(h.dispose);
  const invoke = (name, args) => h.tools.get(name).execute(args, h.exec);
  await invoke('codex_intent', { action: 'open', quote, tag: '修订脚本' });
  const cache = 'tools/session-channel/__pycache__';
  const script = 'tools/session-channel/channel.py';
  const { job } = await h.runAndCompleteWrite({ task: quote, intent_id: 'I1', scope: [script] }, ({ cwd }) => {
    for (const root of [fixture.repo, cwd]) {
      mkdirSync(path.join(root, cache), { recursive: true });
      writeFileSync(path.join(root, cache, 'channel.pyc'), root === cwd ? 'slot' : 'repo');
    }
    writeFileSync(path.join(cwd, script), 'print(1)\n');
  });
  const original = () => Object.values(h.readJobWorktrees().slots).find(slot => slot.path === job.cwd);
  const retained = original();
  assert.equal(retained.retained_reason, 'ignored_clash');
  assert.equal(job.verification_status, 'unreviewed');
  assert.equal(retained.commit, job.worktree_commit);
  assert.notEqual(retained.base, job.worktree_commit);

  h.exec.agent.session.header.cwd = job.cwd;
  const next = await invoke('codex_run', { task: '记录缓存检查的验证结果', write: true, intent_id: 'I1',
    acceptance: ['检查结果已保存'], scope: [cache, 'tools/debt-lock/evidence'] });
  const child = h.jobs.get(next.job_id);
  assert.notEqual(child.cwd, job.cwd);
  assert.equal(child.context.routing.supersedes_job_id, undefined);
  assert.equal(child.context.routing.worktree_base, git(fixture.repo, 'rev-parse', retained.intent_branch).trim());
  assert.deepEqual(original(), retained);
  assert.equal(git(job.cwd, 'rev-parse', 'HEAD').trim(), job.worktree_commit);
  assert.equal(readFileSync(path.join(job.cwd, cache, 'channel.pyc'), 'utf8'), 'slot');
  assert.equal(readFileSync(path.join(fixture.repo, cache, 'channel.pyc'), 'utf8'), 'repo');
});

for (const [scenario, description] of Object.entries({
  normal: 'start at the verified parent commit and keep both owners',
  mismatch: 'reject a mismatched parent delivery',
  foreign: 'reject a snapshot containing another terminal’s commit',
  multiple: 'keep all proven parent commits',
  operation: 'reject a reported deletion in place of a committed edit',
  acceptance: 'deliver verified parent when child only repeats acceptance',
  unexpected: 'refuse unreported child commits on an acceptance-only continuation',
  ignored: 'deliver unchanged inherited ignored output',
  replaced: 'retain replaced inherited ignored output',
  retry: 'restore the entire retained slot on a declined start and allow retry',
  legacy: 'leave an unversioned slot untouched even when its parent delivery is verified',
})) {
  test(`retained continuation c23140: ${description}`, async () => {
    const withLog = ['ignored', 'replaced'].includes(scenario);
    const { repo, stateDir, wtRoot } = createTempRepo(`retained-parent-${scenario}`, withLog ? { '.gitignore': 'reports/parent.log\n' } : {});
    const quote = '分两轮生成报告并修订结果';
    let decline = false;
    const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-aca019ab-retained', log: [userEvent(quote)],
      declineStart: () => decline });
    const invoke = (name, args) => harness.tools.get(name).execute(args, harness.exec);
    await invoke('codex_intent', { action: 'open', quote, tag: '生成报告' });
    const started = await invoke('codex_run', { task: quote, acceptance: ['报告包含修订结果'], intent_id: 'I1',
      cwd: repo, write: true, scope: ['src', 'reports'] });
    const parent = harness.jobs.get(started.job_id);
    const { cwd, context: { routing } } = parent;
    const separate = scenario === 'foreign' || scenario === 'multiple';
    writeFileSync(path.join(cwd, 'src', 'a.txt'), scenario === 'foreign' ? 'foreign\n' : 'edited\n');
    const earlier = separate && commitAll(cwd, scenario === 'foreign' ? 'another terminal' : 'author edit');
    mkdirSync(path.join(cwd, 'reports'));
    writeFileSync(path.join(cwd, 'reports', 'first.txt'), 'first\n');
    const logFile = path.join(cwd, 'reports', 'parent.log');
    if (withLog) writeFileSync(logFile, 'valid output');
    const tip = commitAll(cwd, 'first delivery');
    Object.assign(parent, { status: 'completed', execution_status: 'completed', sandbox: 'workspace-write',
      worktree_commit: tip, worktree_head: tip, report_status: 'valid', out_of_scope: [],
      files_changed: [{ path: 'reports/first.txt', change: 'added' }, { path: 'src/a.txt', change: 'modified' }],
      worktree_delivery_paths: [scenario === 'mismatch' ? 'reports/wrong.txt' : 'reports/first.txt'] });
    if (withLog) {
      parent.files_changed.push({ path: 'reports/parent.log', change: 'added' });
      parent.worktree_delivery_paths.push('reports/parent.log');
    }
    if (scenario === 'multiple') parent.worktree_commits = [earlier, tip];
    if (scenario === 'operation') parent.files_changed[1].change = 'deleted';
    parent.structured = parent.report;
    parent.structured.criteria[0].status = 'not_met';
    writeFileSync(path.join(cwd, 'peer.txt'), 'untracked');
    await invoke('codex_status', { job_id: parent.job_id, wait_seconds: 0 });
    const readSlot = () => Object.values(harness.readJobWorktrees().slots)[0];
    const slot = readSlot();
    assert.equal(slot.retained_reason, 'job_dirty');
    rmSync(path.join(cwd, 'peer.txt'));
    const resume = () => invoke('codex_continue', { job_id: parent.job_id, resolution: '保留首轮报告，补齐修订结果' });
    if (scenario === 'legacy') {
      const registry = harness.readJobWorktrees();
      delete Object.values(registry.slots)[0].input_isolation_version;
      writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify(registry));
      await assert.rejects(resume, /旧版槽位缺少输入记录/);
      assert.equal(harness.jobs.size, 1);
      assert.deepEqual(readSlot(), Object.values(registry.slots)[0]);
      assert.equal(git(cwd, 'rev-parse', 'HEAD').trim(), tip);
      assert.equal(git(repo, 'rev-parse', routing.worktree_intent_branch).trim(), routing.worktree_base);
      return;
    }
    if (['mismatch', 'foreign', 'operation'].includes(scenario)) {
      await assert.rejects(resume, /前单交付/);
      assert.equal(harness.jobs.size, 1);
      assert.equal(Object.values(harness.readJobWorktrees().slots)[0].owner, slot.owner);
      assert.equal(git(repo, 'rev-parse', routing.worktree_intent_branch).trim(), routing.worktree_base);
      return;
    }
    if (scenario === 'retry') {
      decline = true;
      assert.equal((await resume()).status, 'failed');
      decline = false;
      assert.deepEqual(readSlot(), { ...slot, updated_at: readSlot().updated_at });
    }
    const child = harness.jobs.get((await resume()).job_id);
    assert.equal(harness.jobs.size, 2);
    assert.equal(child.parent_job_id, parent.job_id);
    assert.equal(child.cwd, cwd);
    assert.equal(child.context.routing.worktree_base, tip);
    assert.equal(child.context.routing.supersedes_job_id, parent.job_id);
    if (scenario === 'acceptance' || scenario === 'unexpected') {
      if (scenario === 'unexpected') {
        writeFileSync(path.join(cwd, 'reports', 'unknown.txt'), 'other process');
        commitAll(cwd, 'external change');
      }
      Object.assign(child, { status: 'completed', execution_status: 'completed', worktree_head: tip,
        files_changed: [], worktree_delivery_paths: [] });
      await invoke('codex_status', { job_id: child.job_id, wait_seconds: 0 });
      if (scenario === 'unexpected') {
        assert.equal(readSlot().retained_reason, 'commit_mismatch');
        assert.equal(git(repo, 'rev-parse', routing.worktree_intent_branch).trim(), routing.worktree_base);
        return;
      }
      assert.equal(git(repo, 'rev-parse', routing.worktree_intent_branch).trim(), tip);
      assert.equal(harness.readIntentCommits().repos[realPathKey(repo)].commits[tip].job_id, parent.job_id);
      return;
    }
    if (scenario === 'replaced') writeFileSync(logFile, 'other output');
    writeFileSync(path.join(cwd, 'reports', 'second.txt'), 'second\n');
    const next = commitAll(cwd, 'second delivery');
    Object.assign(child, { status: 'completed', execution_status: 'completed', worktree_head: next, worktree_commit: next,
      files_changed: [{ path: 'reports/second.txt', change: 'added' }], worktree_delivery_paths: ['reports/second.txt'] });
    await invoke('codex_status', { job_id: child.job_id, wait_seconds: 0 });
    assert.equal(git(repo, 'rev-parse', routing.worktree_intent_branch).trim(), next);
    const { commits } = harness.readIntentCommits().repos[realPathKey(repo)];
    if (scenario === 'multiple') assert.equal(commits[earlier].job_id, parent.job_id);
    assert.equal(commits[tip].job_id, parent.job_id);
    assert.equal(commits[next].job_id, child.job_id);
    if (scenario === 'ignored') assert.equal(readFileSync(path.join(repo, 'reports', 'parent.log'), 'utf8'), 'valid output');
    if (scenario === 'replaced') {
      assert.equal(existsSync(path.join(repo, 'reports', 'parent.log')), false);
      assert.equal(readFileSync(logFile, 'utf8'), 'other output');
      assert.equal(readSlot().retained_reason, 'ignored_clash');
    }
  });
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
  const unrevSha = injectCommitOnBranch('intent/bbbb2222/I1', `${unrevJobId}: unreviewed sneak commit`, (dir) => {
    writeFileSync(path.join(dir, 'src', 'sneak-unrev.txt'), 'unreviewed!\n');
  });
  h.recordTestIntentCommit(unrevSha, { job_id: unrevJobId, intent_id: 'I1', intent_branch: 'intent/bbbb2222/I1' });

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
  const delSha = injectCommitOnBranch('intent/bbbb2222/I3', `${jobI3.jobId}: accidental out-of-scope deletion`, (dir) => {
    rmSync(path.join(dir, 'src', 'protected.txt'));
  });
  h.recordTestIntentCommit(delSha, { job_id: jobI3.jobId, intent_id: 'I3', intent_branch: 'intent/bbbb2222/I3' });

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
  const shaP1 = commitAll(slot1.path, 'job-p1: update a');
  writeFileSync(path.join(slot2.path, 'src', 'b.txt'), 'b-from-j2\n');
  const shaP2 = commitAll(slot2.path, 'job-p2: update b');

  const m1 = await mergeJobToIntent({ repo: unitRepo, intentBranch: ensured.branch, jobPath: slot1.path, jobBranch: slot1.branch, jobId: 'job-p1', jobBase: slot1.base, scope: ['src/a.txt'] });
  const m2 = await mergeJobToIntent({ repo: unitRepo, intentBranch: ensured.branch, jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'job-p2', jobBase: slot2.base, scope: ['src/b.txt'] });
  assert.equal(m1.status, 'merged');
  assert.equal(m2.status, 'merged');
  assert.equal(m2.fast_forward, false, 'second parallel job produces a conductor 2-parent merge commit');

  const jobsById = new Map([
    ['job-p1', { job_id: 'job-p1', status: 'completed', write: true, verification_status: 'verified', intent_id: 'I1', scope: ['src/a.txt'], cwd: unitRepo }],
    ['job-p2', { job_id: 'job-p2', status: 'completed', write: true, verification_status: 'verified', intent_id: 'I1', scope: ['src/b.txt'], cwd: unitRepo }],
  ]);
  const commitAttribution = {
    [shaP1]: { job_id: 'job-p1', intent_id: 'I1' },
    [shaP2]: { job_id: 'job-p2', intent_id: 'I1' },
  };
  const auditOk = await auditIntentCommits(unitRepo, 'main', ensured.branch, { jobsById, commitAttribution, allowedIntents: ['I1'] });
  assert.equal(auditOk.ok, true, `legitimate conductor merge commit must pass audit, got: ${JSON.stringify(auditOk)}`);

  // If job-p2 is unverified, conductor merge commit + job-p2 commit must BOTH be caught
  jobsById.get('job-p2').verification_status = 'unreviewed';
  const auditFailUnrev = await auditIntentCommits(unitRepo, 'main', ensured.branch, { jobsById, commitAttribution, allowedIntents: ['I1'] });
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
  const auditForged = await auditIntentCommits(unitRepo, 'main', 'intent/cccc3333/I9', { jobsById, commitAttribution, allowedIntents: ['I1'] });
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
    commitAttribution: { [jobA.job.worktree_commit]: { job_id: jobA.jobId, intent_id: 'I1' } },
    allowedIntents: ['I1'],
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

test('45244b absolute required writes follow the scope into the job slot', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('required-slot');
  const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abc12345-required', log: [] });
  const report = path.join(repo, 'src', 'report.md');
  harness.pendingHandlers.push(async () => {});
  const started = await harness.tools.get('codex_run').execute({
    write: true, cwd: repo, task: '写入 src/report.md', scope: [report], required_writes: [report], acceptance: ['正文齐全'],
  }, harness.exec);
  const job = harness.jobs.get(started.job_id);
  assert.ok(job.context.routing.worktree_job_id);
  assert.deepEqual(job.context.routing.required_writes, [path.join(job.context.routing.worktree_path, 'src', 'report.md')]);
});

for (const perJob of [true, false]) {
  test(`delivery #10: explicit ignored inputs are independent for perJob=${perJob}`, async () => {
    const { repo, stateDir, wtRoot } = createTempRepo(`ignored-copy-${perJob}`, { '.gitignore': '*.tmp\n' });
    const source = path.join(repo, 'src/旧稿.tmp');
    writeFileSync(source, 'owner');
    const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abc12345-copy', log: [], perJob });
    let seen;
    harness.pendingHandlers.push(async ({ job, cwd }) => {
      const draft = path.join(cwd, 'src/旧稿.tmp');
      seen = readFileSync(draft, 'utf8');
      writeFileSync(draft, 'revision');
      job.worktree_delivery_paths = [];
      job.worktree_head = git(cwd, 'rev-parse', 'HEAD').trim();
      job.status = job.execution_status = 'completed';
    });
    const started = await harness.tools.get('codex_run').execute({
      write: true, cwd: repo, task: '读取 src/旧稿.tmp 再修订', scope: ['src'], acceptance: ['保留原件'],
    }, harness.exec);
    await harness.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, harness.exec);
    assert.equal(seen, 'owner');
    assert.equal(readFileSync(source, 'utf8'), 'owner');
  });
}

async function checkLegacyHistory(variant) {
  const { repo, stateDir, wtRoot } = createTempRepo(`legacy-dirty-${variant}`);
  const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcde123-history', log: [userEvent('整理资料')] });
  await harness.tools.get('codex_intent').execute({ action: 'open', quote: '整理资料', tag: '整理' }, harness.exec);
  writeFileSync(path.join(repo, 'src/.gitignore'), '*.dat\n');
  writeFileSync(path.join(repo, 'src/input.dat'), 'old input');
  harness.pendingHandlers.push(({ job, cwd, commit }) => {
    linkSync(path.join(repo, 'src/input.dat'), path.join(cwd, 'src/input.dat'));
    writeFileSync(path.join(cwd, 'src/report.txt'), 'job result');
    job.worktree_commit = commit();
    writeFileSync(path.join(cwd, 'src/pending.txt'), 'pending');
    job.status = job.execution_status = 'completed';
  });
  const started = await harness.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task: '整理资料到 src/report.txt', scope: ['src'], acceptance: ['生成报告'],
  }, harness.exec);
  await harness.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, harness.exec);
  const registry = harness.readJobWorktrees();
  const [slot] = Object.values(registry.slots);
  assert.equal(slot.retained_reason, 'job_dirty');
  assert.equal(git(repo, 'show', `${slot.branch}:src/input.dat`), 'old input');
  delete slot.input_isolation_version;
  if (variant === 'missing') delete slot.copy_paths;
  else slot.copy_paths = [];
  delete slot.copy_baselines;
  delete slot.worktree_head;
  if (variant === 'merge_error' || variant === 'in_use') {
    slot.status = variant;
    slot.retained_reason = variant === 'merge_error' ? 'merge_error' : '';
  }
  const originalCommit = slot.commit;
  if (variant === 'in_use') slot.commit = null;
  writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify(registry));
  rmSync(path.join(slot.path, 'src/pending.txt'));
  let active = harness;
  if (variant === 'in_use') {
    harness.dispose();
    active = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcde123-history', log: [userEvent('整理资料')] });
    active.jobs.set(started.job_id, harness.jobs.get(started.job_id));
  }
  const reconcile = () => active.tools.get('codex_worktree').execute({ action: 'status', repo }, active.exec);
  if (variant === 'retryBlockedMerges') {
    await active.runAndCompleteWrite({ intent_id: 'I1', task: '修改 src/b.txt', scope: ['src/b.txt'] },
      ({ cwd }) => writeFileSync(path.join(cwd, 'src/b.txt'), 'other job'));
    assert.equal(git(repo, 'show', `${slot.intent_branch}:src/b.txt`), 'other job');
  } else {
    await reconcile();
  }
  assert.equal(git(repo, 'ls-tree', '--name-only', slot.intent_branch, 'src/input.dat'), '');
  const head = git(repo, 'rev-parse', slot.intent_branch).trim();
  if (variant !== 'retryBlockedMerges') assert.equal(head, slot.base);
  await reconcile();
  assert.equal(git(repo, 'rev-parse', slot.intent_branch).trim(), head);
  assert.equal(git(repo, 'rev-parse', slot.branch).trim(), originalCommit);
  assert.equal(git(repo, 'show', `${slot.branch}:src/report.txt`), 'job result');
  const held = Object.values(active.readJobWorktrees().slots).find(item => item.slot_id === slot.slot_id);
  assert.equal(held.status, 'merge_blocked');
  assert.equal(held.retained_reason, 'legacy_inputs_unverified');
  assert.ok(Object.values(active.readMergeHealth().entries).some(entry =>
    entry.slot_id === slot.slot_id && entry.reason === held.retained_reason));
  await assert.rejects(active.tools.get('codex_run').execute({
    write: true, cwd: slot.path, intent_id: 'I1', task: '继续整理资料到 src/report.txt', scope: ['src'], acceptance: ['核对报告'],
  }, active.exec), /旧版.*人工复核/);
}

test('reconciliation keeps committed legacy inputs out of the intent after job_dirty clears', () => checkLegacyHistory('missing'));
for (const variant of ['empty copy_paths', 'merge_error', 'in_use', 'retryBlockedMerges']) {
  test(`unversioned slot cannot merge via ${variant}`, () => checkLegacyHistory(variant));
}

test('a versioned job with no inputs merges and recycles', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('no-inputs');
  const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcde124-empty', log: [userEvent('整理资料')] });
  await harness.tools.get('codex_intent').execute({ action: 'open', quote: '整理资料', tag: '整理' }, harness.exec);
  let dispatched;
  await harness.runAndCompleteWrite({ intent_id: 'I1', task: '修改 src/a.txt', scope: ['src/a.txt'] }, ({ cwd }) => {
    [dispatched] = Object.values(harness.readJobWorktrees().slots);
    writeFileSync(path.join(cwd, 'src/a.txt'), 'result');
  });
  assert.deepEqual(dispatched.copy_paths, []);
  assert.equal(dispatched.input_isolation_version, 1);
  assert.equal(git(repo, 'show', `${dispatched.intent_branch}:src/a.txt`), 'result');
  assert.equal(Object.values(harness.readJobWorktrees().slots)[0].status, 'idle');
});

// 升级前派出的写单：槽位没有 input_isolation_version，作业还在跑。finish() 让它提交并结束。
async function legacySlotFixture(name) {
  const { repo, stateDir, wtRoot } = createTempRepo(name);
  const open = () => createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcde126-release', log: [userEvent('整理资料')] });
  const harness = open();
  await harness.tools.get('codex_intent').execute({ action: 'open', quote: '整理资料', tag: '整理' }, harness.exec);
  const started = await harness.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task: '整理资料到 src/report.txt', scope: ['src'], acceptance: ['生成报告'],
  }, harness.exec);
  const registry = harness.readJobWorktrees();
  const [slot] = Object.values(registry.slots);
  delete slot.input_isolation_version;
  writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify(registry));
  const job = harness.jobs.get(started.job_id);
  const reconcile = (h = harness) => h.tools.get('codex_worktree').execute({ action: 'status', repo }, h.exec);
  const record = (h = harness) => Object.values(h.readJobWorktrees().slots).find(item => item.slot_id === slot.slot_id);
  const finish = async () => {
    writeFileSync(path.join(slot.path, 'src/report.txt'), 'job result');
    job.worktree_commit = commitAll(slot.path, `${job.job_id}: report`);
    job.status = job.execution_status = 'completed';
    await harness.tools.get('codex_status').execute({ job_id: job.job_id, wait_seconds: 0 }, harness.exec);
    assert.equal(record().status, 'merge_blocked');
    assert.equal(record().retained_reason, 'legacy_inputs_unverified');
    return job.worktree_commit;
  };
  return { repo, harness, open, slot, job, reconcile, record, finish };
}

test('operator release: git worktree remove frees a legacy slot, keeps its job branch and is not undone by the orphan scan', async () => {
  const { repo, harness, open, slot, job, reconcile, record, finish } = await legacySlotFixture('release-legacy');
  const jobTip = await finish();
  const intentHead = git(repo, 'rev-parse', slot.intent_branch).trim();
  git(repo, 'worktree', 'remove', '--force', slot.path);

  await reconcile();
  assert.equal(record(), undefined, 'the slot record is released');
  assert.equal(git(repo, 'rev-parse', slot.branch).trim(), jobTip, 'the job branch is kept');
  assert.equal(git(repo, 'rev-parse', slot.intent_branch).trim(), intentHead, 'the job branch is not merged');
  assert.ok(!Object.values(harness.readMergeHealth().entries).some(entry => entry.slot_id === slot.slot_id));

  // 正常新作业照常并回、回收，并且可以重建同一个槽位。
  await harness.runAndCompleteWrite({ intent_id: 'I1', task: '修改 src/b.txt', scope: ['src/b.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src/b.txt'), 'other job'));
  assert.equal(git(repo, 'show', `${slot.intent_branch}:src/b.txt`), 'other job');
  assert.deepEqual(Object.values(harness.readJobWorktrees().slots).map(item => item.status), ['idle']);

  // 新实例启动时带孤儿扫描的对账不会把它登记回来。
  harness.dispose();
  const next = open();
  next.jobs.set(job.job_id, job);
  await reconcile(next);
  assert.ok(!Object.values(next.readJobWorktrees().slots).some(item => item.branch === slot.branch || item.job_id === job.job_id));
  assert.equal(git(repo, 'rev-parse', slot.branch).trim(), jobTip);
  assert.equal(git(repo, 'ls-tree', '--name-only', slot.intent_branch, 'src/report.txt'), '');
});

test('operator release: the junction skeleton git leaves behind on Windows still releases the slot and is not touched', async () => {
  const { repo, slot, reconcile, record, finish } = await legacySlotFixture('release-junctions');
  const jobTip = await finish();
  // 旧版槽位里有指向主仓未入库目录的联接；`git worktree remove --force` 在 Windows 上删不掉它们，只留下联接骨架。
  const original = path.join(path.dirname(repo), 'original');
  mkdirSync(original);
  writeFileSync(path.join(original, 'keep.txt'), 'only copy');
  mkdirSync(path.join(slot.path, 'work'));
  nodeFs.symlinkSync(original, path.join(slot.path, 'work', 'isolated'), 'junction');
  git(repo, 'worktree', 'remove', '--force', slot.path);

  await reconcile();
  assert.equal(record(), undefined, 'the slot record is released');
  assert.equal(readFileSync(path.join(original, 'keep.txt'), 'utf8'), 'only copy', 'the junction target is untouched');
  if (existsSync(slot.path)) assert.equal(lstatSync(path.join(slot.path, 'work', 'isolated')).isSymbolicLink(), true);
  assert.equal(git(repo, 'rev-parse', slot.branch).trim(), jobTip);
});

test('operator release: a slot that lost .git and its git registration but still holds files is not released', async () => {
  const { repo, slot, reconcile, record, finish } = await legacySlotFixture('release-files-left');
  const jobTip = await finish();
  const gitdir = readFileSync(path.join(slot.path, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim();
  rmSync(path.join(slot.path, '.git'));
  rmSync(gitdir, { recursive: true, force: true });
  assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /_j/);
  await reconcile();
  await reconcile();
  assert.equal(record().retained_reason, 'legacy_inputs_unverified');
  assert.equal(readFileSync(path.join(slot.path, 'src/report.txt'), 'utf8'), 'job result');
  assert.equal(git(repo, 'rev-parse', slot.branch).trim(), jobTip);
});

test('operator release: a running in_use slot whose worktree vanished is not released', async () => {
  const { repo, slot, reconcile, record } = await legacySlotFixture('release-in-use');
  git(repo, 'worktree', 'remove', '--force', slot.path);
  await reconcile();
  await reconcile();
  assert.equal(record().status, 'in_use');
  assert.equal(record().job_id, slot.job_id);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${slot.branch}`), true);
});

test('operator release: a retained slot whose directory was only deleted stays registered', async () => {
  const { repo, slot, reconcile, record, finish } = await legacySlotFixture('release-rm-only');
  const jobTip = await finish();
  rmSync(slot.path, { recursive: true, force: true });
  await reconcile();
  await reconcile();
  assert.equal(record().status, 'merge_blocked');
  assert.equal(record().retained_reason, 'legacy_inputs_unverified');
  assert.equal(git(repo, 'rev-parse', slot.branch).trim(), jobTip);
});

// 人工释放只放行确定性的拒绝。暂时性阻塞由对账（C）重试并回，worktree 被移除后也不能把记录删掉，否则作业悄悄漏交付。
for (const [status, reason, released] of [
  ['merge_blocked', 'ref_update_failed', false],
  ['merge_blocked', 'conv_writer_running', false],
  ['merge_error', 'commit_mismatch', true],
]) {
  test(`operator release: git worktree remove on a ${status}/${reason} slot ${released ? 'releases it' : 'keeps retrying the merge'}`, async () => {
    const { repo, stateDir, wtRoot } = createTempRepo(`release-${reason}`);
    const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcde128-transient', log: [userEvent('整理资料')] });
    await harness.tools.get('codex_intent').execute({ action: 'open', quote: '整理资料', tag: '整理' }, harness.exec);
    const started = await harness.tools.get('codex_run').execute({
      write: true, cwd: repo, intent_id: 'I1', task: '修改 src/a.txt', scope: ['src/a.txt'], acceptance: ['文件内容已改好'],
    }, harness.exec);
    const registry = harness.readJobWorktrees();
    const [key, slot] = Object.entries(registry.slots)[0];
    const job = harness.jobs.get(started.job_id);
    writeFileSync(path.join(slot.path, 'src/a.txt'), 'result');
    job.worktree_commit = commitAll(slot.path, `${job.job_id}: edit`);
    registry.slots[key] = { ...slot, status, retained_reason: reason, merge_status: 'blocked', commit: job.worktree_commit };
    writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify(registry));
    const reconcile = () => harness.tools.get('codex_worktree').execute({ action: 'status', repo }, harness.exec);
    const record = () => Object.values(harness.readJobWorktrees().slots).find(item => item.slot_id === slot.slot_id);
    const warned = () => Object.values(harness.readMergeHealth().entries).some(entry => entry.slot_id === slot.slot_id);
    const intentHead = git(repo, 'rev-parse', slot.intent_branch).trim();

    // 作业还在跑时对账只登记警示、不重试。
    await reconcile();
    assert.equal(record().retained_reason, reason);
    assert.equal(warned(), true, 'the blocked slot is shown to the session');

    // 目的分支被锁住，重试并回仍会暂时失败。
    const lock = `${path.join(repo, '.git', 'refs', 'heads', ...slot.intent_branch.split('/'))}.lock`;
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, '');
    job.status = job.execution_status = 'completed';
    git(repo, 'worktree', 'remove', '--force', slot.path);
    await reconcile();
    assert.equal(git(repo, 'rev-parse', slot.branch).trim(), job.worktree_commit, 'the job branch is kept');
    if (released) {
      assert.equal(record(), undefined, 'a deterministic refusal is released');
      assert.equal(warned(), false);
      rmSync(lock);
      await reconcile();
      assert.equal(git(repo, 'rev-parse', slot.intent_branch).trim(), intentHead, 'a released slot is never merged');
      return;
    }
    assert.equal(record()?.status, 'merge_blocked', 'a transient block keeps its slot record');
    assert.equal(warned(), true, 'the warning stays visible');

    rmSync(lock);
    await reconcile();
    assert.equal(git(repo, 'show', `${slot.intent_branch}:src/a.txt`), 'result', 'the retry delivers the job');
  });
}

async function twoIntentJobs(name, secondFile) {
  const { repo } = createTempRepo(name);
  const conv = await openWorktree({ repo, owner: 'session-dddd4444-0', maxUntracked: 10 });
  const ensured = await ensureIntentBranch({ repo, convBranch: conv.branch, intentId: 'I1', baseBranch: 'main' });
  const slot1 = await acquireJobWorktree({ repo, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/dddd4444/j1', existingSlots: [] });
  const slot2 = await acquireJobWorktree({ repo, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/dddd4444/j2', existingSlots: [slot1] });
  writeFileSync(path.join(slot1.path, 'src', 'shared.txt'), 'from-j1\n');
  commitAll(slot1.path, 'j1');
  writeFileSync(path.join(slot2.path, 'src', secondFile), 'from-j2\n');
  commitAll(slot2.path, 'j2');
  const merge = (slot, extra = {}) => mergeJobToIntent({
    repo, intentBranch: ensured.branch, jobPath: slot.path, jobBranch: slot.branch, jobId: slot.branch, jobBase: slot.base,
    scope: ['src'], ...extra,
  });
  return { repo, intentBranch: ensured.branch, slot1, slot2, merge };
}

test('a merge stops before starting the conflict merge in the job worktree once aborted', async () => {
  const { slot1, slot2, merge } = await twoIntentJobs('abort-before-no-commit', 'shared.txt');
  assert.equal((await merge(slot1)).status, 'merged');
  // 第一次检查（动目的分支前）放行，之后中止：模拟卸载发生在试合并期间。
  let calls = 0;
  const signal = { throwIfAborted() { if (++calls > 1) throw new DOMException('aborted', 'AbortError'); } };
  await assert.rejects(merge(slot2, { signal }), { name: 'AbortError' });
  assert.equal(gitOk(slot2.path, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'), false, 'no half-started merge is left in the job worktree');
});

for (const kind of ['fast-forward', 'merge commit']) {
  test(`a busy intent ref update is not retried after abort (${kind})`, async () => {
    const { repo, intentBranch, slot1, slot2, merge } = await twoIntentJobs(`abort-busy-ref-${kind.replace(' ', '-')}`, 'b.txt');
    if (kind === 'merge commit') assert.equal((await merge(slot1)).status, 'merged');
    const target = kind === 'merge commit' ? slot2 : slot1;
    const before = git(repo, 'rev-parse', intentBranch).trim();
    // 第一次更新 ref 报“忙”，之后成功；中止信号在第一次失败后生效。
    const marker = path.join(repo, 'busy-once').replaceAll('\\', '/');
    writeFileSync(path.join(repo, '.git', 'hooks', 'reference-transaction'),
      `#!/bin/sh\n[ "$1" = prepared ] || exit 0\n[ -e "${marker}" ] && exit 0\n: > "${marker}"\necho "Device or resource busy" >&2\nexit 1\n`,
      { mode: 0o755 });
    const signal = { throwIfAborted() { if (existsSync(marker)) throw new DOMException('aborted', 'AbortError'); } };
    await assert.rejects(merge(target, { signal }), { name: 'AbortError' });
    assert.equal(existsSync(marker), true, 'the ref update was attempted once');
    assert.equal(git(repo, 'rev-parse', intentBranch).trim(), before, 'the aborted merge must not move the intent branch');
  });
}

// 卸载后的旧实例：已经在路上的 codex_status 不再结算，也不报“并回出错”；槽位留给新实例。
async function completedJobOnOldInstance(name) {
  const { repo, stateDir, wtRoot } = createTempRepo(name);
  const open = () => createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcde127-unload', log: [userEvent('整理资料')] });
  const old = open();
  await old.tools.get('codex_intent').execute({ action: 'open', quote: '整理资料', tag: '整理' }, old.exec);
  const started = await old.tools.get('codex_run').execute({
    write: true, cwd: repo, intent_id: 'I1', task: '修改 src/a.txt', scope: ['src/a.txt'], acceptance: ['文件内容已改好'],
  }, old.exec);
  const [slot] = Object.values(old.readJobWorktrees().slots);
  const job = old.jobs.get(started.job_id);
  writeFileSync(path.join(slot.path, 'src/a.txt'), 'result');
  job.worktree_commit = commitAll(slot.path, `${job.job_id}: edit`);
  job.status = job.execution_status = 'completed';
  const status = () => old.tools.get('codex_status').execute({ job_id: job.job_id, wait_seconds: 0 }, old.exec);
  const takeOver = async () => {
    const next = open();
    next.jobs.set(job.job_id, job);
    await next.tools.get('codex_worktree').execute({ action: 'status', repo }, next.exec);
    assert.equal(git(repo, 'show', `${slot.intent_branch}:src/a.txt`), 'result', 'the next instance settles the job');
  };
  return { repo, old, slot, job, status, takeOver };
}

test('a disposed instance leaves settlement to the next instance instead of reporting a merge error', async () => {
  const { repo, old, slot, status, takeOver } = await completedJobOnOldInstance('disposed-settle');
  const before = old.readJobWorktrees();
  old.dispose();
  const receipt = JSON.stringify(await status());
  assert.doesNotMatch(receipt, /并回[^"]*出错/);
  assert.match(receipt, /插件实例已卸载[^"]*由新实例结算/);
  assert.equal(git(repo, 'rev-parse', slot.intent_branch).trim(), slot.base);
  assert.deepEqual(old.readJobWorktrees(), before, 'the disposed instance leaves the slot record alone');
  await takeOver();
});

test('a merge already under way stops before moving the intent branch once its instance is disposed', async context => {
  const { repo, old, slot, status, takeOver } = await completedJobOnOldInstance('disposed-mid-merge');
  let disposedInMerge = false;
  configureRawFs({ fs: {
    ...nodeFs,
    existsSync(file) {
      if (!disposedInMerge && new Error().stack.includes('mergeJobToIntent')) {
        disposedInMerge = true;
        old.dispose();
      }
      return existsSync(file);
    },
  } });
  context.after(() => configureRawFs(null));
  await status();
  configureRawFs(null);
  assert.equal(disposedInMerge, true, 'the instance was disposed inside mergeJobToIntent');
  assert.equal(git(repo, 'rev-parse', slot.intent_branch).trim(), slot.base, 'the disposed instance must not move the intent branch');
  await takeOver();
});

for (const change of ['dispose', 'owner', 'status', 'job_id']) {
  test(`verification recycle drops stale writes after ${change}`, async context => {
    const { repo, stateDir, wtRoot } = createTempRepo(`reload-${change}`);
    const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcde125-reload', log: [] });
    const started = await harness.tools.get('codex_run').execute({
      write: true, cwd: repo, task: '核对 src/a.txt', scope: ['src'], acceptance: ['核对文件'],
    }, harness.exec);
    const registry = harness.readJobWorktrees();
    const [slot] = Object.values(registry.slots);
    const job = harness.jobs.get(started.job_id);
    job.status = job.execution_status = 'completed';
    Object.assign(slot, { status: 'verifying', verify_job_ids: [job.job_id], commit: slot.base });
    const save = () => writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify(registry));
    save();
    writeFileSync(path.join(repo, '.git/info/exclude'), '*.bin\n');
    for (let index = 0; index < 110; index++) {
      const original = path.join(repo, `${index}.bin`);
      writeFileSync(original, 'ignore');
      linkSync(original, path.join(slot.path, `${index}.bin`));
    }
    let scheduled = false;
    let changed = false;
    configureRawFs({ fs: {
      ...nodeFs,
      lstatSync(file, options) {
        if (!scheduled && options?.bigint && String(file).endsWith('.bin')) {
          scheduled = true;
          setImmediate(() => {
            if (change === 'dispose') {
              harness.dispose();
              Object.assign(slot, { status: 'in_use', owner: 'new-owner', job_id: 'j-new', verify_job_ids: [] });
            } else {
              slot[change] = { owner: 'new-owner', status: 'in_use', job_id: 'j-new' }[change];
            }
            save();
            changed = true;
          });
        }
        return lstatSync(file, options);
      },
    } });
    context.after(() => configureRawFs(null));
    await harness.tools.get('codex_worktree').execute({ action: 'status', repo }, harness.exec);
    assert.equal(changed, true);
    const [current] = Object.values(harness.readJobWorktrees().slots);
    assert.deepEqual([current.status, current.owner, current.job_id], [slot.status, slot.owner, slot.job_id]);
    if (change === 'dispose') assert.equal(git(slot.path, 'branch', '--show-current').trim(), slot.branch);
  });
}

test('intent dispatch isolates fresh inputs, commits only edits and recycles the slot', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('legacy-input-handoff');
  const inputs = ['src/edit.dat', 'src/read.dat', 'src/replace.dat'];
  writeFileSync(path.join(repo, 'src/.gitignore'), '*.dat\n');
  for (const rel of inputs) writeFileSync(path.join(repo, rel), 'old');
  const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcdef02-input', log: [userEvent('修订资料')] });
  await harness.tools.get('codex_intent').execute({ action: 'open', quote: '修订资料', tag: '修订' }, harness.exec);
  const dispatch = async (cwd, task, scope) => {
    const started = await harness.tools.get('codex_run').execute({
      write: true, cwd, intent_id: 'I1', task, scope, acceptance: ['不改动原件'],
    }, harness.exec);
    await harness.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, harness.exec);
    return Object.values(harness.readJobWorktrees().slots).find(slot => slot.path === harness.jobs.get(started.job_id).cwd);
  };
  const id = file => lstatSync(file, { bigint: true }).ino;
  let intentBranch;
  harness.pendingHandlers.push(({ job, cwd }) => {
    intentBranch = job.context.routing.worktree_intent_branch;
    assert.deepEqual(job.context.routing.worktree_copy_paths, inputs);
    for (const rel of inputs) {
      assert.notEqual(id(path.join(repo, rel)), id(path.join(cwd, rel)));
      assert.equal(readFileSync(path.join(cwd, rel), 'utf8'), 'old');
    }
    const result = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', `
import json, sys, time
from pathlib import Path
import codex_runner as runner
job = json.load(sys.stdin)
root = Path(job["cwd"])
baseline = runner.worktree_commit_baseline(str(root), job["context"])
before = runner.snapshot(str(root), scope=job["scope_paths"])
delivery = {"inputs": runner.worktree_inputs(root, job["context"]["routing"], baseline[1]), "patches": {}, "commands": []}
(root / "src/edit.dat").write_bytes(b"new")
(root / "temp").write_bytes(b"old")
(root / "temp").replace(root / "src/replace.dat")
delivery["commands"].append((0, time.time_ns(), "script", "edit src/edit.dat src/replace.dat", {}))
result = runner.files_changed(str(root), before, [], scope=job["scope_paths"], delivery=delivery)
result.update(cwd=job["cwd"], scope_paths=job["scope_paths"], worktree_delivery_paths=delivery["created"])
runner.commit_worktree(job["context"], runner.HOME / job["job_id"], result, baseline=baseline, delivery=delivery)
print(json.dumps(result))
`], { cwd: new URL('./runner/', import.meta.url), input: JSON.stringify(job), encoding: 'utf8', windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', CODEX_RUNNER_HOME: stateDir } });
    Object.assign(job, JSON.parse(result));
    assert.ok(job.worktree_commit, job.worktree_commit_error);
    assert.deepEqual(job.worktree_preserved_untracked, ['src/read.dat']);
    job.status = job.execution_status = 'completed';
  });
  const settled = await dispatch(repo, '读取 src/read.dat、src/edit.dat、src/replace.dat 后修订资料', inputs.filter(rel => rel !== 'src/read.dat'));
  assert.equal(settled.status, 'idle', settled.retained_reason);
  assert.equal(settled.merge_status, 'merged');
  assert.equal(git(repo, 'show', `${intentBranch}:src/edit.dat`), 'new');
  assert.equal(git(repo, 'show', `${intentBranch}:src/replace.dat`), 'old');
  assert.equal(git(repo, 'ls-tree', '--name-only', intentBranch, 'src/read.dat'), '');
  assert.equal(existsSync(path.join(settled.path, 'src/read.dat')), false);
  for (const rel of inputs) assert.equal(readFileSync(path.join(repo, rel), 'utf8'), 'old');
});

test('delivery recycles an unchanged private input when only the runner lists it as untracked', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('input-views', { '.gitignore': '*.tmp\n' });
  const rel = 'src/input.tmp';
  const source = path.join(repo, rel);
  writeFileSync(source, 'original');
  const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-abcdef01-input', log: [] });
  harness.pendingHandlers.push(async ({ job, cwd }) => {
    assert.deepEqual(job.context.routing.worktree_copy_paths, [rel]);
    assert.equal(readFileSync(path.join(cwd, rel), 'utf8'), 'original');
    job.worktree_preserved_untracked = [rel];
    job.worktree_head = git(cwd, 'rev-parse', 'HEAD').trim();
    job.status = job.execution_status = 'completed';
  });
  const started = await harness.tools.get('codex_run').execute({
    write: true, cwd: repo, task: '读取 src/input.tmp', scope: ['src'], acceptance: ['保留原件'],
  }, harness.exec);
  await harness.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, harness.exec);
  const [slot] = Object.values(harness.readJobWorktrees().slots);
  assert.equal(slot.status, 'idle', slot.retained_reason);
  assert.equal(existsSync(path.join(slot.path, rel)), false);
  assert.equal(readFileSync(source, 'utf8'), 'original');
});

for (const variant of ['intent', 'empty', 'conversation', 'late']) {
  test(`delivery #14: preserve previous untracked files through ${variant} settlement`, async () => {
    const { repo, stateDir, wtRoot } = createTempRepo(`preserved-${variant}`);
    const sessionId = 'session-77778888-ownership';
    const intent = variant !== 'conversation';
    const harness = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log: intent ? [userEvent('修订文件')] : [] });
    if (intent) await harness.tools.get('codex_intent').execute({ action: 'open', quote: '修订文件', tag: '修订' }, harness.exec);
    let slotPath;
    harness.pendingHandlers.push(async ({ job, cwd }) => {
      slotPath = cwd;
      job.worktree_preserved_untracked = Array.from({ length: variant === 'intent' ? 1354 : 1 },
        (_, index) => `src/old-${index}.txt`);
      for (const file of job.worktree_preserved_untracked) writeFileSync(path.join(cwd, file), 'owner');
      if (variant !== 'empty') {
        writeFileSync(path.join(cwd, 'src/a.txt'), 'delivered\n');
        git(cwd, 'commit', '-qm', `${job.job_id}: edit`, '--', 'src/a.txt');
        job.worktree_commit = git(cwd, 'rev-parse', 'HEAD').trim();
      }
      if (variant === 'late') writeFileSync(path.join(cwd, 'src/late.txt'), 'unknown');
      job.worktree_head = git(cwd, 'rev-parse', 'HEAD').trim();
      job.worktree_delivery_paths = [];
      job.status = job.execution_status = 'completed';
    });
    const started = await harness.tools.get('codex_run').execute({
      write: true, cwd: repo, ...(intent ? { intent_id: 'I1' } : {}),
      task: '修订 src/a.txt', scope: ['src/a.txt'], acceptance: ['修订生效'],
    }, harness.exec);
    const receipt = await harness.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, harness.exec);
    assert.equal(receipt.worktree_preserved_untracked, undefined, 'keep the full baseline out of the model receipt');
    assert.equal(receipt.worktree_delivery_paths, undefined);
    const slot = Object.values(harness.readJobWorktrees().slots).find(item => item.job_id === started.job_id);
    assert.equal(readFileSync(path.join(slotPath, 'src/old-0.txt'), 'utf8'), 'owner');
    if (variant === 'late') {
      assert.equal(slot.retained_reason, 'job_dirty');
      assert.deepEqual(slot.conflict_files, ['src/late.txt']);
      return;
    }
    assert.equal(slot.merge_status, variant === 'empty' ? 'nothing' : 'merged');
    assert.equal(slot.status, 'retained');
    assert.equal(slot.worktree_preserved_untracked.length, variant === 'intent' ? 1354 : 1);
    if (variant !== 'empty') {
      await harness.reviewJob(started.job_id);
      assert.equal(readFileSync(path.join(repo, 'src/a.txt'), 'utf8'), 'delivered\n');
      assert.equal(git(repo, 'ls-files', 'src/old-*'), '');
      assert.equal(readFileSync(path.join(slotPath, 'src/old-0.txt'), 'utf8'), 'owner');
    }
  });
}

test('intent-merge #6: legacy path without intent_id keeps conv/<tag> behavior unchanged, and computeIntentState tracks intentBranchAhead', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('case6-legacy');
  const sessionId = 'session-77778888-case6';
  const log = [];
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
    commitAttribution: { [sha]: { job_id: 'job-s1', intent_id: 'I1' } },
    allowedIntents: ['I1'],
  });
  assert.equal(mergedRes.status, 'merged');
  const snapAfter = await buildSessionIntents({ sessionId: 'session-99990000-0', stateDirectory: sd2, jobs: mockJobs, activeQuestions: [] });
  assert.equal(snapAfter.intents[0].state, 'done', 'once intent branch is merged & deleted, state must become done');
});

// ============================================================================
// 上线前审查 8 条必须修的回归反例测试（第 4 条在 runner/test_codex_runner.py）
// ============================================================================

test('must-fix #1: spoofed commit subject with verified job_id is rejected by trusted SHA attribution and worktree_commit mismatch blocks merge', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mustfix1-spoof-subject');
  const sessionId = 'session-1111aaaa-mf1';
  const log = [userEvent('做任务1，再做任务2，再做任务3')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做任务1', tag: '任务1' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做任务2', tag: '任务2' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做任务3', tag: '任务3' }, h.exec);

  // J1 on I1 is verified and merges cleanly into main.
  const jobVerified = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '更新 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-verified-by-j1\n');
  });
  await h.reviewJob(jobVerified.jobId, 'verified', 'J1 verified');

  // J2 on I2 spoofs its commit subject with J1's verified job_id! J2 itself remains unreviewed.
  let spoofedSha = '';
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-spoofed-unverified\n');
    spoofedSha = commit(`${jobVerified.jobId}: spoofed commit impersonating verified job`);
    job.worktree_commit = spoofedSha;
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const startedJ2 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I2',
    task: '修改 src/b.txt',
    scope: ['src/b.txt'],
    acceptance: ['改动生效'],
  }, h.exec);
  await h.tools.get('codex_status').execute({ job_id: startedJ2.job_id, wait_seconds: 0 }, h.exec);

  // Verify conductor persisted trusted SHA attribution pointing to J2 (NOT spoofed J1).
  const persistedRepos = Object.values(h.readIntentCommits().repos ?? {});
  const repoAttr = persistedRepos[0]?.commits ?? {};
  assert.equal(repoAttr[spoofedSha]?.job_id, startedJ2.job_id, 'conductor must persist trusted SHA -> real job_id attribution');
  assert.equal(repoAttr[spoofedSha]?.intent_id, 'I2');

  // Audit I2 directly: must NOT trust the spoofed subject claiming jobVerified.jobId!
  const jobsById = new Map([
    [jobVerified.jobId, { job_id: jobVerified.jobId, status: 'completed', write: true, verification_status: 'verified', intent_id: 'I1', scope: ['src/a.txt'], cwd: repo }],
    [startedJ2.job_id, { job_id: startedJ2.job_id, status: 'completed', write: true, verification_status: 'unreviewed', intent_id: 'I2', scope: ['src/b.txt'], cwd: repo }],
  ]);
  const auditRes = await auditIntentCommits(repo, 'main', 'intent/1111aaaa/I2', {
    jobsById,
    commitAttribution: repoAttr,
    allowedIntents: ['I2'],
  });
  assert.equal(auditRes.ok, false, 'auditIntentCommits must reject commit spoofing another verified job_id in subject');
  assert.equal(auditRes.reason, 'unverified_commits');
  assert.equal(auditRes.unverified[0]?.job_id, startedJ2.job_id);

  // Sub-case: jobTip != runner worktree_commit (or missing worktree_commit) must be refused and slot retained.
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    writeFileSync(path.join(cwd, 'src', 'allowed.txt'), 'unreported-self-commit\n');
    commit(`${job.job_id}: self commit without worktree_commit`);
    job.worktree_commit = undefined; // runner failed to report worktree_commit
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const startedJ3 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I3',
    task: '修改 src/allowed.txt',
    scope: ['src/allowed.txt'],
    acceptance: ['改动生效'],
  }, h.exec);
  await h.tools.get('codex_status').execute({ job_id: startedJ3.job_id, wait_seconds: 0 }, h.exec);

  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..refs/heads/intent/1111aaaa/I3').trim()), 0,
    'intent branch I3 must NOT accept commits when worktree_commit is missing/mismatched');
  const slotJ3 = Object.values(h.readJobWorktrees().slots).find((s) => s.job_id === startedJ3.job_id);
  assert.ok(slotJ3, 'slot must be retained on commit_mismatch');
  assert.equal(slotJ3.status, 'merge_error');
});

test('must-fix #2: mergeJobToIntent rejects git reset --hard HEAD~1 + new commit instead of silently overwriting prior intent commit', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mustfix2-reset-overwrite');
  const sessionId = 'session-2222bbbb-mf2';
  const log = [userEvent('实现功能X的两个步骤')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '实现功能X的两个步骤', tag: '功能X' }, h.exec);

  // J1 creates src/from-j1.txt and merges into intent/2222bbbb/I1 (commit C1).
  const job1 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '创建 src/from-j1.txt',
    scope: ['src/from-j1.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'from-j1.txt'), 'precious-j1-work\n');
  });
  const headAfterJ1 = git(repo, 'rev-parse', 'refs/heads/intent/2222bbbb/I1').trim();
  assert.equal(headAfterJ1, job1.job.worktree_commit);

  // J2 starts at jobBase == intentHead == C1, but executor runs `git reset --hard HEAD~1` and commits C2 (losing C1!).
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    git(cwd, 'reset', '--hard', 'HEAD~1');
    writeFileSync(path.join(cwd, 'src', 'from-j2.txt'), 'j2-after-reset\n');
    const c2 = commit(`${job.job_id}: commit after reset`);
    job.worktree_commit = c2;
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const startedJ2 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I1',
    task: '创建 src/from-j2.txt',
    scope: ['src/from-j2.txt'],
    acceptance: ['创建文件'],
  }, h.exec);
  await h.tools.get('codex_status').execute({ job_id: startedJ2.job_id, wait_seconds: 0 }, h.exec);

  // Intent branch MUST still point to C1 and retain src/from-j1.txt!
  assert.equal(git(repo, 'rev-parse', 'refs/heads/intent/2222bbbb/I1').trim(), headAfterJ1,
    'intent branch must NOT be overwritten by a rewritten history commit');
  assert.equal(git(repo, 'show', 'refs/heads/intent/2222bbbb/I1:src/from-j1.txt'), 'precious-j1-work\n');
  const slotJ2 = Object.values(h.readJobWorktrees().slots).find((s) => s.job_id === startedJ2.job_id);
  assert.ok(slotJ2, 'rewritten-history slot must be retained');
  assert.equal(slotJ2.status, 'merge_error');
});

test('must-fix #3: codex_intent relink rejects moving job with unmerged intent commits, and auditIntentCommits blocks relinked/dropped intent commits', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mustfix3-relink-bypass');
  const sessionId = 'session-3333cccc-mf3';
  const log = [userEvent('做目的A，也做目的B，后来取消目的B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的A', tag: '目的A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的B', tag: '目的B' }, h.exec);

  const initialMainHead = git(repo, 'rev-parse', 'main').trim();

  // J1 and J2 both merge commits into I1's intent branch; J2 is NOT verified!
  const job1 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '更新 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-j1\n');
  });
  const job2 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '更新 src/b.txt（未核验）',
    scope: ['src/b.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-unverified-from-j2\n');
  });

  // Attempting to relink J2 (whose commit is already merged into unmerged intent/3333cccc/I1) to I2 MUST fail!
  await assert.rejects(
    () => h.tools.get('codex_intent').execute({ action: 'relink', job_id: job2.jobId, intent_id: 'I2' }, h.exec),
    /已有提交.*并入.*尚未合并|拒绝改挂/,
    'relink must refuse moving a job whose commits are already on an unmerged intent branch',
  );

  // Defense-in-depth: even if session-intents.json is externally edited to relink J2 -> I2 and I2 is dropped,
  // verifying J1 MUST NOT let J2's commit into main!
  const intentsFile = path.join(stateDir, 'session-intents.json');
  const rawIntents = JSON.parse(readFileSync(intentsFile, 'utf8'));
  rawIntents[sessionId].job_links[job2.jobId] = 'I2';
  writeFileSync(intentsFile, JSON.stringify(rawIntents, null, 2));
  await h.tools.get('codex_intent').execute({ action: 'drop', intent_id: 'I2', quote: '后来取消目的B' }, h.exec);

  // Even if J2 were marked verified on dropped I2, auditIntentCommits must still reject J2's commit during I1 merge!
  await h.reviewJob(job2.jobId, 'verified', 'even if verified on dropped I2');
  const rev1 = await h.reviewJob(job1.jobId, 'verified', 'J1 verified');
  assert.match(rev1.next, /提交审计未通过|不在允许集合|已作废/);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'main must NOT advance when I1 branch contains commit from dropped/relinked I2');
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-initial\n');
});

test('must-fix #5: mergeIntentGate checks transitive depends_on (I3->I2->I1) and rejects dependency cycles', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mustfix5-transitive-deps');
  const sessionId = 'session-5555dddd-mf5';
  const log = [userEvent('先做底盘I1，再查文档I2，最后做上层I3')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '先做底盘I1', tag: '底盘I1' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '再查文档I2', tag: '查文档I2', depends_on: ['I1'] }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '最后做上层I3', tag: '上层I3', depends_on: ['I2'] }, h.exec);

  const initialMainHead = git(repo, 'rev-parse', 'main').trim();

  // I1 has an unverified write job (not merged to main).
  const jobI1 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '底盘改动 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-I1-unverified\n');
  });

  // I2 only has a completed read-only job (no intent branch of its own!).
  const roJobId = '20261206-180500-ro0002';
  h.jobs.set(roJobId, {
    job_id: roJobId,
    cwd: repo,
    scope: [],
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'verified',
    context: { owner: sessionId, write: false, intent_id: 'I2', task: 'read-only check', routing: { intent_id: 'I2' } },
  });

  // I3 has a verified write job.
  const jobI3 = await h.runAndCompleteWrite({
    intent_id: 'I3',
    task: '上层改动 src/b.txt',
    scope: ['src/b.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-from-I3\n');
  });

  // Verify I3 while transitive dep I1 is still unverified -> I3 MUST be blocked!
  const revI3 = await h.reviewJob(jobI3.jobId, 'verified', 'I3 verified');
  assert.match(revI3.next, /依赖的前置目的.*I1.*尚未并入主线/, `I3 must wait for transitive dep I1, got: ${revI3.next}`);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'main must NOT merge I3 while transitive dep I1 is unverified');
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-initial\n');

  // Cycle detection: introduce I1 -> I3 cycle in session-intents.json and attempt to verify I1 -> must reject!
  const intentsFile = path.join(stateDir, 'session-intents.json');
  const raw = JSON.parse(readFileSync(intentsFile, 'utf8'));
  raw[sessionId].intents.find((i) => i.id === 'I1').depends_on = ['I3'];
  writeFileSync(intentsFile, JSON.stringify(raw, null, 2));

  const revI1Cycle = await h.reviewJob(jobI1.jobId, 'verified', 'I1 verified under cycle');
  assert.match(revI1Cycle.next, /循环依赖/, `cyclic depends_on must be rejected with clear reason, got: ${revI1Cycle.next}`);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'main must NOT advance on cyclic depends_on');
});

function addReadOnlyHistory(h, count) {
  for (let n = 0; n < count; n++) {
    const job_id = `read-${n}`;
    h.jobs.set(job_id, { job_id, context: { owner: h.exec.agent.id, write: false }, status: 'completed',
      execution_status: 'completed', verification_status: 'verified' });
  }
}

test('plannerFallback off keeps the five-page merge window for ordinary jobs', async t => {
  const fixture = createTempRepo('ordinary-merge-window');
  const sessionId = 'session-9999aaaa-ordinary';
  const offsets = [];
  const h = createPluginHarness({ ...fixture, sessionId, log: [userEvent('修订说明')],
    onList({ argv }) {
      if (argv.includes('--owner') && argv[argv.indexOf('--limit') + 1] === '100') {
        offsets.push(Number(argv[argv.indexOf('--offset') + 1]));
      }
    } });
  t.after(h.dispose);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '修订说明', tag: '修订说明' }, h.exec);
  const delivery = await h.runAndCompleteWrite({ intent_id: 'I1', task: '修订说明 src/a.txt', scope: ['src/a.txt'] },
    ({ cwd }) => writeFileSync(path.join(cwd, 'src', 'a.txt'), '已修订\n'));
  addReadOnlyHistory(h, 500);
  await h.reviewJob(delivery.jobId);
  assert.ok(offsets.includes(400));
  assert.ok(!offsets.includes(500));
  assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), '已修订\n');
});

test('plannerFallback merge checks original refusal independently of verified descendants', async t => {
  const fixture = createTempRepo('refused-parent-merge');
  const log = [userEvent('修订说明')];
  const h = createPluginHarness({ ...fixture, sessionId: 'session-9999aaaa-refused', log });
  t.after(h.dispose);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '修订说明', tag: '修订说明' }, h.exec);
  const base = git(fixture.repo, 'rev-parse', 'main').trim();
  const replacement = await h.runAndCompleteWrite({ intent_id: 'I1', task: '修订说明 src/a.txt', scope: ['src/a.txt'] },
    ({ job, cwd }) => {
      const context = { ...job.context, task: '原任务' };
      addReadOnlyHistory(h, 499);
      h.jobs.set('J1', { job_id: 'J1', context, started_at: 1, finished_at: 2, status: 'failed', execution_status: 'failed',
        error_kind: 'model_refused', verification_status: 'unreviewed' });
      h.jobs.set('J2', { job_id: 'J2', context, started_at: 3, finished_at: 4, status: 'completed', execution_status: 'completed',
        parent_job_id: 'J1', verification_status: 'verified' });
      job.parent_job_id = 'J2';
      writeFileSync(path.join(cwd, 'src', 'a.txt'), '修订完成\n');
    });
  const review = await h.reviewJob(replacement.jobId);
  assert.match(review.next, /J1.*本人/);
  assert.equal(git(fixture.repo, 'rev-parse', 'main').trim(), base);
  const parent = h.jobs.get('J1');
  Object.assign(parent, { verification_status: 'accepted_deviations', verification: { time: Date.now() / 1000 + 1, reviewer: h.exec.agent.id } });
  await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  assert.equal(git(fixture.repo, 'rev-parse', 'main').trim(), base);
});

function baselineFailure(selection) {
  return {
    job_id: 'baseline-failed', execution_status: 'failed', status: 'failed',
    error_kind: 'missing_baseline', attempts: 0, report_status: 'missing',
    needs_manual_review: true, manual_review_reason: 'missing_baseline', worktree_commit_error: 'missing_baseline',
    context: { owner: 'session-6666eeee-baseline', write: true,
      routing: { intent_id: 'I1', worktree_job_id: 'j-25', worktree_selection: selection } },
  };
}

for (const [selection, outcome] of [['auto_switch', 'allows automatic reassignment'], ['pinned', 'blocks explicit in-place rework']]) {
  test(`missing_baseline: mergeIntentGate ${outcome}`, async t => {
    const fixture = createTempRepo(`baseline-${selection}`);
    const failure = baselineFailure(selection);
    const quote = '完成模块 A 的两份报告';
    const h = createPluginHarness({ ...fixture, sessionId: failure.context.owner, log: [userEvent(quote)] });
    t.after(h.dispose);
    await h.tools.get('codex_intent').execute({ action: 'open', quote, tag: '模块A' }, h.exec);
    const first = await h.runAndCompleteWrite({ intent_id: 'I1', task: quote, scope: ['src/a.txt'] }, ({ cwd }) => {
      writeFileSync(path.join(cwd, 'src/a.txt'), 'approved report\n');
    });
    failure.started_at = first.job.started_at + 1;
    h.jobs.set(failure.job_id, failure);
    const review = await h.reviewJob(first.jobId);
    const content = readFileSync(path.join(fixture.repo, 'src/a.txt'), 'utf8');
    if (selection === 'pinned') {
      assert.match(review.next, /不可续接的失败写入单.*baseline-failed/);
      assert.equal(content, 'a-initial\n');
    } else {
      assert.match(review.next, /自动合并回/);
      assert.equal(content, 'approved report\n');
    }
  });
}

test('missing_baseline: only a proven automatic start failure without output leaves the failed chain', () => {
  const failure = baselineFailure('auto');
  const failed = job => findUnsupersededFailedWriteJobs([job]);
  assert.deepEqual(failed(failure), []);
  assert.equal(computeIntentState({ id: 'I1' }, { jobs: [failure] }).state, 'queued');
  const issue = { status: 'blocked', reason: 'needs_manual_review' };
  assert.equal(computeIntentState({ id: 'I1' }, { jobs: [failure], mergeIssues: [issue] }).state, 'waiting_user');
  for (const other of [
    baselineFailure('pinned'), baselineFailure(undefined), { ...failure, attempts: 1 }, { ...failure, attempts: undefined },
    { ...failure, error_kind: 'worker_died' }, { ...failure, worktree_commit: 'abc' }, { ...failure, worktree_commits: ['abc'] },
    { ...failure, report_status: 'valid' }, { ...failure, report_status: 'invalid' }, { ...failure, files_changed_total: 1 },
  ]) assert.deepEqual(failed(other), [other]);
  const parent = { ...baselineFailure('pinned'), job_id: 'earlier', started_at: 1 };
  failure.context.routing.supersedes_job_id = parent.job_id;
  failure.started_at = 2;
  assert.deepEqual(findUnsupersededFailedWriteJobs([parent, failure]), [parent]);
});

test('missing_baseline: legacy jobs need a matching dispatch receipt and original arguments', () => {
  const job = baselineFailure(undefined);
  const log = [];
  const agents = new Map([[job.context.owner, { session: { log } }]]);
  const ctx = { get: name => name === 'agents' ? agents : undefined };
  const failed = () => findUnsupersededFailedWriteJobs([job], { ctx });
  const args = { write: true, task: '在 src 下生成第二份报告' };
  const call = { name: 'codex_run', callId: 'call-1', arguments: JSON.stringify(args) };
  const message = { toolCallId: 'other', content: [{ type: 'text', text: JSON.stringify({ job_id: job.job_id }) }] };
  log.push({ type: 'tool/call', data: call }, { type: 'tool/result', data: { message } });
  assert.deepEqual(failed(), [job]);
  message.toolCallId = call.callId;
  assert.deepEqual(failed(), []);
  call.arguments = { ...args, cwd: '/worktrees/_j/25' };
  assert.deepEqual(failed(), [job]);
  call.arguments = { ...args, cwd: '/repo' };
  message.content[0].text = JSON.stringify({ job_id: job.job_id, retained_warning: '已跳过保留槽位 /worktrees/_j/25' });
  assert.deepEqual(failed(), []);
  call.name = 'codex_run_batch';
  call.arguments = { jobs: [call.arguments, args] };
  message.content[0].text = JSON.stringify({ results: [{ index: 1, job_id: job.job_id }] });
  assert.deepEqual(failed(), []);
});

test('must-fix #6: mergeIntentGate blocks unsuperseded failed write job on current intent and unblocks after continuation passes or relink', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mustfix6-failed-write');
  const sessionId = 'session-6666eeee-mf6';
  const log = [userEvent('实现模块A，顺便预留模块B')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '实现模块A', tag: '模块A' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '预留模块B', tag: '模块B' }, h.exec);

  const initialMainHead = git(repo, 'rev-parse', 'main').trim();

  // J1 succeeds on I1 (merges into intent/6666eeee/I1).
  const job1 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '模块A 第一部分 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-part1\n');
  });

  // J2 on I1 fails with zero diff (so slot recycles cleanly to idle, no blocking slot remains).
  h.pendingHandlers.push(async ({ job }) => {
    job.status = 'failed';
    job.execution_status = 'failed';
  });
  const startedFail = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I1',
    task: '模块A 第二部分 src/b.txt',
    scope: ['src/b.txt'],
    acceptance: ['第二部分完成'],
  }, h.exec);
  await h.tools.get('codex_status').execute({ job_id: startedFail.job_id, wait_seconds: 0 }, h.exec);

  // Verify J1 -> I1 MUST NOT merge because J2 failed and has no passing continuation!
  const rev1 = await h.reviewJob(job1.jobId, 'verified', 'part1 verified');
  assert.match(rev1.next, /失败.*续接单替代/, `unsuperseded failed write must block merge, got: ${rev1.next}`);
  assert.match(rev1.next, /codex_continue/);
  assert.match(rev1.next, /relink/);
  assert.match(rev1.next, /drop/);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'half-finished I1 must NOT merge into main');
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-initial\n');

  // Unblock via relinking the failed (unmerged) job away to I2 -> relink succeeds and I1 can now merge!
  const relinked = await h.tools.get('codex_intent').execute({
    action: 'relink',
    job_id: startedFail.job_id,
    intent_id: 'I2',
  }, h.exec);
  assert.equal(relinked.intent_id, 'I2');

  const mergeAfterRelink = await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-part1\n',
    `I1 must merge once failed write job is relinked away: ${JSON.stringify(mergeAfterRelink)}`);

  // Also verify superseding a failed write job with a passing continuation unblocks merge on I2!
  const contJob = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '续接修复模块B src/b.txt',
    scope: ['src/b.txt'],
  }, ({ job, cwd }) => {
    job.parent_job_id = startedFail.job_id;
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-fixed-by-continuation\n');
  });
  const revCont = await h.reviewJob(contJob.jobId, 'verified', 'continuation fixed and verified');
  assert.match(revCont.next, /自动合并回/, `passing continuation must supersede failed parent and allow merge, got: ${revCont.next}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-fixed-by-continuation\n');
});

test('must-fix #7: orphan recovery restores intent_id/intent_branch and mergeSlotToTarget falls back or errors on conflict', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mustfix7-orphan-recovery');
  const sessionId = 'session-7777ffff-mf7';
  const log = [userEvent('做目的1，做目的2')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的1', tag: '目的1' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的2', tag: '目的2' }, h.exec);

  // 7a: Start write job J1 on I1 (keep it running with a commit prepared in slot).
  let j1Commit = '';
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-orphan-recovered\n');
    j1Commit = commit(`${job.job_id}: orphan test edit`);
  });
  const started1 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I1',
    task: '修改 src/a.txt',
    scope: ['src/a.txt'],
    acceptance: ['修改生效'],
  }, h.exec);
  const job1 = h.jobs.get(started1.job_id);
  const jwtFile = path.join(stateDir, 'job-worktrees.json');

  // Simulate orphan:runner_unavailable state (missing intent_id & intent_branch & job_id).
  const rawSlots1 = JSON.parse(readFileSync(jwtFile, 'utf8'));
  const slotKey1 = Object.keys(rawSlots1.slots)[0];
  rawSlots1.slots[slotKey1] = {
    ...rawSlots1.slots[slotKey1],
    status: 'retained',
    owner: `orphan-${rawSlots1.slots[slotKey1].slot_id}`,
    job_id: null,
    worktree_job_id: null,
    intent_id: null,
    intent_branch: null,
    retained_reason: 'orphan:runner_unavailable',
  };
  writeFileSync(jwtFile, JSON.stringify(rawSlots1, null, 2));

  // Reconcile while J1 is still running -> must recover in_use WITH intent_id & intent_branch!
  await h.tools.get('codex_worktree').execute({ action: 'status' }, h.exec);
  const recovered1 = h.readJobWorktrees().slots[slotKey1];
  assert.equal(recovered1.status, 'in_use');
  assert.equal(recovered1.intent_id, 'I1', 'orphan recovery must restore intent_id');
  assert.equal(recovered1.intent_branch, 'intent/7777ffff/I1', 'orphan recovery must restore intent_branch');

  // Complete J1 and settle -> must merge into intent/7777ffff/I1, NOT conv/7777ffff!
  job1.worktree_commit = j1Commit;
  job1.status = 'completed';
  job1.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: started1.job_id, wait_seconds: 0 }, h.exec);
  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..refs/heads/intent/7777ffff/I1').trim()), 1,
    'recovered write job must merge into intent branch');
  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..refs/heads/conv/7777ffff').trim()), 0,
    'recovered intent write job must NOT leak into conv/<tag>');

  // 7b: mergeSlotToTarget fallback when slot.intent_branch is empty (uses job.context.routing.worktree_intent_branch)
  let j2Commit = '';
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-fallback-intent\n');
    j2Commit = commit(`${job.job_id}: fallback intent branch`);
    job.worktree_commit = j2Commit;
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const started2 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I1',
    task: '修改 src/b.txt',
    scope: ['src/b.txt'],
    acceptance: ['修改生效'],
  }, h.exec);
  const rawSlots2 = JSON.parse(readFileSync(jwtFile, 'utf8'));
  const slotKey2 = Object.keys(rawSlots2.slots).find((k) => rawSlots2.slots[k].job_id === started2.job_id);
  rawSlots2.slots[slotKey2].intent_branch = null;
  rawSlots2.slots[slotKey2].intent_id = null;
  writeFileSync(jwtFile, JSON.stringify(rawSlots2, null, 2));

  await h.tools.get('codex_status').execute({ job_id: started2.job_id, wait_seconds: 0 }, h.exec);
  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..refs/heads/intent/7777ffff/I1').trim()), 2,
    'fallback to job routing.worktree_intent_branch must merge into intent branch');
  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..refs/heads/conv/7777ffff').trim()), 0,
    'fallback must NOT merge into conv/<tag>');

  // 7c: mergeSlotToTarget conflict when slot.intent_branch != job.context.routing.worktree_intent_branch
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    writeFileSync(path.join(cwd, 'src', 'allowed.txt'), 'allowed-conflict\n');
    job.worktree_commit = commit(`${job.job_id}: conflicting intent branch`);
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const started3 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I1',
    task: '修改 src/allowed.txt',
    scope: ['src/allowed.txt'],
    acceptance: ['修改生效'],
  }, h.exec);
  const rawSlots3 = JSON.parse(readFileSync(jwtFile, 'utf8'));
  const slotKey3 = Object.keys(rawSlots3.slots).find((k) => rawSlots3.slots[k].job_id === started3.job_id);
  rawSlots3.slots[slotKey3].intent_branch = 'intent/7777ffff/I2';
  writeFileSync(jwtFile, JSON.stringify(rawSlots3, null, 2));

  await h.tools.get('codex_status').execute({ job_id: started3.job_id, wait_seconds: 0 }, h.exec);
  const afterConflict3 = h.readJobWorktrees().slots[slotKey3];
  assert.equal(afterConflict3.status, 'merge_error', 'conflicting slot vs job intent_branch must fail with merge_error and retain slot');
  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..refs/heads/intent/7777ffff/I1').trim()), 2);

  // 7d: Verification orphan recovery restores intent_id and intent_branch too.
  const verifyJobId = '20261206-180777-ver001';
  const verifySlotPath = afterConflict3.path;
  h.jobs.set(verifyJobId, {
    job_id: verifyJobId,
    cwd: verifySlotPath,
    status: 'running',
    execution_status: 'running',
    context: {
      owner: sessionId,
      write: false,
      verification_of: started1.job_id,
      routing: {
        worktree_path: verifySlotPath,
        worktree_verify_owner: 'v-orphan-test',
        worktree_conv_branch: 'conv/7777ffff',
        worktree_intent_branch: 'intent/7777ffff/I1',
        intent_id: 'I1',
      },
    },
  });
  const rawSlots4 = JSON.parse(readFileSync(jwtFile, 'utf8'));
  rawSlots4.slots[slotKey3] = {
    ...rawSlots4.slots[slotKey3],
    status: 'retained',
    owner: `orphan-${rawSlots4.slots[slotKey3].slot_id}`,
    job_id: null,
    worktree_job_id: null,
    intent_id: null,
    intent_branch: null,
    verify_job_ids: [],
    retained_reason: 'orphan:runner_unavailable',
  };
  writeFileSync(jwtFile, JSON.stringify(rawSlots4, null, 2));

  await h.tools.get('codex_worktree').execute({ action: 'status' }, h.exec);
  const recoveredVerify = h.readJobWorktrees().slots[slotKey3];
  assert.equal(recoveredVerify.status, 'verifying');
  assert.equal(recoveredVerify.intent_id, 'I1', 'verify orphan recovery must restore intent_id');
  assert.equal(recoveredVerify.intent_branch, 'intent/7777ffff/I1', 'verify orphan recovery must restore intent_branch');
});

test('must-fix #8: ensureIntentBranch filters dropped deps; drop preserves branch, warns on contaminated downstream, and audit rejects dropped commits', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('mustfix8-dropped-deps');
  const sessionId = 'session-8888aaaa-mf8';
  const log = [userEvent('做前置I1，再做后置I2和I3，后来取消I1')];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做前置I1', tag: '前置I1' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做后置I2', tag: '后置I2', depends_on: ['I1'] }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做后置I2和I3', tag: '后置I3', depends_on: ['I1'] }, h.exec);

  // J1 commits to I1 (unmerged).
  const job1 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '前置改动 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-dropped-I1\n');
  });

  // I3 branches BEFORE I1 is dropped -> I3's branch contains I1's commit!
  const job3 = await h.runAndCompleteWrite({
    intent_id: 'I3',
    task: '基于I1改动 src/allowed.txt',
    scope: ['src/allowed.txt'],
  }, ({ cwd }) => {
    assert.equal(readFileSync(path.join(cwd, 'src', 'a.txt'), 'utf8'), 'a-from-dropped-I1\n');
    writeFileSync(path.join(cwd, 'src', 'allowed.txt'), 'allowed-from-I3\n');
  });

  // Drop I1: must NOT delete intent/8888aaaa/I1, and MUST warn that downstream I3 already contains I1's commits!
  const dropRes = await h.tools.get('codex_intent').execute({
    action: 'drop',
    intent_id: 'I1',
    quote: '后来取消I1',
  }, h.exec);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/8888aaaa/I1'), true,
    'drop must NOT delete the dropped intent branch');
  assert.ok(Array.isArray(dropRes.affected_downstream_branches) && dropRes.affected_downstream_branches.some((d) => d.intent_id === 'I3'),
    `drop receipt must list contaminated downstream branch I3, got: ${JSON.stringify(dropRes)}`);
  assert.match(dropRes.warning || dropRes.note || '', /I3/);

  // 8a: Now dispatch I2 (depends_on dropped I1) AFTER I1 is dropped -> ensureIntentBranch must filter dropped I1 and cut from main!
  const job2 = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '独立改动 src/b.txt',
    scope: ['src/b.txt'],
  }, ({ cwd }) => {
    assert.equal(readFileSync(path.join(cwd, 'src', 'a.txt'), 'utf8'), 'a-initial\n',
      'I2 must branch from main, NOT from dropped I1');
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-from-clean-I2\n');
  });

  // Verify I2 -> I2 must merge cleanly into main WITHOUT dropped I1's changes!
  const rev2 = await h.reviewJob(job2.jobId, 'verified', 'I2 verified cleanly');
  assert.match(rev2.next, /自动合并回/, `clean I2 depending on dropped I1 must merge into main, got: ${rev2.next}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-from-clean-I2\n');
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-initial\n', 'dropped I1 code must NOT enter main');

  // 8b: Verify J1 and J3 -> I3 contains dropped I1's commit, so auditIntentCommits MUST reject I3!
  const mainBeforeI3 = git(repo, 'rev-parse', 'main').trim();
  await h.reviewJob(job1.jobId, 'verified', 'even if J1 verified');
  const rev3 = await h.reviewJob(job3.jobId, 'verified', 'I3 verified');
  assert.match(rev3.next, /提交审计未通过|不在允许集合|已作废/, `I3 containing dropped I1 commit must be rejected by audit, got: ${rev3.next}`);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), mainBeforeI3, 'main must NOT accept contaminated I3 with dropped I1 commits');
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-initial\n');
});

test('suggestion #1: mergeIntent keeps intent branch when an active slot references it, and mergeJobToIntent rebuilds deleted intent branch from main', async () => {
  // Part 1a: A new slot referencing intent/<tag>/I1 appears after mergeIntentGate passes and before withRepoLock(mergeIntentToMain) ->
  // mergeIntent must still merge to main but MUST NOT delete intent/<tag>/I1!
  const { repo, stateDir, wtRoot } = createTempRepo('sugg1-race');
  const sessionId = 'session-1111aaaa-sugg1';
  const log = [userEvent('实现目的1的两个任务', Date.parse('2026-12-06T12:00:00Z'))];
  let injectOnList = false;
  let listCountDuringReview = 0;
  let injectedSlot = false;
  const h = createPluginHarness({
    repo, stateDir, wtRoot, sessionId, log, perJob: true,
    onList: () => {
      if (!injectOnList) return;
      listCountDuringReview++;
      // 1st list inside mergeIntent is reconcileJobSlots (running); 2nd is mergeIntentGate;
      // 3rd is collectAuditContext (after mergeIntentGate passed and right before withRepoLock(mergeIntentToMain)).
      if (listCountDuringReview === 3 && !injectedSlot) {
        injectedSlot = true;
        const slotFile = path.join(stateDir, 'job-worktrees.json');
        const data = JSON.parse(readFileSync(slotFile, 'utf8'));
        const existing = Object.values(data.slots)[0];
        const fakeKey = `${realPathKey(repo)}::_j/99`;
        data.slots[fakeKey] = {
          ...existing,
          slot_id: '_j/99',
          path: path.join(wtRoot, 'fake-99'),
          status: 'in_use',
          owner: 'j-concurrent-new',
          job_id: '20261206-180099-new001',
          intent_id: 'I1',
          intent_branch: 'intent/1111aaaa/I1',
          branch: 'job/1111aaaa/new001',
        };
        writeFileSync(slotFile, JSON.stringify(data, null, 2));
      }
    },
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '实现目的1的两个任务', tag: '目的1任务' }, h.exec);
  const j1 = await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: '改动 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-j1\n');
  });

  injectOnList = true;
  const rev1 = await h.reviewJob(j1.jobId, 'verified', 'j1 verified');
  injectOnList = false;
  assert.equal(injectedSlot, true, 'test sanity: concurrent slot must have been injected before withRepoLock');
  assert.match(rev1.next, /自动合并回/, `I1 must merge into main, got: ${rev1.next}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-from-j1\n');
  assert.equal(
    gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/1111aaaa/I1'),
    true,
    'intent branch MUST NOT be deleted when an active slot references it inside withRepoLock',
  );

  // Part 1b: Even if intent branch was already merged and deleted, mergeJobToIntent rebuilds it from main instead of failing with merge_error.
  const { repo: repo1b, wtRoot: wtRoot1b } = createTempRepo('sugg1-rebuild');
  const conv = await openWorktree({ repo: repo1b, root: wtRoot1b, owner: 'session-1111bbbb-sugg1b' });
  const ensured = await ensureIntentBranch({ repo: repo1b, convBranch: conv.branch, intentId: 'I1', baseBranch: 'main' });
  const slot1 = await acquireJobWorktree({ repo: repo1b, root: wtRoot1b, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/1111bbbb/s1', existingSlots: [] });
  const slot2 = await acquireJobWorktree({ repo: repo1b, root: wtRoot1b, convBranch: conv.branch, baseCommit: ensured.head, jobBranch: 'job/1111bbbb/s2', existingSlots: [slot1] });

  writeFileSync(path.join(slot1.path, 'src', 'a.txt'), 'a-from-slot1\n');
  const tip1 = commitAll(slot1.path, 'job-s1: update a');
  const m1 = await mergeJobToIntent({
    repo: repo1b, intentBranch: ensured.branch, baseBranch: 'main', convPath: conv.path,
    jobPath: slot1.path, jobBranch: slot1.branch, jobId: 'job-s1', jobBase: slot1.base, expectedCommit: tip1, scope: ['src/a.txt'],
  });
  assert.equal(m1.status, 'merged');
  const mergedMain = await mergeIntentToMain({
    repo: repo1b, intentBranch: ensured.branch, baseBranch: 'main', intentId: 'I1', convPath: conv.path,
    jobsById: { 'job-s1': { job_id: 'job-s1', status: 'completed', verification_status: 'verified', write: true, intent_id: 'I1', scope: ['src/a.txt'] } },
    commitAttribution: { [tip1]: { job_id: 'job-s1', intent_id: 'I1' } },
    allowedIntents: ['I1'],
    jobToIntent: { 'job-s1': 'I1' },
  });
  assert.equal(mergedMain.status, 'merged');
  assert.equal(mergedMain.branch_deleted, true);
  assert.equal(gitOk(repo1b, 'rev-parse', '--verify', '--quiet', `refs/heads/${ensured.branch}`), false);

  writeFileSync(path.join(slot2.path, 'src', 'b.txt'), 'b-from-slot2\n');
  const tip2 = commitAll(slot2.path, 'job-s2: update b');
  const m2 = await mergeJobToIntent({
    repo: repo1b, intentBranch: ensured.branch, baseBranch: 'main', convPath: conv.path,
    jobPath: slot2.path, jobBranch: slot2.branch, jobId: 'job-s2', jobBase: slot2.base, expectedCommit: tip2, scope: ['src/b.txt'],
  });
  assert.equal(m2.status, 'merged', `mergeJobToIntent must rebuild deleted intent branch from main, got: ${JSON.stringify(m2)}`);
  assert.equal(gitOk(repo1b, 'rev-parse', '--verify', '--quiet', `refs/heads/${ensured.branch}`), true, 'rebuilt intent branch must exist');
  assert.equal(git(repo1b, 'show', `${ensured.branch}:src/a.txt`), 'a-from-slot1\n');
  assert.equal(git(repo1b, 'show', `${ensured.branch}:src/b.txt`), 'b-from-slot2\n');
});

test('suggestion #2: afterReview routes by worktree_intent_branch for legacy per-job task without unmerged conv commits and allows relink after conv merges', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('sugg2-relink-legacy');
  const sessionId = 'session-2222aaaa-sugg2';
  const log = [];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  // 1. Dispatch legacy per-job write task J1 (commits on conv/<tag>) and J2 (no-commit legacy write task).
  const legacyJob1 = await h.runAndCompleteWrite({
    task: '改动 src/a.txt（旧路径 per-job 单）',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-relinked-legacy\n');
  });
  h.pendingHandlers.push(async ({ job }) => {
    job.worktree_commit = null;
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const startedNoCommit = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    task: '核对 src/b.txt（旧路径无提交写单）',
    scope: ['src/b.txt'],
    acceptance: ['检查完成'],
  }, h.exec);
  await h.tools.get('codex_status').execute({ job_id: startedNoCommit.job_id, wait_seconds: 0 }, h.exec);
  const legacyJob2 = h.jobs.get(startedNoCommit.job_id);
  assert.equal(legacyJob1.job.context?.routing?.worktree_intent_branch, undefined, 'sanity: legacy job1 has no worktree_intent_branch');
  assert.equal(legacyJob2.context?.routing?.worktree_intent_branch, undefined, 'sanity: legacy job2 has no worktree_intent_branch');

  // 2. Open I1 and relink no-commit legacyJob2 to I1 (allowed since it has no commit on unmerged conv/<tag>).
  log.push(userEvent('先把旧任务归到目的1', Date.parse('2026-12-06T12:00:00Z')));
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '先把旧任务归到目的1', tag: '旧任务归目的' }, h.exec);
  const relinked2 = await h.tools.get('codex_intent').execute({ action: 'relink', job_id: legacyJob2.job_id, intent_id: 'I1' }, h.exec);
  assert.equal(relinked2.status, 'ok');

  // 3. Review J1 then J2 as verified -> afterReview on relinked J2 routes by worktree_intent_branch (null -> mergeConversation) and merges conv/<tag>!
  await h.reviewJob(legacyJob1.jobId, 'verified', 'legacy job1 verified');
  const rev2 = await h.reviewJob(legacyJob2.job_id, 'verified', 'legacy relinked no-commit job verified');
  assert.match(rev2.next, /已把本对话 worktree 的 \d+ 个提交合并回/, `relinked legacy per-job without worktree_intent_branch must auto-merge conv/<tag>, got: ${rev2.next}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-from-relinked-legacy\n', 'conv/<tag> commit must land on main');

  // 4. Now that conv/<tag> is fully merged to main, relinking legacyJob1 to I1 is allowed.
  const relinked1 = await h.tools.get('codex_intent').execute({ action: 'relink', job_id: legacyJob1.jobId, intent_id: 'I1' }, h.exec);
  assert.equal(relinked1.status, 'ok');
});

test('suggestion #4: codex_worktree merge and close cascade downstream I10 after I2 merges despite lexicographical branch order', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('sugg4-lex-cascade');
  const sessionId = 'session-4444aaaa-sugg4';
  const phrases = Array.from({ length: 10 }, (_, idx) => `任务项${idx + 1}`);
  const log = [userEvent(phrases.join('，'), Date.parse('2026-12-06T12:00:00Z'))];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  // Open I1..I10 where I10 depends_on I2 (so 'I10' sorts lexicographically BEFORE 'I2').
  for (let i = 0; i < 10; i++) {
    await h.tools.get('codex_intent').execute({
      action: 'open',
      quote: phrases[i],
      tag: phrases[i],
      ...(i === 9 ? { depends_on: ['I2'] } : {}),
    }, h.exec);
  }

  const j2 = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: '实现 I2 改动 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-I2\n');
  });
  const j10 = await h.runAndCompleteWrite({
    intent_id: 'I10',
    task: '实现 I10 改动 src/b.txt',
    scope: ['src/b.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-from-I10\n');
  });

  // Temporarily block main with a staged file so both I2 and I10 stay unmerged after review.
  const stagedPath = path.join(repo, 'staged-hold.txt');
  writeFileSync(stagedPath, 'hold\n');
  git(repo, 'add', 'staged-hold.txt');
  await h.reviewJob(j2.jobId, 'verified', 'I2 verified');
  await h.reviewJob(j10.jobId, 'verified', 'I10 verified');
  git(repo, 'reset', '-q', 'HEAD', '--', 'staged-hold.txt');
  rmSync(stagedPath, { force: true });
  // Clear merge-health so reconcileJobSlots does not pre-merge I2 out-of-band before codex_worktree's listedIntents loop runs.
  rmSync(path.join(stateDir, 'merge-health.json'), { force: true });

  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/4444aaaa/I2'), true);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/4444aaaa/I10'), true);

  // codex_worktree close iterates listedIntents in lexicographical order (I10 before I2):
  // I10 is initially blocked by gate (waiting for I2), must be removed from active stack,
  // then cascaded and merged right after I2 merges, allowing close to succeed!
  const closed = await h.tools.get('codex_worktree').execute({ action: 'close' }, h.exec);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-from-I2\n', 'I2 must merge into main');
  assert.equal(readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8'), 'b-from-I10\n', 'I10 must cascade into main after I2');
  assert.equal(closed.worktrees?.[0]?.status, 'closed', `codex_worktree close must succeed after cascading I10, got: ${JSON.stringify(closed)}`);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/4444aaaa/I2'), false);
  assert.equal(gitOk(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/intent/4444aaaa/I10'), false);
});

test('suggestion #5: reusing legacy retained slot without intent_id keeps original conv branch and merges without missing intent branch error', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('sugg5-reuse-legacy');
  const sessionId = 'session-5555aaaa-sugg5';
  const log = [userEvent('复用旧槽位继续修 a.txt', Date.parse('2026-12-06T12:00:00Z'))];
  // Pre-seed an existing open conv worktree with 1 unmerged legacy commit (simulating an old conv session before intent gate),
  // while keeping genuine human utterances in log as direct M1 regression for reusing retained slot _j/1.
  const preWt = await openWorktree({ repo, root: wtRoot, owner: sessionId });
  writeFileSync(path.join(preWt.path, 'src', 'legacy-seed.txt'), 'seed\n');
  commitAll(preWt.path, 'legacy pre-existing commit');
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sessionId}::${repo}`]: { status: 'open', repo, ...preWt, at: new Date().toISOString() },
  }));
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  // 1. Run a legacy per-job write job (no intents yet), then a 2nd legacy job that leaves an untracked dirty file so _j/1 enters merge_blocked.
  const j1 = await h.runAndCompleteWrite({
    task: '旧路径改动 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-step1\n');
  });
  let dirtySlotPath;
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    dirtySlotPath = cwd;
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-step2-dirty\n');
    const sha = commit();
    writeFileSync(path.join(cwd, 'untracked-blocker.tmp'), 'dirty\n');
    job.worktree_commit = sha;
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const startedDirty = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    task: '旧路径二改 src/a.txt',
    scope: ['src/a.txt'],
    acceptance: ['改动提交'],
  }, h.exec);
  await h.tools.get('codex_status').execute({ job_id: startedDirty.job_id, wait_seconds: 0 }, h.exec);
  const slotAfterDirty = Object.values(h.readJobWorktrees().slots).find((s) => s.path === dirtySlotPath);
  assert.equal(slotAfterDirty?.status, 'merge_blocked', `expected legacy slot merge_blocked, got: ${JSON.stringify(slotAfterDirty)}`);
  assert.equal(slotAfterDirty?.intent_branch ?? null, null, 'legacy slot has no intent_branch');

  // 2. Reuse the legacy retained slot WITHOUT intent_id (legacy path cleanup) -> succeeds and merges back to conv/<tag>.
  const reused = await h.runAndCompleteWrite({
    cwd: dirtySlotPath,
    task: '清理旧槽位脏文件并完成 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    rmSync(path.join(cwd, 'untracked-blocker.tmp'), { force: true });
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-reused-clean\n');
  });

  // Must NOT fail with merge_error ("目的分支不存在"); slot must merge back to conv/<tag> and recycle to idle!
  const slotAfterReuse = Object.values(h.readJobWorktrees().slots).find((s) => s.path === dirtySlotPath);
  assert.notEqual(slotAfterReuse?.status, 'merge_error', `reused legacy slot must not hit merge_error, got: ${JSON.stringify(slotAfterReuse)}`);
  assert.equal(slotAfterReuse?.status, 'idle', `reused legacy slot must merge to conv/<tag> and recycle to idle, got: ${JSON.stringify(slotAfterReuse)}`);
  assert.equal(reused.job.context?.routing?.worktree_intent_branch, undefined, 'reused legacy slot keeps conv branch (no worktree_intent_branch)');

  // Review all jobs -> conv/<tag> merges cleanly to main with the reused commit.
  await h.reviewJob(j1.jobId, 'verified', 'ok');
  await h.reviewJob(startedDirty.job_id, 'accepted_deviations', 'superseded');
  const revFinal = await h.reviewJob(reused.jobId, 'verified', 'reused verified');
  assert.match(revFinal.next, /已把本对话 worktree 的 \d+ 个提交合并回/, `expected conv/<tag> merge to main, got: ${revFinal.next}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-reused-clean\n');
});

test('review-must-fix #1: reusing legacy conv retained slot with intent_id (explicit or auto-attached) is rejected and cannot bypass mergeIntentGate', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('rmf1-legacy-slot-reuse');
  const sessionId = 'session-1111eeee-rmf1';
  const log = [];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  const initialMainHead = git(repo, 'rev-parse', 'main').trim();

  // 1. Create a legacy conv-path retained slot S (intent_branch: null, status: merge_blocked via dirty untracked file).
  let legacySlotPath;
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    legacySlotPath = cwd;
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'legacy-dirty-step\n');
    const sha = commit();
    writeFileSync(path.join(cwd, 'untracked-hold.tmp'), 'hold\n');
    job.worktree_commit = sha;
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const startedLegacy = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    task: '旧路径改动 src/a.txt',
    scope: ['src/a.txt'],
    acceptance: ['改动提交'],
  }, h.exec);
  await h.tools.get('codex_status').execute({ job_id: startedLegacy.job_id, wait_seconds: 0 }, h.exec);
  const slotS = Object.values(h.readJobWorktrees().slots).find((s) => s.path === legacySlotPath);
  assert.equal(slotS?.status, 'merge_blocked');
  assert.equal(slotS?.intent_branch ?? null, null);

  // 2. Open I1 while legacy slot S is merge_blocked on conv/<tag>:
  //    - Explicit intent_id='I1' (whose intent branch does not exist yet) MUST be rejected while legacy conv slot is pending (M3).
  log.push(userEvent('先做目的1，再做依赖目的1的目的2', Date.parse('2026-12-06T12:00:00Z')));
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '先做目的1', tag: '目的1' }, h.exec);
  await assert.rejects(
    () => h.tools.get('codex_run').execute({
      write: true,
      cwd: legacySlotPath,
      intent_id: 'I1',
      task: '尝试带 I1 复用旧槽位',
      scope: ['src/a.txt'],
      acceptance: ['改动提交并通过'],
    }, h.exec),
    /旧分支|旧对话分支路径|无目的分支|不带 intent_id/,
    'explicit intent_id must be rejected from reusing legacy conv retained slot',
  );

  // 3. Open I2 depending on I1, pre-create existing intent branches intent/1111eeee/I1 and I2 so M3 allows
  //    continuing existing intent branches while acquirePerJobSlot still guards against reusing legacy slot S.
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '再做依赖目的1的目的2', tag: '目的2', depends_on: ['I1'] }, h.exec);
  const convBranch = Object.values(h.readJobWorktrees().slots).find((s) => s.path === legacySlotPath).conv_branch;
  await ensureIntentBranch({ repo, convBranch, intentId: 'I1', baseBranch: 'main' });
  await ensureIntentBranch({ repo, convBranch, intentId: 'I2', baseBranch: 'main' });
  await h.runAndCompleteWrite({
    intent_id: 'I1',
    task: 'I1 未核验单改动 src/b.txt',
    scope: ['src/b.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'b.txt'), 'b-from-I1-unverified\n');
  });
  const jobI2Bad = await h.runAndCompleteWrite({
    intent_id: 'I2',
    task: 'I2 另一单改动 src/allowed.txt',
    scope: ['src/allowed.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'allowed.txt'), 'allowed-needs-changes\n');
  });
  await h.reviewJob(jobI2Bad.jobId, 'needs_changes', 'needs fix before merge');

  // 4. Dispatching an explicit intent_id='I2' write job targeting legacy slot S MUST be rejected by acquirePerJobSlot!
  await assert.rejects(
    () => h.tools.get('codex_run').execute({
      write: true,
      cwd: legacySlotPath,
      intent_id: 'I2',
      task: '带 intent_id=I2 复用旧槽位 S',
      scope: ['src/a.txt'],
      acceptance: ['改动提交并通过'],
    }, h.exec),
    /旧对话分支路径|无目的分支|不带 intent_id/,
    'explicit intent_id=I2 must be rejected from reusing legacy conv retained slot',
  );

  // Slot S remains untouched in merge_blocked, and main must NOT advance!
  const slotSAfter = Object.values(h.readJobWorktrees().slots).find((s) => s.path === legacySlotPath);
  assert.equal(slotSAfter?.status, 'merge_blocked', 'rejected reuse must leave legacy slot intact');
  assert.equal(slotSAfter?.intent_branch ?? null, null);
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'main must remain unchanged');
});

test('review-must-fix #2: cross-intent reuse of retained intent slot is rejected and cannot pollute intent branch or trigger audit deadlock', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('rmf2-cross-intent-slot');
  const sessionId = 'session-2222eeee-rmf2';
  const log = [userEvent('做目的1和目的2，后来作废目的1', Date.parse('2026-12-06T12:00:00Z'))];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的1', tag: '目的1' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '和目的2', tag: '目的2' }, h.exec);

  // 1. I1 leaves retained slot S1 (intent_id: 'I1', intent_branch: 'intent/2222eeee/I1', status: merge_blocked).
  let s1Path;
  h.pendingHandlers.push(async ({ job, cwd, commit }) => {
    s1Path = cwd;
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-I1-dirty\n');
    const sha = commit();
    writeFileSync(path.join(cwd, 'i1-dirty.tmp'), 'dirty\n');
    job.worktree_commit = sha;
    job.status = 'completed';
    job.execution_status = 'completed';
  });
  const startedI1 = await h.tools.get('codex_run').execute({
    write: true,
    cwd: repo,
    intent_id: 'I1',
    task: 'I1 改动 src/a.txt 并留下脏文件',
    scope: ['src/a.txt'],
    acceptance: ['改动提交'],
  }, h.exec);
  await h.tools.get('codex_status').execute({ job_id: startedI1.job_id, wait_seconds: 0 }, h.exec);
  const slotS1 = Object.values(h.readJobWorktrees().slots).find((s) => s.path === s1Path);
  assert.equal(slotS1?.status, 'merge_blocked');
  assert.equal(slotS1?.intent_id, 'I1');
  assert.equal(slotS1?.intent_branch, 'intent/2222eeee/I1');

  // 2. Dispatching intent_id='I2' targeting S1 MUST be rejected (cross-intent reuse)!
  await assert.rejects(
    () => h.tools.get('codex_run').execute({
      write: true,
      cwd: s1Path,
      intent_id: 'I2',
      task: '误传 intent_id=I2 复用 I1 的保留槽位 S1',
      scope: ['src/a.txt'],
      acceptance: ['改动提交'],
    }, h.exec),
    /归属目的 I1.*与本次派单的目的 I2 不一致|拒绝跨目的复用/,
    'cross-intent reuse of retained slot S1 with intent_id=I2 must be rejected',
  );

  // S1 must still belong cleanly to I1 and remain merge_blocked.
  const slotS1AfterReject = Object.values(h.readJobWorktrees().slots).find((s) => s.path === s1Path);
  assert.equal(slotS1AfterReject?.status, 'merge_blocked');
  assert.equal(slotS1AfterReject?.intent_id, 'I1');
  assert.equal(slotS1AfterReject?.intent_branch, 'intent/2222eeee/I1');

  // 2b. Even if slot.intent_id were cleared on disk (leaving only intent_branch='intent/2222eeee/I1'),
  // lock-side parsing from intent_branch must still reject cross-intent reuse with intent_id='I2'!
  const jwFile = path.join(stateDir, 'job-worktrees.json');
  const rawJw = JSON.parse(readFileSync(jwFile, 'utf8'));
  const s1Key = Object.keys(rawJw.slots).find((k) => rawJw.slots[k].path === s1Path);
  rawJw.slots[s1Key].intent_id = null;
  writeFileSync(jwFile, JSON.stringify(rawJw, null, 2));
  await assert.rejects(
    () => h.tools.get('codex_run').execute({
      write: true,
      cwd: s1Path,
      intent_id: 'I2',
      task: '仅靠 intent_branch 仍应拒绝 intent_id=I2 复用 S1',
      scope: ['src/a.txt'],
      acceptance: ['改动提交'],
    }, h.exec),
    /归属目的 I1.*与本次派单的目的 I2 不一致|拒绝跨目的复用/,
    'cross-intent reuse must be rejected using intent_id parsed from intent_branch even when slot.intent_id is null',
  );

  // 3. Reusing S1 with matching intent_id='I1' succeeds, merges cleanly to intent/2222eeee/I1, and passes audit to merge into main!
  const cleanedI1 = await h.runAndCompleteWrite({
    cwd: s1Path,
    intent_id: 'I1',
    task: '按原目的 I1 清理 S1 并提交 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    rmSync(path.join(cwd, 'i1-dirty.tmp'), { force: true });
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-I1-clean\n');
  });
  assert.equal(cleanedI1.job.context?.routing?.intent_id, 'I1');
  assert.equal(cleanedI1.job.context?.routing?.worktree_intent_branch, 'intent/2222eeee/I1');
  await h.reviewJob(startedI1.job_id, 'accepted_deviations', 'superseded by cleaned I1');
  const revI1 = await h.reviewJob(cleanedI1.jobId, 'verified', 'I1 verified');
  assert.match(revI1.next, /已将目的 I1/, `I1 must pass audit and merge cleanly into main, got: ${revI1.next}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-from-I1-clean\n');
});

test('review-must-fix #3: codex_intent relink rejects legacy job with commit on unmerged conv/<tag> and allows relink once conv/<tag> merges to main', async () => {
  const { repo, stateDir, wtRoot } = createTempRepo('rmf3-relink-unmerged-conv');
  const sessionId = 'session-3333eeee-rmf3';
  const log = [];
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId, log, perJob: true });

  const initialMainHead = git(repo, 'rev-parse', 'main').trim();

  // 1. Run a legacy conv-path write job BEFORE opening I1 -> its commit lands on unmerged conv/3333eeee.
  const legacyJob = await h.runAndCompleteWrite({
    task: '旧路径改动 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-legacy-unmerged\n');
  });
  assert.equal(legacyJob.job.context?.routing?.worktree_intent_branch, undefined);
  assert.equal(Number(git(repo, 'rev-list', '--count', 'main..conv/3333eeee').trim()), 1);

  // 2. Open I1 and attempt to relink legacyJob to I1 while conv/3333eeee is NOT yet merged to main -> MUST be rejected!
  log.push(userEvent('做目的1，后来取消目的1', Date.parse('2026-12-06T12:00:00Z')));
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '做目的1', tag: '目的1' }, h.exec);
  await assert.rejects(
    () => h.tools.get('codex_intent').execute({ action: 'relink', job_id: legacyJob.jobId, intent_id: 'I1' }, h.exec),
    /旧对话分支.*conv\/3333eeee.*尚未完全合并回主线|拒绝改挂/,
    'relink must reject legacy job whose commit is already on unmerged conv/<tag>',
  );
  assert.equal(git(repo, 'rev-parse', 'main').trim(), initialMainHead, 'main must remain unchanged after rejected relink');

  // 3. Also test perJob=false (conv_wt direct commit) unmerged conv/<tag> relink rejection!
  const { repo: repo2, stateDir: stateDir2, wtRoot: wtRoot2 } = createTempRepo('rmf3-relink-convwt');
  const sessionId2 = 'session-3334eeee-rmf3';
  const log2 = [];
  const h2 = createPluginHarness({ repo: repo2, stateDir: stateDir2, wtRoot: wtRoot2, sessionId: sessionId2, log: log2, perJob: false });
  const convWtJob = await h2.runAndCompleteWrite({
    task: 'conv_wt 直接改动 src/a.txt',
    scope: ['src/a.txt'],
  }, ({ cwd }) => {
    writeFileSync(path.join(cwd, 'src', 'a.txt'), 'a-from-convwt\n');
  });
  log2.push(userEvent('做目的1', Date.parse('2026-12-06T12:00:00Z')));
  await h2.tools.get('codex_intent').execute({ action: 'open', quote: '做目的1', tag: '目的1' }, h2.exec);
  await assert.rejects(
    () => h2.tools.get('codex_intent').execute({ action: 'relink', job_id: convWtJob.jobId, intent_id: 'I1' }, h2.exec),
    /旧对话分支.*conv\/3334eeee.*尚未完全合并回主线|拒绝改挂/,
    'relink must also reject perJob=false conv_wt job whose commit is on unmerged conv/<tag>',
  );

  // 4. Once conv/3333eeee merges cleanly to main via codex_review verified, relinking legacyJob to I1 is allowed!
  const rev = await h.reviewJob(legacyJob.jobId, 'verified', 'legacy conv job verified');
  assert.match(rev.next, /已把本对话 worktree 的 \d+ 个提交合并回/, `expected conv/3333eeee to merge to main, got: ${rev.next}`);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'a-from-legacy-unmerged\n');
  const relinkAfterMerge = await h.tools.get('codex_intent').execute({ action: 'relink', job_id: legacyJob.jobId, intent_id: 'I1' }, h.exec);
  assert.equal(relinkAfterMerge.status, 'ok');
  assert.equal(relinkAfterMerge.intent_id, 'I1');
});

test('PR #264 must-fix 1: direct permit blocks protected paths/commands and ignores tampered state file or closed/expired permits', async t => {
  const h = permitHarness(t, 'probe-extend');
  await h.status();
  assert.equal(h.guard(), undefined, 'normal workspace write is allowed during active permit');
  const permitPath = path.join(h.stateDir, 'refusal-permits.json');
  const w = p => h.planner.guard({ ...h.host.exec, name: 'write', arguments: { path: p, content: 'x' } });
  const sh = (name, command) => h.planner.guard({ ...h.host.exec, name, arguments: { command } });

  // Plugin state dir files must all be blocked (refusal-permits, direct-sessions, planner-fallback, deferred-closeouts, operator-deferred-closeouts).
  for (const rel of [
    'refusal-permits.json',
    'direct-sessions.json',
    path.join('planner-fallback', 'abc.json'),
    'deferred-closeouts.json',
    'operator-deferred-closeouts.json',
  ]) {
    assert.ok(w(path.join(h.stateDir, rel)), `write to stateDir/${rel} must be blocked`);
  }
  // Runner HOME, plugin runtime dir, and DSH profiles/*/cordis.patch.yml must be blocked for write/edit tools.
  for (const target of [
    '~/.local/state/codex-runner/host-grants/x',
    'C:\\Users\\apple\\.local\\state\\codex-runner\\jobs\\j1\\refusal-permit.json',
    '/mnt/c/Users/apple/Documents/GitHub/dsh-codex-conductor-runtime-0.9.287-34c1e58/index.mjs',
    'C:\\Users\\apple\\Documents\\GitHub\\dsh-codex-conductor-runtime-0.9.287\\workflow.mjs',
    'D:\\software\\DeepSeekHarness-ASA\\data\\profiles\\default\\cordis.patch.yml',
    '/mnt/d/software/DeepSeekHarness-ASA/data/profiles/prod/cordis.patch.yml',
  ]) {
    assert.ok(w(target), `write to ${target} must be blocked`);
  }
  // Command tools (bash/wsl/pwsh) must be blocked across Windows, slash, /mnt/, ~/, $HOME and key names.
  for (const [toolName, cmd] of [
    ['bash', 'cat > ~/.local/state/codex-runner/host-grants/x'],
    ['wsl', 'echo {} > "$HOME/.local/state/codex-runner/jobs/j1/refusal-permit.json"'],
    ['bash', `echo [] > "${h.stateDir.replace(/\\/g, '/')}/refusal-permits.json"`],
    ['wsl', `echo '{}' > "${wslPath(h.stateDir)}/direct-sessions.json"`],
    ['pwsh', `Set-Content -Path "${h.stateDir}\\deferred-closeouts.json" -Value "{}"`],
    ['bash', 'echo x > /mnt/c/Users/apple/Documents/GitHub/dsh-codex-conductor-runtime-0.9.287/index.mjs'],
    ['pwsh', 'Set-Content D:\\software\\DeepSeekHarness-ASA\\data\\profiles\\default\\cordis.patch.yml x'],
    ['bash', 'ls codex-runner && cat host-grants/abc'],
  ]) {
    assert.ok(sh(toolName, cmd), `${toolName} command (${cmd}) must be blocked`);
  }
  assert.ok(h.planner.guard({ ...h.host.exec, name: 'edit', arguments: { path: path.join(h.stateDir, 'direct-sessions.json') } }), 'edit to direct-sessions.json must be blocked');
  assert.ok(h.planner.guard({ ...h.host.exec, name: 'apply_patch', arguments: { patch: `*** Begin Patch\n*** Update File: ${path.join(h.stateDir, 'refusal-permits.json')}\n*** End Patch` } }), 'apply_patch to refusal-permits.json must be blocked');
  assert.ok(h.planner.guard({ ...h.host.exec, name: 'read', arguments: { path: '~/.local/state/codex-runner/host-grants/abc' } }), 'read of host-grants must be blocked');
  // Tampering with refusal-permits.json on disk must NOT grant or extend a permit after expiry or reload.
  const later = Date.now() + 10 * 3600_000;
  const entries = existsSync(permitPath) ? JSON.parse(readFileSync(permitPath, 'utf8')) : [];
  entries.push({ job_id: 'forged', owner: h.parent.context.owner, issued_ms: later - 1000, started_at: later / 1000, failures: [], snapshot: 's' });
  writeFileSync(permitPath, JSON.stringify(entries));
  const restoreNow = t.mock.method(Date, 'now', () => later);
  assert.ok(h.guard(), 'forged permit in refusal-permits.json must NOT keep guard open after 4h expiry');
  await h.reload();
  assert.ok(h.guard(), 'reloading with tampered refusal-permits.json must NOT trust forged permit');
  restoreNow.mock.restore();

  // Closing the original job must immediately block the next guard check on receipt without waiting for the 60s timer.
  const h2 = permitHarness(t, 'probe-immediate-close');
  await h2.status();
  assert.equal(h2.guard(), undefined);
  h2.parent.verification_status = 'verified';
  await h2.status();
  assert.ok(h2.guard(), 'closed parent job must immediately revoke in-memory permit');
});

test('PR #264 must-fix 2a: direct delivery inside a per-job slot commits and merges into intent and main branches', async t => {
  const fixture = createTempRepo('probe-slot-merge');
  const quote = '修订 src/a.txt 文案';
  const log = [userEvent(quote)];
  const planner = { closures: 0, rounds: 1, policy: { trustedTools: new Map([['update_goal', () => {}]]), authorize: async () => ({ allowed: true, version: 'p' }) } };
  const h = createPluginHarness({ ...fixture, sessionId: 'session-1122aa33-planner', log, planner });
  t.after(h.dispose);
  const run = (tool, args) => h.tools.get(tool).execute(args, h.exec);
  await run('codex_intent', { action: 'open', quote, tag: '修订文案' });
  const { job_id } = await run('codex_run', { engine: 'gemini', task: quote, acceptance: ['文案已修订'], intent_id: 'I1',
    cwd: fixture.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'] });
  const parent = h.jobs.get(job_id);
  Object.assign(parent, { status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full', report_status: 'missing',
    refusal: { reason: 'reply', excerpt: '无法完成该文案修订' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, scope: ['src'], scope_paths: [path.join(parent.cwd, 'src')],
    diff_status: 'empty', out_of_scope: [], finished_at: Date.now() / 1000, structured: undefined });
  delete parent.report;
  parent.context.routing.planner_authorized = false;
  parent.log_dir = '/jobs/parent';
  const status = id => run('codex_status', { job_id: id, wait_seconds: 0 });
  assert.match((await status(job_id)).next, /临时许可/);
  // DeepSeek edits the slot (the permit cwd)
  writeFileSync(path.join(parent.cwd, 'src/a.txt'), '修订\n');
  const started = await run('codex_verify', { job_id, wait_seconds: 0 });
  const check = h.jobs.get(started.job_id);
  Object.assign(check, { status: 'completed', execution_status: 'completed', report_status: 'valid',
    task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' }, finished_at: check.started_at + 0.1,
    structured: { ...check.report, criteria: [{ criterion: '文案已修订', evidence: 'src/a.txt:1', status: 'met' }] } });
  delete check.report;
  const closed = await status(check.job_id);
  assert.equal(parent.verification.planner_resolution.outcome, 'direct_delivered');
  assert.match(closed.next, /直接交付|已交付/);
  const again = await status(job_id);
  assert.doesNotMatch(again.next, /未完成.*retained|因 dirty 保留/);
  const slots = Object.values(h.readJobWorktrees().slots).flat().filter(s => s.job_id === job_id || s.last_job_id === job_id);
  assert.ok(slots.every(s => s.status === 'idle'), `slot must be recycled after merge, got: ${JSON.stringify(slots)}`);
  const intentBranch = parent.context.routing.worktree_intent_branch;
  const mainContent = git(fixture.repo, 'show', 'main:src/a.txt');
  const intentContent = gitOk(fixture.repo, 'rev-parse', '--verify', `refs/heads/${intentBranch}`)
    ? git(fixture.repo, 'show', `${intentBranch}:src/a.txt`) : null;
  assert.equal(mainContent === '修订\n' || intentContent === '修订\n', true,
    `expected updated src/a.txt on main (${JSON.stringify(mainContent)}) or ${intentBranch} (${JSON.stringify(intentContent)})`);
});

test('PR #264 must-fix 2b: direct delivery merge failure retains slot and reports honestly without claiming delivered', async t => {
  const fixture = createTempRepo('probe-slot-merge-fail');
  const quote = '修订 src/a.txt 文案';
  const log = [userEvent(quote)];
  const planner = { closures: 0, rounds: 1, policy: { trustedTools: new Map([['update_goal', () => {}]]), authorize: async () => ({ allowed: true, version: 'p' }) } };
  const h = createPluginHarness({ ...fixture, sessionId: 'session-1122aa33-planner', log, planner });
  t.after(h.dispose);
  const run = (tool, args) => h.tools.get(tool).execute(args, h.exec);
  await run('codex_intent', { action: 'open', quote, tag: '修订文案' });
  const { job_id } = await run('codex_run', { engine: 'gemini', task: quote, acceptance: ['文案已修订'], intent_id: 'I1',
    cwd: fixture.repo, write: true, scope: ['src/a.txt'], required_writes: ['src/a.txt'] });
  const parent = h.jobs.get(job_id);
  Object.assign(parent, { status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full', report_status: 'missing',
    refusal: { reason: 'reply', excerpt: '无法完成该文案修订' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, scope: ['src/a.txt'], scope_paths: [path.join(parent.cwd, 'src/a.txt')],
    diff_status: 'empty', out_of_scope: [], finished_at: Date.now() / 1000, structured: undefined });
  delete parent.report;
  parent.context.routing.planner_authorized = false;
  parent.log_dir = '/jobs/parent';
  const status = id => run('codex_status', { job_id: id, wait_seconds: 0 });
  assert.match((await status(job_id)).next, /临时许可/);
  // Edit both allowed file and out-of-scope file so mergeJobToIntent blocks with unexpected_changes.
  writeFileSync(path.join(parent.cwd, 'src/a.txt'), '修订\n');
  writeFileSync(path.join(parent.cwd, 'src/protected.txt'), 'out-of-scope\n');
  const started = await run('codex_verify', { job_id, wait_seconds: 0 });
  const check = h.jobs.get(started.job_id);
  Object.assign(check, { status: 'completed', execution_status: 'completed', report_status: 'valid',
    task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' }, finished_at: check.started_at + 0.1,
    structured: { ...check.report, criteria: [{ criterion: '文案已修订', evidence: 'src/a.txt:1', status: 'met' }] } });
  delete check.report;
  const closed = await status(check.job_id);
  assert.doesNotMatch(closed.next, /直接交付|已交付/, `merge failure must not claim delivered: ${closed.next}`);
  assert.match(closed.next, /槽|工作区/);
  assert.match(closed.next, /unexpected_changes|并回失败|未能并回/);
  const slots = Object.values(h.readJobWorktrees().slots).flat().filter(s => s.job_id === job_id);
  assert.equal(slots.length, 1, 'slot must remain retained on merge failure');
  assert.notEqual(slots[0].status, 'idle');
  assert.equal(git(fixture.repo, 'show', 'main:src/a.txt'), 'a-initial\n');
});

test('PR #264 must-fix 3: expired permit on planner-fallback candidate falls back to owner confirmation and goal completion', async t => {
  const fixture = createTempRepo('probe-expired-confirm');
  const quote = '修订 src/a.txt 文案';
  const log = [userEvent(quote)];
  const planner = { closures: 0, rounds: 1, policy: { trustedTools: new Map([['update_goal', () => {}]]), authorize: async () => ({ allowed: true, version: 'p' }) } };
  const h = createPluginHarness({ ...fixture, sessionId: 'session-1122aa33-planner', log, planner });
  t.after(h.dispose);
  const run = (tool, args) => h.tools.get(tool).execute(args, h.exec);
  await run('codex_intent', { action: 'open', quote, tag: '修订文案' });
  const { job_id } = await run('codex_run', { engine: 'gemini', task: quote, acceptance: ['文案已修订'], intent_id: 'I1',
    cwd: fixture.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'] });
  const parent = h.jobs.get(job_id);
  Object.assign(parent, { status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full', report_status: 'missing',
    refusal: { reason: 'reply', excerpt: '无法完成该文案修订' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, scope: ['src'], scope_paths: [path.join(parent.cwd, 'src')],
    diff_status: 'empty', out_of_scope: [], finished_at: Date.now() / 1000, structured: undefined });
  delete parent.report;
  parent.log_dir = '/jobs/parent';
  parent.context.routing.writable_roots = undefined;
  parent.task_options.writable_roots = ['x'];
  const status = id => run('codex_status', { job_id: id, wait_seconds: 0 });
  assert.match((await status(job_id)).next, /临时许可/);
  const later = Date.now() + 4 * 3600_000 + 5000;
  t.mock.method(Date, 'now', () => later);
  // Without genuine owner confirmation, codex_review must still reject (not weakened).
  await assert.rejects(
    run('codex_review', { job_id, status: 'accepted_deviations', notes: '用户确认按偏差结案',
      criteria: [{ index: 1, status: 'blocked', evidence: '拒答', accepted: '用户确认' }] }),
    /确认|本人/,
  );
  // With genuine owner confirmation (refusal + open item 1), codex_review must succeed and update_goal complete must pass.
  log.push(userEvent(`确认接受 ${job_id} 原拒答\n确认接受 ${job_id} 第 1 条未满足`, later));
  const reviewed = await run('codex_review', { job_id, status: 'accepted_deviations', notes: '用户确认按偏差结案',
    criteria: [{ index: 1, status: 'blocked', evidence: '拒答', accepted: '用户确认' }] });
  assert.equal(reviewed.verification_status, 'accepted_deviations');
  assert.equal(parent.verification_status, 'accepted_deviations');
  log.push({ type: 'tool/call', time: later + 1000, data: { name: 'codex_run' } });
  const completeGoal = () => h.execute({ ...h.exec, name: 'update_goal',
    arguments: { action: 'complete', goal_id: 'G-expired', revision: 1, acknowledge_open_items: true } }, async () => ({ success: true }));
  // First attempt records pending open-item confirmation for the goal (proves closeoutCheck/deliveryReviewBlock already passed).
  const askGoal = await completeGoal();
  assert.match(askGoal.error?.message ?? '', /由用户确认这些未完成项/);
  log.push(userEvent('全部接受', later + 2000));
  const goalRes = await completeGoal();
  assert.equal(goalRes.success, true, goalRes.error?.message);
});

test('PR #264 must-fix 4: permit issuance ignores transient model projection mismatch and explicitly reports when slot is lost', async t => {
  // Part A: transient model projection mismatch (pending.reasoningEffort !== lastUsed.reasoningEffort) must still keep slot and issue permit.
  const fixtureA = createTempRepo('probe-transient-model');
  const quote = '修订 src/a.txt 文案';
  const logA = [userEvent(quote)];
  const used = { provider: 'magpie', model: 'group/deepseek', reasoningEffort: 'medium' };
  const plannerA = {
    closures: 0, rounds: 1,
    model: { current: () => used, readState: () => ({ lastUsed: used, pending: { reasoningEffort: 'high' } }) },
    policy: { trustedTools: new Map([['update_goal', () => {}]]), authorize: async () => ({ allowed: true, version: 'p' }) },
  };
  const hA = createPluginHarness({ ...fixtureA, sessionId: 'session-1122aa33-transient', log: logA, planner: plannerA });
  t.after(hA.dispose);
  const runA = (tool, args) => hA.tools.get(tool).execute(args, hA.exec);
  await runA('codex_intent', { action: 'open', quote, tag: '修订文案' });
  const { job_id: jobIdA } = await runA('codex_run', { engine: 'gemini', task: quote, acceptance: ['文案已修订'], intent_id: 'I1',
    cwd: fixtureA.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'] });
  const parentA = hA.jobs.get(jobIdA);
  Object.assign(parentA, { status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full', report_status: 'missing',
    refusal: { reason: 'reply', excerpt: '无法完成该文案修订' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, scope: ['src'], scope_paths: [path.join(parentA.cwd, 'src')],
    diff_status: 'empty', out_of_scope: [], finished_at: Date.now() / 1000, structured: undefined });
  delete parentA.report;
  parentA.context.routing.planner_authorized = false;
  parentA.log_dir = '/jobs/parentA';
  const resA = await runA('codex_status', { job_id: jobIdA, wait_seconds: 0 });
  assert.match(resA.next, /临时许可/, `transient model projection mismatch must not block permit: ${resA.next}`);
  assert.equal(plannerA.guard({ ...hA.exec, name: 'write', arguments: { path: path.join(parentA.cwd, 'src/a.txt') } }), undefined);
  const slotA = Object.values(hA.readJobWorktrees().slots).find(s => s.job_id === jobIdA);
  assert.ok(slotA && slotA.status !== 'idle', `slot must be preserved for direct permit, got: ${JSON.stringify(Object.values(hA.readJobWorktrees().slots))}`);

  // Part B: if slot was already recycled/lost and fallback cannot take over, receipt must explicitly state 未能转交 DeepSeek (never silent).
  const fixtureB = createTempRepo('probe-lost-slot');
  const logB = [userEvent(quote)];
  const plannerB = { closures: 0, rounds: 1, policy: { trustedTools: new Map([['update_goal', () => {}]]), authorize: async () => ({ allowed: true, version: 'p' }) } };
  const hB = createPluginHarness({ ...fixtureB, sessionId: 'session-1122aa33-lostslot', log: logB, planner: plannerB });
  t.after(hB.dispose);
  const runB = (tool, args) => hB.tools.get(tool).execute(args, hB.exec);
  await runB('codex_intent', { action: 'open', quote, tag: '修订文案' });
  const { job_id: jobIdB } = await runB('codex_run', { engine: 'gemini', task: quote, acceptance: ['文案已修订'], intent_id: 'I1',
    cwd: fixtureB.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'] });
  const parentB = hB.jobs.get(jobIdB);
  Object.assign(parentB, { status: 'failed', execution_status: 'failed', sandbox: 'workspace-write',
    task_options: { engine: 'gemini' }, error_kind: 'model_refused', refusal_scope: 'full', report_status: 'missing',
    refusal: { reason: 'reply', excerpt: '无法完成该文案修订' }, direct_refusal_eligible: true,
    files_changed: [], files_changed_total: 0, scope: ['src'], scope_paths: [path.join(parentB.cwd, 'src')],
    diff_status: 'empty', out_of_scope: [], finished_at: Date.now() / 1000, structured: undefined });
  delete parentB.report;
  parentB.context.routing.planner_authorized = false;
  parentB.log_dir = '/jobs/parentB';
  // Simulate slot already recycled to idle (e.g. resolveExecutionOwner returned undefined during earlier settlement).
  const wtFile = path.join(fixtureB.stateDir, 'job-worktrees.json');
  const wtData = JSON.parse(readFileSync(wtFile, 'utf8'));
  for (const s of Object.values(wtData.slots)) {
    if (s.job_id === jobIdB) Object.assign(s, { status: 'idle', owner: null, job_id: null, session_owner: null });
  }
  writeFileSync(wtFile, JSON.stringify(wtData));
  const resB = await runB('codex_status', { job_id: jobIdB, wait_seconds: 0 });
  assert.match(resB.next, /临时许可|未能转交 DeepSeek/, `lost slot must either still issue permit or explicitly say 未能转交 DeepSeek: ${resB.next}`);
  if (/未能转交 DeepSeek/.test(resB.next)) {
    assert.match(resB.next, /槽位|工作区/);
  }
});
