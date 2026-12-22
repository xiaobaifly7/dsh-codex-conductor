import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply } from './index.mjs';
import { normalizedTaskIdentity } from './task-lint.mjs';

const task = '核对离线数据并保存可供复核的报告。';
const acceptance = ['核实原始读数', '核实报告输出'];
const owner = 'origin';
const question = (id, kind = 'implementation') => ({
  id, kind, message: '缺少本轮前置条件', question: '使用哪一项已授权的前置条件？', resolution: '',
});
const caller = (id = owner, log = []) => ({ agent: { id, session: { header: { cwd: '/work' }, log } } });

function fixture(t, config = {}, verificationResults) {
  const root = mkdtempSync(path.join(tmpdir(), 'convergence-'));
  const state = path.join(root, 'dsh-codex-conductor');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const records = new Map();
  const starts = [];
  const calls = [];
  const handlers = {};
  let version = 'tree-1';
  const time = Date.now() / 1000 + 10;
  const add = (job_id, overrides = {}) => {
    const context = { owner, task, acceptance, write: true, ...overrides.context };
    const structured = {
      summary: '本轮执行结果', criteria: context.acceptance.map(criterion => ({
        criterion, status: 'blocked', evidence: '未获得该前置条件',
      })),
      files_changed: [], deviations: [], unresolved: [], blockers: [], ...overrides.structured,
    };
    const job = { job_id, status: 'completed', execution_status: 'completed', cwd: '/work',
      sandbox: context.write ? 'workspace-write' : 'read-only', log_dir: `/runner/jobs/${job_id}`,
      started_at: time + records.size, finished_at: time + records.size + 0.1, verification_status: 'unreviewed',
      report_status: 'valid', review_status: 'needs_attention', scope: ['docs'], files_changed: [],
      ...overrides, context, structured };
    records.set(job_id, job);
    return job;
  };
  const run = async (_cfg, argv, options) => {
    calls.push([argv, options?.stdin]);
    const [command, id] = argv;
    const pick = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
    const parent = job => job.context.continuation?.parent_job_id ?? job.context.routing?.parent_job_id;
    if (command === 'list') {
      const owners = argv.flatMap((item, index) => ['--owner', '--also-owner'].includes(item) ? [argv[index + 1]] : []);
      const jobs = [...records.values()].reverse().filter(job =>
        (!owners.length || owners.includes(job.context.owner)) &&
        (!pick('--parent-job') || parent(job) === pick('--parent-job')) &&
        (!pick('--thread-id') || job.thread_id === pick('--thread-id')) &&
        (!pick('--verification-of') || job.context.verification_of === pick('--verification-of')) &&
        (!pick('--status') || job.execution_status === pick('--status')) &&
        (!pick('--task-key') || normalizedTaskIdentity(job.context.task) === pick('--task-key')));
      return { jobs: jobs.slice(0, Number(pick('--limit'))), total: jobs.length };
    }
    if (command === 'status') return structuredClone(records.get(id) ?? { status: 'failed', error_kind: 'unknown_job' });
    if (command === 'summary') return { groups: [] };
    if (command === 'repeat-guard') return { status: 'completed' };
    if (command === 'verification-version') return { status: 'completed', verification_version: version };
    if (command === 'review') {
      const original = records.get(id);
      const review = JSON.parse(options.stdin);
      original.verification = { ...review, time: time + records.size + 20 };
      original.verification_status = review.status;
      return structuredClone(original);
    }
    assert.equal(command, 'start');
    const request = JSON.parse(options.stdin);
    starts.push(request);
    const verification = request.context.verification_of;
    const job = add(`new-${starts.length}`, { context: request.context,
      ...(verification ? { verification_version: version, verification_scope: request.context.routing?.verification_scope } : {}),
      structured: { criteria: request.context.acceptance.map(criterion => ({ criterion, status: 'met', evidence: '现场核对' })) } });
    if (verification && verificationResults) {
      Object.assign(job, { engine: pick('--engine') ?? 'codex', task_options: { model: pick('--model') } }, verificationResults.shift());
    }
    return job;
  };
  // disposers collects what the plugin registers with ctx.effect, so a test can unload the instance.
  const load = (overrides = {}, plugin = apply, disposers) => {
    const tools = {};
    const previous = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = root;
    try {
      const effect = disposers && ((setup) => { const dispose = setup(); if (dispose) disposers.push(dispose); });
      plugin({ tools: { register(tool) { tools[tool.name] = tool; }, guard(fn) { handlers.guard = fn; } },
        on(name, fn) { handlers[name] = fn; }, ...(effect ? { effect } : {}) },
        { autoVerify: 'off', closeoutGuard: false, continueFreshAboveTokens: 0,
          reportSchema: '/fixtures/report.v2.schema.json', ...config, ...overrides }, run);
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
    }
    return tools;
  };
  return { records, add, load, starts, calls, handlers, state, setVersion(value) { version = value; } };
}

const astra = 'codex/gpt-6.3-astra';
const sol = 'codex/gpt-6.1-sol';
const failedCheck = { status: 'failed', execution_status: 'failed', report_status: 'missing', structured: undefined };
const refused = { ...failedCheck, error_kind: 'model_refused', refusal_scope: 'full' };
const exhausted = { ...failedCheck, error_kind: 'quota_exhausted', error: 'Model quota exhausted' };
const deniedCommand = { ...failedCheck, error_kind: 'permission_denied',
  error: 'agy permission denied: permission check failed for command "Get-ChildItem"' };

