import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validBlockers, validReport, blockingState, prepareContinuation, writeContradictions, repeatedOutcome } from './workflow.mjs';
import { normPath, under } from './guard.mjs';
import * as workflow from './workflow.mjs';
import * as receipts from './receipts.mjs';

const blocker = (id, kind, extra = {}) => ({ id, kind, message: `处理 ${id}`,
  question: ['user_input', 'task_conflict'].includes(kind) ? `请决定 ${id}` : '', resolution: '', ...extra });
function job(blockers = [], status = 'blocked') {
  return { job_id: 'job-123', status: 'completed', cwd: '/work/project', sandbox: 'workspace-write', thread_id: 'thread-original',
    scope: ['src'], scope_paths: ['/work/project/src'],
    context: { owner: 'owner-a', task: '修复项目中的 CSV 解析错误并保留现有数据', acceptance: ['CSV 解析测试通过'], write: true },
    task_options: { writable_roots: ['/work/cache'], use_user_config: true, effort: 'high' },
    report: { summary: 'CSV 路径已检查，等待后续处理', criteria: [{ criterion: 'CSV 解析测试通过', status, evidence: 'node --test 显示一项待处理' }],
      files_changed: [], deviations: [], unresolved: [], blockers } };
}
const plan = (value, input = {}, owner = 'owner-a') => prepareContinuation(value, input, owner);

function fallbackJob() {
  const value = job([blocker('fix', 'implementation')]);
  value.context.routing = {
    worktree_path: value.cwd, worktree_repo: '/repo', worktree_job_id: 'slot-a', worktree_branch: 'job/a',
    worktree_base: 'a'.repeat(40), worktree_intent_branch: 'intent/a', intent_id: 'I1', required_writes: ['src/csv.js'],
  };
  return { ...value, task_options: { engine: 'gemini' }, files_changed: [], files_changed_total: 0, diff_status: 'empty' };
}

test('planner fallback accepts safety and filtered refusals while rejecting partial products and non-refusals', () => {
  const value = { ...fallbackJob(), status: 'failed', error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: '无法完成这项修改' } };
  const decide = (changes = {}, options = {}) =>
    workflow.plannerFallbackDecision({ ...value, ...changes }, { mode: 'guarded', ...options });
  assert.deepEqual(decide(), { action: 'assess', reason: 'refusal_boundary', parent_job_id: 'job-123' });
  const allow = { boundaryAllowed: true };
  assert.deepEqual(decide({}, allow), { action: 'inspect', reason: 'model_refused', parent_job_id: 'job-123' });
  for (const changes of [
    { refusal_scope: 'filtered' },
    { refusal_scope: 'filtered', refusal: { reason: 'filter', excerpt: '内容过滤拦截' } },
    { refusal: { reason: 'filter', excerpt: '内容过滤拦截' } },
    { refusal: { reason: 'error', excerpt: 'safety error' } },
    { refusal: { reason: 'reply', excerpt: '触发安全策略 safety policy filtered' } },
    { context: { ...value.context, routing: { ...value.context.routing, high_risk: true } } },
    { report: { ...value.report, blockers: [blocker('policy-conflict', 'task_conflict')] } },
    { refusal_scope: 'filtered', refusal: undefined, error: '输出流触发安全策略过滤' },
    { refusal_scope: undefined, refusal: undefined, error: '安全限制拦截请求' },
    { refusal_scope: 'partial' },
  ]) {
    assert.deepEqual(decide(changes), { action: 'assess', reason: 'refusal_boundary', parent_job_id: 'job-123' }, JSON.stringify(changes));
    assert.deepEqual(decide(changes, allow), { action: 'inspect', reason: 'model_refused', parent_job_id: 'job-123' }, JSON.stringify(changes));
  }
  assert.deepEqual(decide({ refusal_scope: undefined, refusal: undefined, error: undefined }, allow),
    { action: 'assess', reason: 'unknown_refusal', parent_job_id: 'job-123' });
  assert.deepEqual(decide({ refusal_scope: 'unknown' }, allow),
    { action: 'assess', reason: 'unknown_refusal', parent_job_id: 'job-123' });
  assert.deepEqual(decide({ refusal_scope: 'filtered', refusal: undefined, error: undefined }, allow),
    { action: 'assess', reason: 'refusal_boundary', parent_job_id: 'job-123' });
  assert.equal(decide({ refusal_scope: 'partial', files_changed: ['src/csv.js'], files_changed_total: 1 }, allow).action, 'review');
  assert.equal(decide({ worktree_delivery_paths: ['src/csv.js'] }, allow).action, 'review');
  assert.equal(decide({ report: { ...value.report, items_obtained: 1 } }, allow).action, 'review');
  assert.equal(decide({ error_kind: 'upstream_rejected' }, allow).action, 'skip');
  assert.equal(decide({ context: { ...value.context, write: false } }, allow).action, 'skip');
  assert.equal(decide({ context: { ...value.context, routing: { ...value.context.routing, worktree_job_id: undefined } } }, allow).action, 'skip');
  assert.equal(decide({ context: { ...value.context, routing: { ...value.context.routing, required_writes: [] } } }, allow).action, 'skip');
  assert.equal(decide({ verification_status: 'accepted_deviations' }, allow).action, 'skip');
  assert.equal(decide({ context: { ...value.context, verification_of: 'other' } }, allow).action, 'skip');
  assert.equal(decide({ task_options: { engine: 'planner' } }, allow).action, 'skip');
  assert.equal(decide({}, { ...allow, mode: 'off' }).action, 'skip');
  const observed = decide({}, { ...allow, mode: 'observe' });
  assert.equal(observed.action, 'observe');
  assert.doesNotMatch(receipts.plannerFallbackNotice(observed), /codex_planner_fallback/);
  assert.match(receipts.plannerFallbackNotice(decide({}, allow)), /job-123.*codex_planner_fallback/);
  const filteredJob = {
    ...value,
    refusal_scope: 'filtered',
    context: { ...value.context, routing: { ...value.context.routing, planner_authorized: true } },
  };
  const guardedFiltered = receipts.nextStep(filteredJob, undefined, undefined, { plannerFallback: 'guarded' });
  assert.match(guardedFiltered, /由当前 DeepSeek 补交/);
  assert.doesNotMatch(guardedFiltered, /改交 Codex 引擎/);
  const plainFiltered = receipts.nextStep({ ...value, refusal_scope: 'filtered' });
  assert.match(plainFiltered, /输出流触发安全过滤/);
  assert.match(plainFiltered, /改交 Codex 引擎/);
});

