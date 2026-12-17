import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { closeoutRefusal, downstreamAdvice, prepareReview } from './closeout.mjs';

const finished = Math.ceil(Date.now() / 1000) + 60;
const message = (text, time = finished + 1, kind = 'user') => ({ type: 'user/message', time: time * 1000,
  data: { source: { kind }, content: [{ type: 'text', text }] } });
const disabled = /codex_verify|verify_previous/;

function fixture(context, config = {}, onList) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-audit-acceptance-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const acceptance = ['first', 'second'];
  const source = { job_id: 'J1', status: 'completed', started_at: finished - 1, finished_at: finished,
    context: { owner: 'S1', acceptance, write: false },
    structured: { summary: 'fixture', files_changed: [], deviations: [], unresolved: [], blockers: [],
      criteria: acceptance.map(criterion => ({ criterion, status: 'not_met', evidence: 'fixture' })) } };
  const tools = {};
  const writes = [];
  const jobs = [];
  const inbox = { nextStep: [], nextTurn: [] };
  apply({ tools: { register(tool) { tools[tool.name] = tool; }, guard() {} }, on() {}, get() {}, logger: { warn() {}, info() {} } },
    { stateDir, autoVerify: 'off', verificationReuse: false, ...config }, async (_config, argv, options) => {
      if (argv[0] === 'status') return structuredClone(argv[1] === source.job_id ? source : jobs.find(job => job.job_id === argv[1]));
      if (argv[0] === 'list') {
        onList?.();
        return { jobs, total: jobs.length };
      }
      if (argv[0] !== 'review') throw new Error(`Unexpected ${argv[0]}`);
      const review = JSON.parse(options.stdin);
      writes.push(review);
      return { ...source, verification_status: review.status, verification: { ...review, time: finished + 10 } };
    });
  const submit = (log, status = 'accepted_deviations', notes = '', job = source, extra = {}) => tools.codex_review.execute({ job_id: job.job_id, status, notes,
    criteria: job.context.acceptance.map((_, offset) => ({ index: offset + 1, evidence: 'checked',
      status: status === 'verified' ? 'met' : job.structured.criteria[offset].status })), ...extra },
  { agent: { id: 'S1', session: { header: { cwd: stateDir }, log }, inbox } });
  const read = name => JSON.parse(readFileSync(path.join(stateDir, `${name}.json`), 'utf8'));
  return { source, submit, writes, jobs, read, inbox };
}

test('refusal review rechecks a withdrawal during the job lookup before writing', async context => {
  const owner = text => {
    const event = message(text);
    event.data.source.principal = { kind: 'owner' };
    return event;
  };
  const log = [owner('确认接受 J1 原拒答')];
  let lookups = 0;
  const { source, submit, writes, inbox } = fixture(context, { plannerFallback: 'off', plannerAnswers: true,
    ownerDecisions: 'planner', closeoutEvidence: 'planner' }, () => {
    if (++lookups === 2) log.push(owner('撤销确认，先别结案'));
  });
  Object.assign(source, { status: 'failed', error_kind: 'model_refused', refusal_scope: 'full' });
  source.structured.criteria.forEach(row => { row.status = 'met'; });
  await assert.rejects(submit(log), /本人|撤销/);
  assert.equal(log.length, 2);
  const withdrawal = log.pop().data;
  for (const queue of [inbox.nextStep, inbox.nextTurn]) {
    queue.push(withdrawal);
    await assert.rejects(submit(log), /本人|撤销/);
    queue.pop();
  }
  assert.equal(writes.length, 0);
});

