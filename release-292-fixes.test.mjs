import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bindPlannerTools, decide } from './guard.mjs';
import { pendingCloseout, closeoutDeferral } from './closeout.mjs';
import { evaluateDispatchGate } from './dispatch-gate.mjs';

const makeAgent = (id = 'S1', cwd = '/repo') => ({ id, session: { header: { cwd } } });
const call = (name, args = {}, agent = makeAgent(), toolSet) => ({ name, arguments: args, agent, toolSet });

test('guarded firstPartyTools pins official Hindsight memory tools, job_kill, and ops_bash while keeping arbitrary MCP rejected', () => {
  const global = new Map();
  const reg = (name) => {
    const def = { name, execute() {} };
    global.set(name, def);
    return def;
  };
  const hindsightTools = ['hindsight_search_pages', 'hindsight_reflect', 'hindsight_list_pages',
    'hindsight_read_page', 'hindsight_sync_status', 'hindsight_diagnose', 'mcp__hindsight_recall__recall'];
  for (const name of [...hindsightTools, 'job_kill', 'ops_bash', 'mcp__custom__read']) reg(name);

  const tools = {
    definitions: () => [...global.values()],
    get: (name, _agent, toolSet) => toolSet?.get(name) ?? global.get(name),
  };
  const cfg = {
    roots: ['/repo'],
    denyTools: new Set(),
    allowCommands: [/^loopx\s+status$/],
    plannerReads: 'products',
    plannerFallback: 'guarded',
    toolPolicy: 'denylist',
    firstPartyTools: [...hindsightTools, 'job_kill', 'ops_bash', 'mcp__custom__read'],
  };
  bindPlannerTools(cfg, tools, new Map(), undefined, undefined);

  for (const name of [...hindsightTools, 'job_kill']) {
    assert.equal(decide(call(name, {}), cfg), undefined, `${name} should pass when pinned`);
  }
  // Arbitrary MCP reader remains rejected even if listed in firstPartyTools.
  assert.match(decide(call('mcp__custom__read', { path: '/repo/a.md' }), cfg), /可信实现/);
  // ops_bash reaches shell guard: allowCommands passes, destructive command is denied by shell guard (not untrusted impl).
  assert.equal(decide(call('ops_bash', { command: 'loopx status' }), cfg), undefined);
  assert.doesNotMatch(decide(call('ops_bash', { command: 'rm -rf /tmp/x' }), cfg), /可信实现/);
  // Tampering execute function after pin is still rejected.
  global.get('mcp__hindsight_recall__recall').execute = () => {};
  assert.match(decide(call('mcp__hindsight_recall__recall', {}), cfg), /可信实现/);
});

test('guarded binds agent-scoped tool-slim bridge tools at startup and on agent/created while still rejecting later tampering', async () => {
  const global = new Map();
  const localByAgent = new WeakMap();
  const globalSearch = { name: 'tool_search', execute() {} };
  const globalCall = { name: 'tool_call', execute() {} };
  const globalRead = { name: 'read', execute() {} };
  global.set('tool_search', globalSearch);
  global.set('tool_call', globalCall);
  global.set('read', globalRead);

  const listeners = [];
  const existingAgent = makeAgent('S-existing');
  const existingLocalSearch = { name: 'tool_search', execute() {} };
  localByAgent.set(existingAgent, new Map([['tool_search', existingLocalSearch]]));

  const ctx = {
    get: (key) => key === 'agents' ? { list: () => [existingAgent] } : undefined,
    on: (ev, fn) => { if (ev === 'agent/created') listeners.push(fn); },
    effect: () => {},
  };
  const tools = {
    definitions: (agent) => {
      const merged = new Map(global);
      for (const [k, v] of localByAgent.get(agent) ?? []) merged.set(k, v);
      return [...merged.values()];
    },
    get: (name, agent, toolSet) => toolSet?.get(name) ?? localByAgent.get(agent)?.get(name) ?? global.get(name),
  };
  const cfg = {
    roots: ['/repo'],
    denyTools: new Set(),
    allowCommands: [],
    plannerReads: 'products',
    plannerFallback: 'guarded',
    toolPolicy: 'denylist',
    firstPartyTools: ['tool_search', 'tool_describe', 'tool_call', 'read'],
  };
  bindPlannerTools(cfg, tools, new Map(), undefined, ctx);

  // Hot-reload path: pre-existing agent with local tool-slim bridge passes.
  assert.equal(decide(call('tool_search', { query: 'test' }, existingAgent), cfg), undefined);
  // If tool-slim later lifts back to global tool_search (e.g. PTC mode), global pin still passes.
  localByAgent.delete(existingAgent);
  assert.equal(decide(call('tool_search', { query: 'test' }, existingAgent), cfg), undefined);
  // Tampered replacement is rejected.
  localByAgent.set(existingAgent, new Map([['tool_search', { name: 'tool_search', execute() {} }]]));
  assert.match(decide(call('tool_search', { query: 'test' }, existingAgent), cfg), /可信实现/);

  // Cold-start path: tool-slim registers its bridge synchronously after conductor's agent/created listener.
  const newAgent = makeAgent('S-new');
  const newLocalSearch = { name: 'tool_search', execute() {} };
  for (const fn of listeners) fn({ agent: newAgent });
  localByAgent.set(newAgent, new Map([['tool_search', newLocalSearch]]));
  await Promise.resolve(); // flush queueMicrotask
  assert.equal(decide(call('tool_search', { query: 'hi' }, newAgent), cfg), undefined);
  // Post-capture tampering on newAgent is rejected.
  newLocalSearch.execute = () => {};
  assert.match(decide(call('tool_search', { query: 'hi' }, newAgent), cfg), /可信实现/);
});

