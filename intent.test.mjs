import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  indexSessionUtterances,
  readSessionUtterances,
  validateQuoteAgainstUtterance,
  validateIntentTag,
  createIntentStore,
  createAutoResolveStore,
  computeIntentState,
  computeAllIntentStates,
  buildSessionIntents,
  listRunnerJobs,
  listSessionJobsAll,
  intentEchoLine,
} from './intent.mjs';
import { createAliases, handOver } from './handover.mjs';

test('P1 overview shares one runner query across 3247 jobs and follows larger histories', async () => {
  for (const size of [3247, 5001]) {
    const calls = [];
    const jobs = Array.from({ length: size }, (_, index) => ({ job_id: String(index) }));
    const result = await listSessionJobsAll({ list: async ({ owner, also_owners, limit, offset }) => {
      assert.equal(owner, 'session-a');
      assert.deepEqual(also_owners, ['session-b']);
      calls.push(offset);
      return { jobs: jobs.slice(offset, offset + limit), eof: offset + limit >= size, next_offset: offset + limit };
    } }, 'session-a', ['session-b'], undefined, true);
    assert.deepEqual(calls, size > 5000 ? [0, 5000] : [0]);
    assert.equal(result.length, size);
  }
});

test('P1/R3 concurrent insert cannot turn a failed intent into done', async context => {
  const root = makeTempDir();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const intentStore = createIntentStore(root);
  intentStore.open('owner', { utterance: { u: 1, text: 'fixture' } });
  const jobs = Array.from({ length: 5001 }, (_, index) => ({
    job_id: `job-${index}`, status: 'completed', verification_status: 'verified',
    context: { owner: 'owner', intent_id: 'I1', write: true },
  }));
  const conductor = { async list({ offset, limit }) {
    const total = jobs.length;
    const page = { jobs: jobs.slice(offset, offset + limit), offset, total, next_offset: offset + limit, eof: offset + limit >= total };
    if (!offset && total === 5001) jobs.unshift({ job_id: 'latest', status: 'failed', context: jobs[0].context });
    return page;
  } };
  const snapshot = () => buildSessionIntents({ stateDirectory: root, dshHome: root, sessionId: 'owner', intentStore, conductor });
  const moving = await snapshot();
  assert.equal(moving.intents[0].state, 'unknown');
  assert.equal(moving.runner_complete, false);
  const stable = await snapshot();
  assert.equal(stable.intents[0].state, 'blocked');
  assert.equal(stable.runner_complete, true);
});

test('P1/R3 duplicate IDs and changing totals each invalidate a page', async () => {
  for (const duplicate of [true, false]) {
    const list = async ({ offset }) => offset
      ? { jobs: [{ job_id: duplicate ? 'first' : 'second' }], total: 2, eof: true }
      : { jobs: [{ job_id: 'first' }], total: duplicate ? 2 : 3, eof: false, next_offset: 1 };
    const { jobs, complete } = await listRunnerJobs({ list }, {});
    assert.equal(complete, false);
    assert.equal(jobs.length, new Set(jobs.map(job => job.job_id)).size);
  }
});
import { createPurposeStore, createMergeHealthStore, buildWorkspaceOverview } from './purpose.mjs';
import { createPanelApi, PANEL_PATH } from './panel.mjs';
import { apply } from './index.mjs';

function makeTempDir(prefix = 'conductor-intent-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test('audit271: overview shares history without mixing owners', async (context) => {
  const stateDirectory = makeTempDir();
  context.after(() => rmSync(stateDirectory, { recursive: true, force: true }));
  const intentStore = createIntentStore(stateDirectory);
  const owners = ['session-first', 'session-second'];
  for (const owner of owners) intentStore.open(owner, { utterance: { u: 1, text: 'fixture' } });
  const history = path.join(stateDirectory, 'gemini-history.jsonl');
  writeFileSync(history, JSON.stringify({ session: owners[0], id: 'write', intent_id: 'I1', status: 'completed' }));
  let calls = 0, incomplete = false;
  const conductor = { async list(options) {
    if (options.status) return { jobs: [], eof: true };
    calls++;
    if (options.also_owners && incomplete) return { eof: false, jobs: [] };
    if (![options.owner, ...(options.also_owners ?? [])].includes(owners[1])) return { eof: true, jobs: [] };
    return { eof: true, jobs: [{ job_id: 'pending', status: 'running', context: { owner: owners[1], intent_id: 'I1', write: true } }] };
  } };
  for (const expectedCalls of [1, 3]) {
    const result = await buildWorkspaceOverview({ stateDirectory, intentStore, dshHome: stateDirectory, conductor });
    const states = Object.fromEntries(result.projects.flatMap(project =>
      project.conversations.map(row => [row.session_id, row.intents[0].state])));
    assert.equal(calls, expectedCalls);
    assert.deepEqual(states, { 'session-first': 'done', 'session-second': 'running' });
    incomplete = true;
    calls = 0;
  }
});

test('R3 incomplete runner history stays unconfirmed while complete empty and verified results remain distinct', async context => {
  const root = makeTempDir();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const intentStore = createIntentStore(root);
  intentStore.open('owner', { utterance: { u: 1, text: 'fixture' } });
  const job = { job_id: 'done', status: 'completed', verification_status: 'verified', context: { owner: 'owner', intent_id: 'I1' } };
  const options = { stateDirectory: root, dshHome: root, sessionId: 'owner', intentStore, includeJobIds: true };
  const snapshot = list => buildSessionIntents({ ...options, conductor: { list } });
  for (const list of [
    async () => { throw new Error('offline'); },
    async () => ({ status: 'failed', error_kind: 'bridge_error', jobs: [], eof: true }),
    async () => ({ eof: true }),
    async () => ({ jobs: [] }),
    async () => ({ jobs: [job], eof: false, next_offset: 0 }),
    async () => ({ jobs: [job], eof: true, total: 2 }),
    async () => ({ jobs: [{ ...job, execution_status: 'unknown' }], eof: true }),
    async () => ({ jobs: [{ ...job, context: { owner: 'foreign', intent_id: 'I1' } }], eof: true }),
    undefined,
  ]) {
    const result = await snapshot(list);
    assert.equal(result.intents[0].state, 'unknown');
    assert.equal(result.intents[0].state_label, '待确认');
    assert.match(result.intents[0].reason, /任务/);
    assert.equal(result.runner_complete, false);
  }
  const partial = await snapshot(async ({ offset }) => {
    if (offset) throw new Error('offline');
    return { jobs: [job], eof: false, next_offset: 1 };
  });
  assert.equal(partial.intents[0].state, 'unknown');
  assert.deepEqual(partial.job_ids_by_intent.I1, ['done']);
  const verifying = await snapshot(async () => ({ jobs: [{ ...job, verification_status: 'unreviewed' }] }));
  assert.equal(verifying.intents[0].state, 'verifying');
  assert.match(verifying.intents[0].state_label, /待确认/);
  assert.equal(verifying.runner_complete, false);
  const empty = await snapshot(async () => ({ jobs: [], eof: true }));
  assert.equal(empty.intents[0].state, 'queued');
  assert.equal(empty.runner_complete, true);
  assert.equal((await buildSessionIntents(options)).runner_complete, null);
  assert.equal((await snapshot(async () => ({ jobs: [job], eof: true }))).intents[0].state, 'done');
  assert.equal((await buildSessionIntents({ ...options, jobs: [] })).intents[0].state, 'queued');
});

test('R3 incomplete inherited runner lookup affects only the linked live intent', async context => {
  const root = makeTempDir();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const intentStore = createIntentStore(root);
  for (const index of [1, 2]) intentStore.open('source', { utterance: { u: index, text: `fixture ${index}` } });
  intentStore.inherit('source', 'child', {
    mode: 'derive', inheritedJobIds: ['original'], inheritedJobLinks: { original: 'I1' },
    snapshotById: { I1: { state: 'running' } },
  });
  for (const failed of ['source', 'ids', null]) {
    const result = await buildSessionIntents({
      sessionId: 'child', stateDirectory: root, dshHome: root, intentStore,
      conductor: { async list({ owner, job_ids }) {
        if (owner === failed || (job_ids && failed === 'ids')) throw new Error('offline');
        return { jobs: [], eof: true };
      } },
    });
    assert.deepEqual(result.intents.map(item => item.state), [failed ? 'unknown' : 'running', 'queued']);
  }
});

