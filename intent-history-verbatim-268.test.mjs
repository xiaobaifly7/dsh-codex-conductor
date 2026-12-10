import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { apply } from './index.mjs';
import { createAliases } from './handover.mjs';
import { createIntentStore, createAutoResolveStore, buildSessionIntents, computeAllIntentStates, computeIntentState, formatInheritedIntentsSection, indexSessionUtterances, validateQuoteAgainstUtterance, USER_ONLY_MERGE_REASONS } from './intent.mjs';
import { createMergeHealthStore, createPurposeStore } from './purpose.mjs';

import { deriveSession } from './derive.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-history-268-')));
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
  ownerDecisions = 'planner',
  perJob = true,
  defaultEngine = 'codex',
  autoVerify = 'off',
  taskBriefGuard = 'block',
}) {
  const tools = new Map();
  const handlers = {};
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
    on: (name, fn) => { (handlers[name] ??= []).push(fn); return () => {}; },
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
      stateDir,
      ownerDecisions,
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
    handlers,
    agentsMap,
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

function historyStore(name) {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  const store = createIntentStore(dir);
  for (const [i, text] of ['修复导出脚本', '修改按钮颜色', '取消旧功能'].entries()) {
    store.open('session-parent', { utterance: { u: `u${i + 1}`, text, at: '2026-12-08T00:00:00Z' } });
  }
  store.drop('session-parent', { intent_id: 'I3', utterance: { u: 'u4', text: '取消旧功能', at: '2026-12-08T00:01:00Z' } });
  const states = new Map([['I1', 'done'], ['I2', 'running'], ['I3', 'dropped']]);
  const snapshots = new Map(store.get('session-parent').intents.map(i => [i.id, { ...i, state: states.get(i.id) }]));
  return { store, dir, states, snapshots };
}

for (const mode of ['handover', 'derive']) {
  test(`A: ${mode} inherits complete history and reopens terminal history only with append`, () => {
    const { store, states, snapshots } = historyStore(mode);
    const parent = store.get('session-parent');
    const child = store.inherit('session-parent', 'session-child', { mode, statesById: states, snapshotById: snapshots });
    assert.deepEqual(child.intents.map(i => i.id), ['I1', 'I2', 'I3']);
    for (let n = 0; n < 3; n++) {
      assert.equal(child.intents[n].tag, parent.intents[n].tag);
      assert.equal(child.intents[n].lifecycle, parent.intents[n].lifecycle);
      assert.deepEqual(child.intents[n].verbatim, parent.intents[n].verbatim.map(v => ({ ...v, session: 'session-parent' })));
      assert.equal(computeIntentState(child.intents[n]).state, states.get(child.intents[n].id));
    }
    const args = { intent_id: 'I1', utterance: { u: 'u5', text: '目的 1：再修复导出脚本', at: '2026-12-08T00:02:00Z' } };
    const same = store.append('session-parent', args);
    const inherited = store.append('session-child', args);
    const completedFacts = { jobs: [{ job_id: 'done', status: 'completed', verification_status: 'verified', context: { write: true } }], unmergedCommits: 0 };
    assert.equal(computeIntentState(same, completedFacts).state, 'done');
    assert.equal(inherited.verbatim.at(-1).quote, same.verbatim.at(-1).quote);
    assert.equal(inherited.verbatim.at(-1).session, 'session-child');
    assert.equal(computeIntentState({ ...child.intents[0], lifecycle: 'dropped' }).state, 'dropped');
    assert.equal(computeIntentState(inherited).state, 'queued');
    assert.equal(computeIntentState(inherited, { jobs: [{ job_id: 'new', status: 'running', context: { write: true } }] }).state, 'running');
    const reopened = store.append('session-child', { ...args, intent_id: 'I3' });
    assert.equal(reopened.lifecycle, 'active');
    assert.equal(computeIntentState(reopened).state, 'queued');
    assert.throws(() => store.append('session-parent', { ...args, intent_id: 'I3' }), /已作废/);
    assert.equal(store.open('session-child', { utterance: args.utterance }).id, 'I4');
    const second = store.inherit('session-child', 'session-grandchild', { mode });
    assert.equal(second.intents[0].verbatim[0].session, 'session-parent');
    assert.equal(second.intents[0].verbatim.at(-1).session, 'session-child');
  });
}

test('A: inherited brief keeps finished history compact and active quotes complete', () => {
  const { snapshots } = historyStore('brief');
  const brief = formatInheritedIntentsSection([...snapshots.values()]).join('\n');
  assert.match(brief, /I1｜修复导出脚本/);
  assert.match(brief, /I3｜取消旧功能/);
  assert.match(brief, /用户原话.*修改按钮颜色/);
  assert.doesNotMatch(brief, /用户原话.*修复导出脚本/);
  assert.doesNotMatch(brief, /用户原话.*取消旧功能/);
});

test('A: deriveSession carries completed and dropped history through real entry point', async () => {
  const { store, dir } = historyStore('derive-entry');
  // No live jobs: use an already inherited completed snapshot as the parent's history.
  store.inherit('session-parent', 'session-derived-parent', {
    statesById: new Map([['I1', 'done'], ['I2', 'done'], ['I3', 'dropped']]), mode: 'derive',
  });
  let prompt = '';
  const controller = {
    create: async () => ({ sessionId: 'session-derived-child' }),
    prompt: async (...args) => { prompt = JSON.stringify(args); return { status: 'ok' }; },
  };
  await deriveSession({ ctx: { get: name => name === 'sessionController' ? controller : null },
    from: 'session-derived-parent', parentAgent: { session: { header: {}, log: [] } },
    args: { purpose: '继续检查', task: '检查导出', context: '已有完成的目的' },
    stateDirectory: dir, intentStore: store, purposeStore: createPurposeStore(dir),
  });
  assert.deepEqual(store.get('session-derived-child').intents.map(i => i.id), ['I1', 'I2', 'I3']);
  assert.match(prompt, /I1/);
});

for (const [label, text, quote, expected] of [
  ['whole message', '  用户原话：A  B\nC  ', '用户原话：A B C', '  用户原话：A  B\nC  '],
  ['substring', '前缀；用户原话：A  B\r\nC；后缀', '用户原话：A B C', '用户原话：A  B\r\nC'],
  ['tabs and unicode', '前；修复😀\t\t导出\n脚本；后', '修复😀 导出 脚本', '修复😀\t\t导出\n脚本'],
  ['first occurrence', '修复  导出；修复\n导出', '修复 导出', '修复  导出'],
  ['default whole', '  修复\r\n导出  ', undefined, '  修复\r\n导出  '],
]) {
  test(`B: ${label} stores source bytes in open, append, drop and inheritance`, () => {
    const dir = path.join(tmp, `verbatim-${label}`);
    const store = createIntentStore(dir);
    const utterance = { u: 'u1', text, at: '2026-12-08T00:00:00Z' };
    assert.equal(validateQuoteAgainstUtterance(utterance, quote), expected);
    const item = store.open('parent', { utterance, quote });
    store.append('parent', { intent_id: item.id, utterance, quote });
    store.drop('parent', { intent_id: item.id, utterance, quote });
    const child = store.inherit('parent', 'child');
    assert.deepEqual(child.intents[0].verbatim.map(v => v.quote), [expected, expected, expected]);
    assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).child.intents[0].verbatim[0].quote, expected);
    assert.throws(() => validateQuoteAgainstUtterance(utterance, '完全不同的改写'), /不允许改写/);
  });
}

