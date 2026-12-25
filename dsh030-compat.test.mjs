import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { registerPanel, PANEL_PATH } from './panel.mjs';
import { bindPlannerTools, decide } from './guard.mjs';
import { registerResumeRequests } from './resume.mjs';
import { loadActiveQuestions } from './intent.mjs';
import { buildWorkspaceOverview } from './purpose.mjs';
import { readSubagentTranscript, extractSessionMergeDigest } from './derive.mjs';
import { apply } from './index.mjs';

test('0.3.0-rc.5 panel: accepts webServer 3rd peer arg and connection.admit() fallback without requestRejection', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-dsh030-panel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plannerFile = path.join(root, 'planner.md');
  writeFileSync(plannerFile, 'planner\n');

  let registeredRoute;
  let admitResult = { peer: { principal: { kind: 'owner' } } };
  const services = {
    webServer: {
      register(route) {
        registeredRoute = route;
        return () => {};
      },
    },
    settings: {},
    connection: {
      admit: () => admitResult,
    },
    'connection.authentication': {},
  };
  const ctx = {
    get: (name) => services[name],
    connection: services.connection,
    inject(deps, cb) {
      if (deps.every((d) => services[d] != null)) cb(ctx);
      return { dispose() {} };
    },
  };

  registerPanel({
    ctx,
    cfg: { model: 'gpt-6', effort: 'high', readOnlyEffort: '', serviceTier: 'default', gemini: {} },
    runtime: { execute: async () => ({ state: 'synchronized', active_tasks: 0, can_reload: true }) },
    conductor: { list: async () => ({ total: 0, jobs: [], next_offset: null }) },
    plannerFile,
    selftestDirectory: root,
  });

  assert.ok(registeredRoute, 'webServer.register should be called');

  const callPanel = async (urlPath, peer) => {
    const req = Object.assign(new EventEmitter(), { method: 'GET', url: urlPath, headers: {} });
    let status = 200;
    let payload = '';
    const res = {
      set statusCode(v) { status = v; },
      get statusCode() { return status; },
      setHeader() {},
      end(body) { payload = body; },
    };
    await registeredRoute.handler(req, res, peer);
    return { status, json: JSON.parse(payload) };
  };

  // 1. 0.3.0-rc.5 webServer passing authenticated owner Peer as 3rd arg
  const okPeer = await callPanel(`${PANEL_PATH}/status`, { principal: { kind: 'owner' } });
  assert.equal(okPeer.status, 200);
  assert.equal(okPeer.json.settings.model, 'gpt-6');

  // 2. Non-owner Peer as 3rd arg is rejected with 403
  const deniedPeer = await callPanel(`${PANEL_PATH}/status`, { principal: { kind: 'guest' } });
  assert.equal(deniedPeer.status, 403);

  // 3. Direct handler invocation (no 3rd arg) falls back to connection.admit(req)
  admitResult = { peer: { principal: { kind: 'owner' } } };
  const okAdmit = await callPanel(`${PANEL_PATH}/status`, undefined);
  assert.equal(okAdmit.status, 200);

  admitResult = { rejection: 401 };
  const unauthAdmit = await callPanel(`${PANEL_PATH}/status`, undefined);
  assert.equal(unauthAdmit.status, 401);

  admitResult = { rejection: 403 };
  const untrustedAdmit = await callPanel(`${PANEL_PATH}/status`, undefined);
  assert.equal(untrustedAdmit.status, 403);
});

