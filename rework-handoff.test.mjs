import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { permitFindings } from './planner-fallback.mjs';

// 返工满额自动转交 DeepSeek：满 maxReworkRounds 轮仍有实质问题时，核验回执里直接签发 rework_exhausted 许可；
// 签发不成就写明“未能转交”并自动按偏差结案，全程不等用户发话。

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const OWNER = 'session-rework-handoff-1';
const ACCEPTANCE = ['src/a.txt 写入最终文案', 'src/b.txt 与 a.txt 一致'];
const EARLY = 50; // 本人消息早于整条返工链（秒）

// 与 runner refusal_snapshot、插件 permitSnapshot 同一投影。
const snapshot = job => createHash('sha256').update(JSON.stringify([
  job.job_id, job.started_at, job.finished_at, job.attempt, job.thread_id, job.conversation_id,
  job.context?.acceptance, job.context?.must_verify, (job.structured ?? job.report)?.criteria,
  (job.structured ?? job.report)?.deviations, job.out_of_scope ?? [],
  job.context.owner, job.context.task, job.context.routing?.intent_id,
  job.refusal_scope, job.refusal, job.worktree_commit, job.files_changed, (job.structured ?? job.report)?.blockers,
])).digest('hex');

function fixtureRepo(t, name, { gitRepo = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), `rework-handoff-${name}-`));
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch {} });
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const wtRoot = path.join(root, 'wt');
  for (const dir of [path.join(repo, 'src'), stateDir, wtRoot]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(repo, 'src', 'a.txt'), 'a-initial\n');
  writeFileSync(path.join(repo, 'src', 'b.txt'), 'b-initial\n');
  if (gitRepo) {
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@local');
    git(repo, 'config', 'user.name', 'tester');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
  }
  return { root, repo, stateDir, wtRoot };
}

const report = (rows) => ({ summary: 'done', criteria: rows, files_changed: [], deviations: [], unresolved: [], blockers: [] });
const metRows = () => ACCEPTANCE.map(criterion => ({ criterion, status: 'met', evidence: 'ok' }));

function makeHarness(t, fx, { verifyPaused = false, permitResponse, maxReworkRounds, worktree, extraConfig = {} } = {}) {
  const jobs = new Map();
  const calls = [];
  const tools = new Map([['update_goal', { execute: () => {} }]]);
  const disposers = [];
  let guard = null;
  let seq = 0;
  const runner = async (_cfg, argv, opts = {}) => {
    const cmd = argv[0];
    calls.push({ cmd, argv, stdin: opts.stdin });
    if (cmd === 'refusal-permit') {
      const found = jobs.get(argv[1]);
      const payload = JSON.parse(opts.stdin || '{}');
      opts.approval?.check?.();
      if (permitResponse) return permitResponse(found, payload);
      if (!found.refusal_permit) {
        found.refusal_permit = { job_id: found.job_id, owner: payload.owner, session: payload.session,
          issued_ms: Date.now(), snapshot: snapshot(found), kind: payload.kind, verification_id: payload.verification_id };
        found.direct_rework_eligible = true;
      }
      return { status: 'completed', permit: found.refusal_permit };
    }
    if (cmd === 'start') {
      const payload = JSON.parse(opts.stdin || '{}');
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd || fx.repo);
      const job_id = `20261217-02000${++seq}-v0000${seq}`;
      const context = payload.context ?? {};
      const job = { job_id, cwd, scope: [], scope_paths: [], sandbox: 'read-only', status: 'running', execution_status: 'running',
        task_options: { engine: argv.includes('--engine') ? argv[argv.indexOf('--engine') + 1] : 'codex',
          ...(argv.includes('--model') ? { model: argv[argv.indexOf('--model') + 1] } : {}) },
        verification_status: 'unreviewed', report_status: 'valid', started_at: Date.now() / 1000 + seq * 0.01,
        context, log_dir: `/jobs/${job_id}` };
      jobs.set(job_id, job);
      return { ...job };
    }
    if (cmd === 'status' || cmd === 'wait') {
      const found = jobs.get(argv[1]);
      return found ? structuredClone(found) : { status: 'failed', error_kind: 'unknown_job', job_id: argv[1] };
    }
    if (cmd === 'review') {
      const found = jobs.get(argv[1]);
      const { owner_confirmation, ...review } = JSON.parse(opts.stdin || '{}');
      if (review.planner_resolution) {
        assert.ok(opts.approval, 'direct resolution must carry a host approval');
        opts.approval.check();
      }
      Object.assign(found, { verification_status: review.status, review_status: review.status,
        verification: { ...review, time: Math.max(Date.now() / 1000, (found.verification?.time ?? 0) + 1) } });
      return { ...structuredClone(found), appended: true };
    }
    if (cmd === 'list') {
      const pick = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
      const parentOf = j => j.context?.continuation?.parent_job_id ?? j.context?.routing?.parent_job_id ?? j.parent_job_id;
      const list = [...jobs.values()].reverse().filter(j => j.context?.owner === OWNER &&
        (!pick('--verification-of') || j.context?.verification_of === pick('--verification-of')) &&
        (!pick('--parent-job') || parentOf(j) === pick('--parent-job')) &&
        (!pick('--thread-id') || j.thread_id === pick('--thread-id')) &&
        (!pick('--status') || (j.execution_status ?? j.status) === pick('--status'))).map(j => structuredClone(j));
      return { status: 'completed', jobs: list, total: list.length, next_offset: null, eof: true };
    }
    if (cmd === 'verification-version') return { status: 'completed', verification_version: 'v1' };
    if (cmd === 'products') return { status: 'completed', owner: OWNER, paths: [] };
    return { status: 'completed', jobs: [], total: 0, next_offset: null, eof: true };
  };
  const log = [{ type: 'user/message', time: EARLY * 1000,
    data: { role: 'user', source: { kind: 'user', principal: { kind: 'owner' } }, content: [{ type: 'text', text: '修订 src 下两个文件' }] } }];
  const exec = { agent: { id: OWNER, model: { id: 'deepseek-chat' }, session: { header: { id: OWNER, cwd: fx.repo }, log } } };
  const ctx = {
    tools: {
      register: def => { tools.set(def.name, def); return () => tools.delete(def.name); },
      get: name => tools.get(name),
      guard: fn => { guard = fn; return () => {}; },
    },
    on: () => () => {},
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: name => {
      if (name === 'agents') return new Map([[OWNER, exec.agent]]);
      if (name === 'systemPrompt') return { section: () => {} };
      if (name === 'plannerFallbackPolicy') return { trustedTools: new Map(), authorize: async () => ({ allowed: true, version: 'p1' }) };
      if (name === 'sessions') return new Map([[OWNER, { header: { id: OWNER, cwd: fx.repo } }]]);
      return undefined;
    },
  };
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  const intervals = [];
  globalThis.setInterval = fn => { intervals.push(fn); return { unref: () => {} }; };
  globalThis.clearInterval = () => {};
  try {
    apply(ctx, {
      stateDir: fx.stateDir, workspaces: [fx.repo], plannerFallback: 'guarded', plannerReads: 'products',
      verifyPaused, autoVerify: 'off', closeoutGuard: false, taskBriefGuard: 'off', reviewEvidenceGuard: 'off',
      convergenceGuard: false, historicalGapReview: false, verifyEngine: 'codex', verifyModel: 'codex/gpt-6.3-astra',
      gemini: { command: 'C:/fixture/agy.exe' },
      ...(worktree ? { worktree } : {}),
      ...(maxReworkRounds ? { maxReworkRounds } : {}),
      ...extraConfig,
    }, runner);
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
  }
  t.after(() => { while (disposers.length) disposers.pop()?.(); });
  const run = (tool, args) => tools.get(tool).execute(args, exec);
  const permitCalls = () => calls.filter(c => c.cmd === 'refusal-permit').map(c => JSON.parse(c.stdin));
  const canWrite = file => guard({ ...exec, name: 'write', arguments: { path: file } }) === undefined;
  // 只跑许可到期清扫这一个定时任务。
  const sweepPermits = () => intervals.filter(fn => String(fn).includes('expirePermits')).forEach(fn => fn());
  return { jobs, calls, exec, run, permitCalls, canWrite, sweepPermits, readSlots: () => {
    const f = path.join(fx.stateDir, 'job-worktrees.json');
    return existsSync(f) ? Object.values(JSON.parse(readFileSync(f, 'utf8')).slots) : [];
  } };
}

