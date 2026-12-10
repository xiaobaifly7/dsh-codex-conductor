// node --test --test-timeout=60000 derive.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { createAliases } from './handover.mjs';
import { createPurposeStore, buildWorkspaceOverview } from './purpose.mjs';
import { createIntentStore, buildSessionIntents } from './intent.mjs';
import { buildDeriveSteerMessage, deriveSession, validateDeriveArgs } from './derive.mjs';
import { PANEL_PATH, registerPanel } from './panel.mjs';

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'README.md'), 'init\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function createMockHost(t, {
  repoDir,
  stateDir,
  parentId = 'session-11111111-1111-1111-1111-111111111111',
  parentPreset = 'planner-pro',
  parentTitle = '原对话核心重构',
  parentPinned = true,
  createFn,
  promptFn,
  connectionRejection = () => undefined,
  plannerReads = 'open',
  hasSessionRead = true,
} = {}) {
  const bus = new EventEmitter();
  const tools = new Map();
  const guards = [];
  const createCalls = [];
  const promptCalls = [];
  const renameCalls = [];
  const pinCalls = [];
  const attachCalls = [];
  const insertBeforeCalls = [];
  const goalMutations = [];
  let panelHandler;

  const parentGoal = {
    id: 'goal-parent-1',
    phase: 'active',
    revision: 3,
    objective: '持续推进原对话核心重构目标',
    maxGoalRounds: 10,
    roundsStarted: 2,
  };

  const parentLog = [
    { type: 'session', cwd: repoDir, agentPreset: parentPreset },
    { type: 'session/title', time: Date.now() - 60_000, data: { title: parentTitle } },
    {
      type: 'user/message',
      time: Date.now() - 50_000,
      data: {
        id: 'u-1',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '先核查 auth.mjs 的超时配置，已知默认超时是 30 秒。' }],
      },
    },
    {
      type: 'assistant/message',
      time: Date.now() - 40_000,
      data: {
        turn: 1,
        message: { content: [{ type: 'text', text: '已确认 auth.mjs:42 的默认超时为 30 秒，准备改造连接池。' }] },
      },
    },
  ];

  const parentInbox = {
    nextStep: [],
    nextTurn: [],
    get hasPending() { return this.nextStep.length > 0 || this.nextTurn.length > 0; },
  };
  const parentAgent = {
    id: parentId,
    status: 'running',
    inbox: parentInbox,
    session: {
      id: parentId,
      header: { cwd: repoDir, agentPreset: parentPreset },
      log: parentLog,
    },
    steer(message) {
      parentInbox.nextStep.push(message);
      bus.emit('agent/inbox/inserted', { agent: parentAgent, message });
    },
    followup(message) {
      parentInbox.nextTurn.push(message);
      bus.emit('agent/inbox/inserted', { agent: parentAgent, message });
    },
  };

  const agents = new Map([[parentId, parentAgent]]);
  const wsSessionIds = [parentId];
  const pinnedSessionIds = parentPinned ? [parentId] : [];
  const workspaceRegistry = {
    pinnedSessionIds,
    archivedSessionIds: [],
    list: () => [{
      id: 'ws-main',
      title: 'Main Workspace',
      sessionIds: wsSessionIds,
      attachSession: async (id) => {
        attachCalls.push(id);
        if (!wsSessionIds.includes(id)) wsSessionIds.push(id);
      },
      insertSessionBefore: async (id, beforeId) => {
        insertBeforeCalls.push({ id, beforeId });
      },
    }],
    pinSession: async (id) => {
      pinCalls.push(id);
      if (!pinnedSessionIds.includes(id)) pinnedSessionIds.push(id);
    },
  };

  const goals = {
    get: (agent) => (agent?.id === parentId ? parentGoal : undefined),
    pause: (agent, ref) => { goalMutations.push({ op: 'pause', id: agent?.id, ref }); parentGoal.phase = 'paused'; },
    resume: (agent, ref) => { goalMutations.push({ op: 'resume', id: agent?.id, ref }); parentGoal.phase = 'active'; },
    create: (agent, spec) => { goalMutations.push({ op: 'create', id: agent?.id, spec }); },
  };

  let createdSeq = 0;
  const sessionController = {
    resolveAgent: async (id) => {
      const a = agents.get(id);
      return a ? { agent: a } : { error: { code: 'session/not-found', message: 'session not found' } };
    },
    create: async (req) => {
      createCalls.push(req);
      if (createFn) return await createFn(req);
      const id = `session-22222222-2222-2222-2222-22222222222${++createdSeq}`;
      const childAgent = {
        id,
        status: 'idle',
        inbox: { nextStep: [], nextTurn: [], hasPending: false },
        session: { id, header: { cwd: req.cwd, agentPreset: req.agentPreset }, log: [] },
      };
      agents.set(id, childAgent);
      return { sessionId: id, agentPreset: req.agentPreset };
    },
    rename: async (req) => {
      renameCalls.push(req);
      const a = agents.get(req.sessionId);
      if (a) a.session.log.push({ type: 'session/title', time: Date.now(), data: { title: req.title } });
    },
    prompt: async (req, signal) => {
      promptCalls.push(req);
      if (promptFn) return await promptFn(req, signal);
      const a = agents.get(req.sessionId);
      if (!a) throw new Error('session/not-found');
      const msg = {
        id: req.requestId,
        role: 'user',
        content: req.content,
        source: { kind: 'user', rpcId: req.requestId },
      };
      if (req.mode === 'steer' && typeof a.steer === 'function') a.steer(msg);
      else if (typeof a.followup === 'function') a.followup(msg);
      return { accepted: true };
    },
  };

  const connection = { requestRejection: (req) => connectionRejection(req) };
  const webServer = {
    register: (route) => {
      panelHandler = route.handler;
      return () => { panelHandler = undefined; };
    },
  };
  const services = {
    agents,
    goals,
    sessionController,
    workspaceRegistry,
    connection,
    webServer,
    settings: {},
  };

  const ctx = {
    get: (name) => services[name],
    inject: (_deps, fn) => {
      const cleanup = fn(ctx);
      return { dispose: () => { if (typeof cleanup === 'function') cleanup(); } };
    },
    on: (ev, fn) => {
      bus.on(ev, fn);
      return () => bus.off(ev, fn);
    },
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') t.after(cleanup);
    },
    tools: {
      register: (tool) => tools.set(tool.name, tool),
      guard: (g) => guards.push(g),
      get: (name) => (name === 'session_read' && hasSessionRead ? { name: 'session_read' } : tools.get(name)),
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  apply(ctx, {
    workspaces: [repoDir],
    stateDir,
    plannerReads,
    autoResume: { enabled: false },
  }, async () => ({ total: 0, next_offset: null, jobs: [] }));

  async function panelRequest(method, route, body, { contentType = 'application/json', headers = {} } = {}) {
    assert.ok(panelHandler, 'panel handler should be registered');
    const raw = body === undefined ? '' : JSON.stringify(body);
    const req = {
      method,
      url: PANEL_PATH + route,
      headers: { 'content-type': contentType, ...headers },
      async *[Symbol.asyncIterator]() { yield Buffer.from(raw); },
    };
    const resHeaders = {};
    const res = {
      statusCode: 200,
      setHeader: (k, v) => { resHeaders[k] = v; },
      end: (v) => { res.body = JSON.parse(v); },
    };
    await panelHandler(req, res);
    return { status: res.statusCode, body: res.body, headers: resHeaders };
  }

  return {
    bus,
    ctx,
    tools,
    guards,
    parentId,
    parentAgent,
    parentGoal,
    parentTitle,
    agents,
    createCalls,
    promptCalls,
    renameCalls,
    pinCalls,
    attachCalls,
    insertBeforeCalls,
    goalMutations,
    panelRequest,
    services,
  };
}

