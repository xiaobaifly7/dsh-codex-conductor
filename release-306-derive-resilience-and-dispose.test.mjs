// node --test --test-timeout=60000 release-306-derive-resilience-and-dispose.test.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import * as deriveMod from './derive.mjs';
import { realPathKey } from './worktree.mjs';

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
    register(def) {
      map.set(def.name, def);
      return () => { if (map.get(def.name) === def) map.delete(def.name); };
    },
    get(name) { return map.get(name); },
  };
}

function createHost(t, { seedLegacyStore = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-r306-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const stores = globalThis[Symbol.for('dsh-codex-conductor.stores')] ??= new Map();
  const storeKey = realPathKey(stateDir);
  if (seedLegacyStore) {
    stores.set(storeKey, {
      repoLocks: new Map(),
      activeDispatchSlots: new Map(),
      slotSeqByKey: new Map(),
      slotMutationSeq: 0,
      // Simulate pre-PR#271 closure pinned on globalThis without updateChildForRetry
      deriveRunStore: {
        recordLaunch: () => ({ seq: 1 }),
        recordSettled: () => null,
        listForParent: () => [],
      },
    });
  }
  t.after(() => stores.delete(storeKey));

  const bus = new EventEmitter();
  const commands = createCommandRegistry();
  const appended = [];
  const activationCalls = [];
  const promptCalls = [];
  const readSessionCalls = [];
  const jobStarts = [];
  const resolvers = new Map();
  const disposers = [];
  const preStepHandlers = [];
  let seq = 0;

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
        { type: 'session/title', time: Date.now() - 5000, data: { title: '主线会话' } },
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我查一下匿名链路状态' }] } },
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
  const goalsById = new Map();
  const goals = {
    get: (agent) => goalsById.get(agent?.id),
    create: (agent, req) => {
      const g = { id: `g-${randomUUID().slice(0, 6)}`, revision: 1, objective: req.objective, phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 30 };
      goalsById.set(agent.id, g);
      return g;
    },
    edit: (agent, ref, req) => {
      const cur = goalsById.get(agent.id);
      const next = { ...cur, revision: cur.revision + 1, objective: req.objective ?? cur.objective };
      goalsById.set(agent.id, next);
      return next;
    },
    resume: (agent) => {
      const cur = goalsById.get(agent.id);
      const next = { ...cur, revision: cur.revision + 1, phase: 'active', activation: 'armed' };
      goalsById.set(agent.id, next);
      return next;
    },
  };

  const subagents = {
    getProvider: (name) => (['fork', 'spawn'].includes(name) ? { name } : undefined),
    resolveMaxDepth: () => 10,
    startActivation: async (spec) => {
      activationCalls.push(spec);
      const childId = spec.childId ?? `sub-child-${++seq}`;
      const childAgent = {
        id: childId,
        status: 'running',
        inbox: { nextTurn: [], nextStep: [] },
        session: { id: childId, header: { id: childId, cwd: repoDir }, log: [] },
        followup() {},
      };
      agents.set(childId, childAgent);
      bus.emit('agent/created', { agent: childAgent });
      let resolveResult;
      const result = new Promise((resolve) => { resolveResult = resolve; });
      resolvers.set(childId, { resolve: resolveResult, agent: childAgent });
      return { childId, name: `agent-${activationCalls.length}`, messageId: `m-${activationCalls.length}`, result };
    },
  };

  const sessionController = {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    create: async (request) => {
      const id = `session-new-${String(++seq).padStart(2, '0')}`;
      const childAgent = {
        id,
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        session: { id, header: { id, cwd: request.cwd }, log: [] },
        followup() {},
      };
      agents.set(id, childAgent);
      return { sessionId: id };
    },
    rename: async () => {},
    prompt: async (req) => {
      const id = req.sessionId;
      const text = typeof req.text === 'string'
        ? req.text
        : Array.isArray(req.content) ? req.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n') : '';
      promptCalls.push({
        sessionId: id,
        text,
        directAtDeliver: readDirectList().includes(id),
        goalAtDeliver: goalsById.get(id)?.objective ?? null,
      });
      return { accepted: true };
    },
    updateQueue: async () => ({ accepted: true }),
  };

  const services = {
    agents,
    commands,
    goals,
    subagents,
    sessionController,
    sessionQuery: {
      readSession: async (id) => {
        readSessionCalls.push(id);
        return { events: [] };
      },
    },
    jobs: {
      list: () => [],
      start: (spec) => {
        jobStarts.push(spec);
        return `bg-${jobStarts.length}`;
      },
      wait: async () => ({ status: 'running' }),
    },
    settings: {},
    workspaceRegistry: {
      pinnedSessionIds: [],
      archivedSessionIds: [],
      list: () => [{ id: 'ws-1', title: 'proj', sessionIds: [PARENT], attachSession: async () => {} }],
      pinSession: async () => {},
    },
  };

  const tools = new Map();
  const ctx = {
    get: (name) => services[name],
    on: (event, fn) => {
      if (event === 'agent/pre-step') preStepHandlers.push(fn);
      bus.on(event, fn);
      return () => bus.off(event, fn);
    },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    inject: (deps, cb) => {
      if (deps.every((d) => services[d] !== undefined)) {
        const scope = { get: (n) => services[n], effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); } };
        cb(scope);
      }
    },
    tools: {
      register(def) { tools.set(def.name, def); },
      guard() {},
      get: (n) => tools.get(n),
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  apply(ctx, { workspaces: [repoDir], stateDir, autoResume: { enabled: false } }, async (args) => {
    if (args[0] === 'status') return { job_id: args[1], status: 'running', context: { owner: PARENT } };
    return { total: 0, next_offset: null, jobs: [] };
  });

  const runPreStep = async (agent, messages) => {
    let idx = 0;
    const next = async () => {
      if (idx >= preStepHandlers.length) return { kind: 'enter', messages };
      const fn = preStepHandlers[idx++];
      return await fn({ agent, messages }, next);
    };
    return await next();
  };

  return {
    parent,
    agents,
    commands,
    tools,
    appended,
    activationCalls,
    promptCalls,
    readSessionCalls,
    jobStarts,
    resolvers,
    stores,
    storeKey,
    readDirectList,
    runPreStep,
    dispose: () => { while (disposers.length) disposers.pop()(); },
  };
}

test('hot-reload replaces legacy globalThis deriveRunStore closure, prefers in-memory child log, retries fork->spawn cleanly, and removes dead fork from direct-sessions', async (t) => {
  const h = createHost(t, { seedLegacyStore: true });
  assert.equal(h.stores.get(h.storeKey).deriveRunStore, undefined, 'legacy deriveRunStore closure must be purged from globalThis store');

  const dsCmd = h.commands.get('ds');
  const launch = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' --goal 查一下当前链路并修好',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(launch.kind, 'success');
  const forkChildId = h.activationCalls[0].childId;
  assert.ok(h.readDirectList().includes(forkChildId), 'fork child starts in direct mode');

  // Put CONTEXT_WINDOW_EXCEEDED directly on live child's in-memory session.log
  h.resolvers.get(forkChildId).agent.session.log.push({
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'CONTEXT_WINDOW_EXCEEDED: 15M tokens' } } },
  });

  // Settle fork child with error and NO diagnostic field (real DSH behavior)
  h.resolvers.get(forkChildId).resolve({ stopReason: 'error', output: [] });

  await until(() => h.activationCalls.length === 2);
  assert.equal(h.readSessionCalls.length, 0, 'must NOT hit disk sessionQuery.readSession when live child log already has the error');
  assert.equal(h.activationCalls[1].provider, 'spawn', 'must automatically retry with spawn provider');
  const spawnChildId = h.activationCalls[1].childId;
  assert.ok(h.readDirectList().includes(spawnChildId), 'retried spawn child must be in direct mode');
  assert.equal(h.readDirectList().includes(forkChildId), false, 'dead fork child must be cleaned up from direct-sessions.json');

  // Complete the retried spawn child and verify completion card includes Goal badge
  h.resolvers.get(spawnChildId).resolve({
    stopReason: 'completed',
    output: [{ type: 'text', text: '链路已核对完毕，全部正常。' }],
  });
  await until(() => h.appended.filter((e) => e.type === 'command/done').length >= 2);
  const doneCard = h.appended.filter((e) => e.type === 'command/done').at(-1);
  assert.match(doneCard.data.text, /✅ 并行 #1 已完成/);
  assert.match(doneCard.data.text, /DeepSeek 直接执行｜Goal 跑到底/);
  assert.match(doneCard.data.text, /链路已核对完毕/);
});

