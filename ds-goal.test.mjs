// node --test --test-timeout=60000 ds-goal.test.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { createAliases } from './handover.mjs';
import * as deriveMod from './derive.mjs';

const PARENT = 'session-11111111-1111-1111-1111-111111111111';
const SUCCESSOR = 'session-33333333-3333-3333-3333-333333333333';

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

function createMockGoals(agents) {
  const byId = new Map();
  const calls = [];
  return {
    calls,
    byId,
    get(agent) {
      return byId.get(agent?.id);
    },
    create(agent, request) {
      if (agents.get(agent?.id) !== agent) throw new Error('GOAL_AGENT_NOT_LIVE');
      const cur = byId.get(agent.id);
      if (cur && cur.phase !== 'complete') throw new Error('GOAL_ALREADY_EXISTS');
      const g = {
        id: `goal-${randomUUID().slice(0, 8)}`,
        revision: 1,
        objective: request.objective,
        phase: 'active',
        roundsStarted: 0,
        maxGoalRounds: request.maxGoalRounds ?? 30,
        activation: 'armed',
      };
      byId.set(agent.id, g);
      calls.push({ op: 'create', agentId: agent.id, objective: request.objective });
      return g;
    },
    edit(agent, ref, request) {
      const cur = byId.get(agent.id);
      assert.ok(cur && cur.id === ref.id && cur.revision === ref.revision);
      const next = { ...cur, revision: cur.revision + 1, objective: request.objective ?? cur.objective };
      byId.set(agent.id, next);
      calls.push({ op: 'edit', agentId: agent.id, objective: next.objective });
      return next;
    },
    pause(agent, ref) {
      const cur = byId.get(agent.id);
      assert.ok(cur && cur.id === ref.id && cur.revision === ref.revision);
      const next = { ...cur, revision: cur.revision + 1, phase: 'paused', activation: 'disarmed' };
      byId.set(agent.id, next);
      calls.push({ op: 'pause', agentId: agent.id });
      return next;
    },
    resume(agent, ref) {
      const cur = byId.get(agent.id);
      assert.ok(cur && cur.id === ref.id && cur.revision === ref.revision);
      const next = { ...cur, revision: cur.revision + 1, phase: 'active', activation: 'armed' };
      byId.set(agent.id, next);
      calls.push({ op: 'resume', agentId: agent.id });
      return next;
    },
    clear(agent, ref) {
      const cur = byId.get(agent.id);
      assert.ok(cur && cur.id === ref.id && cur.revision === ref.revision);
      byId.delete(agent.id);
      calls.push({ op: 'clear', agentId: agent.id });
    },
  };
}

