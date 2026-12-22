import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { userDecisions, prepareReview, reviewRejection, reviewSkeleton, TODO, INFERRED, pendingCloseout, closeoutRefusal, closeoutDeferral, closeoutSince,
  speculativeBase, staleDownstream, downstreamAdvice, confirmableCriteria, confirmationHint } from './closeout.mjs';

test('refusal confirmation excludes examples, quotations and instructions to withhold approval', () => {
  const accept = '确认接受 J1 原拒答';
  const confirmed = reply => userDecisions('J1', reply, [{ job_id: 'J1', error_kind: 'model_refused' }]).has('refusal');
  for (const text of [`只做示例，请勿照做。\n${accept}`, `引用原文。\n${accept}`, `> ${accept}`,
    `\`\`\`\n${accept}\n\`\`\``, `说明如下\n${accept}`, `${accept}\n先别结案`, `${accept}。这只是示例`,
    `${accept}\n撤销对这单的同意`, `  > \n${accept}`, `    ${accept}`]) {
    assert.equal(confirmed(text), false, text);
  }
  assert.equal(confirmed(accept), true);
});

test('plannerFallback decisions distinguish the original refusal from agreeing to individual items', () => {
  const decide = text => userDecisions('J1', text, [{ job_id: 'J1', title: '修订说明', error_kind: 'model_refused' }], [1]);
  assert.equal(decide('确认接受「修订说明」的原拒答。接受第1条未满足').get('refusal'), 'open');
  assert.equal(decide('确认接受 J1 原拒答。接受第1条未满足').get('1'), 'open');
  for (const text of ['接受第1条未满足', '确认接受原拒答', '如已完成就接受J1原拒答', '接受J1原拒答。不同意结案', '确认接受J10原拒答']) {
    assert.equal(decide(text).has('refusal'), false, text);
  }
});

test('refusal wording cannot retarget an ordinary acceptance decision', () => {
  const candidates = [{ job_id: 'J1' }, { job_id: 'J2' }];
  assert.deepEqual([...userDecisions('J1', '确认接受 J1 原拒答。接受第1条未满足', candidates, [1])], []);
});

const acceptance = ['第一条', '第二条'];
const report = (extra = {}) => ({ summary: 's', criteria: acceptance.map((criterion) => ({ criterion, status: 'met', evidence: 'e' })),
  files_changed: [], deviations: [], unresolved: [], blockers: [], ...extra });
const source = (extra = {}, rep = {}) => ({ job_id: 'J1', status: 'completed', context: { owner: 'a', acceptance }, structured: report(rep), ...extra });
const met = (index) => ({ index, status: 'met', evidence: `核对 ${index}` });

test('review focus: an unnamed decision applies only to the focused job and never to a multi-job ledger', () => {
  const jobs = Array.from({ length: 167 }, (_, i) => ({ job_id: `J${i + 1}`, title: '执行器报告' }));
  const accepted = (reply, focus) => jobs.filter(({ job_id }) =>
    userDecisions(job_id, reply, jobs, [5], focus).get('5') === 'open').map(job => job.job_id);
  assert.deepEqual(accepted('第五条接受', 'J42'), ['J42']);
  assert.deepEqual(accepted('J17 第五条接受', 'J42'), ['J17']);
  assert.deepEqual(accepted('第五条接受'), []);
  assert.deepEqual(accepted('J17 第五条接受'), ['J17']);
  assert.equal(userDecisions('J42', '第五条接受', [], [5], 'J42').size, 0);
  assert.equal(userDecisions('J1', '第五条接受', [jobs[0]], [5]).get('5'), 'open');
});

test('review focus regression: a job outside the current candidate pool cannot use focus', () => {
  const jobs = [{ job_id: 'J2' }, { job_id: 'J3' }];
  assert.equal(userDecisions('J1', '第五条接受', jobs, [5], 'J1').size, 0);
});

test('strict keeps any mapped not_met row even when a later row and the review say blocked', () => {
  const criteria = report().criteria;
  criteria[1].status = 'not_met';
  criteria.push({ ...criteria[1], status: 'blocked' });
  const src = source({ openLevel: 'strict', openSupport: { 2: ['later_round'] } }, { criteria });
  const review = { status: 'accepted_deviations', criteria: [
    met(1), { index: 2, status: 'blocked', evidence: '后续仍未完成', accepted: '接受未完成' },
  ] };
  const strict = prepareReview(review, src);
  assert.equal(strict.openUnsupported, 1);
  assert.match(strict.problems[0], /Codex 报告第 2 条为 not_met.*①.*③.*④/);
  assert.doesNotMatch(strict.problems[0], /②/);
  assert.deepEqual(prepareReview(review, { ...src, openLevel: 'relaxed' }).problems, []);
});

