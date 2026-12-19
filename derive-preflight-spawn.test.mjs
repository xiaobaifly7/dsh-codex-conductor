// node --test --test-timeout=60000 derive-preflight-spawn.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import * as deriveMod from './derive.mjs';

const PARENT = 'session-782002f8-af80-4a9f-abcd-a6e87e2fb3a6';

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

function createHost(t, { parentSeq = 50, extraLogEvents = [], childLogsById = new Map() } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-preflight-spawn-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const bus = new EventEmitter();
  const commands = createCommandRegistry();
  const activationCalls = [];
  const resolvers = new Map();
  const appended = [];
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

  const baseLog = [
    { type: 'session', cwd: repoDir, agentPreset: 'planner-pro' },
    { type: 'session/title', time: Date.now() - 10000, data: { title: '匿名出网主线' } },
    { type: 'user/message', time: Date.now() - 9000, data: { id: 'u-noise', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'Background subagent agent-17 failed before it finished.' }] } },
    { type: 'user/message', time: Date.now() - 8000, data: { id: 'u-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Ubuntu 后面套 Tor 再加静态住宅代理怎么配？' }] } },
    { type: 'assistant/message', time: Date.now() - 5000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '结论：Tor 打底，按目标分流走静态住宅代理。' }] } } },
    ...extraLogEvents,
  ];

  const parent = {
    id: PARENT,
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    session: {
      id: PARENT,
      seq: parentSeq,
      header: { id: PARENT, cwd: repoDir, agentPreset: 'planner-pro' },
      log: baseLog,
      append(type, data) {
        const ev = { seq: ++this.seq, type, time: Date.now(), data };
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
  return { parent, commands, activationCalls, resolvers, appended, warnings, stateDir, readDirectList, dispose: () => { while (disposers.length) disposers.pop()(); } };
}

test('assessParentForFork detects oversized event count, oversized raw chars, and prior overflow', () => {
  assert.equal(typeof deriveMod.assessParentForFork, 'function');
  const small = { session: { seq: 120, log: [{ type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] } }] } };
  assert.equal(deriveMod.assessParentForFork(small).safe, true);

  const manyEvents = { session: { seq: 41527, log: [] } };
  const rEvents = deriveMod.assessParentForFork(manyEvents);
  assert.equal(rEvents.safe, false);
  assert.equal(rEvents.reason, 'events');

  const hugeTool = {
    session: {
      seq: 20,
      log: Array.from({ length: 15 }, () => ({
        type: 'tool/result',
        data: { message: { content: [{ type: 'text', text: 'x'.repeat(100_000) }] } },
      })),
    },
  };
  const rChars = deriveMod.assessParentForFork(hugeTool);
  assert.equal(rChars.safe, false);
  assert.equal(rChars.reason, 'chars');

  const rPrior = deriveMod.assessParentForFork(small, { priorOverflow: true });
  assert.equal(rPrior.safe, false);
  assert.equal(rPrior.reason, 'prior-overflow');
});

test('/ds on an oversized parent session (e.g. 41527 events) skips fork completely and launches lightweight spawn directly with recent digest', async (t) => {
  const h = createHost(t, { parentSeq: 41527 });
  const dsCmd = h.commands.get('ds');
  const res = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' 看看 Ubuntu 后面套 Tor 还有没有更好的方案',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.activationCalls.length, 1, 'must launch only ONE subagent — no doomed fork first');
  assert.equal(h.activationCalls[0].provider, 'spawn', 'must pre-flight route directly to spawn');
  assert.ok(h.readDirectList().includes(h.activationCalls[0].childId), 'must still enable directMode');
  const promptText = h.activationCalls[0].prompt[0].text;
  assert.match(promptText, /主对话近期上下文摘要/);
  assert.match(promptText, /Ubuntu 后面套 Tor 再加静态住宅代理/);
  assert.doesNotMatch(promptText, /Background subagent agent-17 failed/, 'recent digest must filter out noisy subagent-settled errors');
  assert.match(res.text, /大对话自动轻装/);
});

test('--fork explicitly overrides pre-flight auto-spawn when user forces fork', async (t) => {
  const h = createHost(t, { parentSeq: 41527 });
  const parsed = deriveMod.parseDeriveCommandInput('--fork 强制继承完整历史');
  assert.equal(parsed.provider, 'fork');
  assert.equal(parsed.forceFork, true);

  const dsCmd = h.commands.get('ds');
  const res = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' --fork 强制继承完整历史',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.activationCalls.length, 1);
  assert.equal(h.activationCalls[0].provider, 'fork');
});

test('sticky fork overflow memory: once a small-event session hits context_length_exceeded on fork, subsequent /ds calls route straight to spawn', async (t) => {
  const childLogs = new Map();
  const h = createHost(t, { parentSeq: 120, childLogsById: childLogs });
  const dsCmd = h.commands.get('ds');

  // First call: small event count -> tries fork -> hits context_length_exceeded -> auto-retries as spawn AND records sticky overflow
  await dsCmd.handler({ agent: h.parent, rawInput: ' 第一次提问', attachments: [], signal: new AbortController().signal });
  assert.equal(h.activationCalls.length, 1);
  assert.equal(h.activationCalls[0].provider, 'fork');
  const firstChildId = h.activationCalls[0].childId;
  childLogs.set(firstChildId, [
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'This model maximum context length is 1048576 tokens (context_length_exceeded)' } } } },
  ]);
  h.resolvers.get(firstChildId)({ output: [], stopReason: 'error' });
  await until(() => h.activationCalls.length === 2);
  assert.equal(h.activationCalls[1].provider, 'spawn');

  // Second call on same parent: must go STRAIGHT to spawn without trying fork again!
  const r2 = await dsCmd.handler({ agent: h.parent, rawInput: ' 第二次提问', attachments: [], signal: new AbortController().signal });
  assert.equal(r2.kind, 'success');
  assert.equal(h.activationCalls.length, 3);
  assert.equal(h.activationCalls[2].provider, 'spawn', 'subsequent call must skip doomed fork immediately');
  assert.match(r2.text, /大对话自动轻装/);
});