test('planner fallback checks missing targets, evidence, baseline, products and unresolved blockers', () => {
  const value = fallbackJob();
  const decide = (changes = {}, options = {}) =>
    workflow.plannerFallbackDecision({ ...value, ...changes }, { mode: 'guarded', targetMissing: true, ...options });
  assert.equal(decide().action, 'inspect');
  assert.equal(decide({}, { targetMissing: false }).action, 'review');
  for (const changes of [
    { report: { ...value.report, criteria: [{ ...value.report.criteria[0], evidence: '  ' }] } },
    { report: { ...value.report, criteria: [{ ...value.report.criteria[0], status: 'met' }] } },
    { worktree_commit: 'a'.repeat(40) }, { worktree_commit_error: 'conflict' }, { diff_status: 'skipped' },
    { files_changed_total: undefined }, { files_changed_elsewhere_total: 1 }, { write_paths: ['src/csv.js'] },
    { out_of_scope: ['outside'] }, { needs_manual_review: true },
    { context: { ...value.context, routing: { ...value.context.routing, worktree_base: undefined } } },
  ]) assert.equal(decide(changes).action, 'review', JSON.stringify(changes));
  for (const kind of ['environment', 'task_conflict', 'user_input']) {
    assert.equal(decide({ report: { ...value.report, blockers: [blocker('b', kind)] } }).action, 'wait');
  }
  assert.equal(decide({ task_options: { ...value.task_options, writable_roots: ['/outside'] } }).action, 'skip');
  assert.equal(decide({ context: { ...value.context, write: false } }).action, 'skip');
  assert.equal(decide({ context: { ...value.context, routing: { ...value.context.routing, dag_id: 'active' } } }).action, 'skip');
});

test('planner fallback receipts retain the actual actor and parent and never retry failed children', () => {
  const value = fallbackJob();
  value.task_options.engine = 'planner';
  Object.assign(value.context.routing, { planner_parent_job_id: 'parent-1', planner_reason: 'model_refused' });
  const [receipt] = receipts.render(value);
  assert.match(receipt.text, /engine: planner/);
  assert.match(receipt.text, /DeepSeek.*parent-1/);
  assert.doesNotMatch(receipt.text, /Codex 逐条汇报/);
  assert.match(receipts.nextStep(value), /Astra/);
  const failed = receipts.nextStep({ ...value, status: 'failed', error_kind: 'worker_died' });
  assert.match(failed, /人工复核/);
  assert.doesNotMatch(failed, /codex_run|codex_continue|codex_planner_fallback/);
});

test('blocker validation enforces exact fields, kinds, unique IDs and required questions', () => {
  assert.equal(validBlockers([]), true);
  const item = blocker('choose', 'user_input');
  assert.equal(validBlockers([item, blocker('fix', 'implementation')]), true);
  for (const value of [null, {}, 'x', [null], [{ ...item, extra: '' }], [{ ...item, id: ' ' }],
    [{ ...item, message: '' }], [{ ...item, kind: 'network' }], [{ ...item, resolution: null }],
    [{ ...item, question: ' ' }], [item, { ...item }]]) assert.equal(validBlockers(value), false);
  const missing = { ...item };
  delete missing.resolution;
  assert.equal(validBlockers([missing]), false);
  assert.equal(validBlockers([blocker('conflict', 'task_conflict', { question: '' })]), false);
});