test('B/C: planner and plugin messages cannot become user quotes', async () => {
  const text = '第 2 行写成 A+B';
  const events = [userEvent('修复导出'), { ...userEvent(text), type: 'assistant/message' },
    { ...userEvent(text), data: { ...userEvent(text).data, role: 'assistant' } },
    { ...userEvent(text), data: { ...userEvent(text).data, source: { kind: 'plugin' } } }];
  assert.deepEqual(indexSessionUtterances(events).map(u => u.text), ['修复导出']);
  const { repo, stateDir, wtRoot } = createTempRepo('fake-quote');
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'session-fake-quote', log: events });
  try {
    await assert.rejects(h.tools.get('codex_intent').execute({ action: 'open', quote: text }, h.exec), /不允许改写/);
  } finally { h.dispose(); }
});

for (const ownerDecisions of ['planner', 'owner']) {
  test(`C: ${ownerDecisions} contradiction decision uses separate record and guarded retry`, async () => {
    const { repo, stateDir, wtRoot } = createTempRepo(`decision-${ownerDecisions}`);
    const sid = `session-decision-${ownerDecisions}`;
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: sid, ownerDecisions,
      log: [userEvent('把 shared.txt 第 2 行改成 A；把 shared.txt 第 2 行改成 B')] });
    try {
      const tool = h.tools.get('codex_intent');
      await tool.execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 A', tag: '第2行改成A' }, h.exec);
      await tool.execute({ action: 'open', quote: '把 shared.txt 第 2 行改成 B', tag: '第2行改成B' }, h.exec);
      const one = await h.runAndCompleteWrite({ intent_id: 'I1', task: '改 shared.txt 第 2 行为 A', scope: ['shared.txt'] }, ({ cwd }) => writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nA\nline3\n'));
      const two = await h.runAndCompleteWrite({ intent_id: 'I2', task: '改 shared.txt 第 2 行为 B', scope: ['shared.txt'] }, ({ cwd }) => writeFileSync(path.join(cwd, 'shared.txt'), 'line1\nB\nline3\n'));
      await h.reviewJob(one.jobId);
      await h.reviewJob(two.jobId);
      const ar = h.autoResolveStarts[0];
      assert.ok(ar);
      ar.status = ar.execution_status = 'failed';
      ar.report = ar.structured = { summary: '互相矛盾', criteria: [], files_changed: [], deviations: [], unresolved: [],
        blockers: [{ kind: 'task_conflict', id: 'AUTO_RESOLVE_CONTRADICTORY_INTENTS', message: 'A 与 B 矛盾', question: '如何合并', resolution: '' }] };
      const settled = await h.tools.get('codex_status').execute({ job_id: ar.job_id, wait_seconds: 0 }, h.exec);
      const original = JSON.parse(readFileSync(path.join(stateDir, 'session-intents.json'), 'utf8'))[sid].intents;
      const decision = { action: 'decide', intent_id: 'I2', decision: '第 2 行写成 A+B', reason: '同时保留两个目的的有效改动' };
      if (ownerDecisions === 'owner') {
        assert.match(settled.next, /等你|用户/);
        await assert.rejects(tool.execute(decision, h.exec), /ownerDecisions.*planner/);
        assert.equal(h.autoResolveStarts.length, 1);
        return;
      }
      assert.doesNotMatch(settled.next, /请通知用户拍板/);
      assert.match(settled.next, /规划端.*decide/);
      await assert.rejects(tool.execute({ ...decision, reason: '' }, h.exec), /理由|reason/);
      const res = await tool.execute(decision, h.exec);
      assert.match(res.echo, /规划端已代你决定：第 2 行写成 A\+B.*同时保留/);
      assert.equal(h.autoResolveStarts.length, 2);
      const retry = h.autoResolveStarts[1];
      assert.match(retry.context.task, /规划端决定/);
      assert.match(retry.context.task, /第 2 行写成 A\+B/);
      assert.match(retry.context.task, /同时保留两个目的的有效改动/);
      assert.match(retry.context.task, /用户原话.*优先|不得.*覆盖.*用户/);
      const afterDecision = JSON.parse(readFileSync(path.join(stateDir, 'session-intents.json'), 'utf8'))[sid].intents;
      assert.deepEqual(afterDecision.map(i => i.verbatim), original.map(i => i.verbatim));
      assert.equal(afterDecision[1].planner_decisions[0].decision, decision.decision);
      assert.match(JSON.stringify(await h.fetchPanelIntents()), /规划端已代你决定/);
      try { git(retry.cwd, 'merge', '--no-commit', '--no-ff', 'main'); } catch (error) {
        assert.equal(error.status, 1); // Expected content conflict.
      }
      writeFileSync(path.join(retry.cwd, 'shared.txt'), 'line1\nA+B\nline3\n');
      retry.worktree_commit = commitAll(retry.cwd, 'resolve with planner decision');
      retry.status = retry.execution_status = 'completed';
      retry.files_changed = ['shared.txt'];
      retry.report.files_changed = retry.structured.files_changed = ['shared.txt'];
      await h.tools.get('codex_status').execute({ job_id: retry.job_id, wait_seconds: 0 }, h.exec);
      await h.reviewJob(retry.job_id);
      assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line1\nA+B\nline3\n');
      const final = await tool.execute({ action: 'list' }, h.exec);
      assert.equal(final.intents.find(i => i.id === 'I2').state, 'done');
      assert.deepEqual(final.intents.map(i => i.verbatim), original.map(i => i.verbatim));
      assert.equal(final.intents[1].planner_decisions.length, 1);
      const inherited = createIntentStore(stateDir).inherit(sid, 'session-decision-successor', {
        statesById: new Map(final.intents.map(i => [i.id, i.state])),
      });
      assert.deepEqual(inherited.intents[1].planner_decisions, final.intents[1].planner_decisions);
    } finally { h.dispose(); }
  });
}