function fallbackFixture(t, config = {}, results = []) {
  const h = fixture(t, {
    defaultEngine: 'codex', lockEngine: true, model: sol, verifyEngine: 'codex', verifyModel: astra,
    verifyServiceTier: 'default', readOnlyEffort: 'high', gemini: { command: 'C:/tools/agy.exe', model: 'configured-gemini' },
    closeoutGuard: true, closeoutEvidence: 'independent', verifyFallback: { enabled: true }, ...config,
  }, results);
  h.add('original', { cwd: 'D:/project', context: { must_verify: [1] }, files_changed: [{ path: 'docs/report.md' }],
    structured: { criteria: acceptance.map(criterion => ({ criterion, status: 'met', evidence: '日志可核对' })) } });
  const tools = h.load();
  const verify = (job_id = 'original') => tools.codex_verify.execute({ job_id, engine: 'gemini', model: sol,
    routing: { verify_fallback_target: 'gemini' }, samples: 3, focus: '检查原始读数' }, caller());
  const status = job_id => tools.codex_status.execute({ job_id }, caller());
  const close = () => tools.codex_review.execute({ job_id: 'original', status: 'verified',
    criteria: acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: '核对了原始日志' })) }, caller());
  const options = () => h.calls.filter(([argv]) => argv[0] === 'start').map(([argv]) =>
    ['--engine', '--model', '--effort', '--service-tier'].map(name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : null));
  return { ...h, verify, status, close, tools, options };
}

test('verifyFallback: a locked primary refusal starts read-only Sol and only the successful check satisfies must_verify', async t => {
  const h = fallbackFixture(t);
  const loaded = JSON.parse(readFileSync(path.join(h.state, 'loaded.json'), 'utf8'));
  assert.equal(loaded.verifyServiceTier, 'default');
  assert.deepEqual(loaded.verifyFallback, { enabled: true, chain: [sol, 'gemini', 'planner'],
    onRefusal: true, onTaskConflictBlocked: true, onQuotaExhausted: true });
  await h.verify();
  assert.deepEqual(h.options(), [[null, astra, 'high', 'default']]);
  Object.assign(h.records.get('new-1'), refused);
  await assert.rejects(h.close(), /codex_verify/);
  const result = await h.status('new-1');
  assert.equal(result.fallback?.verify_fallback_target, sol, result.next);
  assert.deepEqual(h.options()[1], [null, sol, 'high', 'default']);
  const first = h.starts[0].context;
  const { routing, write, verification_of, acceptance: targets } = h.starts[1].context;
  assert.equal(write, false);
  assert.equal(verification_of, 'original');
  assert.deepEqual(targets, first.acceptance);
  assert.equal(routing.verification_scope, first.routing.verification_scope);
  assert.equal(routing.verify_fallback_from, astra);
  assert.equal(routing.verify_fallback_reason, 'model_refused');
  assert.deepEqual(routing.verify_fallback_attempted, [astra, sol]);
  await assert.rejects(h.verify(), /复用核验 new-2/);
  const closed = await h.close();
  assert.equal(closed.verification_status, 'verified');
  assert.equal(closed.verification.verify_fallback_target, sol);
});

test('verifyFallback: two immediate refusals reach Gemini with ordered history and independent evidence', async t => {
  const h = fallbackFixture(t, { allowHostAccess: true, defaultEngine: 'gemini' }, [refused, refused]);
  const source = h.records.get('original');
  Object.assign(source, { sandbox: 'danger-full-access', evidence_dir: '/external/evidence',
    evidence_dir_windows: 'C:/external/evidence', worktree_commit: 'abc123' });
  source.context.task = task.repeat(40);
  const result = await h.verify();
  assert.deepEqual(h.options(), [[null, astra, 'high', 'default'], [null, sol, 'high', 'default'],
    ['gemini', 'configured-gemini', null, null]], result.next);
  const { context } = h.starts[2];
  const argv = h.calls.filter(([args]) => args[0] === 'start').map(([args]) => args);
  assert.deepEqual(argv.map(args => args.includes('danger-full-access')), [true, false, false]);
  for (const { prompt } of h.starts.slice(0, 2)) {
    assert.match(prompt, /先查证据目录 .*external\/evidence/);
    assert.match(prompt, /实际运行验收检查/);
  }
  const { prompt } = h.starts[2];
  assert.match(prompt, /禁止执行任何.*终端命令/);
  assert.match(prompt, /禁止读取工作区.*之外/);
  assert.match(prompt, /只读文件工具.*D:\/project/);
  assert.match(prompt, /docs\/report.md/);
  assert.match(prompt, /blocked.*\[环境\].*沙箱/);
  assert.doesNotMatch(prompt, /实际运行验收检查|逐条运行|git diff|先查证据目录|\/external\/|\/runner\/jobs|prompt\.txt|项目外|TMPDIR/);
  assert.equal(context.write, false);
  assert.equal(context.verification_of, 'original');
  assert.equal(context.routing.verify_fallback_from, sol);
  assert.equal(context.routing.verify_fallback_target, 'gemini');
  assert.deepEqual(context.routing.verify_fallback_attempted, [astra, sol, 'gemini']);
  assert.deepEqual(context.routing.verify_fallback_history.map(({ target, reason }) => [target, reason]),
    [[astra, 'model_refused'], [sol, 'model_refused']]);
  await assert.rejects(h.verify(), /复用核验 new-3/);
  assert.equal((await h.close()).verification_status, 'verified');
});