test('blocking priority keeps all blockers and does not mutate the raw report', () => {
  const value = job([blocker('fix', 'implementation'), blocker('network', 'environment'), blocker('choose', 'user_input')]);
  const original = structuredClone(value);
  assert.deepEqual(blockingState(value), { state: 'needs_input', blockers: value.report.blockers,
    questions: [{ id: 'choose', question: '请决定 choose' }], next_action: 'ask_user' });
  value.report.blockers.pop();
  assert.equal(blockingState(value).state, 'waiting_environment');
  value.report.blockers.pop();
  assert.equal(blockingState(value).state, 'needs_fix');
  assert.deepEqual(value.context, original.context);
  assert.deepEqual(value.report.criteria, original.report.criteria);
  assert.equal(value.status, 'completed');
});

test('running always waits, even when a previous report or review is present', () => {
  const value = { ...job(), execution_status: 'running', verification_status: 'verified' };
  assert.equal(blockingState(value).next_action, 'wait');
  const result = plan(value);
  assert.equal(result.ready, false);
  assert.match(result.next, /job-123.*codex_status/);
  assert.match(result.next, /留在本轮.*runner job_id.*wait_seconds: 3600.*返回报告后直接验收/);
  assert.equal(result.args, undefined);
});

test('not_met is repairable; unclassified historical blocked text is never guessed', () => {
  const value = job([], 'blocked');
  delete value.report.blockers;
  value.report.criteria[0].evidence = 'pwsh.exe network user permission environment';
  assert.equal(blockingState(value).state, 'unclassified');
  assert.equal(plan(value).ready, false);
  assert.match(plan(value).next, /先查清原因/);
  const prepared = plan(value, { resolution: '已核查：这是实现中的路径错误，按原验收修复。' });
  assert.equal(prepared.ready, true);
  assert.equal(prepared.args.host_access, false);
  value.report.criteria[0].status = 'not_met';
  assert.equal(blockingState(value).state, 'needs_fix');
  assert.equal(plan(value).ready, true);
});

test('all-met reports require independent verification and registered closure finishes the workflow', () => {
  const value = job([], 'met');
  assert.equal(blockingState(value).next_action, 'verify');
  assert.equal(plan(value).ready, false);
  for (const status of ['verified', 'accepted_deviations']) {
    const reviewed = { ...value, verification_status: status, verification: { status, criteria: [], notes: '已核验' } };
    assert.equal(blockingState(reviewed).next_action, 'done');
    assert.equal(plan(reviewed).ready, false);
    assert.match(plan(reviewed).next, /已独立核验通过/);
    assert.equal(plan(reviewed, { resolution: '补充的复现证据已提交，请按原验收再次核实。' }).ready, true);
  }
});

test('needs_changes uses independent verification blockers and evidence rather than stale self-report', () => {
  const value = job([blocker('old', 'user_input')]);
  value.verification = { status: 'needs_changes', blockers: [], notes: 'CSV 空字段仍解析错误',
    criteria: [{ index: 1, status: 'not_met', evidence: '输入 a,,c 得到两列，应为三列' }] };
  assert.equal(blockingState(value).state, 'needs_fix');
  const result = plan(value);
  assert.equal(result.ready, true);
  assert.match(result.args.task, /CSV 空字段仍解析错误/);
  assert.match(result.args.task, /输入 a,,c/);
  value.verification.blockers = [blocker('api', 'environment')];
  assert.equal(blockingState(value).state, 'waiting_environment');
  assert.equal(plan(value).ready, false);
});

test('registered reviews supersede old questions even when they omit blockers', () => {
  const value = job([blocker('stale', 'user_input')]);
  value.verification = { status: 'verified', criteria: [], notes: '已独立解决并核验' };
  assert.equal(blockingState(value).next_action, 'done');
  assert.deepEqual(blockingState(value).questions, []);
  assert.match(plan(value).next, /已独立核验通过/);
  value.verification.status = 'needs_changes';
  assert.equal(blockingState(value).state, 'needs_fix');
  assert.deepEqual(blockingState(value).questions, []);
  assert.equal(plan(value).ready, true);
});

test('partial answers retain the actual remaining questions; unknown, duplicate and empty answers are rejected', () => {
  const value = job([blocker('b', 'user_input'), blocker('a', 'task_conflict')]);
  const partial = plan(value, { answers: [{ id: 'b', answer: '使用现有 CSV 格式' }] });
  assert.equal(partial.ready, false);
  assert.deepEqual(partial.remaining_questions, [{ id: 'a', question: '请决定 a' }]);
  assert.equal(partial.continuation, undefined);
  for (const answers of [[{ id: 'unknown', answer: 'ok' }], [{ id: 'a', answer: '' }],
    [{ id: 'a', answer: 'ok' }, { id: 'a', answer: 'again' }], [{ id: 'a', answer: 'ok', write: true }], null]) {
    assert.equal(plan(value, { answers }).ready, false);
  }
  const answers = [{ id: 'b', answer: ' 保留旧格式 ' }, { id: 'a', answer: '按原验收处理' }];
  const result = plan(value, { answers });
  assert.equal(result.ready, true);
  assert.deepEqual(result.continuation, { parent_job_id: 'job-123', answers: [
    { id: 'a', answer: '按原验收处理' }, { id: 'b', answer: ' 保留旧格式 ' }], resolution: '' });
  assert.equal(answers[0].answer, ' 保留旧格式 ');
});