test('plannerFallback refusal requires the owner even for empty deviations under planner delegation', async context => {
  const { source, submit, writes } = fixture(context, { plannerAnswers: true, ownerDecisions: 'planner', plannerFallback: 'off' });
  Object.assign(source, { status: 'failed', execution_status: 'failed', error_kind: 'model_refused', refusal_scope: 'full' });
  source.structured.criteria.forEach(row => { row.status = 'met'; });
  const criteria = [1, 2].map(index => ({ index, status: 'met', evidence: '独立检查通过' }));
  const review = reply => submit([reply], 'accepted_deviations', '接受拒答偏差', source, { criteria });
  const accept = '确认接受 J1 原拒答';
  function event(text = accept, extra = {}, time = finished + 1) {
    const e = message(text, time);
    e.data.role = 'user';
    e.data.source = { kind: 'user', principal: { kind: 'owner' }, ...extra };
    return e;
  }
  for (const reply of [event('继续'), event('全部接受'), event('确认接受 J10 原拒答'), event('不接受 J1 原拒答'),
    event('确认接受 J1 原拒答？'), event(accept, {}, finished), event(accept, { principal: { kind: 'share-viewer' } }),
    event(accept, { rpcId: 'handover-1' }), event(accept, { via: 'autoanswer' }), message(accept)]) {
    await assert.rejects(review(reply), /本人/);
  }
  assert.equal(writes.length, 0);
  await submit([], 'needs_changes', '仍有缺口', source, { criteria: criteria.map(c => ({ ...c, status: 'blocked' })) });
  await review(event());
  assert.equal(writes.length, 2);
  source.context.acceptance[0] = '已变更';
  await assert.rejects(review(event()), /本人|快照/);
});

test('A2 only a real post-job decision for this job and item can support accepting a gap', async context => {
  const { submit, writes, read } = fixture(context);
  const first = '确认接受 J1 第 1 条未满足';
  const second = '确认接受 J1 第 2 条未满足';
  for (const reply of [message('继续处理'), message('取消确认'), message('进度如何？'), message('关闭核验'),
    message('接受 J10 第 1 条未满足'), message('J10，接受第 1 条未满足'), message('不接受 J1 第 1 条未满足'),
    message('接受 J1 第 1 条未满足？'), message(`${first}\n取消确认`), message(first, finished), message(first, finished + 1, 'user-question-reply')]) {
    await assert.rejects(submit([reply]), error => /第 1 条为 not_met/.test(error.message) && /第 2 条为 not_met/.test(error.message));
  }
  await assert.rejects(submit([message(first)]), error => !/第 1 条为 not_met/.test(error.message) && /第 2 条为 not_met/.test(error.message));
  await assert.rejects(submit([message('确认接受 J1，第 1 条未满足')]), /第 2 条为 not_met/);
  assert.equal(writes.length, 0);
  await submit([message(`${first}\n${second}`)]);
  assert.deepEqual(read('accepted-open').items.map(item => [item.index, item.status, item.support, item.decided_by]),
    [[1, 'not_met', ['user'], 'user'], [2, 'not_met', ['user'], 'user']]);
  assert.deepEqual(writes[0].criteria.map(item => item.status), ['not_met', 'not_met']);
});

function ruleEngine(context) {
  const f = fixture(context);
  const acceptance = ['解析', '匹配', '执行', '记录', '回放'];
  f.source.context = { owner: 'S1', task: '实现规则引擎并核对结果', acceptance };
  f.source.structured.criteria = acceptance.map(criterion => ({ criterion, status: 'not_met', evidence: '未实现' }));
  return f;
}

test('natural confirmation: the five original lines record five user decisions', async context => {
  const { submit, read } = ruleEngine(context);
  const reply = message(`确认接受规则引擎任务 第 1 条未满足
确认接受规则引擎任务 第 2 条未满足
确认接受规则引擎任务 第 3 条未满足
确认接受规则引擎任务 第 4 条未满足
确认接受规则引擎任务 第 5 条未满足`);
  reply.data.role = 'user';
  reply.data.source = { kind: 'user', rpcId: 'human-reply', clientTimeZone: 'UTC' };
  await submit([reply]);
  assert.deepEqual(read('accepted-open').items.map(item => [item.index, item.status, item.support, item.decided_by]),
    [1, 2, 3, 4, 5].map(i => [i, 'not_met', ['user'], 'user']));
});

test('natural confirmation: collective consent covers only the pending criteria of one job', async context => {
  const { source, submit, read } = ruleEngine(context);
  // 有意放行“确认接受这几项”：唯一待确认作业足以消歧，多单时仍拒绝。
  for (const text of ['这五条都接受', '全部接受', '都接受，放弃这一环', '确认接受这几项', '这五条都接受，放弃这一环']) {
    await submit([message(text)]);
    assert.deepEqual(read('accepted-open').items.map(item => item.support), Array(5).fill(['user']));
  }
  source.structured.criteria[1].status = 'met';
  await assert.rejects(submit([message('这五条都接受', finished + 2)]), /需要依据/);
  await submit([message('全部接受', finished + 3)]);
  assert.deepEqual(read('accepted-open').items.map(item => item.index), [1, 3, 4, 5]);
});