test('audit271: unreadable state cannot be replaced', (context) => {
  const directory = makeTempDir();
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const intents = createIntentStore(directory);
  const purposes = createPurposeStore(directory);
  const health = createMergeHealthStore(directory);
  const attempts = createAutoResolveStore(directory);
  for (const [store, save] of [
    [intents, () => intents.open('session-new', { utterance: { u: 'u1', text: 'fixture' } })],
    [purposes, () => purposes.set('session-new', { purpose: 'fixture' })],
    [health, () => health.recordConversationMerge('session-new', { repo: directory }, { status: 'blocked' })],
    [attempts, () => attempts.beginAttempt({ repo: directory, convBranch: 'conv/test', intentId: 'I1', jobId: 'job' })],
  ]) {
    for (const partial of ['{"session-old":{', '[]']) {
      writeFileSync(store.file, partial);
      assert.throws(save);
      assert.doesNotThrow(() => store.all());
      assert.equal(readFileSync(store.file, 'utf8'), partial);
    }
  }
});

function userEvent(text, opts = {}) {
  const source = Object.hasOwn(opts, 'source') ? opts.source : { kind: 'user' };
  const time = Object.hasOwn(opts, 'time') ? opts.time : Date.parse('2026-12-06T10:00:00Z');
  const { role } = opts;
  return {
    type: 'user/message',
    time,
    data: {
      ...(role !== undefined ? { role } : {}),
      ...(source !== undefined ? { source } : {}),
      content: [{ type: 'text', text }],
    },
  };
}

test('utterance index: only genuine human messages enter index with stable u1, u2 numbering; excludes machine/handover/derive/auto-continue', async () => {
  const events = [
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    userEvent('先把导出脚本跑通，顺便把按钮改大点', {
      source: { kind: 'user', rpcId: 'rpc-1', clientTimeZone: 'Asia/Shanghai', principal: { kind: 'owner' } },
      time: Date.parse('2026-12-06T10:00:00Z'),
    }),
    // Machine / non-human messages that MUST be excluded:
    userEvent('[codex-conductor 交接] 本会话接手工作', { source: { kind: 'user', rpcId: 'handover-abc' } }),
    userEvent('# 派生新目的：独立调查\n背景说明', { source: { kind: 'user', rpcId: 'derive-123' } }),
    userEvent('用户要求另开一个对话做：导出', { source: { kind: 'user', rpcId: 'derive-steer-456' } }),
    userEvent('# 派生新目的：无 rpcId 也要拦', { source: { kind: 'user' } }),
    userEvent('[codex-conductor] 插件提醒', { source: { kind: 'user' } }),
    userEvent('/loopx 这是会话交接后的续接', { source: { kind: 'user' } }),
    userEvent('Harness 已重启，接着上次中断的地方继续。', { source: { kind: 'user' } }),
    userEvent('自定义自动续跑文案', { source: { kind: 'user' } }),
    userEvent('继续。宿主在你上一轮运行期间重启了，请接着做', { source: { kind: 'user' } }),
    userEvent('Continue. The harness was restarted while your previous turn was running', { source: { kind: 'user' } }),
    userEvent('继续', { source: { kind: 'user' } }),
    userEvent('继续。', { source: { kind: 'user' } }),
    userEvent('continue', { source: { kind: 'user' } }),
    userEvent('（上一步工具返回为空）', { source: { kind: 'user' } }),
    userEvent('插件代发消息', { source: { kind: 'user', via: 'codex-conductor' } }),
    userEvent('未知扩展字段 fail-closed', { source: { kind: 'user', automatedBy: 'bot' } }),
    userEvent('无 source 消息', { source: undefined }),
    userEvent('子代理通知', { source: { kind: 'subagent-settled' } }),
    userEvent('后台任务通知', { source: { kind: 'tool-jobs', form: 'notice' } }),
    userEvent('自动代答', { source: { kind: 'user-question-reply' } }),
    userEvent('未知角色', { source: { kind: 'user' }, role: 'system' }),
    userEvent('非法 principal', { source: { kind: 'user', principal: { kind: 'bot' } } }),
    { type: 'assistant/message', time: 2000, data: { content: [{ type: 'text', text: '收到' }] } },
    // Second genuine human message (even starting with "继续" + real request must be kept)
    userEvent('继续把导出报错也修掉', {
      source: { kind: 'user', principal: { kind: 'share-viewer' } },
      time: Date.parse('2026-12-06T10:05:00Z'),
    }),
  ];

  const indexed = indexSessionUtterances(events, { autoMessage: '自定义自动续跑文案' });
  assert.equal(indexed.length, 2);
  assert.equal(indexed[0].u, 'u1');
  assert.equal(indexed[0].text, '先把导出脚本跑通，顺便把按钮改大点');
  assert.equal(indexed[1].u, 'u2');
  assert.equal(indexed[1].text, '继续把导出报错也修掉');

  // Adding a 3rd message preserves u1, u2 numbering stably
  const indexed2 = indexSessionUtterances([...events, userEvent('按钮先不要了')], { autoMessage: '自定义自动续跑文案' });
  assert.equal(indexed2.length, 3);
  assert.equal(indexed2[0].u, 'u1');
  assert.equal(indexed2[1].u, 'u2');
  assert.equal(indexed2[2].u, 'u3');
  assert.equal(indexed2[2].text, '按钮先不要了');

  // readSessionUtterances falls back to ctx.get('sessionQuery').readSession when exec.agent.session.log is absent
  let readCalledWith = null;
  const fallback = await readSessionUtterances({
    exec: { agent: { id: 'session-cold' } },
    ctx: {
      get: (name) => name === 'sessionQuery' ? {
        readSession: async (sid) => {
          readCalledWith = sid;
          return { events };
        },
      } : undefined,
    },
    autoMessage: '自定义自动续跑文案',
  });
  assert.equal(readCalledWith, 'session-cold');
  assert.equal(fallback.length, 2);
  assert.equal(fallback[1].u, 'u2');
});

test('quote substring validation (whitespace-normalized only) and tag ordered subsequence validation', () => {
  const utt = { u: 'u1', text: '顺便把  导出报错\n也修掉，再把按钮改大点', at: '2026-12-06T10:00:00.000Z' };

  // Omitted quote -> uses entire utterance
  assert.equal(validateQuoteAgainstUtterance(utt, undefined), utt.text);

  // Whitespace-normalized substring succeeds
  assert.equal(validateQuoteAgainstUtterance(utt, '把 导出报错 也修掉'), '把  导出报错\n也修掉');

  // Paraphrased quote is rejected AND error returns original utterance text
  assert.throws(
    () => validateQuoteAgainstUtterance(utt, '修复导出报错'),
    (err) => err.message.includes('不是用户原话 u1 的子串') && err.message.includes('顺便把  导出报错\n也修掉，再把按钮改大点'),
  );

  // Punctuation changed is also rejected (only whitespace normalization allowed)
  assert.throws(
    () => validateQuoteAgainstUtterance(utt, '也修掉,再把按钮改大点'),
    /不是用户原话 u1 的子串/,
  );

  // Tag validation: omitted -> first 12 code points of normalized quote
  assert.equal(validateIntentTag(undefined, '把导出报错也修掉然后补齐全部单元测试'), '把导出报错也修掉然后补齐');
  assert.equal(Array.from(validateIntentTag(undefined, '把导出报错也修掉然后补齐全部单元测试')).length, 12);

  // Valid ordered subsequence <= 12 chars
  assert.equal(validateIntentTag('导出报错修掉', '顺便把导出报错也修掉'), '导出报错修掉');

  // Rejects invented character not in quote
  assert.throws(() => validateIntentTag('修复导出报错', '顺便把导出报错也修掉'), /子序列/);

  // Rejects wrong character order
  assert.throws(() => validateIntentTag('报错导出', '顺便把导出报错也修掉'), /子序列/);

  // Rejects tag > 12 chars even if subsequence
  assert.throws(() => validateIntentTag('一二三四五六七八九十十一二', '一二三四五六七八九十十一二三四'), /超过 12 字上限/);
});

