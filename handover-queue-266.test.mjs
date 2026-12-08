// 0.9.266：面板在回合运行中点“交接”时排队，回合结束、会话空闲后按原请求交接一次。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAliases, processHandoverRequest, registerHandoverRequests } from './handover.mjs';

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
// 等下一份交接结果写出（onResult），最多 5 秒。
const settled = async (h, count = h.results.length + 1) => {
  for (const end = Date.now() + 5_000; h.results.length < count && Date.now() < end;) await tick();
  assert.ok(h.results.length >= count, 'no hand-over result in time');
};
const abortedByUser = { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } };

function host(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-hq-'));
  writeFileSync(path.join(root, 'handover.json'), JSON.stringify({ links: {} }));
  const agents = new Map();
  const goalsByAgent = new Map();
  const prompts = [];
  const calls = [];
  const listeners = [];
  const disposers = [];
  let next = 0;
  const agent = (id, status = 'idle') => {
    const value = { id, status, session: { header: { cwd: '/work/p' }, log: [] } };
    agents.set(id, value);
    return value;
  };
  const goals = {
    get: (x) => goalsByAgent.get(x),
    pause: (x, ref) => { calls.push(['pause', x.id, ref.revision]); const g = { ...goalsByAgent.get(x), phase: 'paused', revision: ref.revision + 1 }; goalsByAgent.set(x, g); return g; },
    resume: (x, ref) => { calls.push(['resume', x.id, ref.revision]); goalsByAgent.set(x, { ...goalsByAgent.get(x), phase: 'active' }); },
    create: (x, request) => goalsByAgent.set(x, { id: 'G2', revision: 1, phase: 'active', ...request }),
  };
  const controller = {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found', message: 'no' } }),
    create: async () => { const id = `session-N${++next}`; agent(id); return { sessionId: id }; },
    prompt: async (request) => { prompts.push(request); },
  };
  const ctx = {
    get: (name) => ({ goals, sessionController: controller })[name],
    on: (name, fn) => { if (name === 'agent/status') listeners.push(fn); },
    effect: (fn) => { disposers.push(fn()); },
    logger: { warn: (message) => { throw new Error(message); } },
  };
  let jobs = [];
  const results = [];
  const deps = { aliases: createAliases(root), since: 0, deliverWaitMs: 50, sessionJobs: async () => jobs,
    pendingOf: () => ({ unreviewed: [], needsChanges: [] }), onResult: (r) => results.push(r) };
  t.after(() => { for (const d of disposers) d?.(); rmSync(root, { recursive: true, force: true }); });
  const request = (body) => {
    writeFileSync(path.join(root, 'handover-request.json'), JSON.stringify(body));
    return processHandoverRequest({ ctx, directory: root, ...deps });
  };
  // 模拟热重载：先停掉旧实例（宿主撤销它的 effect 和监听），再注册新实例。
  const register = () => {
    for (const d of disposers.splice(0)) d?.();
    listeners.length = 0;
    registerHandoverRequests({ ctx, directory: root, ...deps });
  };
  const idle = (a) => { a.status = 'idle'; for (const fn of listeners) fn({ agent: a, status: 'idle' }); };
  const queue = () => existsSync(path.join(root, 'handover-queue.json')) ? JSON.parse(readFileSync(path.join(root, 'handover-queue.json'), 'utf8')).sessions : {};
  const lastResult = () => JSON.parse(readFileSync(path.join(root, 'handover-result.json'), 'utf8'));
  return { root, agent, agents, goalsByAgent, prompts, calls, deps, request, register, idle, queue, lastResult, results,
    setJobs: (value) => { jobs = value; } };
}

const panel = (sessionId, note) => ({ sessionId, ...(note ? { note } : {}), origin: 'panel', requestedAt: '2026-12-08T10:00:00.000Z' });

test('a panel hand-over during a running turn is queued once instead of refused', async (t) => {
  const h = host(t);
  const a = h.agent('session-A', 'running');
  const first = await h.request(panel('session-A', '先收尾'));
  assert.equal(first.status, 'queued');
  assert.equal(first.reason, undefined);
  assert.equal(h.lastResult().status, 'queued');
  assert.deepEqual(Object.keys(h.queue()), ['session-A']);
  assert.equal(h.queue()['session-A'].note, '先收尾');
  assert.equal(h.queue()['session-A'].logStart, a.session.log.length);
  // 同一会话再点：不重复排队，原备注不被覆盖。
  const again = await h.request(panel('session-A', '另一句'));
  assert.deepEqual([again.status, again.alreadyQueued], ['queued', true]);
  assert.equal(h.queue()['session-A'].note, '先收尾');
  assert.equal(h.prompts.length, 0);
});

test('file-channel, auto and adopt requests keep the turn_running refusal and never queue', async (t) => {
  const h = host(t);
  h.agent('session-A', 'running');
  h.agent('session-B');
  assert.equal((await h.request({ sessionId: 'session-A' })).reason, 'turn_running');
  assert.equal((await h.request({ sessionId: 'session-A', origin: 'auto' })).reason, 'turn_running');
  assert.equal((await h.request({ sessionId: 'session-A', origin: 'confirm' })).reason, 'turn_running');
  assert.equal((await h.request({ adopt: { from: 'session-A', to: 'session-B' }, origin: 'panel' })).reason, 'turn_running');
  assert.equal((await h.request({ sessionId: 'session-A', origin: 'panel', force: true })).status !== 'queued', true);
  assert.deepEqual(h.queue(), {});
});