test('natural confirmation: partial, unrecognized and conflicting clauses stay item-local', async context => {
  const { submit } = ruleEngine(context);
  for (const [text, missing] of [
    ['接受第 1、3 条', [2, 4, 5]], ['前三条接受，后两条继续做', [4, 5]],
    ['接受第 1 条\n另外还有件事\n接受第 3 条', [2, 4, 5]],
    ['全部接受，但第 2 条不接受', [2]], ['接受第 1、2 条\n确认第 1 条已满足', [1, 3, 4, 5]],
    ['全部接受，第 3 条继续处理', [3]], ['全部接受\n取消第 2 条', [2]],
    ['第 1 条，接受', [2, 3, 4, 5]], ['接受，第 1 条', [2, 3, 4, 5]], ['报告第 1 行，接受', [1, 2, 3, 4, 5]],
    ['全部接受，除了第 2 条', [2]], ['全部接受，第 3 条撤销', [3]],
  ]) {
    await assert.rejects(submit([message(text)]), error => {
      assert.deepEqual([...error.message.matchAll(/报告第 (\d+) 条为 not_met/g)].map(m => Number(m[1])), missing, text);
      return true;
    });
  }
  await assert.rejects(submit([message('全部接受')], 'verified'), /没有独立依据/);
  await assert.rejects(submit([message('确认第 1 条已满足')]), /第 1 条为 not_met/);
});

function twoPendingJobs(context, title) {
  const f = ruleEngine(context);
  const { source, jobs } = f;
  if (title) source.context.task = title;
  const other = structuredClone(source);
  other.job_id = 'J2';
  other.context.task = '账单导出';
  jobs.push(source, other);
  return { ...f, other };
}

for (const [title, text] of [
  ['筛选条件', '筛选条件全部接受'],
  ['筛选条件', [1, 2, 3, 4, 5].map(i => `确认接受筛选条件任务 第 ${i} 条未满足`).join('\n')],
  ['确认弹窗', '确认弹窗全部接受'],
  ['规则引擎', '「规则引擎」全部接受'],
  ['规则引擎', '“规则引擎”全部接受'],
  ['规则引擎', '"规则引擎"全部接受'],
]) {
  test(`named confirmation: ${text.split('\n')[0]}`, async context => {
    const { source, other, submit, writes, read } = twoPendingJobs(context, title);
    const log = [message(text)];
    await assert.rejects(submit(log, undefined, '', other), /第 1 条为 not_met/);
    await submit(log);
    assert.equal(writes.length, 1);
    assert.deepEqual(read('accepted-open').items.map(item => [item.job_id, item.index, item.status, item.support, item.decided_by]),
      [1, 2, 3, 4, 5].map(i => [source.job_id, i, 'not_met', ['user'], 'user']));
  });
}

test('named confirmation: questions, conditions, denials and ambiguous titles grant nothing', async context => {
  const { submit, other, writes } = twoPendingJobs(context, '筛选条件');
  for (const text of ['筛选条件全部接受吗？', '如果筛选条件符合要求，全部接受', '「筛选条件」全部接受，前提是能回滚',
    '筛选条件不接受', '不接受“筛选条件”', '确认接受筛选条件任务 第 1 条未满足？']) {
    await assert.rejects(submit([message(text)]), /第 1 条为 not_met/);
  }
  other.context.task = '筛选条件导出';
  for (const text of ['筛选条件全部接受', '「筛选条件」全部接受']) {
    await assert.rejects(submit([message(text)]), /待确认的任务有 \d+ 个|指的是哪个任务/);
  }
  assert.equal(writes.length, 0);
});

test('named confirmation: wording in the task brief cannot hide a real condition or decision', async context => {
  const { source, submit } = ruleEngine(context);
  source.context.task = '确认弹窗中如果通过测试，显示全部接受按钮';
  await assert.rejects(submit([message('如果通过测试，接受第 1 条')]), /第 1 条为 not_met/);
  await assert.rejects(submit([message('如果通过测试全部接受')]), /第 1 条为 not_met/);
  await submit([message('全部接受')]);
});

