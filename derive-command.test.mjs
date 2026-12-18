// node --test --test-timeout=60000 derive-command.test.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { createAliases } from './handover.mjs';
import { createIntentStore } from './intent.mjs';
import * as deriveMod from './derive.mjs';

const PARENT = 'session-11111111-1111-1111-1111-111111111111';
const SUCCESSOR = 'session-33333333-3333-3333-3333-333333333333';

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

function host(t, { status = 'running', createFn, linkSuccessor = false, withIntents = false, preRegisterDerive = false, useInject = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-derive-cmd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  if (linkSuccessor) createAliases(stateDir).link(PARENT, SUCCESSOR);
  if (withIntents) {
    const store = createIntentStore(stateDir);
    store.open(PARENT, { utterance: { u: 'u1', text: '重构连接池并压测', at: new Date().toISOString() } });
    store.open(PARENT, { utterance: { u: 'u2', text: '给监控加告警', at: new Date().toISOString() } });
  }
  const bus = new EventEmitter();
  const preSteps = [];
  const createCalls = [];
  const promptCalls = [];
  const childFollowups = [];
  const queueCalls = [];
  const warnings = [];
  const disposers = [];
  const commands = createCommandRegistry();
  if (preRegisterDerive) commands.register({ name: 'derive', description: 'existing', handler: () => ({ kind: 'success' }) });

  const inbox = { nextTurn: [], nextStep: [], get hasPending() { return this.nextTurn.length > 0 || this.nextStep.length > 0; } };
  const parent = {
    id: PARENT,
    status,
    inbox,
    session: {
      id: PARENT,
      header: { id: PARENT, cwd: repoDir, agentPreset: 'planner-pro' },
      log: [
        { type: 'session', cwd: repoDir, agentPreset: 'planner-pro' },
        { type: 'session/title', time: Date.now() - 9000, data: { title: '原对话主线' } },
        { type: 'user/message', time: Date.now() - 8000, data: { id: 'u-0', source: { kind: 'user' }, content: [{ type: 'text', text: '先重构连接池。' }] } },
      ],
    },
    followup(message) { inbox.nextTurn.push(message); bus.emit('agent/inbox/inserted', { agent: parent, message }); },
    steer(message) { inbox.nextStep.push(message); bus.emit('agent/inbox/inserted', { agent: parent, message }); },
    inject(message) { inbox.nextStep.push(message); },
    wakeDriver() {},
  };
  const agents = new Map([[PARENT, parent]]);
  const wsSessionIds = [PARENT];
  let seq = 0;
  const sessionController = {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    create: async (request) => {
      createCalls.push(request);
      if (createFn) return await createFn(request);
      const id = `session-22222222-2222-2222-2222-2222222222${String(++seq).padStart(2, '0')}`;
      const childInbox = { nextTurn: [], nextStep: [] };
      const childAgent = {
        id,
        status: 'idle',
        inbox: childInbox,
        session: { id, header: { id, cwd: request.cwd, agentPreset: request.agentPreset }, log: [] },
        followup(message) { childInbox.nextTurn.push(message); childFollowups.push({ sessionId: id, message }); },
      };
      agents.set(id, childAgent);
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
    commands,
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
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    ...(useInject ? {
      inject: (deps, cb) => {
        if (deps.every((d) => services[d] !== undefined)) {
          const scope = {
            get: (n) => services[n],
            effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
          };
          cb(scope);
        }
      },
    } : {}),
    tools: { register() {}, guard() {}, get: () => undefined },
    logger: { info() {}, warn: (w) => warnings.push(w), error() {} },
  };
  apply(ctx, { workspaces: [repoDir], stateDir, autoResume: { enabled: false } }, async () => ({ total: 0, next_offset: null, jobs: [] }));
  const preStep = (messages, { step = 1, signal } = {}) => {
    const runtime = { id: `rc-${randomUUID()}`, role: 'user', content: [{ type: 'text', text: 'runtime context' }], source: { kind: 'runtime-context', form: 'snapshot' } };
    const payload = { agent: parent, turn: 1, step, messages, signal };
    const run = (i) => (i < preSteps.length ? preSteps[i](payload, () => run(i + 1)) : Promise.resolve({ kind: 'enter', messages: [...messages, runtime] }));
    return run(0);
  };
  return { parent, inbox, agents, commands, stateDir, repoDir, createCalls, promptCalls, childFollowups, queueCalls, warnings, wsSessionIds, preStep,
    dispose: () => { while (disposers.length) disposers.pop()(); } };
}

test('plainDerivePurpose strips spoken filler prefixes while keeping clean titles intact', () => {
  const { plainDerivePurpose } = deriveMod;
  assert.equal(
    plainDerivePurpose('我想知道一个问题，就是说呃根据telegram,里面的这个聊天记录来看的话，不是应该把kali全搬过去吗'),
    '根据telegram,里面的这个聊天',
  );
  assert.equal(plainDerivePurpose('请问一下，帮我查一下登录超时为什么会重试三次'), '登录超时为什么会重试三次');
  assert.equal(plainDerivePurpose('呃，那个，就是说把发布脚本改成幂等的'), '把发布脚本改成幂等的');
  // 极短句子不能被剥空
  assert.equal(plainDerivePurpose('帮我查一下'), '帮我查一下');
  // 干净句子原样截取
  assert.equal(plainDerivePurpose('给 auth.mjs 补登录超时单测'), '给 auth.mjs 补登录超时单测');
  // 末尾截在标点上时去掉尾标点
  assert.equal(plainDerivePurpose('检查移动端同步、推送链路和队列回执，确认无误'), '检查移动端同步、推送链路和队列回执');
});

test('parseDeriveCommandInput parses normal, --ask, -q, and leading quote', () => {
  assert.equal(typeof deriveMod.parseDeriveCommandInput, 'function');
  assert.deepEqual(deriveMod.parseDeriveCommandInput('  给 auth.mjs 补单测  '), {
    task: '给 auth.mjs 补单测',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput(' --ask 为什么原对话没把 kali 全部搬过去？'), {
    task: '为什么原对话没把 kali 全部搬过去？',
    mode: 'ask',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput(' -q 核对一下配置路径'), {
    task: '核对一下配置路径',
    mode: 'ask',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput(' 问：刚才那个错误怎么修'), {
    task: '刚才那个错误怎么修',
    mode: 'ask',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput(' <整理给律师看的时间线> '), {
    task: '整理给律师看的时间线',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput(' 整理时间线（给律师看）'), {
    task: '整理时间线（给律师看）',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
  });
  assert.equal(deriveMod.parseDeriveCommandInput('   '), null);
  assert.equal(deriveMod.parseDeriveCommandInput('--ask   '), null);
});

test('/derive slash command registers with input hint & attachments=true, executes immediately, and returns visible receipt', async (t) => {
  const h = host(t, { status: 'running', withIntents: true });
  const cmd = h.commands.get('derive');
  assert.ok(cmd, '/derive command must be registered');
  assert.equal(cmd.input?.attachments, true, 'must accept image/file attachments');
  assert.ok(typeof cmd.input?.hint === 'string' && cmd.input.hint.length > 0);

  const res = await cmd.handler({
    agent: h.parent,
    rawInput: ' 整理给律师看的时间线',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.match(res.text, /已另开对话：整理给律师看的时间线/);
  assert.match(res.text, /session-22222222-2222-2222-2222-222222222201/);
  assert.equal(h.createCalls.length, 1);
  assert.equal(h.promptCalls.length, 1);
  assert.ok(h.promptCalls[0].content[0].text.includes('## 继承的目的清单'), 'full mode inherits intents');
  assert.equal(h.inbox.nextTurn.length, 0, 'original session inbox untouched');

  // 热卸载时释放注册，避免重注册冲突
  h.dispose();
  assert.equal(h.commands.get('derive'), undefined);
});

test('/derive --ask creates lightweight Q&A session without inheriting parent intent ledger', async (t) => {
  const h = host(t, { status: 'running', withIntents: true });
  const cmd = h.commands.get('derive');
  const res = await cmd.handler({
    agent: h.parent,
    rawInput: ' --ask 我想知道一个问题，就是说呃根据telegram聊天记录是不是该把kali全搬过去',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.match(res.text, /轻量问答/);
  assert.match(res.text, /根据telegram聊天记录是不是该/);
  const body = h.promptCalls[0].content[0].text;
  assert.match(body, /# 派生轻量问答：/);
  assert.ok(!body.includes('## 继承的目的清单'), 'ask mode must NOT inherit parent intents');
  assert.match(body, /原会话全文入口/);
  assert.match(body, /可带回原对话的结论摘要/);
  const intents = JSON.parse(readFileSync(path.join(h.stateDir, 'session-intents.json'), 'utf8'));
  assert.equal(intents['session-22222222-2222-2222-2222-222222222201'], undefined);
});

test('/derive forwards admitted image and file attachments to the derived child agent', async (t) => {
  const h = host(t, { status: 'running' });
  const cmd = h.commands.get('derive');
  const imgBlock = { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 123, width: 10, height: 10 } };
  const fileBlock = { type: 'file', attachment: { attachmentId: 'file-1', name: 'spec.pdf', bytes: 456 } };
  const res = await cmd.handler({
    agent: h.parent,
    rawInput: ' 按这两份材料核对报错原因',
    attachments: [imgBlock, fileBlock],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.match(res.text, /已附带附件：2 个/);
  assert.equal(h.childFollowups.length, 1, 'delivered via childAgent.followup to preserve admitted attachments');
  assert.equal(h.promptCalls.length, 0);
  const content = h.childFollowups[0].message.content;
  assert.equal(content.length, 3);
  assert.deepEqual(content[0], imgBlock);
  assert.deepEqual(content[1], fileBlock);
  assert.equal(content[2].type, 'text');
  assert.match(content[2].text, /已附带 2 个来自原对话的图片\/文件附件/);
});

test('/derive rejects empty input and handed-over read-only sessions cleanly', async (t) => {
  const h = host(t, { status: 'running', linkSuccessor: true });
  const cmd = h.commands.get('derive');
  const emptyRes = await cmd.handler({
    agent: h.parent,
    rawInput: '   ',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(emptyRes.kind, 'error');
  assert.match(emptyRes.text, /用法：\/derive/);

  const handedOverRes = await cmd.handler({
    agent: h.parent,
    rawInput: ' 补单测',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(handedOverRes.kind, 'error');
  assert.match(handedOverRes.text, new RegExp(SUCCESSOR));
  assert.equal(h.createCalls.length, 0);
});

test('/derive falls back to /codex-derive when /derive is already registered by another plugin', async (t) => {
  const h = host(t, { status: 'running', preRegisterDerive: true });
  assert.equal(h.commands.get('derive').description, 'existing');
  const fallback = h.commands.get('codex-derive');
  assert.ok(fallback, 'must register fallback /codex-derive');
  const res = await fallback.handler({
    agent: h.parent,
    rawInput: ' 核对构建脚本',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.createCalls.length, 1);
});

test('quoted /derive and quoted plain trigger forward the quoted text into the derived session', async (t) => {
  const h = host(t, { status: 'running' });
  const msg1 = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: '> 第 1 步校验超时 30s\n> 见 auth.mjs:42\n\n/derive --ask 查一下这个 30s 是哪儿配的' }],
    source: { kind: 'user', rpcId: randomUUID(), clientTimeZone: 'Asia/Shanghai' },
  };
  const msg2 = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: '> 需要把规则同步到三台节点\n\n另开对话，给这三台节点写巡检脚本' }],
    source: { kind: 'user', rpcId: randomUUID(), clientTimeZone: 'Asia/Shanghai' },
  };
  h.parent.followup(msg1);
  h.parent.followup(msg2);
  await until(() => h.queueCalls.length === 2);
  assert.equal(h.promptCalls.length, 2);
  const body1 = h.promptCalls[0].content[0].text;
  assert.match(body1, /# 派生轻量问答：查一下这个 30s 是哪儿配的/);
  assert.match(body1, /## 引用自原对话的内容\n> 第 1 步校验超时 30s\n> 见 auth\.mjs:42/);
  const body2 = h.promptCalls[1].content[0].text;
  assert.match(body2, /# 派生新目的：给这三台节点写巡检脚本/);
  assert.match(body2, /## 引用自原对话的内容\n> 需要把规则同步到三台节点/);
});

test('AI Hub /derive or plain trigger sent with admitted image attachment forwards image to child session', async (t) => {
  const h = host(t, { status: 'running' });
  const imgBlock = { type: 'image', attachment: { attachmentId: 'img-hub-1', mediaType: 'image/jpeg', bytes: 88, width: 8, height: 8 } };
  const msg = {
    id: randomUUID(),
    role: 'user',
    content: [imgBlock, { type: 'text', text: '/derive 看下这张报错截图是什么原因' }],
    source: { kind: 'user', rpcId: 'mobile:cm-img-1' },
  };
  h.parent.followup(msg);
  await until(() => h.queueCalls.length === 1);
  assert.equal(h.childFollowups.length, 1);
  assert.deepEqual(h.childFollowups[0].message.content[0], imgBlock);
  assert.match(h.childFollowups[0].message.content[1].text, /看下这张报错截图是什么原因/);
});