test('A: complete derived history retains Gemini identities and planner decisions together', () => {
  const { store, dir, states, snapshots } = historyStore('combined-derived-metadata');
  const decision = store.decide('session-parent', { intent_id: 'I1', decision: '保留导出结果', reason: '沿用已验收行为' });
  const identities = [{ id: 'gemini-done', session: 'session-parent' }];
  snapshots.get('I1').gemini_writes = identities;
  store.inherit('session-parent', 'session-child', { mode: 'derive', statesById: states, snapshotById: snapshots });
  const child = createIntentStore(dir).get('session-child');
  assert.deepEqual(child.intents.map(i => i.id), ['I1', 'I2', 'I3']);
  assert.deepEqual(child.intents[0].inherited_gemini_writes, identities);
  assert.deepEqual(child.intents[0].planner_decisions, [decision]);
  assert.equal(computeIntentState(child.intents[0]).state, 'done');
  const grandchild = store.inherit('session-child', 'session-grandchild', { mode: 'derive' });
  assert.deepEqual(grandchild.intents[0].inherited_gemini_writes, identities);
  assert.deepEqual(grandchild.intents[0].planner_decisions, [decision]);
});

test('C: planner decision waits for the in-flight failure callback before retrying', async () => {
  const source = readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('  async function attemptAutoResolveConflict(');
  const end = source.indexOf('  async function onAutoResolveJobFailed(', start);
  assert.ok(start >= 0 && end > start);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const key = 'repo::conv::I1';
  const inFlightAutoResolves = new Map([[key, pending]]);
  const calls = [];
  const plannerDecision = { decision: '保留双方', reason: '满足两个目的' };
  const context = vm.createContext({
    disposed: false, cfg: { worktree: { perJob: true } },
    canonicalIntentId: id => id, realPathKey: value => value,
    sanitizeAutoResolveConflictFiles: files => files, inFlightAutoResolves,
    autoResolveStore: { findActiveForIntent: () => null },
    _attemptAutoResolveConflictUnlocked: async args => {
      assert.equal(inFlightAutoResolves.has(key), false, 'old failure callback must release its lock first');
      calls.push(args);
      return { status: 'dispatched' };
    },
  });
  vm.runInContext(source.slice(start, end), context);
  const result = context.attemptAutoResolveConflict({
    owner: 'session', entry: { repo: 'repo', branch: 'conv', status: 'open' }, intentId: 'I1',
    intentBranch: 'intent/I1', targetBranch: 'main', files: ['file.js'], plannerDecision,
  });
  await Promise.resolve();
  assert.equal(calls.length, 0);
  inFlightAutoResolves.delete(key);
  release();
  assert.equal((await result).status, 'dispatched');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].plannerDecision, plannerDecision);
  assert.equal(inFlightAutoResolves.size, 0);
});