test('codex_derive_session creates child with same cwd/agentPreset, records purpose+parentId, sends context+transcript entry, and leaves parent untouched', async (t) => {
  const root = makeTempDir(t, 'conductor-derive-ok-');
  const repoDir = path.join(root, 'repo-demo');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  const host = createMockHost(t, { repoDir, stateDir, plannerReads: 'products' });
  const deriveTool = host.tools.get('codex_derive_session');
  assert.ok(deriveTool, 'codex_derive_session tool should be registered');

  const receipt = await deriveTool.execute({
    purpose: '补全登录超时单测',
    task: '带着刚才确认的 30 秒超时结论，另开一个对话给 auth.mjs 补齐登录超时单元测试',
    context: '已知结论：auth.mjs:42 默认超时为 30 秒。关键路径：auth.mjs、tests/auth.test.mjs。分工边界：原对话负责改造连接池，本对话只补登录超时测试，不改连接池实现。',
    base: 'main',
  }, { agent: host.parentAgent });

  assert.equal(receipt.status, 'ok');
  assert.ok(receipt.session_id, 'receipt must include new session_id');
  assert.equal(receipt.title, '补全登录超时单测');
  assert.equal(receipt.purpose, '补全登录超时单测');
  assert.equal(receipt.parent_id, host.parentId);
  assert.equal(receipt.base, 'main');
  assert.equal(receipt.renamed, true);
  assert.equal(receipt.delivered, 'prompted');

  // 1. Child created with identical cwd and agentPreset as parent
  assert.deepEqual(host.createCalls, [{ cwd: repoDir, agentPreset: 'planner-pro' }]);

  // 2. Child purpose and parentId persisted cleanly in session-purposes.json
  const purposeDisk = JSON.parse(readFileSync(path.join(stateDir, 'session-purposes.json'), 'utf8'));
  const childPurpose = purposeDisk[receipt.session_id];
  assert.ok(childPurpose, 'child purpose entry must exist');
  assert.equal(childPurpose.purpose, '补全登录超时单测');
  assert.equal(childPurpose.parentId, host.parentId);
  assert.equal(childPurpose.project.toLowerCase(), repoDir.replace(/\\/g, '/').toLowerCase());

  // 3. Child renamed to purpose, attached to workspace without copying parent pin
  assert.deepEqual(host.renameCalls, [{ sessionId: receipt.session_id, title: '补全登录超时单测' }]);
  assert.deepEqual(host.attachCalls, [receipt.session_id]);
  assert.deepEqual(host.pinCalls, []);

  // 4. First message sent to child includes purpose, task, context, parent ID, transcript path, recall guide & boundaries
  assert.equal(host.promptCalls.length, 1);
  const sent = host.promptCalls[0];
  assert.equal(sent.sessionId, receipt.session_id);
  assert.equal(sent.mode, 'queue');
  assert.match(sent.requestId, /^derive-/);
  const promptText = sent.content[0].text;
  assert.match(promptText, /补全登录超时单测/);
  assert.match(promptText, /带着刚才确认的 30 秒超时结论/);
  assert.match(promptText, /auth\.mjs:42 默认超时为 30 秒/);
  assert.match(promptText, new RegExp(host.parentId));
  assert.match(promptText, /原对话.*仍在进行中/);
  assert.match(promptText, /不要修改它负责的文件或部分/);
  assert.match(promptText, /以当前磁盘文件和 git 的实际状态为准/);
  assert.match(promptText, /grep\(pattern=/);
  assert.match(promptText, /session_read\(sessionId=/);

  // Transcript file exported via handover helper exists and contains parent conversation
  assert.ok(receipt.transcript_path && existsSync(receipt.transcript_path), 'parent transcript file should be exported');
  assert.ok(promptText.includes(receipt.transcript_path), 'prompt must include exported transcript path');
  const transcriptContent = readFileSync(receipt.transcript_path, 'utf8');
  assert.match(transcriptContent, /auth\.mjs:42 的默认超时为 30 秒/);

  // 5. Parent session is completely untouched: title, Goal, handover.json
  assert.equal(host.renameCalls.some((c) => c.sessionId === host.parentId), false, 'parent title must not be changed');
  assert.equal(host.parentGoal.phase, 'active', 'parent goal must remain active');
  assert.equal(host.parentGoal.objective, '持续推进原对话核心重构目标');
  assert.equal(host.goalMutations.length, 0, 'no goal pause/resume/create should occur');
  const aliases = createAliases(stateDir);
  assert.deepEqual(aliases.links(), {}, 'handover.json must not record derive link');
  assert.equal(aliases.successor(host.parentId), undefined);
  assert.equal(existsSync(path.join(stateDir, 'handover.json')), false);

  // 6. Derived child is allowed by plannerReads='products' guard to read parent's exported transcript
  const childAgent = host.agents.get(receipt.session_id);
  assert.equal(host.guards.length, 1);
  const guardResult = await host.guards[0]({
    tool: { name: 'read' },
    args: { path: receipt.transcript_path },
    agent: childAgent,
  });
  assert.equal(guardResult, undefined, 'derived child must be permitted to read parent transcript under products read scope');

  // 7. Workspace overview includes child with parentId under the same project, and follows parent handover tip
  const dshHome = path.join(root, 'dsh-home');
  mkdirSync(dshHome, { recursive: true });
  const purposeStore = createPurposeStore(stateDir);
  const overview = await buildWorkspaceOverview({
    stateDirectory: stateDir,
    purposeStore,
    aliases,
    ctx: host.ctx,
    dshHome,
  });
  assert.equal(overview.projects.length, 1);
  const childRow = overview.projects[0].conversations.find((c) => c.session_id === receipt.session_id);
  assert.ok(childRow, 'derived child should appear in workspace overview');
  assert.equal(childRow.parentId, host.parentId);
  assert.equal(childRow.purpose, '补全登录超时单测');

  // If parent later hands over to parent2, child's parentId resolves to parent2 so sidebar indentation persists
  const parent2 = 'session-33333333-3333-3333-3333-333333333333';
  aliases.link(host.parentId, parent2, { origin: 'test' });
  purposeStore.set(parent2, { purpose: '原对话核心重构', project: repoDir, parentId: null });
  const overviewAfterHandover = await buildWorkspaceOverview({
    stateDirectory: stateDir,
    purposeStore,
    aliases,
    ctx: host.ctx,
    dshHome,
  });
  const childAfterHandover = overviewAfterHandover.projects[0].conversations.find((c) => c.session_id === receipt.session_id);
  assert.equal(childAfterHandover.parentId, parent2);
});

test('codex_derive_session validates purpose length, required fields, and base=main', () => {
  assert.throws(() => validateDeriveArgs({
    purpose: '一二三四五六七八九十一二三四五六七八九',
    task: 't',
    context: 'c',
  }), /codex_derive_session:.*超过 18 个字上限/);
  assert.throws(() => validateDeriveArgs({ purpose: '有效目的', task: '  ', context: 'c' }), /task 不能为空/);
  assert.throws(() => validateDeriveArgs({ purpose: '有效目的', task: 't', context: '' }), /context 不能为空/);
  assert.throws(() => validateDeriveArgs({
    purpose: '有效目的',
    task: 't',
    context: 'c',
    base: 'parent_branch',
  }), /base 目前只支持 'main'/);
  assert.deepEqual(validateDeriveArgs({ purpose: '  有效目的  ', task: ' 任务 ', context: ' 背景 ' }), {
    purpose: '有效目的',
    task: '任务',
    context: '背景',
    base: 'main',
  });
});

test('POST /dsh-codex-conductor/session/derive enforces panel auth/POST validation and sends steer to parent session', async (t) => {
  const root = makeTempDir(t, 'conductor-derive-panel-');
  const repoDir = path.join(root, 'repo-panel');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  let rejectionCode;
  const host = createMockHost(t, {
    repoDir,
    stateDir,
    connectionRejection: () => rejectionCode,
  });

  // 1. Unauthenticated / cross-origin requests rejected before touching sessionController
  for (const code of [401, 403]) {
    rejectionCode = code;
    const res = await host.panelRequest('POST', '/session/derive', {
      sessionId: host.parentId,
      task: '修登录超时',
    });
    assert.equal(res.status, code);
    assert.equal(typeof res.body.error, 'string');
  }
  // Missing connection service -> 503
  const savedConn = host.services.connection;
  host.services.connection = undefined;
  const noConn = await host.panelRequest('POST', '/session/derive', {
    sessionId: host.parentId,
    task: '修登录超时',
  });
  assert.equal(noConn.status, 503);
  host.services.connection = savedConn;
  assert.equal(host.promptCalls.length, 0);

  // 2. Authenticated POST validation (method, content-type, unknown keys, empty task, bad sessionId)
  rejectionCode = undefined;
  assert.equal((await host.panelRequest('GET', '/session/derive')).status, 405);
  assert.equal((await host.panelRequest('POST', '/session/derive', { sessionId: host.parentId, task: 'x' }, { contentType: 'text/plain' })).status, 415);
  assert.equal((await host.panelRequest('POST', '/session/derive', { sessionId: host.parentId, task: 'x', extra: 1 })).status, 400);
  assert.equal((await host.panelRequest('POST', '/session/derive', { sessionId: host.parentId, task: '   ' })).status, 400);
  assert.equal((await host.panelRequest('POST', '/session/derive', { sessionId: '../bad', task: '修登录超时' })).status, 400);
  assert.equal(host.promptCalls.length, 0);

  // 3. Authenticated valid request sends steer message to parent session (and lands in nextStep so #189 wakes it)
  const insertedEvents = [];
  host.bus.on('agent/inbox/inserted', (ev) => insertedEvents.push(ev));

  const ok = await host.panelRequest('POST', '/session/derive', {
    sessionId: host.parentId,
    task: '  修登录超时并补单测  ',
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { steered: true, sessionId: host.parentId, delivered: 'prompted' });

  assert.equal(host.promptCalls.length, 1);
  const steerCall = host.promptCalls[0];
  assert.equal(steerCall.sessionId, host.parentId);
  assert.equal(steerCall.mode, 'steer');
  assert.match(steerCall.requestId, /^derive-steer-/);
  assert.equal(
    steerCall.content[0].text,
    buildDeriveSteerMessage('修登录超时并补单测'),
  );
  assert.equal(
    steerCall.content[0].text,
    '用户要求另开一个对话做：修登录超时并补单测。请用 codex_derive_session 派生，写好针对这个目的的背景后继续你原来的工作。',
  );
  assert.equal(host.parentAgent.inbox.nextStep.length, 1);
  assert.equal(insertedEvents.length, 1);
  assert.equal(insertedEvents[0].message.source.kind, 'user');
  assert.ok(!insertedEvents[0].message.source.rpcId.startsWith('handover-'));

  // 4. Parent session not found returns 404 with clear Chinese error
  const notFound = await host.panelRequest('POST', '/session/derive', {
    sessionId: 'session-missing-999',
    task: '修登录超时',
  });
  assert.equal(notFound.status, 404);
  assert.match(notFound.body.error, /找不到对应的原会话/);
});

test('codex_derive_session reports create failure cleanly without leaving any half-built session record', async (t) => {
  const root = makeTempDir(t, 'conductor-derive-create-fail-');
  const repoDir = path.join(root, 'repo-cf');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  // Case A: controller.create throws
  const hostThrow = createMockHost(t, {
    repoDir,
    stateDir,
    createFn: async () => { throw new Error('disk full'); },
  });
  const r1 = await hostThrow.tools.get('codex_derive_session').execute({
    purpose: '修登录超时',
    task: '修登录超时问题',
    context: '已知默认 30s',
  }, { agent: hostThrow.parentAgent });

  assert.equal(r1.status, 'failed');
  assert.equal(r1.stage, 'create');
  assert.equal(r1.session_id, null);
  assert.match(r1.error, /disk full/);
  assert.equal(hostThrow.promptCalls.length, 0);
  assert.equal(hostThrow.renameCalls.length, 0);
  assert.equal(existsSync(path.join(stateDir, 'session-purposes.json')), false, 'no purpose record left when create fails');

  // Case B: controller.create returns invalid / empty sessionId
  const hostEmpty = createMockHost(t, {
    repoDir,
    stateDir,
    createFn: async () => ({ sessionId: '' }),
  });
  const r2 = await hostEmpty.tools.get('codex_derive_session').execute({
    purpose: '修登录超时',
    task: '修登录超时问题',
    context: '已知默认 30s',
  }, { agent: hostEmpty.parentAgent });

  assert.equal(r2.status, 'failed');
  assert.equal(r2.stage, 'create');
  assert.equal(r2.session_id, null);
  assert.match(r2.error, /未返回有效的会话 ID/);
  assert.equal(existsSync(path.join(stateDir, 'session-purposes.json')), false);
});

test('codex_derive_session reports prompt failure truthfully and includes the already-created session ID', async (t) => {
  const root = makeTempDir(t, 'conductor-derive-prompt-fail-');
  const repoDir = path.join(root, 'repo-pf');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  const createdId = 'session-deadbeef-1234-5678-90ab-cdef12345678';
  const host = createMockHost(t, {
    repoDir,
    stateDir,
    createFn: async (req) => {
      const child = {
        id: createdId,
        status: 'idle',
        inbox: { nextStep: [], nextTurn: [], hasPending: false },
        session: { id: createdId, header: { cwd: req.cwd, agentPreset: req.agentPreset }, log: [] },
      };
      host.agents.set(createdId, child);
      return { sessionId: createdId, agentPreset: req.agentPreset };
    },
    promptFn: async () => {
      throw new Error('ipc channel closed');
    },
  });

  const receipt = await host.tools.get('codex_derive_session').execute({
    purpose: '排查导出超时',
    task: '排查导出脚本在大数据量下超时的问题',
    context: '已知结论：导出脚本位于 tools/export.py；原对话负责前端重构，不碰 tools/。',
  }, { agent: host.parentAgent });

  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.stage, 'prompt');
  assert.equal(receipt.session_id, createdId, 'receipt MUST expose already-created session ID on prompt failure');
  assert.equal(receipt.title, '排查导出超时');
  assert.equal(receipt.delivered, 'failed');
  assert.match(receipt.error, new RegExp(createdId));
  assert.match(receipt.error, /ipc channel closed/);
  assert.equal(receipt.renamed, true);

  // Purpose and title were recorded so the created session is visible rather than an unknown orphan
  const purposes = JSON.parse(readFileSync(path.join(stateDir, 'session-purposes.json'), 'utf8'));
  assert.equal(purposes[createdId]?.purpose, '排查导出超时');
  assert.equal(purposes[createdId]?.parentId, host.parentId);

  // Parent session still completely untouched
  assert.equal(host.parentGoal.phase, 'active');
  assert.equal(host.renameCalls.some((c) => c.sessionId === host.parentId), false);
  assert.equal(existsSync(path.join(stateDir, 'handover.json')), false);
});

test('codex_conversations returns only same-project conversations excluding self, and fuzzy-matches + ranks by query', async (t) => {
  const root = makeTempDir(t, 'conductor-convs-');
  const repoA = path.join(root, 'repo-alpha');
  const repoB = path.join(root, 'repo-beta');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA);
  initGitRepo(repoB);
  mkdirSync(stateDir, { recursive: true });

  const subDirA = path.join(repoA, 'packages', 'web');
  mkdirSync(subDirA, { recursive: true });

  const now = Date.now();
  const sSelf = 'session-self-0001';
  const sExact = 'session-alpha-exact';
  const sSub = 'session-alpha-sub';
  const sTitleOnly = 'session-alpha-title';
  const sOtherProj = 'session-beta-0001';

  const purposeStore = createPurposeStore(stateDir);
  purposeStore.set(sExact, { purpose: '登录超时排查', project: repoA, parentId: null });
  purposeStore.set(sSub, { purpose: '修复用户登录请求超时', project: repoA, parentId: null });
  purposeStore.set(sOtherProj, { purpose: '登录超时排查', project: repoB, parentId: null });

  const sessionsMeta = new Map([
    [sSelf, { header: { id: sSelf, cwd: subDirA, createdAt: now - 1000 }, title: '当前对话', updatedAt: now + 40_000 }],
    [sExact, { header: { id: sExact, cwd: repoA, createdAt: now - 30_000 }, title: '原登录日志', updatedAt: now + 10_000 }],
    [sSub, { header: { id: sSub, cwd: subDirA, createdAt: now - 10_000 }, title: '登录链路', updatedAt: now + 30_000 }],
    [sTitleOnly, { header: { id: sTitleOnly, cwd: repoA, createdAt: now - 20_000 }, title: '登录超时复盘笔记', updatedAt: now + 20_000 }],
    [sOtherProj, { header: { id: sOtherProj, cwd: repoB, createdAt: now - 5_000 }, title: '登录超时排查', updatedAt: now + 50_000 }],
  ]);

  const tools = new Map();
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') {
        return {
          listSessions: async () => [...sessionsMeta.values()].map((s) => ({ header: s.header })),
        };
      }
      if (name === 'sessionProjectionCache') {
        return {
          cachedSnapshot: (header) => {
            const m = sessionsMeta.get(header.id);
            if (!m) return null;
            return {
              values: {
                title: m.title,
                workingDirectory: m.header.cwd,
                turnBoundary: { openTurnStartSeq: header.id === sSub ? 10 : null },
                userQuestions: { active: [], settled: [] },
                sessionListMetadata: { blank: false, lastPromptAt: m.updatedAt },
              },
            };
          },
        };
      }
      if (name === 'sessions') return sessionsMeta;
      return undefined;
    },
    inject: () => ({ dispose: () => {} }),
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') t.after(d); },
    tools: {
      register: (tool) => tools.set(tool.name, tool),
      guard: () => () => {},
      get: (name) => tools.get(name),
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  apply(ctx, {
    workspaces: [repoA, repoB],
    stateDir,
    autoResume: { enabled: false },
  }, async () => ({ total: 0, next_offset: null, jobs: [] }));

  const convTool = tools.get('codex_conversations');
  assert.ok(convTool, 'codex_conversations tool should be registered');

  const selfAgent = { id: sSelf, session: { id: sSelf, header: { cwd: subDirA }, log: [] } };

  // Without query: returns only same-project conversations (excluding self and repoB), sorted by updated_at desc
  const allRes = await convTool.execute({}, { agent: selfAgent });
  assert.equal(allRes.status, 'ok');
  assert.deepEqual(
    allRes.conversations.map((c) => c.session_id),
    [sSub, sTitleOnly, sExact],
  );
  assert.equal(allRes.conversations.some((c) => c.session_id === sSelf), false);
  assert.equal(allRes.conversations.some((c) => c.session_id === sOtherProj), false);
  for (const c of allRes.conversations) {
    assert.equal(typeof c.purpose, 'string');
    assert.equal(typeof c.status, 'string');
    assert.equal(typeof c.updated_at, 'number');
    assert.equal(typeof c.unmerged_commits, 'number');
  }

  // With query: fuzzy matches purpose & title, ranks exact/substring on purpose above title/subsequence, still excludes repoB
  const qRes = await convTool.execute({ query: '登录超时' }, { agent: selfAgent });
  assert.equal(qRes.status, 'ok');
  assert.deepEqual(
    qRes.conversations.map((c) => c.session_id),
    [sExact, sTitleOnly, sSub],
  );
  assert.equal(qRes.conversations.some((c) => c.session_id === sOtherProj), false);

  // Non-matching query returns empty list
  const emptyRes = await convTool.execute({ query: '完全不存在的话题' }, { agent: selfAgent });
  assert.equal(emptyRes.status, 'ok');
  assert.deepEqual(emptyRes.conversations, []);
});