test('the queued hand-over runs once with the original note when the turn ends, pausing the goal loop synchronously', async (t) => {
  const h = host(t);
  const a = h.agent('session-A', 'running');
  h.goalsByAgent.set(a, { id: 'G1', revision: 3, phase: 'active', activation: 'armed', objective: '完成迁移' });
  h.register();
  assert.equal((await h.request(panel('session-A', '先收尾 J1'))).status, 'queued');
  a.session.log.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
  h.idle(a);
  // 空闲事件里同步暂停目标，抢在宿主排下一轮之前。
  assert.deepEqual(h.calls, [['pause', 'session-A', 3]]);
  await settled(h, 2);
  const result = h.lastResult();
  assert.equal(result.status, 'handed_over');
  assert.deepEqual([result.from, result.to, result.origin, result.requestedAt], ['session-A', 'session-N1', 'panel', '2026-12-08T10:00:00.000Z']);
  assert.ok(readFileSync(result.briefPath, 'utf8').includes('先收尾 J1'));
  // 暂停的那一版目标在继任会话重建。
  assert.equal(h.goalsByAgent.get(h.agents.get('session-N1')).objective, '完成迁移');
  assert.deepEqual(h.queue(), {});
  assert.equal(h.results.at(-1).status, 'handed_over');
  // 只执行一次：再空闲不会再交接。
  h.idle(a);
  await tick();
  assert.deepEqual([h.prompts.length, h.results.length], [1, 2]);
});

test('stopping the turn while queued cancels the hand-over and reports user_stopped', async (t) => {
  const h = host(t);
  const a = h.agent('session-A', 'running');
  h.goalsByAgent.set(a, { id: 'G1', revision: 3, phase: 'active', activation: 'armed', objective: '完成迁移' });
  h.register();
  assert.equal((await h.request(panel('session-A'))).status, 'queued');
  a.session.log.push(abortedByUser);
  h.idle(a);
  await settled(h, 2);
  const result = h.lastResult();
  assert.deepEqual([result.status, result.reason, result.from, result.origin], ['cancelled', 'user_stopped', 'session-A', 'panel']);
  assert.deepEqual(h.queue(), {});
  assert.deepEqual([h.prompts.length, h.calls], [0, []]);
  assert.equal(h.goalsByAgent.get(a).phase, 'active');
});

test('other refusals at run time are reported as usual and the paused goal is resumed', async (t) => {
  const h = host(t);
  const a = h.agent('session-A', 'running');
  h.goalsByAgent.set(a, { id: 'G1', revision: 3, phase: 'active', activation: 'armed', objective: '完成迁移' });
  h.register();
  assert.equal((await h.request(panel('session-A'))).status, 'queued');
  h.setJobs([{ job_id: 'J9', execution_status: 'running' }]);
  h.idle(a);
  await settled(h, 2);
  const result = h.lastResult();
  assert.deepEqual([result.status, result.reason, result.running], ['refused', 'jobs_running', ['J9']]);
  assert.deepEqual(h.queue(), {});
  assert.deepEqual(h.calls, [['pause', 'session-A', 3], ['resume', 'session-A', 4]]);
  assert.equal(h.goalsByAgent.get(a).phase, 'active');
});

test('a queued hand-over survives a plugin reload and runs when the new instance finds the session idle', async (t) => {
  const h = host(t);
  const a = h.agent('session-A', 'running');
  assert.equal((await h.request(panel('session-A', '重载后继续'))).status, 'queued');
  // 新实例（热重载）启动时会话已经空闲。
  a.status = 'idle';
  h.register();
  await settled(h, 2);
  assert.equal(h.lastResult().status, 'handed_over');
  assert.deepEqual(h.queue(), {});
  // 重载期间用户停止了回合：新实例启动时取消并回报。
  const b = h.agent('session-B', 'running');
  assert.equal((await h.request(panel('session-B'))).status, 'queued');
  b.session.log.push(abortedByUser);
  b.status = 'idle';
  h.register();
  await settled(h, 4);
  assert.deepEqual([h.lastResult().from, h.lastResult().status, h.lastResult().reason], ['session-B', 'cancelled', 'user_stopped']);
  // 会话已不存在：明确回报，不静默丢弃。
  writeFileSync(path.join(h.root, 'handover-queue.json'), JSON.stringify({ sessions: { 'session-Z': { note: '', origin: 'panel', requestedAt: '2026-12-08T10:00:00.000Z', logStart: 0 } } }));
  h.register();
  await settled(h, 5);
  assert.deepEqual([h.lastResult().from, h.lastResult().reason], ['session-Z', 'session_not_found']);
  assert.deepEqual(h.queue(), {});
});

test('handover-pending lists sessions with a queued panel hand-over', async (t) => {
  const { handoverPendingSessions } = await import('./index.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-hq-pending-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'handover-queue.json'), JSON.stringify({ sessions: { 'session-Q': { origin: 'panel' } } }));
  assert.deepEqual(handoverPendingSessions(root), ['session-Q']);
});
