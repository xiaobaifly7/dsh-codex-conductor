// node --test --test-timeout=60000 derive-report.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { settledTurn } from './derive-report.mjs';

const PARENT = 'session-parent-0001';
const until = async (check, label) => {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`等待超时：${label}`);
};
const quiet = () => new Promise((resolve) => setTimeout(resolve, 120));

function makeHost(t, { dir = mkdtempSync(path.join(tmpdir(), 'conductor-report-')), agents = new Map(), stored = new Map(), timing = {}, config = {} } = {}) {
  if (!existsSync(path.join(dir, 'state'))) {
    mkdirSync(path.join(dir, 'repo', '.git'), { recursive: true });
    mkdirSync(path.join(dir, 'state'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
  }
  const repo = path.join(dir, 'repo');
  const state = path.join(dir, 'state');
  const bus = new EventEmitter();
  const tools = new Map();
  const cleanups = [];
  const jobs = [];
  const running = new Set();
  const history = new Map();
  const archived = [];
  const questions = new Map();
  const goals = new Map();
  const warnings = [];
  const reads = [];
  const addAgent = (id, log = []) => {
    const agent = {
      id, status: 'idle', received: [], injected: [],
      inbox: { nextStep: [], nextTurn: [], hasPending: false },
      session: { id, header: { id, cwd: repo, createdAt: Date.now() }, log },
      followup(message) { agent.received.push(message.content[0].text); },
      inject(message) { agent.injected.push(message.content[0].text); },
    };
    agents.set(id, agent);
    return agent;
  };
  if (!agents.size) addAgent(PARENT);
  let seq = 0;
  const services = {
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    goals: { get: (agent) => goals.get(agent.id) },
    jobs: { list: (owner) => jobs.filter((job) => job.owner === owner) },
    workspaceRegistry: { archivedSessionIds: archived, pinnedSessionIds: [], list: () => [] },
    sessionProjections: { snapshot: (session) => ({ values: { userQuestions: { active: questions.get(session.id) ?? [] } } }) },
    sessionQuery: {
      listSessions: async () => [...agents.values()].map((agent) => ({ header: agent.session.header })),
      readSession: async (id) => { reads.push(id); return { events: agents.get(id)?.session.log ?? stored.get(id) ?? [] }; },
    },
    sessionController: {
      resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found', message: 'missing' } }),
      create: async () => ({ sessionId: addAgent(`session-child-000${++seq}`).id }),
      rename: async () => {},
      prompt: async () => ({ accepted: true }),
    },
  };
  apply({
    get: (key) => services[key],
    inject: () => ({ dispose() {} }),
    on: (event, fn) => { bus.on(event, fn); return () => bus.off(event, fn); },
    effect: (fn) => { const off = fn(); if (typeof off === 'function') cleanups.push(off); },
    tools: { register: (tool) => tools.set(tool.name, tool), guard() {}, get: (key) => tools.get(key) },
    logger: { info() {}, warn: (line) => warnings.push(line), error() {} },
  }, { workspaces: [repo], stateDir: state, autoResume: { enabled: false }, dagDispatch: { enabled: true }, ...config }, async (_cfg, argv) => {
    // 总览不带 --owner 查全部运行中的作业，回报检查按子会话查。
    const at = argv.indexOf('--owner');
    if (argv[0] === 'list' && argv.includes('--started-between')) {
      const rows = history.get(argv[at + 1]) ?? [];
      return { status: 'completed', total: rows.length, offset: 0, eof: !history.incomplete, next_offset: null, jobs: rows };
    }
    const owners = argv[0] === 'list' && argv.includes('running') ? [...running].filter((id) => at < 0 || argv[at + 1] === id) : [];
    return { status: 'completed', total: owners.length, offset: 0, eof: true, next_offset: null,
      jobs: owners.map((owner, i) => ({ job_id: `20261222-000000-aaaaa${i}`, status: 'running', context: { owner } })) };
  }, undefined, { deriveReport: { settleMs: 5, failedSettleMs: 5, coldStartMs: 0, ...timing } });
  const dispose = () => { for (const off of cleanups.splice(0)) off(); bus.removeAllListeners(); };
  t.after(dispose);
  const ledgerFile = path.join(state, 'derived-children.json');
  return {
    dir, state, agents, stored, tools, jobs, running, history, archived, questions, goals, warnings, reads, dispose, addAgent, ledgerFile,
    parent: agents.get(PARENT),
    ledger: () => JSON.parse(readFileSync(ledgerFile, 'utf8')),
    derive: (purpose, extra = {}) => tools.get('codex_derive_session').execute(
      { purpose, task: `${purpose}的完整任务`, context: '背景', ...extra }, { agent: agents.get(PARENT) }),
    conversations: (args = {}) => tools.get('codex_conversations').execute(args, { agent: agents.get(PARENT) }),
    // 走完一个回合再转空闲，与宿主的事件顺序一致。
    finish(id, text, { reason = { kind: 'completed' }, extra = [] } = {}) {
      const { log } = agents.get(id).session;
      const turn = log.filter((event) => event.type === 'turn/start').length + 1;
      log.push({ type: 'turn/start', data: { turn } });
      if (text) log.push({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } });
      log.push(...extra, { type: 'turn/end', time: Date.now(), data: { turn, reason } });
      this.idle(id);
    },
    // 会话留在磁盘上，但不再加载到内存。
    unload(id) {
      stored.set(id, agents.get(id).session.log);
      agents.delete(id);
    },
    idle: (id) => bus.emit('agent/status', { agent: agents.get(id), status: 'idle' }),
  };
}

test('report_back is persisted, defaults to true and is validated', async (t) => {
  const host = makeHost(t);
  const first = await host.derive('修复登录');
  const second = await host.derive('独立调研', { report_back: false });
  assert.equal(first.report_back, true);
  assert.equal(second.report_back, false);
  const ledger = host.ledger();
  assert.deepEqual({ ...ledger[first.session_id], createdAt: '' }, {
    childSessionId: first.session_id, parentSessionId: PARENT, purpose: '修复登录', reportBack: true, batchId: first.session_id, createdAt: '', status: 'running',
    pendingReport: false,    lastReportedTurn: null, lastReportedSeq: null, lastSummary: '', reportedAt: null,
  });
  assert.equal(ledger[second.session_id].reportBack, false);
  await assert.rejects(host.derive('错误参数', { report_back: 'yes' }), /report_back 必须是布尔值/);

  host.finish(second.session_id, '调研完成');
  await until(() => host.ledger()[second.session_id].status === 'completed', '不回报的子界面也更新状态');
  await quiet();
  assert.deepEqual(host.parent.received, []);
});

test('a corrupt ledger is never overwritten and the receipt says report-back is off', async (t) => {
  const host = makeHost(t);
  writeFileSync(host.ledgerFile, '{broken');
  const receipt = await host.derive('修复登录');
  assert.equal(receipt.status, 'ok');
  assert.equal(receipt.report_back, false);
  assert.match(receipt.report_back_error, /派生账本写入失败/);
  assert.equal(readFileSync(host.ledgerFile, 'utf8'), '{broken');
});

test('children report once each and the last one announces that all are done', async (t) => {
  const host = makeHost(t);
  const ids = [];
  for (const purpose of ['模块甲', '模块乙', '模块丙']) ids.push((await host.derive(purpose)).session_id);

  host.finish(ids[0], '甲已修好，token=supersecretvalue123');
  await until(() => host.parent.received.length === 1, '第一条回报');
  const [message] = host.parent.received;
  assert.match(message, /派生子界面回报：模块甲（session-child-0001）\n状态：已完成\n未并回提交：0 个/);
  assert.match(message, /甲已修好/);
  assert.doesNotMatch(message, /supersecretvalue123/);
  assert.match(message, /已完成 1\/3 个派生子界面，仍在运行：模块乙（session-child-0002）、模块丙（session-child-0003）/);

  // 空闲抖动不重复播报。
  host.idle(ids[0]);
  host.idle(ids[0]);
  await quiet();
  assert.equal(host.parent.received.length, 1);

  // 两个同时结束时串行处理，只有最后一条宣布全部完成。
  host.finish(ids[1], '乙已修好');
  host.finish(ids[2], '丙已修好');
  await until(() => host.parent.received.length === 3, '其余两条回报');
  assert.match(host.parent.received[1], /已完成 2\/3 /);
  assert.match(host.parent.received[2], /全部 3\/3 个派生子界面均已完成，可开始统一汇总\/收尾/);

  // 有新产出才再报一次。
  host.finish(ids[0], '甲又补了一处');
  await until(() => host.parent.received.length === 4, '新回合的回报');
  assert.match(host.parent.received[3], /甲又补了一处/);
});

test('no report while jobs, a DAG or a grandchild is still running', async (t) => {
  const host = makeHost(t);
  const { session_id: id } = await host.derive('并行施工');
  host.goals.set(id, { id: 'g1', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 });
  host.finish(id, '第一轮目标推进');
  await quiet();
  assert.equal(host.parent.received.length, 0, '目标还会自动开下一轮');
  host.goals.delete(id);

  const job = { id: 'bg-1', owner: id, kind: 'codex', label: 'Codex 20261222-000000-aaaaaa', status: 'running' };
  host.jobs.push(job);
  host.finish(id, '已派单，等待结果');
  await quiet();
  assert.equal(host.parent.received.length, 0, 'Harness 后台任务仍在运行');

  job.status = 'completed';
  host.running.add(id);
  host.idle(id);
  await quiet();
  assert.equal(host.parent.received.length, 0, 'runner 作业仍在运行');

  host.running.delete(id);
  const dags = path.join(host.state, 'dags');
  mkdirSync(dags, { recursive: true });
  const dag = path.join(dags, `${id}.json`);
  writeFileSync(dag, JSON.stringify({ owner: id, active: { dag_id: 'd1', status: 'active', revision: 1, max_concurrency: 1,
    nodes: [{ id: 'n1', state: 'awaiting_review', depends_on: [], job_args: {}, active_job_id: null, history: [] }] }, archived: [] }));
  host.idle(id);
  await quiet();
  assert.equal(host.parent.received.length, 0, 'DAG 未结束');
  rmSync(dag);

  const grandchild = await host.tools.get('codex_derive_session').execute(
    { purpose: '下级任务', task: '下级任务', context: '背景' }, { agent: host.agents.get(id) });
  host.idle(id);
  await quiet();
  assert.equal(host.parent.received.length, 0, '下级子界面仍在运行');
  assert.equal(host.ledger()[id].status, 'running');

  host.finish(grandchild.session_id, '下级完成');
  await until(() => host.agents.get(id).received.length === 1, '下级先回报给子界面');
  host.finish(id, '全部验收完毕');
  await until(() => host.parent.received.length === 1, '真正完成后回报');
  assert.match(host.parent.received[0], /状态：已完成[\s\S]*全部验收完毕/);
});

test('open refusals, permits and rework keep a child from being reported as done', async (t) => {
  const host = makeHost(t, { config: { plannerFallback: 'guarded' } });
  const { session_id: id } = await host.derive('处理拒答');
  const at = Date.now() / 1000;
  const row = (job_id, offset, extra) => ({ job_id, started_at: at + offset, finished_at: at + offset + 1, context: { owner: id, write: true }, ...extra });
  const expectOpen = async (count, label) => {
    await until(() => host.parent.received.length === count, label);
    assert.match(host.parent.received.at(-1), /状态：名下仍有未结案或待返工的任务，尚未完成/, label);
    assert.doesNotMatch(host.parent.received.at(-1), /全部 1\/1/);
    assert.equal(host.ledger()[id].status, 'running');
  };
  const parent = row('20261222-010000-parent', 0, { status: 'completed', execution_status: 'completed', report_status: 'valid',
    verification_status: 'needs_changes', review_status: 'needs_changes', verification: { status: 'needs_changes', time: at + 2 } });
  const refused = row('20261222-010100-refuse', 5, { status: 'failed', execution_status: 'failed', error_kind: 'model_refused',
    parent_job_id: parent.job_id, verification_status: 'unreviewed' });

  // 单独一张没有有效报告的拒答单，pendingCloseout 不收，仍不算完成。
  host.history.set(id, [{ ...refused, parent_job_id: undefined }]);
  host.finish(id, '有一单被拒答');
  await expectOpen(1, '孤立拒答单');
  host.history.set(id, [parent, refused]);
  host.finish(id, '返工轮被拒答');
  await expectOpen(2, '返工链上的拒答单');

  // 拒答轮按偏差结案后整条链闭环（2a46ae1），但许可还没收回时先不算完成。
  host.history.set(id, [parent, { ...refused, verification_status: 'accepted_deviations', review_status: 'accepted_deviations' }]);
  const permits = path.join(host.state, 'refusal-permits.json');
  writeFileSync(permits, JSON.stringify([{ job_id: refused.job_id, owner: id, issued_ms: Date.now() }]));
  host.finish(id, '正在亲自重做');
  await expectOpen(3, '临时许可仍有效');
  writeFileSync(permits, JSON.stringify([{ job_id: refused.job_id, owner: id, revoked: 'closed' }]));
  host.finish(id, '拒答单已结案');
  await until(() => host.parent.received.length === 4, '结案后的回报');
  assert.match(host.parent.received[3], /状态：已完成[\s\S]*全部 1\/1 /);
});

test('questions, failures, interruptions and user stops are told apart', async (t) => {
  const host = makeHost(t);
  const ids = [];
  for (const purpose of ['要提问', '会失败', '被停掉', '被重启打断']) ids.push((await host.derive(purpose)).session_id);

  host.questions.set(ids[0], [{ questions: [{ header: '选方案' }] }]);
  host.finish(ids[0], '请选择方案');
  await until(() => host.parent.received.length === 1, '等待输入的回报');
  assert.match(host.parent.received[0], /状态：等待输入或受阻，尚未完成/);
  assert.match(host.parent.received[0], /已完成 0\/4 /);
  assert.equal(host.ledger()[ids[0]].status, 'running');
  assert.equal(host.ledger()[ids[0]].needsInput, true);

  host.finish(ids[1], '', { reason: { kind: 'error', error: { message: '上游超时' } } });
  await until(() => host.parent.received.length === 2, '失败的回报');
  assert.match(host.parent.received[1], /状态：执行失败[\s\S]*上游超时/);

  host.finish(ids[2], '做到一半', { reason: { kind: 'aborted', reason: { kind: 'user' } } });
  await until(() => host.ledger()[ids[2]].status === 'cancelled', '用户停止只记状态');
  host.finish(ids[3], '做到一半', { reason: { kind: 'interrupted' } });
  await quiet();
  assert.equal(host.parent.received.length, 2);
  assert.equal(host.ledger()[ids[3]].status, 'running');

  // 有失败和取消时，不宣称全部完成。
  host.questions.clear();
  host.finish(ids[0], '方案已落实');
  host.finish(ids[3], '续接后做完');
  await until(() => host.parent.received.length === 4, '其余回报');
  assert.match(host.parent.received[3], /本轮 4 个派生子界面均已结束：已完成 2 个；失败 1 个：会失败[\s\S]*取消 1 个：被停掉[\s\S]*当前无运行中子界面，可开始统一汇总/);
});

test('a missing or archived parent is recorded without throwing, and a later load retries', async (t) => {
  const host = makeHost(t);
  const { session_id: id } = await host.derive('修复登录');
  const { parent } = host;
  host.agents.delete(PARENT);
  host.finish(id, '已修好');
  await until(() => host.ledger()[id].reportError === 'parent_unavailable', '父会话缺失');
  assert.equal(host.ledger()[id].status, 'completed');
  assert.equal(host.ledger()[id].lastReportedTurn, null);

  host.agents.set(PARENT, parent);
  host.archived.push(PARENT);
  host.idle(id);
  await until(() => host.ledger()[id].reportError === 'parent_archived', '父会话已归档');
  assert.deepEqual(parent.received, []);

  host.dispose();
  const reloaded = makeHost(t, { dir: host.dir, agents: host.agents });
  await until(() => parent.received.length === 1, '恢复后补报');
  assert.equal('reportError' in reloaded.ledger()[id], false);
});

test('reload resumes from the ledger: missed turns are reported, reported turns are not', async (t) => {
  const host = makeHost(t);
  const done = (await host.derive('已回报')).session_id;
  const missed = (await host.derive('重载期间完成')).session_id;
  const offline = (await host.derive('未加载的会话')).session_id;
  host.finish(done, '完成');
  await until(() => host.parent.received.length === 1, '重载前的回报');
  host.dispose();

  host.finish(missed, '重载期间做完');
  host.finish(offline, '重启前做完');
  host.stored.set(offline, host.agents.get(offline).session.log);
  host.agents.delete(offline);

  // 冷启动窗口内只看已加载的会话，不去碰可能等着 autoResume 的会话。
  const warm = makeHost(t, { dir: host.dir, agents: host.agents, stored: host.stored, timing: { coldStartMs: 60_000 } });
  await until(() => host.parent.received.length === 2, '补报重载期间的回合');
  await quiet();
  assert.equal(host.parent.received.length, 2);
  assert.match(host.parent.received[1], /重载期间做完/);
  warm.dispose();

  makeHost(t, { dir: host.dir, agents: host.agents, stored: host.stored });
  await until(() => host.parent.received.length === 3, '补报未加载的会话');
  await quiet();
  assert.equal(host.parent.received.length, 3);
  assert.match(host.parent.received[2], /全部 3\/3 /);
});

test('a parent the user stopped gets the report silently instead of being woken', async (t) => {
  const host = makeHost(t);
  const { session_id: id } = await host.derive('修复登录');
  host.parent.session.log.push({ type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
  host.finish(id, '已修好');
  await until(() => host.parent.injected.length === 1, '静默写入');
  assert.deepEqual(host.parent.received, []);
  assert.equal(host.ledger()[id].lastReportedTurn, 1);
  host.idle(id);
  await quiet();
  assert.equal(host.parent.injected.length, 1);
});

test('an earlier failed or cancelled batch does not block the next one', async (t) => {
  const host = makeHost(t);
  const aborted = { reason: { kind: 'aborted', reason: { kind: 'user' } } };
  const failed = (await host.derive('旧失败')).session_id;
  const stopped = (await host.derive('旧取消')).session_id;
  host.finish(failed, '', { reason: { kind: 'error', error: { message: '上游超时' } } });
  await until(() => host.parent.received.length === 1, '失败的回报');
  assert.match(host.parent.received[0], /本轮已完成 0\/2 [\s\S]*仍在运行：旧取消/);

  // 最后一个是用户停掉的：父会话也要知道这一轮已经收口。
  host.finish(stopped, '做到一半', aborted);
  await until(() => host.parent.received.length === 2, '收口通知');
  assert.match(host.parent.received[1], /状态：已被用户停止[\s\S]*本轮 2 个派生子界面均已结束：已完成 0 个；失败 1 个：旧失败[\s\S]*取消 1 个：旧取消[\s\S]*当前无运行中子界面，可开始统一汇总/);

  const a = (await host.derive('新甲')).session_id;
  const b = (await host.derive('新乙')).session_id;
  assert.deepEqual([host.ledger()[a].batchId, host.ledger()[b].batchId], [a, a]);
  host.finish(a, '甲完成');
  await until(() => host.parent.received.length === 3, '新甲');
  assert.match(host.parent.received[2], /本轮已完成 1\/2 [\s\S]*仍在运行：新乙/);
  // 同一批还有在运行的，后派的并入本轮。
  const c = (await host.derive('新丙')).session_id;
  assert.equal(host.ledger()[c].batchId, a);
  host.finish(b, '乙完成');
  host.finish(c, '丙完成');
  await until(() => host.parent.received.length === 5, '新批次收口');
  assert.match(host.parent.received[4], /本轮全部 3\/3 个派生子界面均已完成，可开始统一汇总\/收尾。（早先批次另有 2 个已结束，不计入本轮）/);
});

test('an earlier child that is running again still holds back the next batch', async (t) => {
  const host = makeHost(t);
  const old = (await host.derive('旧任务')).session_id;
  host.finish(old, '旧任务完成');
  await until(() => host.parent.received.length === 1, '旧任务');
  const next = (await host.derive('新任务')).session_id;
  assert.equal(host.ledger()[next].batchId, next);
  host.agents.get(old).status = 'running';
  host.finish(next, '新任务完成');
  await until(() => host.parent.received.length === 2, '新任务');
  assert.match(host.parent.received[1], /本轮已完成 1\/2 [\s\S]*仍在运行：旧任务/);
});

test('ledger entries written by 0.9.336 are still reported and do not block new batches', async (t) => {
  const host = makeHost(t);
  const old = (await host.derive('旧版完成未回报')).session_id;
  host.dispose();
  host.finish(old, '旧版做完');
  host.unload(old);
  const { batchId, pendingReport, ...legacy } = host.ledger()[old];
  writeFileSync(host.ledgerFile, JSON.stringify({ 'session-legacy-failed': { ...legacy, childSessionId: 'session-legacy-failed', purpose: '旧版失败', status: 'failed', reportedAt: '2026-12-22T00:00:00.000Z' },
    [old]: { ...legacy, status: 'completed', lastSummary: '旧版做完' } }));
  const reloaded = makeHost(t, { dir: host.dir, agents: host.agents, stored: host.stored });
  await until(() => host.parent.received.length === 1, '补报旧条目');
  assert.match(host.parent.received[0], /旧版做完[\s\S]*失败 1 个：旧版失败/);
  const { session_id: next } = await reloaded.derive('升级后新派');
  assert.equal(reloaded.ledger()[next].batchId, next);
});

test('a restart between finishing and delivery does not lose the report', async (t) => {
  const host = makeHost(t, { timing: { coldStartMs: 60_000 } });
  const id = (await host.derive('重启前完成')).session_id;
  const early = (await host.derive('等待期内重启')).session_id;
  // 父会话还没加载、又在冷启动窗口内：结论已落盘，但还没投递。
  host.agents.delete(PARENT);
  host.finish(id, '成果在此，token=supersecretvalue123');
  await until(() => host.ledger()[id].status === 'completed', '结论落盘');
  assert.equal(host.ledger()[id].pendingReport, true);
  // 另一个刚转空闲、还没过等待期。
  host.finish(early, '刚做完');
  assert.equal(host.ledger()[early].pendingReport, true);
  host.dispose();
  host.unload(id);
  host.unload(early);
  host.agents.set(PARENT, host.parent);

  // 宽限期内不读未加载的会话，不干扰 autoResume。
  const warm = makeHost(t, { dir: host.dir, agents: host.agents, stored: host.stored, timing: { coldStartMs: 60_000, sweepMs: 10 } });
  await quiet();
  assert.deepEqual(warm.reads.filter((sid) => sid === id || sid === early), []);
  assert.equal(host.parent.received.length, 0);
  warm.dispose();

  const after = makeHost(t, { dir: host.dir, agents: host.agents, stored: host.stored, timing: { sweepMs: 10 } });
  await until(() => host.parent.received.length === 2, '两条补报');
  assert.match(host.parent.received[0], /状态：已完成[\s\S]*成果在此/);
  assert.doesNotMatch(host.parent.received[0], /supersecretvalue123/);
  assert.match(host.parent.received[1], /全部 2\/2 /);
  await quiet();
  assert.equal(host.parent.received.length, 2, '后续巡检不重复');
  assert.equal(host.agents.has(id), false, '补报不加载子会话');
  after.dispose();

  const again = makeHost(t, { dir: host.dir, agents: host.agents, stored: host.stored, timing: { sweepMs: 10 } });
  await quiet();
  assert.equal(host.parent.received.length, 2, '再次重启不重复');
  assert.equal(again.ledger()[id].pendingReport, false);
});

test('an unloaded child is rechecked until its jobs end, reading its log only once', async (t) => {
  const host = makeHost(t);
  const busy = (await host.derive('作业未完')).session_id;
  const cut = (await host.derive('被重启打断')).session_id;
  const goal = (await host.derive('目标没走完')).session_id;
  host.dispose();
  host.finish(busy, '作业完成后的结论');
  host.finish(cut, '做到一半', { reason: { kind: 'interrupted' } });
  host.finish(goal, '第一轮', { extra: [{ type: 'goal/change', data: { operation: 'create', goal: { id: 'g1', phase: 'active' } } }] });
  for (const id of [busy, cut, goal]) host.unload(id);

  const next = makeHost(t, { dir: host.dir, agents: host.agents, stored: host.stored, timing: { sweepMs: 10 } });
  next.running.add(busy);
  await until(() => host.parent.received.length === 1, '未走完的目标');
  assert.match(host.parent.received[0], /目标没走完[\s\S]*状态：等待输入或受阻，尚未完成/);
  await quiet();
  assert.equal(host.parent.received.length, 1, '作业在跑、被打断的都不回报');
  next.running.delete(busy);
  await until(() => host.parent.received.length === 2, '作业结束后的补报');
  assert.match(host.parent.received[1], /作业完成后的结论/);
  assert.equal(next.ledger()[cut].status, 'running');
  for (const id of [busy, cut, goal]) assert.equal(next.reads.filter((sid) => sid === id).length, 1);
});

test('the same check failure is logged once until it recovers', async (t) => {
  const host = makeHost(t, { config: { plannerFallback: 'guarded' }, timing: { sweepMs: 10 } });
  const id = (await host.derive('许可损坏')).session_id;
  const permits = path.join(host.state, 'refusal-permits.json');
  const count = (pattern) => host.warnings.filter((line) => pattern.test(line)).length;
  writeFileSync(permits, '{}');
  host.finish(id, '做完了');
  await until(() => count(/回报检查失败：拒答许可记录格式错误/) === 1, '第一次警告');
  await quiet();
  assert.equal(count(/回报检查失败/), 1);
  assert.equal(host.parent.received.length, 0);

  // 换一个原因另打一次。
  rmSync(permits);
  host.history.incomplete = true;
  await until(() => count(/回报检查失败：任务历史不完整/) === 1, '另一个原因');
  await quiet();
  assert.equal(count(/回报检查失败/), 2);

  // 恢复后清除记录，再次损坏时重新提示。
  host.history.incomplete = false;
  await until(() => host.parent.received.length === 1, '恢复后回报');
  writeFileSync(permits, '{}');
  host.finish(id, '又做了一轮');
  await until(() => count(/回报检查失败：拒答许可记录格式错误/) === 2, '恢复后再次损坏');
  await quiet();
  assert.equal(count(/回报检查失败/), 3);
});

test('the minute-by-minute permit cleanup logs a corrupt permit file once until it recovers', async (t) => {
  const ticks = [];
  const { setInterval: real } = globalThis;
  globalThis.setInterval = (fn, ms, ...rest) => { if (ms === 60_000) ticks.push(fn); return real(fn, ms, ...rest); };
  let host;
  try { host = makeHost(t, { config: { plannerFallback: 'guarded' } }); } finally { globalThis.setInterval = real; }
  const tick = async () => { for (const fn of ticks) fn(); await new Promise((resolve) => setTimeout(resolve, 20)); };
  const count = () => host.warnings.filter((line) => /清理拒答许可失败/.test(line)).length;
  const permits = path.join(host.state, 'refusal-permits.json');
  writeFileSync(permits, '{}');
  for (let i = 0; i < 3; i++) await tick();
  assert.equal(count(), 1);
  rmSync(permits);
  await tick();
  writeFileSync(permits, '{}');
  await tick();
  assert.equal(count(), 2);
});

test('an unreadable ledger is logged once', async (t) => {
  const host = makeHost(t, { timing: { sweepMs: 10 } });
  writeFileSync(host.ledgerFile, '{broken');
  await quiet();
  assert.equal(host.warnings.filter((line) => /派生账本不可读/.test(line)).length, 1);
});

test('codex_conversations exposes lineage fields and children_only', async (t) => {
  const host = makeHost(t);
  host.addAgent('session-unrelated');
  const a = (await host.derive('模块甲')).session_id;
  const b = (await host.derive('模块乙', { report_back: false })).session_id;
  host.finish(a, '甲已修好');
  await until(() => host.parent.received.length === 1, '回报');
  host.running.add(b);

  const all = await host.conversations();
  const unrelated = all.conversations.find((c) => c.session_id === 'session-unrelated');
  assert.ok(unrelated);
  assert.equal('parent_id' in unrelated, false);
  assert.equal(all.conversations.find((c) => c.session_id === a).is_derived_child, true);

  const { conversations } = await host.conversations({ children_only: true });
  assert.deepEqual(conversations.map((c) => c.session_id).sort(), [a, b]);
  const [ca, cb] = [a, b].map((id) => conversations.find((c) => c.session_id === id));
  assert.deepEqual([ca.parent_id, ca.is_derived_child, ca.report_back, ca.derived_status, ca.active_jobs, ca.last_summary, ca.needs_input],
    [PARENT, true, true, 'completed', 0, '甲已修好', false]);
  assert.ok(Date.parse(ca.reported_at));
  assert.deepEqual([cb.report_back, cb.derived_status, cb.active_jobs, cb.reported_at, cb.last_summary], [false, 'running', 1, null, null]);
  await assert.rejects(host.conversations({ children_only: 'yes' }), /children_only 必须是布尔值/);
});

test('settledTurn ignores an open turn and text from already reported turns', () => {
  const say = (turn, text) => ({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } });
  const end = (turn) => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  const log = [{ type: 'turn/start', data: { turn: 1 } }, say(1, '旧'), end(1), { type: 'turn/start', data: { turn: 2 } }];
  assert.equal(settledTurn(log), null);
  log.push(end(2));
  assert.equal(settledTurn(log).text, '旧');
  assert.equal(settledTurn(log, { turn: 1, seq: 2 }).text, '');
  assert.equal(settledTurn(log, { turn: 2, seq: 4 }), null);
});