// Gemini 返工链：R0 → R1 → … → R{rounds}，每一轮之前的核验都有实质 not_met；最后一单的核验 C{rounds} 也不合格。
function seedChain(h, fx, { rounds = 3, engine = 'gemini', last = 'substantive', source = {} } = {}) {
  let parent;
  let job;
  let check;
  for (let i = 0; i <= rounds; i++) {
    const at = 100 + 10 * i;
    job = { job_id: `R${i}`, cwd: fx.repo, scope: ['src'], scope_paths: [path.join(fx.repo, 'src')], log_dir: `/jobs/R${i}`,
      context: { owner: OWNER, write: true, task: '修订 src 下两个文件', acceptance: ACCEPTANCE },
      task_options: { engine }, sandbox: 'workspace-write', status: 'completed', execution_status: 'completed',
      report_status: 'valid', verification_status: 'unreviewed', started_at: at, finished_at: at + 1,
      files_changed: [{ path: 'src/a.txt', change: 'modified' }], files_changed_total: 1, out_of_scope: [],
      structured: report(metRows()), ...(parent ? { parent_job_id: parent } : {}) };
    check = { job_id: `C${i}`, cwd: fx.repo, log_dir: `/jobs/C${i}`, status: 'completed', execution_status: 'completed',
      report_status: 'valid', started_at: at + 2, finished_at: at + 3, verification_status: 'unreviewed',
      task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' },
      context: { owner: OWNER, write: false, verification_of: job.job_id, acceptance: ACCEPTANCE },
      structured: report([{ criterion: ACCEPTANCE[0], status: 'not_met', severity: 'substantive', evidence: `第 ${i} 轮 a.txt 仍缺结尾段` },
        { criterion: ACCEPTANCE[1], status: 'met', evidence: 'b.txt 一致' }]) };
    if (i === rounds && last === 'blocked') check.structured.criteria[0] = { criterion: ACCEPTANCE[0], status: 'blocked', evidence: '无法打开 a.txt' };
    h.jobs.set(job.job_id, job);
    h.jobs.set(check.job_id, check);
    parent = job.job_id;
  }
  Object.assign(job, source);
  return { source: job, check };
}

// 让 DeepSeek 的核验单按给定结论结束（绑定许可签发时间）。
function finishPermitCheck(h, source, verifyId, rows) {
  const v = h.jobs.get(verifyId);
  Object.assign(v, { status: 'completed', execution_status: 'completed', report_status: 'valid',
    task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' },
    started_at: source.refusal_permit.issued_ms / 1000 + 1 + Number(verifyId.at(-1)),
    finished_at: source.refusal_permit.issued_ms / 1000 + 1.5 + Number(verifyId.at(-1)),
    structured: report(rows) });
  return v;
}

test('rework handoff: max rounds with substantive findings issue a permit in the verification receipt, no user message', async t => {
  const fx = fixtureRepo(t, 'proactive');
  const h = makeHarness(t, fx);
  const { source, check } = seedChain(h, fx);
  assert.equal(h.canWrite(path.join(fx.repo, 'src', 'a.txt')), false, 'planner cannot write before handoff');
  const receipt = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.match(receipt.next, /已返工 3 轮，达到本次 3 轮上限/);
  assert.match(receipt.next, /返工满额临时许可/);
  assert.match(receipt.next, /第 3 轮 a\.txt 仍缺结尾段/);
  assert.match(receipt.next, /不要改换措辞重派、拆单或等 Codex 额度、换模型/);
  assert.match(receipt.next, /动手后遇到具体阻碍才可放弃/);
  assert.ok(receipt.next.includes(JSON.stringify(ACCEPTANCE)), 'instruction lists the original acceptance');
  assert.doesNotMatch(receipt.next, /用户本人决定|等用户发话|向用户汇报已返工/);
  assert.deepEqual(h.permitCalls(), [{ owner: OWNER, session: OWNER, kind: 'rework_exhausted', verification_id: 'C3' }]);
  assert.equal(source.verification_status, 'unreviewed');
  assert.equal(h.canWrite(path.join(fx.repo, 'src', 'a.txt')), true, 'planner may write inside the original scope');
  assert.equal(h.canWrite(path.join(fx.stateDir, 'refusal-permits.json')), false, 'state directory stays protected');
  // 再次返工的入口都只交回许可说明，不再派 Gemini。
  await assert.rejects(h.run('codex_review', { job_id: source.job_id, status: 'needs_changes',
    criteria: ACCEPTANCE.map((_, i) => ({ index: i + 1, status: 'not_met', evidence: 'x' })) }), /返工满额临时许可/);
  assert.equal(h.calls.filter(c => c.cmd === 'start').length, 0);
  assert.equal(h.permitCalls().length, 1, 'existing permit is reused, not reissued');
});

test('rework handoff: blocked findings at the limit hand off as well', async t => {
  const fx = fixtureRepo(t, 'blocked');
  const h = makeHarness(t, fx);
  const { check } = seedChain(h, fx, { last: 'blocked' });
  const receipt = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.match(receipt.next, /仍有受阻项[\s\S]*返工满额临时许可[\s\S]*无法打开 a\.txt/);
});