test('0.3.0-rc.5 resume: reads Symbol.for("cordis.root") when ctx.root is absent', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-dsh030-resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const rootFiber = { state: 1 };
  const pluginFiber = { state: 1 };
  const listeners = new Map();
  const runningAgent = {
    id: 'session-running-1',
    status: 'running',
    session: { id: 'session-running-1', log: [{ type: 'turn/start', data: { turn: 7 } }] },
  };
  const ctx = {
    [Symbol.for('cordis.root')]: { fiber: rootFiber },
    get(name) {
      if (name === 'agents') return { list: () => [runningAgent], get: () => runningAgent };
      if (name === 'appReady') return { onReady: () => () => {} };
      return undefined;
    },
    on(event, fn) {
      listeners.set(event, fn);
      return () => {};
    },
    effect(fn) {
      const cleanup = fn();
      t.after(() => cleanup?.());
    },
  };

  assert.doesNotThrow(() => {
    registerResumeRequests({
      ctx,
      directory: root,
      autoResume: { enabled: true, delaySeconds: 10, reloadDelaySeconds: 5, maxAgeHours: 24, exclude: [] },
      retired: () => false,
      archived: () => false,
      pluginFiber,
    });
  });

  // Trigger plugin fiber dispose while cordis.root fiber is still active
  pluginFiber.state = 5;
  listeners.get('internal/status')?.(pluginFiber);
});

test('0.3.0-rc.5 guard: supports registrations.getAll, ToolRegistryUnavailableError before setRoot, PTC mode, and dsh-tool-search tool_call', () => {
  const agent = { id: 'S-rc5', session: { header: { cwd: '/repo' } } };
  const searchDef = { name: 'search_context', execute() {} };
  const toolCallDef = { name: 'tool_call', execute() {} };
  const runCodeDef = { name: 'run_code', execute() {} };
  const globalMap = new Map([
    ['search_context', searchDef],
    ['tool_call', toolCallDef],
  ]);
  const restrictedOnAgent = new Set(['search_context']);

  let rootMounted = false;
  let ptcMode = false;

  // Exact 0.3.0-rc.5 ToolsService shape (no definitions(), no executable(), no view())
  const tools = {
    registered(name, scope) {
      if (scope === agent && restrictedOnAgent.has(name)) return undefined;
      return globalMap.get(name);
    },
    registrations: {
      get: (name, scope) => tools.registered(name, scope),
      getAll: (scope) => [...globalMap.values()].filter((t) => !(scope === agent && restrictedOnAgent.has(t.name))),
    },
    get(name, scope) {
      if (!rootMounted) throw new Error('ToolRegistryUnavailableError');
      if (ptcMode) return name === 'run_code' ? runCodeDef : undefined;
      return tools.registered(name, scope);
    },
    getAll(scope) {
      if (!rootMounted) throw new Error('ToolRegistryUnavailableError');
      if (ptcMode) return [runCodeDef];
      return tools.registrations.getAll(scope);
    },
  };

  const ctx = {
    get: (k) => (k === 'agents' ? { list: () => [agent] } : undefined),
    on: () => {},
    effect: () => {},
  };
  const cfg = {
    roots: ['/repo'],
    denyTools: new Set(),
    allowCommands: [],
    plannerReads: 'products',
    plannerFallback: 'guarded',
    toolPolicy: 'denylist',
    firstPartyTools: ['tool_call', 'search_context'],
  };

  // 1. Must not throw even when bindPlannerTools runs BEFORE root tool registry mounts
  assert.doesNotThrow(() => bindPlannerTools(cfg, tools, new Map(), undefined, ctx));

  // 2. Mount Native root: hidden tool guides direct call to tool_call, allows via tool_call, and allows inner call with exec.definition
  rootMounted = true;
  const directDenied = decide({ name: 'search_context', arguments: { query: 'x' }, agent }, cfg);
  assert.match(directDenied, /tool_call/);

  // Outer tool_call carries exec.definition = toolCallDef in rc.5; expandedCall must NOT leak toolCallDef onto child!
  const outerViaBridge = decide({
    name: 'tool_call',
    definition: toolCallDef,
    arguments: { name: 'search_context', arguments: { query: 'x' } },
    agent,
  }, cfg);
  assert.equal(outerViaBridge, undefined);

  // Inner call after dsh-tool-search temporarily lifts restriction and attaches exec.definition = searchDef
  restrictedOnAgent.delete('search_context');
  assert.equal(decide({
    name: 'search_context',
    definition: searchDef,
    arguments: { query: 'x' },
    agent,
  }, cfg), undefined);

  // Forged definition on inner call must be rejected
  assert.match(decide({
    name: 'search_context',
    definition: { name: 'search_context', execute() {} },
    arguments: { query: 'x' },
    agent,
  }, cfg), /可信实现/);

  // 3. PTC mode: tools.get('search_context') is undefined (only run_code at root), but program binding dispatch passes exec.definition
  ptcMode = true;
  assert.equal(decide({
    name: 'search_context',
    definition: searchDef,
    arguments: { query: 'x' },
    agent,
  }, cfg), undefined);
});

