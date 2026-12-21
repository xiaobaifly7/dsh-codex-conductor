// node --test --test-timeout=60000 derive-ds-cards.test.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import * as deriveMod from './derive.mjs';

const PARENT = 'session-11111111-1111-1111-1111-111111111111';

const until = async (cond, ms = 5000) => {
  for (const end = Date.now() + ms; !cond();) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

function createCommandRegistry() {
  const map = new Map();
  return {
    map,
    register(def) {
      if (map.has(def.name)) throw new Error(`command "${def.name}" is already registered`);
      map.set(def.name, def);
      return () => { if (map.get(def.name) === def) map.delete(def.name); };
    },
    get(name) { return map.get(name); },
  };
}

function createHost(t, { preRegisterDs = false, failStart = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-ds-cards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const bus = new EventEmitter();
  const commands = createCommandRegistry();
  if (preRegisterDs) commands.register({ name: 'ds', description: 'existing', handler: () => ({ kind: 'success' }) });
  const appended = [];
  const activationCalls = [];
  const directAtStart = [];
  const resolvers = new Map();
  const warnings = [];
  const disposers = [];
  let actSeq = 0;

  const readDirectList = () => {
    try {
      const parsed = JSON.parse(readFileSync(path.join(stateDir, 'direct-sessions.json'), 'utf8'));
      return Array.isArray(parsed.sessions) ? parsed.sessions : [];
    } catch {
      return [];
    }
  };

  const inbox = { nextTurn: [], nextStep: [], get hasPending() { return this.nextTurn.length > 0 || this.nextStep.length > 0; } };
  const parent = {
    id: PARENT,
    status: 'running',
    inbox,
    session: {
      id: PARENT,
      header: { id: PARENT, cwd: repoDir, agentPreset: 'planner-pro' },
      log: [
        { type: 'session', cwd: repoDir, agentPreset: 'planner-pro' },
        { type: 'session/title', time: Date.now() - 9000, data: { title: '主线对话' } },
      ],
      append(type, data) {
        const event = { seq: appended.length + 1, type, time: Date.now(), data };
        appended.push(event);
        this.log.push(event);
        return event;
      },
    },
    followup(message) { inbox.nextTurn.push(message); bus.emit('agent/inbox/inserted', { agent: parent, message }); },
    steer(message) { inbox.nextStep.push(message); bus.emit('agent/inbox/inserted', { agent: parent, message }); },
    inject(message) { inbox.nextStep.push(message); },
    wakeDriver() {},
  };

  const agents = new Map([[PARENT, parent]]);
  const subagents = {
    getProvider: (name) => (['fork', 'spawn'].includes(name) ? { name } : undefined),
    resolveMaxDepth: () => 10,
    startActivation: async (spec) => {
      activationCalls.push(spec);
      const childId = spec.childId ?? `act-child-${String(++actSeq).padStart(2, '0')}`;
      // Capture direct-sessions.json at the exact instant startActivation begins (must be zero-race!)
      directAtStart.push({ childId, direct: readDirectList().includes(childId) });
      if (failStart) throw new Error('simulated activation failure');
      let resolveResult;
      let rejectResult;
      const result = new Promise((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });
      resolvers.set(childId, { resolve: resolveResult, reject: rejectResult });
      return {
        childId,
        name: `agent-${activationCalls.length}`,
        messageId: `msg-${activationCalls.length}`,
        result,
      };
    },
  };

  const services = {
    agents,
    commands,
    subagents,
    sessionController: {
      resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
      create: async () => ({ sessionId: `session-new-${randomUUID()}` }),
      rename: async () => {},
      prompt: async () => ({ accepted: true }),
      updateQueue: async (request) => {
        const list = [inbox.nextTurn, inbox.nextStep].find((l) => l.some((m) => m.id === request.itemId));
        if (!list) throw new Error('session/queue-item-not-found');
        list.splice(list.findIndex((m) => m.id === request.itemId), 1);
        return { accepted: true };
      },
    },
    settings: {},
  };

  const ctx = {
    get: (name) => services[name],
    on: (event, fn) => { bus.on(event, fn); return () => bus.off(event, fn); },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    inject: (deps, cb) => {
      if (deps.every((d) => services[d] !== undefined)) {
        const scope = { get: (n) => services[n], effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); } };
        cb(scope);
      }
    },
    tools: { register() {}, guard() {}, get: () => undefined },
    logger: { info() {}, warn: (w) => warnings.push(w), error() {} },
  };
  apply(ctx, { workspaces: [repoDir], stateDir, autoResume: { enabled: false } }, async () => ({ total: 0, next_offset: null, jobs: [] }));
  return {
    parent,
    commands,
    appended,
    activationCalls,
    directAtStart,
    resolvers,
    warnings,
    stateDir,
    readDirectList,
    dispose: () => { while (disposers.length) disposers.pop()(); },
  };
}

