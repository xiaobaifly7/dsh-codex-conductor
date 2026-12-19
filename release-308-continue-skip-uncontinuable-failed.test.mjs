// node --test --test-timeout=60000 release-308-continue-skip-uncontinuable-failed.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';

function makeHarness(t, { jobsById = {}, childrenByParent = {}, allJobs = [], startId = 'RETRY-NEW' } = {}) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-r308-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const tools = new Map();
  const starts = [];
  const ctx = {
    get: () => undefined,
    on: () => () => {},
    effect: () => {},
    tools: {
      register: (def) => tools.set(def.name, def),
      guard: () => {},
      get: (name) => tools.get(name),
    },
    logger: { info() {}, warn() {}, error() {} },
  };
  const runner = async (_config, argv, options) => {
    const cmd = argv[0];
    if (cmd === 'status') {
      const id = argv[1];
      return structuredClone(jobsById[id] ?? { job_id: id, status: 'failed', error_kind: 'unknown_job' });
    }
    if (cmd === 'list') {
      const pi = argv.indexOf('--parent-job');
      if (pi !== -1) {
        const pid = argv[pi + 1];
        const list = childrenByParent[pid] ?? [];
        return { jobs: structuredClone(list), total: list.length, next_offset: null };
      }
      return { jobs: structuredClone(allJobs), total: allJobs.length, next_offset: null };
    }
    if (cmd === 'start') {
      starts.push({ argv, stdin: options?.stdin ? JSON.parse(options.stdin) : null });
      return { job_id: startId, status: 'running', execution_status: 'running' };
    }
    return { jobs: [], total: 0, next_offset: null };
  };
  apply(ctx, {
    workspaces: ['/work/proj'],
    stateDir,
    autoVerify: 'off',
    verifyPaused: true,
    closeoutGuard: true,
    autoResume: { enabled: false },
    allowHostAccess: true,
    defaultHostAccess: true,
  }, runner);
  const exec = {
    agent: {
      id: 'S1',
      session: { id: 'S1', header: { id: 'S1', cwd: '/work/proj' }, log: [] },
    },
  };
  return { tools, starts, exec };
}

function makeParentJob(overrides = {}) {
  const now = Math.floor(Date.now() / 1000) + 60;
  return {
    job_id: 'PARENT-1',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_attention',
    verification_status: 'needs_changes',
    verification: { status: 'needs_changes', time: now + 20 },
    cwd: '/work/proj',
    sandbox: 'danger-full-access',
    scope: ['doc/out.md'],
    started_at: now,
    finished_at: now + 10,
    structured: {
      summary: '第 1 轮因环境占用部分受阻',
      criteria: [
        { criterion: '报告已落盘', status: 'met', evidence: 'ok' },
        { criterion: '完成客机实测', status: 'blocked', evidence: 'console occupied' },
      ],
      files_changed: ['doc/out.md'],
      deviations: [],
      unresolved: [],
      blockers: [{ id: 'console-busy', kind: 'environment', message: 'busy', question: '', resolution: 'retry later' }],
    },
    context: {
      owner: 'S1',
      task: '修复客机动态缩放并实测前后分辨率数值与剪贴板',
      acceptance: ['报告已落盘', '完成客机实测'],
      write: true,
    },
    ...overrides,
  };
}

function makeFailedChild(parent, overrides = {}) {
  return {
    job_id: 'CHILD-FAIL',
    parent_job_id: parent.job_id,
    status: 'failed',
    execution_status: 'failed',
    report_status: 'missing',
    review_status: 'needs_attention',
    verification_status: 'unreviewed',
    error_kind: 'transient',
    error: 'invalid model selection: model not recognized',
    commands_run: 74,
    cwd: parent.cwd,
    sandbox: parent.sandbox,
    scope: parent.scope,
    started_at: parent.started_at + 30,
    finished_at: parent.started_at + 60,
    context: {
      ...parent.context,
      continuation: { parent_job_id: parent.job_id, answers: [], resolution: 'console free' },
    },
    ...overrides,
  };
}

test('codex_continue skips uncontinuable failed child (missing report, non-infra) to break 4-way deadlock, and reuses subsequent live retry', async (t) => {
  const parent = makeParentJob();
  const failedChild = makeFailedChild(parent);
  const childrenByParent = { [parent.job_id]: [failedChild] };
  const jobsById = { [parent.job_id]: parent, [failedChild.job_id]: failedChild };
  const h = makeHarness(t, { jobsById, childrenByParent, startId: 'RETRY-2' });

  // 1) Calling codex_continue on the dead failed child points cleanly back to parent.
  await assert.rejects(
    h.tools.get('codex_continue').execute({ job_id: failedChild.job_id, resolution: '重试', wait_seconds: 0 }, h.exec),
    /报告缺失（不可直接续接）。对上一轮 PARENT-1 调 codex_continue 重新续接（插件会自动跳过失败轮 CHILD-FAIL）/,
  );

  // 2) Calling codex_continue on parent skips CHILD-FAIL and dispatches RETRY-2.
  const started = await h.tools.get('codex_continue').execute({
    job_id: parent.job_id,
    resolution: '环境已恢复，重新执行受阻实测项',
    wait_seconds: 0,
  }, h.exec);
  assert.equal(started.job_id, 'RETRY-2');
  assert.ok(!started.reused_existing_child);
  assert.equal(h.starts.length, 1);

  // 3) Once RETRY-2 exists under parent (even if listed after CHILD-FAIL), codex_continue(parent) reuses RETRY-2.
  const liveRetry = {
    ...failedChild,
    job_id: 'RETRY-2',
    status: 'running',
    execution_status: 'running',
    report_status: 'pending',
    error_kind: undefined,
  };
  jobsById['RETRY-2'] = liveRetry;
  childrenByParent[parent.job_id] = [failedChild, liveRetry];

  const reused = await h.tools.get('codex_continue').execute({
    job_id: parent.job_id,
    resolution: '再点一次',
    wait_seconds: 0,
  }, h.exec);
  assert.equal(reused.job_id, 'RETRY-2');
  assert.equal(reused.reused_existing_child, true);
  assert.equal(h.starts.length, 1, 'must NOT dispatch duplicate retry when a live retry exists');
});