test('rework handoff: below the limit nothing is issued and Gemini rework stays open', async t => {
  const fx = fixtureRepo(t, 'below');
  const h = makeHarness(t, fx);
  const { source, check } = seedChain(h, fx, { rounds: 2 });
  const receipt = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.doesNotMatch(receipt.next ?? '', /临时许可|未能转交/);
  assert.equal(h.permitCalls().length, 0);
  const reviewed = await h.run('codex_review', { job_id: source.job_id, status: 'needs_changes',
    criteria: [{ index: 1, status: 'not_met', evidence: '仍缺结尾段' }, { index: 2, status: 'met', evidence: '一致' }] });
  assert.equal(reviewed.verification_status, 'needs_changes');
  assert.equal(h.permitCalls().length, 0);
});

test('rework handoff: DeepSeek fix verified met closes the original job as taken over by DeepSeek', async t => {
  const fx = fixtureRepo(t, 'delivered');
  const h = makeHarness(t, fx);
  const { source, check } = seedChain(h, fx);
  await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  writeFileSync(path.join(fx.repo, 'src', 'a.txt'), 'final with ending\n');
  const started = await h.run('codex_verify', { job_id: source.job_id, wait_seconds: 0 });
  const v = h.jobs.get(started.job_id);
  assert.equal(v.context.routing.refusal_permit_at, source.refusal_permit.issued_ms);
  assert.match(v.context.task, /Gemini 返工满额后/);
  finishPermitCheck(h, source, started.job_id, ACCEPTANCE.map(criterion => ({ criterion, status: 'met', evidence: '已补结尾段' })));
  await h.run('codex_status', { job_id: started.job_id, wait_seconds: 0 });
  assert.equal(source.verification_status, 'accepted_deviations');
  assert.equal(source.verification.planner_resolution.outcome, 'direct_delivered');
  assert.deepEqual(source.verification.planner_resolution.verification_ids, [started.job_id]);
  assert.match(source.verification.notes, /返工满额后由 DeepSeek 接手修完，已自动结案/);
  assert.equal(h.canWrite(path.join(fx.repo, 'src', 'a.txt')), false, 'permit is revoked after closing');
});

const rewrittenRows = () => metRows().map((row, i) => ({ ...row, criterion: i ? '两份文案相同' : '已补结尾段',
  evidence: `【${row.criterion}】检查第 ${i + 1} 份文件` }));

test('non-Git permit checks accept anchored paraphrases and reject switched, duplicate or unbound rows', async t => {
  const fx = fixtureRepo(t, 'nongit', { gitRepo: false });
  const h = makeHarness(t, fx, { extraConfig: { allowHostAccess: true } });
  const { source, check } = seedChain(h, fx, { source: { sandbox: 'danger-full-access', diff_status: 'not_git' } });
  const status = job_id => h.run('codex_status', { job_id, wait_seconds: 0 });
  await status(check.job_id);
  const started = await h.run('codex_verify', { job_id: source.job_id, wait_seconds: 0 });
  const v = finishPermitCheck(h, source, started.job_id, rewrittenRows());
  v.diff_status = 'not_git';
  const permit = { ...source.refusal_permit, cwd: fx.repo, acceptance: ACCEPTANCE };
  assert.match(v.context.task, /criteria.*条数相同.*顺序一致.*criterion 逐字照抄/);
  assert.equal(permitFindings(permit, v), 'passed');
  for (const rows of [metRows().reverse(), rewrittenRows().reverse(), [metRows()[0]],
    ...[{ criterion: '第２条 改写甲' }, { criterion: '1. 两份文案相同' }, { criterion: ' ' },
      { evidence: ' ' }, { evidence: '【' + ACCEPTANCE[0] + '】' }, { evidence: 'ok' }]
      .map(change => [{ ...rewrittenRows()[0], ...change }, rewrittenRows()[1]])]) {
    assert.equal(permitFindings(permit, { ...v, structured: report(rows) }), undefined);
  }
  for (const change of [{ context: { ...v.context, acceptance: [...ACCEPTANCE, 'extra'] } },
    { verification_integrity: 'changed' }, { verification_integrity: 'unavailable' }, { verification_integrity: 'unchecked' },
    { files_changed_total: 1 }, { files_changed: ['a.txt'] }, { structured: { ...v.structured, files_changed: ['a.txt'] } }]) {
    assert.equal(permitFindings(permit, { ...v, ...change }), undefined);
  }
  await status(v.job_id);
  assert.equal(source.verification.planner_resolution.outcome, 'direct_delivered');
});

test('invalid checks explain the cause without spending rounds, incomplete checks exhaust three rounds once', async t => {
  const fx = fixtureRepo(t, 'incomplete', { gitRepo: false });
  const h = makeHarness(t, fx);
  const { source, check } = seedChain(h, fx);
  const status = async job_id => (await h.run('codex_status', { job_id, wait_seconds: 0 })).next;
  await status(check.job_id);
  const verify = async rows => {
    const started = await h.run('codex_verify', { job_id: source.job_id, wait_seconds: 0 });
    return finishPermitCheck(h, source, started.job_id, rows);
  };
  const bad = await verify(metRows());
  Object.assign(bad, { verification_integrity: 'unavailable', verification_integrity_reason: 'before_git_error',
    verification_scope_missing: true });
  assert.match(await status(bad.job_id), /完整性不可用.*非 Git 目录缺少明确的 scope.*勿原样重试.*放弃/);
  const changed = await verify(metRows());
  changed.verification_integrity = 'changed';
  assert.match(await status(changed.job_id), /文件或工作树发生变化/);
  assert.match(await status((await verify(metRows().reverse())).job_id), /第 1 项错位/);
  const ids = [];
  const permit = { ...source.refusal_permit, cwd: fx.repo, acceptance: ACCEPTANCE };
  for (const [i, change] of [{ status: 'blocked' }, { status: 'not_met', severity: 'minor' },
    { status: 'not_met', severity: 'substantive' }, { status: 'met' }].entries()) {
    const rows = rewrittenRows();
    Object.assign(rows[0], change);
    const v = await verify(rows);
    ids.push(v.job_id);
    if (i === 3) Object.assign(v.structured, { deviations: ['范围偏差'], unresolved: ['缺少附件'],
      blockers: [{ id: 'b', kind: 'environment', message: '缺少环境', question: '', resolution: '' }] });
    assert.equal(permitFindings(permit, v), i === 2 ? 'failed' : 'incomplete');
    const next = await status(v.job_id);
    if (i < 3) {
      assert.ok(next.includes(change.severity || change.status), next);
      assert.ok(next.includes(`第 ${i + 1}/3 轮返工`), next);
      assert.ok((await status(v.job_id)).includes(`第 ${i + 1}/3 轮返工`));
      assert.ok((await status(source.job_id)).includes(v.job_id));
    } else assert.match(next, /blockers.*缺少环境.*deviations.*范围偏差.*unresolved.*缺少附件/);
  }
  assert.equal(source.verification_status, 'accepted_deviations');
  assert.equal(source.verification.planner_resolution.outcome, 'direct_exhausted');
  assert.deepEqual(source.verification.planner_resolution.verification_ids, ids);
  assert.match(source.verification.notes, /范围偏差.*缺少附件.*缺少环境/);
});