test('0.3.0-rc.5 projection cache & subagent agent-message unwrapping', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-dsh030-proj-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. loadActiveQuestions via sessionProjections.getProjectionsFromCache and projectionCache.checkpointRowsForHeader
  const ctxViaRegistry = {
    get(name) {
      if (name === 'sessionProjections') {
        return {
          getProjectionsFromCache: (_hdr, keys) => (
            keys.includes('userQuestions')
              ? { asOfSeq: 5, values: { userQuestions: { active: [{ id: 'q-rc5-1' }] } }, meta: {} }
              : undefined
          ),
        };
      }
      return undefined;
    },
  };
  assert.deepEqual(loadActiveQuestions('sess-1', { ctx: ctxViaRegistry }), [{ id: 'q-rc5-1' }]);

  const ctxViaRows = {
    get(name) {
      if (name === 'sessionProjectionCache') {
        return {
          checkpointRowsForHeader: () => ({
            userQuestions: { ver: 1, seq: 6, val: { questions: { active: [{ id: 'q-rc5-row' }] } } },
          }),
        };
      }
      return undefined;
    },
  };
  assert.deepEqual(loadActiveQuestions('sess-2', { ctx: ctxViaRows }), [{ id: 'q-rc5-row' }]);

  // 2. buildWorkspaceOverview via checkpointRowsForHeader (without cachedSnapshot or disk file)
  const overviewHeader = { id: 'session-rc5-ov', cwd: root, createdAt: Date.now() };
  const overviewCtx = {
    get(name) {
      if (name === 'sessionQuery') {
        return {
          listSessions: async () => [{ header: overviewHeader }],
        };
      }
      if (name === 'sessionProjectionCache') {
        return {
          checkpointRowsForHeader: (hdr) => (hdr?.id === 'session-rc5-ov' ? {
            title: { ver: 1, seq: 3, val: 'RC5 Overview Session' },
            workingDirectory: { ver: 1, seq: 3, val: { cwd: root } },
            sessionListMetadata: { ver: 1, seq: 3, val: { blank: false, lastPromptAt: Date.now() } },
          } : undefined),
        };
      }
      if (name === 'agents') {
        return {
          list: () => [{ id: 'session-rc5-ov', status: 'idle', session: { header: overviewHeader } }],
          get: (id) => (id === 'session-rc5-ov' ? { id: 'session-rc5-ov', status: 'idle', session: { header: overviewHeader } } : undefined),
        };
      }
      return undefined;
    },
  };
  const overview = await buildWorkspaceOverview({ stateDirectory: root, dshHome: root, ctx: overviewCtx });
  const found = overview.projects.flatMap((p) => p.conversations).find((c) => c.session_id === 'session-rc5-ov');
  assert.ok(found, 'conversation should appear in overview');
  assert.equal(found.title, 'RC5 Overview Session');

  // 3. 0.3.0-rc.5 subagent agent-message initial prompt unwrapping in readSubagentTranscript & extractSessionMergeDigest
  const childEvents = [
    {
      seq: 0,
      time: 1000,
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-parent' },
        content: [
          { type: 'text', text: 'Agent main sent a message: ' },
          { type: 'text', text: '# 主对话并行子代理任务：核查配置\n\n## 任务描述\n核查 rc.5 插件清单\n\n## 执行规则\n只读核对' },
          { type: 'text', text: 'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer.' },
        ],
      },
    },
    {
      seq: 1,
      time: 2000,
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '已完成 rc.5 插件清单核对。' }],
        },
      },
    },
  ];
  const subCtx = {
    get(name) {
      if (name === 'sessionQuery') {
        return {
          readSurface: async () => ({
            session: { id: 'sub-rc5-1', title: '核查配置' },
            inheritedEventCount: 0,
            events: childEvents,
          }),
        };
      }
      return undefined;
    },
  };
  const transcript = await readSubagentTranscript({ ctx: subCtx, childId: 'sub-rc5-1' });
  assert.equal(transcript.messages.length, 2);
  assert.equal(transcript.messages[0].role, 'user');
  assert.equal(transcript.messages[0].text, '核查 rc.5 插件清单');

  const digest = extractSessionMergeDigest({ events: childEvents, targetId: 'sub-rc5-1' });
  assert.match(digest.digestText, /核查 rc\.5 插件清单/);
  assert.doesNotMatch(digest.digestText, /Agent main sent a message/);
  assert.doesNotMatch(digest.digestText, /Your final answer is delivered automatically/);
});