test('computeIntentState: covers all 9 states, priority ordering, consecutive needs_changes, and #202 risk-tier-skipped unreviewed jobs', () => {
  const activeIntent = { id: 'I1', tag: '导出脚本', verbatim: [], depends_on: [], lifecycle: 'active' };
  const droppedIntent = { ...activeIntent, lifecycle: 'dropped' };

  // 1. dropped beats everything (waitingUser + failed + running)
  assert.equal(computeIntentState(droppedIntent, {
    waitingUser: true,
    jobs: [{ job_id: 'j1', status: 'failed', context: { write: true } }],
  }).state, 'dropped');
  assert.equal(computeIntentState(droppedIntent, {}).state_label, '作废');

  // 2. waiting_user (question or user-only merge block) beats blocked/reworking/running
  assert.equal(computeIntentState(activeIntent, {
    waitingUser: true,
    jobs: [{ job_id: 'j1', status: 'failed', context: { write: true } }],
  }).state, 'waiting_user');
  assert.equal(computeIntentState(activeIntent, {
    mergeIssues: [{ status: 'blocked', reason: 'checkout_dirty_overlap' }],
    jobs: [{ job_id: 'j1', status: 'completed', verification_status: 'verified', context: { write: true } }],
  }).state, 'waiting_user');
  assert.equal(computeIntentState(activeIntent, {
    mergeIssues: [{ status: 'blocked', reason: 'unexpected_deletions' }],
    jobs: [{ job_id: 'j1', status: 'completed', verification_status: 'verified', context: { write: true } }],
  }).state_label, '等你');

  // 3. blocked: failed job
  assert.equal(computeIntentState(activeIntent, {
    jobs: [{ job_id: 'j1', status: 'failed', context: { write: true } }],
  }).state, 'blocked');

  // 3b. blocked: 2 consecutive needs_changes in same intent (even if a 3rd continuation is running)
  assert.equal(computeIntentState(activeIntent, {
    jobs: [
      { job_id: 'j1', status: 'completed', verification_status: 'needs_changes', started_at: 10, context: { write: true } },
      { job_id: 'j2', parent_job_id: 'j1', status: 'completed', verification_status: 'needs_changes', started_at: 20, context: { write: true } },
      { job_id: 'j3', parent_job_id: 'j2', status: 'running', started_at: 30, context: { write: true } },
    ],
  }).state, 'blocked');

  // 3c. blocked: merge conflict/error (non-user-only)
  assert.equal(computeIntentState(activeIntent, {
    mergeIssues: [{ status: 'conflict', reason: 'conflict' }],
    jobs: [{ job_id: 'j1', status: 'completed', verification_status: 'verified', context: { write: true } }],
  }).state, 'blocked');

  // Pure ignored_clash retained slot is exempt (PR #190) -> NOT blocked
  assert.equal(computeIntentState(activeIntent, {
    mergeIssues: [{ status: 'retained', reason: 'ignored_clash' }],
    unmergedCommits: 0,
    jobs: [{ job_id: 'j1', status: 'completed', verification_status: 'verified', context: { write: true } }],
  }).state, 'done');

  // 4. reworking: single needs_changes not replaced by a passing job (even while rework is running)
  const rew = computeIntentState(activeIntent, {
    jobs: [
      { job_id: 'j1', status: 'completed', verification_status: 'needs_changes', started_at: 10, context: { write: true } },
      { job_id: 'j2', parent_job_id: 'j1', status: 'running', started_at: 20, context: { write: true } },
    ],
  });
  assert.equal(rew.state, 'reworking');
  assert.equal(rew.state_label, '返工中');
  assert.equal(rew.job_counts.needs_changes, 1);
  assert.equal(rew.job_counts.running, 1);

  // Once rework continuation passes (verified), needs_changes is superseded -> done/ready_to_merge
  const afterRework = computeIntentState(activeIntent, {
    unmergedCommits: 0,
    jobs: [
      { job_id: 'j1', status: 'completed', verification_status: 'needs_changes', started_at: 10, context: { write: true } },
      { job_id: 'j2', parent_job_id: 'j1', status: 'completed', verification_status: 'verified', started_at: 20, context: { write: true } },
    ],
  });
  assert.equal(afterRework.state, 'done');
  assert.equal(afterRework.job_counts.needs_changes, 0);
  assert.equal(afterRework.job_counts.done, 1);

  // 5. running (including lock_wait)
  assert.equal(computeIntentState(activeIntent, {
    jobs: [{ job_id: 'j1', status: 'running', phase: 'lock_wait', context: { write: true } }],
  }).state, 'running');

  // 6. verifying: running verify job OR completed unreviewed write job (including #202 risk-tier skip!)
  const riskSkipped = computeIntentState(activeIntent, {
    jobs: [
      { job_id: 'j1', status: 'completed', verification_status: 'unreviewed', risk_tier_skip: true, context: { write: true } },
    ],
  });
  assert.equal(riskSkipped.state, 'verifying');
  assert.equal(riskSkipped.state_label, '核验中');
  assert.equal(riskSkipped.job_counts.verifying, 1);

  const runningVerify = computeIntentState(activeIntent, {
    jobs: [
      { job_id: 'j1', status: 'completed', verification_status: 'unreviewed', context: { write: true } },
      { job_id: 'v1', status: 'running', context: { write: false, verification_of: 'j1' } },
    ],
  });
  assert.equal(runningVerify.state, 'verifying');
  assert.equal(runningVerify.job_counts.verifying, 1); // no double counting for same j1

  // 7. queued: no jobs OR unfinished depends_on
  assert.equal(computeIntentState(activeIntent, { jobs: [] }).state, 'queued');
  assert.equal(computeIntentState(activeIntent, {
    jobs: [{ job_id: 'j1', status: 'cancelled', context: { write: true } }],
  }).state, 'queued');

  const depIntents = [
    { id: 'I1', tag: '基础脚本', verbatim: [], depends_on: [], lifecycle: 'active' },
    { id: 'I2', tag: '后续提速', verbatim: [], depends_on: ['I1'], lifecycle: 'active' },
  ];
  const allDepStates = computeAllIntentStates(depIntents, {
    I1: { jobs: [{ job_id: 'j1', status: 'running', context: { write: true } }] },
    I2: { jobs: [{ job_id: 'j2', status: 'completed', verification_status: 'verified', context: { write: true } }], unmergedCommits: 0 },
  });
  assert.equal(allDepStates.get('I1').state, 'running');
  assert.equal(allDepStates.get('I2').state, 'queued'); // blocked by unfinished I1

  // 8. ready_to_merge: all write jobs verified/accepted_deviations, commits not yet in main
  const rtm = computeIntentState(activeIntent, {
    unmergedCommits: 2,
    jobs: [{ job_id: 'j1', status: 'completed', verification_status: 'accepted_deviations', worktree_commit: 'abc123', context: { write: true } }],
  });
  assert.equal(rtm.state, 'ready_to_merge');
  assert.equal(rtm.state_label, '待合并');

  // 9. done: write jobs passed & commits in main; read-only intent closed out
  assert.equal(computeIntentState(activeIntent, {
    unmergedCommits: 0,
    jobs: [{ job_id: 'j1', status: 'completed', verification_status: 'verified', worktree_commit: 'abc123', context: { write: true } }],
  }).state, 'done');

  // Pure read-only intent: unreviewed -> verifying; verified -> done
  assert.equal(computeIntentState(activeIntent, {
    jobs: [{ job_id: 'r1', status: 'completed', verification_status: 'unreviewed', context: { write: false } }],
  }).state, 'verifying');
  assert.equal(computeIntentState(activeIntent, {
    jobs: [{ job_id: 'r1', status: 'completed', verification_status: 'verified', context: { write: false } }],
  }).state, 'done');
});