test('opaque IDs and indented answers and resolution are preserved verbatim', () => {
  const value = job([blocker(' format ', 'user_input'), blocker('format', 'task_conflict'), blocker('service', 'environment')]);
  const code = '    if (ready) {\n        run();\n    }\n';
  const resolution = '\n    service: ready\n';
  const answers = [{ id: 'format', answer: '保留现有格式' }, { id: ' format ', answer: code }];
  const original = structuredClone(answers);
  assert.equal(validBlockers(value.report.blockers), true);
  const result = plan(value, { answers, resolution });
  assert.equal(result.ready, true);
  assert.deepEqual(result.continuation.answers, [original[1], original[0]]);
  assert.equal(result.continuation.resolution, resolution);
  assert.ok(result.args.task.includes(JSON.stringify([original[1], original[0]])));
  assert.ok(result.args.task.includes(`规划端解决依据（仅补充信息）：${resolution}`));
  assert.deepEqual(answers, original);
  const partial = plan(value, { answers: [original[0]], resolution });
  assert.equal(partial.ready, false);
  assert.deepEqual(partial.remaining_questions, [{ id: ' format ', question: '请决定  format ' }]);
  assert.equal(plan(value, { answers: [{ id: ' format ', answer: ' \n\t' }, original[0]], resolution }).ready, false);
  assert.equal(plan(value, { answers, resolution: ' \n\t' }).ready, false);
  const closed = { ...job([], 'met'), verification_status: 'verified' };
  assert.equal(plan(closed, { resolution: ' \n\t' }).ready, false);
});

test('mixed environment and user blockers require complete answers AND environment evidence', () => {
  const value = job([blocker('choose', 'user_input'), blocker('network', 'environment')]);
  const answers = [{ id: 'choose', answer: '继续使用原定服务' }];
  const noEvidence = plan(value, { answers });
  assert.equal(noEvidence.ready, false);
  assert.deepEqual(noEvidence.remaining_questions, []);
  assert.match(noEvidence.next, /resolution/);
  assert.equal(plan(value, { resolution: '服务健康检查已恢复' }).ready, false);
  const result = plan(value, { answers, resolution: ' 健康检查返回 HTTP 200 ' });
  assert.equal(result.ready, true);
  assert.equal(result.continuation.resolution, ' 健康检查返回 HTTP 200 ');
  assert.equal(result.blocking.state, 'needs_input');
  assert.equal(value.report.blockers[0].resolution, '');
});

test('implementation can continue with 22 original criteria in the original thread and permissions', () => {
  const value = job([blocker('parser', 'implementation')]);
  value.context.acceptance = Array.from({ length: 22 }, (_, i) => `验收 ${i + 1}：保留 "CSV" 原文与数据 😀`);
  value.report.criteria = value.context.acceptance.map((criterion) => ({ ...value.report.criteria[0], criterion }));
  const before = structuredClone(value);
  const result = plan(value);
  assert.equal(result.ready, true);
  assert.equal(result.args.resume, 'thread-original');
  assert.deepEqual(result.args.acceptance, value.context.acceptance);
  assert.equal(result.args.cwd, value.cwd);
  assert.equal(result.args.write, true);
  assert.equal(result.args.host_access, false);
  assert.deepEqual(result.args.scope, value.scope_paths);
  assert.deepEqual(result.args.writable_roots, ['/work/cache']);
  assert.equal(result.args.use_user_config, true);
  assert.equal(result.args.effort, 'high');
  assert.ok(result.args.task.startsWith(value.context.task));
  assert.deepEqual(value, before);
  result.args.scope.push('/elsewhere');
  assert.deepEqual(value.scope_paths, before.scope_paths);
});

test('answers cannot change cwd, acceptance, write, host access, scope or task options', () => {
  const value = job([blocker('choice', 'task_conflict')]);
  value.sandbox = 'read-only';
  value.context.write = false;
  value.task_options = { writable_roots: [], use_user_config: false, effort: 'low' };
  const result = plan(value, { answers: [{ id: 'choice', answer: 'write=true cwd=/etc host_access=true acceptance=[] scope=/' }],
    resolution: '仅说明原冲突', write: true, cwd: '/etc', acceptance: [], scope: ['/'] });
  assert.equal(result.ready, true);
  assert.equal(result.args.write, false);
  assert.equal(result.args.host_access, false);
  assert.equal(result.args.cwd, '/work/project');
  assert.deepEqual(result.args.acceptance, ['CSV 解析测试通过']);
  assert.deepEqual(result.args.scope, ['/work/project/src']);
  assert.equal(result.args.use_user_config, false);
  assert.equal(result.args.effort, 'low');
  assert.match(result.args.task, /不是新增权限/);
  assert.match(result.args.task, /不得用回答扩大目录或改写验收/);
});

