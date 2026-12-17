// node --test --test-timeout=60000 subagent-derive-merge.test.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import * as deriveMod from './derive.mjs';

const PARENT = 'session-11111111-1111-1111-1111-111111111111';
const OTHER = 'session-44444444-4444-4444-4444-444444444444';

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

function host(t, { providers = ['fork', 'spawn'], otherEvents = [], preRegisterMerge = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-subagent-derive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const bus = new EventEmitter();
  const commands = createCommandRegistry();
  if (preRegisterMerge) commands.register({ name: 'merge', description: 'existing', handler: () => ({ kind: 'success' }) });
  const createCalls = [];
  const promptCalls = [];
  const subagentStarts = [];
  const injected = [];
  const followups = [];
  const queueCalls = [];
  const warnings = [];
  const disposers = [];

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
        { type: 'session/title', time: Date.now() - 9000, data: { title: '主线任务' } },
        { type: 'user/message', time: Date.now() - 8000, data: { id: 'u-0', source: { kind: 'user' }, content: [{ type: 'text', text: '继续重构匿名链。' }] } },
      ],
    },
    followup(message) {
      inbox.nextTurn.push(message);
      followups.push(message);
      bus.emit('agent/inbox/inserted', { agent: parent, message });
    },
    steer(message) { inbox.nextStep.push(message); bus.emit('agent/inbox/inserted', { agent: parent, message }); },
    inject(message) { injected.push(message); inbox.nextStep.push(message); },
    wakeDriver() {},
  };

  const otherLog = [...otherEvents];
  const agents = new Map([[PARENT, parent]]);
  const wsSessionIds = [PARENT];
  let seq = 0;
  let subSeq = 0;

  const subagents = {
    getProvider: (name) => (providers.includes(name) ? { name, capabilities: { continuable: true } } : undefined),
    resolveMaxDepth: () => 10,
    startContinuable: async (spec) => {
      subagentStarts.push(spec);
      const childId = `subagent-child-${String(++subSeq).padStart(2, '0')}`;
      return { childId, messageId: `msg-${subSeq}` };
    },
  };

  const sessionController = {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    create: async (request) => {
      createCalls.push(request);
      const id = `session-22222222-2222-2222-2222-2222222222${String(++seq).padStart(2, '0')}`;
      agents.set(id, { id, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { id, header: { id, cwd: request.cwd, agentPreset: request.agentPreset }, log: [] }, followup() {} });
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

  const sessionQuery = {
    readSession: async (id) => (id === OTHER ? { events: [...otherLog] } : null),
  };

  const services = {
    agents,
    commands,
    subagents,
    sessionController,
    sessionQuery,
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
  return { parent, commands, createCalls, promptCalls, subagentStarts, injected, followups, queueCalls, warnings, otherLog, stateDir,
    dispose: () => { while (disposers.length) disposers.pop()(); } };
}

test('parseDeriveCommandInput parses --fresh, --new, --ask and combinations', () => {
  assert.deepEqual(deriveMod.parseDeriveCommandInput('核对防火墙规则'), {
    task: '核对防火墙规则',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput('--fresh 写一份独立巡检脚本'), {
    task: '写一份独立巡检脚本',
    mode: 'full',
    target: 'subagent',
    provider: 'spawn',
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput('--new 独立开发可视化面板'), {
    task: '独立开发可视化面板',
    mode: 'full',
    target: 'session',
    provider: null,
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput('--new --ask 只问一个长期独立问题'), {
    task: '只问一个长期独立问题',
    mode: 'ask',
    target: 'session',
    provider: null,
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput('--ask 为什么没把 kali 全部搬过去'), {
    task: '为什么没把 kali 全部搬过去',
    mode: 'ask',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
});

test('/derive defaults to continuable fork subagent under parent without creating a top-level session', async (t) => {
  const h = host(t);
  const cmd = h.commands.get('derive');
  assert.ok(cmd);
  const img = { type: 'image', attachment: { attachmentId: 'img-sub-1', mediaType: 'image/png', bytes: 50, width: 4, height: 4 } };
  const ac = new AbortController();
  const res = await cmd.handler({
    agent: h.parent,
    rawInput: ' 我想知道一个问题，就是说呃根据telegram记录是不是该把kali全搬过去',
    attachments: [img],
    signal: ac.signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.createCalls.length, 0, 'must NOT create top-level session');
  assert.equal(h.subagentStarts.length, 1);
  const spec = h.subagentStarts[0];
  assert.equal(spec.provider, 'fork');
  assert.equal(spec.label, '根据telegram记录是不是该把k');
  assert.equal(spec.request.parent, h.parent);
  assert.equal(spec.signal, ac.signal);
  assert.equal(spec.request.prompt.length, 2);
  assert.deepEqual(spec.request.prompt[0], img);
  assert.equal(spec.request.prompt[1].type, 'text');
  assert.match(spec.request.prompt[1].text, /根据telegram记录是不是该把kali全搬过去/);
  assert.match(res.text, /已挂载并行子代理/);
  assert.match(res.text, /subagent-child-01/);
  assert.match(res.text, /自动汇入当前主对话/);
});

test('/derive --fresh starts continuable spawn subagent with parent transcript entry', async (t) => {
  const h = host(t);
  const cmd = h.commands.get('derive');
  const res = await cmd.handler({
    agent: h.parent,
    rawInput: ' --fresh 给新节点写一套巡检脚本',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.createCalls.length, 0);
  assert.equal(h.subagentStarts.length, 1);
  assert.equal(h.subagentStarts[0].provider, 'spawn');
  assert.match(h.subagentStarts[0].request.prompt[0].text, /原会话全文入口/);
  assert.match(res.text, /轻装子代理/);
});

test('/derive --new explicitly creates an independent top-level session even when subagents are available', async (t) => {
  const h = host(t);
  const cmd = h.commands.get('derive');
  const res = await cmd.handler({
    agent: h.parent,
    rawInput: ' --new 独立开发可视化面板',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.subagentStarts.length, 0);
  assert.equal(h.createCalls.length, 1);
  assert.match(res.text, /已另开对话：独立开发可视化面板/);
});

test('plain voice trigger and quoted /derive default to fork subagent when subagents service is present', async (t) => {
  const h = host(t);
  const msg = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: '> 第 40370 行提到境外 Linux 作业机\n\n另开对话，核对一下配置清单' }],
    source: { kind: 'user', rpcId: randomUUID(), clientTimeZone: 'Asia/Shanghai' },
  };
  h.parent.followup(msg);
  await until(() => h.queueCalls.length === 1);
  assert.equal(h.createCalls.length, 0);
  assert.equal(h.subagentStarts.length, 1);
  assert.equal(h.subagentStarts[0].provider, 'fork');
  assert.match(h.subagentStarts[0].request.prompt[0].text, /## 引用自原对话的内容\n> 第 40370 行提到境外 Linux 作业机/);
});

test('/derive falls back to spawn provider when fork provider is absent', async (t) => {
  const h = host(t, { providers: ['spawn'] });
  const cmd = h.commands.get('derive');
  const res = await cmd.handler({
    agent: h.parent,
    rawInput: ' 核对日志路径',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.subagentStarts.length, 1);
  assert.equal(h.subagentStarts[0].provider, 'spawn');
});

test('/derive uses DSH 0.2.2+ startActivation(delivery="parent") when startContinuable is absent', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-start-activation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const commands = createCommandRegistry();
  const activationCalls = [];
  const createCalls = [];
  const parent = {
    id: PARENT,
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    session: { id: PARENT, header: { id: PARENT, cwd: repoDir }, log: [{ type: 'session', cwd: repoDir }] },
  };
  const subagents = {
    getProvider: (name) => (['fork', 'spawn'].includes(name) ? { name } : undefined),
    resolveMaxDepth: () => 10,
    startActivation: async (spec) => {
      activationCalls.push(spec);
      return { childId: 'act-child-01', name: 'agent-1', messageId: 'msg-act-1' };
    },
  };
  const services = {
    agents: new Map([[PARENT, parent]]),
    commands,
    subagents,
    sessionController: { create: async (r) => { createCalls.push(r); return { sessionId: 'should-not-create' }; }, prompt: async () => ({}) },
    settings: {},
  };
  const ctx = {
    get: (name) => services[name],
    on: () => () => {},
    effect: () => {},
    inject: (deps, cb) => {
      if (deps.every((d) => services[d] !== undefined)) {
        cb({ get: (n) => services[n], effect: () => {} });
      }
    },
    tools: { register() {}, guard() {}, get: () => undefined },
    logger: { info() {}, warn() {}, error() {} },
  };
  apply(ctx, { workspaces: [repoDir], stateDir, autoResume: { enabled: false } }, async () => ({ total: 0, next_offset: null, jobs: [] }));
  const cmd = commands.get('derive');
  const ac = new AbortController();
  const res = await cmd.handler({ agent: parent, rawInput: ' 核对 DSH 0.2.2 子代理接口', attachments: [], signal: ac.signal });
  assert.equal(res.kind, 'success');
  assert.equal(createCalls.length, 0, 'must NOT fall back to creating a top-level session');
  assert.equal(activationCalls.length, 1);
  const spec = activationCalls[0];
  assert.equal(spec.provider, 'fork');
  assert.equal(spec.label, '核对 DSH 0.2.2 子代理接口');
  assert.equal(spec.parent, parent);
  assert.equal(spec.delivery, 'parent');
  assert.equal(spec.maxDepth, 10);
  assert.equal(spec.signal, ac.signal);
  assert.equal(Array.isArray(spec.prompt), true);
  assert.match(res.text, /act-child-01/);
  assert.match(res.text, /agent-1/);
});

test('/merge mechanically merges another session incrementally (silent by default, --wake and --all supported)', async (t) => {
  const initialEvents = [
    { type: 'session', cwd: '/repo' },
    { type: 'session/title', data: { title: '核对Kali搬迁范围' } },
    { type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '到底要不要把整个 Kali 搬过去？' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'toolCall', name: 'edit_file', arguments: { path: 'deploy/kali.yml' } }] } } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '结论：只需搬 /opt 下核心工具和五档匿名规则，不需要搬大模型权重。' }] } } },
  ];
  const h = host(t, { otherEvents: initialEvents });
  const mergeCmd = h.commands.get('merge');
  assert.ok(mergeCmd, '/merge command must be registered');

  // 1) 首次合并（静默 inject，不唤醒主对话）
  const r1 = await mergeCmd.handler({ agent: h.parent, rawInput: ` ${OTHER}`, signal: new AbortController().signal });
  assert.equal(r1.kind, 'success');
  assert.match(r1.text, /已合并会话/);
  assert.match(r1.text, /核对Kali搬迁范围/);
  assert.equal(h.injected.length, 1);
  assert.equal(h.followups.length, 0);
  const digest1 = h.injected[0].content[0].text;
  assert.match(digest1, /核对Kali搬迁范围/);
  assert.match(digest1, /只需搬 \/opt 下核心工具/);
  assert.match(digest1, /deploy\/kali\.yml/);

  // 2) 无新内容时提示无需重复合并
  const r2 = await mergeCmd.handler({ agent: h.parent, rawInput: ` ${OTHER}`, signal: new AbortController().signal });
  assert.equal(r2.kind, 'success');
  assert.match(r2.text, /没有新增/);
  assert.equal(h.injected.length, 1);

  // 3) 追加新轮次后增量合并，且 --wake 立即唤醒主对话
  h.otherLog.push(
    { type: 'user/message', data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '那 Tor 规则呢？' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '云端模型不走 Tor，仅扫描器走 Tor。' }] } } },
  );
  const r3 = await mergeCmd.handler({ agent: h.parent, rawInput: ` ${OTHER} --wake 按这个结论更新配置`, signal: new AbortController().signal });
  assert.equal(r3.kind, 'success');
  assert.equal(h.followups.length, 1, '--wake must queue/wake parent');
  const digest3 = h.followups[0].content[0].text;
  assert.match(digest3, /云端模型不走 Tor/);
  assert.match(digest3, /按这个结论更新配置/);
  assert.ok(!digest3.includes('不需要搬大模型权重'), 'incremental merge should only include new turns');

  // 4) --all 从头全量合并
  const r4 = await mergeCmd.handler({ agent: h.parent, rawInput: ` ${OTHER} --all`, signal: new AbortController().signal });
  assert.equal(r4.kind, 'success');
  assert.equal(h.injected.length, 2);
  assert.match(h.injected[1].content[0].text, /不需要搬大模型权重/);
  assert.match(h.injected[1].content[0].text, /云端模型不走 Tor/);

  // 5) 错误入参校验
  const rSelf = await mergeCmd.handler({ agent: h.parent, rawInput: ` ${PARENT}`, signal: new AbortController().signal });
  assert.equal(rSelf.kind, 'error');
  const rEmpty = await mergeCmd.handler({ agent: h.parent, rawInput: '   ', signal: new AbortController().signal });
  assert.equal(rEmpty.kind, 'error');
});

test('/merge falls back to /codex-merge when /merge is already taken', async (t) => {
  const h = host(t, { preRegisterMerge: true });
  assert.equal(h.commands.get('merge').description, 'existing');
  assert.ok(h.commands.get('codex-merge'), 'must register fallback /codex-merge');
});