test('rework handoff: with verification paused the report-based review closes the job and marks it unverified', async t => {
  const fx = fixtureRepo(t, 'paused');
  const h = makeHarness(t, fx, { verifyPaused: true });
  const { source, check } = seedChain(h, fx);
  const receipt = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.match(receipt.next, /核验已暂停[\s\S]*codex_review/);
  const closed = await h.run('codex_review', { job_id: source.job_id, status: 'verified', notes: '补齐结尾段并自查',
    criteria: ACCEPTANCE.map((_, i) => ({ index: i + 1, status: 'met', evidence: `第 ${i + 1} 条已核对文件内容` })) });
  assert.equal(closed.verification_status, 'accepted_deviations');
  assert.equal(source.verification.planner_resolution.outcome, 'direct_delivered');
  assert.equal(source.verification.planner_resolution.report_accepted, true);
  assert.match(source.verification.notes, /由 DeepSeek 接手修完[\s\S]*未核验（核验已暂停）/);
});

test('rework handoff: DeepSeek exceeding its own rework limit closes as a deviation without asking the user', async t => {
  const fx = fixtureRepo(t, 'exhausted');
  const h = makeHarness(t, fx, { maxReworkRounds: 1 });
  const { source, check } = seedChain(h, fx, { rounds: 1 });
  assert.match((await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 })).next, /返工满额临时许可/);
  const failing = () => [{ criterion: ACCEPTANCE[0], status: 'not_met', severity: 'substantive', evidence: '结尾段仍缺' },
    { criterion: ACCEPTANCE[1], status: 'met', evidence: '一致' }];
  const first = await h.run('codex_verify', { job_id: source.job_id, wait_seconds: 0 });
  finishPermitCheck(h, source, first.job_id, failing());
  assert.match((await h.run('codex_status', { job_id: first.job_id, wait_seconds: 0 })).next, /第 1\/1 轮返工/);
  const second = await h.run('codex_verify', { job_id: source.job_id, wait_seconds: 0 });
  finishPermitCheck(h, source, second.job_id, failing());
  const last = await h.run('codex_status', { job_id: second.job_id, wait_seconds: 0 });
  assert.equal(source.verification_status, 'accepted_deviations');
  assert.equal(source.verification.planner_resolution.outcome, 'direct_exhausted');
  assert.deepEqual(source.verification.planner_resolution.verification_ids, [first.job_id, second.job_id]);
  assert.match(source.verification.notes, /返工满额后 DeepSeek 未修成、已按偏差结案[\s\S]*结尾段仍缺/);
  assert.doesNotMatch(last.next ?? '', /用户本人|经.*确认/);
});

test('rework handoff: abandoning needs prior action, then closes as a deviation without user confirmation', async t => {
  const fx = fixtureRepo(t, 'abandon');
  const h = makeHarness(t, fx);
  const { source, check } = seedChain(h, fx);
  await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  const abandon = () => h.run('codex_review', { job_id: source.job_id, status: 'accepted_deviations', notes: '放弃：a.txt 被外部进程锁住，写入报 EBUSY',
    criteria: ACCEPTANCE.map((_, i) => ({ index: i + 1, status: 'blocked', evidence: '写入报 EBUSY', accepted: '无法写入' })) });
  await assert.rejects(abandon(), /还没有执行过命令或写入，不能放弃/);
  h.exec.agent.session.log.push({ type: 'tool/call', time: Date.now() + 5, data: { name: 'write' } });
  const closed = await abandon();
  assert.equal(closed.verification_status, 'accepted_deviations');
  assert.equal(source.verification.planner_resolution.outcome, 'direct_abandoned');
});

test('rework handoff: a rejected issuance says it could not hand off and closes as a deviation', async t => {
  const fx = fixtureRepo(t, 'rejected');
  const h = makeHarness(t, fx, { permitResponse: () => ({ status: 'failed', error_kind: 'bad_arguments', error: 'job is not eligible for a refusal permit' }) });
  const { source, check } = seedChain(h, fx);
  const receipt = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.match(receipt.next, /未能转交 DeepSeek：runner 未能写入许可凭据（job is not eligible for a refusal permit）。已自动按偏差结案/);
  assert.match(receipt.next, /第 3 轮 a\.txt 仍缺结尾段/);
  assert.equal(source.verification_status, 'accepted_deviations');
  assert.equal(source.verification.planner_resolution, undefined);
  assert.ok(source.verification.criteria.every(row => row.status === 'blocked' && row.accepted));
  assert.match(source.verification.notes, /未能转交 DeepSeek[\s\S]*第 3 轮 a\.txt 仍缺结尾段/);
  assert.equal(h.canWrite(path.join(fx.repo, 'src', 'a.txt')), false);
  // 结案后再返工只提示接着做别的。
  await assert.rejects(h.run('codex_review', { job_id: source.job_id, status: 'needs_changes',
    criteria: [{ index: 1, status: 'not_met', evidence: 'x' }, { index: 2, status: 'met', evidence: 'y' }] }), /已结案[\s\S]*接着做别的/);
});

test('rework handoff: a non-Gemini chain is not handed off but still closes as a deviation', async t => {
  const fx = fixtureRepo(t, 'codex-engine');
  const h = makeHarness(t, fx);
  const { source, check } = seedChain(h, fx, { engine: 'codex' });
  const receipt = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.match(receipt.next, /未能转交 DeepSeek：原单执行引擎是 codex，不是 Gemini。已自动按偏差结案/);
  assert.equal(h.permitCalls().length, 0);
  assert.equal(source.verification_status, 'accepted_deviations');
});