test('guarded returns retryable hot-reload message when conductor own tool is transiently absent from stale step toolSet', () => {
  const ownFn = () => {};
  const registered = new Map([['codex_jobs', ownFn]]);
  const tools = {
    definitions: () => [{ name: 'codex_jobs', execute: ownFn }],
    get: (name, _agent, toolSet) => toolSet ? toolSet.get(name) : { name: 'codex_jobs', execute: ownFn },
  };
  const cfg = {
    roots: ['/repo'],
    denyTools: new Set(),
    allowCommands: [],
    plannerReads: 'products',
    plannerFallback: 'guarded',
    toolPolicy: 'denylist',
    firstPartyTools: [],
  };
  bindPlannerTools(cfg, tools, registered, undefined, undefined);

  // Stale toolSet missing codex_jobs during reload -> transient retryable message, NOT permanent unavailable.
  const msg = decide(call('codex_jobs', { limit: 3 }, makeAgent(), new Map()), cfg);
  assert.match(msg, /热重载/);
  assert.match(msg, /重试/);
  assert.doesNotMatch(msg, /重试不会成功/);

  // Forged codex_jobs in toolSet -> still rejected as untrusted implementation.
  const forged = decide(call('codex_jobs', { limit: 3 }, makeAgent(), new Map([['codex_jobs', { name: 'codex_jobs', execute() {} }]])), cfg);
  assert.match(forged, /未绑定可信实现或实现已变更/);
});

test('pendingCloseout clears unreviewed needs_attention parent once a continuation round closes, and tracks running/unreviewed child', () => {
  const parent = {
    job_id: '20261218-003753-329315',
    conversation_id: 'cce78f17-ec86-4283-be4d-7114bcd1f320',
    started_at: 1000,
    finished_at: 1900,
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_attention',
    verification_status: 'unreviewed',
    context: { owner: 'S1', write: true },
  };
  const childClosed = {
    job_id: '20261218-005337-4160d9',
    parent_job_id: parent.job_id,
    conversation_id: parent.conversation_id,
    started_at: 2000,
    finished_at: 2060,
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'report_accepted',
    context: { owner: 'S1', write: true },
  };
  // Case 1: Child closed -> parent no longer blocks.
  assert.deepEqual(pendingCloseout([parent, childClosed], 500, 500), { unreviewed: [], needsChanges: [] });

  // Case 2: Child running -> tracked as needsChanges so rework_running deferral works for non-overlapping dispatches.
  const childRunning = { ...childClosed, execution_status: 'running', status: 'running', finished_at: null, verification_status: 'unreviewed' };
  const pRun = pendingCloseout([parent, childRunning], 500, 500);
  assert.deepEqual(pRun, { unreviewed: [], needsChanges: [childRunning.job_id] });
  assert.equal(closeoutDeferral([parent, childRunning], pRun)?.via, 'rework_running');

  // Case 3: Child completed cleanly but unreviewed -> points review at child, not stale parent.
  const childUnreviewed = { ...childClosed, verification_status: 'unreviewed' };
  assert.deepEqual(pendingCloseout([parent, childUnreviewed], 500, 500), { unreviewed: [childUnreviewed.job_id], needsChanges: [] });

  // Case 4: Child cancelled -> parent stays unreviewed.
  const childCancelled = { ...childClosed, execution_status: 'cancelled', status: 'cancelled', report_status: 'missing', verification_status: 'unreviewed' };
  assert.deepEqual(pendingCloseout([parent, childCancelled], 500, 500), { unreviewed: [parent.job_id], needsChanges: [] });
});