test('verifyFallback: host Gemini retains evidence access and checks', async t => {
  const h = fallbackFixture(t, { allowHostAccess: true, verifyEngine: 'gemini' });
  h.records.get('original').sandbox = 'danger-full-access';
  await h.verify();
  assert.equal(h.options()[0][0], 'gemini');
  assert.match(h.starts[0].prompt, /先查证据目录/);
  assert.match(h.starts[0].prompt, /实际运行验收检查/);
});

test('verifyFallback: two conflicts and a permission denial reach the planner once with the original scope', async t => {
  const h = fallbackFixture(t, { workspaces: ['/work'], plannerReads: 'products' });
  await h.verify();
  for (const id of ['new-1', 'new-2']) {
    const job = h.records.get(id);
    job.structured.blockers.push(question('conflict', 'task_conflict'));
    job.structured.criteria[0].status = 'blocked';
    job.criteria_counts = { blocked: 1 };
    await h.status(id);
  }
  Object.assign(h.records.get('new-3'), deniedCommand);
  const [first, replay] = await Promise.all([h.status('new-3'), h.status('new-3')]);
  assert.equal(first.fallback?.verify_fallback_target, 'planner', first.next);
  assert.deepEqual(replay.fallback, first.fallback);
  assert.deepEqual(first.fallback.verify_fallback_history.map(({ target, reason }) => [target, reason]),
    [[astra, 'task_conflict_blocked'], [sol, 'task_conflict_blocked'], ['gemini', 'permission_denied']]);
  assert.match(first.next, /DeepSeek 只读复核/);
  assert.ok(first.next.includes(deniedCommand.error));
  assert.doesNotMatch(first.next, /write=true/);
  await assert.rejects(h.close(), /实查/);
  await h.status('new-2');
  assert.equal(h.starts.length, 3);
});

test('verifyFallback: exhausted permission denial reports history and original error even on immediate failure', async t => {
  const h = fallbackFixture(t, { verifyFallback: { enabled: true, chain: ['gemini'] } }, [refused, deniedCommand]);
  const result = await h.verify();
  assert.match(result.next, /回退链已耗尽/);
  assert.equal(result.fallback.fallback.status, 'blocked');
  assert.ok(result.next.includes(deniedCommand.error));
  assert.deepEqual(result.fallback.fallback.verify_fallback_history.map(item => item.reason), ['model_refused', 'permission_denied']);
  await h.status('new-2');
  assert.equal(h.starts.length, 2);
});

test('verifyFallback: read-only primary denial advances once, ordinary permission failures stay terminal', async t => {
  const h = fallbackFixture(t);
  await h.verify();
  Object.assign(h.records.get('new-1'), deniedCommand);
  await Promise.all([h.status('new-1'), h.status('new-1')]);
  assert.equal(h.options()[1][1], sol);
  const ordinary = h.add('read', { engine: 'gemini', context: { write: false }, ...deniedCommand });
  const failure = await h.status(ordinary.job_id);
  assert.equal(failure.status, 'failed');
  assert.equal(failure.error_kind, 'permission_denied');
  assert.equal(failure.fallback, undefined);
  assert.equal(h.starts.length, 2);
});

test('permission receipts distinguish commands, external reads, writes and unspecified denials', async t => {
  const h = fallbackFixture(t, { verifyFallback: { enabled: false } });
  await h.verify();
  const job = h.records.get('new-1');
  Object.assign(job, deniedCommand, { engine: 'gemini' });
  for (const [error, expected] of [[deniedCommand.error, /命令/], ['Shell was blocked', /命令/],
    ['permission check failed for read_file outside the workspace', /读取.*工作区/],
    ['a tool required the "write_file" permission', /写入/], ['Tool requires user approval', /权限/]]) {
    job.error = error;
    const { next } = await h.status(job.job_id);
    assert.match(next, expected);
    assert.doesNotMatch(next, /write=true/);
  }
  h.add('write-request', { ...deniedCommand, context: { write: false }, error: 'write_file denied' });
  assert.match((await h.status('write-request')).next, /write=true.*scope/);
});

test('verifyFallback: planner reads only the original scope and must cite observed evidence before independent closeout', async t => {
  const h = fallbackFixture(t, { workspaces: ['/work'], plannerReads: 'products' }, [refused, refused, refused]);
  const original = h.records.get('original');
  original.structured.criteria[1].status = 'not_met';
  const value = await h.verify();
  assert.equal(h.starts.length, 3);
  const permit = value.fallback.fallback.fallback;
  assert.equal(permit.verify_fallback_target, 'planner', value.next);
  assert.equal(permit.job_id, 'original');
  assert.deepEqual(permit.verify_fallback_attempted, [astra, sol, 'gemini', 'planner']);
  assert.match(value.next, /astra.*model_refused.*sol.*model_refused.*gemini.*model_refused.*DeepSeek/);
  const file = 'D:/project/docs/source.md';
  const call = (name, file_path = file, ownerId = owner) => ({ ...caller(ownerId), name, arguments: { file_path } });
  const read = () => call('read');
  const submit = () => h.tools.codex_review.execute({ job_id: original.job_id, status: 'verified',
    criteria: acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: `docs/source.md 第 ${i + 1} 行与实际读数一致` })) }, caller());
  const execute = h.handlers['tools/execute'];
  const denied = async exec => {
    const result = await execute(exec, () => assert.fail('a denied tool must not run'));
    assert.equal(result.isError, true);
  };
  assert.ok(h.handlers.guard(call('write')));
  assert.equal(h.handlers.guard(read()), undefined);
  await denied(call('read', 'D:/project/docs/../outside.md'));
  await denied(call('read', file, 'other'));
  await execute(read(), async () => ({ isError: true }));
  await assert.rejects(submit(), /实查/);
  await execute(read(), async () => ({ content: [{ type: 'text', text: '实测记录' }] }));
  await assert.rejects(h.close(), /实查/);
  const closed = await submit();
  assert.equal(closed.verification_status, 'verified');
  assert.equal(closed.verification.verify_fallback_target, 'planner');
  assert.deepEqual(closed.verification.verify_fallback_reads, ['d:/project/docs/source.md']);
  await denied(read());
  await h.status('new-3');
  await denied(read());
  assert.equal(h.starts.length, 3);
});

