// node --test --test-timeout=60000 plain-derive.test.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { createAliases } from './handover.mjs';
import { parsePlainDeriveTrigger, plainDerivePurpose } from './derive.mjs';

const PARENT = 'session-11111111-1111-1111-1111-111111111111';
const SUCCESSOR = 'session-33333333-3333-3333-3333-333333333333';
const until = async (cond, ms = 5000) => {
  for (const end = Date.now() + ms; !cond();) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const text = (t, source = { kind: 'user', rpcId: randomUUID() }) => ({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: t }], source });

function host(t, { status = 'running', createFn, linkSuccessor = false, gate = false, log = [], config = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-plain-derive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  if (linkSuccessor) createAliases(stateDir).link(PARENT, SUCCESSOR);
  const bus = new EventEmitter();
  const preSteps = [];
  const createCalls = [];
  const promptCalls = [];
  const queueCalls = [];
  const warnings = [];
  const wakes = [];
  const injected = [];
  // gate：create 先挂住，h.open() 放行、h.fail() 让它失败，用来模拟派生期间又进来消息。
  let gateControl;
  const gatePromise = gate ? new Promise((resolve, reject) => { gateControl = { resolve, reject }; }) : undefined;
  const inbox = { nextTurn: [], nextStep: [], get hasPending() { return this.nextTurn.length > 0 || this.nextStep.length > 0; } };
  const parent = {
    id: PARENT,
    status,
    inbox,
    session: {
      id: PARENT,
      header: { cwd: repoDir, agentPreset: 'planner-pro' },
      log: [
        { type: 'session', cwd: repoDir, agentPreset: 'planner-pro' },
        { type: 'session/title', time: Date.now() - 9000, data: { title: '原对话核心重构' } },
        { type: 'user/message', time: Date.now() - 8000, data: { id: 'u-0', source: { kind: 'user' }, content: [{ type: 'text', text: '先重构连接池。' }] } },
        ...log,
      ],
    },
    followup(message) { inbox.nextTurn.push(message); bus.emit('agent/inbox/inserted', { agent: parent, message }); },
    steer(message) { inbox.nextStep.push(message); bus.emit('agent/inbox/inserted', { agent: parent, message }); },
    inject(message) { injected.push(message); inbox.nextStep.push(message); },
    wakeDriver() { wakes.push(inbox.nextTurn.map((m) => m.id)); },
  };
  const agents = new Map([[PARENT, parent]]);
  const wsSessionIds = [PARENT];
  let seq = 0;
  const sessionController = {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    create: async (request) => {
      createCalls.push(request);
      if (gatePromise) await gatePromise;
      if (createFn) return await createFn(request);
      const id = `session-22222222-2222-2222-2222-2222222222${String(++seq).padStart(2, '0')}`;
      agents.set(id, { id, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { id, header: { cwd: request.cwd, agentPreset: request.agentPreset }, log: [] } });
      return { sessionId: id };
    },
    rename: async () => {},
    prompt: async (request) => { promptCalls.push(request); return { accepted: true }; },
    updateQueue: async (request) => {
      queueCalls.push(request);
      const list = [inbox.nextTurn, inbox.nextStep].find((l) => l.some((m) => m.id === request.itemId));
      if (!list) throw new Error('session/queue-item-not-found');
      list.splice(list.findIndex((m) => m.id === request.itemId), 1);
      return { accepted: true };
    },
  };
  const services = {
    agents,
    sessionController,
    settings: {},
    workspaceRegistry: {
      pinnedSessionIds: [],
      archivedSessionIds: [],
      list: () => [{ id: 'ws-main', title: '项目', sessionIds: wsSessionIds, attachSession: async (id) => { wsSessionIds.push(id); } }],
      pinSession: async () => {},
    },
  };
  const ctx = {
    get: (name) => services[name],
    on: (event, fn) => {
      if (event === 'agent/pre-step') { preSteps.push(fn); return () => {}; }
      bus.on(event, fn);
      return () => bus.off(event, fn);
    },
    tools: { register() {}, guard() {}, get: () => undefined },
    logger: { info() {}, warn: (w) => warnings.push(w), error() {} },
  };
  apply(ctx, { workspaces: [repoDir], stateDir, autoResume: { enabled: false }, ...config }, async () => ({ total: 0, next_offset: null, jobs: [] }));
  // 宿主的 waterfall：先注册的中间件在外层，最内层给出默认决定（认领的消息加一条运行时上下文）。
  const preStep = (messages, { step = 1, signal } = {}) => {
    const runtime = { id: `rc-${randomUUID()}`, role: 'user', content: [{ type: 'text', text: 'runtime context' }], source: { kind: 'runtime-context', form: 'snapshot' } };
    const payload = { agent: parent, turn: 1, step, messages, signal };
    const run = (i) => (i < preSteps.length ? preSteps[i](payload, () => run(i + 1)) : Promise.resolve({ kind: 'enter', messages: [...messages, runtime] }));
    return run(0);
  };
  // 宿主在回合开始时把队首消息认领出 inbox。
  const claim = (message) => {
    for (const list of [inbox.nextTurn, inbox.nextStep]) {
      const i = list.indexOf(message);
      if (i >= 0) list.splice(i, 1);
    }
  };
  // 宿主回合结束后转空闲并发出 agent/status。
  const idle = () => { parent.status = 'idle'; bus.emit('agent/status', { agent: parent, status: 'idle' }); };
  return { parent, inbox, agents, stateDir, repoDir, createCalls, promptCalls, queueCalls, warnings, wsSessionIds, preStep, claim, wakes, injected, idle,
    open: () => gateControl.resolve(), fail: (error) => gateControl.reject(error) };
}

test('trigger parser accepts spoken variants and keeps the new purpose verbatim', () => {
  for (const [input, expected] of [
    ['另开对话，给 auth.mjs 补登录超时单测', '给 auth.mjs 补登录超时单测'],
    ['另开对话,补单测', '补单测'],
    ['另开对话：补单测', '补单测'],
    ['另开对话:补单测', '补单测'],
    ['另开一个对话 补单测', '补单测'],
    ['另开个新对话。补单测', '补单测'],
    ['另开一个新的对话！补单测', '补单测'],
    ['  \n另开对话、补单测。  ', '补单测。'],
    ['　另开对话　补单测', '补单测'],
    ['另开对话，第一行\n第二行', '第一行\n第二行'],
    ['另开对话（把材料整理成时间线）', '把材料整理成时间线'],
    ['另开对话(补单测)', '补单测'],
    ['另开对话<补单测>', '补单测'],
    ['另开对话，<补单测>', '补单测'],
    ['另开对话【补单测】', '补单测'],
    ['另开对话《补单测》', '补单测'],
    ['另开对话：（补单测）', '补单测'],
    ['另开对话，补单测（覆盖超时）', '补单测（覆盖超时）'],
  ]) assert.equal(parsePlainDeriveTrigger(input), expected, input);
  for (const input of ['另开对话', '另开对话。', '  另开对话，  ', '帮我另开对话，补单测', '我想另开一个对话做单测', '另开对话框里加个确认按钮', '另开一个对话框', '另开对话补单测', '另开对话的功能好像有bug，你看下', '另开对话会不会把上下文丢了？', '另开对话吗？', '另开对话还是继续在这里做？', '另开对话这个功能做完了没有', '另开对话？会不会把上下文丢了', '另开对话?还是继续', '另开对话（）', '另开对话<>', '', undefined]) {
    assert.equal(parsePlainDeriveTrigger(input), null, String(input));
  }
  assert.equal(plainDerivePurpose('一二三四五六七八九十\n一二三四五六七八九十'), '一二三四五六七八九十 一二三四五六七');
  assert.equal(plainDerivePurpose('补单测'), '补单测');
});

test('busy session: the queued trigger derives a new same-project session at once and only that message leaves the queue', async (t) => {
  const h = host(t, { status: 'running' });
  const task = '给 auth.mjs 补齐登录超时的单元测试，覆盖 30 秒默认值和自定义值';
  const before = text('先别动连接池的接口');
  const trigger = text(`另开对话，${task}`);
  const after = text('连接池继续按原计划改');
  h.parent.followup(before);
  h.parent.followup(trigger);
  h.parent.followup(after);

  await until(() => h.queueCalls.length === 1);
  assert.deepEqual(h.queueCalls, [{ sessionId: PARENT, itemId: trigger.id, action: { kind: 'remove' } }], 'only the trigger is removed');
  assert.deepEqual(h.inbox.nextTurn.map((m) => m.id), [before.id, after.id], 'other user messages stay queued in order');
  assert.deepEqual(h.createCalls, [{ cwd: h.repoDir, agentPreset: 'planner-pro' }]);
  const child = [...h.agents.keys()].find((id) => id !== PARENT);
  assert.ok(h.wsSessionIds.includes(child), 'new session listed in the same project');

  assert.equal(h.promptCalls.length, 1);
  const prompt = h.promptCalls[0];
  assert.equal(prompt.sessionId, child);
  const body = prompt.content[0].text;
  assert.ok(body.includes(`## 任务描述\n${task}\n`), 'user words verbatim');
  assert.match(body, /原对话的规划器没有参与/);
  assert.match(body, /背景请先读下面“原会话全文入口”里的原对话全文/);
  assert.match(body, new RegExp(PARENT));
  assert.match(body, /原会话全文入口/);

  const purposes = JSON.parse(readFileSync(path.join(h.stateDir, 'session-purposes.json'), 'utf8'));
  assert.equal(purposes[child].purpose, Array.from(task).slice(0, 18).join(''));
  assert.equal(purposes[child].parentId, PARENT);
});

test('idle session: the claimed trigger is dropped from the step so the original session does not call the model', async (t) => {
  const h = host(t, { status: 'idle' });
  const trigger = text('另开对话：整理发布说明');
  h.parent.followup(trigger);
  h.claim(trigger);
  const decision = await h.preStep([trigger]);
  assert.deepEqual(decision, { kind: 'enter', messages: [] });
  assert.equal(h.createCalls.length, 1);
  assert.deepEqual(h.queueCalls, [], 'already claimed, nothing to remove');
});

test('steered trigger claimed mid-turn is removed from that step but other claimed input still enters', async (t) => {
  const h = host(t, { status: 'running' });
  const trigger = text('另开个新对话。查一下 CI 为什么红');
  const other = text('顺便把日志级别调低');
  h.parent.steer(trigger);
  h.parent.steer(other);
  h.claim(trigger);
  h.claim(other);
  const decision = await h.preStep([trigger, other], { step: 3 });
  assert.deepEqual(decision.messages.map((m) => m.id).slice(0, 1), [other.id]);
  assert.equal(decision.messages.some((m) => m.id === trigger.id), false);
  assert.equal(h.createCalls.length, 1);
});

test('derive failure leaves the original message untouched and tells the model why', async (t) => {
  const h = host(t, { status: 'running', createFn: async () => { throw new Error('quota exceeded'); } });
  const trigger = text('另开对话，补单测');
  h.parent.followup(trigger);
  await until(() => h.warnings.some((w) => w.includes('没有执行')));
  assert.deepEqual(h.inbox.nextTurn, [trigger], 'message stays queued as is');
  assert.deepEqual(h.queueCalls, []);
  h.claim(trigger);
  const decision = await h.preStep([trigger]);
  assert.equal(decision.messages[0], trigger, 'message enters the model unchanged');
  const note = decision.messages.at(-1);
  assert.match(note.source.kind, /^plugin:/);
  assert.match(note.content[0].text, /另开对话.*没有执行.*quota exceeded/);
});

test('handed-over read-only session refuses the trigger and keeps the message', async (t) => {
  const h = host(t, { status: 'running', linkSuccessor: true });
  const trigger = text('另开对话，补单测');
  h.parent.followup(trigger);
  h.claim(trigger);
  const decision = await h.preStep([trigger]);
  assert.equal(h.createCalls.length, 0);
  assert.equal(decision.messages[0], trigger);
  assert.ok(decision.messages.some((m) => m.content?.[0]?.text?.includes(`已交接给会话 ${SUCCESSOR}`)));
});

test('the same message is derived once across inbox insert, steer promotion and pre-step', async (t) => {
  const h = host(t, { status: 'running' });
  const trigger = text('另开对话，补单测');
  h.parent.followup(trigger);
  // statusWake 把排队消息转成插话时同一条消息会再触发一次 inserted。
  h.claim(trigger);
  h.parent.steer(trigger);
  await until(() => h.queueCalls.length === 1);
  await h.preStep([trigger]);
  assert.equal(h.createCalls.length, 1);
  assert.equal(h.promptCalls.length, 1);
});

test('Whaleness and AI Hub message sources trigger', async (t) => {
  const h = host(t, { status: 'running' });
  // Whaleness：dsh-plugin-mobile-gateway 以 owner Peer 调宿主 session.prompt，rpcId 是 App 的 requestId 或 UUID，带 clientTimeZone。
  // AI Hub：dsh-mobile-plugin 经 browserPeer（owner）调 session.prompt，rpcId 为 mobile:<clientMessageId> 或 mobile-prompt-<uuid>。
  const sources = [
    { kind: 'user', rpcId: randomUUID(), clientTimeZone: 'Asia/Shanghai' },
    { kind: 'user', rpcId: 'mobile:cm-1' },
    { kind: 'user', rpcId: `mobile-prompt-${randomUUID()}` },
  ];
  const messages = sources.map((source, i) => text(`另开对话，手机任务${i}`, source));
  for (const m of messages) h.parent.followup(m);
  await until(() => h.queueCalls.length === 3);
  assert.equal(h.createCalls.length, 3);
  assert.deepEqual(h.inbox.nextTurn, []);
});

test('non-human sources and messages with attachments never trigger and stay untouched', async (t) => {
  const h = host(t, { status: 'running' });
  const words = '另开对话，补单测';
  const cases = [
    text(words, { kind: 'user', via: 'bark-ring-night' }),
    text(words, { kind: 'user', via: 'codex-conductor-auto-resume' }),
    text(words, { kind: 'user', via: 'codex-conductor' }),
    text(words, { kind: 'user', via: 'mobile-gateway' }),
    text(words, { kind: 'user', rpcId: `handover-${randomUUID()}` }),
    text(words, { kind: 'plugin:codex-conductor' }),
    text(words, { kind: 'tool-jobs', form: 'notice' }),
    text(words, { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub-1' }),
    text(words, { kind: 'agent-message', form: 'relay', senderSessionId: 'sub-2' }),
    text(words, { kind: 'retry', rpcId: 'r-1' }),
    text(words, { kind: 'user', rpcId: 'r-2', principal: { kind: 'device' } }),
    text(words, { kind: 'user', automatedBy: 'external' }),
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: words }] },
    { id: randomUUID(), role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'AA==' }, { type: 'text', text: words }], source: { kind: 'user', rpcId: randomUUID() } },
  ];
  for (const m of cases) h.parent.followup(m);
  for (const m of cases) {
    const decision = await h.preStep([m]);
    assert.equal(decision.messages[0], m);
  }
  assert.equal(h.createCalls.length, 0);
  assert.deepEqual(h.queueCalls, []);
  assert.deepEqual(h.inbox.nextTurn, cases);
});