test('rework handoff: a per-job slot is reclaimed at the original commit and the fix is merged before reporting delivery', async t => {
  const fx = fixtureRepo(t, 'slot');
  const h = makeHarness(t, fx, { verifyPaused: true, worktree: { repos: [fx.repo], root: fx.wtRoot, perJob: true } });
  const quote = '修订 src 下两个文件';
  h.exec.agent.session.log.push({ type: 'user/message', time: EARLY * 1000 + 1,
    data: { role: 'user', source: { kind: 'user', principal: { kind: 'owner' } }, content: [{ type: 'text', text: quote }] } });
  await h.run('codex_intent', { action: 'open', quote, tag: '修订文件' });
  // 第 3 轮 Gemini 返工在独立槽位里跑完、提交并并回后，槽位回池；它接替 seedChain 的 R3 成为链上最新一单。
  const { check } = seedChain(h, fx);
  const seeded = h.jobs.get('R3');
  const live = await h.run('codex_run', { engine: 'gemini', task: quote, acceptance: ACCEPTANCE, intent_id: 'I1',
    cwd: fx.repo, write: true, scope: ['src'], required_writes: ['src/a.txt'] });
  const source = h.jobs.get(live.job_id);
  writeFileSync(path.join(source.cwd, 'src', 'a.txt'), 'gemini round 3\n');
  git(source.cwd, 'add', '-A');
  git(source.cwd, 'commit', '-qm', 'round 3');
  const commit = git(source.cwd, 'rev-parse', 'HEAD').trim();
  h.jobs.delete('R3');
  Object.assign(source, { ...seeded, job_id: source.job_id, cwd: source.cwd, log_dir: source.log_dir, scope_paths: [path.join(source.cwd, 'src')],
    context: { ...seeded.context, routing: source.context.routing }, task_options: { ...source.task_options, engine: 'gemini' },
    worktree_commit: commit, worktree_head: commit, worktree_delivery_paths: ['src/a.txt'] });
  check.context.verification_of = source.job_id;
  await h.run('codex_status', { job_id: source.job_id, wait_seconds: 0 });
  assert.ok(h.readSlots().every(s => s.job_id !== source.job_id && s.status === 'idle'), `slot recycled after settle: ${JSON.stringify(h.readSlots())}`);

  const receipt = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.match(receipt.next, /返工满额临时许可/);
  const slot = h.readSlots().find(s => s.job_id === source.job_id);
  assert.equal(slot?.status, 'in_use', 'original slot reclaimed for DeepSeek');
  assert.equal(readFileSync(path.join(slot.path, 'src', 'a.txt'), 'utf8'), 'gemini round 3\n', 'checked out at the original commit');
  writeFileSync(path.join(slot.path, 'src', 'a.txt'), 'deepseek final\n');
  const closed = await h.run('codex_review', { job_id: source.job_id, status: 'verified', notes: '补齐结尾段',
    criteria: ACCEPTANCE.map((_, i) => ({ index: i + 1, status: 'met', evidence: `第 ${i + 1} 条已核对` })) });
  assert.equal(source.verification.planner_resolution.outcome, 'direct_delivered', closed.next);
  assert.doesNotMatch(closed.next, /并回失败/);
  assert.equal(git(fx.repo, 'show', 'main:src/a.txt'), 'deepseek final\n', closed.next);
});

// 无可核验产出、需返工的 Gemini 单：以前阻挡派单并要求问用户，现在转交 DeepSeek，派单照常放行。
function stalledJob(h, fx, job_id, fields = {}) {
  const now = Date.now() / 1000;
  const job = { job_id, cwd: fx.repo, scope: ['src'], scope_paths: [path.join(fx.repo, 'src')], log_dir: `/jobs/${job_id}`,
    context: { owner: OWNER, write: true, task: '修订 src 下两个文件', acceptance: ACCEPTANCE },
    task_options: { engine: 'gemini' }, sandbox: 'workspace-write', status: 'completed', execution_status: 'completed',
    report_status: 'valid', started_at: now + 1, finished_at: now + 2, files_changed: [], files_changed_total: 0, out_of_scope: [],
    structured: report(ACCEPTANCE.map(criterion => ({ criterion, status: 'blocked', evidence: '找不到 a.txt 的原稿' }))),
    verification_status: 'needs_changes', review_status: 'needs_changes',
    verification: { status: 'needs_changes', time: now + 3,
      criteria: ACCEPTANCE.map((_, i) => ({ index: i + 1, status: 'blocked', evidence: '没有交付' })) },
    ...fields };
  h.jobs.set(job_id, job);
  return job;
}

async function newDispatch(h, fx) {
  await h.run('codex_intent', { action: 'open', quote: '修订 src 下两个文件', tag: '修订文件' });
  return h.run('codex_run', { engine: 'gemini', task: '另起一单：整理 docs', acceptance: ['docs 已整理'],
    intent_id: 'I1', cwd: fx.repo, write: true, scope: ['docs'] });
}

test('no verifiable product: dispatch is no longer blocked for the user, the job is handed to DeepSeek', async t => {
  const fx = fixtureRepo(t, 'no-product');
  const h = makeHarness(t, fx, { extraConfig: { closeoutGuard: true } });
  const stuck = stalledJob(h, fx, 'S1');
  const value = await newDispatch(h, fx);
  assert.ok(value.job_id, 'new dispatch goes ahead');
  assert.equal(h.calls.filter(c => c.cmd === 'start').length, 1);
  assert.match(value.next, /任务 S1 缺少可核验的交付结果[\s\S]*卡住了[\s\S]*临时许可[\s\S]*找不到 a\.txt 的原稿/);
  assert.doesNotMatch(value.next, /ask_user_question|只能由用户决定/);
  assert.deepEqual(h.permitCalls(), [{ owner: OWNER, session: OWNER, kind: 'stalled' }]);
  assert.equal(stuck.refusal_permit.kind, 'stalled');
  assert.equal(h.canWrite(path.join(fx.repo, 'src', 'a.txt')), true);
});

test('no verifiable product: an issuance failure closes the job as a deviation and still lets dispatch through', async t => {
  const fx = fixtureRepo(t, 'no-product-fail');
  const h = makeHarness(t, fx, { extraConfig: { closeoutGuard: true },
    permitResponse: () => ({ status: 'failed', error_kind: 'bad_arguments', error: 'job is not eligible for a refusal permit' }) });
  const stuck = stalledJob(h, fx, 'S1');
  const value = await newDispatch(h, fx);
  assert.ok(value.job_id);
  assert.match(value.next, /未能转交 DeepSeek[\s\S]*已自动按偏差结案/);
  assert.equal(stuck.verification_status, 'accepted_deviations');
  assert.match(stuck.verification.notes, /卡住、已按偏差结案[\s\S]*找不到 a\.txt 的原稿/);
});

// 报告里待用户回答的 user_input 问题（runner 接受的真实形状；还开着的单的复核不能带 owner_only）。
const payQuestion = { id: 'pay-1', kind: 'user_input', message: '取原稿要开通付费服务 X', question: '是否用公司账号付费开通 X？', resolution: '' };