test('DG1 allows recording original byte count (原始字节数) while still blocking raw byte dumps (原始字节)', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dg1-bytecount-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ok = evaluateDispatchGate({
    task: '2. 改动前先备份全部要改的文件到 `D:\\backups\\test\\`，记录每个文件原始字节数与 SHA-256。',
    acceptance: ['报告登记文件路径、原始字节数与 SHA-256'],
  }, { tool: 'codex_run', stateDirectory: dir });
  assert.equal(ok.blocks.length, 0, `unexpected block: ${ok.blocks[0]?.message}`);

  const bad = evaluateDispatchGate({
    task: '请把响应的原始字节完整贴进最终报告里。',
    acceptance: ['报告完成'],
  }, { tool: 'codex_run', stateDirectory: dir });
  assert.equal(bad.blocks.length > 0, true);
  assert.match(bad.blocks[0].message, /DG1/);
});

test('guarded re-pins local-tool-slim bridge after unload+reload tools/change while still rejecting in-place tampering (0.9.313)', () => {
  const global = new Map();
  const localByAgent = new Map();
  const hiddenByAgent = new Map();
  const globalToolCall = { name: 'tool_call', execute() {} };
  const globalSearchContext = { name: 'search_context', execute() {} };
  global.set('tool_call', globalToolCall);
  global.set('search_context', globalSearchContext);

  const changeListeners = [];
  const agent = makeAgent('S-slim-reload');
  const v1ToolCall = { name: 'tool_call', execute() {} };
  localByAgent.set(agent, new Map([['tool_call', v1ToolCall]]));
  hiddenByAgent.set(agent, new Set(['search_context']));

  const ctx = {
    get: (key) => key === 'agents' ? { list: () => [agent] } : undefined,
    on: (ev, fn) => { if (ev === 'tools/change') changeListeners.push(fn); },
    effect: () => {},
  };
  const emitChange = () => { for (const fn of changeListeners) fn(); };
  const tools = {
    definitions: (a) => {
      const merged = new Map(global);
      if (a) {
        for (const h of hiddenByAgent.get(a) ?? []) merged.delete(h);
        for (const [k, v] of localByAgent.get(a) ?? []) merged.set(k, v);
      }
      return [...merged.values()];
    },
    executable: (name) => global.get(name),
    get: (name, a, toolSet) => {
      if (toolSet) return toolSet.get(name);
      if (a && localByAgent.get(a)?.has(name)) return localByAgent.get(a).get(name);
      if (a && hiddenByAgent.get(a)?.has(name)) return undefined;
      return global.get(name);
    },
  };
  const cfg = {
    roots: ['/repo'],
    denyTools: new Set(),
    allowCommands: [],
    plannerReads: 'products',
    plannerFallback: 'guarded',
    toolPolicy: 'denylist',
    firstPartyTools: ['tool_search', 'tool_describe', 'tool_call', 'search_context'],
  };
  bindPlannerTools(cfg, tools, new Map(), undefined, ctx);

  // 1) 初始 v1：直接调隐藏的 search_context 提示改走 tool_call，走 tool_call 放行。
  assert.match(decide(call('search_context', { query: 'x' }, agent), cfg), /改用 tool_call/);
  assert.equal(decide(call('tool_call', { name: 'search_context', arguments: { query: 'x' } }, agent), cfg), undefined);

  // 2) 模拟 local-tool-slim 热重载（v1 注销 -> tools/change -> v2 注册 -> tools/change）：v2 应无缝重新锁定并放行。
  localByAgent.get(agent).delete('tool_call');
  emitChange();
  const v2ToolCall = { name: 'tool_call', execute() {} };
  localByAgent.get(agent).set('tool_call', v2ToolCall);
  emitChange();
  assert.equal(decide(call('tool_call', { name: 'search_context', arguments: { query: 'x' } }, agent), cfg), undefined);

  // 3) 安全边界：未经过注销空位而直接覆盖替换（即使触发 tools/change），仍被拒绝。
  const forgedToolCall = { name: 'tool_call', execute() {} };
  localByAgent.get(agent).set('tool_call', forgedToolCall);
  emitChange();
  assert.match(decide(call('tool_call', { name: 'search_context', arguments: { query: 'x' } }, agent), cfg), /可信实现/);
});