const notice = (job = 'bg-7') => ({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: `background job ${job} (codex: Codex J7) finished [status: completed]. Output:\nok` }],
  source: { kind: 'tool-jobs', form: 'notice' } });

test('counterexample 1: idle session, a message queued while the step waits for the derive is processed once the session is idle', async (t) => {
  for (const [label, makeLate] of [['user message', () => text('顺便看下日志')], ['job notice', () => notice()]]) {
    await t.test(label, async (t) => {
      const h = host(t, { status: 'idle', gate: true });
      const trigger = text('另开对话，整理发布说明');
      h.parent.followup(trigger);
      // 宿主空闲时立即开回合并认领这条消息。
      h.claim(trigger);
      h.parent.status = 'running';
      const decision = h.preStep([trigger]);
      await until(() => h.createCalls.length === 1);
      // 等派生的这几秒里又来一条：会话在跑，宿主只排队不叫醒。
      const late = makeLate();
      h.parent.followup(late);
      h.open();
      assert.deepEqual(await decision, { kind: 'enter', messages: [] });
      // 第一步为空，宿主直接结束回合转空闲，不再看 inbox。
      h.idle();
      assert.deepEqual(h.wakes, [[late.id]], 'the queued message must start the next turn');
    });
  }
});

test('counterexample 2: busy session, a message queued behind the trigger is processed when the next turn only claimed the trigger', async (t) => {
  const h = host(t, { status: 'running', gate: true });
  const trigger = text('另开对话，整理发布说明');
  const later = text('连接池继续按原计划改');
  h.parent.followup(trigger);
  h.parent.followup(later);
  await until(() => h.createCalls.length === 1);
  // 当前回合在派生完成前结束，下一回合只认领队首的触发消息。
  h.claim(trigger);
  const decision = h.preStep([trigger]);
  h.open();
  assert.deepEqual(await decision, { kind: 'enter', messages: [] });
  h.idle();
  assert.deepEqual(h.inbox.nextTurn.map((m) => m.id), [later.id]);
  assert.deepEqual(h.wakes, [[later.id]]);
});

