// node --test --test-timeout=60000 smart-ds-and-goal-ui.test.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as deriveMod from './derive.mjs';
import { createPanelApi } from './panel.mjs';
import { apply } from './index.mjs';

const PARENT = 'session-11111111-1111-1111-1111-111111111111';
const CHILD = '3f07d3a9-85fb-4e7c-9799-8f2059de9f36';

test('1-char Chinese shortcuts and smart auto-routing parse cleanly without hijacking normal prose', () => {
  // 1-char shortcuts with space or colon
  const runGoal = deriveMod.parseDeriveCommandInput('跑 盯住 Ubuntu 渗透 24 小时', { defaultDirect: true, autoSmart: true });
  assert.equal(runGoal.target, 'session');
  assert.equal(runGoal.goal, true);
  assert.equal(runGoal.direct, true);
  assert.equal(runGoal.task, '盯住 Ubuntu 渗透 24 小时');

  const watchGoal = deriveMod.parseDeriveCommandInput('盯：看住代理池和磁盘', { defaultDirect: true, autoSmart: true });
  assert.equal(watchGoal.target, 'session');
  assert.equal(watchGoal.goal, true);
  assert.equal(watchGoal.task, '看住代理池和磁盘');

  const newSess = deriveMod.parseDeriveCommandInput('新 做一个独立的日志分析工具', { defaultDirect: true, autoSmart: true });
  assert.equal(newSess.target, 'session');
  assert.equal(Boolean(newSess.goal), false);
  assert.equal(newSess.task, '做一个独立的日志分析工具');

  const quickAsk = deriveMod.parseDeriveCommandInput('查 现在 8080 端口是谁占用的', { defaultDirect: true, autoSmart: true });
  assert.equal(quickAsk.mode, 'ask');
  assert.equal(quickAsk.target, 'subagent');
  assert.equal(quickAsk.task, '现在 8080 端口是谁占用的');

  // Normal Chinese prose starting with 新/跑/查/盯 without space/colon must NOT be stripped
  const normalProse = deriveMod.parseDeriveCommandInput('新功能架构怎么设计更合理', { defaultDirect: true, autoSmart: true });
  assert.equal(normalProse.target, 'subagent');
  assert.equal(Boolean(normalProse.goal), false);
  assert.equal(normalProse.task, '新功能架构怎么设计更合理');

  // Natural-language long-running Goal intent auto-upgrades to independent session + Goal
  const autoGoal = deriveMod.parseDeriveCommandInput('一直盯着 Ubuntu 渗透系统 24 小时不要停，发现问题直接优化', { defaultDirect: true, autoSmart: true });
  assert.equal(autoGoal.goal, true);
  assert.equal(autoGoal.autoGoal, true);
  assert.equal(autoGoal.target, 'session');
  assert.equal(autoGoal.autoPromotedSession, true);

  // Explicit --no-goal disables auto-Goal detection
  const noGoal = deriveMod.parseDeriveCommandInput('--no-goal 一直盯着日志看一眼现在是什么报错', { defaultDirect: true, autoSmart: true });
  assert.equal(Boolean(noGoal.goal), false);
  assert.equal(noGoal.target, 'subagent');

  // Explicit --subagent keeps child subagent even with long-running intent
  const staySub = deriveMod.parseDeriveCommandInput('--subagent 一直盯着渗透跑到底', { defaultDirect: true, autoSmart: true });
  assert.equal(staySub.goal, true);
  assert.equal(staySub.target, 'subagent');

  // Subcommand aliases: 并 / 批 / goal
  assert.equal(deriveMod.parseDeriveSubcommand('并')?.action, 'drain');
  assert.equal(deriveMod.parseDeriveSubcommand('并 唤醒')?.wake, true);
  assert.equal(deriveMod.parseDeriveSubcommand('批 任务A；任务B')?.action, 'batch');
  assert.deepEqual(deriveMod.parseDeriveSubcommand('goal #18 resume'), { action: 'goal', target: '#18', subAction: 'resume', objective: '' });
  assert.deepEqual(deriveMod.parseDeriveSubcommand('goal 18 暂停'), { action: 'goal', target: '18', subAction: 'pause', objective: '' });
  assert.deepEqual(deriveMod.parseDeriveSubcommand('目标 agent-29 继续'), { action: 'goal', target: 'agent-29', subAction: 'resume', objective: '' });
  assert.deepEqual(deriveMod.parseDeriveSubcommand('goal #18 盯住扫描并持续优化'), { action: 'goal', target: '#18', subAction: 'create', objective: '盯住扫描并持续优化' });
  // Colon right after 目标: must NOT be caught by goal subcommand (belongs to GOAL_WORD_PREFIX)
  assert.equal(deriveMod.parseDeriveSubcommand('目标：一直跑完'), null);
});

