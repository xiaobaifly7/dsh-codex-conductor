import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AUTO_ANSWER_DEFAULTS, registerAutoAnswer } from './autoanswer.mjs';
import { createHistoryTracker } from './handover.mjs';
import { apply } from './index.mjs';
import { createPanelApi, PANEL_PATH } from './panel.mjs';

const MINUTE = 60_000;
const epoch = Date.UTC(2026, 0, 1);
const fixtureDirectory = (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conductor-auto-answer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
const choice = (label, description) => ({ label, description });
const question = (options = [choice('方案 A'), choice('方案 B')], fields = {}) => ({
  id: 'choice', question: '本次采用哪个方案？', options, ...fields,
});
const humanAnswer = { answers: [{ id: 'choice', selected: ['方案 B'] }] };
const flush = () => new Promise(setImmediate);

test('audit271: defer respects manual exclusions', async (context) => {
  const tick = clock(context);
  const fixture = host(context, { allowSubagents: true, settings: { whenRisky: 'defer', excludeSessions: ['session-a'], subagents: false } });
  const panel = fixture.load();
  const risky = question(undefined, { detail: '删除' });
  const pending = [
    fixture.open([risky]),
    fixture.open([risky], { owner: fixture.session('session-child', 'subagent') }),
    fixture.open([{ ...risky, intent: { kind: 'approval' } }], { owner: fixture.session('session-approval') }),
  ];
  tick();
  await flush();
  assert.deepEqual(panel.snapshot().pending.map(item => item.reason), Array(3).fill('excluded'));
  for (const request of pending) { request.submit(humanAnswer); await request.result; }
});

test('audit271: ignore negated recommendations', async (context) => {
  const tick = clock(context);
  const fixture = host(context);
  fixture.load();
  const pending = fixture.open([
    question([choice('A', '不推荐'), choice('B', '推荐')]),
    question([choice('C', 'not recommended'), choice('D', 'Recommended')], { id: 'multi', multiSelect: true }),
  ]);
  tick();
  assert.deepEqual((await pending.result).answers.map(answer => answer.selected), [['B'], ['D']]);
});

function host(t, options = {}) {
  const { directory = fixtureDirectory(t), settings = {}, serviceAvailable = true, allowSubagents = false, allowed } = options;
  const listeners = new Map();
  const agents = new Map();
  const projections = new Map();
  const service = {
    ask() {},
    assertLiveRoot(agent) {
      if (agents.get(agent.id) !== agent) throw Object.assign(new Error('not live'), { code: 'CALLER_NOT_LIVE' });
      if (!allowSubagents && agent.session.header.origin === 'subagent') {
        throw Object.assign(new Error('subagent origin'), { code: 'DELEGATED_CALLER' });
      }
    },
    continued: (agent) => (projections.get(agent.session) ?? []).filter(({ state }) => state === 'continued'),
    answer: t.mock.fn((agent, callId, { answers }) => {
      service.assertLiveRoot(agent);
      const call = service.continued(agent).find((item) => item.callId === callId);
      if (!call) return false;
      assert.deepEqual(answers.map(({ id }) => id).sort(), call.questions.map(({ id }) => id).sort());
      return true;
    }),
  };
  const registry = { get: (id) => agents.get(id), list: () => [...agents.values()] };
  const services = { agents: registry, userQuestions: service };
  let dispose;
  const scope = {
    root: {}, get: (name) => services[name],
    on: (event, fn, options) => listeners.set(event, { fn, options }),
    effect: (fn) => { dispose = fn(); },
  };
  const ctx = { inject: t.mock.fn((names, fn) => {
    assert.deepEqual(names, ['userQuestions']);
    if (serviceAvailable) fn(scope);
  }) };
  function unload() { dispose?.(); dispose = undefined; listeners.clear(); }
  t.after(unload);
  const load = (module = registerAutoAnswer) => module({ ctx, settings: { ...AUTO_ANSWER_DEFAULTS, afterMinutes: 1, ...settings }, directory, allowed });
  function emit(event, ...args) { return listeners.get(event)?.fn(...args); }
  function session(id = 'session-a', origin = 'new') {
    const session = { id, header: { origin }, log: [] };
    const agent = { id, session, inbox: { nextStep: [], nextTurn: [] } };
    agents.set(id, agent);
    return agent;
  }
  const agent = session();
  function open(questions = [question()], { owner = agent, wait } = {}) {
    if (serviceAvailable) service.assertLiveRoot(owner);
    const controller = new AbortController();
    const provider = Promise.withResolvers();
    const request = { agent: owner, questions, signal: controller.signal, wait };
    let providerSignal;
    const next = t.mock.fn(() => {
      providerSignal = request.signal;
      providerSignal.addEventListener('abort', () => provider.reject(providerSignal.reason), { once: true });
      return provider.promise;
    });
    const listener = listeners.get('user-questions/request');
    if (listener) assert.deepEqual(listener.options, { global: true, prepend: true });
    const result = listener ? listener.fn(request, next) : next();
    assert.equal(next.mock.callCount(), 1);
    return { result, submit: provider.resolve, cancel: () => controller.abort(new Error('cancelled by user')),
      providerSignal, signal: controller.signal };
  }
  function publish(owner, type, data, time = Date.now()) {
    const event = { type, data, time, seq: owner.session.log.length };
    owner.session.log.push(event);
    emit('session/event', owner.session, event);
  }
  function continued(callId, at, { owner = agent, questions = [question()], turn = 1 } = {}) {
    publish(owner, 'tool/call', { name: 'ask_user_question', callId, turn }, at);
    const active = projections.get(owner.session) ?? [];
    projections.set(owner.session, [...active, { callId, questions, state: 'continued' }]);
    publish(owner, 'tool/result', { turn, message: { toolCallId: callId } });
  }
  return { service, ctx, listeners, load, unload, open, emit, publish, continued, session, agent, agents,
    directory, file: path.join(directory, 'auto-answer-history.jsonl') };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  return (ms = MINUTE) => t.mock.timers.tick(ms);
}

test('a human answer before the deadline settles the wait without recording an auto-answer', async (t) => {
  const tick = clock(t), h = host(t), panel = h.load();
  const pending = h.open();
  tick(MINUTE - 1);
  pending.submit(humanAnswer);
  assert.equal(await pending.result, humanAnswer);
  tick(MINUTE);
  assert.equal(panel.snapshot().pending.length, 0);
  assert.equal(existsSync(h.file), false);
});

test('single choice picks the first marked label or description and marks the answer as automatic', async (t) => {
  const tick = clock(t), h = host(t), panel = h.load();
  const pending = h.open([question([choice('首项'), choice('方案 A', 'RECOMMENDED'), choice('方案 B（推荐）')])]);
  tick();
  const { answers } = await pending.result;
  assert.deepEqual(answers, [{ id: 'choice', selected: ['方案 A'],
    custom: '（用户超过 1 分钟未回答，已自动选择推荐项；用户回来后可能会修正。）' }]);
  assert.equal(pending.providerSignal.aborted, true);
  assert.equal(pending.signal.aborted, false);
  await flush();
  assert.equal(panel.snapshot().recent[0].reason, 'marked_recommended');
  assert.equal(panel.snapshot().recent[0].waitedMinutes, 1);
});

test('a batch answers every item using marked multi-select choices, first-option fallback and configured free text', async (t) => {
  const tick = clock(t), h = host(t, { settings: { freeText: '按最小改动继续。' } }), panel = h.load();
  const pending = h.open([
    question(),
    question([choice('原始'), choice('蓝色(推荐)'), choice('灰色', '推荐')], { id: 'multi', multiSelect: true }),
    question([choice('单项'), choice('其余')], { id: 'multi-fallback', multiSelect: true }),
    { id: 'text', question: '有什么偏好？' },
  ]);
  tick();
  const { answers } = await pending.result;
  assert.deepEqual(answers.map(({ id, selected }) => [id, selected]), [
    ['choice', ['方案 A']], ['multi', ['蓝色(推荐)', '灰色']], ['multi-fallback', ['单项']], ['text', []],
  ]);
  assert.equal(answers[3].custom, '按最小改动继续。');
  assert.equal(answers.filter(({ custom }) => custom?.includes('未回答')).length, 1);
  await flush();
  assert.deepEqual(panel.snapshot().recent.map(({ reason }) => reason), ['free_text', 'first_option', 'marked_recommended', 'first_option']);
});

test('a risky option blocks the whole batch and only records a skip if the deadline passes', async (t) => {
  const tick = clock(t), h = host(t), panel = h.load();
  const pending = h.open([question(), question([choice('保留'), choice('替换', '会 FORCE_PUSH')], { id: 'risky' })]);
  assert.equal(panel.snapshot().pending[0].reason, 'risky');
  assert.equal(existsSync(h.file), false);
  tick();
  await flush();
  assert.equal(pending.providerSignal.aborted, false);
  assert.deepEqual(panel.snapshot().recent.map(({ reason, selected }) => [reason, selected]), [
    ['skipped_risky', []], ['skipped_risky', []],
  ]);
  assert.equal(await panel.act(panel.snapshot().pending[0].id, 'answer'), false);
  pending.submit(humanAnswer);
  await pending.result;
});

test('whenRisky defer answers risky and owner-only questions with a deferral after the wait, the rest as usual', async (t) => {
  const tick = clock(t), h = host(t, { settings: { whenRisky: 'defer' } }), panel = h.load();
  const batch = h.open([question(), question([choice('删除旧目录'), choice('先不删，保留', '稍后再说')], { id: 'risky' })]);
  const bare = h.session('session-b');
  const owner = h.open([question([choice('删除全部记录（推荐）'), choice('另存一份')], { question: '[owner_only] 怎么处理？' })], { owner: bare });
  tick();
  const answered = await batch.result;
  assert.deepEqual(answered.answers[0].selected, ['方案 A']);
  assert.deepEqual(answered.answers[1].selected, ['先不删，保留']);
  assert.match(answered.answers[1].custom, /不执行这一步/);
  const ownerOnly = (await owner.result).answers[0];
  assert.deepEqual([ownerOnly.selected, /不执行这一步/.test(ownerOnly.custom)], [[], true]);
  await flush();
  assert.deepEqual(panel.snapshot().recent.map(({ reason }) => reason).sort(),
    ['deferred_owner_only', 'deferred_risky', 'first_option'].sort());
});

test('a custom risk pattern applies to question text and an empty pattern disables risk matching', async (t) => {
  const tick = clock(t);
  const guarded = host(t, { settings: { riskyPattern: '风险示例' } }), guardedPanel = guarded.load();
  const pending = guarded.open([question(undefined, { question: '风险示例？' })]);
  const permissive = host(t, { settings: { riskyPattern: '' } }), permissivePanel = permissive.load();
  const proceed = permissive.open([question([choice('覆盖现有示例')])]);
  tick();
  assert.deepEqual((await proceed.result).answers[0].selected, ['覆盖现有示例']);
  await flush();
  assert.equal(guardedPanel.snapshot().recent[0].reason, 'skipped_risky');
  assert.equal(permissivePanel.snapshot().recent[0].reason, 'first_option');
  pending.submit(humanAnswer);
  await pending.result;
});

test('owner-only marker skips auto-answer without an intent', async (t) => {
  const tick = clock(t), h = host(t, { settings: { riskyPattern: '' } }), panel = h.load();
  const pending = h.open([question(undefined, { question: '[owner_only] 请选择。' })]);
  tick();
  await flush();
  assert.equal(panel.snapshot().recent[0]?.reason, 'skipped_owner_only');
  assert.equal(pending.providerSignal.aborted, false);
  pending.submit(humanAnswer);
  assert.deepEqual(await pending.result, humanAnswer);
});

test('excluded sessions and host review or approval intents stay manual even with no risk pattern', async (t) => {
  const tick = clock(t), h = host(t, { allowSubagents: true,
    settings: { riskyPattern: '', excludeSessions: ['session-a'], subagents: false } }), panel = h.load();
  const pending = [
    h.open(), h.open([question()], { owner: h.session('session-child', 'subagent') }),
    h.open([question(undefined, { detail: '计划详情', intent: { kind: 'plan-review', approve: '方案 A' } })], { owner: h.session('session-review') }),
    h.open([question([choice('允许'), choice('拒绝')], {
      detail: '范围说明', intent: { kind: 'approval', approve: '允许', reject: '拒绝' },
    })], { owner: h.session('session-approval') }),
  ];
  assert.deepEqual(panel.snapshot().pending.map(({ reason }) => reason), Array(4).fill('excluded'));
  tick();
  await flush();
  assert.deepEqual(panel.snapshot().recent.map(({ reason }) => reason), Array(4).fill('skipped_excluded'));
  for (const request of pending) { request.submit(humanAnswer); await request.result; }
});

test('the 0.2.2-rc.3 origin restriction applies to restored subagents and permits ordinary forks', (t) => {
  const tick = clock(t), h = host(t), child = h.session('session-child', 'subagent'), fork = h.session('session-fork', 'fork');
  fork.session.header.parentSession = h.agent.id;
  assert.throws(() => h.open([question()], { owner: child }), { code: 'DELEGATED_CALLER' });
  h.continued('call-child', epoch, { owner: child });
  h.continued('call-fork', epoch, { owner: fork });
  const panel = h.load();
  assert.deepEqual(panel.snapshot().pending.map(({ sessionId }) => sessionId), ['session-fork']);
  tick();
  assert.equal(h.service.answer.mock.callCount(), 1);
  assert.deepEqual(h.service.answer.mock.calls[0].arguments.slice(0, 2), [fork, 'call-fork']);
});

test('the disabled setting never injects and an absent service never registers an observer', async (t) => {
  const tick = clock(t);
  for (const opts of [{ settings: { enabled: false } }, { serviceAvailable: false }]) {
    const h = host(t, opts), panel = h.load(), pending = h.open();
    assert.equal(h.ctx.inject.mock.callCount(), opts.serviceAvailable === false ? 1 : 0);
    assert.equal(h.listeners.size, 0);
    tick();
    assert.deepEqual(panel.snapshot(), { enabled: opts.serviceAvailable === false, available: false, afterMinutes: 1, pending: [], recent: [] });
    assert.equal(existsSync(h.file), false);
    pending.submit(humanAnswer);
    await pending.result;
  }
});

test('aborting a wait or disposing the owning agent cancels the timer', async (t) => {
  const tick = clock(t), h = host(t), panel = h.load();
  const aborted = h.open(), disposed = h.open([question()], { owner: h.session('session-disposed') });
  aborted.cancel();
  await assert.rejects(aborted.result, /cancelled by user/);
  const owner = h.agents.get('session-disposed');
  h.agents.delete(owner.id);
  h.emit('agent/disposed', { agent: owner });
  tick();
  assert.equal(panel.snapshot().pending.length, 0);
  assert.equal(existsSync(h.file), false);
  disposed.cancel();
  await assert.rejects(disposed.result, /cancelled by user/);
});

test('hot reload keeps the original foreground wait and original deadline', async (t) => {
  const tick = clock(t), h = host(t);
  const panel = h.load(), pending = h.open(), { id } = panel.snapshot().pending[0];
  tick(30_000);
  h.unload();
  const fresh = await import('./autoanswer.mjs?reload-test');
  const reloaded = h.load(fresh.registerAutoAnswer);
  assert.equal(reloaded.snapshot().pending[0].id, id);
  assert.equal(reloaded.snapshot().pending[0].remainingMinutes, 0.5);
  tick(29_999);
  assert.equal(pending.providerSignal.aborted, false);
  tick(1);
  assert.deepEqual((await pending.result).answers[0].selected, ['方案 A']);
});

test('restored continued questions use the tool call time and wait another 30 seconds if overdue', async (t) => {
  const tick = clock(t), h = host(t);
  h.continued('call-overdue', epoch - 2 * MINUTE);
  h.continued('call-in-time', epoch - 15_000, { turn: 2 });
  const panel = h.load();
  assert.deepEqual(panel.snapshot().pending.map(({ waitedMinutes, remainingMinutes }) => [waitedMinutes, remainingMinutes]), [[2, 0.5], [0.3, 0.8]]);
  tick(29_999);
  assert.equal(h.service.answer.mock.callCount(), 0);
  tick(1);
  assert.equal(h.service.answer.mock.callCount(), 1);
  assert.deepEqual(h.service.answer.mock.calls[0].arguments.slice(0, 2), [h.agent, 'call-overdue']);
  tick(15_000);
  assert.equal(h.service.answer.mock.calls[1].arguments[1], 'call-in-time');
});

test('a timed foreground question that becomes continued keeps its original deadline', async (t) => {
  const tick = clock(t), h = host(t), panel = h.load();
  h.publish(h.agent, 'tool/call', { name: 'ask_user_question', callId: 'call-a', turn: 1 });
  const pending = h.open([question()], { wait: { callId: 'call-a', timed: true } });
  tick(30_000);
  pending.cancel();
  await assert.rejects(pending.result, /cancelled by user/);
  h.continued('call-a', epoch);
  assert.equal(panel.snapshot().pending[0].remainingMinutes, 0.5);
  tick(30_000);
  assert.equal(h.service.answer.mock.calls[0].arguments[1], 'call-a');
});

test('a queued human reply or a stopped turn cancels continued-question automation', async (t) => {
  const tick = clock(t), h = host(t), panel = h.load();
  h.continued('call-replied', epoch, { turn: 1 });
  h.continued('call-stopped', epoch, { turn: 2 });
  const message = { source: { kind: 'user-question-reply', callId: 'call-replied' } };
  h.agent.inbox.nextStep.push(message);
  h.emit('agent/inbox/inserted', { agent: h.agent, message });
  h.publish(h.agent, 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } });
  h.publish(h.agent, 'tool/result', { turn: 3, message: { toolCallId: 'unrelated' } });
  assert.equal(panel.snapshot().pending.length, 0);
  tick();
  assert.equal(h.service.answer.mock.callCount(), 0);
  assert.equal(existsSync(h.file), false);
});