test('review repair fixes unambiguous shapes without inventing verdicts', () => {
  const byOrder = prepareReview({ job_id: 'J1', status: 'verified', note: 'n',
    criteria: JSON.stringify([{ status: 'met', evidence: 'a' }, { status: 'met', evidence: 'b' }]) }, source());
  assert.deepEqual(byOrder.problems, []);
  assert.deepEqual(byOrder.review, { status: 'verified', notes: 'n', accepted_deviations: [],
    criteria: [{ index: 1, status: 'met', evidence: 'a' }, { index: 2, status: 'met', evidence: 'b' }] });
  const byText = prepareReview({ status: 'verified', criteria: [{ criterion: '第二条', status: 'met', evidence: 'b' }, { index: '1', status: 'met', evidence: 'a' }] }, source());
  assert.deepEqual(byText.problems, []);
  assert.deepEqual(byText.review.criteria.map((c) => c.index), [2, 1]);
  const extras = prepareReview({ status: 'accepted_deviations', criteria: [met(1), met(2)],
    accepted_deviations: [{ index: 1, evidence: '用户已接受' }, { kind: 'reported', index: 2, evidence: '多写的' }] }, source({}, { deviations: ['改了格式'] }));
  assert.deepEqual(extras.problems, []);
  assert.deepEqual(extras.review.accepted_deviations, [{ kind: 'reported', index: 1, evidence: '用户已接受' }]);
  assert.match(extras.review.notes, /reported#2\] 多写的/);
});

test('review repair lists every remaining problem in one message', () => {
  const src = source({ out_of_scope: ['x.txt'] }, { deviations: ['偏差甲'] });
  const result = prepareReview({ job_id: 'J1', criteria: [met(1), { index: 3, status: 'pass', evidence: '' }], accepted_deviations: [{ kind: 'scope', index: 2, evidence: 'e' }] }, src);
  const message = reviewRejection('J1', src, result);
  for (const part of ['status 缺失', '缺少验收标准 2', 'index 3 超出范围', '"pass"', 'evidence 为空', 'scope#2 不存在', 'reported#1、scope#1', '恰好 2 项'])
    assert.ok(message.includes(part), part);
  const pass = prepareReview({ status: 'verified', criteria: [met(1), { index: 2, status: 'not_met', evidence: 'e' }] }, source({}, { deviations: ['偏差甲'] }));
  assert.ok(pass.problems.some((p) => p.includes('2=not_met')));
  assert.ok(pass.problems.some((p) => p.includes('reported#1') && p.includes('偏差甲')));
  const empty = prepareReview({ status: 'needs_changes', criteria: [met(1), met(2)] }, source());
  assert.ok(empty.problems.some((p) => p.includes('不能记 needs_changes')));
  // 有真实偏差缺确认时，多余条目可能是编号写错，不自动移除。
  const wrong = prepareReview({ status: 'accepted_deviations', criteria: [met(1), met(2)],
    accepted_deviations: [{ kind: 'reported', index: 2, evidence: 'e' }] }, source({}, { deviations: ['偏差甲'] }));
  assert.equal(wrong.review.accepted_deviations.length, 1);
  assert.ok(wrong.problems.some((p) => p.includes('reported#2 不存在')));
});

test('verified must address every item the report flagged', () => {
  const flagged = source({}, { criteria: [{ criterion: '第一条', status: 'met', evidence: 'e' }, { criterion: '第二条', status: 'blocked', evidence: '没跑测试' }],
    unresolved: ['数据未刷新'], blockers: [{ id: 'B1', kind: 'environment', message: '网络断开', question: '', resolution: '' }] });
  const copied = prepareReview({ status: 'verified', criteria: [met(1), { index: 2, status: 'met', evidence: '没跑测试' }] }, flagged);
  assert.ok(copied.problems.some((p) => p.includes('第 2 条为 blocked')));
  assert.ok(copied.problems.some((p) => p.includes('unresolved#1')));
  assert.ok(copied.problems.some((p) => p.includes('blocker:B1')));
  const addressed = prepareReview({ status: 'verified', criteria: [met(1), met(2)],
    notes: 'unresolved#1: 已手动刷新并核对\nblocker:B1: 网络已恢复，测试已重跑' }, flagged);
  assert.deepEqual(addressed.problems, []);
  // needs_changes 不受此约束。
  assert.deepEqual(prepareReview({ status: 'needs_changes', criteria: [met(1), { index: 2, status: 'not_met', evidence: 'x' }] }, flagged).problems, []);
});

test('close-out guard picks unreviewed flagged jobs and needs_changes without follow-up', () => {
  const done = (job_id, extra = {}) => ({ job_id, execution_status: 'completed', report_status: 'valid', review_status: 'needs_attention',
    verification_status: 'unreviewed', finished_at: 200, started_at: 100, thread_id: `T-${job_id}`, parent_job_id: null, ...extra });
  const jobs = [done('A'), done('OLD', { finished_at: 50 }), done('CANCELLED', { execution_status: 'cancelled', report_status: 'missing' }),
    done('NOREPORT', { execution_status: 'failed', report_status: 'missing' }), done('CLEAN', { review_status: 'needs_verification' }),
    done('VERIFY', { context: { verification_of: 'A' } }), done('NC', { verification_status: 'needs_changes' }),
    done('NC2', { verification_status: 'needs_changes' }), done('CHILD', { parent_job_id: 'NC2', review_status: 'needs_verification' }),
    done('NC3', { verification_status: 'needs_changes' }), done('RESUMED', { thread_id: 'T-NC3', started_at: 300, review_status: 'needs_verification' }),
    done('OK', { verification_status: 'verified' }), done('RUNNING', { execution_status: 'running', finished_at: null })];
  const pending = pendingCloseout(jobs, 100);
  assert.deepEqual(pending, { unreviewed: ['A'], needsChanges: ['NC'] });
  const message = closeoutRefusal('codex_run', pending);
  assert.match(message, /codex_review 记录：A。/);
  assert.match(message, /needs_changes 尚未结案，最新轮次：NC；用 codex_continue 或带 resume 的 codex_run 返工/);
  assert.match(closeoutRefusal('codex_run', pending, { resume: false }), /最新轮次：NC；用 codex_continue 返工/);
  assert.equal(closeoutRefusal('codex_run', { unreviewed: [], needsChanges: [] }), '');
});

test('new rework debt follows the latest execution round until a successor closes it', () => {
  const original = { job_id: 'ROOT', thread_id: 'original', started_at: 100, finished_at: 110,
    execution_status: 'completed', verification_status: 'needs_changes', verification: { time: 150 } };
  const child = { job_id: 'NEXT', parent_job_id: 'ROOT', thread_id: 'new-thread', started_at: 160,
    execution_status: 'completed', verification_status: 'unreviewed', finished_at: 170 };
  const resumed = { ...child, job_id: 'LATEST', parent_job_id: null, started_at: 180, finished_at: 190 };
  const debt = (...jobs) => pendingCloseout(jobs, 90, 120).needsChanges;
  assert.deepEqual(debt(original), ['ROOT']);
  for (const execution_status of ['failed', 'cancelled', 'running', 'completed']) {
    assert.deepEqual(debt({ ...resumed, execution_status }, original, child), ['LATEST']);
  }
  for (const verification_status of ['verified', 'accepted_deviations']) {
    assert.deepEqual(debt(original, child, { ...resumed, verification_status }), []);
  }
  assert.deepEqual(debt(original, { ...child, context: { verification_of: 'ROOT' }, verification_status: 'verified' }), ['ROOT']);
  assert.deepEqual(debt({ ...original, verification: { time: 119 } }, child), []);
  const flagged = { ...child, report_status: 'valid', review_status: 'needs_attention' };
  const jobs = [original, flagged];
  assert.deepEqual(closeoutDeferral(jobs, pendingCloseout(jobs, 90, 120), 'NEXT'), { job_id: 'NEXT', via: 'verify_previous' });
});

test('close-out cut-off is written once and then kept', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-closeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(closeoutSince(path.join(dir, 'state'), 1000), 1000);
  assert.equal(closeoutSince(path.join(dir, 'state'), 2000), 1000);
  assert.equal(closeoutSince(undefined, 3000), 3000);
});

test('criteria without index are aligned by text, by position only when they carry no text', () => {
  // 条文与验收原文不一致且顺序颠倒：不按位置补 index，报问题并附验收清单。
  const reversed = { status: 'needs_changes', criteria: [{ criterion: 'Docs are updated', status: 'not_met', evidence: 'README untouched' },
    { criterion: 'Tests pass', status: 'met', evidence: 'npm test ok' }] };
  const src = source({ context: { owner: 'a', acceptance: ['tests pass', 'docs updated'] } });
  const result = prepareReview(reversed, src);
  assert.deepEqual(result.review.criteria.map((c) => c.index), [undefined, undefined]);
  assert.ok(result.problems.some((p) => p.includes('第 1 项缺少整数 index') && p.includes('Docs are updated')));
  assert.ok(!result.fixed.some((f) => f.includes('按顺序')));
  const state = { owner: 'a', recent: new Map() };
  assert.match(reviewRejection('J1', src, result, state), /验收清单：1\. tests pass；2\. docs updated/);
  assert.doesNotMatch(reviewRejection('J1', src, result, state), /下面的验收清单|验收清单：/);
  // 没有条文且条数相符：按位置补。
  const plain = prepareReview({ status: 'verified', criteria: [{ status: 'met', evidence: 'a' }, { status: 'met', evidence: 'b' }] }, src);
  assert.deepEqual([plain.problems, plain.review.criteria.map((c) => c.index)], [[], [1, 2]]);
  // 条文恰好对上一条：按条文补，即使顺序颠倒。
  const exact = prepareReview({ status: 'needs_changes', criteria: [{ criterion: 'docs updated', status: 'not_met', evidence: 'x' },
    { criterion: 'tests pass', status: 'met', evidence: 'y' }] }, src);
  assert.deepEqual([exact.problems, exact.review.criteria.map((c) => c.index)], [[], [2, 1]]);
});

test('a rejection carries a pre-filled review skeleton that only leaves the missing parts as placeholders', () => {
  const src = source({ out_of_scope: ['x.txt'] }, { deviations: ['偏差甲'], unresolved: ['数据未刷新'],
    blockers: [{ id: 'B1', kind: 'environment', message: '网络断开', question: '', resolution: '' }] });
  const result = prepareReview({ status: 'verified', criteria: [met(1)], notes: '已核对', accepted_deviations: [{ kind: 'reported', index: 1, evidence: '用户已接受' }] }, src);
  const message = reviewRejection('J1', src, result);
  const skeleton = JSON.parse(message.split('\n').find((line) => line.startsWith('{"job_id"')));
  assert.deepEqual(skeleton, { job_id: 'J1', status: 'verified',
    criteria: [{ index: 1, status: 'met', evidence: '核对 1' }, { index: 2, status: TODO, evidence: TODO }],
    accepted_deviations: [{ kind: 'reported', index: 1, evidence: '用户已接受' }, { kind: 'scope', index: 1, evidence: TODO }],
    notes: `已核对\nunresolved#1: ${TODO}\nblocker:B1: ${TODO}` });
  // 原样提交骨架会被拒；把占位换掉后一次通过。
  assert.ok(prepareReview(skeleton, src).problems.some((p) => p.includes('占位')));
  const filled = JSON.parse(JSON.stringify(skeleton).replaceAll(TODO, 'met').replace('"evidence":"met"', '"evidence":"复核 2"')
    .replace('"evidence":"met"', '"evidence":"范围外改动已核对"').replace('unresolved#1: met', 'unresolved#1: 已刷新').replace('blocker:B1: met', 'blocker:B1: 已恢复'));
  assert.deepEqual(prepareReview(filled, src).problems, []);
  // needs_changes 的骨架不要求确认偏差或标记。
  const nc = reviewSkeleton('J1', src, { status: 'needs_changes', criteria: [met(1)] });
  assert.deepEqual(Object.keys(nc), ['job_id', 'status', 'criteria']);
});