test('verifyFallback: only an explicit task_conflict with a blocked criterion advances, blocked checks are never reused', async t => {
  for (const [kind, evidence] of [['task_conflict', '任务要求冲突'], ['environment', '环境不可用'],
    [null, '缺少证据'], [null, '命令失败，task_conflict'], ['task_conflict', null]]) {
    const h = fallbackFixture(t);
    await h.verify();
    const job = h.records.get('new-1');
    if (kind) job.structured.blockers.push(question('check', kind));
    if (evidence) {
      Object.assign(job.structured.criteria[0], { status: 'blocked', evidence });
      job.criteria_counts = { blocked: 1 };
    }
    const result = await h.status(job.job_id);
    if (kind === 'task_conflict' && evidence) {
      assert.equal(result.fallback?.verify_fallback_reason, 'task_conflict_blocked', result.next);
      assert.equal(h.options()[1][1], sol);
    } else {
      assert.equal(h.starts.length, 1, result.next);
      if (evidence) {
        await h.verify();
        assert.equal(h.options()[1][1], astra);
      }
    }
  }
});

test('verifyFallback: switches, disk quota and ordinary write refusals never trigger routing', async t => {
  for (const [verifyFallback, result] of [[undefined, refused], [{ enabled: true, onRefusal: false }, refused],
    [{ enabled: true, onQuotaExhausted: false }, exhausted],
    [{ enabled: true }, { ...failedCheck, error_kind: 'permanent', error: 'Disk quota exceeded' }],
    [{ enabled: true }, { ...failedCheck, error_kind: 'permanent', error: 'Disk quota exhausted' }]]) {
    const h = fallbackFixture(t, { verifyFallback }, [result]);
    await h.verify();
    assert.equal(h.starts.length, 1);
  }
  const h = fallbackFixture(t, { verifyFallback: { enabled: true, onTaskConflictBlocked: false } });
  await h.verify();
  const job = h.records.get('new-1');
  job.structured.blockers.push(question('check', 'task_conflict'));
  job.structured.criteria[0].status = 'blocked';
  job.criteria_counts = { blocked: 1 };
  await h.status(job.job_id);
  Object.assign(h.records.get('original'), refused);
  await h.status('original');
  assert.equal(h.starts.length, 1);
});

test('verifyFallback: model cooldown skips Astra for another source and leaves ordinary writes locked', async t => {
  const h = fallbackFixture(t, {}, [exhausted]);
  const result = await h.verify();
  assert.equal(result.fallback?.verify_fallback_reason, 'quota_exhausted', result.next);
  assert.equal(h.options()[1][1], sol);
  h.add('other', { files_changed: [{ path: 'docs/report.md' }] });
  const next = await h.verify('other');
  assert.equal(next.verify_fallback?.verify_fallback_target, sol, next.next);
  assert.deepEqual(next.verify_fallback.verify_fallback_attempted, [sol]);
  assert.ok(next.verify_fallback.verify_fallback_until > Date.now());
  assert.equal(h.starts[2].context.verification_of, 'other');
  await h.tools.codex_run.execute({ task: 'Update docs/other.md.', acceptance, write: true, engine: 'gemini',
    scope: ['docs/other.md'] }, caller('separate-writer'));
  assert.deepEqual(h.options()[3].slice(0, 2), [null, sol]);
});

test('verifyFallback: pool-wide exhaustion skips every Codex target, even across concurrent status and replay', async t => {
  const h = fallbackFixture(t, { verificationReuse: false, verifyFallback: { enabled: true, chain: [sol, 'codex/other', 'gemini'] } });
  await h.verify();
  Object.assign(h.records.get('new-1'), failedCheck, { error_kind: 'permanent', error: 'Account usage limit reached' });
  await Promise.all([h.status('new-1'), h.status('new-1')]);
  assert.deepEqual(h.options(), [[null, astra, 'high', 'default'], ['gemini', 'configured-gemini', null, null]]);
  const { routing } = h.starts[1].context;
  assert.deepEqual(routing.verify_fallback_attempted, [astra, 'gemini']);
  assert.deepEqual(routing.verify_fallback_history.filter(item => item.skipped).map(item => item.target), [sol, 'codex/other']);
  Object.assign(h.records.get('new-2'), refused);
  assert.match((await h.status('new-2')).fallback.error, /回退链已耗尽/);
  const reloaded = h.load();
  for (const job_id of ['new-1', 'new-2']) await reloaded.codex_status.execute({ job_id }, caller());
  assert.equal(h.starts.length, 2);
});