for (const restored of [false, true]) test(`${restored ? 'restored' : 'continued'} earlier-turn questions stay stopped after a later human message`, async (t) => {
  const tick = clock(t);
  const history = createHistoryTracker({ threshold: () => 0 });
  t.after(() => history.flush());
  const h = host(t, { settings: { whenRisky: 'defer' }, allowed: (agent, askedAt) => history.allowsAutomatic(agent, askedAt) });
  let panel = restored ? undefined : h.load();
  h.continued('call-earlier', epoch, { turn: 1 });
  tick(10_000);
  h.publish(h.agent, 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } });
  tick(10_000);
  h.publish(h.agent, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '现在进展如何？' }] });
  panel ??= h.load();
  assert.equal(history.observe(h.agent).userStopped, undefined);
  assert.equal(panel.snapshot().pending[0].reason, 'user_stopped');
  h.continued('call-fresh', Date.now(), { turn: 3 });
  tick();
  await flush();
  assert.deepEqual(h.service.answer.mock.calls.map(({ arguments: args }) => args[1]), ['call-fresh']);
  assert.equal(panel.snapshot().pending[0].reason, 'user_stopped');
  assert.ok(panel.snapshot().recent.some(({ reason }) => reason === 'skipped_user_stopped'));
  assert.equal(await panel.act(panel.snapshot().pending[0].id, 'answer'), true);
  assert.deepEqual(h.service.answer.mock.calls.map(({ arguments: args }) => args[1]), ['call-fresh', 'call-earlier']);
});