test('codex_purpose parent_session_id only works on first set and must belong to an existing same-project session', async (t) => {
  const root = makeTempDir(t, 'conductor-purpose-parent-');
  const repoA = path.join(root, 'repo-alpha');
  const repoB = path.join(root, 'repo-beta');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA);
  initGitRepo(repoB);
  mkdirSync(stateDir, { recursive: true });

  const now = Date.now();
  const sNew = 'session-new-child';
  const sSameParent = 'session-alpha-parent';
  const sOtherParent = 'session-beta-parent';

  const purposeStore = createPurposeStore(stateDir);
  purposeStore.set(sSameParent, { purpose: '接口性能优化', project: repoA, parentId: null });
  purposeStore.set(sOtherParent, { purpose: '别的项目任务', project: repoB, parentId: null });

  const sessionsMeta = new Map([
    [sNew, { header: { id: sNew, cwd: repoA, createdAt: now - 1000 }, title: '新对话', updatedAt: now - 1000 }],
    [sSameParent, { header: { id: sSameParent, cwd: repoA, createdAt: now - 20_000 }, title: '接口性能优化', updatedAt: now - 20_000 }],
    [sOtherParent, { header: { id: sOtherParent, cwd: repoB, createdAt: now - 10_000 }, title: '别的项目任务', updatedAt: now - 10_000 }],
  ]);

  const tools = new Map();
  const renamed = [];
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return { rename: async (req) => { renamed.push(req); } };
      if (name === 'sessionQuery') return { listSessions: async () => [...sessionsMeta.values()].map((s) => ({ header: s.header })) };
      if (name === 'sessionProjectionCache') {
        return {
          cachedSnapshot: (header) => {
            const m = sessionsMeta.get(header.id);
            if (!m) return null;
            return {
              values: {
                title: m.title,
                workingDirectory: m.header.cwd,
                turnBoundary: { openTurnStartSeq: null },
                userQuestions: { active: [], settled: [] },
                sessionListMetadata: { blank: false, lastPromptAt: m.updatedAt },
              },
            };
          },
        };
      }
      if (name === 'sessions') return sessionsMeta;
      return undefined;
    },
    inject: () => ({ dispose: () => {} }),
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') t.after(d); },
    tools: {
      register: (tool) => tools.set(tool.name, tool),
      guard: () => () => {},
      get: (name) => tools.get(name),
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  apply(ctx, {
    workspaces: [repoA, repoB],
    stateDir,
    autoResume: { enabled: false },
  }, async () => ({ total: 0, next_offset: null, jobs: [] }));

  const purposeTool = tools.get('codex_purpose');
  const newAgent = { id: sNew, session: { id: sNew, header: { cwd: repoA }, log: [] } };

  // 1. Rejects non-existent session, other-project session, and self
  await assert.rejects(
    () => purposeTool.execute({ purpose: '补全缓存单测', parent_session_id: 'session-does-not-exist' }, { agent: newAgent }),
    /不存在或不属于当前项目/,
  );
  await assert.rejects(
    () => purposeTool.execute({ purpose: '补全缓存单测', parent_session_id: sOtherParent }, { agent: newAgent }),
    /不存在或不属于当前项目/,
  );
  await assert.rejects(
    () => purposeTool.execute({ purpose: '补全缓存单测', parent_session_id: sNew }, { agent: newAgent }),
    /不能指向当前会话自己/,
  );

  // 2. First set with valid same-project parent_session_id succeeds
  const first = await purposeTool.execute({
    purpose: '补全缓存单测',
    parent_session_id: sSameParent,
  }, { agent: newAgent });
  assert.equal(first.status, 'ok');
  assert.equal(first.purpose, '补全缓存单测');
  assert.equal(first.parentId, sSameParent);
  assert.equal(purposeStore.get(sNew)?.parentId, sSameParent);

  // 3. Subsequent update with parent_session_id is rejected
  await assert.rejects(
    () => purposeTool.execute({ purpose: '调整缓存单测范围', parent_session_id: sSameParent }, { agent: newAgent }),
    /只能在首次设置/,
  );

  // 4. Subsequent update WITHOUT parent_session_id still works normally (purpose is NOT locked) and preserves parentId
  const second = await purposeTool.execute({ purpose: '调整缓存单测范围' }, { agent: newAgent });
  assert.equal(second.status, 'ok');
  assert.equal(second.purpose, '调整缓存单测范围');
  assert.equal(second.parentId, sSameParent);
});