test('repeat after two identical blocking outcomes survives reload and only follows dispatch ownership', async t => {
  const harness = fixture(t);
  const input = { task, acceptance, write: true, scope: ['docs'] };
  const outcome = { blockers: [question('same-output-boundary')] };
  harness.add('round-1', { thread_id: 'thread', structured: outcome });
  harness.add('round-2', { context: { routing: { parent_job_id: 'round-1' } }, structured: outcome });
  const tools = harness.load();
  await assert.rejects(tools.codex_run.execute(input, caller()), /round-1 → round-2.*same-output-boundary.*rerun_after_change/);
  assert.equal(harness.starts.length, 0);
  writeFileSync(path.join(harness.state, 'handover.json'), JSON.stringify({ links: { successor: { from: owner } } }));
  const reloaded = harness.load();
  await assert.rejects(reloaded.codex_continue.execute({ job_id: 'round-2' }, caller('successor')), /round-1 → round-2/);
  const unrelated = caller('observer', [{ type: 'job/registered', data: { owner: 'observer', label: 'Codex round-2' } }]);
  await assert.rejects(reloaded.codex_continue.execute({ job_id: 'round-2' }, unrelated), /不属于当前会话/);
  await reloaded.codex_run.execute(input, unrelated);
  await reloaded.codex_continue.execute({ job_id: 'round-2', rerun_after_change: '采集源已由用户恢复可用' }, caller('successor'));
  assert.equal(harness.starts.length, 2);
  assert.equal(harness.starts[1].context.continuation.parent_job_id, 'round-2');
});

test('different blockers on successive rework rounds leave the next dispatch available', async t => {
  const harness = fixture(t);
  harness.add('layer-1', { structured: { blockers: [question('missing-option')] } });
  harness.add('layer-2', { context: { continuation: { parent_job_id: 'layer-1' } }, structured: { blockers: [question('missing-input')] } });
  await harness.load().codex_continue.execute({ job_id: 'layer-2' }, caller());
  assert.equal(harness.starts.length, 1);
});

test('changed wording buys only one unchanged retry across reload and handover', async t => {
  const harness = fixture(t);
  const blocked = { blockers: [question('same-observation-gap')] };
  harness.add('first', { structured: blocked });
  harness.add('second', { context: { continuation: { parent_job_id: 'first' } }, structured: blocked });
  const original = harness.load();
  const attempted = await original.codex_continue.execute({ job_id: 'second', rerun_after_change: '环境条件据称已恢复' }, caller());
  const newest = harness.records.get(attempted.job_id);
  newest.structured = structuredClone(harness.records.get('second').structured);
  assert.equal(newest.context.routing.convergence_override, true);
  writeFileSync(path.join(harness.state, 'handover.json'), JSON.stringify({ links: { successor: { from: owner } } }));
  const tools = harness.load();
  for (const rerun_after_change of ['已再次确认环境变了', '现在据称改用另一方法']) {
    await assert.rejects(tools.codex_continue.execute({ job_id: newest.job_id, rerun_after_change }, caller('successor')), error => {
      assert.match(error.message, /已用完一次机会[\s\S]*自动转交 DeepSeek[\s\S]*未能转交 DeepSeek/);
      assert.ok(!error.message.includes('rerun_after_change'));
      return true;
    });
  }
  assert.equal(harness.starts.length, 1);
  await tools.codex_run.execute({ task, acceptance, write: true, scope: ['docs/report.md'] }, caller('successor'));
  assert.equal(harness.starts[1].context.routing?.convergence_override, undefined);
  harness.records.delete('new-2');
  newest.structured.blockers = [question('next-observation-gap')];
  await tools.codex_continue.execute({ job_id: newest.job_id }, caller('successor'));
  assert.equal(harness.starts[2].context.routing?.convergence_override, undefined);
});

test('historical evidence stays visible without debt or later verification or shifted must_verify indices', async t => {
  const harness = fixture(t);
  const evidence = ['留存开工前的快照', '核实报告输出', '复查导出清单'];
  const job = harness.add('history-437', { context: { acceptance: evidence }, files_changed: [{ path: 'docs/report.md' }],
    structured: { criteria: evidence.map((criterion, index) => ({
      criterion, status: index === 0 ? 'blocked' : 'met', evidence: index === 0 ? '开工时未采集' : '输出可以复核',
    })) } });
  const review = { job_id: job.job_id, status: 'accepted_deviations', criteria: [
    { index: 1, status: 'blocked', evidence: '原记录没有采集', accepted: '对应时点已经过去，无法重采', historical_gap: 'missing_snapshot' },
    { index: 2, status: 'met', evidence: '读取了现有报告' },
    { index: 3, status: 'met', evidence: '清单与报告一致' },
  ] };
  const tools = harness.load();
  await tools.codex_review.execute(review, caller());
  const ledger = JSON.parse(readFileSync(path.join(harness.state, 'accepted-open.json'), 'utf8'));
  assert.deepEqual(ledger.items, []);
  assert.deepEqual(ledger.historical.map(item => [item.key, item.reason]), [['1', review.criteria[0].accepted]]);
  const reloaded = harness.load();
  assert.equal((await reloaded.codex_summary.execute({}, caller())).accepted_open_ledger.historical.length, 1);
  job.context.must_verify = [3];
  await reloaded.codex_continue.execute({ job_id: job.job_id, resolution: '检查交付文件与现行清单是否一致' }, caller());
  assert.deepEqual(harness.starts[0].context.acceptance, evidence.slice(1));
  assert.deepEqual(harness.starts[0].context.must_verify, [2]);
  await reloaded.codex_verify.execute({ job_id: job.job_id }, caller());
  assert.ok(!harness.starts[1].context.acceptance.some(text => text.includes(evidence[0])));
  job.context.must_verify = [1];
  await assert.rejects(reloaded.codex_review.execute(review, caller()), /historical_gap.*must_verify/);
  job.context.must_verify = [];
  job.context.acceptance[0] = '留存开工前的快照以校验数据完整性';
  await assert.rejects(reloaded.codex_review.execute(review, caller()), /historical_gap.*数据完整性/);
});