test('a foreground wait checks its original tool-call time and still accepts an explicit panel answer', async (t) => {
  const tick = clock(t), allowed = t.mock.fn((agent, askedAt) => askedAt > epoch);
  const h = host(t, { allowed }), panel = h.load();
  h.publish(h.agent, 'tool/call', { name: 'ask_user_question', callId: 'call-earlier', turn: 1 }, epoch);
  tick(20_000);
  const pending = h.open([question()], { wait: { callId: 'call-earlier' } });
  tick();
  await flush();
  assert.equal(pending.providerSignal.aborted, false);
  assert.ok(allowed.mock.calls.length > 0);
  for (const call of allowed.mock.calls) assert.deepEqual(call.arguments, [h.agent, epoch]);
  assert.equal(await panel.act(panel.snapshot().pending[0].id, 'answer'), true);
  assert.match((await pending.result).answers[0].custom, /按用户在面板的请求/);
});

test('explicit panel answers to stopped questions retain owner-only, risky and manual restrictions', async (t) => {
  const tick = clock(t), h = host(t, { allowed: () => false, settings: { whenRisky: 'defer' } }), panel = h.load();
  const pending = [
    h.open([question(undefined, { question: '[owner_only] 请选择。' })]),
    h.open([question([choice('删除旧目录')])]),
    h.open(),
  ];
  const items = panel.snapshot().pending;
  assert.equal(panel.act(items[2].id, 'manual'), true);
  tick();
  await flush();
  for (let i = 0; i < pending.length; i++) {
    assert.equal(pending[i].providerSignal.aborted, false);
    assert.equal(await panel.act(items[i].id, 'answer'), false);
    pending[i].submit(humanAnswer);
    assert.equal(await pending[i].result, humanAnswer);
  }
});

