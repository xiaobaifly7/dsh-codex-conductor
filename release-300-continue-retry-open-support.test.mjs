import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';

function makeHarness(t, jobs, config = {}) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-300-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const tools = new Map();
  const writes = [];
  const ctx = {
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard: () => () => {},
    },
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => d?.(); },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: () => undefined,
  };
  apply(ctx, {
    stateDir,
    verifyPaused: true,
    acceptOpenEvidence: 'strict',
    closeoutEvidence: 'independent',
    ownerDecisions: 'planner',
    plannerAnswers: true,
    ...config,
  }, async (_config, argv, options) => {
    const cmd = argv[0];
    if (cmd === 'list') {
      return { total: jobs.length, next_offset: null, jobs: structuredClone(jobs) };
    }
    if (cmd === 'status') {
      const id = argv[1];
      return structuredClone(jobs.find((j) => j.job_id === id));
    }
    if (cmd === 'review') {
      const id = argv[1];
      const review = options?.stdin ? JSON.parse(options.stdin) : {};
      writes.push({ id, review });
      const job = jobs.find((j) => j.job_id === id);
      if (job) {
        job.verification_status = review.status;
        job.verification = { ...review, time: (job.finished_at ?? 1000) + 10 };
      }
      return structuredClone({ ...job, appended: true });
    }
    throw new Error(`unexpected runner cmd: ${cmd}`);
  });
  return {
    stateDir,
    reviewTool: tools.get('codex_review'),
    writes,
    readLedger: () => JSON.parse(readFileSync(path.join(stateDir, 'accepted-open.json'), 'utf8')),
  };
}

const owner = 'session-782002f8';
const nowSec = Math.floor(Date.now() / 1000) + 60;
const acceptance = [
  '报告落盘，五节齐全，格式合规。',
  'Windows 侧实测 127.0.0.1:8888 能拿到 HTTP 200。',
];

function makeJob(id, overrides = {}) {
  const c2Status = overrides.c2Status ?? 'blocked';
  const parent = overrides.parent_job_id ?? null;
  const started = nowSec + (overrides.offset ?? 0);
  const finished = started + (overrides.duration ?? 100);
  return {
    job_id: id,
    ...(parent ? { parent_job_id: parent } : {}),
    status: overrides.status ?? 'completed',
    execution_status: overrides.execution_status ?? overrides.status ?? 'completed',
    ...(overrides.error_kind ? { error_kind: overrides.error_kind } : {}),
    ...(overrides.infra_failure ? { infra_failure: true } : {}),
    verification_status: overrides.verification_status ?? 'unreviewed',
    review_status: 'needs_attention',
    report_status: overrides.report_status ?? 'valid',
    started_at: started,
    finished_at: finished,
    context: {
      owner,
      write: true,
      acceptance,
      ...(parent ? { continuation: { parent_job_id: parent, answers: [], resolution: '再试一次第 2 条' } } : {}),
    },
    structured: overrides.structured ?? {
      summary: 'checked',
      files_changed: ['report.md'],
      deviations: [],
      unresolved: [],
      blockers: [],
      criteria: [
        { criterion: acceptance[0], status: 'met', evidence: 'report written' },
        { criterion: acceptance[1], status: c2Status, evidence: 'tunnel 53389 unreachable' },
      ],
    },
  };
}