test('preflight rejects explicit required writes and preserves a real read-only investigation', async t => {
  const harness = fixture(t);
  const { codex_run, codex_continue } = harness.load();
  const read = { task: '【约束】\n- 全程只读：不写文件、不改配置。\n仅核实原始读数并汇报现状。', acceptance, write: false };
  await assert.rejects(codex_run.execute({ ...read, required_writes: ['docs/report.md'] }, caller()), /write=false.*全程只读.*report.md/);
  await assert.rejects(codex_run.execute({ ...read, task: `${read.task}\n- 写出 \`docs/report.md\`` }, caller()), /write=false.*report.md/);
  await assert.rejects(codex_run.execute({ ...read, task: `${read.task}\n【交付】\n- draft.md\n- draft-summary.json（含结论）` }, caller()), /write=false.*draft.md.*draft-summary.json/);
  await assert.rejects(codex_run.execute({ ...read, task, write: true, scope: ['docs'], required_writes: ['cache/probe.json'] }, caller()), /probe.json.*不在 scope.*docs/);
  harness.add('blocked-original', { context: { task: `${read.task}\n- 写出 \`docs/report.md\``, write: false },
    structured: { blockers: [question('write-conflict', 'task_conflict')] } });
  await assert.rejects(codex_continue.execute({ job_id: 'blocked-original', answers: [{ id: 'write-conflict', answer: '复用原权限' }] }, caller()), /全程只读.*report.md/);
  assert.equal(harness.starts.length, 0);
  await codex_run.execute(read, caller());
  assert.equal(harness.starts.length, 1);
});

test('closeout, hand-entered review IDs and answer IDs return resubmission data for owned jobs', async t => {
  const harness = fixture(t, { closeoutGuard: true });
  harness.add('runner-real', { structured: { blockers: [question('B1', 'task_conflict'), question('B2', 'task_conflict')] } });
  harness.add('runner-foreign', { context: { owner: 'another' } });
  const tools = harness.load();
  for (const attempt of [
    () => tools.codex_run.execute({ task, acceptance, write: false }, caller()),
    () => tools.codex_review.execute({ job_id: 'invented-id', status: 'accepted_deviations', criteria: [] }, caller()),
  ]) {
    await assert.rejects(attempt, error => {
      const resubmit = JSON.parse(error.message.split('\ncodex_review ')[1]);
      assert.equal(resubmit.job_id, 'runner-real');
      assert.deepEqual(resubmit.criteria.map(item => item.index), [1, 2]);
      assert.ok(!error.message.includes('runner-foreign'));
      assert.doesNotMatch(error.message, /先对 runner-real 派 codex_verify|先 codex_verify|带 verify_previous|codex_continue、codex_verify/);
      return true;
    });
  }
  const receipt = await tools.codex_continue.execute({ job_id: 'runner-real', answers: [
    { id: 'B1', answer: '已选的答复' }, { id: 'B2', answer: '重复值甲' }, { id: 'B2', answer: '重复值乙' },
  ] }, caller());
  assert.deepEqual(receipt.resubmit, { job_id: 'runner-real', answers: [{ id: 'B1', answer: '已选的答复' }, { id: 'B2', answer: '<待填>' }] });
  assert.equal(harness.starts.length, 0);
});

test('asset-less blocked rounds skip automatic and explicit verification; first and changed checks still run', async t => {
  // blocked-44s 只在等 task_conflict 的回答，默认 autoVerifySkipQuestions 下根本不自动核验；这里关掉它，测无产物跳过本身。
  const harness = fixture(t, { autoVerify: 'flagged', autoVerifySkipQuestions: false });
  harness.add('blocked-44s', { duration_s: 44, context: { must_verify: [1] },
    structured: { blockers: [question('scope-denied', 'task_conflict')] } });
  harness.add('with-product', { files_changed: [{ path: 'docs/report.md' }], context: { must_verify: [1] } });
  const tools = harness.load();
  assert.match((await tools.codex_status.execute({ job_id: 'blocked-44s' }, caller())).auto_verify.skipped, /未记录改动或可核验结果/);
  await assert.rejects(tools.codex_verify.execute({ job_id: 'blocked-44s' }, caller()), /未记录改动或可核验结果/);
  assert.equal(harness.starts.length, 0);
  await tools.codex_verify.execute({ job_id: 'with-product' }, caller());
  assert.match(harness.starts[0].context.acceptance[0], /原验收第 1 条/);
  const reloaded = harness.load();
  await assert.rejects(reloaded.codex_verify.execute({ job_id: 'with-product' }, caller()), error => {
    assert.equal(error.code, 'VERIFICATION_UNNEEDED');
    assert.match(error.message, /with-product.*文件及核验范围未变.*new-1/);
    assert.match(error.message, /已有完整核验回执时直接记录原单 with-product；仅缺回执时用 codex_status/);
    assert.match(error.message, /报告截断时用 codex_output/);
    return true;
  });
  await reloaded.codex_verify.execute({ job_id: 'with-product', focus: '新增抽查主题' }, caller());
  harness.setVersion('tree-2');
  await reloaded.codex_verify.execute({ job_id: 'with-product' }, caller());
  assert.equal(harness.starts.length, 3);
});