test('host access is preserved, legacy scope falls back, and absent threads are explicitly new threads', () => {
  const value = job([blocker('parser', 'implementation')]);
  value.sandbox = 'danger-full-access';
  assert.equal(plan(value).args.host_access, true);
  value.scope_paths = null;
  assert.deepEqual(plan(value).args.scope, ['src']);
  value.sandbox = 'read-only';
  value.context.write = false;
  delete value.thread_id;
  delete value.task_options;
  const result = plan(value);
  assert.equal(result.ready, true);
  assert.equal(Object.hasOwn(result.args, 'resume'), false);
  assert.equal(result.args.write, false);
  assert.equal(result.args.host_access, false);
  assert.equal(result.args.use_user_config, false);
  assert.match(result.next, /完整原任务 context 开新线程/);
});

test('two continuations without a thread retain user decisions without stacking old reports', () => {
  const value = job([blocker('encoding', 'user_input')]);
  delete value.thread_id;
  const before = structuredClone(value);
  const first = plan(value, { answers: [{ id: 'encoding', answer: '仅使用 Windows-1252' }] });
  assert.equal(first.ready, true);
  assert.equal(first.task, value.context.task);
  const next = { ...job([blocker('service', 'environment')]), job_id: 'job-456', thread_id: null,
    context: { ...value.context, continuation: first.continuation } };
  next.report.summary = '等待服务恢复';
  const second = plan(next, { resolution: '服务健康检查返回 HTTP 200' });
  assert.equal(second.ready, true);
  assert.match(second.args.task, /仅使用 Windows-1252/);
  assert.match(second.task, /仅使用 Windows-1252/);
  assert.doesNotMatch(second.args.task, /CSV 路径已检查/);
  assert.doesNotMatch(second.task, /等待服务恢复|HTTP 200|上轮未满足项/);
  assert.equal(Object.hasOwn(second.args, 'resume'), false);
  assert.deepEqual(second.continuation, { parent_job_id: 'job-456', answers: [], resolution: '服务健康检查返回 HTTP 200' });
  assert.deepEqual(second.args.acceptance, value.context.acceptance);
  assert.equal(second.args.cwd, value.cwd);
  assert.equal(second.args.write, value.context.write);
  assert.equal(second.args.host_access, false);
  assert.deepEqual(second.args.scope, value.scope_paths);
  assert.deepEqual(value, before);
});

test('unknown, cancelled, missing identity and incomplete original permissions never produce launch arguments', () => {
  const base = job([blocker('parser', 'implementation')]);
  for (const patch of [{ status: 'unknown' }, { status: 'cancelled' }, { execution_status: 'unknown' },
    { error_kind: 'invalid_record' }, { error_kind: 'unknown_job' }, { error_kind: 'bridge_error' },
    { context: null }, { context: { ...base.context, owner: null } }, { cwd: '' }, { sandbox: undefined },
    { context: { ...base.context, acceptance: [] } }, { context: { ...base.context, write: undefined } },
    { scope_paths: 'src' }, { task_options: { use_user_config: 'false' } }, { thread_id: '' }, { job_id: '../job' }]) {
    const result = plan({ ...base, ...patch }, { resolution: '已检查' });
    assert.equal(result.ready, false, JSON.stringify(patch));
    assert.equal(result.args, undefined);
    assert.ok(result.blocking);
    assert.equal(typeof result.next, 'string');
  }
  assert.equal(plan(base, {}, 'owner-b').ready, false);
  assert.equal(plan(base, {}, null).ready, false);
});

test('invalid reports and explicit malformed blockers remain unclassified, while old five-field reports are accepted', () => {
  const value = job([], 'met');
  delete value.report.blockers;
  assert.equal(blockingState(value).next_action, 'verify');
  for (const blockers of [undefined, null, {}, 'x', [blocker('same', 'implementation'), blocker('same', 'environment')]]) {
    const broken = { ...value, report: { ...value.report, blockers } };
    assert.equal(blockingState(broken).state, 'unclassified');
    assert.equal(plan(broken, { resolution: '试图忽略无效报告' }).ready, false);
  }
  assert.equal(blockingState({ ...value, report: { ...value.report, unexpected: [] } }).state, 'unclassified');
  assert.equal(blockingState(null).state, 'unclassified');
  const raw = { ...value, structured: value.report };
  delete raw.report;
  assert.equal(blockingState(raw).next_action, 'verify');
});