test('panel POST actions submit immediately or leave a question for the human', async (t) => {
  const tick = clock(t), h = host(t), autoAnswer = h.load();
  const api = createPanelApi({ cfg: {}, runtime: { execute: async () => ({}) }, autoAnswer });
  const post = (id, action) => api('POST', PANEL_PATH + '/auto-answer/action', {}, { id, action });
  const immediate = h.open(), manual = h.open();
  const { autoAnswer: { pending: [a, b] } } = await api('GET', PANEL_PATH + '/status');
  assert.equal((await post(a.id, 'answer')).autoAnswer.pending.length, 1);
  assert.match((await immediate.result).answers[0].custom, /按用户在面板的请求/);
  assert.equal((await post(b.id, 'manual')).autoAnswer.pending[0].reason, 'manual');
  tick();
  assert.equal(manual.providerSignal.aborted, false);
  await assert.rejects(post(a.id, 'answer'), { status: 409 });
  await assert.rejects(post(b.id, 'answer'), { status: 409 });
  manual.submit(humanAnswer);
  await manual.result;
  assert.equal(autoAnswer.snapshot().recent.length, 1);
});

test('a manually claimed continued question stays manual after a host restart', async (t) => {
  const tick = clock(t), h = host(t), panel = h.load();
  h.continued('call-claimed', epoch);
  assert.equal(panel.act(panel.snapshot().pending[0].id, 'manual'), true);
  h.unload();
  const restarted = host(t, { directory: h.directory });
  restarted.continued('call-claimed', epoch);
  const restored = restarted.load();
  tick(MINUTE * 2);
  assert.equal(restored.snapshot().pending[0].reason, 'manual');
  assert.equal(restarted.service.answer.mock.callCount(), 0);
});