test('0.3.0-rc.5 apply: tolerates ToolRegistryUnavailableError on tools.get and admits desktop owner Peer on /api/session/prompt', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-dsh030-apply-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cleanups = [];
  t.after(() => { for (const fn of cleanups.reverse()) try { fn?.(); } catch {} });

  const desktopPeer = { principal: { kind: 'owner' } };
  const browserPeer = { principal: { kind: 'owner' } };
  const connectionHandlers = [];
  const inboxHandlers = [];

  const services = {
    connection: {
      browserPeer,
      admit: (req) => (req.headers?.cookie === 'dsh-desktop-session=ok' ? { peer: desktopPeer } : { rejection: 401 }),
    },
    'connection.authentication': {},
  };

  const ctx = {
    tools: {
      register: () => () => {},
      guard: () => () => {},
      registered: (name) => (name === 'session_read' ? { name: 'session_read' } : undefined),
      get: () => { throw new Error('ToolRegistryUnavailableError'); },
    },
    get: (name) => services[name],
    on: (ev, fn) => {
      if (ev === 'connection/request') connectionHandlers.push(fn);
      if (ev === 'agent/inbox/inserted') inboxHandlers.push(fn);
      return () => {};
    },
    inject: (deps, cb) => {
      if (deps.every((d) => services[d] != null)) {
        const off = cb(ctx);
        if (typeof off === 'function') cleanups.push(off);
      }
      return { dispose() {} };
    },
    effect: (fn) => {
      const off = fn?.();
      if (typeof off === 'function') cleanups.push(off);
    },
  };

  assert.doesNotThrow(() => apply(ctx, { workspaces: [], stateDir: root }));
  assert.equal(connectionHandlers.length, 1, 'closeoutGuard connection/request handler registered');

  let sawStoreInsideNext = false;
  const agent = { id: 'session-defer-1', session: { log: [] } };
  const rpcId = 'req_rc5_owner_1';
  const bodyBuf = Buffer.from(JSON.stringify({
    payload: {
      args: {
        request: {
          sessionId: agent.id,
          requestId: rpcId,
          content: [{ type: 'text', text: '这些旧任务先不管' }],
        },
      },
    },
  }));

  const req = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: '/api/session/prompt',
    headers: { cookie: 'dsh-desktop-session=ok' },
    pause() {},
  });

  await connectionHandlers[0](req, {}, async () => {
    req.emit('data', bodyBuf);
    for (const h of inboxHandlers) {
      h({
        agent,
        message: {
          id: 'msg-1',
          role: 'user',
          source: { kind: 'user', rpcId },
          content: [{ type: 'text', text: '这些旧任务先不管' }],
        },
      });
    }
    sawStoreInsideNext = true;
  });
  assert.equal(sawStoreInsideNext, true);
});