test('no verifiable product: an open owner question in the report still goes to the user (review must-fix 1)', async t => {
  const fx = fixtureRepo(t, 'no-product-owner');
  const h = makeHarness(t, fx, { extraConfig: { closeoutGuard: true } });
  const stuck = stalledJob(h, fx, 'S1');
  stuck.structured.blockers = [payQuestion];
  await assert.rejects(newDispatch(h, fx), /所有者专属决定[\s\S]*ask_user_question[\s\S]*S1/);
  assert.equal(h.permitCalls().length, 0, 'no stalled permit');
  assert.equal(h.calls.filter(c => c.cmd === 'start').length, 0);
  assert.equal(stuck.verification_status, 'needs_changes', 'not auto-closed');
  assert.equal(h.calls.filter(c => c.cmd === 'review').length, 0);
});

test('rework handoff: an open owner question in the latest round keeps the job with the user (review must-fix 1)', async t => {
  const fx = fixtureRepo(t, 'rework-owner');
  const h = makeHarness(t, fx);
  const { source, check } = seedChain(h, fx);
  source.structured.blockers = [payQuestion];
  const receipt = await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.match(receipt.next, /待所有者决定的问题（pay-1）[\s\S]*不转交 DeepSeek，也不自动结案[\s\S]*ask_user_question/);
  assert.equal(h.permitCalls().length, 0);
  assert.equal(source.verification_status, 'unreviewed');
  assert.equal(h.calls.filter(c => c.cmd === 'review').length, 0);
});

test('stalled permit: DeepSeek hands an owner-only decision back to the user instead of being closed by the permit (review must-fix 1)', async t => {
  const fx = fixtureRepo(t, 'handback');
  const h = makeHarness(t, fx, { extraConfig: { closeoutGuard: true } });
  const stuck = stalledJob(h, fx, 'S1');
  const value = await newDispatch(h, fx);
  assert.equal(stuck.refusal_permit?.kind, 'stalled');
  assert.match(value.next, /owner_only: <原因>，交还用户决定/);
  // 接手后发现取原稿要花钱：按许可说明记 owner_only 交还用户。不能被许可当成放弃或自动结案。
  await assert.rejects(h.run('codex_review', { job_id: 'S1', status: 'accepted_deviations', notes: '取原稿须付费开通 X，交还用户决定',
    criteria: [{ index: 1, status: 'blocked', evidence: '原稿只在付费服务 X 里', accepted: '等用户决定是否付费', owner_only: 'spending' },
      { index: 2, status: 'blocked', evidence: '依赖第 1 条', accepted: '等用户决定是否付费' }] }), error => {
    assert.match(error.message, /用户的确认/);
    assert.doesNotMatch(error.message, /临时许可/);
    return true;
  });
  assert.equal(stuck.verification_status, 'needs_changes');
  assert.equal(h.canWrite(path.join(fx.repo, 'src', 'a.txt')), false, 'permit revoked');
  // 交还后：许可到期清扫不结案，再派单时本单留给用户，不再转交。
  h.sweepPermits();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(h.calls.filter(c => c.cmd === 'review').length, 0);
  await assert.rejects(newDispatch(h, fx), /所有者专属决定[\s\S]*ask_user_question[\s\S]*S1/);
  assert.equal(h.permitCalls().length, 1);
  assert.equal(stuck.verification_status, 'needs_changes');
});

// 许可到期清扫：把签发时间拨回 5 小时前后跑一次清扫。
async function expirePermit(h, fx, source) {
  source.refusal_permit.issued_ms -= 5 * 3600_000;
  const file = path.join(fx.stateDir, 'refusal-permits.json');
  writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))
    .map(item => item.job_id === source.job_id ? { ...item, issued_ms: source.refusal_permit.issued_ms } : item)));
  h.sweepPermits();
  const revoked = () => JSON.parse(readFileSync(file, 'utf8')).find(item => item.job_id === source.job_id)?.revoked;
  for (let i = 0; i < 300 && !(revoked() && (source.verification_status !== 'unreviewed' ? revoked() !== 'expired' : i > 30)); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return revoked();
}

test('permit expiry closes as a deviation, but only revokes the permit when the user deferred the job (review must-fix 2)', async t => {
  const fx = fixtureRepo(t, 'expire');
  const h = makeHarness(t, fx);
  const { source, check } = seedChain(h, fx);
  await h.run('codex_status', { job_id: check.job_id, wait_seconds: 0 });
  assert.equal(await expirePermit(h, fx, source), 'closed', 'closing the job replaces the renewable expired record');
  assert.equal(source.verification_status, 'accepted_deviations');
  assert.match(source.verification.notes, /许可已到期/);

  const fx2 = fixtureRepo(t, 'expire-deferred');
  const h2 = makeHarness(t, fx2);
  const seeded = seedChain(h2, fx2);
  await h2.run('codex_status', { job_id: seeded.check.job_id, wait_seconds: 0 });
  // 签发后用户说“暂缓「修订 src 下两个文件」”，之后 DeepSeek 没再用许可工具，许可没被当场撤成 stopped。
  writeFileSync(path.join(fx2.stateDir, 'operator-deferred-closeouts.json'), JSON.stringify([{ session: OWNER, at: Date.now(),
    job_ids: [seeded.source.job_id], authorization: { kind: 'owner_out_of_band', source: '用户：暂缓「修订 src 下两个文件」' } }]));
  assert.equal(await expirePermit(h2, fx2, seeded.source), 'expired', 'permit is revoked');
  assert.equal(seeded.source.verification_status, 'unreviewed', 'deferred job is not closed');
  assert.equal(h2.calls.filter(c => c.cmd === 'review').length, 0);
});

test('two rounds stuck on the same task_conflict: re-dispatch stays blocked and the latest round goes to DeepSeek', async t => {
  const fx = fixtureRepo(t, 'convergence');
  const h = makeHarness(t, fx, { extraConfig: { convergenceGuard: true } });
  const conflict = id => ({ id, kind: 'task_conflict', message: '主仓库写入被拒', question: '换哪个目录？', resolution: '' });
  const now = Date.now() / 1000;
  const round = (job_id, at, extra) => stalledJob(h, fx, job_id, { thread_id: 'thread-tc', started_at: now + at, finished_at: now + at + 0.1,
    verification_status: 'unreviewed', review_status: 'needs_attention', verification: undefined,
    structured: { ...report(ACCEPTANCE.map(criterion => ({ criterion, status: 'blocked', evidence: '主仓库写入被拒' }))),
      blockers: [conflict(`tc-${job_id}`)] }, ...extra });
  round('tc-1', 1);
  const latest = round('tc-2', 2, { context: { owner: OWNER, write: true, task: '修订 src 下两个文件', acceptance: ACCEPTANCE,
    continuation: { parent_job_id: 'tc-1', answers: [], resolution: '' } } });
  await assert.rejects(h.run('codex_continue', { job_id: 'tc-2', answers: [{ id: 'tc-tc-2', answer: '换个路径再试' }] }), error => {
    assert.match(error.message, /tc-1 → tc-2[\s\S]*task_conflict[\s\S]*不要原样重派[\s\S]*卡住了（连续两轮卡在同样结果）[\s\S]*临时许可/);
    assert.doesNotMatch(error.message, /请用户决定|codex_review 结案并/);
    return true;
  });
  assert.equal(h.calls.filter(c => c.cmd === 'start').length, 0, 'identical re-dispatch stays blocked');
  assert.deepEqual(h.permitCalls(), [{ owner: OWNER, session: OWNER, kind: 'stalled' }]);
  assert.equal(latest.refusal_permit.kind, 'stalled');
});

