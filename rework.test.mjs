import test from 'node:test';
import assert from 'node:assert/strict';
import { settings } from './settings.mjs';
import * as workflow from './workflow.mjs';

const job = (job_id, started_at, fields = {}) => ({
  job_id, started_at, finished_at: started_at + 1, execution_status: 'completed', ...fields,
});
const check = (id, started_at, not_met = 1) => job(`check-${started_at}`, started_at, {
  context: { verification_of: id }, criteria_counts: { not_met }, report_status: 'valid',
});
const needsChanges = time => ({ verification_status: 'needs_changes', verification: { time } });

test('maxReworkRounds defaults to three and accepts only positive safe integers', () => {
  assert.equal(settings({}).maxReworkRounds, 3);
  assert.equal(settings({ maxReworkRounds: 2 }).maxReworkRounds, 2);
  for (const maxReworkRounds of [0, -1, 1.5, null, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(settings({ maxReworkRounds }).maxReworkRounds, 3);
  }
});

test('reworkRounds counts failed checks and needs_changes through continuation, supersession and planner delivery', () => {
  const source = job('patch', 40, { context: { planner_parent_job_id: 'replace' } });
  const jobs = [
    source, job('replace', 30, { context: { supersedes_job_id: 'second' }, ...needsChanges(32) }),
    job('second', 20, { parent_job_id: 'first', ...needsChanges(24) }),
    job('first', 10), check('first', 12), check('second', 22),
    job('other', 13, { ...needsChanges(15) }), job('unrelated', 19, { parent_job_id: 'other' }),
  ];
  assert.deepEqual(workflow.reworkRounds(source, jobs), { rounds: 3, total: 3 });
});

test('reworkRounds skips zero-attempt failures and counts their first actual replacement once', () => {
  for (const error_kind of ['lock_timeout', 'worker_start_failed']) {
    const chain = [job('R0', 10, needsChanges(12)), job('R1', 20, { parent_job_id: 'R0', ...needsChanges(22) }),
      job('R2', 30, { parent_job_id: 'R1', ...needsChanges(32) }),
      job('R3', 40, { parent_job_id: 'R2', execution_status: 'failed', error_kind, attempts: 0 })];
    assert.deepEqual(workflow.reworkRounds(chain.at(-1), chain), { rounds: 2, total: 2 });
    chain.push(job('R4', 50, { context: { supersedes_job_id: 'R3' }, attempts: 1 }));
    assert.deepEqual(workflow.reworkRounds(chain.at(-1), chain), { rounds: 3, total: 3 });
  }
});

test('reworkRounds treats the latest check before dispatch as decisive and skips fallback and speculative work', () => {
  const root = job('root', 1, { thread_id: 'thread' });
  const source = job('last', 30, { context: { continuation: { parent_job_id: 'fallback' } } });
  const jobs = [
    root, check('root', 3), check('root', 5, 0), check('root', 11),
    job('next', 10, { thread_id: 'thread', ...needsChanges(13) }),
    job('side', 15, { parent_job_id: 'next', context: { speculative_on: ['next'] } }),
    job('lost', 20, { thread_id: 'thread', execution_status: 'failed', infra_failure: true }),
    job('fallback', 22, { parent_job_id: 'lost', context: { fallback_of: 'lost' } }),
    check('fallback', 24), source,
  ];
  assert.deepEqual(workflow.reworkRounds(source, jobs), { rounds: 2, total: 2 });
});

test('reworkRounds reads minor_count from runner history and ignores reviews made after dispatch', () => {
  const source = job('c', 30, { parent_job_id: 'b' });
  const jobs = [
    job('a', 10, needsChanges(21)), { ...check('a', 12), minor_count: 1 },
    job('b', 20, { parent_job_id: 'a' }), { ...check('b', 22, 2), minor_count: 1 }, source,
  ];
  assert.deepEqual(workflow.reworkRounds(source, jobs), { rounds: 1, total: 1 });
  jobs[0].review_timeline = [{ status: 'needs_changes', time: 14 }, { status: 'verified', time: 21 }];
  jobs[0].verification_status = 'verified';
  assert.deepEqual(workflow.reworkRounds(source, jobs), { rounds: 2, total: 2 });
});

test('reworkRounds excludes owner-requested new work and spends each renewed allowance once', () => {
  const jobs = [job('a', 10, needsChanges(12)), job('b', 20, { parent_job_id: 'a', ...needsChanges(22) }),
    job('c', 30, { parent_job_id: 'b', ...needsChanges(32) }), job('d', 40, { parent_job_id: 'c' }), check('d', 42)];
  const requests = [15_000];
  assert.deepEqual(workflow.reworkRounds(jobs[3], jobs, requests, 2), { rounds: 2, total: 2 });
  requests.push(45_000);
  assert.deepEqual(workflow.reworkRounds(jobs[3], jobs, requests, 2), { rounds: 0, total: 2 });
  jobs.push(job('e', 50, { parent_job_id: 'd', ...needsChanges(52) }), job('f', 60, { parent_job_id: 'e' }));
  assert.deepEqual(workflow.reworkRounds(jobs.at(-1), jobs, requests, 2), { rounds: 1, total: 3 });
});