test('natural confirmation: ambiguous replies name both jobs, explicit replies authorize only one', async context => {
  const { source, jobs, submit, other } = twoPendingJobs(context);
  for (const text of ['同意', '确认接受这几项', '全部接受']) {
    for (const job of jobs) {
      await assert.rejects(submit([message(text)], undefined, '', job), error =>
        /规则引擎/.test(error.message) && /账单导出/.test(error.message) && /写明任务名|指的是哪个/.test(error.message));
    }
  }
  for (const text of ['J1 全部接受', '规则引擎，这五条都接受', '确认接受规则引擎任务 第 1、2、3、4、5 条未满足']) {
    await assert.rejects(submit([message(text)], undefined, '', other), /第 1 条为 not_met/);
    await submit([message(text)]);
  }
  await assert.rejects(submit([message('规则引擎全部接受，后两条继续做')]), /第 4 条为 not_met/);
  await assert.rejects(submit([message('J1 全部接受\n第 2 条继续做')]), /第 2 条为 not_met/);
  other.context.task = '规则引擎部署';
  await assert.rejects(submit([message('规则引擎全部接受')]), /需要依据/);
  const ambiguous = [message('同意', finished + 2)];
  await assert.rejects(submit(ambiguous), /待确认的任务有 \d+ 个|指的是哪个/);
  other.verification_status = 'verified';
  await assert.rejects(submit(ambiguous), /需要依据/);
  await submit([message('同意', finished + 3)]);
});

test('natural confirmation: only a fresh human decision counts, never planner text or automation', async context => {
  const { source, submit, writes } = ruleEngine(context);
  const text = '全部接受';
  const derived = message(text);
  derived.data.source.rpcId = 'derive-generated';
  for (const reply of [message('这几条可以接受吗？'), message('不接受'), message('如果能修好，全部接受'),
    message('全部接受，前提是能回滚'), message('全部接受，但要先通过测试'), message('J10：\n全部接受'),
    message('全部接受\n取消确认'), message('别的任务全部接受'), message('继续'),
    message(text, finished - 1), message(text, finished + 1, 'user-question-reply'), derived,
    { ...message(text), type: 'assistant/message' }, ...['codex-conductor', 'codex-conductor-auto-resume', 'other-plugin'].map(via => {
      const event = message(text);
      event.data.source.via = via;
      return event;
    })]) {
    await assert.rejects(submit([reply], undefined, '用户已确认', source, {
      criteria: source.context.acceptance.map((_, i) => ({ index: i + 1, status: 'not_met', evidence: 'checked', accepted: '用户已确认' })),
    }), /第 1 条为 not_met/);
  }
  source.verification = { time: finished + 2, blockers: [{ id: 'choice' }] };
  await assert.rejects(submit([message(text)]), /需要依据/);
  assert.equal(writes.length, 0);
});

test('natural confirmation: an earlier decision cannot follow changed criteria or a rerun', async context => {
  const { source, submit } = ruleEngine(context);
  const log = [message('这五条都接受')];
  await submit(log);
  source.context.acceptance[0] = source.structured.criteria[0].criterion = '新增要求';
  await assert.rejects(submit(log), /需要依据/);
  await submit([message('这五条都接受', finished + 2)]);
  source.attempt = 2;
  await assert.rejects(submit([message('这五条都接受', finished + 2)]), /需要依据/);
  source.finished_at = finished + 3;
  const old = [message('这五条都接受', finished + 2)];
  await assert.rejects(submit(old), /需要依据/);
  source.job_id = 'J2';
  source.parent_job_id = 'J1';
  await assert.rejects(submit(old), /需要依据/);
});

test('natural confirmation: criteria, report rows, reported deviations and scope need separate consent', async context => {
  const { source, submit, writes } = fixture(context);
  source.structured.criteria.push({ criterion: '额外检查', status: 'not_met', evidence: '缺失' });
  source.structured.deviations.push('更改日期');
  source.out_of_scope = ['other.txt'];
  const extra = { report_rows: [{ row: 3, status: 'not_met', evidence: '缺失' }],
    accepted_deviations: ['reported', 'scope'].map(kind => ({ kind, index: 1, evidence: '用户已确认' })) };
  const run = text => submit([message(text)], undefined, '', source, extra);
  await assert.rejects(run('全部接受'), /报告第 3 行.*需要依据/);
  const rows = '全部接受\n接受报告第 3 行未满足';
  await assert.rejects(run(rows), /原会话尚未收到/);
  await assert.rejects(run(`${rows}\n接受偏差第 1 条`), /原会话尚未收到/);
  await run(`${rows}\n接受偏差第 1 条\n接受越界第 1 条`);
  assert.equal(writes.length, 1);
});