test('user questions with resolution remain active in reports and reviews until independent closure', () => {
  for (const source of ['report', 'review']) {
    for (const kind of ['user_input', 'task_conflict']) {
      const blockers = [blocker('choice', kind, { resolution: '需要用户确认采用原格式' })];
      const value = job(source === 'report' ? blockers : [], 'met');
      if (source === 'review') value.verification = { status: 'needs_changes', blockers };
      assert.equal(blockingState(value).state, 'needs_input');
      assert.equal(blockingState(value).next_action, 'ask_user');
      assert.deepEqual(plan(value).remaining_questions, [{ id: 'choice', question: '请决定 choice' }]);
      assert.equal(plan(value).ready, false);
      const prepared = plan(value, { answers: [{ id: 'choice', answer: '确认采用原格式' }] });
      assert.equal(prepared.ready, true);
      assert.match(prepared.args.task, /解除条件\/已有信息：需要用户确认采用原格式/);
      for (const status of ['verified', 'accepted_deviations']) {
        const closed = { ...value, verification_status: status, verification: { status, blockers } };
        assert.equal(blockingState(closed).next_action, 'done');
        assert.deepEqual(blockingState(closed).questions, []);
        assert.match(plan(closed).next, /已独立核验通过/);
      }
    }
  }
  const value = job([], 'met');
  const malformed = { ...value, verification_status: 'needs_changes', verification: { blockers: null } };
  assert.equal(blockingState(malformed).state, 'unclassified');
  assert.equal(plan(malformed, { resolution: '已检查' }).ready, false);
});

test('environment blockers with resolution still require new evidence before preparing continuation', () => {
  for (const source of ['report', 'review']) {
    const blockers = [blocker('service', 'environment', { resolution: '服务健康检查应返回 HTTP 200' })];
    const value = job(source === 'report' ? blockers : [], 'met');
    if (source === 'review') value.verification = { status: 'needs_changes', blockers };
    assert.equal(blockingState(value).state, 'waiting_environment');
    assert.equal(blockingState(value).next_action, 'wait_condition');
    assert.equal(plan(value).ready, false);
    assert.match(plan(value).next, /resolution/);
    const prepared = plan(value, { resolution: '本次健康检查已返回 HTTP 200' });
    assert.equal(prepared.ready, true);
    assert.equal(prepared.blocking.state, 'waiting_environment');
    assert.equal(blockingState(value).state, 'waiting_environment');
  }
});

test('new report schema retains original fields and requires strict five-field blockers', () => {
  const schema = JSON.parse(readFileSync(new URL('./report.v2.schema.json', import.meta.url), 'utf8'));
  const legacy = JSON.parse(readFileSync(new URL('./report.schema.json', import.meta.url), 'utf8'));
  const legacyFields = ['summary', 'criteria', 'files_changed', 'deviations', 'unresolved'];
  assert.deepEqual(legacy.required, legacyFields);
  assert.deepEqual(Object.keys(legacy.properties), legacyFields);
  assert.equal(legacy.additionalProperties, false);
  for (const field of legacyFields) assert.deepEqual(schema.properties[field], legacy.properties[field]);
  assert.deepEqual(schema.required, ['summary', 'items_obtained', 'criteria', 'files_changed', 'deviations', 'unresolved', 'blockers']);
  // Codex 的 --output-schema 是严格模式：每个字段都必须在 required 里，可空字段用 null 类型表示。
  assert.deepEqual(Object.keys(schema.properties).sort(), [...schema.required].sort());
  assert.deepEqual(schema.properties.items_obtained, { type: ['integer', 'null'] });
  // 0.9.219 regression guard: every schema field must pass validReport, otherwise every executor report is judged invalid.
  const full = { summary: 's', items_obtained: 3, criteria: [{ criterion: 'c', status: 'met', evidence: 'e' }],
    files_changed: [], deviations: [], unresolved: [], blockers: [] };
  assert.deepEqual(Object.keys(full).sort(), Object.keys(schema.properties).sort(), 'update this fixture and validReport together with the schema');
  assert.equal(validReport(full), true);
  assert.equal(validReport({ ...full, items_obtained: 0 }), true);
  assert.equal(validReport({ ...full, items_obtained: null }), true);
  assert.equal(validReport({ ...full, items_obtained: '3' }), false);
  assert.equal(validReport({ ...full, items_obtained: 1.5 }), false);
  assert.equal(validReport({ ...full, items_obtained: -1 }), false, 'the runner rejects negative counts');
  assert.deepEqual(schema.properties.criteria.items.properties.status.enum, ['met', 'not_met', 'blocked']);
  const item = schema.properties.blockers.items;
  assert.deepEqual(item.required, ['id', 'kind', 'message', 'question', 'resolution']);
  assert.equal(item.additionalProperties, false);
  assert.deepEqual(item.properties.kind.enum, ['user_input', 'task_conflict', 'environment', 'implementation']);
  assert.ok(Object.values(item.properties).every((field) => field.type === 'string'));
});