test('panel API exposes /session/subagent/goal and /session/subagent/launch with strict validation', async () => {
  const goalCalls = [];
  const launchCalls = [];
  const api = createPanelApi({
    cfg: { workspaces: ['*'], autoVerify: 'off' },
    conductor: { list: async () => ({ total: 0, jobs: [] }) },
    runtime: {},
    subagentGoal: async (params) => { goalCalls.push(params); return { ok: true, goal: { phase: 'active', activation: 'armed' } }; },
    subagentLaunch: async (params) => { launchCalls.push(params); return { ok: true, kind: 'session', sessionId: 'session-22222222-2222-2222-2222-222222222222' }; },
  });

  const gRes = await api('POST', '/dsh-codex-conductor/session/subagent/goal', {}, {
    sessionId: PARENT,
    childId: CHILD,
    action: 'resume',
  });
  assert.equal(gRes.ok, true);
  assert.equal(goalCalls.length, 1);
  assert.equal(goalCalls[0].action, 'resume');

  await assert.rejects(() => api('POST', '/dsh-codex-conductor/session/subagent/goal', {}, {
    sessionId: PARENT,
    childId: CHILD,
    action: 'invalid-op',
  }), /Goal 操作不正确/);

  const lRes = await api('POST', '/dsh-codex-conductor/session/subagent/launch', {}, {
    sessionId: PARENT,
    task: '持续盯盘渗透',
    mode: 'goal-session',
    direct: true,
  });
  assert.equal(lRes.ok, true);
  assert.equal(launchCalls.length, 1);
  assert.equal(launchCalls[0].mode, 'goal-session');
});