test('reported met including must_verify still triggers automatic and explicit verification with zero changed files', async t => {
  const harness = fixture(t, { autoVerify: 'flagged' });
  const checks = ['确认条件一', '确认条件二', '确认条件三', '复测关键结果', '检查副作用'];
  const overrides = { context: { acceptance: checks, must_verify: [4] }, duration_s: 44,
    structured: { summary: '上轮已完成，本轮只读核对，未修改文件',
      criteria: checks.map((criterion, index) => ({ criterion, status: index < 3 ? 'blocked' : 'met',
        evidence: index < 3 ? '本轮未执行' : '上轮结果，本轮只读检查' })) } };
  harness.add('automatic-mixed', overrides);
  const tools = harness.load();
  const automatic = (await tools.codex_status.execute({ job_id: 'automatic-mixed' }, caller())).auto_verify;
  assert.equal(harness.records.get(automatic.job_id).context.verification_of, 'automatic-mixed');
  harness.add('explicit-mixed', overrides);
  const explicit = await harness.load({ autoVerify: 'off' }).codex_verify.execute({ job_id: 'explicit-mixed' }, caller());
  assert.equal(harness.records.get(explicit.job_id).context.verification_of, 'explicit-mixed');
  assert.ok(harness.starts.every(start => start.context.acceptance[0].includes('原验收第 4 条')));
});

test('an instance unloaded by a hot reload leaves automatic verification to the current one', async t => {
  const harness = fixture(t, { autoVerify: 'flagged' });
  const checks = ['确认条件一', '确认条件二', '复测关键结果'];
  harness.add('finished-after-reload', { context: { acceptance: checks, must_verify: [3] }, duration_s: 44,
    structured: { criteria: checks.map((criterion) => ({ criterion, status: 'met', evidence: '本轮实测' })) } });
  const disposers = [];
  const stale = harness.load({}, apply, disposers);
  disposers.forEach((dispose) => dispose());
  assert.equal((await stale.codex_status.execute({ job_id: 'finished-after-reload' }, caller())).auto_verify, undefined);
  assert.equal(harness.starts.length, 0);
  await harness.load().codex_status.execute({ job_id: 'finished-after-reload' }, caller());
  assert.deepEqual(harness.starts.map((start) => start.context.verification_of), ['finished-after-reload']);
});

test('turning off convergence, historical gaps and verification reuse preserves the baseline trace plus writer preflight and review refresh', async t => {
  const trace = async (plugin, config) => {
    const harness = fixture(t);
    const source = harness.add('source', { thread_id: 'thread', structured: { blockers: [question('missing-input')] } });
    const tools = harness.load(config, plugin);
    await tools.codex_run.execute({ task, acceptance, write: false }, caller());
    await tools.codex_continue.execute({ job_id: source.job_id }, caller());
    await tools.codex_review.execute({ job_id: source.job_id, status: 'needs_changes',
      criteria: acceptance.map((_item, index) => ({ index: index + 1, status: 'blocked', evidence: '前置仍缺失' })) }, caller());
    await tools.codex_verify.execute({ job_id: source.job_id }, caller());
    return harness.calls.map(([argv, stdin]) => {
      const payload = stdin && JSON.parse(stdin);
      if (payload?.context?.dispatcher) delete payload.context.dispatcher;
      return [argv, payload];
    });
  };
  const actual = await trace(apply, { convergenceGuard: false, historicalGapReview: false, verificationReuse: false });
  const writerQuery = ([argv]) => argv[0] === 'list' && !argv.includes('--owner') && argv.includes('--status');
  // 核验前查写单一次，可写续接派出前查运行中的核验一次。
  assert.equal(actual.filter(writerQuery).length, 2);
  // 关闭收尾查询时，续作只有子单和线程查询，needs_changes 只有原单状态。各补一次跨线程返工历史。
  const traceWithRework = actual.filter(call => !writerQuery(call));
  const reworkQuery = ([argv]) => argv.includes('--rework-for');
  assert.deepEqual(traceWithRework.filter(reworkQuery).map(([argv]) => argv[argv.indexOf('--rework-for') + 1]), ['source', 'source']);
  const baselineTrace = traceWithRework.filter(call => !reworkQuery(call));
  // 核验 needs_changes 原单后的只读查询属于 reviewSkeleton 刷新，不受这三个功能开关影响。
  const beforeReceipt = baselineTrace.slice(0, baselineTrace.findLastIndex(([argv]) => argv[0] === 'start') + 1);
  const baselineEntry = process.env.CONDUCTOR_BASELINE_ENTRY;
  if (baselineEntry) {
    const baseline = await import(pathToFileURL(baselineEntry));
    assert.deepEqual(beforeReceipt, await trace(baseline.apply, {}));
  }
  assert.deepEqual(traceWithRework.map(call => reworkQuery(call) ? `${call[0][0]} --rework-for` : call[0][0]), [
    'repeat-guard', 'start', 'status', 'list', 'list', 'repeat-guard', 'list --rework-for', 'start',
    'status', 'list --rework-for', 'review', 'status', 'list', 'repeat-guard', 'start',
    'list', 'list', 'status', 'status', 'status',
  ]);
  assert.ok(actual.every(([argv]) => !argv.includes('--task-key')));
  assert.ok(beforeReceipt.every(([argv]) => !argv.includes('--verification-of')));
});

