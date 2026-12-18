import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { downstreamAdvice } from './closeout.mjs';
import { apply } from './index.mjs';

test('0.9.299: downstreamAdvice directs codex_continue to reworkId while preserving root upstream note', () => {
  const concurrent = [{ job_id: 'B', execution_status: 'completed' }];
  const same = downstreamAdvice('A1', [], concurrent, { verifyPaused: true });
  assert.match(same, /先用 codex_continue 返工 A1；/);
  assert.match(same, /upstream:A1: 理由/);

  const paused = downstreamAdvice('A1', [], concurrent, { verifyPaused: true, reworkId: 'A3' });
  assert.match(paused, /A1 还没验收时派出（不分目录）、可能读过它产物的任务：B（已结束）。/);
  assert.match(paused, /先用 codex_continue 返工 A3（A1 的最新轮次）；/);
  assert.doesNotMatch(paused, /先用 codex_continue 返工 A1；/);
  assert.match(paused, /upstream:A1: 理由/);

  const activeVerify = downstreamAdvice('A1', [{ job_id: 'C', execution_status: 'running' }], [], {
    verifyPaused: false,
    reworkId: 'A3',
  });
  assert.match(activeVerify, /先用 codex_continue 返工 A3（A1 的最新轮次）；/);
  assert.match(activeVerify, /A3 返工并通过核验后，这些任务要重新 codex_verify 并记 codex_review/);
  assert.match(activeVerify, /upstream:A1: 理由/);
});

test('0.9.299: codex_review(needs_changes) on continuation round points downstream rework advice to latest non-infra round', async (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-299-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const owner = 'session-782002f8';
  const jobs = [
    {
      job_id: 'A1',
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'unreviewed',
      review_status: 'needs_attention',
      report_status: 'valid',
      started_at: 1000,
      finished_at: 1100,
      conversation_id: 'conv-1',
      context: { owner, write: true, acceptance: ['c1'] },
      structured: { criteria: [{ index: 1, status: 'blocked', evidence: 'blocked' }] },
    },
    {
      job_id: 'B',
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'report_accepted',
      review_status: 'ok',
      report_status: 'valid',
      started_at: 1020,
      finished_at: 1150,
      conversation_id: 'conv-b',
      context: { owner, write: true, concurrent_with: ['A1'], acceptance: ['b1'] },
      structured: { criteria: [{ index: 1, status: 'met', evidence: 'ok' }] },
    },
    {
      job_id: 'A2',
      parent_job_id: 'A1',
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'needs_changes',
      review_status: 'needs_attention',
      report_status: 'valid',
      started_at: 1200,
      finished_at: 1300,
      conversation_id: 'conv-2',
      context: { owner, write: true, continuation: { parent_job_id: 'A1' }, acceptance: ['c1'] },
      structured: { criteria: [{ index: 1, status: 'blocked', evidence: 'still blocked' }] },
    },
    {
      job_id: 'A3',
      parent_job_id: 'A2',
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'unreviewed',
      review_status: 'needs_attention',
      report_status: 'valid',
      started_at: 1400,
      finished_at: 1500,
      conversation_id: 'conv-3',
      context: { owner, write: true, continuation: { parent_job_id: 'A2' }, acceptance: ['c1'] },
      structured: { criteria: [{ index: 1, status: 'blocked', evidence: 'tunnel down' }] },
    },
    {
      job_id: 'A4',
      parent_job_id: 'A3',
      status: 'failed',
      execution_status: 'failed',
      infra_failure: true,
      verification_status: 'unreviewed',
      started_at: 1550,
      finished_at: 1560,
      conversation_id: 'conv-4',
      context: { owner, write: true, continuation: { parent_job_id: 'A3' }, acceptance: ['c1'] },
    },
  ];

  const tools = new Map();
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

  apply(ctx, { stateDir, verifyPaused: true, closeoutGuard: true }, async (_config, argv, options) => {
    const cmd = argv[0];
    if (cmd === 'list') return { total: jobs.length, next_offset: null, jobs: structuredClone(jobs) };
    if (cmd === 'status') {
      const id = argv[1];
      return structuredClone(jobs.find((j) => j.job_id === id));
    }
    if (cmd === 'review') {
      const id = argv[1];
      const review = options?.stdin ? JSON.parse(options.stdin) : { status: 'needs_changes' };
      const job = jobs.find((j) => j.job_id === id);
      if (job) {
        job.verification_status = review.status;
        job.verification = { ...review, time: 1600 };
      }
      return structuredClone({ ...job, appended: true });
    }
    throw new Error(`unexpected runner cmd: ${cmd}`);
  });

  const reviewTool = tools.get('codex_review');
  assert.ok(reviewTool);
  const res = await reviewTool.execute({
    job_id: 'A3',
    status: 'needs_changes',
    criteria: [{ index: 1, status: 'blocked', evidence: 'remote tunnel still down' }],
  }, { agent: { id: owner } });

  const text = typeof res === 'string' ? res : JSON.stringify(res);
  assert.match(text, /A1 还没验收时派出（不分目录）、可能读过它产物的任务：B（已结束）。/);
  assert.match(text, /先用 codex_continue 返工 A3（A1 的最新轮次）；/);
  assert.doesNotMatch(text, /先用 codex_continue 返工 A1；/);
  assert.match(text, /upstream:A1: 理由/);
});
