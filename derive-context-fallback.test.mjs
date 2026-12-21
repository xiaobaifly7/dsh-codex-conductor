// node --test --test-timeout=60000 derive-context-fallback.test.mjs
import assert from 'node:assert/strict';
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

function createHost(t, { childLogsById = new Map() } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-derive-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const bus = new EventEmitter();
  const commands = createCommandRegistry();
  const appended = [];
  const activationCalls = [];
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

  const parent = {
    id: PARENT,
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    session: {
      id: PARENT,
      header: { id: PARENT, cwd: repoDir, agentPreset: 'planner-pro' },
      log: [
        { type: 'session', cwd: repoDir, agentPreset: 'planner-pro' },
        { type: 'session/title', time: Date.now() - 10000, data: { title: '匿名出网主线' } },
        { type: 'user/message', time: Date.now() - 8000, data: { id: 'u-1', source: { kind: 'user' }, content: [{ type: 'text', text: '把本地 Windows -> Whonix Tor -> 云端 Windows -> Ubuntu 链路打通。' }] } },
        { type: 'assistant/message', time: Date.now() - 5000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '已确认 Whonix 控制台启动，正在排查 53389 与云端出口状态。' }] } } },
      ],
      append(type, data) {
        const ev = { seq: appended.length + 1, type, time: Date.now(), data };
        appended.push(ev);
        this.log.push(ev);
        return ev;
      },
    },
    followup() {},
    steer() {},
    inject() {},
    wakeDriver() {},
  };

  const agents = new Map([[PARENT, parent]]);
  const subagents = {
    getProvider: (name) => (['fork', 'spawn'].includes(name) ? { name } : undefined),
    resolveMaxDepth: () => 10,
    startActivation: async (spec) => {
      activationCalls.push(spec);
      const childId = spec.childId ?? `act-child-${++actSeq}`;
      let resolveResult;
      const result = new Promise((resolve) => { resolveResult = resolve; });
      resolvers.set(childId, resolveResult);
      return { childId, name: `agent-${activationCalls.length}`, messageId: `msg-${activationCalls.length}`, result };
    },
  };

  const sessionQuery = {
    readSession: async (id) => {
      if (childLogsById.has(id)) return { events: childLogsById.get(id) };
      if (id === PARENT) return { events: parent.session.log };
      return null;
    },
  };

  const services = {
    agents,
    commands,
    subagents,
    sessionQuery,
    sessionController: {
      resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
      create: async () => ({ sessionId: 'unused' }),
      rename: async () => {},
      prompt: async () => ({ accepted: true }),
      updateQueue: async () => ({ accepted: true }),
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
  return { parent, commands, appended, activationCalls, resolvers, warnings, childLogsById, readDirectList, dispose: () => { while (disposers.length) disposers.pop()(); } };
}

test('extractSessionLastError and isContextLengthFailure identify DeepSeek context_length_exceeded errors accurately', () => {
  const events = [
    { type: 'step/start', data: { turn: 541, step: 1 } },
    {
      type: 'turn/end',
      data: {
        turn: 541,
        reason: {
          kind: 'error',
          error: {
            message: "官方 · DeepSeek: This model's maximum context length is 1048576 tokens. However, you requested 15479301 tokens (HTTP 400, invalid_request_error) (context_length_exceeded)",
          },
        },
      },
    },
  ];
  const msg = deriveMod.extractSessionLastError(events);
  assert.match(msg, /15479301 tokens/);
  assert.equal(deriveMod.isContextLengthFailure(msg), true);
  assert.equal(deriveMod.isContextLengthFailure('HTTP 503 upstream overloaded'), false);
});

test('fork subagent hitting context_length_exceeded automatically retries as lightweight spawn with parent recent digest and delivers final card', async (t) => {
  const childLogs = new Map();
  const h = createHost(t, { childLogsById: childLogs });
  const dsCmd = h.commands.get('ds');
  const img = { type: 'image', attachment: { attachmentId: 'img-fb-1', mediaType: 'image/png', bytes: 20, width: 2, height: 2 } };

  const res = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' 梳理整套匿名出网架构并给师傅话术',
    attachments: [img],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.activationCalls.length, 1);
  assert.equal(h.activationCalls[0].provider, 'fork');
  const firstChildId = h.activationCalls[0].childId;

  // Simulate DSH 0.2.2 captureLocalResult returning { output: [], stopReason: 'error' } while child session logged context_length_exceeded
  childLogs.set(firstChildId, [
    {
      type: 'turn/end',
      data: {
        turn: 541,
        reason: {
          kind: 'error',
          error: {
            message: "官方 · DeepSeek: This model's maximum context length is 1048576 tokens. However, you requested 15479301 tokens (context_length_exceeded)",
          },
        },
      },
    },
  ]);
  h.resolvers.get(firstChildId)({ output: [], stopReason: 'error' });

  // Wait for automatic spawn retry to launch!
  await until(() => h.activationCalls.length === 2);
  const retrySpec = h.activationCalls[1];
  assert.equal(retrySpec.provider, 'spawn', 'auto-retry MUST switch to lightweight spawn');
  assert.ok(h.readDirectList().includes(retrySpec.childId), 'auto-retry MUST preserve directMode');
  assert.deepEqual(retrySpec.prompt[0], img, 'auto-retry MUST preserve attachments');
  const retryPromptText = retrySpec.prompt[1].text;
  assert.match(retryPromptText, /主对话近期上下文摘要/, 'spawn prompt must include recent parent digest');
  assert.match(retryPromptText, /Whonix Tor -> 云端 Windows -> Ubuntu/);
  assert.match(retryPromptText, /原会话全文入口/);

  // A visible retry notice card should have been appended
  const noticeCard = h.appended.find((e) => e.type === 'command/done' && /自动切换轻装重试/.test(e.data.text));
  assert.ok(noticeCard, 'must post visible auto-retry card in parent chat');
  assert.match(noticeCard.data.commandId, /^derive-card-/);
  assert.match(noticeCard.data.text, /15479301 tokens/);

  // Now complete the lightweight spawn retry!
  h.resolvers.get(retrySpec.childId)({
    stopReason: 'completed',
    output: [{ type: 'text', text: '给师傅的话术：我目前搭了本地 Windows → Whonix/Tor → 云端 Windows → Ubuntu 四跳链路……' }],
  });

  await until(() => h.appended.some((e) => e.type === 'command/done' && /✅ 并行 #1 已完成/.test(e.data.text)));
  const doneCard = h.appended.find((e) => e.type === 'command/done' && /✅ 并行 #1 已完成/.test(e.data.text));
  assert.match(doneCard.data.text, /给师傅的话术/);
  assert.match(doneCard.data.commandId, /^derive-result-/);

  // Status board shows #1 completed (NOT stuck as error)
  const board = await dsCmd.handler({ agent: h.parent, rawInput: 'list', attachments: [], signal: new AbortController().signal });
  assert.match(board.text, /#1 ✅ 已完成/);
});

test('non-context subagent error reads real error message from child session instead of printing vague empty-output notice', async (t) => {
  const childLogs = new Map();
  const h = createHost(t, { childLogsById: childLogs });
  const dsCmd = h.commands.get('ds');

  await dsCmd.handler({
    agent: h.parent,
    rawInput: ' 查一下云端接口',
    attachments: [],
    signal: new AbortController().signal,
  });
  const childId = h.activationCalls[0].childId;
  childLogs.set(childId, [
    {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'error', error: { message: 'HTTP 503 upstream gateway overloaded' } } },
    },
  ]);
  h.resolvers.get(childId)({ output: [], stopReason: 'error' });

  await until(() => h.appended.some((e) => e.type === 'command/done'));
  assert.equal(h.activationCalls.length, 1, 'non-context error must NOT trigger spawn retry');
  const errCard = h.appended.find((e) => e.type === 'command/done');
  assert.equal(errCard.data.kind, 'error');
  assert.match(errCard.data.text, /HTTP 503 upstream gateway overloaded/);
  assert.doesNotMatch(errCard.data.text, /子代理未输出正文结论/);
});