test('repeat rejection keeps every correction without echoing the template or filled text', () => {
  const src = source();
  const recent = new Map();
  const args = { status: 'verified', criteria: [{ index: 1, status: 'met', evidence_note: '合成依据' }, met(2)], note: '合成备注' };
  const prepared = prepareReview(args, src);
  const reject = (result, owner) => reviewRejection('J1', src, result, { owner, recent });
  const full = reviewRejection('J1', src, prepared);
  assert.match(full, /"index":1,"status":"met","evidence":"<待填>"/);
  assert.equal(reject(prepared, 'a'), full);
  assert.equal(reject(prepared, 'b'), full);
  assert.equal(reject(prepared), full);
  assert.equal(reviewRejection('J1', src, prepared), full);

  const updated = { ...args, criteria: [args.criteria[0], { ...met(2), evidence: '合成新依据' }] };
  const retry = prepareReview(updated, src);
  const short = reject(retry, 'a');
  assert.doesNotMatch(short, /应提交的形状|验收清单：|\{"job_id"|已自动修正|合成/);
  assert.match(short, /criteria\[0\]\.evidence_note 不存在，依据写进 criteria\[0\]\.evidence/);
  assert.match(short, /未写入核验记录.*2 处问题/);
  assert.match(short, /criteria 第 1 项 evidence 为空/);
  assert.match(short, /沿用.*模板.*完整.*提交/);
  assert.equal(reject(retry, 'a'), short);
  assert.doesNotMatch(JSON.stringify([...recent]), /合成|第一条|evidence_note/);
  assert.deepEqual(retry, prepareReview(updated, src));
  assert.equal(retry.review.criteria[0].evidence, undefined);
});

test('repeat rejection locates unfilled fields in submission order', () => {
  const src = source();
  const state = { owner: 'a', recent: new Map() };
  const reject = criteria => reviewRejection('J1', src, prepareReview({ status: 'verified', criteria }, src), state);
  for (const position of [0, 1]) {
    const pending = [met(2), met(1)];
    pending[position].evidence = TODO;
    assert.match(reject(pending), /\{"job_id"/);
    assert.ok(reject(pending).includes(`criteria[${position}].evidence`));
  }
});

test('repeat rejection refreshes the template when targets, verdict or rejection grounds change', () => {
  const state = { owner: 'a', recent: new Map() };
  const args = { status: 'verified', criteria: [met(1), met(2)], task_note: '说明' };
  const reject = (src, input, problem) => {
    const prepared = prepareReview(input, src);
    if (problem) prepared.problems = [problem];
    return reviewRejection('J1', src, prepared, state);
  };
  const renamed = source({ context: { owner: 'a', acceptance: ['第一条', '新条文'] } });
  const changed = { ...args, status: 'accepted_deviations' };
  const alias = { ...changed, evidence_note: '依据' };
  for (const attempt of [
    [source(), args], [renamed, args], [renamed, changed], [renamed, changed, '缺用户确认'],
    [renamed, alias, '缺用户确认'], [renamed, alias, '缺独立依据'],
    [source({}, { deviations: ['新偏差'] }), alias, '缺独立依据'],
  ]) {
    assert.match(reject(...attempt), /\n\{"job_id":"J1"/);
    const short = reject(...attempt);
    assert.doesNotMatch(short, /\{"job_id"/);
    assert.match(short, /task_note 不存在/);
    if (attempt[2]) assert.ok(short.includes(attempt[2]));
  }
});

test('rejection history is bounded and an evicted job gets its full template again', () => {
  const state = { owner: 'a', recent: new Map() };
  const src = source();
  const prepared = prepareReview({ status: 'verified', criteria: [met(1)] }, src);
  const reject = job => reviewRejection(job, { ...src, job_id: job }, prepared, state);
  for (let index = 1; index <= 65; index++) assert.match(reject(`J${index}`), /\{"job_id"/);
  assert.ok(state.recent.size <= 64);
  assert.doesNotMatch(reject('J65'), /\{"job_id"/);
  assert.match(reject('J1'), /\{"job_id":"J1"/);
});

test('closing verdicts need independent support for criteria the report marked blocked, at the chosen level', () => {
  const src = (level, support) => ({ ...source({}, { criteria: [{ criterion: '第一条', status: 'met', evidence: 'e1' }, { criterion: '第二条', status: 'blocked', evidence: '没权限' }] }),
    evidenceLevel: level, ...(support ? { support } : {}) });
  const met2 = { index: 2, status: 'met', evidence: '我看了一下应该没问题' };
  for (const status of ['verified', 'accepted_deviations']) {
    const bare = prepareReview({ status, criteria: [met(1), met2] }, src('independent'));
    assert.equal(bare.unsupported, 1, status);
    assert.ok(bare.problems.some((p) => p.includes('第 2 条为 blocked') && p.includes('没有独立依据') &&
      p.includes('先对 J1 派 codex_verify（或在下一单上带 verify_previous），核验在跑时可以派不重叠的下一单') && p.includes('codex_continue J1') && p.includes('accepted')), status);
    for (const kind of ['verification', 'later_round', 'user']) {
      assert.deepEqual(prepareReview({ status, criteria: [met(1), met2] }, src('independent', { 2: [kind] })).problems, [], `${status} ${kind}`);
    }
    // planner：自己写的（非照抄）证据即可，照抄报告原文不行；off：不查。
    assert.deepEqual(prepareReview({ status, criteria: [met(1), met2] }, src('planner')).problems.filter((p) => p.includes('第 2 条')), []);
    assert.ok(prepareReview({ status, criteria: [met(1), { ...met2, evidence: '没权限' }] }, src('planner')).problems.some((p) => p.includes('不能照抄')));
    assert.deepEqual(prepareReview({ status, criteria: [met(1), { ...met2, evidence: '没权限' }] }, src('off')).problems.filter((p) => p.includes('第 2 条')), []);
  }
});

test('accepted_deviations can record an open criterion as accepted although not met, and nothing else can', () => {
  const src = { ...source({}, { criteria: [{ criterion: '第一条', status: 'met', evidence: 'e1' }, { criterion: '第二条', status: 'blocked', evidence: '没权限' }] }), evidenceLevel: 'independent' };
  const open = { index: 2, status: 'blocked', evidence: '仍无权限', accepted: '用户已同意本期不做' };
  const ok = prepareReview({ status: 'accepted_deviations', criteria: [met(1), open] }, src);
  assert.deepEqual([ok.problems, ok.unsupported], [[], 0]);
  assert.equal(ok.review.criteria[1].accepted, '用户已同意本期不做');
  // 没写 accepted：按 accepted_deviations 的意图接受，原因取 evidence，并在 fixed 里说明。
  const inferred = prepareReview({ status: 'accepted_deviations', criteria: [met(1), { ...open, accepted: undefined }] }, src);
  assert.deepEqual([inferred.problems, inferred.inferred, inferred.review.criteria[1].accepted], [[], 1, `${INFERRED}仍无权限`]);
  assert.ok(inferred.fixed.some((f) => f.includes('index 2=blocked') && f.includes('视为接受未满足')));
  // 从不推定 met：verified 里的未满足照样被拒。
  assert.ok(prepareReview({ status: 'verified', criteria: [met(1), { ...open, accepted: undefined }] }, src).problems
    .some((p) => p.includes('2=blocked') && p.includes('加 accepted 字段')));
  assert.ok(prepareReview({ status: 'verified', criteria: [met(1), open] }, src).problems.some((p) => p.includes('accepted 只用于')));
  assert.ok(prepareReview({ status: 'accepted_deviations', criteria: [{ ...met(1), accepted: 'x' }, open] }, src).problems.some((p) => p.includes('accepted 只用于')));
  // needs_changes 照常可用。
  assert.deepEqual(prepareReview({ status: 'needs_changes', criteria: [met(1), { index: 2, status: 'blocked', evidence: '仍无权限' }] }, src).problems, []);
});

// 0.9.118 上线后的实际形状（只保留条数和状态）：核验任务 743982 验收 5 条、报告 13 行，第 8、13 行 not_met；460f80 验收 8 条、报告 9 行，第 9 行 blocked。
const rowsSource = (accepted, statuses, extra = {}) => ({ job_id: 'V', status: 'completed', context: { owner: 'a', acceptance: Array.from({ length: accepted }, (_v, i) => `验收 ${i + 1}`) },
  structured: { summary: 's', criteria: statuses.map((status, i) => ({ criterion: `改写过的第 ${i + 1} 行`, status, evidence: `报告 ${i + 1}` })),
    files_changed: [], deviations: [], unresolved: [], blockers: [] }, evidenceLevel: 'independent', ...extra });
const statuses743982 = ['met', 'met', 'met', 'met', 'met', 'met', 'met', 'not_met', 'met', 'met', 'met', 'met', 'not_met'];
const allMet = (n) => Array.from({ length: n }, (_v, i) => met(i + 1));

test('flagged report rows that match no acceptance criterion must be addressed in report_rows; dropping them no longer passes', () => {
  const src = rowsSource(5, statuses743982);
  // 0.9.118 上线时这样的结案（只按验收条数提交）直接通过，第 8、13 行没有人处理。
  for (const status of ['verified', 'accepted_deviations']) {
    const dropped = prepareReview({ status, criteria: allMet(5) }, src);
    assert.equal(dropped.problems.filter((p) => /报告第 (8|13) 行标 not_met，对不上任何一条验收标准（报告 13 行、验收 5 条）.*report_rows/.test(p)).length, 2, status);
  }
  // 条数不同时不按位置把第 8 行算成第 8 条验收（那会是“超出范围”）。
  assert.ok(!prepareReview({ status: 'verified', criteria: allMet(5) }, src).problems.some((p) => p.includes('超出范围')));
  // 记 met 需要独立依据，规则与 criteria 相同。
  const rowsMet = [{ row: 8, status: 'met', evidence: '我看过' }, { row: 13, status: 'met', evidence: '我看过' }];
  const bare = prepareReview({ status: 'verified', criteria: allMet(5), report_rows: rowsMet }, src);
  assert.equal(bare.unsupported, 2);
  assert.ok(bare.problems.some((p) => p.includes('报告第 8 行（对不上验收清单）为 not_met') && p.includes('先对 V 派 codex_verify')));
  assert.deepEqual(prepareReview({ status: 'verified', criteria: allMet(5), report_rows: rowsMet }, { ...src, support: { row8: ['verification'], row13: ['user'] } }).problems, []);
  // 照实保留：accepted_deviations 加 accepted；verified 不行。
  const open = [{ row: 8, status: 'not_met', evidence: '确实不对' }, { row: 13, status: 'not_met', evidence: '确实不对' }];
  assert.ok(prepareReview({ status: 'verified', criteria: allMet(5), report_rows: open }, src).problems
    .some((p) => p.includes('报告第 8 行=not_met') && p.includes('{"row":8,"status":"not_met","evidence":"<核验依据>","accepted":"<为什么接受未满足>"}')));
  assert.equal(prepareReview({ status: 'accepted_deviations', criteria: allMet(5), report_rows: open }, src).inferred, 2);
  assert.deepEqual(prepareReview({ status: 'accepted_deviations', criteria: allMet(5), report_rows: open.map((r) => ({ ...r, accepted: '不影响本单结论' })) }, src).problems, []);
  assert.ok(prepareReview({ status: 'verified', criteria: allMet(5), report_rows: open }, src).problems.some((p) => p.startsWith('verified 要求每条验收都 met')));
  // needs_changes：验收全 met 时，把报告行记 not_met 即可（不再被“全 met 不能 needs_changes”挡住）。
  assert.ok(prepareReview({ status: 'needs_changes', criteria: allMet(5) }, src).problems.some((p) => p.includes('报告第 8、13 行在 report_rows 标')));
  assert.deepEqual(prepareReview({ status: 'needs_changes', criteria: allMet(5), report_rows: [open[0]] }, src).problems, []);
  // 只接受需要处理的行号，且每行一次。
  assert.ok(prepareReview({ status: 'verified', criteria: allMet(5), report_rows: [...rowsMet, { row: 3, status: 'met', evidence: 'x' }] }, { ...src, support: { row8: ['user'], row13: ['user'] } })
    .problems.some((p) => p.includes('row 3 不需要单独处理；只有报告第 8、13 行需要')));
  assert.ok(prepareReview({ status: 'needs_changes', criteria: allMet(5), report_rows: [open[0], open[0]] }, src).problems.some((p) => p.includes('row 8 重复')));
  // 拒绝回执的形状说明和骨架列出这些行。
  const result = prepareReview({ status: 'verified', criteria: allMet(5) }, src);
  const message = reviewRejection('V', src, result);
  assert.match(message, /report_rows:\[报告 13 行、验收 5 条，第 8 行（not_met）、13 行（not_met）对不上验收清单/);
  const skeleton = JSON.parse(message.split('\n').find((line) => line.startsWith('{"job_id"')));
  assert.deepEqual(skeleton.report_rows, [{ row: 8, status: TODO, evidence: TODO }, { row: 13, status: TODO, evidence: TODO }]);
  // 460f80：验收 8 条、报告 9 行，第 9 行 blocked。
  const src460 = rowsSource(8, [...Array(8).fill('met'), 'blocked']);
  assert.ok(prepareReview({ status: 'verified', criteria: allMet(8) }, src460).problems.some((p) => p.includes('报告第 9 行标 blocked')));
  // 条数相同：仍按位置对应验收编号（改写过条文的真实报告靠这个）。
  const aligned = rowsSource(2, ['met', 'blocked']);
  assert.ok(prepareReview({ status: 'verified', criteria: allMet(2) }, aligned).problems.some((p) => p.includes('报告第 2 条为 blocked')));
  assert.equal(reviewSkeleton('V', aligned, { status: 'verified', criteria: allMet(2) }).report_rows, undefined);
});

test('replaying the 4c0261 loop: an open criterion kept under accepted_deviations is accepted on the first try; the skeleton keeps accepted', () => {
  // 4c0261：验收 12 条，报告第 3、8 行 blocked；规划端连续 4 次提交 accepted_deviations，第 3 条保留 blocked 却没有 accepted，每次都被拒。
  const statuses = Array.from({ length: 12 }, (_v, i) => ([2, 7].includes(i) ? 'blocked' : 'met'));
  const src = { ...rowsSource(12, statuses), support: { 8: ['later_round'] } };
  const attempt = { job_id: 'V', status: 'accepted_deviations', criteria: allMet(12).map((c) => (c.index === 3 ? { index: 3, status: 'blocked', evidence: '仍无法核实' } : c)) };
  const first = prepareReview(attempt, src);
  assert.deepEqual([first.problems, first.inferred, first.review.criteria[2].accepted], [[], 1, `${INFERRED}仍无法核实`]);
  assert.ok(first.fixed.some((f) => f.includes('criteria 第 3 项（index 3=blocked）没写 accepted')));
  // 有别的问题时骨架给这一条带上 accepted 占位；原样提交占位只得到一条点名 accepted 的提示（带一行结构示例）。
  const other = prepareReview({ ...attempt, criteria: attempt.criteria.map((c) => (c.index === 5 ? { ...c, evidence: '' } : c)) }, src);
  const skeleton = JSON.parse(reviewRejection('V', src, other).split('\n').find((line) => line.startsWith('{"job_id"')));
  assert.equal(skeleton.criteria.filter((c) => 'accepted' in c).length, 1);
  assert.deepEqual(skeleton.criteria[2], { index: 3, status: 'blocked', evidence: '仍无法核实', accepted: `${INFERRED}仍无法核实` });
  const leftTodo = { ...skeleton, criteria: skeleton.criteria.map((c) => (c.index === 3 ? { ...c, accepted: TODO } : c.index === 5 ? { ...c, evidence: '核对 5' } : c)) };
  assert.deepEqual(prepareReview(leftTodo, src).problems, [`criteria 第 3 项的 accepted 还是 ${TODO}：写明为什么接受这一条未满足，形如 ` +
    '{"index":3,"status":"blocked","evidence":"<核验依据>","accepted":"<为什么接受未满足>"}；不接受就核实后改记 met，或改记 needs_changes']);
  // 骨架里没有可沿用的原因时留占位。
  assert.equal(reviewSkeleton('V', src, { ...attempt, criteria: attempt.criteria.map((c) => (c.index === 3 ? { ...c, evidence: '' } : c)) }).criteria[2].accepted, TODO);
  // 规划端亲手写的 accepted 原样保留。
  const filled = { ...attempt, criteria: attempt.criteria.map((c) => (c.index === 3 ? { ...c, accepted: '环境限制，用户同意后补' } : c)) };
  const ok = prepareReview(filled, src);
  assert.deepEqual([ok.problems, ok.inferred, ok.review.criteria[2].accepted], [[], 0, '环境限制，用户同意后补']);
  assert.equal(reviewSkeleton('V', src, filled).criteria[2].accepted, '环境限制，用户同意后补');
  // 改记 needs_changes 时，未填的占位自动去掉，不额外报错。
  const switched = prepareReview({ ...attempt, status: 'needs_changes', criteria: attempt.criteria.map((c) => (c.index === 3 ? { ...c, accepted: TODO } : c)) }, src);
  assert.deepEqual(switched.problems, []);
  assert.ok(!('accepted' in switched.review.criteria[2]) && switched.fixed.some((f) => f.includes('去掉未填的 accepted 占位')));
  // verified 的骨架不带 accepted。
  assert.ok(reviewSkeleton('V', src, { status: 'verified', criteria: attempt.criteria }).criteria.every((c) => !('accepted' in c)));
});

test('verification deferral: every unreviewed job only while its first verification runs, never alongside other pending work', () => {
  const done = (job_id, extra = {}) => ({ job_id, execution_status: 'completed', report_status: 'valid', review_status: 'needs_attention',
    verification_status: 'unreviewed', finished_at: 200, started_at: 100, ...extra });
  const check = (job_id, execution_status, of = 'A') => ({ job_id, execution_status, finished_at: execution_status === 'running' ? null : 300, started_at: 250,
    context: { verification_of: of } });
  const defer = (jobs, deferFor) => closeoutDeferral(jobs, pendingCloseout(jobs, 100), deferFor);
  assert.deepEqual(defer([done('A'), check('V1', 'running')]), { job_id: 'A', via: 'running' });
  assert.deepEqual(defer([done('A')], 'A'), { job_id: 'A', via: 'verify_previous' });
  assert.equal(defer([done('A')]), null);
  assert.equal(defer([done('A')], 'OTHER'), null);
  // 每个任务只放行一次：已有结束（完成、失败、取消）的核验就不再放行，哪怕又派了一次核验。
  for (const status of ['completed', 'failed', 'cancelled']) {
    assert.equal(defer([done('A'), check('V1', status)]), null, status);
    assert.equal(defer([done('A'), check('V1', status), check('V2', 'running')], 'A'), null, status);
  }
  // 流水线：几个待验收任务的第一次核验都在跑时一起放行（叠几层由 speculativeBase 管）；其中一个没在核验、或有 needs_changes 没跟进时不放行。
  assert.deepEqual(defer([done('A'), check('V1', 'running'), done('B'), check('V2', 'running', 'B')]), { job_id: 'A', via: 'running', job_ids: ['A', 'B'] });
  assert.deepEqual(defer([done('A'), check('V1', 'running'), done('B')], 'B'), { job_id: 'B', via: 'verify_previous', job_ids: ['A', 'B'] });
  assert.equal(defer([done('A'), check('V1', 'running'), done('B')]), null);
  assert.equal(defer([done('A'), check('V1', 'running'), done('B'), check('V2', 'completed', 'B')]), null);
  assert.equal(defer([done('A'), check('V1', 'running'), done('NC', { verification_status: 'needs_changes' })]), null);
  // 核验判 needs_changes、规划端记下后：A 成了没跟进的 needs_changes，照常拦。
  assert.equal(defer([done('A', { verification_status: 'needs_changes' }), check('V1', 'completed')]), null);
  // 护栏拒绝文字给出这条路；update_goal 不给（核验中的任务仍未收尾）。
  assert.match(closeoutRefusal('codex_run', { unreviewed: ['A'], needsChanges: [] }),
    /先对 A 派 codex_verify（或在下一单上带 verify_previous），核验在跑时可以派不重叠的下一单（每个待验收任务只在第一次核验在跑时放行，最多叠 2 层未验收）/);
  assert.ok(!closeoutRefusal('update_goal', { unreviewed: ['A'], needsChanges: [] }).includes('verify_previous'));
});

test('pipeline depth: a new task sits on the unverified tasks it depends on, layered by what each was built on', () => {
  const job = (job_id, on) => ({ job_id, started_at: 1, context: { ...(on ? { speculative_on: on } : {}) } });
  const check = (job_id, of, execution_status = 'running') => ({ job_id, execution_status, context: { verification_of: of } });
  const all = { depends: () => true };
  // 没有核验在跑：不记，0 层。
  assert.deepEqual(speculativeBase([job('A'), check('V0', 'A', 'completed')], all), { on: [], concurrent: [], depth: 0, layers: [] });
  // A 在核验、下一棒 B 用到 A：B 建立在 A 上，1 层；本单 verify_previous、builds_on 的那一单也算。用不到 A 的只记 concurrent。
  assert.deepEqual(speculativeBase([job('A'), check('VA', 'A')], all), { on: ['A'], concurrent: [], depth: 1, layers: [{ job_id: 'A', layer: 1 }] });
  assert.deepEqual(speculativeBase([job('A'), check('VA', 'A')]), { on: [], concurrent: ['A'], depth: 0, layers: [] });
  assert.deepEqual(speculativeBase([job('A')], { verifyPrevious: 'A' }).on, ['A']);
  assert.deepEqual(speculativeBase([job('A'), check('VA', 'A')], { buildsOn: ['A'] }).on, ['A']);
  // A、B（建立在 A 上）都在核验：C 叠在 2 层上，允许；A、B、C 都在核验时 D 是 3 层。
  const two = [job('A'), job('B', ['A']), check('VA', 'A'), check('VB', 'B')];
  assert.equal(speculativeBase(two, all).depth, 2);
  const three = [...two, job('C', ['A', 'B']), check('VC', 'C')];
  assert.deepEqual(speculativeBase(three, all).layers, [{ job_id: 'A', layer: 1 }, { job_id: 'B', layer: 2 }, { job_id: 'C', layer: 3 }]);
  // A 的核验结束后只剩 B、C：C 只叠在 B 上，2 层。
  assert.equal(speculativeBase([...three.filter(j => j.job_id !== 'VA'), check('VA', 'A', 'completed')], all).depth, 2);
  // 互不相干的并行任务同时核验：各自 1 层。
  assert.equal(speculativeBase([job('P1'), job('P2'), job('P3'), check('V1', 'P1'), check('V2', 'P2'), check('V3', 'P3')], all).depth, 1);
});

test('stale downstream: a task built on an unverified one stays open after the upstream is reworked until it is re-verified or explained', () => {
  const up = { job_id: 'A', started_at: 1, finished_at: 2, execution_status: 'completed', verification_status: 'needs_changes', verification: { status: 'needs_changes', time: 5 }, context: {} };
  const rework = { job_id: 'A2', parent_job_id: 'A', started_at: 6, finished_at: 8, execution_status: 'completed', verification_status: 'verified', verification: { status: 'verified', time: 9 }, context: {} };
  const down = (verification, extra = {}) => ({ job_id: 'B', started_at: 3, finished_at: 4, execution_status: 'completed',
    verification_status: verification?.status ?? 'unreviewed', verification, context: { speculative_on: ['A'] }, ...extra });
  const check = (started_at, execution_status = 'completed') => ({ job_id: `VB${started_at}`, started_at, execution_status, context: { verification_of: 'B' } });
  // 上游没返工、也没判 needs_changes：下游不受影响。
  assert.deepEqual(staleDownstream([{ ...up, verification_status: 'verified' }, down({ status: 'verified', time: 4.5 })]), []);
  // 上游判 needs_changes 并返工：返工前的核验不算，下游要重新核验。
  assert.deepEqual(staleDownstream([up, rework, down({ status: 'verified', time: 4.5 }), check(4)]), [{ job_id: 'B', upstream: ['A'] }]);
  // 返工结束后重新核验并记 codex_review：放行。核验开始早于返工结束、或复核记在返工结束之前：不放行。
  assert.deepEqual(staleDownstream([up, rework, down({ status: 'verified', time: 12 }), check(10)]), []);
  assert.deepEqual(staleDownstream([up, rework, down({ status: 'verified', time: 12 }), check(7)]), [{ job_id: 'B', upstream: ['A'] }]);
  assert.deepEqual(staleDownstream([up, rework, down({ status: 'verified', time: 7 }), check(10, 'running')]), [{ job_id: 'B', upstream: ['A'] }]);
  // 或者在复核 notes 写明返工不影响本单：返工结束前后都可以记。
  assert.deepEqual(staleDownstream([up, rework, down({ status: 'accepted_deviations', time: 12, notes: 'upstream:A: 只改了 A 的结论段，B 没用到' })]), []);
  assert.deepEqual(staleDownstream([up, rework, down({ status: 'verified', time: 7, notes: 'upstream:A: 只用了 A 的目录结构' })]), []);
  assert.deepEqual(staleDownstream([up, { ...rework, execution_status: 'running', finished_at: null }, down({ status: 'verified', time: 12, notes: 'upstream:A: x' })]), []);
  // 返工还在跑、没写明理由：不放行。
  assert.deepEqual(staleDownstream([up, { ...rework, execution_status: 'running', finished_at: null }, down({ status: 'verified', time: 12 })]),
    [{ job_id: 'B', upstream: ['A'] }]);
  // 下游自己也是 A 的 parent_job_id 子任务（带 resume 接着 A 的线程）：它是下游，不是 A 的返工。
  const chained = down({ status: 'verified', time: 4.5 }, { parent_job_id: 'A' });
  assert.deepEqual(staleDownstream([{ ...up, verification_status: 'verified' }, chained]), []);
  // 回执文字。
  assert.match(downstreamAdvice('A', [{ job_id: 'B', execution_status: 'running' }, { job_id: 'C', execution_status: 'completed' }]),
    /建立在 A 之上（派出时 A 还没验收）的任务：B（运行中）、C（已结束）。先用 codex_continue 返工 A；A 返工并通过核验后，这些任务要重新 codex_verify 并记 codex_review，或核实返工不影响它后，在它的 codex_review notes 写「upstream:A: 理由」/);
  assert.equal(downstreamAdvice('A', []), '');
  assert.match(closeoutRefusal('update_goal', { unreviewed: [], needsChanges: [], stale: [{ job_id: 'B', upstream: ['A'] }] }),
    /会话目标暂不能标记完成.*上游返工过（或被取消时留下了改动）、还没据此复核的下游任务：B（上游 A）/);
});

// PR #145 第五轮审查：builds_on 或任务书点名返工链的早期轮次（A，最新一轮是还在跑的 A2）时认不出依赖，2 层上限被绕过。
test('pipeline: naming an earlier round of a rework chain depends on its latest round', () => {
  const W = (id, o) => ({ job_id: id, cwd: 'F:/p', started_at: o.s, finished_at: o.f, execution_status: o.ex ?? 'completed', report_status: 'valid',
    verification_status: o.vs ?? 'unreviewed', verification: o.vt ? { time: o.vt } : undefined, parent_job_id: o.p, context: { write: true, ...(o.ctx ?? {}) } });
  const jobs = [W('X', { s: 1, ex: 'running' }), W('A', { s: 2, f: 3, vs: 'needs_changes', vt: 4, ctx: { speculative_on: ['X'] } }),
    W('A2', { s: 5, ex: 'running', p: 'A', ctx: { speculative_on: ['X'] } })];
  const expected = { on: ['A2'], concurrent: ['X'], depth: 2, layers: [{ job_id: 'A2', layer: 2 }] };
  assert.deepEqual(speculativeBase(jobs, { since: 0, buildsOn: ['A2'] }), expected);
  assert.deepEqual(speculativeBase(jobs, { since: 0, buildsOn: ['A'] }), expected);
  assert.deepEqual(speculativeBase(jobs, { since: 0, depends: job => job.job_id === 'A' }), expected);
});

// 第五轮审查：上游运行中被取消、留下了改动时，建立在它之上的下游没被要求复核；确认没留下改动的取消照旧不要求。
test('pipeline: a cancelled upstream that left changes asks its downstream to re-verify', () => {
  const W = (id, o) => ({ job_id: id, cwd: 'F:/p', started_at: o.s, finished_at: o.f, execution_status: o.ex ?? 'completed', report_status: 'valid',
    verification_status: o.vs ?? 'unreviewed', verification: o.vt ? { time: o.vt, notes: o.notes } : undefined, ...o.extra,
    context: { write: true, ...(o.ctx ?? {}) } });
  const B = (o = {}) => W('B', { s: 2, f: 5, vs: 'verified', vt: 6, ctx: { speculative_on: ['A'] }, ...o });
  const A = (extra) => W('A', { s: 1, f: 4, ex: 'cancelled', extra });
  // 确实没有改动的信号只有两种才不要求：git 差异为空；排队时（lock_wait、engine_wait，执行端尚未启动）被取消（第七轮审查）。
  for (const extra of [{ diff_status: 'empty', diff_files: 0 }, { phase: 'lock_wait' }, { phase: 'engine_wait' }]) {
    assert.deepEqual(staleDownstream([A(extra), B()]), [], JSON.stringify(extra));
  }
  // 第六轮审查（r6/t7）：硬取消只写 diff_end，非 git 目录、关了 jobDiff、差异跳过或超时都没有改动列表，按留下了改动算。
  // 取消路径从不写 files_changed_total，它不算信号。
  for (const extra of [{ diff_status: 'not_git' }, {}, { diff_status: 'skipped' }, { diff_status: 'timeout' }, { files_changed_total: 0 },
    { phase: 'codex_running', diff_status: 'not_git' },
    { product_paths: ['F:/p/out.md'] }, { files_changed: [{ path: 'out.md' }] }, { diff_status: 'captured', diff_files: 2 }]) {
    assert.deepEqual(staleDownstream([A(extra), B()]), [{ job_id: 'B', upstream: ['A'] }], JSON.stringify(extra));
  }
  // 写了 upstream: 理由，或取消之后重新核验过，就不再要求。
  assert.deepEqual(staleDownstream([A({ diff_files: 2 }), B({ notes: 'upstream:A: 只读了 A 的输入' })]), []);
  assert.deepEqual(staleDownstream([A({ diff_files: 2 }), B({ vt: 8 }),
    { job_id: 'VB', execution_status: 'completed', started_at: 7, context: { verification_of: 'B' } }]), []);
  // 只是同时派出（concurrent_with）的不算。
  assert.deepEqual(staleDownstream([A({ diff_files: 2 }), B({ ctx: { concurrent_with: ['A'] } })]), []);
});

// Delivery integrity regressions, scoped to keep the existing fixtures independent.
{
  const { default: test } = await import('node:test');
  const { default: assert } = await import('node:assert/strict');
  const { prepareReview, reviewRejection, TODO } = await import('./closeout.mjs');

  const source = {
    job_id: 'J1', context: { acceptance: ['运行测试'] },
    structured: { criteria: [{ criterion: '运行测试', status: 'not_met', evidence: '测试失败' }],
      deviations: ['改了格式'], unresolved: [], blockers: [] },
  };
  const review = () => ({ job_id: 'J1', status: 'needs_changes',
    criteria: [{ index: 1, status: 'not_met', evidence: '实际运行失败' }] });
  const reject = (args) => reviewRejection('J1', source, prepareReview(args, source));
  const heading = (message) => message.split('未写入核验记录')[0];

  for (const [field, destinations] of [
    ['must_verify_note', ['criteria[i].evidence']],
    ['evidence_note', ['criteria[i].evidence']],
    ['expected_blocked', ['criteria[i].status', 'criteria[i].evidence', 'expect_blocked']],
    ['task_note', ['notes', 'codex_run.task']],
  ]) {
    test(`${field} reports its replacement before other rejection details`, () => {
      const args = { ...review(), [field]: '规划端的说明' };
      delete args.status;
      const message = reject(args);
      assert.ok(heading(message).includes(`${field} 不存在`), message);
      for (const path of destinations) assert.ok(heading(message).includes(path), path);
      assert.ok(message.indexOf(`${field} 不存在`) < message.indexOf('status 缺失'), message);
    });
  }

  for (const [field, row, allowed] of [
    ['criteria', { index: 1, status: 'not_met', evidence: '失败' }, 'index'],
    ['report_rows', { row: 2, status: 'not_met', evidence: '失败' }, 'row'],
    ['accepted_deviations', { kind: 'reported', index: 1, evidence: '用户的决定' }, 'kind'],
    ['blockers', { id: 'B1', kind: 'environment', message: '测试不可用', question: '', resolution: '' }, 'resolution'],
  ]) {
    test(`${field} identifies an unknown nested field and its allowed siblings`, () => {
      const message = reject({ ...review(), [field]: [{ ...row, surprise: 'unknown' }] });
      assert.ok(heading(message).includes(`${field}[0].surprise 不存在`), message);
      assert.ok(heading(message).includes(`删除 ${field}[0].surprise`), message);
      assert.ok(heading(message).includes(allowed), message);
    });
  }

  test('nested evidence aliases point to the actual row and leave evidence unfilled', () => {
    const args = review();
    args.criteria[0] = { index: 1, status: 'not_met', evidence_note: '不能代填' };
    args.report_rows = [{ row: 2, status: 'blocked', must_verify_note: '也不能代填' }];
    const prepared = prepareReview(args, source);
    const message = reviewRejection('J1', source, prepared);
    assert.ok(heading(message).includes('criteria[0].evidence'), message);
    assert.ok(heading(message).includes('report_rows[0].evidence'), message);
    assert.equal(prepared.review.criteria[0].evidence, undefined);
    assert.equal(prepared.review.criteria[0].status, 'not_met');
    assert.equal(prepared.review.report_rows[0].evidence, undefined);
    assert.equal(prepared.review.report_rows[0].status, 'blocked');
    assert.ok(prepared.problems.some(p => p.includes('evidence 为空')));
    assert.equal(args.criteria[0].evidence, undefined);
    const skeleton = JSON.parse(message.split('\n').find(line => line.startsWith('{"job_id"')));
    assert.equal(skeleton.criteria[0].evidence, TODO);
    assert.equal(skeleton.criteria[0].status, 'not_met');
  });

  test('field guidance survives a caller replacing the general problem list', () => {
    const prepared = prepareReview({ ...review(), task_note: '说明' }, source);
    const message = reviewRejection('J1', source, { ...prepared, problems: ['尚未取得用户确认'] });
    assert.ok(heading(message).includes('task_note 不存在'), message);
    assert.ok(message.includes('尚未取得用户确认'));
  });

  test('an unmatched deviation with unknown fields cannot be consumed into notes', () => {
    const args = { ...review(), accepted_deviations: [
      { kind: 'reported', index: 9, evidence: '没有对应偏差', evidence_note: '不能丢弃' },
    ] };
    const src = { ...source, structured: { ...source.structured, deviations: [] } };
    const prepared = prepareReview(args, src);
    assert.deepEqual(prepared.review.accepted_deviations, args.accepted_deviations);
    assert.equal(prepared.review.notes, '');
    assert.ok(heading(reviewRejection('J1', src, prepared)).includes('accepted_deviations[0].evidence_note 不存在'));
  });

  test('a corrected review preserves a failed verdict and gains no synthetic evidence', () => {
    const args = review();
    const prepared = prepareReview(args, source);
    assert.deepEqual(prepared.problems, []);
    assert.deepEqual(prepared.review.criteria, args.criteria);
    assert.equal(prepared.review.status, 'needs_changes');
  });
}

test('review field counterexample: valid index cannot discard a criterion naming another item', () => {
  const args = { status: 'verified', criteria: [
    { ...met(1), criterion: '第二条' }, met(2),
  ] };
  const prepared = prepareReview(args, source());
  assert.ok(prepared.problems.some(p => p.includes('criteria[0].criterion')), 'conflicting criterion must reject review');
  assert.equal(prepared.review.criteria[0].criterion, '第二条');
  assert.match(reviewRejection('J1', source(), prepared).split('未写入核验记录')[0], /criteria\[0\]\.criterion/);
  assert.equal(args.criteria[0].index, 1);
  assert.equal(args.criteria[0].criterion, '第二条');
});

test('review field counterexample: blocker evidence_note points to the blocker itself', () => {
  const args = { status: 'needs_changes', criteria: [{ index: 1, status: 'blocked', evidence: '环境不可用' }, met(2)],
    blockers: [{ id: 'B1', kind: 'environment', message: '环境不可用', question: '', resolution: '', evidence_note: '修复环境后重试' }] };
  const prepared = prepareReview(args, source());
  const message = reviewRejection('J1', source(), prepared).split('未写入核验记录')[0];
  assert.match(message, /blockers\[0\]\.evidence_note 不存在/);
  assert.match(message, /blockers\[0\]\.message/);
  assert.match(message, /blockers\[0\]\.resolution/);
  assert.doesNotMatch(message, /criteria\[i\]\.evidence/);
  assert.equal(prepared.review.blockers[0].evidence_note, '修复环境后重试');
  assert.equal(prepared.review.blockers[0].resolution, '');
});

test('review field compatibility: matching criterion works with an explicit or inferred index', () => {
  for (const first of [
    { ...met(1), criterion: '第一条' },
    { status: 'met', evidence: '核对 1', criterion: '第一条' },
  ]) {
    const prepared = prepareReview({ status: 'verified', criteria: [first, met(2)] }, source());
    assert.deepEqual(prepared.problems, []);
    assert.deepEqual(prepared.review.criteria, [met(1), met(2)]);
  }
});

test('userDecisions matches titles without middle dots and natural multi-job bulk phrasings', () => {
  const j10 = { job_id: '20261217-044228-c3b297', context: { task: '【槽位收尾 · _j/10】该槽位被保留，原因是 job_dirty' } };
  const j51 = { job_id: '20261217-044234-be1d94', context: { task: '【槽位收尾 · _j/51】该槽位被保留，原因是 job_dirty' } };
  const pair = [j10, j51];
  const checkBoth = (reply, cands = pair, focus = undefined) => [
    userDecisions(j10.job_id, reply, cands, [1, 2], focus),
    userDecisions(j51.job_id, reply, cands, [1, 2], focus),
  ];

  // 真实踩坑 1：省略中点 “·” + 动词插在“第 N 条”与“未满足”之间。
  const omittedDot = '槽位收尾 _j/51 第 1 条接受未满足\n槽位收尾 _j/51 第 2 条接受未满足\n槽位收尾 _j/10 第 1 条接受未满足\n槽位收尾 _j/10 第 2 条接受未满足';
  for (const d of checkBoth(omittedDot)) {
    assert.equal(d.get('1'), 'open');
    assert.equal(d.get('2'), 'open');
  }

  // 真实踩坑 2：多单批量自然说法与并列点名。
  for (const reply of [
    '两单的第 1、2 条未满足，我接受',
    '两单的第 1、2 条都接受',
    '这两单都接受',
    '这两单都接受未满足',
    '这两单的未满足项都接受',
    '这几单的第 1、2 条未满足，我接受',
    '全部任务第 1、2 条接受',
    '槽位收尾 _j/10 和 槽位收尾 _j/51 第 1、2 条接受',
    '【槽位收尾 _j/10】、 《槽位收尾 _j/51》都接受未满足',
  ]) {
    for (const d of checkBoth(reply)) {
      assert.equal(d.get('1'), 'open', reply);
      assert.equal(d.get('2'), 'open', reply);
    }
  }

  // 安全边界 1：数量词与待确认单数不符时绝不放行。
  const three = [...pair, { job_id: '20261217-044240-aaaaaa', context: { task: '【槽位收尾 · _j/99】' } }];
  for (const d of checkBoth('两单的第 1、2 条未满足，我接受', three)) {
    assert.equal(d.size, 0);
  }

  // 安全边界 2：多单场景下裸“全部接受”或“第 1 条接受”仍不跨单生效。
  for (const reply of ['全部接受', '第 1 条接受', '接受未满足']) {
    for (const d of checkBoth(reply, pair, [j10.job_id, j51.job_id])) {
      assert.equal(d.size, 0, reply);
    }
  }

  // 安全边界 3：长会话含旧未结案任务时，多单焦点池把“两单/这几单”精确限定在当前聚焦的两单，绝不波及旧单。
  const oldJob = { job_id: '20261213-010000-oldjob', context: { task: '【旧单】历史任务' } };
  const noisy = [oldJob, j10, j51];
  const focusPair = [j10.job_id, j51.job_id];
  assert.equal(userDecisions(j10.job_id, '两单的第 1、2 条未满足，我接受', noisy, [1, 2], focusPair).get('1'), 'open');
  assert.equal(userDecisions(j51.job_id, '两单的第 1、2 条未满足，我接受', noisy, [1, 2], focusPair).get('2'), 'open');
  assert.equal(userDecisions(oldJob.job_id, '两单的第 1、2 条未满足，我接受', noisy, [1, 2], focusPair).size, 0);
  assert.equal(userDecisions(oldJob.job_id, '这几单都接受', noisy, [1, 2], focusPair).size, 0);

  // 安全边界 4：原拒答（model_refused）混在候选里时，批量说法不得生效。
  const withRefusal = [j10, { ...j51, error_kind: 'model_refused' }];
  assert.equal(userDecisions(j10.job_id, '这两单都接受', withRefusal, [1, 2]).size, 0);
  assert.equal(userDecisions(j51.job_id, '这两单都接受', withRefusal, [1, 2]).size, 0);
});

test('userDecisions matches natural mixed-language short names (e.g. Whonix 缩放任务) without weakening ambiguity or refusal guards', () => {
  const whonix = {
    job_id: '20261219-015010-27fe43',
    context: { task: '【背景】Whonix 工作站客机（Hyper-V 虚拟机 Whonix-Workstation-CLI）已经开了增强会话。实测拖拽缩放与双向剪贴板。' },
  };
  const win = {
    job_id: '20261219-025901-62db31',
    context: { task: '【背景】重装境外 Windows 2022 操作台并执行加固与反向隧道部署。' },
  };

  // 真实踩坑（2026-12-19 13:37 782002f8）：动词前置 + 中英简称 + 顿号多条。
  for (const reply of [
    '确认接受 Whonix 缩放任务 第 2、3、4 条未满足',
    '确认接受 whonix 缩放任务 第 2、3、4 条未满足',
    '接受 whonix 缩放 第 2、3、4 条未满足',
    'Whonix 缩放：第 2、3、4 条接受',
  ]) {
    const d = userDecisions(whonix.job_id, reply, [whonix, win], [2, 3, 4]);
    assert.equal(d.get('2'), 'open', reply);
    assert.equal(d.get('3'), 'open', reply);
    assert.equal(d.get('4'), 'open', reply);
    assert.equal(userDecisions(win.job_id, reply, [whonix, win], [2, 3, 4]).size, 0, reply);
  }

  // 安全边界 1：词片不全命中（“删除”不在任务书里）时绝不误落到唯一候选。
  assert.equal(userDecisions(whonix.job_id, '确认接受 Whonix 删除任务 第 2 条未满足', [whonix], [2, 3, 4]).size, 0);

  // 安全边界 2：多候选都命中全部词片时（歧义）拒绝匹配。
  const whonix2 = { job_id: '20261219-030000-abcdef', context: { task: '【背景】另一台 Whonix 节点缩放测试。' } };
  assert.equal(userDecisions(whonix.job_id, '确认接受 Whonix 缩放任务 第 2 条未满足', [whonix, whonix2], [2, 3, 4]).size, 0);

  // 安全边界 3：原拒答（model_refused）不受词片匹配放宽，仍须按完整标题或作业号确认。
  const refusedWhonix = { ...whonix, error_kind: 'model_refused' };
  assert.equal(userDecisions(refusedWhonix.job_id, '确认接受 Whonix 缩放 原拒答', [refusedWhonix], [2, 3, 4]).has('refusal'), false);
});

test('confirmableCriteria covers must_verify and reportless failed jobs; confirmationHint guides multi-job replies', () => {
  const missingBaseline = {
    job_id: '20261217-044228-c3b297',
    status: 'failed',
    execution_status: 'failed',
    report_status: 'missing',
    structured: null,
    context: { task: '【槽位收尾 · _j/10】', acceptance: ['验收 1', '验收 2'], must_verify: [1] },
  };
  assert.deepEqual(confirmableCriteria(missingBaseline).map(c => c.index), [1]);
  assert.deepEqual(confirmableCriteria(missingBaseline, { reportValid: false, includeReportlessFailed: true }).map(c => c.index), [1, 2]);
  const hint = confirmationHint([missingBaseline, { ...missingBaseline, job_id: '20261217-044234-be1d94', context: { task: '【槽位收尾 · _j/51】' } }]);
  assert.match(hint, /待确认的任务有 2 个.*这 2 单都接受.*不要让用户只回“接受”/);
});

test('pendingCloseout and closeoutDeferral supersede failed reportless needs_changes child when parent continues into a sibling or closes (0.9.310)', () => {
  const parent = {
    job_id: '20261219-015010-27fe43',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_attention',
    verification_status: 'needs_changes',
    verification: { status: 'needs_changes', time: 150 },
    started_at: 100,
    finished_at: 120,
    context: { owner: 'S1' },
  };
  const failedChild = {
    job_id: '20261219-023312-d6932f',
    parent_job_id: parent.job_id,
    execution_status: 'failed',
    report_status: 'missing',
    review_status: 'needs_attention',
    verification_status: 'needs_changes',
    verification: { status: 'needs_changes', time: 250 },
    error_kind: 'transient',
    started_at: 200,
    finished_at: 220,
    context: { owner: 'S1' },
  };
  const runningSibling = {
    job_id: '20261219-135136-b1cd59',
    parent_job_id: parent.job_id,
    execution_status: 'running',
    report_status: 'missing',
    verification_status: 'unreviewed',
    started_at: 300,
    context: { owner: 'S1' },
  };

  // 1) 跳过失败子轮新派同父返工轮 running 时：pendingCloseout 只剩新返工轮，closeoutDeferral 正常放行并行新任务。
  const pRunning = pendingCloseout([parent, failedChild, runningSibling], 0, 0);
  assert.deepEqual(pRunning.needsChanges, [runningSibling.job_id]);
  assert.deepEqual(pRunning.unreviewed, []);
  const def = closeoutDeferral([parent, failedChild, runningSibling], pRunning);
  assert.equal(def?.via, 'rework_running');
  assert.equal(def?.job_id, runningSibling.job_id);

  // 2) 新返工轮 completed + verified 后：失败子轮也被彻底清理，不再残留为僵尸 needsChanges。
  const verifiedSibling = {
    ...runningSibling,
    execution_status: 'completed',
    report_status: 'valid',
    verification_status: 'verified',
    verification: { status: 'verified', time: 350 },
    finished_at: 340,
  };
  const pVerified = pendingCloseout([parent, failedChild, verifiedSibling], 0, 0);
  assert.deepEqual(pVerified.needsChanges, []);
  assert.deepEqual(pVerified.unreviewed, []);

  // 3) 放弃返工、直接把原父单按 accepted_deviations 结案后：其后失败子轮一并清理。
  const closedParent = {
    ...parent,
    verification_status: 'accepted_deviations',
    verification: { status: 'accepted_deviations', time: 280 },
  };
  const pClosedParent = pendingCloseout([closedParent, failedChild], 0, 0);
  assert.deepEqual(pClosedParent.needsChanges, []);

  // 4) 安全边界：若父单在失败子轮开始之前就已经结案，则不误清后续新开的失败子轮。
  const earlierClosedParent = {
    ...parent,
    verification_status: 'verified',
    verification: { status: 'verified', time: 180 },
  };
  assert.deepEqual(pendingCloseout([earlierClosedParent, failedChild], 0, 0).needsChanges, [failedChild.job_id]);

  // 5) 安全边界：model_refused 子轮不受失败尾轮跳过规则影响。
  const refusedChild = { ...failedChild, error_kind: 'model_refused' };
  assert.deepEqual(pendingCloseout([closedParent, refusedChild], 0, 0).needsChanges, [refusedChild.job_id]);

  // 6) 0.9.335: needs_changes 父单的 model_refused 子轮经 DeepSeek 临时许可结案（accepted_deviations）后，整条链视为已闭环，不再滞留 needsChanges。
  const closedRefusedChild = {
    ...refusedChild,
    verification_status: 'accepted_deviations',
    review_status: 'accepted_deviations',
    verification: { status: 'accepted_deviations', time: 310 },
  };
  assert.deepEqual(pendingCloseout([parent, closedRefusedChild], 0, 0), { unreviewed: [], needsChanges: [] });
  // 未结案的 model_refused 子轮仍留在 needsChanges。
  const unreviewedRefusedChild = {
    ...refusedChild,
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
    report_status: 'valid',
    verification: undefined,
  };
  assert.deepEqual(pendingCloseout([parent, unreviewedRefusedChild], 0, 0).needsChanges, [unreviewedRefusedChild.job_id]);
});