test('after the user stopped, a cleared step does not wake the session for a notice of a job started before the stop', async (t) => {
  const stoppedAt = Date.now() - 5000;
  const h = host(t, { status: 'idle', gate: true, log: [
    { type: 'turn/start', time: stoppedAt - 1000, data: { turn: 1 } },
    { type: 'turn/end', time: stoppedAt, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ] });
  const trigger = text('另开对话，整理发布说明');
  h.parent.followup(trigger);
  h.claim(trigger);
  h.parent.status = 'running';
  const decision = h.preStep([trigger]);
  await until(() => h.createCalls.length === 1);
  h.parent.followup(notice());
  h.open();
  assert.deepEqual(await decision, { kind: 'enter', messages: [] });
  h.idle();
  assert.deepEqual(h.wakes, [], 'a pre-stop job notice must not open a turn');
});

test('the step waits for the derive only up to plainDeriveWaitSeconds; the message then enters once and is never derived twice', async (t) => {
  const h = host(t, { status: 'running', gate: true, config: { plainDeriveWaitSeconds: 1 } });
  const trigger = text('另开对话，整理发布说明');
  h.parent.followup(trigger);
  h.claim(trigger);
  const started = Date.now();
  const decision = await h.preStep([trigger]);
  assert.ok(Date.now() - started < 4000, 'bounded wait');
  assert.equal(decision.messages[0], trigger, 'the original message enters unchanged');
  assert.match(decision.messages.at(-1).content[0].text, /后台另开新对话.*不要用 codex_derive_session 重复另开/);
  h.parent.steer(trigger);
  await h.preStep([trigger]).catch(() => {});
  assert.equal(h.createCalls.length, 1, 'never derived twice');
  // 后来派生失败：给原会话留一条带原话的说明，不叫醒模型。
  h.fail(new Error('quota exceeded'));
  await until(() => h.injected.length === 1);
  assert.match(h.injected[0].content[0].text, /最终没有执行.*quota exceeded.*用户原话：另开对话，整理发布说明/);
  assert.deepEqual(h.wakes, []);
});

test('a user stop while the step waits releases the step at once', async (t) => {
  const h = host(t, { status: 'running', gate: true });
  const trigger = text('另开对话，整理发布说明');
  h.parent.followup(trigger);
  h.claim(trigger);
  const stop = new AbortController();
  const decision = h.preStep([trigger], { signal: stop.signal });
  await until(() => h.createCalls.length === 1);
  stop.abort({ kind: 'user' });
  const started = Date.now();
  assert.equal((await decision).messages[0], trigger);
  assert.ok(Date.now() - started < 1000);
  h.open();
  await until(() => h.promptCalls.length === 1);
  assert.equal(h.createCalls.length, 1);
});