test('history keeps 300 entries and clips previews to the requested character counts', async (t) => {
  const tick = clock(t), h = host(t), panel = h.load();
  const old = Array.from({ length: 300 }, (_, index) => JSON.stringify({ index }));
  writeFileSync(h.file, old.join('\n') + '\n');
  const pending = h.open([
    question([choice('🙂'.repeat(110))], { question: '测'.repeat(160) }),
    question([choice('方案')], { id: 'other', question: '本句之后不应记录：passw' + 'ord=fixture-value' }),
  ]);
  assert.equal(panel.snapshot().pending[0].questions[0].length, 60);
  assert.equal(panel.snapshot().pending[0].questions[1], '[敏感内容已隐藏]');
  tick();
  await pending.result;
  await flush();
  const rows = readFileSync(h.file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 300);
  assert.equal(rows[0].index, 2);
  assert.equal(rows.at(-2).question, '测'.repeat(120));
  assert.equal(rows.at(-2).selected[0], '🙂'.repeat(80));
  assert.equal(rows.at(-1).question, '[敏感内容已隐藏]');
  assert.equal(panel.snapshot().recent.length, 10);
});

test('apply warns for invalid or unknown autoAnswer configuration and writes normalized settings to loaded.json', (t) => {
  const directory = fixtureDirectory(t);
  const saved = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = directory;
  t.after(() => { if (saved === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = saved; });
  const warnings = [];
  const ctx = { tools: { register() {} }, on() {}, logger: { warn: (message) => warnings.push(message) } };
  const inspect = (autoAnswer) => {
    apply(ctx, { autoAnswer, autoVerify: 'off' });
    return JSON.parse(readFileSync(path.join(directory, 'dsh-codex-conductor', 'loaded.json'), 'utf8'));
  };
  const loaded = inspect({ enabled: 'false', afterMinutes: 0, freeText: ' ', riskyPattern: '(', subagents: null,
    excludeSessions: ['bad id'], whenRisky: 'maybe', afterMinute: 2 });
  assert.deepEqual(loaded.autoAnswer, { enabled: true, afterMinutes: 10, subagents: true, excludeCount: 0,
    riskyPatternEnabled: true, customFreeText: false, whenRisky: 'wait' });
  assert.deepEqual(loaded.unknownConfig, ['autoAnswer.afterMinute']);
  for (const key of Object.keys(AUTO_ANSWER_DEFAULTS)) assert.ok(warnings.some((w) => w.includes('autoAnswer.' + key)));
  assert.deepEqual(inspect([]).autoAnswer, loaded.autoAnswer);
  assert.ok(warnings.some((w) => w.includes('无效的配置 autoAnswer，')));
  assert.deepEqual(inspect({ enabled: false, afterMinutes: 2.5, riskyPattern: '', excludeSessions: ['session-a'], freeText: '继续。' }).autoAnswer,
    { enabled: false, afterMinutes: 2.5, subagents: true, excludeCount: 1, riskyPatternEnabled: false, customFreeText: true, whenRisky: 'wait' });
});

// e2e6 seq 248（fixtures/e2e6-research.json）：推荐项写着“会占用 X 与 YouTube 的新配额，需要你确认后我再取数”，10 分钟后被自动选中，
// 派出的 X 补采单超过用户写的上限。现网 cordis.patch.yml 去掉了凭据类词，这里同时用它追加后的值验证（PR 描述给出同一字符串）。
const LIVE_RISKY_0222 = '删除|清空|不可恢复|不可逆|覆盖|格式化|卸载|重置|drop |truncate|rm -rf|force.?push|付款|支付|购买|转账|充值|发布到|上线到生产|生产环境|对外发送|发邮件|真实目标|授权范围|' +
  '配额|预算|超出|超过.{0,8}上限|需要?你确认|待你确认|再取数|补采|追加采集|额外请求';

test('budget and confirm-first options are deferred (e2e6 seq 248) while ordinary options are still auto-answered', async (t) => {
  const F = JSON.parse(readFileSync(new URL('./fixtures/e2e6-research.json', import.meta.url), 'utf8'));
  const e2e6 = JSON.parse(F.turn2_seq248.find(c => c.name === 'ask_user_question').arguments).questions;
  for (const riskyPattern of [AUTO_ANSWER_DEFAULTS.riskyPattern, LIVE_RISKY_0222]) {
    const tick = clock(t), h = host(t, { settings: { whenRisky: 'defer', riskyPattern } }), panel = h.load();
    const pending = h.open(e2e6);
    assert.equal(panel.snapshot().pending[0].reason, 'risky');
    tick();
    const answer = (await pending.result).answers[0];
    assert.notDeepEqual(answer.selected, ['补采缺口再更新综述（我推荐）']);
    assert.match(answer.custom, /不执行这一步/);
    await flush();
    assert.deepEqual(panel.snapshot().recent.map(({ reason }) => reason), ['deferred_risky']);
    t.mock.timers.reset();
  }
  // PR #148 审查：推迟时不能选中风险项本身。同一道原题，补采项说明写着“保留已取 98 条”、或标签带“保留”，都不能选；
  // 有标签明确的安全选项（暂不、保持现状）时选它，没有就一个都不选。
  const retain = structuredClone(e2e6);
  retain[0].options[0].description = `保留已取 98 条，再追加 8 次 thread；${retain[0].options[0].description}`;
  const retainLabel = structuredClone(e2e6);
  retainLabel[0].options[0].label = '保留现有并补采（推荐）';
  const withSafe = structuredClone(retain);
  withSafe[0].options.push({ label: '暂不处理（保持现状）', description: '等你回来再说' });
  for (const [questions, expected] of [[retain, []], [retainLabel, []], [withSafe, ['暂不处理（保持现状）']]]) {
    const tick = clock(t), h = host(t, { settings: { whenRisky: 'defer', riskyPattern: LIVE_RISKY_0222 } }), panel = h.load();
    const pending = h.open(questions);
    tick();
    const answer = (await pending.result).answers[0];
    assert.deepEqual(answer.selected, expected, JSON.stringify(questions[0].options[0].label));
    assert.match(answer.custom, /不执行这一步/);
    await flush();
    assert.deepEqual(panel.snapshot().recent.map(({ reason }) => reason), ['deferred_risky']);
    t.mock.timers.reset();
  }
  // 单独的预算、上限、确认类说法各自命中。
  const risk = new RegExp(LIVE_RISKY_0222, 'i');
  for (const text of ['会占用新配额', '超出本轮预算', '会超过用户写的 X 上限', '需要你确认后我再取数', '需你确认', '待你确认后补采', '追加采集 YouTube', '多发 8 次额外请求']) {
    assert.ok(risk.test(text) && new RegExp(AUTO_ANSWER_DEFAULTS.riskyPattern, 'i').test(text), text);
  }
  // 反例：普通的继续、跳过、交付选项照常按推荐项自动作答。
  for (const riskyPattern of [AUTO_ANSWER_DEFAULTS.riskyPattern, LIVE_RISKY_0222]) {
    const tick = clock(t), h = host(t, { settings: { whenRisky: 'defer', riskyPattern } }), panel = h.load();
    const pending = h.open([
      question([choice('继续（推荐）', '按原计划进行下一步'), choice('跳过', '这一项先不做')], { id: 'next' }),
      question([choice('就用现在这份，不补了', '本轮直接收工，综述以现有结果为准'), choice('先交付现有结果', '把已完成的文件交给你')], { id: 'deliver' }),
      question([choice('按帖子 ID 去重（推荐）'), choice('按作者去重')], { id: 'dedupe', question: '去重口径用哪个？' }),
    ]);
    tick();
    const answers = (await pending.result).answers;
    assert.deepEqual(answers.map(a => a.selected), [['继续（推荐）'], ['就用现在这份，不补了'], ['按帖子 ID 去重（推荐）']]);
    await flush();
    assert.ok(panel.snapshot().recent.length && panel.snapshot().recent.every(({ reason }) => !/risky|deferred|skipped/.test(reason)));
    t.mock.timers.reset();
  }
});