test('codex_derive_session inherits complete intent history with verbatim quotes, IDs, job attribution, planner prompt, and /session/intents support', async (t) => {
  const root = makeTempDir(t, 'conductor-derive-intents-');
  const repoDir = path.join(root, 'repo-derive-intents');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  const parentId = 'session-aaaa1111-1111-1111-1111-111111111111';
  const intentStore = createIntentStore(stateDir);

  const q1 = '把老日志格式先统一掉';
  const q2 = '把导出接口提速到 1 秒以内，保留原有 CSV 列顺序';
  const q3 = '旧的弹窗样式先不用改了';
  const q4 = '等导出提速后再补齐前端总览单测';

  const i1 = intentStore.open(parentId, {
    utterance: { u: 'u1', text: q1, at: '2026-12-06T08:00:00.000Z' },
    quote: q1,
    tag: '老日志统一',
  });
  const i2 = intentStore.open(parentId, {
    utterance: { u: 'u2', text: q2, at: '2026-12-06T08:05:00.000Z' },
    quote: q2,
    tag: '导出接口提速',
  });
  const i3 = intentStore.open(parentId, {
    utterance: { u: 'u3', text: q3, at: '2026-12-06T08:06:00.000Z' },
    quote: q3,
    tag: '旧弹窗样式',
  });
  intentStore.drop(parentId, {
    utterance: { u: 'u4', text: '旧的弹窗样式确定不做了', at: '2026-12-06T08:07:00.000Z' },
    intent_id: i3.id,
    quote: '旧的弹窗样式确定不做了',
  });
  const i4 = intentStore.open(parentId, {
    utterance: { u: 'u5', text: q4, at: '2026-12-06T08:10:00.000Z' },
    quote: q4,
    tag: '补总览单测',
    depends_on: [i1.id, i2.id],
  });
  intentStore.relink(parentId, { job_id: '20261206-080100-done11', intent_id: i1.id });
  intentStore.relink(parentId, { job_id: '20261206-080800-run222', intent_id: i2.id });

  const allJobs = [
    {
      job_id: '20261206-080100-done11',
      status: 'completed',
      verification_status: 'verified',
      merged_to_main: true,
      started_at: 1765008060,
      context: { owner: parentId, write: true },
    },
    {
      job_id: '20261206-080800-run222',
      status: 'running',
      started_at: 1765008480,
      context: { owner: parentId, write: true },
    },
    {
      job_id: '20261206-089999-later9',
      status: 'failed',
      started_at: 1765010000,
      context: { owner: parentId, write: true, intent_id: i2.id },
    },
  ];
  let includeFutureParentJob = false;

  const runner = async (args) => {
    const visibleJobs = includeFutureParentJob ? allJobs : allJobs.slice(0, 2);
    if (args[0] === 'list') {
      const ownerIdx = args.indexOf('--owner');
      const jobIdsIdx = args.indexOf('--job-ids');
      let filtered = visibleJobs;
      if (jobIdsIdx >= 0 && args[jobIdsIdx + 1]) {
        const wanted = new Set(args[jobIdsIdx + 1].split(','));
        filtered = visibleJobs.filter((j) => wanted.has(j.job_id));
      } else if (ownerIdx >= 0 && args[ownerIdx + 1]) {
        filtered = visibleJobs.filter((j) => j.context?.owner === args[ownerIdx + 1]);
      }
      return { total: filtered.length, next_offset: null, eof: true, jobs: filtered };
    }
    return { total: 0, next_offset: null, eof: true, jobs: [] };
  };

  // Wire mock host using our runner so deriveSession and /session/intents both see parent's jobs
  const host = createMockHost(t, { repoDir, stateDir, parentId });
  const childRes = await deriveSession({
    ctx: host.ctx,
    from: parentId,
    parentAgent: host.parentAgent,
    args: {
      purpose: '独立推进导出提速',
      task: '把导出接口提速和前端总览单测独立推进完',
      context: '原对话已在跑 20261206-080800-run222，新对话接着推进并跟进结果。',
      base: 'main',
    },
    stateDirectory: stateDir,
    purposeStore: createPurposeStore(stateDir),
    intentStore,
    conductor: {
      list: async (opts) => {
        const visibleJobs = includeFutureParentJob ? allJobs : allJobs.slice(0, 2);
        if (Array.isArray(opts?.job_ids)) {
          const wanted = new Set(opts.job_ids);
          return { eof: true, next_offset: null, jobs: visibleJobs.filter((j) => wanted.has(j.job_id)) };
        }
        const owners = new Set([opts?.owner, ...(opts?.also_owners ?? [])].filter(Boolean));
        return { eof: true, next_offset: null, jobs: visibleJobs.filter((j) => owners.has(j.context?.owner)) };
      },
    },
    aliases: createAliases(stateDir),
    workspaces: () => host.services.workspaceRegistry,
    sessionRead: () => true,
  });

  assert.equal(childRes.status, 'ok');
  const childId = childRes.session_id;
  assert.deepEqual(childRes.inherited_intents.map((x) => x.id), ['I1', 'I2', 'I3', 'I4']);

  // 1. Child store inherits complete intent history with verbatim quotes & preserved IDs
  const childEntry = intentStore.get(childId);
  assert.ok(childEntry);
  assert.deepEqual(childEntry.intents.map((x) => x.id), ['I1', 'I2', 'I3', 'I4']);
  assert.equal(childEntry.intents[1].verbatim[0].quote, q2);
  assert.equal(childEntry.intents[3].verbatim[0].quote, q4);
  assert.deepEqual(childEntry.intents[3].depends_on, ['I1', 'I2']);
  assert.equal(childEntry.job_links['20261206-080800-run222'], 'I2');
  assert.equal(childEntry.job_links[allJobs[0].job_id], undefined, 'completed I1 stays in history, not live tracking');
  assert.deepEqual(childEntry.inherited_job_ids, [allJobs[1].job_id]);

  // 2. Opening a new intent in child gets I5 (does not collide with parent's I1..I4)
  const i5 = intentStore.open(childId, {
    utterance: { u: 'u1', text: '再补一份接口性能基准', at: '2026-12-06T08:20:00.000Z' },
    quote: '接口性能基准',
    tag: '性能基准',
  });
  assert.equal(i5.id, 'I5');

  // 3. First prompt to child planner includes inherited intents section with verbatim quotes & states
  const sentPrompt = host.promptCalls.at(-1).content[0].text;
  assert.match(sentPrompt, /## 继承的目的清单/);
  assert.ok(sentPrompt.includes('I2｜导出接口提速'), sentPrompt);
  assert.ok(sentPrompt.includes('执行中'), sentPrompt);
  assert.ok(sentPrompt.includes(q2), 'derive prompt must include verbatim quote for I2');
  assert.ok(sentPrompt.includes('I4｜补总览单测'), sentPrompt);
  assert.ok(sentPrompt.includes(q4), 'derive prompt must include verbatim quote for I4');
  assert.ok(sentPrompt.includes('I1｜老日志统一'), 'done intent must be inherited compactly');
  assert.ok(sentPrompt.includes('I3｜旧弹窗样式'), 'dropped intent must be inherited compactly');

  // 4. buildSessionIntents on derived child preserves I2=running via inherited job, and ignores future parent jobs!
  includeFutureParentJob = true;
  const childSnap = await buildSessionIntents({
    sessionId: childId,
    stateDirectory: stateDir,
    intentStore,
    conductor: {
      list: async (opts) => {
        if (Array.isArray(opts?.job_ids)) {
          const wanted = new Set(opts.job_ids);
          return { eof: true, next_offset: null, jobs: allJobs.filter((j) => wanted.has(j.job_id)) };
        }
        const owners = new Set([opts?.owner, ...(opts?.also_owners ?? [])].filter(Boolean));
        return { eof: true, next_offset: null, jobs: allJobs.filter((j) => owners.has(j.context?.owner)) };
      },
    },
  });
  const byId = new Map(childSnap.intents.map((x) => [x.id, x]));
  assert.equal(byId.get('I1').state, 'done');
  assert.equal(byId.get('I3').state, 'dropped');
  assert.equal(byId.get('I2').state, 'running', 'inherited running job keeps I2 running, ignoring later parent failure');
  assert.equal(byId.get('I2').job_counts.running, 1);
  assert.equal(byId.get('I4').state, 'queued');
  assert.equal(byId.get('I5').state, 'queued');

  // 5. Even offline (conductor returns no jobs), derived child preserves inherited snapshot state
  const offlineSnap = await buildSessionIntents({
    sessionId: childId,
    stateDirectory: stateDir,
    intentStore,
    conductor: { list: async () => ({ eof: true, next_offset: null, jobs: [] }) },
  });
  assert.equal(offlineSnap.intents.find((x) => x.id === 'I2').state, 'running');

  // 6. Parent's own intents remain completely untouched (still all 4 including done/dropped)
  const parentEntry = intentStore.get(parentId);
  assert.deepEqual(parentEntry.intents.map((x) => x.id), ['I1', 'I2', 'I3', 'I4']);
  void runner;
});

test('codex_conversations includes same-project other conversations intent summaries (tag & state) without attaching them to current session', async (t) => {
  const root = makeTempDir(t, 'conductor-convs-intents-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA);
  initGitRepo(repoB);
  mkdirSync(stateDir, { recursive: true });

  const sSelf = 'session-self0001';
  const sPeer = 'session-peer0002';
  const sOther = 'session-other003';

  const purposeStore = createPurposeStore(stateDir);
  const intentStore = createIntentStore(stateDir);
  purposeStore.set(sSelf, { purpose: '当前对话任务', project: repoA });
  purposeStore.set(sPeer, { purpose: '同项目导出优化', project: repoA });
  purposeStore.set(sOther, { purpose: '其他仓库功能', project: repoB });

  intentStore.open(sPeer, {
    utterance: { u: 'u1', text: '把 CSV 导出速度优化一下', at: '2026-12-06T08:00:00.000Z' },
    quote: 'CSV 导出速度优化',
    tag: 'CSV 导出优化',
  });
  intentStore.open(sPeer, {
    utterance: { u: 'u2', text: '顺便补一份导出测试', at: '2026-12-06T08:05:00.000Z' },
    quote: '补一份导出测试',
    tag: '补导出测试',
  });
  intentStore.open(sOther, {
    utterance: { u: 'u1', text: '别仓库的独立目的', at: '2026-12-06T08:00:00.000Z' },
    quote: '别仓库的独立目的',
    tag: '别仓库目的',
  });

  const sessionsMeta = new Map([
    [sSelf, { header: { id: sSelf, cwd: repoA }, title: '当前对话任务', updatedAt: Date.now() }],
    [sPeer, { header: { id: sPeer, cwd: repoA }, title: '同项目导出优化', updatedAt: Date.now() - 1000 }],
    [sOther, { header: { id: sOther, cwd: repoB }, title: '其他仓库功能', updatedAt: Date.now() - 2000 }],
  ]);

  const tools = new Map();
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') return { listSessions: async () => [...sessionsMeta.values()].map((s) => ({ header: s.header })) };
      if (name === 'sessionProjectionCache') {
        return {
          cachedSnapshot: (header) => {
            const m = sessionsMeta.get(header.id);
            if (!m) return null;
            return {
              values: {
                title: m.title,
                workingDirectory: m.header.cwd,
                turnBoundary: { openTurnStartSeq: null },
                userQuestions: { active: [], settled: [] },
                sessionListMetadata: { blank: false, lastPromptAt: m.updatedAt },
              },
            };
          },
        };
      }
      if (name === 'sessions') return sessionsMeta;
      return undefined;
    },
    inject: () => ({ dispose: () => {} }),
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') t.after(d); },
    tools: {
      register: (tool) => tools.set(tool.name, tool),
      guard: () => () => {},
      get: (name) => tools.get(name),
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  apply(ctx, {
    workspaces: [repoA, repoB],
    stateDir,
    autoResume: { enabled: false },
  }, async (_cfg, argv) => {
    if (argv?.[0] === 'list') {
      const ownerIdx = argv.indexOf('--owner');
      const owner = ownerIdx >= 0 ? argv[ownerIdx + 1] : null;
      const peerJob = {
        job_id: '20261206-080200-peer01',
        status: 'running',
        started_at: 1765008120,
        context: { owner: sPeer, write: true, intent_id: 'I1' },
      };
      const jobs = (!owner || owner === sPeer) ? [peerJob] : [];
      return { total: jobs.length, next_offset: null, eof: true, jobs };
    }
    return { total: 0, next_offset: null, eof: true, jobs: [] };
  });

  const convsTool = tools.get('codex_conversations');
  const selfAgent = { id: sSelf, session: { id: sSelf, header: { cwd: repoA }, log: [] } };
  const result = await convsTool.execute({}, { agent: selfAgent });

  assert.equal(result.status, 'ok');
  assert.equal(result.conversations.length, 1);
  const peer = result.conversations[0];
  assert.equal(peer.session_id, sPeer);
  assert.deepEqual(peer.intents, [
    { id: 'I1', tag: 'CSV 导出优化', state: 'running', state_label: '执行中' },
    { id: 'I2', tag: '补导出测试', state: 'queued', state_label: '排队' },
  ]);

  // Must NEVER attach peer's intents to current session
  assert.equal(intentStore.get(sSelf), null, 'codex_conversations must never write peer intents onto current session');
});