test('review: inherited terminal intents require append and never track old live work', async t => {
  await t.test('empty child cannot dispatch history; append enables only that intent', async () => {
    const { repo, stateDir, wtRoot } = createTempRepo('review-history-dispatch');
    const store = createIntentStore(stateDir);
    for (const text of ['修复导出', '检查导出']) store.open('PARENT', { utterance: { u: 'u1', text } });
    store.inherit('PARENT', 'CHILD', { mode: 'derive', statesById: new Map([['I1', 'done'], ['I2', 'done']]) });
    const log = [];
    const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'CHILD', log, taskBriefGuard: 'off' });
    try {
      const args = { intent_id: 'I1', write: true, task: '继续修改 shared.txt 的导出实现并检查结果', scope: ['shared.txt'], acceptance: ['修改准确'] };
      await assert.rejects(h.tools.get('codex_run').execute(args, h.exec), /历史|继承.*完成|append/);
      assert.equal(h.jobs.size, 0, 'rejection happens before creating a job');
      log.push(userEvent('目的 1：继续修改导出'));
      await h.tools.get('codex_intent').execute({ action: 'append', intent_id: 'I1' }, h.exec);
      const started = await h.tools.get('codex_run').execute(args, h.exec);
      assert.ok(started.job_id);
      assert.equal((await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec)).intents[0].state, 'running');
    } finally { h.dispose(); }
  });
  await t.test('completed dependencies and old continuations remain historical through deriveSession', async () => {
    const { repo, stateDir } = createTempRepo('review-history-tracking');
    const store = createIntentStore(stateDir);
    store.open('PARENT', { utterance: { u: 'u1', text: '修复基础功能' } });
    store.open('PARENT', { utterance: { u: 'u2', text: '检查后续功能' }, depends_on: ['I1'] });
    const jobs = ['I1', 'I2'].map((id, n) => ({ job_id: `old-${id}`, status: 'completed', verification_status: 'verified', started_at: n + 1, context: { owner: 'PARENT', intent_id: id, write: false } }));
    const calls = [];
    const conductor = { list: async args => { calls.push(args); return { eof: true, jobs: jobs.filter(j => args.owner ? j.context.owner === args.owner : args.job_ids?.includes(j.job_id)) }; } };
    await deriveSession({ ctx: { get: name => name === 'sessionController' ? { create: async () => ({ sessionId: 'CHILD' }), prompt: async () => ({}) } : null },
      from: 'PARENT', parentAgent: { id: 'PARENT', session: { header: { cwd: repo }, log: [] } },
      args: { purpose: '查看历史', task: '检查完成结果', context: '不重跑任务' }, stateDirectory: stateDir,
      intentStore: store, purposeStore: createPurposeStore(stateDir), conductor });
    assert.deepEqual(store.get('CHILD').inherited_job_ids ?? [], [], 'completed task IDs must not seed live inheritance');
    const legacy = store.all();
    legacy.CHILD.inherited_job_ids = ['old-I1', 'old-I2'];
    legacy.CHILD.job_links = { 'old-I1': 'I1', 'old-I2': 'I2' };
    legacy.CHILD.intents[0].inherited_gemini_writes = [{ id: 'old-gemini', session: 'PARENT' }];
    writeFileSync(store.file, JSON.stringify(legacy));
    jobs.push({ job_id: 'retry-I1', status: 'running', context: { owner: 'PARENT', intent_id: 'I1', write: false, continuation: { parent_job_id: 'old-I1' } } });
    calls.length = 0;
    const result = await buildSessionIntents({ sessionId: 'CHILD', stateDirectory: stateDir, intentStore: store, conductor, includeJobIds: true, activeGeminiWrites: [{ id: 'old-gemini', session: 'PARENT', intent_id: 'I1' }] });
    assert.deepEqual(result.intents.map(i => i.state), ['done', 'done']);
    assert.deepEqual(result.job_ids_by_intent, { I1: [], I2: [] });
    assert.equal(calls.some(c => c.owner === 'PARENT' || c.job_ids?.includes('old-I1')), false);
    store.append('CHILD', { intent_id: 'I1', utterance: { u: 'u1', text: '目的 1：重新检查基础功能' } });
    assert.equal(store.get('CHILD').job_links['old-I1'], undefined);
    assert.equal(store.get('CHILD').intents[0].inherited_gemini_writes, undefined);
    const computed = computeAllIntentStates(store.get('CHILD').intents, { I1: { jobs: [{ job_id: 'new', status: 'running', context: { write: false } }] } });
    assert.equal(computed.get('I1').state, 'running');
    assert.equal(computed.get('I2').state, 'done', 'completed I2 is not requeued by its restarted dependency');
  });
});