test('verifyPaused=true: hitting maxReworkRounds via needs_changes hands off to DeepSeek without codex_verify and blocks round 4', async t => {
  const fx = fixtureRepo(t, 'paused-rework-cap');
  const h = makeHarness(t, fx, { verifyPaused: true });
  const now = Date.now() / 1000;
  const makeRound = (job_id, parent_job_id, at, reviewed = true) => {
    const j = stalledJob(h, fx, job_id, {
      parent_job_id,
      started_at: now + at,
      finished_at: now + at + 0.5,
      verification_status: reviewed ? 'needs_changes' : 'unreviewed',
      review_status: 'needs_attention',
      verification: reviewed ? {
        status: 'needs_changes',
        time: now + at + 0.8,
        criteria: [
          { index: 1, status: 'met', evidence: 'ok' },
          { index: 2, status: 'blocked', evidence: '仍未打通' },
        ],
        notes: '继续返工',
      } : undefined,
      structured: report([
        { criterion: ACCEPTANCE[0], status: 'met', evidence: 'ok' },
        { criterion: ACCEPTANCE[1], status: 'blocked', evidence: '仍未打通' },
      ]),
    });
    return j;
  };
  // 原单 R0 + 返工 R1 + 返工 R2 + 返工 R3（第 3 次返工，满 maxReworkRounds=3）
  makeRound('PR0', undefined, 1, true);
  makeRound('PR1', 'PR0', 2, true);
  makeRound('PR2', 'PR1', 3, true);
  const r3 = makeRound('PR3', 'PR2', 4, false);

  // 对第 3 次返工记 needs_changes 时，checkRework 直接拦截并签发 stalled 临时许可转交 DeepSeek，不再要求续接第 4 轮。
  await assert.rejects(h.run('codex_review', {
    job_id: 'PR3',
    status: 'needs_changes',
    criteria: [
      { index: 1, status: 'met', evidence: 'ok' },
      { index: 2, status: 'blocked', evidence: '第 3 轮仍未打通' },
    ],
    notes: '三轮均未通过',
  }), /已返工 3 轮[\s\S]*核验已暂停[\s\S]*临时许可/);
  assert.deepEqual(h.permitCalls(), [{ owner: OWNER, session: OWNER, kind: 'stalled' }]);
  assert.equal(r3.refusal_permit?.kind, 'stalled');

  // 若规划端仍试图对 PR3 派第 4 次返工，codex_continue 也会直接拦下并重申临时许可，不启动第 5 单。
  await assert.rejects(h.run('codex_continue', { job_id: 'PR3', resolution: '再试一轮' }), /已返工 3 轮[\s\S]*临时许可/);
  assert.equal(h.calls.filter(c => c.cmd === 'start').length, 0);
});

test('0.9.301: already-closed rework chain never issues a zombie permit when reviewing a superseded ancestor', async t => {
  const fx = fixtureRepo(t, 'closed-chain-no-zombie');
  const h = makeHarness(t, fx, { verifyPaused: true });
  const now = Date.now() / 1000;
  const makeRound = (job_id, parent_job_id, at, verification_status) => stalledJob(h, fx, job_id, {
    parent_job_id,
    started_at: now + at,
    finished_at: now + at + 0.5,
    verification_status,
    review_status: verification_status === 'accepted_deviations' ? 'accepted_deviations' : 'needs_attention',
    verification: verification_status === 'unreviewed' ? undefined : {
      status: verification_status,
      time: now + at + 0.8,
      criteria: [
        { index: 1, status: 'met', evidence: 'ok' },
        { index: 2, status: 'blocked', evidence: '仍未打通', ...(verification_status === 'accepted_deviations' ? { accepted: '已结案' } : {}) },
      ],
    },
    structured: report([
      { criterion: ACCEPTANCE[0], status: 'met', evidence: 'ok' },
      { criterion: ACCEPTANCE[1], status: 'blocked', evidence: '仍未打通' },
    ]),
  });
  // R0 (unreviewed) -> R1 (needs_changes) -> R2 (needs_changes) -> R3 (needs_changes) -> R4 (already closed as accepted_deviations)
  // 3 rework rounds after needs_changes -> counts.rounds === 3, latest ZC4 is CLOSED.
  const r0 = makeRound('ZC0', undefined, 1, 'unreviewed');
  makeRound('ZC1', 'ZC0', 2, 'needs_changes');
  makeRound('ZC2', 'ZC1', 3, 'needs_changes');
  makeRound('ZC3', 'ZC2', 4, 'needs_changes');
  makeRound('ZC4', 'ZC3', 5, 'accepted_deviations');

  // Reviewing obsolete R0 must NOT trigger reworkHandoff or issue a zombie permit!
  const res = await h.run('codex_review', {
    job_id: 'ZC0',
    status: 'needs_changes',
    criteria: [
      { index: 1, status: 'met', evidence: 'ok' },
      { index: 2, status: 'blocked', evidence: '旧首轮受阻' },
    ],
  });
  assert.equal(res.verification_status, 'needs_changes');
  assert.equal(h.permitCalls().length, 0, 'closed chain must not issue a zombie permit for superseded ancestor');
  assert.equal(r0.refusal_permit, undefined);
});