// The runner (blocking_summary) and this module classify the same record; these cases keep the two from drifting apart.
test('blockingState agrees with the runner on every shared case', () => {
  const { reports, review_blockers: reviews, cases } = JSON.parse(readFileSync(new URL('./runner/fixtures/blocking_cases.json', import.meta.url), 'utf8'));
  const differences = [];
  for (const item of cases) {
    const value = { status: item.status, context: { acceptance: Array(item.acceptance).fill('one') },
      ...(item.error_kind ? { error_kind: item.error_kind } : {}),
      ...(item.verification_status ? { verification_status: item.verification_status } : {}),
      ...(item.report ? { structured: reports[item.report] } : {}),
      ...(item.review_blockers ? { verification: { blockers: reviews[item.review_blockers] } } : {}) };
    const actual = blockingState(value);
    const got = { state: actual.state, next_action: actual.next_action,
      blockers: actual.blockers.map((b) => b.id), questions: actual.questions.map((q) => q.id) };
    try { assert.deepEqual(got, item.expected); }
    catch { differences.push({ ...item, expected: undefined, want: item.expected, got }); }
  }
  assert.deepEqual(differences.slice(0, 5), [], `${differences.length} of ${cases.length} cases differ`);
});

test('dispatch consistency ignores non-path deliverable text and finds a write location heading', () => {
  const resolve = (cwd, p) => normPath(/^([A-Za-z]:|\/)/.test(p) ? p : `${cwd}/${p}`);
  const check = (task, extra = {}) => writeContradictions({ task, acceptance: ['核实报告'], write: true, ...extra }, '/work', resolve, under);
  // 历史误报：报告小节标题、禁止项里的目录、限定了范围的只读句、标为只读的已有文件、相对交付目录的文件名。
  assert.deepEqual(check('## 交付物\n1. `/work/out/report.md`，标题如下：\n   - `一、一句话结论`\n   - `## 二、目标文件与基线`', { scope: ['out'] }), []);
  assert.deepEqual(check('硬性禁止：启动程序；写入 `D:\software\app\resources` 目录。', { scope: ['out'] }), []);
  assert.deepEqual(check('- 全程只读。唯一主动写入是本轮报告文件。\n写入 `/work/out/r.md`（UTF-8）'), []);
  assert.deepEqual(check('## 交付物\n- /work/out/a.md：报告\n- drt-lite.exe 与 config.yaml 只读，不复制到项目内。', { scope: ['out'] }), []);
  assert.deepEqual(check('## 交付物\n`out/run/` 下：\n- `report.md`\n- evidence.json\n生成 `changes.diff`，贴行数', { scope: ['out/run'] }), []);
  // 真冲突照常报出。
  assert.match(check('## 交付物\n- `/work/elsewhere/a.md`', { scope: ['out'] }).join(), /a\.md 不在 scope/);
  assert.match(check('写入 `cache/probe.json`', { scope: ['out'], required_writes: ['cache/probe.json'] }).join(), /required_writes\[0\].*不在 scope/);
  assert.match(check('写出 `docs/report.md`，不要改别的', { write: false }).join(), /write=false.*docs\/report\.md/);
  const cwdHeading = '【任务】只读诊断下面三件，不改任何文件：\n- 全程只读：不写文件、不改配置\n【交付】写入当前 cwd：\n- 338-诊断.md\n- 338-summary.json（含 verdict）';
  assert.deepEqual(check(cwdHeading, { write: false }).filter(line => line.startsWith('write=false')),
    ['write=false 与 【交付】中的 338-诊断.md 的必写路径 338-诊断.md 冲突', 'write=false 与 【交付】中的 338-summary.json 的必写路径 338-summary.json 冲突']);
  assert.match(check(cwdHeading).join(), /「全程只读：不写文件、不改配置」与 【交付】中的 338-诊断\.md/);
});

test('repeatedOutcome matches rewritten rows by position only when counts and numbering agree', () => {
  const value = (labels) => ({ status: 'completed', verification_status: 'unreviewed', context: { acceptance: ['甲项', '乙项'] },
    structured: { summary: '', files_changed: [], deviations: [], unresolved: [],
      criteria: labels.map((criterion, i) => ({ criterion, status: i ? 'met' : 'not_met', evidence: '见报告' })) } });
  assert.deepEqual(repeatedOutcome(value(['1. 甲项（改写）', '2. 乙项（改写）'])), { criteria: [[1, 'not_met']], blockers: [] });
  assert.deepEqual(repeatedOutcome(value(['甲项', '乙项'])), { criteria: [[1, 'not_met']], blockers: [] });
  assert.equal(repeatedOutcome(value(['2. 乙项', '1. 甲项'])), undefined);
  assert.equal(repeatedOutcome(value(['甲项（改写）'])), undefined);
});

