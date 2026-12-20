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

test('installSubagentGoalBarBridge intercepts subagent routing errors on remote.goals while leaving main sessions untouched', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
  let factory;
  const fetchCalls = [];
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) { factory = mod.factory; },
      },
    },
    fetch: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      fetchCalls.push({ url, body });
      if (body?.action === 'clear') {
        return { ok: true, status: 200, json: async () => ({ ok: true, goal: null }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          goal: {
            id: 'goal-1',
            revision: 4,
            objective: body?.objective || '盯盘 24 小时',
            phase: body?.action === 'pause' ? 'paused' : 'active',
            activation: body?.action === 'pause' ? 'disarmed' : 'armed',
            roundsStarted: 97,
            maxGoalRounds: 256,
            createdAt: 1000,
            updatedAt: 2000,
          },
        }),
      };
    },
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  vm.runInNewContext(src, sandbox);
  const exports = factory((id) => {
    if (id === 'react') {
      return {
        createElement: () => null,
        useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
        useEffect: () => {},
        useRef: (v) => ({ current: v }),
        useMemo: (fn) => fn(),
      };
    }
    if (id === 'react-dom') return { createPortal: (x) => x };
    return {};
  });

  const subErr = { ok: false, error: { code: 'session/agent-busy', message: `session "${CHILD}" is a subagent session; use subagent delivery` } };
  const mainOk = { ok: true, value: { id: 'goal-main', revision: 1, phase: 'active', activation: 'armed' } };
  const origResume = async (sid) => (sid === CHILD ? subErr : mainOk);
  const origPause = async (sid) => (sid === CHILD ? subErr : mainOk);
  const origEdit = async (sid) => (sid === CHILD ? subErr : mainOk);
  const origGet = async (sid) => (sid === CHILD ? subErr : mainOk);
  const origClear = async (sid) => (sid === CHILD ? subErr : { ok: true, value: { id: 'goal-main', revision: 1 } });

  const remoteGoals = {
    get: origGet,
    resume: origResume,
    pause: origPause,
    edit: origEdit,
    clear: origClear,
  };
  let cleanup = null;
  const mockCtx = {
    inject(deps, cb) {
      if (deps.includes('remote.goals')) {
        cb({
          get: (k) => (k === 'remote.goals' ? remoteGoals : undefined),
          effect: (fn) => { cleanup = fn(); },
        });
      }
    },
  };

  exports.installSubagentGoalBarBridge(mockCtx);

  // Main session passes straight through untouched
  const mRes = await remoteGoals.resume(PARENT, { id: 'goal-main', revision: 1 });
  assert.deepEqual(mRes, mainOk);
  assert.equal(fetchCalls.length, 0);

  // Subagent get / resume / pause / edit / clear all fall back cleanly to /session/subagent/goal
  const gRes = await remoteGoals.get(CHILD);
  assert.equal(gRes.ok, true);
  assert.equal(gRes.value.activation, 'armed');

  const rRes = await remoteGoals.resume(CHILD, { id: 'goal-1', revision: 3 });
  assert.equal(rRes.ok, true);
  assert.equal(rRes.value.phase, 'active');

  const pRes = await remoteGoals.pause(CHILD, { id: 'goal-1', revision: 4 });
  assert.equal(pRes.ok, true);
  assert.equal(pRes.value.phase, 'paused');

  const eRes = await remoteGoals.edit(CHILD, { id: 'goal-1', revision: 4 }, { objective: '新目标' });
  assert.equal(eRes.ok, true);
  assert.equal(eRes.value.objective, '新目标');

  const cRes = await remoteGoals.clear(CHILD, { id: 'goal-1', revision: 4 });
  assert.equal(cRes.ok, true);
  assert.deepEqual(cRes.value, { id: 'goal-1', revision: 4 });
  assert.equal(fetchCalls.length, 5);
  assert.deepEqual(fetchCalls.map((c) => c.body.action), ['status', 'resume', 'pause', 'edit', 'clear']);

  // Disposal restores original methods cleanly
  cleanup();
  assert.equal(remoteGoals.resume, origResume);
  assert.equal(remoteGoals.get, origGet);
});