test('handOver inherits session intents and job_links, and buildSessionIntents aggregates jobs across handover chain', async () => {
  const dir = makeTempDir('conductor-intent-handover-');
  try {
    const aliases = createAliases(dir);
    const purposeStore = createPurposeStore(dir);
    const intentStore = createIntentStore(dir);

    const i1 = intentStore.open('session-from1', {
      utterance: { u: 'u1', text: '把登录接口性能提速一倍', at: '2026-12-06T10:00:00.000Z' },
      quote: '登录接口性能提速',
      tag: '登录提速',
    });
    assert.equal(i1.id, 'I1');
    intentStore.relink('session-from1', { job_id: '20261206-100001-aaaaaa', intent_id: 'I1' });

    const agentsMap = new Map();
    const makeAgent = (id, title) => ({
      id,
      status: 'idle',
      session: {
        header: { id, cwd: 'F:/demo' },
        log: [{ type: 'session/title', data: { title } }],
      },
    });
    agentsMap.set('session-from1', makeAgent('session-from1', '性能优化'));

    const controller = {
      resolveAgent: async (id) => ({ agent: agentsMap.get(id) }),
      create: async () => {
        const to = 'session-to1';
        agentsMap.set(to, makeAgent(to, ''));
        return { sessionId: to };
      },
      rename: async () => {},
      prompt: async () => ({}),
    };
    const ctx = {
      get: (name) => ({
        sessionController: controller,
        agents: agentsMap,
        goals: { get: () => null },
        sessionQuery: { readSession: async () => ({ header: {}, events: [] }) },
      })[name],
    };

    const res = await handOver(ctx, {
      aliases,
      purposeStore,
      intentStore,
      directory: dir,
      sessionJobs: async () => [],
      pendingOf: () => ({ unverified: [], needsChanges: [], unreviewed: [], running: [] }),
      since: 0,
      deliverWaitMs: 50,
    }, { from: 'session-from1', origin: 'test', requestedAt: new Date().toISOString() });

    assert.equal(res.status, 'handed_over');
    assert.equal(res.steps.intents, 'inherited');

    const inherited = intentStore.get('session-to1');
    assert.ok(inherited);
    assert.equal(inherited.intents.length, 1);
    assert.equal(inherited.intents[0].id, 'I1');
    assert.equal(inherited.intents[0].tag, '登录提速');
    assert.equal(inherited.job_links['20261206-100001-aaaaaa'], 'I1');

    // buildSessionIntents on successor aggregates jobs from predecessor + successor
    let queriedOwners = null;
    const mockConductor = {
      list: async (opts) => {
        queriedOwners = { owner: opts.owner, also_owners: opts.also_owners };
        return {
          eof: true,
          next_offset: null,
          jobs: [
            {
              job_id: '20261206-100001-aaaaaa',
              status: 'completed',
              verification_status: 'verified',
              started_at: 1765015200,
              context: { owner: 'session-from1', write: true },
            },
            {
              job_id: '20261206-101001-bbbbbb',
              status: 'running',
              started_at: 1765015800,
              context: { owner: 'session-to1', write: true, intent_id: 'I1' },
            },
          ],
        };
      },
    };
    const snap = await buildSessionIntents({
      sessionId: 'session-to1',
      stateDirectory: dir,
      intentStore,
      aliases,
      conductor: mockConductor,
    });
    assert.equal(queriedOwners.owner, 'session-to1');
    assert.deepEqual(queriedOwners.also_owners, ['session-from1']);
    assert.equal(snap.intents[0].state, 'running');
    assert.equal(snap.intents[0].job_counts.running, 1);
    assert.equal(snap.intents[0].job_counts.done, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e plugin tools: codex_intent CRUD/echo/relink, auto-fill vs multi-intent guard on codex_run/batch/gemini_write, and continue/verify inheritance', async () => {
  const root = makeTempDir('conductor-intent-e2e-');
  try {
    const stateDir = path.join(root, 'state');
    const workDir = path.join(root, 'work');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const srcFile = path.join(workDir, 'src.md');
    writeFileSync(srcFile, '素材内容\n');

    const tools = new Map();
    const dispatched = [];
    const jobsById = new Map();
    let jobSeq = 0;

    const runner = async (_cfg, argv, opts) => {
      const cmd = argv[0];
      if (cmd === 'start') {
        jobSeq += 1;
        const jobId = `20261206-10000${jobSeq}-aa000${jobSeq}`;
        const payload = JSON.parse(opts.stdin);
        const context = payload.context;
        const cwdIdx = argv.indexOf('--cwd');
        const jobCwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : workDir;
        const job = {
          job_id: jobId,
          cwd: jobCwd,
          sandbox: payload.sandbox ?? (context.write ? 'workspace-write' : 'read-only'),
          log_dir: path.join(root, 'logs', jobId),
          status: 'completed',
          execution_status: 'completed',
          verification_status: 'unreviewed',
          report_status: 'ok',
          review_status: 'pending',
          started_at: 1765015200 + jobSeq * 10,
          context,
          files_changed: [{ path: 'a.txt', change: 'modified' }],
          report: {
            summary: 'done',
            criteria: context.acceptance.map((c) => ({ criterion: c, status: 'met', evidence: 'ok' })),
            files_changed: ['a.txt'],
            deviations: [],
            unresolved: [],
            blockers: [],
          },
          task_options: { engine: payload.engine ?? 'codex' },
        };
        dispatched.push({ jobId, payload, context });
        jobsById.set(jobId, job);
        return job;
      }
      if (cmd === 'status') {
        const jid = argv[1];
        return jobsById.get(jid) ?? { status: 'failed', error_kind: 'not_found' };
      }
      if (cmd === 'list') {
        const parentIdx = argv.indexOf('--parent-job');
        const parentId = parentIdx >= 0 ? argv[parentIdx + 1] : null;
        const verIdx = argv.indexOf('--verification-of');
        const verOf = verIdx >= 0 ? argv[verIdx + 1] : null;
        const statusIdx = argv.indexOf('--status');
        const wantStatus = statusIdx >= 0 ? argv[statusIdx + 1] : null;
        let list = [...jobsById.values()];
        if (parentId) list = list.filter((j) => j.context?.continuation?.parent_job_id === parentId);
        if (verOf) list = list.filter((j) => j.context?.verification_of === verOf);
        if (wantStatus) list = list.filter((j) => j.status === wantStatus);
        return {
          status: 'completed',
          total: list.length,
          next_offset: null,
          eof: true,
          jobs: list.map((j) => ({
            ...j,
            context: {
              owner: j.context.owner,
              write: j.context.write,
              task: j.context.task,
              ...(j.context.verification_of ? { verification_of: j.context.verification_of } : {}),
              ...(j.context.routing?.intent_id ? { intent_id: j.context.routing.intent_id } : {}),
            },
          })),
        };
      }
      return { status: 'completed', jobs: [], total: 0, eof: true };
    };

    const ctx = {
      tools: {
        register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
        guard: () => () => {},
      },
      on: () => () => {},
      effect: () => () => {},
      inject: () => () => {},
      logger: { info: () => {}, warn: () => {} },
      get: (name) => {
        if (name === 'sessions') return new Map([['session-s1', { header: { id: 'session-s1', cwd: workDir } }]]);
        return undefined;
      },
    };

    apply(ctx, {
      stateDir,
      workspaces: [workDir],
      closeoutGuard: false,
      autoVerify: 'off',
      taskBriefGuard: 'off',
      gemini: { command: 'C:\\Users\\fixture\\AppData\\Local\\agy\\bin\\agy.exe' },
    }, runner);

    const intentTool = tools.get('codex_intent');
    const purposeTool = tools.get('codex_purpose');
    const runTool = tools.get('codex_run');
    const batchTool = tools.get('codex_run_batch');
    const continueTool = tools.get('codex_continue');
    const verifyTool = tools.get('codex_verify');
    const geminiWriteTool = tools.get('gemini_write');

    assert.ok(intentTool, 'codex_intent must be registered');
    assert.ok(purposeTool.description.includes('codex_intent'), 'codex_purpose description must direct intents to codex_intent');
    assert.ok(purposeTool.description.includes('不要用 codex_purpose 记目的'));

    const log = [
      userEvent('先把导出脚本跑通，顺便把界面按钮改大点', { time: Date.parse('2026-12-06T10:00:00Z') }),
    ];
    const exec = { agent: { id: 'session-s1', session: { header: { id: 'session-s1', cwd: workDir }, log } } };

    // 1. Open I1: rejects free-text param
    await assert.rejects(
      () => intentTool.execute({ action: 'open', description: '自由改写' }, exec),
      /不接受参数/,
    );

    // Open I1 validly
    const open1 = await intentTool.execute({ action: 'open', quote: '先把导出脚本跑通', tag: '导出脚本跑通' }, exec);
    assert.equal(open1.status, 'ok');
    assert.equal(open1.intent.id, 'I1');
    assert.equal(open1.echo, '记为目的 1：导出脚本跑通');
    assert.equal(intentEchoLine(open1.intent), '记为目的 1：导出脚本跑通');

    // 2. Only 1 active intent -> codex_run without intent_id auto-fills I1!
    const run1 = await runTool.execute({
      task: '实现导出脚本并运行验证输出文件',
      acceptance: ['脚本能够正常运行并生成导出文件'],
      write: true,
      cwd: workDir,
    }, exec);
    assert.ok(run1.job_id);
    assert.equal(dispatched[0].context.routing.intent_id, 'I1');

    // 3. Open I2 -> now 2 active intents
    const open2 = await intentTool.execute({
      action: 'open',
      source_utterance: 'u1',
      quote: '把界面按钮改大点',
      depends_on: ['I1'],
    }, exec);
    assert.equal(open2.intent.id, 'I2');
    assert.equal(open2.echo, '记为目的 2：把界面按钮改大点');

    // 4. >=2 active intents -> write codex_run without intent_id is REJECTED and lists active intents
    await assert.rejects(
      () => runTool.execute({
        task: '修改界面按钮尺寸并检查布局',
        acceptance: ['按钮尺寸调整生效'],
        write: true,
        cwd: workDir,
      }, exec),
      (err) => err.message.includes('I1') && err.message.includes('I2') && err.message.includes('intent_id'),
    );

    // >=2 active intents -> gemini_write without intent_id is ALSO rejected and lists active intents
    await assert.rejects(
      () => geminiWriteTool.execute({
        prompt: '把界面改动说明整理成一篇清晰的文档正文',
        sources: ['src.md'],
        output: 'out.md',
        cwd: workDir,
      }, exec),
      (err) => err.message.includes('I1') && err.message.includes('I2') && err.message.includes('intent_id'),
    );

    // >=2 active intents -> codex_run_batch write item without intent_id fails that item cleanly
    const batchRejected = await batchTool.execute({
      jobs: [{
        task: '修改界面按钮尺寸并检查布局',
        acceptance: ['按钮尺寸调整生效'],
        write: true,
        cwd: workDir,
      }],
    }, exec);
    assert.equal(batchRejected.failed, 1);
    assert.match(batchRejected.results[0].error, /intent_id/);

    // >=2 active intents -> read-only codex_run without intent_id is allowed
    const readOnlyRun = await runTool.execute({
      task: '只读检查项目目录结构与现有导出脚本',
      acceptance: ['列出主要源码文件与入口'],
      write: false,
      cwd: workDir,
    }, exec);
    assert.ok(readOnlyRun.job_id);
    assert.equal(dispatched[1].context.routing?.intent_id, undefined);

    // >=2 active intents -> codex_run_batch with intent_id succeeds and writes context.routing.intent_id
    const batchOk = await batchTool.execute({
      intent_id: 'I2',
      jobs: [{
        task: '调整按钮样式大小并核对页面渲染',
        acceptance: ['按钮样式正确更新'],
        write: true,
        cwd: workDir,
      }],
    }, exec);
    assert.equal(batchOk.succeeded, 1);
    const job2Id = batchOk.results[0].job_id;
    assert.equal(dispatched[2].context.routing.intent_id, 'I2');

    // 5. codex_verify automatically inherits parent job's intent_id
    const ver1 = await verifyTool.execute({ job_id: job2Id, wait_seconds: 0 }, exec);
    assert.ok(ver1.job_id);
    assert.equal(dispatched[3].context.verification_of, job2Id);
    assert.equal(dispatched[3].context.routing.intent_id, 'I2');

    // 6. codex_continue automatically inherits parent job's intent_id
    // Mark job2 as needs_changes with a valid blocker so continuation dispatches cleanly
    const job2 = jobsById.get(job2Id);
    job2.verification_status = 'needs_changes';
    job2.report.criteria[0].status = 'not_met';
    job2.report.blockers = [{ id: 'b1', kind: 'environment', message: '缺少样式变量', question: '', resolution: '补充样式变量' }];
    job2.structured = job2.report;
    job2.blocking = { blockers: job2.report.blockers, questions: [] };
    const cont1 = await continueTool.execute({ job_id: job2Id, resolution: '已补充样式变量，按新尺寸修改按钮样式', wait_seconds: 0 }, exec);
    assert.ok(cont1.job_id);
    assert.notEqual(cont1.job_id, job2Id, 'codex_continue should dispatch a new continuation job');
    assert.equal(dispatched[4].context.routing.intent_id, 'I2');

    // 7. append preserves previous verbatim entries untouched; relink moves job2 to I1; drop marks I2 dropped
    log.push(userEvent('不对，那个按钮改动不算新的，算导出脚本的补充，把按钮目的作废吧', { time: Date.parse('2026-12-06T10:15:00Z') }));
    const app1 = await intentTool.execute({
      action: 'append',
      intent_id: 'I1',
      quote: '算导出脚本的补充',
    }, exec);
    assert.equal(app1.intent.verbatim.length, 2);
    assert.equal(app1.intent.verbatim[0].quote, '先把导出脚本跑通');
    assert.equal(app1.intent.verbatim[1].quote, '算导出脚本的补充');
    assert.equal(app1.echo, '记为目的 1：导出脚本跑通');

    const relinked = await intentTool.execute({
      action: 'relink',
      job_id: job2Id,
      intent_id: 'I1',
    }, exec);
    assert.equal(relinked.status, 'ok');
    assert.equal(relinked.intent_id, 'I1');

    const dropped = await intentTool.execute({
      action: 'drop',
      intent_id: 'I2',
      quote: '把按钮目的作废吧',
    }, exec);
    assert.equal(dropped.intent.lifecycle, 'dropped');

    // Verify list reflects relink + dropped state
    const listed = await intentTool.execute({ action: 'list' }, exec);
    assert.equal(listed.status, 'ok');
    assert.equal(listed.latest_utterance, 'u2');
    const i1Item = listed.intents.find((i) => i.id === 'I1');
    const i2Item = listed.intents.find((i) => i.id === 'I2');
    assert.equal(i2Item.state, 'dropped');
    assert.equal(i2Item.state_label, '作废');
    // job2 (needs_changes) was relinked to I1, and its continuation cont1 is unreviewed (not passed yet) -> I1 is reworking
    assert.equal(i1Item.state, 'reworking');
    assert.equal(i1Item.state_label, '返工中');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP GET /session/intents schema & validation, and /workspace/overview includes per-session intents summary', async () => {
  const root = makeTempDir('conductor-intent-http-');
  try {
    const stateDir = path.join(root, 'state');
    const dshHome = path.join(root, 'dsh-home');
    const projcacheDir = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
    const projDir = path.join(root, 'proj');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projcacheDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });

    const purposeStore = createPurposeStore(stateDir);
    const intentStore = createIntentStore(stateDir);
    purposeStore.set('session-api1', { purpose: '多目的接口联调', project: projDir });

    intentStore.open('session-api1', {
      utterance: { u: 'u1', text: '先把接口写好，再补单元测试', at: '2026-12-06T10:00:00.000Z' },
      quote: '先把接口写好',
      tag: '接口写好',
    });
    intentStore.open('session-api1', {
      utterance: { u: 'u1', text: '先把接口写好，再补单元测试', at: '2026-12-06T10:00:00.000Z' },
      quote: '再补单元测试',
      tag: '补单元测试',
      depends_on: ['I1'],
    });

    writeFileSync(path.join(projcacheDir, 'session-api1.json'), JSON.stringify({
      record: {
        identity: { cwd: projDir, createdAt: 1765015200000 },
        rows: {
          title: { val: '多目的接口联调' },
          workingDirectory: { val: projDir },
          userQuestions: { val: { questions: { active: [], settled: [] } } },
          sessionListMetadata: { val: { blank: false, lastPromptAt: 1765015300000 } },
        },
      },
    }));

    const conductor = {
      list: async (opts) => {
        if (opts.status === 'running') return { total: 0, eof: true, jobs: [] };
        return {
          total: 1,
          eof: true,
          next_offset: null,
          jobs: [
            {
              job_id: '20261206-100100-111111',
              status: 'completed',
              verification_status: 'verified',
              started_at: 1765015260,
              updated_at: 1765015290,
              context: { owner: 'session-api1', write: true, intent_id: 'I1' },
            },
          ],
        };
      },
    };

    const api = createPanelApi({
      cfg: { model: 'gpt-5', effort: 'high' },
      conductor,
      runtime: { execute: async () => ({}) },
      sessionIntents: ({ sessionId, signal }) => buildSessionIntents({
        sessionId,
        stateDirectory: stateDir,
        intentStore,
        conductor,
        dshHome,
        signal,
      }),
      overview: ({ days, signal }) => buildWorkspaceOverview({
        stateDirectory: stateDir,
        purposeStore,
        intentStore,
        conductor,
        dshHome,
        days,
        signal,
      }),
    });

    // Validate GET /session/intents exact response shape
    const res = await api('GET', `${PANEL_PATH}/session/intents`, { session_id: 'session-api1' });
    assert.equal(res.session_id, 'session-api1');
    assert.equal(res.intents.length, 2);
    assert.deepEqual(Object.keys(res.intents[0]).sort(), [
      'depends_on', 'id', 'job_counts', 'state', 'state_label', 'tag', 'updated_at', 'verbatim',
    ]);
    assert.deepEqual(Object.keys(res.intents[0].job_counts).sort(), [
      'done', 'needs_changes', 'running', 'verifying',
    ]);
    assert.equal(res.intents[0].id, 'I1');
    assert.equal(res.intents[0].tag, '接口写好');
    assert.equal(res.intents[0].state, 'done');
    assert.equal(res.intents[0].state_label, '完成');
    assert.deepEqual(res.intents[0].verbatim, [{ u: 'u1', quote: '先把接口写好', at: '2026-12-06T10:00:00.000Z' }]);
    assert.equal(res.intents[1].id, 'I2');
    assert.equal(res.intents[1].state, 'queued');
    assert.equal(res.intents[1].state_label, '排队');

    // Validation errors on /session/intents
    await assert.rejects(() => api('GET', `${PANEL_PATH}/session/intents`, {}), (e) => e.status === 400);
    await assert.rejects(() => api('GET', `${PANEL_PATH}/session/intents`, { session_id: '../bad' }), (e) => e.status === 400);
    await assert.rejects(() => api('POST', `${PANEL_PATH}/session/intents`, {}, {}), (e) => e.status === 405);

    // /workspace/overview includes enriched intents summary + project-level summary counts
    const overview = await api('GET', `${PANEL_PATH}/workspace/overview`, {});
    assert.equal(overview.projects.length, 1);
    assert.deepEqual(overview.projects[0].summary, {
      conversations: 1,
      intents: 2,
      ready_to_merge: 0,
      blocked: 0,
      waiting_user: 0,
    });
    const conv = overview.projects[0].conversations.find((c) => c.session_id === 'session-api1');
    assert.ok(conv);
    assert.equal(conv.intents.length, 2);
    assert.equal(conv.intents[0].id, 'I1');
    assert.equal(conv.intents[0].tag, '接口写好');
    assert.equal(conv.intents[0].state, 'done');
    assert.equal(conv.intents[0].state_label, '完成');
    assert.ok(typeof conv.intents[0].updated_at === 'string' && conv.intents[0].updated_at.length > 0);
    assert.equal(conv.intents[1].id, 'I2');
    assert.equal(conv.intents[1].tag, '补单元测试');
    assert.equal(conv.intents[1].state, 'queued');
    assert.equal(conv.intents[1].state_label, '排队');
    assert.ok(typeof conv.intents[1].updated_at === 'string' && conv.intents[1].updated_at.length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildWorkspaceOverview populates intent reasons (blocked & waiting_user) and project summary counts (ready_to_merge, blocked, waiting_user)', async () => {
  const root = makeTempDir('conductor-overview-intents-');
  try {
    const stateDir = path.join(root, 'state');
    const dshHome = path.join(root, 'home');
    const repo = path.join(root, 'repo-ov');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(path.join(repo, '.git'), { recursive: true });

    const purposeStore = createPurposeStore(stateDir);
    const intentStore = createIntentStore(stateDir);
    const mergeHealthStore = createMergeHealthStore(stateDir);

    purposeStore.set('sess-ov-1', { purpose: '多目的进度梳理', project: repo });
    const i1 = intentStore.open('sess-ov-1', {
      utterance: { u: 'u1', text: '把项目总览接口先补齐', at: '2026-12-06T08:00:00.000Z' },
      quote: '项目总览接口先补齐',
      tag: '总览接口',
    });
    const i2 = intentStore.open('sess-ov-1', {
      utterance: { u: 'u2', text: '合并分支的冲突处理一下', at: '2026-12-06T08:05:00.000Z' },
      quote: '合并分支的冲突处理一下',
      tag: '合并冲突处理',
    });
    const i3 = intentStore.open('sess-ov-1', {
      utterance: { u: 'u3', text: '确认手机端默认折叠规则', at: '2026-12-06T08:10:00.000Z' },
      quote: '确认手机端默认折叠规则',
      tag: '确认折叠规则',
    });

    mergeHealthStore.recordIntentMerge(
      'sess-ov-1',
      { repo, base_branch: 'main' },
      i2.id,
      'intent/ov1/I2',
      { status: 'conflict', reason: 'conflict', files: ['client.js'] },
      '合并到主线时发生冲突（client.js）',
    );

    // Write projcache with active question targeting I3
    const pcDir = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
    mkdirSync(pcDir, { recursive: true });
    writeFileSync(path.join(pcDir, 'sess-ov-1.json'), JSON.stringify({
      version: 7,
      record: {
        identity: { cwd: repo, createdAt: Date.parse('2026-12-06T08:00:00.000Z') },
        rows: {
          title: { val: '多目的进度梳理' },
          workingDirectory: { val: repo },
          userQuestions: {
            val: {
              questions: {
                active: [{
                  callId: 'q-ov-1',
                  state: 'open',
                  questions: [{ id: 'q1', header: '目的 3：手机端用底部抽屉还是弹窗？', question: '请选择展示方式' }],
                }],
                settled: [],
              },
            },
          },
          sessionListMetadata: { val: { blank: false, lastPromptAt: Date.parse('2026-12-06T08:15:00.000Z') } },
        },
      },
    }));

    const conductor = {
      list: async (opts) => {
        if (opts?.status === 'running') return { eof: true, next_offset: null, jobs: [] };
        return {
          eof: true,
          next_offset: null,
          jobs: [
            {
              job_id: '20261206-080200-111111',
              status: 'completed',
              verification_status: 'verified',
              worktree_commit: 'abc111',
              merged_to_main: false,
              started_at: 1765008120,
              updated_at: '2026-12-06T08:12:00.000Z',
              context: { owner: 'sess-ov-1', write: true, intent_id: i1.id },
            },
            {
              job_id: '20261206-080600-222222',
              status: 'completed',
              verification_status: 'verified',
              worktree_commit: 'abc222',
              merged_to_main: false,
              started_at: 1765008360,
              updated_at: '2026-12-06T08:13:00.000Z',
              context: { owner: 'sess-ov-1', write: true, intent_id: i2.id },
            },
          ],
        };
      },
    };

    const overview = await buildWorkspaceOverview({
      stateDirectory: stateDir,
      purposeStore,
      intentStore,
      mergeHealthStore,
      conductor,
      dshHome,
    });
    assert.equal(overview.projects.length, 1);
    const proj = overview.projects[0];
    assert.deepEqual(proj.summary, {
      conversations: 1,
      intents: 3,
      ready_to_merge: 1,
      blocked: 1,
      waiting_user: 1,
    });
    const conv = proj.conversations[0];
    const byId = new Map(conv.intents.map((item) => [item.id, item]));
    assert.equal(byId.get('I1').state, 'ready_to_merge');
    assert.equal(byId.get('I1').state_label, '待合并');
    assert.ok(typeof byId.get('I1').updated_at === 'string' && Number.isFinite(Date.parse(byId.get('I1').updated_at)));
    assert.equal(byId.get('I1').reason, undefined);

    assert.equal(byId.get('I2').state, 'blocked');
    assert.equal(byId.get('I2').state_label, '受阻');
    assert.match(byId.get('I2').reason, /冲突|client\.js/);

    assert.equal(byId.get('I3').state, 'waiting_user');
    assert.equal(byId.get('I3').state_label, '等你');
    assert.match(byId.get('I3').reason, /底部抽屉还是弹窗/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('suggestion #6: buildSessionIntents treats ahead:null as unmerged and sums intent branch ahead with legacy conv unmerged count', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-suggestion-6-'));
  try {
    const stateDir = path.join(root, 'state');
    const repoDir = path.join(root, 'repo');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const intentStore = createIntentStore(stateDir);
    intentStore.open('session-s6', {
      utterance: { u: 'u1', text: '实现功能并合并' },
      quote: '实现功能并合并',
      tag: '实现功能',
    });
    writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
      [`session-s6::${repoDir}`]: { repo: repoDir, branch: 'conv/s6', base_branch: 'main', status: 'open' },
    }));

    // 6a: intentBranchAheadFn returns ahead: null (git error) -> MUST stay ready_to_merge, NOT done!
    const intentJob = {
      job_id: 'j-intent-1',
      status: 'completed',
      verification_status: 'verified',
      worktree_commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      context: {
        write: true,
        routing: { intent_id: 'I1', worktree_repo: repoDir, worktree_intent_branch: 'intent/s6/I1' },
      },
    };
    const resNullExists = await buildSessionIntents({
      sessionId: 'session-s6',
      stateDirectory: stateDir,
      intentStore,
      jobs: [intentJob],
      activeQuestions: [],
      intentBranchAheadFn: async () => ({ exists: true, ahead: null }),
    });
    assert.equal(resNullExists.intents[0].state, 'ready_to_merge', 'ahead:null with exists:true must be treated as unmerged (ready_to_merge), not done');

    const resNullMissing = await buildSessionIntents({
      sessionId: 'session-s6',
      stateDirectory: stateDir,
      intentStore,
      jobs: [intentJob],
      activeQuestions: [],
      intentBranchAheadFn: async () => ({ exists: false, ahead: null }),
    });
    assert.equal(resNullMissing.intents[0].state, 'ready_to_merge', 'ahead:null with exists:false (rev-parse error) must be treated as unmerged, not done');

    // 6b: intent has BOTH intent branch (ahead: 0) AND an unmerged legacy conv commit (isCommitInBranch=false) ->
    // counts MUST sum instead of intent branch ahead:0 overwriting legacy unmergedCount!
    const legacyConvJob = {
      job_id: 'j-legacy-1',
      status: 'completed',
      verification_status: 'verified',
      worktree_commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      context: {
        write: true,
        routing: { intent_id: 'I1', worktree_repo: repoDir },
      },
    };
    const resMixed = await buildSessionIntents({
      sessionId: 'session-s6',
      stateDirectory: stateDir,
      intentStore,
      jobs: [intentJob, legacyConvJob],
      activeQuestions: [],
      intentBranchAheadFn: async () => ({ exists: true, ahead: 0 }),
      isCommitInBranchFn: async (_repo, commit) => commit !== legacyConvJob.worktree_commit,
    });
    assert.equal(resMixed.intents[0].state, 'ready_to_merge', 'legacy conv unmerged commit must NOT be overwritten by intentBranch ahead=0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('handOver (manual & auto) inherits the complete intent ledger with verbatim quotes, IDs, job_links, and brief section', async () => {
  for (const origin of ['panel', 'auto']) {
    const dir = makeTempDir(`conductor-handover-filter-${origin}-`);
    try {
      const aliases = createAliases(dir);
      writeFileSync(path.join(dir, 'handover.json'), JSON.stringify({ links: {} }));
      const purposeStore = createPurposeStore(dir);
      const intentStore = createIntentStore(dir);

      const q1 = '先把旧脚本跑通验收';
      const q2 = '登录接口提速到 200ms 以内，保留原日志格式';
      const q3 = '废弃的老导出按钮不要了';
      const q4 = '等接口提速后补全压测脚本';

      const i1 = intentStore.open('session-from', {
        utterance: { u: 'u1', text: q1, at: '2026-12-06T09:00:00.000Z' },
        quote: q1,
        tag: '旧脚本验收',
      });
      const i2 = intentStore.open('session-from', {
        utterance: { u: 'u2', text: q2, at: '2026-12-06T09:05:00.000Z' },
        quote: q2,
        tag: '登录接口提速',
      });
      const i3 = intentStore.open('session-from', {
        utterance: { u: 'u3', text: q3, at: '2026-12-06T09:06:00.000Z' },
        quote: q3,
        tag: '老导出按钮',
      });
      intentStore.drop('session-from', {
        utterance: { u: 'u4', text: '算了老导出按钮不做了', at: '2026-12-06T09:07:00.000Z' },
        intent_id: i3.id,
        quote: '老导出按钮不做了',
      });
      const i4 = intentStore.open('session-from', {
        utterance: { u: 'u5', text: q4, at: '2026-12-06T09:10:00.000Z' },
        quote: q4,
        tag: '补全压测脚本',
        depends_on: [i1.id, i2.id],
      });
      intentStore.relink('session-from', { job_id: '20261206-090100-done01', intent_id: i1.id });
      intentStore.relink('session-from', { job_id: '20261206-090800-rew002', intent_id: i2.id });

      const jobs = [
        {
          job_id: '20261206-090100-done01',
          status: 'completed',
          verification_status: 'verified',
          merged_to_main: true,
          started_at: 1765011660,
          context: { owner: 'session-from', write: true },
        },
        {
          job_id: '20261206-090800-rew002',
          status: 'completed',
          verification_status: 'needs_changes',
          started_at: 1765012080,
          context: { owner: 'session-from', write: true },
        },
      ];

      const delivered = [];
      const agentsMap = new Map();
      const makeAgent = (id, title) => ({
        id,
        status: 'idle',
        session: {
          header: { id, cwd: 'F:/demo-handover' },
          log: [{ type: 'session/title', data: { title } }],
        },
      });
      agentsMap.set('session-from', makeAgent('session-from', '登录性能优化'));

      const controller = {
        resolveAgent: async (id) => ({ agent: agentsMap.get(id) }),
        create: async () => {
          const to = 'session-to';
          agentsMap.set(to, makeAgent(to, ''));
          return { sessionId: to };
        },
        rename: async () => {},
        prompt: async (req) => { delivered.push(req); return {}; },
      };
      const ctx = {
        get: (name) => ({
          sessionController: controller,
          agents: agentsMap,
          goals: { get: () => null },
          sessionQuery: { readSession: async () => ({ header: {}, events: [] }) },
        })[name],
      };

      const res = await handOver(ctx, {
        aliases,
        purposeStore,
        intentStore,
        directory: dir,
        sessionJobs: async () => jobs,
        pendingOf: () => ({ unverified: [], needsChanges: ['20261206-090800-rew002'], unreviewed: [], running: [] }),
        since: 0,
        deliverWaitMs: 50,
      }, { from: 'session-from', origin, requestedAt: new Date().toISOString() });

      assert.equal(res.status, 'handed_over');
      assert.equal(res.steps.intents, 'inherited');

      // 1. The complete ledger is inherited, including terminal states.
      const inherited = intentStore.get('session-to');
      assert.deepEqual(inherited.intents.map((x) => x.id), ['I1', 'I2', 'I3', 'I4']);
      assert.equal(inherited.intents[1].verbatim[0].quote, q2);
      assert.equal(inherited.intents[3].verbatim[0].quote, q4);
      // Dependencies remain intact; done dependencies do not block.
      assert.deepEqual(inherited.intents[3].depends_on, ['I1', 'I2']);
      assert.equal(inherited.job_links['20261206-090800-rew002'], 'I2');

      // 2. Opening a new intent in successor gets I5 (never reuses dropped/done IDs I1..I4)
      const i5 = intentStore.open('session-to', {
        utterance: { u: 'u1', text: '再顺便加个监控指标', at: '2026-12-06T09:20:00.000Z' },
        quote: '加个监控指标',
        tag: '监控指标',
      }, { aliases });
      assert.equal(i5.id, 'I5');

      // 3. Delivered handover brief shows the inherited intents list verbatim so planner sees it on turn 1
      assert.equal(delivered.length, 1);
      const briefText = delivered[0].content[0].text;
      assert.match(briefText, /## 继承的目的清单/);
      assert.ok(briefText.includes('I2｜登录接口提速'), briefText);
      assert.ok(briefText.includes(q2), 'brief must contain verbatim quote for I2');
      assert.ok(briefText.includes('I4｜补全压测脚本'), briefText);
      assert.ok(briefText.includes(q4), 'brief must contain verbatim quote for I4');
      assert.ok(briefText.includes('I1｜旧脚本验收'), 'done intent I1 must be listed compactly');
      assert.ok(briefText.includes('I3｜老导出按钮'), 'dropped intent I3 must be listed compactly');

      // 4. /session/intents on successor computes live states with inherited jobs
      const snap = await buildSessionIntents({
        sessionId: 'session-to',
        stateDirectory: dir,
        intentStore,
        aliases,
        conductor: { list: async () => ({ eof: true, next_offset: null, jobs }) },
      });
      const byId = new Map(snap.intents.map((x) => [x.id, x]));
      assert.equal(byId.get('I2').state, 'reworking');
      assert.equal(byId.get('I2').job_counts.needs_changes, 1);
      assert.equal(byId.get('I4').state, 'queued');
      assert.equal(byId.get('I1').state, 'done');
      assert.equal(byId.get('I3').state, 'dropped');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('suggestion #9: resolveDispatchIntentId rejects auto-attach to done or ready_to_merge sole intent and auto-attaches only to single working intent', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-suggestion-9-'));
  try {
    const stateDir = path.join(root, 'state');
    const workDir = path.join(root, 'work');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(path.join(workDir, 'src.md'), '# source\n');

    const tools = new Map();
    const dispatched = [];
    const jobsById = new Map();
    let jobSeq = 0;

    const runner = async (_cfg, argv, opts = {}) => {
      const cmd = argv[0];
      if (cmd === 'start') {
        const payload = JSON.parse(opts.stdin || '{}');
        const id = `20261206-19000${++jobSeq}-s9000${jobSeq}`;
        dispatched.push({ id, payload, context: payload.context });
        const job = {
          job_id: id,
          status: 'running',
          execution_status: 'running',
          verification_status: 'unreviewed',
          cwd: workDir,
          context: payload.context,
        };
        jobsById.set(id, job);
        return { status: 'started', job_id: id, thread_id: `th-${id}` };
      }
      if (cmd === 'list') {
        return { status: 'completed', jobs: [...jobsById.values()], total: jobsById.size, eof: true };
      }
      if (cmd === 'status') {
        const id = argv[1];
        return jobsById.get(id) ?? { status: 'failed', error_kind: 'unknown_job', job_id: id };
      }
      return { status: 'completed', jobs: [] };
    };

    const ctx = {
      tools: {
        register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
        guard: () => () => {},
      },
      on: () => () => {},
      effect: () => () => {},
      inject: () => () => {},
      logger: { info: () => {}, warn: () => {} },
      get: (name) => {
        if (name === 'sessions') return new Map([['session-s9', { header: { id: 'session-s9', cwd: workDir } }]]);
        return undefined;
      },
    };

    apply(ctx, {
      stateDir,
      workspaces: [workDir],
      closeoutGuard: false,
      autoVerify: 'off',
      taskBriefGuard: 'off',
      gemini: { command: 'C:\\Users\\fixture\\AppData\\Local\\agy\\bin\\agy.exe' },
    }, runner);

    const intentTool = tools.get('codex_intent');
    const runTool = tools.get('codex_run');
    const geminiWriteTool = tools.get('gemini_write');
    const log = [
      userEvent('先把导出脚本跑通，之后再补界面按钮', { time: Date.parse('2026-12-06T10:00:00Z') }),
    ];
    const exec = { agent: { id: 'session-s9', session: { header: { id: 'session-s9', cwd: workDir }, log } } };

    // Open sole intent I1 and complete+verify its job so I1 reaches state='done'.
    await intentTool.execute({ action: 'open', quote: '先把导出脚本跑通', tag: '导出脚本跑通' }, exec);
    const run1 = await runTool.execute({
      task: '实现导出脚本并运行验证输出文件',
      acceptance: ['脚本能够正常运行并生成导出文件'],
      write: true,
      cwd: workDir,
    }, exec);
    assert.equal(dispatched[0].context.routing.intent_id, 'I1');

    const j1 = jobsById.get(run1.job_id);
    j1.status = 'completed';
    j1.execution_status = 'completed';
    j1.verification_status = 'verified';
    j1.merged_to_main = true;

    // 9a: Sole intent I1 is now 'done' -> write codex_run without intent_id MUST be rejected!
    await assert.rejects(
      () => runTool.execute({
        task: '顺手把另一个无关功能也改了',
        acceptance: ['改动生效'],
        write: true,
        cwd: workDir,
      }, exec),
      (err) => err.message.includes('I1') && err.message.includes('codex_intent') && err.message.includes('open') && err.message.includes('intent_id'),
      'write dispatch without intent_id must be rejected when the sole intent is done',
    );

    // gemini_write without intent_id must also be rejected when sole intent is done.
    await assert.rejects(
      () => geminiWriteTool.execute({
        prompt: '把改动整理成一篇清晰文档',
        sources: ['src.md'],
        output: 'out.md',
        cwd: workDir,
      }, exec),
      (err) => err.message.includes('I1') && err.message.includes('codex_intent') && err.message.includes('intent_id'),
    );

    // Read-only codex_run without intent_id is allowed and must NOT auto-attach to done I1.
    const readRes = await runTool.execute({
      task: '检查导出脚本文档现状',
      acceptance: ['列出当前文件状态'],
      write: false,
      cwd: workDir,
    }, exec);
    assert.ok(readRes.job_id);
    assert.equal(dispatched[dispatched.length - 1].context?.routing?.intent_id, undefined, 'read-only run must not auto-attach to done intent');

    // Explicit intent_id="I1" is still allowed for intentional follow-up on done intent.
    const explicitRes = await runTool.execute({
      task: '补充导出脚本的边界处理',
      acceptance: ['边界处理生效'],
      write: true,
      intent_id: 'I1',
      cwd: workDir,
    }, exec);
    assert.ok(explicitRes.job_id);
    assert.equal(dispatched[dispatched.length - 1].context.routing.intent_id, 'I1');
    // Finish explicit follow-up job too, and mark it unmerged so I1 is 'ready_to_merge'.
    const jExplicit = jobsById.get(explicitRes.job_id);
    jExplicit.status = 'completed';
    jExplicit.execution_status = 'completed';
    jExplicit.verification_status = 'verified';
    jExplicit.worktree_commit = 'cccccccccccccccccccccccccccccccccccccccc';
    jExplicit.merged_to_main = false;

    // 9b: Sole intent I1 is 'ready_to_merge' -> write codex_run without intent_id MUST also be rejected!
    await assert.rejects(
      () => runTool.execute({
        task: '开始做另一项新功能',
        acceptance: ['新功能生效'],
        write: true,
        cwd: workDir,
      }, exec),
      (err) => err.message.includes('I1') && err.message.includes('codex_intent') && err.message.includes('intent_id'),
      'write dispatch without intent_id must be rejected when sole intent is ready_to_merge',
    );

    // 9c: Mark I1 done again and open I2 (queued = working) -> exactly 1 working intent (I2), so auto-attaches to I2!
    jExplicit.merged_to_main = true;
    await intentTool.execute({ action: 'open', source_utterance: 'u1', quote: '之后再补界面按钮', tag: '补界面按钮' }, exec);
    const runI2 = await runTool.execute({
      task: '补充界面按钮布局调整',
      acceptance: ['按钮布局生效'],
      write: true,
      cwd: workDir,
    }, exec);
    assert.ok(runI2.job_id);
    assert.equal(dispatched[dispatched.length - 1].context.routing.intent_id, 'I2', 'when I1 is done and only I2 is working, auto-attach must pick I2');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