test('rewritten report rows match acceptance by position; answers to the stuck question are new input', async t => {
  const harness = fixture(t);
  const rows = (labels, kind = 'implementation', id = 'same-gap') => ({ blockers: [question(id, kind)],
    criteria: labels.map((label, i) => ({ criterion: label, status: i ? 'met' : 'blocked', evidence: '未获得该前置条件' })) });
  const rewritten = acceptance.map((text, i) => `${i + 1}. ${text}（执行端改写）`);
  const chain = (name, structured) => {
    harness.add(`${name}-1`, { structured });
    harness.add(`${name}-2`, { context: { continuation: { parent_job_id: `${name}-1` } }, structured });
  };
  chain('pos', rows(rewritten));
  chain('short', rows(rewritten.slice(0, 1)));
  chain('renumbered', rows([...rewritten].reverse()));
  chain('ask', rows(rewritten, 'user_input', 'pick-input'));
  const tools = harness.load();
  await assert.rejects(tools.codex_continue.execute({ job_id: 'pos-2' }, caller()), /pos-1 → pos-2 卡在 验收 1=blocked、implementation:same-gap/);
  // 条数不等或编号和位置对不上时，保持不按位置对应。
  await tools.codex_continue.execute({ job_id: 'short-2' }, caller());
  await tools.codex_continue.execute({ job_id: 'renumbered-2' }, caller());
  assert.equal(harness.starts.length, 2);
  // 只换说法、不回答卡住的问题照样拦；回答了它就是新输入。
  await assert.rejects(tools.codex_continue.execute({ job_id: 'ask-2', resolution: '按原约束继续' }, caller()), /ask-1 → ask-2.*user_input:pick-input/);
  await tools.codex_continue.execute({ job_id: 'ask-2', answers: [{ id: 'pick-input', answer: '改用已授权的第二项' }] }, caller());
  assert.equal(harness.starts.length, 3);
  assert.deepEqual(harness.starts[2].context.continuation.answers, [{ id: 'pick-input', answer: '改用已授权的第二项' }]);
});

test('resubmitting the same answer to the same stuck question is still a repeat; a different answer goes through', async t => {
  const harness = fixture(t);
  const structured = { blockers: [question('pick-input', 'user_input')] };
  const same = [{ id: 'pick-input', answer: '用第二项' }];
  harness.add('q-1', { structured });
  harness.add('q-2', { context: { continuation: { parent_job_id: 'q-1', answers: same, resolution: '' } }, structured });
  const tools = harness.load();
  await assert.rejects(tools.codex_continue.execute({ job_id: 'q-2', answers: same }, caller()), /q-1 → q-2 卡在/);
  assert.equal(harness.starts.length, 0);
  await tools.codex_continue.execute({ job_id: 'q-2', answers: [{ id: 'pick-input', answer: '改用第三项' }] }, caller());
  assert.equal(harness.starts.length, 1);
});

test('review receipts keep a failed write\'s reason; truncated change lists still name out-of-scope files', async t => {
  const harness = fixture(t);
  const files = Array.from({ length: 40 }, (_, i) => ({ path: i === 35 ? 'src/evil.py' : `docs/f${i}.md`, change: 'modified' }));
  harness.add('ask', { scope_paths: ['docs'], files_changed: files, files_changed_total: 40, files_changed_source: 'snapshot',
    structured: { blockers: [question('q1', 'user_input')] } });
  const tools = harness.load();
  const failed = { status: 'failed', error_kind: 'bridge_error', error: 'runner exited 2: Invalid review: criteria[0].index 9 out of range' };
  assert.match(tools.codex_review.output.render({}, failed)[0].text, /错误：runner exited 2: Invalid review/);
  const value = await tools.codex_status.execute({ job_id: 'ask' }, caller());
  assert.match(tools.codex_status.output.render({}, value)[0].text, /其中超出 scope 的：src\/evil\.py/);
});

test('self_blocked gate #2: consecutive task_conflict rounds return convergence_blocked even with new answers and renamed blocker ids', async t => {
  const harness = fixture(t);
  harness.add('tc-1', {
    thread_id: 'thread-tc',
    structured: { blockers: [question('worktree-path-conflict-r1', 'task_conflict')] },
  });
  harness.add('tc-2', {
    thread_id: 'thread-tc',
    context: {
      continuation: {
        parent_job_id: 'tc-1',
        answers: [{ id: 'worktree-path-conflict-r1', answer: '改用 /mnt 路径尝试' }],
        resolution: '',
      },
    },
    structured: { blockers: [question('main-repo-denied-r2', 'task_conflict')] },
  });
  const tools = harness.load();
  await assert.rejects(
    tools.codex_continue.execute({
      job_id: 'tc-2',
      answers: [{ id: 'main-repo-denied-r2', answer: '换 PowerShell 拼接路径再试一次' }],
    }, caller()),
    /tc-1 → tc-2.*task_conflict[\s\S]*自动转交 DeepSeek[\s\S]*未能转交 DeepSeek/,
  );
  assert.equal(harness.starts.length, 0);
  const events = readFileSync(path.join(harness.state, 'predispatch-events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(events.filter(row => row.category === 'convergence_blocked' && row.job_id === 'tc-2').length, 1);
});