test('codex_continue still reuses model_refused, executor_lost, valid-report failed children, and takeovers under skipped failed children', async (t) => {
  for (const [label, patch] of [
    ['model_refused', { error_kind: 'model_refused', report_status: 'missing' }],
    ['executor_lost', { error_kind: 'executor_lost', report_status: 'missing', thread_id: 'T-1' }],
    ['valid_report_failed', { error_kind: 'incomplete', report_status: 'valid', structured: makeParentJob().structured }],
  ]) {
    const parent = makeParentJob();
    const child = makeFailedChild(parent, patch);
    const h = makeHarness(t, {
      jobsById: { [parent.job_id]: parent, [child.job_id]: child },
      childrenByParent: { [parent.job_id]: [child] },
    });
    const res = await h.tools.get('codex_continue').execute({
      job_id: parent.job_id,
      resolution: '尝试',
      wait_seconds: 0,
    }, h.exec);
    assert.equal(res.reused_existing_child, true, `${label} must be reused, not skipped`);
    assert.equal(res.job_id, child.job_id, label);
    assert.equal(h.starts.length, 0, label);
  }

  // Takeover job under an uncontinuable failed child must still be reused.
  const parent = makeParentJob();
  const failedChild = makeFailedChild(parent);
  const takeover = {
    ...failedChild,
    job_id: 'TAKEOVER-1',
    parent_job_id: failedChild.job_id,
    status: 'running',
    execution_status: 'running',
    report_status: 'pending',
    error_kind: undefined,
  };
  const h = makeHarness(t, {
    jobsById: { [parent.job_id]: parent, [failedChild.job_id]: failedChild, [takeover.job_id]: takeover },
    childrenByParent: { [parent.job_id]: [failedChild], [failedChild.job_id]: [takeover] },
  });
  const res = await h.tools.get('codex_continue').execute({
    job_id: parent.job_id,
    resolution: '尝试',
    wait_seconds: 0,
  }, h.exec);
  assert.equal(res.reused_existing_child, true);
  assert.equal(res.job_id, 'TAKEOVER-1');
  assert.equal(h.starts.length, 0);
});

test('closeoutRefusal on codex_run directs continuation to original needs_changes parent when latest child is uncontinuable failed', async (t) => {
  const parent = makeParentJob();
  const failedChild = makeFailedChild(parent);
  const h = makeHarness(t, {
    jobsById: { [parent.job_id]: parent, [failedChild.job_id]: failedChild },
    allJobs: [parent, failedChild],
  });
  await assert.rejects(
    h.tools.get('codex_run').execute({
      task: '执行一项新的独立排查任务并输出报告',
      acceptance: ['输出完整排查报告'],
      cwd: '/work/proj',
      write: false,
      wait_seconds: 0,
    }, h.exec),
    (err) => {
      assert.match(err.message, /CHILD-FAIL 当前状态为 failed（报告缺失，不可直接续接/);
      assert.match(err.message, /继续返工请对原 needs_changes 任务 PARENT-1 调 codex_continue（插件会自动跳过失败轮 CHILD-FAIL）/);
      return true;
    },
  );
});

test('closeoutRefusal note targets completed needs_changes parent instead of an uncontinuable failed sibling marked needs_changes', async (t) => {
  const parent = makeParentJob();
  const failedSibling = makeFailedChild(parent, {
    verification_status: 'needs_changes',
    verification: { status: 'needs_changes', time: parent.started_at + 70 },
  });
  const cancelledRetry = {
    ...makeFailedChild(parent),
    job_id: 'RETRY-CANCEL',
    status: 'cancelled',
    execution_status: 'cancelled',
    report_status: 'missing',
    error_kind: undefined,
    started_at: parent.started_at + 80,
    finished_at: parent.started_at + 90,
  };
  const h = makeHarness(t, {
    jobsById: {
      [parent.job_id]: parent,
      [failedSibling.job_id]: failedSibling,
      [cancelledRetry.job_id]: cancelledRetry,
    },
    allJobs: [parent, failedSibling, cancelledRetry],
  });
  await assert.rejects(
    h.tools.get('codex_run').execute({
      task: '执行一项新的独立排查任务并输出报告',
      acceptance: ['输出完整排查报告'],
      cwd: '/work/proj',
      write: false,
      wait_seconds: 0,
    }, h.exec),
    (err) => {
      assert.match(err.message, /RETRY-CANCEL 当前状态为 cancelled（非 completed）/);
      assert.match(err.message, /若要放弃返工直接结案，请对原 needs_changes 任务 PARENT-1 调 codex_review/);
      assert.doesNotMatch(err.message, /请对原 needs_changes 任务 CHILD-FAIL 调 codex_review/);
      return true;
    },
  );
});