test('A2 accepting a gap is not evidence it was met, even with planner authority', async context => {
  const { submit } = fixture(context, { plannerAnswers: true });
  await assert.rejects(submit([message('确认接受 J1 第 1 条未满足')], 'verified'), /第 1 条为 not_met.*没有独立依据/);
  await assert.rejects(submit([message('关闭核验')]), /接受它未满足需要依据/);
  await assert.rejects(submit([message('确认 J1 第 2 条已满足')], 'verified'),
    error => /第 1 条为 not_met/.test(error.message) && !/第 2 条为 not_met/.test(error.message));
});

test('A2 planner rulings stay separate from user consent and cannot clear strict not_met', async context => {
  const { source, submit, read } = fixture(context, { ownerDecisions: 'planner' });
  source.structured.blockers.push({ id: 'conflict', kind: 'task_conflict', message: 'fixture', question: 'choice', resolution: '' });
  source.structured.criteria[1].status = 'blocked';
  const decide = reply => submit([message(reply)], 'accepted_deviations', 'planner resolved conflict');
  await assert.rejects(decide('进度如何？'), /第 1 条为 not_met/);
  await decide('确认接受 J1 第 1 条未满足');
  assert.deepEqual(read('accepted-open').items.map(item => [item.support, item.decided_by]), [[['user'], 'user'], [['planner_ruling'], 'planner']]);
});

test('A2 a report row cannot confirm the same numbered criterion', () => {
  const gap = { status: 'not_met', evidence: 'fixture' };
  const source = { job_id: 'J1', openLevel: 'strict', context: { acceptance: ['first'] },
    structured: { criteria: [{ ...gap, criterion: 'extra' }, { ...gap, criterion: 'first' }] } };
  const review = { status: 'accepted_deviations', criteria: [{ ...gap, index: 1 }], report_rows: [{ ...gap, row: 1 }] };
  const prepared = prepareReview(review, source, 'J1 同意报告第 1 行未满足');
  assert.equal(prepared.openUnsupported, 1);
  assert.deepEqual(prepared.acceptedOpen.map(item => [item.key, item.support]), [['1', []], ['row1', ['user']]]);
});

test('A2 parked reviews keep only actual evidence for the approved item', async context => {
  const { submit, jobs, read } = fixture(context, { plannerAnswers: true });
  jobs.push({ job_id: 'V1', execution_status: 'running', status: 'running', context: { owner: 'S1', verification_of: 'J1' } });
  assert.equal((await submit([message('J1 只同意第 1 条')])).status, 'parked');
  assert.deepEqual(read('parked-reviews')[0].park_support, { 1: ['user'] });
});

test('A2 disabling evidence checks does not replace the confirmation gate', async context => {
  const { submit } = fixture(context, { acceptOpenEvidence: 'off' });
  await assert.rejects(submit([message('进度如何？')]), /尚未收到作业结束后的用户确认/);
});

test('A4 pausing verification removes disabled review suggestions without lowering evidence requirements', async context => {
  for (const verifyPaused of [true, false]) {
    const { source, submit, writes } = fixture(context, { verifyPaused });
    source.structured.criteria[0].status = 'blocked';
    for (const status of ['verified', 'accepted_deviations']) {
      await assert.rejects(submit([], status), error => {
        assert.match(error.message, status === 'verified' ? /第 1 条为 blocked.*没有独立依据/ : /第 2 条为 not_met.*需要依据/);
        assert.match(error.message, /needs_changes/);
        assert.equal(disabled.test(error.message), !verifyPaused);
        return true;
      });
    }
    assert.equal(writes.length, 0);
  }
});

test('A4 pending closeout and downstream notices only offer available actions', () => {
  const pending = { unreviewed: ['J1', 'J2'], needsChanges: ['J3'], stale: [{ job_id: 'J4', upstream: ['J3'] }] };
  for (const verifyPaused of [true, false]) {
    const refusal = closeoutRefusal('codex_run', pending, { verifyPaused, withoutProduct: ['J2'] });
    const advice = downstreamAdvice('J3', [{ job_id: 'J4' }], [], { verifyPaused });
    for (const text of [refusal, advice]) {
      assert.equal(disabled.test(text), !verifyPaused);
      assert.match(text, /codex_continue/);
      assert.match(text, /upstream:/);
    }
  }
});