test('/ds --new --goal enables directMode, arms Goal, and injects direct+goal prompt lines BEFORE first prompt delivery (zero race)', async (t) => {
  const h = createHost(t);
  const dsCmd = h.commands.get('ds');
  const res = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' --new --goal 独立重构并验证部署脚本',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.equal(h.promptCalls.length, 1);
  const delivered = h.promptCalls[0];
  assert.equal(delivered.directAtDeliver, true, 'directMode MUST be active BEFORE deliverWithAttachments runs');
  assert.equal(delivered.goalAtDeliver, '独立重构并验证部署脚本', 'native Goal MUST be armed BEFORE deliverWithAttachments runs');
  assert.match(delivered.text, /DeepSeek 直接执行模式/);
  assert.match(delivered.text, /Goal 模式/);
  assert.doesNotMatch(delivered.text, /再开始规划/);
});

test('/ds-goal delivers MODE_NOTICE.on on Goal-driven first turn even without source.kind=user', async (t) => {
  const h = createHost(t);
  const dsGoalCmd = h.commands.get('ds-goal');
  const res = await dsGoalCmd.handler({
    agent: h.parent,
    rawInput: ' 把服务健康检查彻底修好',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');

  const goalMsg = { id: 'goal-step-1', role: 'user', content: [{ type: 'text', text: 'Continue goal' }], source: { kind: 'goal' } };
  const decision1 = await h.runPreStep(h.parent, [goalMsg]);
  const added1 = decision1.messages.slice(1).map((m) => m.content?.[0]?.text ?? '').join('\n');
  assert.match(added1, /切到直接执行模式/, 'first Goal step must carry MODE_NOTICE.on');

  // Second step must NOT repeat the notice
  const decision2 = await h.runPreStep(h.parent, [{ ...goalMsg, id: 'goal-step-2' }]);
  const added2 = decision2.messages.slice(1).map((m) => m.content?.[0]?.text ?? '').join('\n');
  assert.doesNotMatch(added2, /切到直接执行模式/);
});

test('disposed plugin instance does not register new zombie background jobs', async (t) => {
  const h = createHost(t);
  const statusTool = h.tools.get('codex_status');
  assert.ok(statusTool);

  h.dispose();
  await statusTool.execute({ job_id: '20261219-000858-c561b4', wait_seconds: 0 }, { agent: h.parent });
  assert.equal(h.jobStarts.length, 0, 'disposed plugin must NOT call jobs.start and trigger zombie monitor_failed');
});

test('isContextLengthFailure matches CONTEXT_WINDOW_EXCEEDED and formatSubagentCompletionCard shows Goal badge', () => {
  assert.equal(deriveMod.isContextLengthFailure('CONTEXT_WINDOW_EXCEEDED'), true);
  assert.equal(deriveMod.isContextLengthFailure('normal network timeout'), false);
  const card = deriveMod.formatSubagentCompletionCard(
    { seq: 3, title: '跑到底任务', direct: true, goal: true, startedAt: 1000 },
    { stopReason: 'completed', output: [{ type: 'text', text: '全部通过' }] },
    { finishedAt: 4000 },
  );
  assert.match(card.text, /DeepSeek 直接执行｜Goal 跑到底/);
});