test('0.9.301: unclosed chain skips stale permit on superseded codex_review while latest round enforces cap', async t => {
  const fx = fixtureRepo(t, 'superseded-redirect');
  const h = makeHarness(t, fx, { verifyPaused: true });
  const now = Date.now() / 1000;
  const makeRound = (job_id, parent_job_id, at, verification_status) => stalledJob(h, fx, job_id, {
    parent_job_id,
    started_at: now + at,
    finished_at: now + at + 0.5,
    verification_status,
    review_status: 'needs_attention',
    verification: verification_status === 'unreviewed' ? undefined : {
      status: verification_status,
      time: now + at + 0.8,
      criteria: [
        { index: 1, status: 'met', evidence: 'ok' },
        { index: 2, status: 'blocked', evidence: '仍未打通' },
      ],
    },
    structured: report([
      { criterion: ACCEPTANCE[0], status: 'met', evidence: 'ok' },
      { criterion: ACCEPTANCE[1], status: 'blocked', evidence: '仍未打通' },
    ]),
  });
  const r0 = makeRound('SR0', undefined, 1, 'unreviewed');
  makeRound('SR1', 'SR0', 2, 'needs_changes');
  makeRound('SR2', 'SR1', 3, 'needs_changes');
  makeRound('SR3', 'SR2', 4, 'needs_changes');
  const r4 = makeRound('SR4', 'SR3', 5, 'needs_changes');

  // Reviewing superseded SR0 must NOT issue a permit on stale SR0
  const reviewed = await h.run('codex_review', {
    job_id: 'SR0',
    status: 'needs_changes',
    criteria: [
      { index: 1, status: 'met', evidence: 'ok' },
      { index: 2, status: 'blocked', evidence: '首轮受阻' },
    ],
  });
  assert.equal(reviewed.verification_status, 'needs_changes');
  assert.equal(h.permitCalls().length, 0, 'codex_review on superseded ancestor must not issue a permit on SR0');
  assert.equal(r0.refusal_permit, undefined);

  // Calling codex_continue on superseded SR0 reuses existing child (does not start a new job or issue a stale permit on SR0)
  const contOld = await h.run('codex_continue', { job_id: 'SR0', resolution: '绕过上限再试' });
  assert.match(contOld.next, /复用续接 SR1/);
  assert.equal(r0.refusal_permit, undefined);
  assert.equal(h.calls.filter(c => c.cmd === 'start').length, 0);

  // Calling codex_continue on latest round SR4 enforces maxReworkRounds and hands off SR4
  await assert.rejects(
    h.run('codex_continue', { job_id: 'SR4', resolution: '绕过上限再试' }),
    /任务 SR4 所在链已返工 4 轮，达到本次 3 轮上限[\s\S]*临时许可/,
  );
  assert.equal(r0.refusal_permit, undefined);
  assert.equal(r4.refusal_permit?.kind, 'stalled');
  assert.equal(h.calls.filter(c => c.cmd === 'start').length, 0);
});

test('0.9.332: consecutive task_conflict + user_input blocker breaks codex_continue <-> codex_review deadlock', async t => {
  const fx = fixtureRepo(t, 'task-conflict-owner-deadlock');
  const h = makeHarness(t, fx, {
    verifyPaused: true,
    extraConfig: { convergenceGuard: true, ownerDecisions: 'planner' },
  });
  const now = Date.now() / 1000;
  const blockers = [
    { id: 'scope-clash-profiles-move', kind: 'user_input', message: '目录不在写入白名单', question: '是否授权写目录并迁出原件？', resolution: '需扩大写权限' },
    { id: 'scope-ssh-archive-move', kind: 'task_conflict', message: '~/.ssh 不在写入白名单', question: '是否另开扩大写权限的新单？', resolution: '需扩大写权限' },
  ];
  const makeRound = (job_id, at, parent_job_id) => stalledJob(h, fx, job_id, {
    thread_id: 'thread-deadlock',
    started_at: now + at,
    finished_at: now + at + 0.1,
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
    verification: undefined,
    context: {
      owner: OWNER, write: true, task: '修订 src 下两个文件', acceptance: ACCEPTANCE,
      ...(parent_job_id ? { continuation: { parent_job_id, answers: [], resolution: '' } } : {}),
    },
    structured: {
      ...report(ACCEPTANCE.map(criterion => ({ criterion, status: 'blocked', evidence: '原件未迁出' }))),
      blockers,
    },
  });
  makeRound('dl-1', 0.1);
  const latest = makeRound('dl-2', 0.3, 'dl-1');

  // 1. codex_continue stays blocked, does NOT emit contradictory "自动转交 DeepSeek" + "不转交 DeepSeek",
  //    and does NOT tell DeepSeek to continue after user reply — instructs codex_review closeout instead.
  await assert.rejects(
    h.run('codex_continue', {
      job_id: 'dl-2',
      answers: [
        { id: 'scope-clash-profiles-move', answer: '用户已确认授权写目录、迁出旧原件' },
        { id: 'scope-ssh-archive-move', answer: '用户已确认授权迁出' },
      ],
      resolution: '按用户答复执行迁出',
    }),
    error => {
      assert.match(error.message, /dl-1 → dl-2[\s\S]*task_conflict/);
      assert.match(error.message, /不转交 DeepSeek，也不自动结案/);
      assert.doesNotMatch(error.message, /自动转交 DeepSeek 在原单范围内自己解决/);
      assert.doesNotMatch(error.message, /用户答复后按答复续接或结案/);
      assert.match(error.message, /请勿再调 codex_continue[\s\S]*codex_review[\s\S]*blocker:scope-clash-profiles-move/);
      return true;
    },
  );
  assert.equal(h.permitCalls().length, 0);

  // 2. codex_review without handoff phrase rejects cleanly WITHOUT telling DeepSeek to call codex_continue.
  await assert.rejects(
    h.run('codex_review', {
      job_id: 'dl-2',
      status: 'accepted_deviations',
      criteria: [
        { index: 1, status: 'blocked', evidence: '原件在位', accepted: '等待决定' },
        { index: 2, status: 'blocked', evidence: '原件在位', accepted: '等待决定' },
      ],
      notes: '暂留原地',
    }),
    error => {
      assert.match(error.message, /待决定的阻塞 scope-clash-profiles-move/);
      assert.match(error.message, /codex_continue 续接已锁定，不要再调 codex_continue/);
      assert.match(error.message, /blocker:scope-clash-profiles-move/);
      return true;
    },
  );

  // 3. codex_review with handoff phrase + semicolon-separated blocker:<id>: disposition closes cleanly!
  const closed = await h.run('codex_review', {
    job_id: 'dl-2',
    status: 'accepted_deviations',
    criteria: [
      { index: 1, status: 'blocked', evidence: '原件在位', accepted: '用户已授权迁出，另行执行' },
      { index: 2, status: 'blocked', evidence: '原件在位', accepted: '用户已授权迁出，另行执行' },
    ],
    notes: '用户已选择授权写目录、迁出旧原件；因续接被锁，本轮按 blocked 记，迁出由后续执行。blocker:scope-clash-profiles-move: 已获授权；blocker:scope-ssh-archive-move: 已获授权',
  });
  assert.equal(closed.verification_status, 'accepted_deviations');
  assert.equal(latest.verification_status, 'accepted_deviations');
});