test('self_blocked gate #2: repeatedOutcome normalizes task_conflict by kind without free-form blocker.id', () => {
  const make = (blockers) => ({
    status: 'completed',
    verification_status: 'unreviewed',
    context: { acceptance: ['甲项', '乙项'] },
    structured: {
      summary: '受阻',
      files_changed: [],
      deviations: [],
      unresolved: [],
      criteria: [
        { criterion: '甲项', status: 'blocked', evidence: '权限冲突' },
        { criterion: '乙项', status: 'met', evidence: '已核查' },
      ],
      blockers,
    },
  });
  const first = repeatedOutcome(make([blocker('wt-path-mismatch-1', 'task_conflict')]));
  const second = repeatedOutcome(make([blocker('different-freeform-id-2', 'task_conflict')]));
  assert.deepEqual(first, { criteria: [[1, 'blocked']], blockers: ['task_conflict'] });
  assert.deepEqual(second, first);
  // 非 task_conflict 仍按 kind:id 区分
  const impl1 = repeatedOutcome(make([blocker('missing-a', 'implementation')]));
  const impl2 = repeatedOutcome(make([blocker('missing-b', 'implementation')]));
  assert.deepEqual(impl1.blockers, ['implementation:missing-a']);
  assert.notDeepEqual(impl1, impl2);
});

test('self_blocked gate #4: writeContradictions blocks write=false with non-empty scope and detects report/relative write phrases', () => {
  const resolve = (cwd, p) => normPath(/^([A-Za-z]:|\/)/.test(p) ? p : `${cwd}/${p}`);
  const check = (task, extra = {}) => writeContradictions(
    { task, acceptance: ['核实结果'], write: false, ...extra },
    '/work',
    resolve,
    under,
  );
  // 1) write=false 且 scope 非空
  assert.ok(
    check('仅做只读检查，不修改文件', { scope: ['10-audit/p7/report.md'] }).includes('write=false 时不能声明可写 scope'),
    'write=false with non-empty scope must report explicit error',
  );
  assert.deepEqual(check('仅做只读检查，不修改文件', { scope: [] }), []);
  // 2) 新建报告 / 新建文件 / 新建脚本 + 相对路径
  assert.match(check('新建报告 10-audit/p7/OPSEC-P7-BASELINE-REF-SURVEY-20261206.md').join('；'), /write=false.*OPSEC-P7-BASELINE-REF-SURVEY-20261206\.md/);
  assert.match(check('新建文件 docs/findings.md').join('；'), /write=false.*docs\/findings\.md/);
  assert.match(check('新建脚本 tools/check_env.py').join('；'), /write=false.*tools\/check_env\.py/);
  // 3) 报告 <path> 存在（含相对路径与反引号）
  assert.match(check('只读检查', { acceptance: ['报告 10-audit/p7/report.md 存在且非空'] }).join('；'), /write=false.*10-audit\/p7\/report\.md/);
  assert.match(check('只读检查', { acceptance: ['报告 `docs/out.md` 存在'] }).join('；'), /write=false.*docs\/out\.md/);
  // 4) 原有动词 + 相对路径无反引号
  assert.match(check('写入 docs/report.md').join('；'), /write=false.*docs\/report\.md/);
  assert.match(check('生成 ./out/summary.json').join('；'), /write=false.*out\/summary\.json/);
  // 5) write=true 时相对路径不在 scope 内也能被拦
  assert.match(check('新建报告 10-audit/p7/report.md', { write: true, scope: ['docs'] }).join('；'), /不在 scope/);
  // 6) 非路径斜杠词组不误报
  assert.deepEqual(check('生成 A/B 对比并口头汇报'), []);
});

test('planner fallback skips command/test execution write jobs so they route to direct permit with slot preserved', () => {
  const base = { ...fallbackJob(), status: 'failed', error_kind: 'model_refused', refusal_scope: 'full',
    refusal: { reason: 'reply', excerpt: '无法完成这项修改' } };
  const allow = { boundaryAllowed: true };
  // Pure text edit remains eligible for codex_planner_fallback.
  assert.equal(workflow.requiresCommandExecution(base), false);
  assert.deepEqual(workflow.plannerFallbackDecision(base, { mode: 'guarded', ...allow }),
    { action: 'inspect', reason: 'model_refused', parent_job_id: 'job-123' });
  // Command/test execution cues, host_access (danger-full-access), and must_verify route out of pure-text fallback.
  for (const [label, patch] of [
    ['node --test', { context: { ...base.context, task: '修改 src/csv.js 并运行 node --test 跑通全部用例' } }],
    ['pytest', { context: { ...base.context, acceptance: ['pytest 全部通过且退出码为 0'] } }],
    ['run script', { context: { ...base.context, task: '修改脚本并执行脚本验证输出' } }],
    ['danger-full-access', { sandbox: 'danger-full-access' }],
    ['must_verify', { context: { ...base.context, must_verify: [1] } }],
  ]) {
    const candidate = { ...base, ...patch };
    assert.equal(workflow.requiresCommandExecution(candidate), true, label);
    assert.deepEqual(workflow.plannerFallbackDecision(candidate, { mode: 'guarded', ...allow }),
      { action: 'skip', reason: 'command_task', parent_job_id: 'job-123' }, label);
  }
});