test('0.9.300: reviewing a completed codex_continue retry round credits completed ancestor for blocked item', async (t) => {
  const j1 = makeJob('J1', { offset: 0, c2Status: 'blocked' });
  const j2 = makeJob('J2', { parent_job_id: 'J1', offset: 200, c2Status: 'blocked' });

  // 1) Round 1 alone without retry or user confirmation is still rejected and advises codex_continue
  const h1 = makeHarness(t, [structuredClone(j1)]);
  await assert.rejects(
    h1.reviewTool.execute({
      job_id: 'J1',
      status: 'accepted_deviations',
      criteria: [
        { index: 1, status: 'met', evidence: 'report verified' },
        { index: 2, status: 'blocked', evidence: '53389 unreachable', accepted: 'Windows offline' },
      ],
    }, { agent: { id: owner } }),
    /codex_continue J1 再试一次这一条/,
  );

  // 2) After codex_continue produces completed J2 (still blocked on same criterion), reviewing J2 succeeds
  const h2 = makeHarness(t, [structuredClone(j1), structuredClone(j2)]);
  const res = await h2.reviewTool.execute({
    job_id: 'J2',
    status: 'accepted_deviations',
    criteria: [
      { index: 1, status: 'met', evidence: 'report verified' },
      { index: 2, status: 'blocked', evidence: '53389 still unreachable on retry', accepted: 'Windows offline after retry' },
    ],
  }, { agent: { id: owner } });
  assert.equal(res.verification_status, 'accepted_deviations');
  assert.equal(h2.writes.length, 1);
  const ledger = h2.readLedger();
  assert.ok(ledger.items.some((i) => i.job_id === 'J2' && i.support.includes('later_round')));
});

test('0.9.300: strict mode still rejects not_met even after codex_continue retry, and failed retry gets no ancestor credit', async (t) => {
  // 1) not_met under strict still requires verification or user confirmation
  const j1 = makeJob('J1', { offset: 0, c2Status: 'not_met' });
  const j2 = makeJob('J2', { parent_job_id: 'J1', offset: 200, c2Status: 'not_met' });
  const hStrict = makeHarness(t, [j1, j2]);
  await assert.rejects(
    hStrict.reviewTool.execute({
      job_id: 'J2',
      status: 'accepted_deviations',
      criteria: [
        { index: 1, status: 'met', evidence: 'report verified' },
        { index: 2, status: 'not_met', evidence: 'still failing', accepted: 'skip' },
      ],
    }, { agent: { id: owner } }),
    /接受它未满足需要依据/,
  );

  // 2) A failed child round (e.g. infra/refusal) does NOT inherit later_round credit from J1
  const j1b = makeJob('J1B', { offset: 0, c2Status: 'blocked' });
  const j2Failed = makeJob('J2F', {
    parent_job_id: 'J1B',
    offset: 200,
    duration: 10,
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'timeout',
    c2Status: 'blocked',
  });
  const hFailed = makeHarness(t, [j1b, j2Failed]);
  await assert.rejects(
    hFailed.reviewTool.execute({
      job_id: 'J2F',
      status: 'accepted_deviations',
      criteria: [
        { index: 1, status: 'met', evidence: 'report verified' },
        { index: 2, status: 'blocked', evidence: 'timed out', accepted: 'accept' },
      ],
    }, { agent: { id: owner } }),
    /接受它未满足需要依据/,
  );
});

test('0.9.300: multi-hop chain skips infra-failed intermediate round and finds earlier completed ancestor', async (t) => {
  const j1 = makeJob('J1', { offset: 0, c2Status: 'blocked' });
  const j2Infra = makeJob('J2', {
    parent_job_id: 'J1',
    offset: 150,
    duration: 10,
    status: 'failed',
    execution_status: 'failed',
    error_kind: 'usage_limit',
    infra_failure: true,
    c2Status: 'blocked',
  });
  const j3 = makeJob('J3', { parent_job_id: 'J2', offset: 200, c2Status: 'blocked' });
  const h = makeHarness(t, [j1, j2Infra, j3]);
  const res = await h.reviewTool.execute({
    job_id: 'J3',
    status: 'accepted_deviations',
    criteria: [
      { index: 1, status: 'met', evidence: 'report verified' },
      { index: 2, status: 'blocked', evidence: 'still blocked on J3', accepted: 'confirmed across rounds' },
    ],
  }, { agent: { id: owner } });
  assert.equal(res.verification_status, 'accepted_deviations');
});
