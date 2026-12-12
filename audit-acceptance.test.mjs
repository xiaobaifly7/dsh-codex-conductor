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

function fixture(context, config = {}) {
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
  apply({ tools: { register(tool) { tools[tool.name] = tool; }, guard() {} }, on() {}, get() {}, logger: { warn() {}, info() {} } },
    { stateDir, autoVerify: 'off', verificationReuse: false, ...config }, async (_config, argv, options) => {
      if (argv[0] === 'status') return structuredClone(argv[1] === source.job_id ? source : jobs.find(job => job.job_id === argv[1]));
      if (argv[0] === 'list') return { jobs, total: jobs.length };
      if (argv[0] !== 'review') throw new Error(`Unexpected ${argv[0]}`);
      const review = JSON.parse(options.stdin);
      writes.push(review);
      return { ...source, verification_status: review.status, verification: { ...review, time: finished + 10 } };
    });
  const submit = (log, status = 'accepted_deviations', notes = '') => tools.codex_review.execute({ job_id: source.job_id, status, notes,
    criteria: acceptance.map((_, offset) => ({ index: offset + 1, evidence: 'checked',
      status: status === 'verified' ? 'met' : source.structured.criteria[offset].status })) },
  { agent: { id: 'S1', session: { header: { cwd: stateDir }, log } } });
  const read = name => JSON.parse(readFileSync(path.join(stateDir, `${name}.json`), 'utf8'));
  return { source, submit, writes, jobs, read };
}

test('A2 only a real post-job decision for this job and item can support accepting a gap', async context => {
  const { submit, writes, read } = fixture(context);
  const first = '确认接受 J1 第 1 条未满足';
  const second = '确认接受 J1 第 2 条未满足';
  for (const reply of [message('继续处理'), message('取消确认'), message('进度如何？'), message('关闭核验'),
    message('确认接受这几项'), message('接受 J10 第 1 条未满足'), message('不接受 J1 第 1 条未满足'),
    message('接受 J1 第 1 条未满足？'), message(`${first}\n取消确认`), message(first, finished), message(first, finished + 1, 'user-question-reply')]) {
    await assert.rejects(submit([reply]), error => /第 1 条为 not_met/.test(error.message) && /第 2 条为 not_met/.test(error.message));
  }
  await assert.rejects(submit([message(first)]), error => !/第 1 条为 not_met/.test(error.message) && /第 2 条为 not_met/.test(error.message));
  assert.equal(writes.length, 0);
  await submit([message(`${first}\n${second}`)]);
  assert.deepEqual(read('accepted-open').items.map(item => [item.index, item.status, item.support, item.decided_by]),
    [[1, 'not_met', ['user'], 'user'], [2, 'not_met', ['user'], 'user']]);
  assert.deepEqual(writes[0].criteria.map(item => item.status), ['not_met', 'not_met']);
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