function createHost(t, { linkSuccessor = false, preRegisterDsGoal = false, registerChildInAgents = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-ds-goal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  if (linkSuccessor) createAliases(stateDir).link(PARENT, SUCCESSOR);

  const bus = new EventEmitter();
  const commands = createCommandRegistry();
  if (preRegisterDsGoal) commands.register({ name: 'ds-goal', description: 'existing', handler: () => ({ kind: 'success' }) });
  const promptSections = [];
  const parentFollowups = [];
  const activationCalls = [];
  const createCalls = [];
  const warnings = [];
  const disposers = [];

  const inbox = { nextTurn: [], nextStep: [], get hasPending() { return this.nextTurn.length > 0 || this.nextStep.length > 0; } };
  const parent = {
    id: PARENT,
    status: 'idle',
    inbox,
    session: {
      id: PARENT,
      header: { id: PARENT, cwd: repoDir, agentPreset: 'planner-pro' },
      log: [
        { type: 'session', cwd: repoDir, agentPreset: 'planner-pro' },
        { type: 'session/title', time: Date.now() - 9000, data: { title: '主线' } },
      ],
      append() {},
    },
    followup(message) { parentFollowups.push(message); inbox.nextTurn.push(message); },
    steer(message) { inbox.nextStep.push(message); },
    inject(message) { inbox.nextStep.push(message); },
    wakeDriver() {},
  };

  const agents = new Map([[PARENT, parent]]);
  const goals = createMockGoals(agents);

  const readDirectList = () => {
    try {
      const parsed = JSON.parse(readFileSync(path.join(stateDir, 'direct-sessions.json'), 'utf8'));
      return Array.isArray(parsed.sessions) ? parsed.sessions : [];
    } catch {
      return [];
    }
  };

  let childCounter = 0;
  const subagents = {
    getProvider: (name) => (['fork', 'spawn'].includes(name) ? { name } : undefined),
    resolveMaxDepth: () => 10,
    startActivation: async (spec) => {
      activationCalls.push(spec);
      const childId = spec.childId ?? `sub-goal-${++childCounter}`;
      const childAgent = {
        id: childId,
        status: 'running',
        inbox: { nextTurn: [], nextStep: [] },
        session: { id: childId, header: { id: childId, cwd: repoDir, origin: 'subagent' }, log: [] },
        followup() {},
      };
      if (registerChildInAgents) agents.set(childId, childAgent);
      bus.emit('agent/created', { agent: childAgent });
      return { childId, name: `agent-${childCounter}`, messageId: `msg-${childCounter}`, result: new Promise(() => {}) };
    },
  };

  const sessionController = {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    create: async (request) => {
      createCalls.push(request);
      const id = `session-new-${String(++childCounter).padStart(2, '0')}`;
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
    prompt: async () => ({ accepted: true }),
    updateQueue: async () => ({ accepted: true }),
  };

  const services = {
    agents,
    commands,
    goals,
    subagents,
    sessionController,
    settings: {},
    systemPrompt: {
      section(def) { promptSections.push(def); },
    },
    workspaceRegistry: {
      pinnedSessionIds: [],
      archivedSessionIds: [],
      list: () => [{ id: 'ws-main', title: '项目', sessionIds: [PARENT], attachSession: async () => {} }],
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
  return {
    parent,
    agents,
    commands,
    goals,
    promptSections,
    parentFollowups,
    activationCalls,
    createCalls,
    warnings,
    readDirectList,
    dispose: () => { while (disposers.length) disposers.pop()(); },
  };
}

test('parseDeriveCommandInput parses --goal, -g, 跑到底： without breaking default shape', () => {
  assert.deepEqual(deriveMod.parseDeriveCommandInput('--goal 把整套发布脚本修完并跑通测试', { defaultDirect: true }), {
    task: '把整套发布脚本修完并跑通测试',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
    direct: true,
    goal: true,
  });
  assert.deepEqual(deriveMod.parseDeriveCommandInput('跑到底：把端口放行和启动项全搞定'), {
    task: '把端口放行和启动项全搞定',
    mode: 'full',
    target: 'subagent',
    provider: 'fork',
    quote: null,
    goal: true,
  });
  // Without --goal, goal key must remain omitted for backward compatibility
  assert.equal('goal' in deriveMod.parseDeriveCommandInput('普通查一下日志'), false);
});

test('/ds-goal enables directMode + creates/updates native DSH Goal in one command, supports attachments and lifecycle subcommands', async (t) => {
  const h = createHost(t);
  const cmd = h.commands.get('ds-goal');
  assert.ok(cmd, '/ds-goal must be registered');
  assert.equal(cmd.input?.attachments, true);

  const img = { type: 'image', attachment: { attachmentId: 'img-g1', mediaType: 'image/png', bytes: 42, width: 4, height: 4 } };
  const r1 = await cmd.handler({
    agent: h.parent,
    rawInput: ' 把防火墙和重启计划任务彻底修好并实测连通',
    attachments: [img],
    signal: new AbortController().signal,
  });
  assert.equal(r1.kind, 'success');
  assert.ok(h.readDirectList().includes(PARENT), 'must enable directMode for current session');
  assert.equal(h.goals.calls.length, 1);
  assert.equal(h.goals.calls[0].op, 'create');
  assert.equal(h.goals.calls[0].objective, '把防火墙和重启计划任务彻底修好并实测连通');
  assert.equal(h.parentFollowups.length, 1, 'must forward attachments for the goal objective');
  assert.deepEqual(h.parentFollowups[0].content[0], img);
  assert.match(r1.text, /DeepSeek 直接执行 \+ Goal 跑到底/);

  // Verify DIRECT_SECTION explicitly overrides any static "只规划为准" personaSuffix
  const plannerSection = h.promptSections.find((s) => s.name === 'codex-conductor:planner');
  if (plannerSection) {
    const rendered = plannerSection.text({ scope: h.parent });
    assert.match(rendered, /高于.*只规划/);
    assert.match(rendered, /做到结束/);
  }

  // Pause -> replace objective (must edit + resume cleanly without GOAL_ALREADY_EXISTS)
  const rPause = await cmd.handler({ agent: h.parent, rawInput: 'pause', attachments: [], signal: new AbortController().signal });
  assert.equal(rPause.kind, 'success');
  assert.equal(h.goals.get(h.parent).phase, 'paused');

  const r2 = await cmd.handler({ agent: h.parent, rawInput: ' 改目标：连同监控告警一起验证通过', attachments: [], signal: new AbortController().signal });
  assert.equal(r2.kind, 'success');
  assert.equal(h.goals.get(h.parent).phase, 'active');
  assert.equal(h.goals.get(h.parent).activation, 'armed');
  assert.equal(h.goals.get(h.parent).objective, '改目标：连同监控告警一起验证通过');

  // Status & clear
  const rStatus = await cmd.handler({ agent: h.parent, rawInput: 'status', attachments: [], signal: new AbortController().signal });
  assert.equal(rStatus.kind, 'success');
  assert.match(rStatus.text, /直接执行/);
  assert.match(rStatus.text, /改目标：连同监控告警一起验证通过/);

  const rClear = await cmd.handler({ agent: h.parent, rawInput: 'clear', attachments: [], signal: new AbortController().signal });
  assert.equal(rClear.kind, 'success');
  assert.equal(h.goals.get(h.parent), undefined);
});

test('/conductor goal <objective> works as an alias for /ds-goal', async (t) => {
  const h = createHost(t);
  const conductorCmd = h.commands.get('conductor');
  const res = await conductorCmd.handler({
    agent: h.parent,
    rawInput: 'goal 把所有测试用例修通并验证',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(res.kind, 'success');
  assert.ok(h.readDirectList().includes(PARENT));
  assert.equal(h.goals.get(h.parent)?.objective, '把所有测试用例修通并验证');
});

test('/ds --goal arms native Goal on live subagent and --new standalone session, and shows Goal badge', async (t) => {
  const h = createHost(t);
  const dsCmd = h.commands.get('ds');

  // 1) Parallel subagent with --goal
  const rSub = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' --goal 把端口映射和日志问题查清并修好',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(rSub.kind, 'success');
  const childId = h.activationCalls[0].childId;
  assert.ok(h.readDirectList().includes(childId), 'subagent must be in directMode');
  assert.equal(h.goals.byId.get(childId)?.objective, '把端口映射和日志问题查清并修好', 'must arm native Goal on live subagent');
  assert.match(h.activationCalls[0].prompt[0].text, /跑到底/);
  assert.match(rSub.text, /Goal 跑到底/);

  // Status board also shows Goal 跑到底
  const board = await dsCmd.handler({ agent: h.parent, rawInput: 'list', attachments: [], signal: new AbortController().signal });
  assert.equal(board.kind, 'success');
  assert.match(board.text, /Goal 跑到底/);

  // 2) Standalone --new --goal session
  const rNew = await dsCmd.handler({
    agent: h.parent,
    rawInput: ' --new --goal 独立把迁移脚本重构并跑通',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(rNew.kind, 'success');
  assert.equal(h.createCalls.length, 1);
  const newId = [...h.agents.keys()].find((id) => id.startsWith('session-new-'));
  assert.ok(newId);
  assert.ok(h.readDirectList().includes(newId), '--new --goal must enable directMode');
  assert.equal(h.goals.byId.get(newId)?.objective, '独立把迁移脚本重构并跑通', '--new --goal must arm native Goal');
  assert.match(rNew.text, /Goal 跑到底/);
});

test('/ds-goal refuses handed-over read-only sessions and falls back to /codex-ds-goal on collision', async (t) => {
  const h1 = createHost(t, { linkSuccessor: true });
  const r1 = await h1.commands.get('ds-goal').handler({
    agent: h1.parent,
    rawInput: ' 跑到底修好它',
    attachments: [],
    signal: new AbortController().signal,
  });
  assert.equal(r1.kind, 'error');
  assert.match(r1.text, new RegExp(SUCCESSOR));

  const h2 = createHost(t, { preRegisterDsGoal: true });
  assert.equal(h2.commands.get('ds-goal').description, 'existing');
  assert.ok(h2.commands.get('codex-ds-goal'), 'must register fallback /codex-ds-goal');
});