test('/dsg registers as top-level command and /ds goal controls live subagent Goal without sessionController', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-smart-ds-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const bus = new EventEmitter();
  const commands = new Map();
  const agentsMap = new Map();
  const goalsById = new Map();
  const createSessionCalls = [];
  const promptCalls = [];

  const parent = {
    id: PARENT,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    session: { id: PARENT, header: { id: PARENT, cwd: repoDir }, log: [{ type: 'session', cwd: repoDir }], append() {} },
    followup() {},
  };
  const child = {
    id: CHILD,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    session: { id: CHILD, header: { id: CHILD, cwd: repoDir, origin: 'subagent', parentSession: PARENT }, log: [], append() {} },
    followup() {},
  };
  agentsMap.set(PARENT, parent);
  agentsMap.set(CHILD, child);
  goalsById.set(CHILD, {
    id: 'goal-1',
    revision: 2,
    objective: '盯盘 24 小时',
    phase: 'paused',
    roundsStarted: 82,
    maxGoalRounds: 256,
    activation: 'disarmed',
  });

  const goalsSvc = {
    get: (ag) => goalsById.get(ag?.id),
    create: (ag, req) => {
      const g = { id: `goal-${randomUUID().slice(0, 6)}`, revision: 1, objective: req.objective, phase: 'active', roundsStarted: 0, maxGoalRounds: 256, activation: 'armed' };
      goalsById.set(ag.id, g);
      return g;
    },
    pause: (ag, ref) => {
      const cur = goalsById.get(ag.id);
      const next = { ...cur, revision: ref.revision + 1, phase: 'paused', activation: 'disarmed' };
      goalsById.set(ag.id, next);
      return next;
    },
    resume: (ag, ref) => {
      const cur = goalsById.get(ag.id);
      const next = { ...cur, revision: ref.revision + 1, phase: 'active', activation: 'armed' };
      goalsById.set(ag.id, next);
      return next;
    },
    clear: (ag) => { goalsById.delete(ag.id); },
  };

  const sessionController = {
    async create(opts) {
      const id = `session-${randomUUID()}`;
      createSessionCalls.push({ id, opts });
      const ag = { id, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { id, header: { id, cwd: repoDir }, log: [], append() {} }, followup() {} };
      agentsMap.set(id, ag);
      return { sessionId: id, agent: ag };
    },
    async resolveAgent(id) {
      if (id === CHILD) throw new Error(`session "${CHILD}" is a subagent session; use subagent delivery`);
      return { agent: agentsMap.get(id) };
    },
    async prompt() { return { messageId: 'm1' }; },
  };

  const subagentsSvc = {
    rootOf: (ag) => (ag?.id === CHILD ? parent : ag),
    listDescendants: async () => [{ kind: 'child', id: CHILD, name: 'agent-29', label: '盯盘任务', mode: 'continuable', activity: 'idle', parentId: PARENT }],
    prompt: async (req) => { promptCalls.push(req); return { messageId: 'm-sub' }; },
  };

  const ctx = {
    tools: { register() {}, guard() {} },
    commands: {
      register(def) { commands.set(def.name, def); return () => commands.delete(def.name); },
      get: (n) => commands.get(n),
    },
    get(svc) {
      if (svc === 'agents') return { get: (id) => agentsMap.get(id), list: () => [...agentsMap.values()] };
      if (svc === 'goals') return goalsSvc;
      if (svc === 'subagents') return subagentsSvc;
      if (svc === 'sessionController') return sessionController;
      if (svc === 'commands') return ctx.commands;
      return undefined;
    },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.every((d) => ctx.get(d) !== undefined)) cb(ctx);
    },
    on(ev, fn) { bus.on(ev, fn); return () => bus.off(ev, fn); },
    effect(fn) { fn(); },
    logger: { info() {}, warn() {}, error() {} },
  };

  const prevLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  try {
    apply(ctx, { workspaces: ['*'], autoVerify: 'off', stateDirectory: stateDir }, async () => ({ status: 'completed', paths: [] }));

    // 1. /dsg must be registered and launch an independent session + native Goal
    assert.ok(commands.has('dsg'), '/dsg command must be registered');
    const dsgRes = await commands.get('dsg').handler({ agent: parent, rawInput: '持续优化并监控扫描器' });
    assert.equal(dsgRes.kind, 'success');
    assert.equal(createSessionCalls.length, 1);
    const createdId = createSessionCalls[0].id;
    assert.equal(goalsById.get(createdId)?.phase, 'active');
    assert.equal(goalsById.get(createdId)?.activation, 'armed');

    // 2. /ds goal agent-29 resume must directly resume live subagent without touching sessionController.resolveAgent
    const resumeRes = await commands.get('ds').handler({ agent: parent, rawInput: 'goal agent-29 resume' });
    assert.equal(resumeRes.kind, 'success');
    assert.equal(goalsById.get(CHILD)?.phase, 'active');
    assert.equal(goalsById.get(CHILD)?.activation, 'armed');
    assert.match(resumeRes.text, /已恢复/);

    // 3. /ds goal agent-29 pause works too
    const pauseRes = await commands.get('ds').handler({ agent: parent, rawInput: 'goal agent-29 暂停' });
    assert.equal(pauseRes.kind, 'success');
    assert.equal(goalsById.get(CHILD)?.phase, 'paused');
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
  }
});