test('review: retired intent mutations reject before touching either persisted store', async t => {
  const { repo, stateDir, wtRoot } = createTempRepo('review-retired-mutations');
  const store = createIntentStore(stateDir);
  store.open('OLD', { utterance: { u: 'u1', text: '修复导出功能' } });
  const ar = createAutoResolveStore(stateDir);
  const entry = { repo, branch: 'conv-old', base_branch: 'main', path: repo, status: 'open' };
  const h = createPluginHarness({ repo, stateDir, wtRoot, sessionId: 'OLD', log: [userEvent('继续修改导出')] });
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({ 'OLD::fixture': entry }));
  ar.markContradictory({ sessionId: 'OLD', repo, convBranch: entry.branch, intentId: 'I1', intentBranch: 'intent/old/I1', targetBranch: 'main', files: ['shared.txt'], conflictKey: 'conflict-old', ownerDecisions: 'planner' });
  createAliases(stateDir).link('OLD', 'NEXT');
  h.jobs.set('old-job', { job_id: 'old-job', status: 'completed', context: { owner: 'OLD', intent_id: 'I1', write: false } });
  const files = [store.file, ar.file];
  const before = files.map(file => readFileSync(file, 'utf8'));
  const actions = [
    { action: 'decide', intent_id: 'I1', decision: '保留双方', reason: '兼顾两个要求' },
    { action: 'append', intent_id: 'I1' }, { action: 'drop', intent_id: 'I1' },
    { action: 'relink', intent_id: 'I1', job_id: 'old-job' },
  ];
  try {
    for (const args of actions) {
      await t.test(`${args.action}: direct handler rejects old owner with zero writes`, async () => {
        try {
          await assert.rejects(h.tools.get('codex_intent').execute(args, h.exec), /交接|属主|NEXT/);
          assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), before);
        } finally { files.forEach((file, n) => writeFileSync(file, before[n])); }
      });
      await t.test(`${args.action}: handover middleware blocks before the tool body`, async () => {
        let reached = false;
        const exec = { ...h.exec, name: 'codex_intent', arguments: JSON.stringify(args) };
        let next = async () => { reached = true; return {}; };
        for (const hook of [...h.handlers['tools/execute']].reverse()) { const following = next; next = () => hook(exec, following); }
        const res = await next();
        assert.equal(reached, false);
        assert.equal(res.isError, true);
        assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), before);
      });
      h.agentsMap.set('NEXT', { id: 'NEXT', status: 'idle', session: { header: {}, log: [] } });
    }
    assert.equal((await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec)).intents[0].id, 'I1');
    await t.test('owner unavailable while waiting for retry leaves contradiction unchanged', async () => {
      const source = readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');
      const start = source.indexOf('  async function _attemptAutoResolveConflictUnlocked(');
      const end = source.indexOf('  async function attemptAutoResolveConflict(', start);
      let resets = 0;
      const context = {
        cfg: { ownerDecisions: 'planner' }, aliases: {}, lastSuccessor: () => 'NEXT',
        intentStore: { resolve: () => ({ intents: [{ id: 'I1', lifecycle: 'active' }] }) },
        autoResolveStore: { findActiveForIntent: () => null, getConflict: () => ({ status: 'contradictory' }), resetContradiction: () => { resets++; } },
        sanitizeAutoResolveConflictFiles: files => files, autoResolveConflictKey: () => 'conflict',
        resolveExecutionOwner: async () => null,
      };
      const attempt = vm.runInNewContext(`${source.slice(start, end)}\n_attemptAutoResolveConflictUnlocked`, context);
      const result = await attempt({ owner: 'OLD', entry, cid: 'I1', intentBranch: 'intent/old/I1', files: ['shared.txt'],
        plannerDecision: { decision: '保留双方', reason: '兼顾要求' } });
      assert.equal(result.status, 'owner_unavailable');
      assert.equal(resets, 0);
    });
  } finally { h.dispose(); }
});