test('parseDeriveCommandInput supports --ds, --direct, 直接：, --conductor/--gemini and avoids false positives on glued 直接帮我', () => {
  assert.deepEqual(deriveMod.parseDeriveCommandInput('--ds 查一下防火墙状态'), {
    task: '查一下防火墙状态',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
    direct: true,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput('直接：帮我看一下到底是什么情况'), {
    task: '帮我看一下到底是什么情况',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
    direct: true,
  });
  // Glued "直接帮我看一下" without punctuation separator must NOT trigger direct mode!
  assert.deepEqual(deriveMod.parseDeriveCommandInput('直接帮我看一下到底是什么情况'), {
    task: '直接帮我看一下到底是什么情况',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput('--conductor --ask 核对报告', { defaultDirect: true }), {
    task: '核对报告',
    mode: 'ask',
    target: 'subagent',
    provider: 'fork',
    quote: null,
    direct: false,
  });
  assert.equal(deriveMod.isDeriveStatusQuery('list'), true);
  assert.equal(deriveMod.isDeriveStatusQuery(' 状态 '), true);
  assert.equal(deriveMod.isDeriveStatusQuery('查一下状态'), false);
});

test('/derive keeps conductor mode by default, while /ds pre-enables directMode before startActivation (zero race)', async (t) => {
  const h = createHost(t);
  const deriveCmd = h.commands.get('derive');
  const dsCmd = h.commands.get('ds');
  assert.ok(deriveCmd, '/derive must be registered');
  assert.ok(dsCmd, '/ds must be registered');
  assert.equal(dsCmd.input?.attachments, true);

  // 1) /derive defaults to conductor mode (NOT direct)
  const r1 = await deriveCmd.handler({
    agent: h.parent,
    rawInput: ' 检查时间线',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(r1.kind, 'success');
  assert.match(r1.text, /#1/);
  assert.match(r1.text, /指挥 Gemini/);
  assert.equal(h.directAtStart[0].direct, false, '/derive must NOT enable directMode by default');
  assert.equal(h.activationCalls[0].childId, undefined, '/derive conductor mode leaves childId host-assigned');

  // 2) /ds defaults to DeepSeek direct execution and sets directMode BEFORE startActivation starts
  const r2 = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' 核对一下端口监听情况',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(r2.kind, 'success');
  assert.match(r2.text, /#2/);
  assert.match(r2.text, /DeepSeek 直接执行/);
  assert.equal(h.directAtStart[1].direct, true, '/ds MUST enable directMode BEFORE startActivation');
  assert.ok(typeof h.activationCalls[1].childId === 'string' && h.activationCalls[1].childId.length > 0);
  assert.match(h.activationCalls[1].prompt[0].text, /DeepSeek 直接执行模式/);

  // 3) /derive 直接：... also enables directMode
  const r3 = await deriveCmd.handler({
    agent: h.parent,
    rawInput: ' 直接：快速查下日志',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(r3.kind, 'success');
  assert.match(r3.text, /#3/);
  assert.match(r3.text, /DeepSeek 直接执行/);
  assert.equal(h.directAtStart[2].direct, true);
});

test('/ds rolls back directMode entry cleanly if startActivation fails', async (t) => {
  const h = createHost(t, { failStart: true });
  const dsCmd = h.commands.get('ds');
  const res = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' 测试启动失败回滚',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'error');
  assert.deepEqual(h.readDirectList(), [], 'failed /ds launch must roll back direct-sessions.json');
});

test('subagent settlement immediately appends a visible command/run + command/done result card into parent session', async (t) => {
  const h = createHost(t);
  const dsCmd = h.commands.get('ds');
  const res = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' 查一下 53389 端口为什么不通',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  const childId = h.activationCalls[0].childId;
  assert.equal(h.appended.length, 0, 'no completion card before settlement');

  // Resolve subagent while parent is STILL running!
  h.resolvers.get(childId).resolve({
    stopReason: 'completed',
    output: [{ type: 'text', text: '**结论**：重启已成功，但 53389 防火墙放行计划任务被禁用了，开启即可连通。' }],
  });

  await until(() => h.appended.length >= 2);
  const runEv = h.appended.find((e) => e.type === 'command/run');
  const doneEv = h.appended.find((e) => e.type === 'command/done');
  assert.ok(runEv && doneEv, 'must append paired command/run + command/done');
  assert.equal(runEv.data.commandId, doneEv.data.commandId);
  assert.match(runEv.data.commandId, /^derive-result-/);
  assert.equal(runEv.data.name, 'ds');
  assert.deepEqual(runEv.data.source, { kind: 'user' });
  assert.equal(doneEv.data.kind, 'success');
  assert.match(doneEv.data.text, /✅ 并行 #1 已完成/);
  assert.match(doneEv.data.text, /DeepSeek 直接执行/);
  assert.match(doneEv.data.text, /53389 防火墙放行计划任务被禁用了/);
  assert.match(doneEv.data.text, /自动汇回主对话/);
});

test('completion cards and transcript preserve long Markdown while the board stays brief', async () => {
  const tail = '\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconsole.log(42)\n```';
  const text = '文'.repeat(60_000 - tail.length) + tail;
  const content = [{ type: 'text', text }];
  const card = deriveMod.formatSubagentCompletionCard({ seq: 1 }, { output: content });
  assert.ok(card.text.endsWith(text));
  assert.equal(card.summary, '文'.repeat(120) + '…');
  const events = [{ type: 'assistant/message', data: { content } }];
  const ctx = { get: () => ({ readSurface: async () => ({ events }) }) };
  const transcript = await deriveMod.readSubagentTranscript({ ctx, childId: 'child' });
  assert.equal(transcript.messages[0].text.length, text.length);
});

test('batch summary and individual completions use paired result events', async (t) => {
  const h = createHost(t);
  const launch = await h.commands.get('ds').handler({
    agent: h.parent, rawInput: 'batch 任务甲；任务乙', attachments: [], signal: new AbortController().signal,
  });
  assert.equal(launch.kind, 'success');
  assert.equal(h.resolvers.size, 2);
  for (const child of h.resolvers.values()) child.resolve({ stopReason: 'completed', output: '完成' });
  await until(() => h.appended.length >= 6);
  const runs = h.appended.filter((e) => e.type === 'command/run');
  const results = h.appended.filter((e) => e.type === 'command/done');
  assert.match(results[2].data.text, /^📦 批次并发已完成/);
  assert.deepEqual(runs.map(e => e.data.commandId), results.map(e => e.data.commandId));
  for (const e of results) assert.match(e.data.commandId, /^derive-result-/);
});

test('empty /derive and /derive list render live status board showing running and finished parallel subagents', async (t) => {
  const h = createHost(t);
  const deriveCmd = h.commands.get('derive');
  const dsCmd = h.commands.get('ds');

  // Launch #1 (conductor) and #2 (DeepSeek direct)
  await deriveCmd.handler({ agent: h.parent, rawInput: ' 检查报告格式', attachments: [], signal: new AbortController().signal });
  await dsCmd.handler({ agent: h.parent, rawInput: ' 核对端口状态', attachments: [], signal: new AbortController().signal });

  // Finish #2 while #1 is still running
  const child2 = h.activationCalls[1].childId;
  h.resolvers.get(child2).resolve({
    stopReason: 'completed',
    output: [{ type: 'text', text: '端口 18443 通着，3389 仅监听 127.0.0.1。' }],
  });
  await until(() => h.appended.some((e) => e.type === 'command/done'));

  // Empty /derive shows status board when runs exist
  const board1 = await deriveCmd.handler({ agent: h.parent, rawInput: '   ', attachments: [], signal: new AbortController().signal });
  assert.equal(board1.kind, 'success');
  assert.match(board1.text, /进行中 1/);
  assert.match(board1.text, /已完成 1/);
  assert.match(board1.text, /#1 ⏳ 运行中.*指挥 Gemini.*检查报告格式/);
  assert.match(board1.text, /#2 ✅ 已完成.*DeepSeek 直接执行.*核对端口状态/);
  assert.match(board1.text, /端口 18443 通着/);

  // /ds list also shows the status board
  const board2 = await dsCmd.handler({ agent: h.parent, rawInput: 'list', attachments: [], signal: new AbortController().signal });
  assert.equal(board2.kind, 'success');
  assert.match(board2.text, /#1 ⏳ 运行中/);
  assert.match(board2.text, /#2 ✅ 已完成/);
});

test('/ds falls back to /codex-ds when /ds is already occupied by another plugin', async (t) => {
  const h = createHost(t, { preRegisterDs: true });
  assert.equal(h.commands.get('ds').description, 'existing');
  const fallback = h.commands.get('codex-ds');
  assert.ok(fallback, 'must register fallback /codex-ds');
  const res = await fallback.handler({
    agent: h.parent,
    rawInput: ' 查一下日志',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.directAtStart[0].direct, true);
});
