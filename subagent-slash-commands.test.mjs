import assert from 'node:assert/strict';
import { test } from 'node:test';

import { apply } from './index.mjs';

function makeSubagentCommandHarness({ origin = 'subagent' } = {}) {
  const listeners = new Map();
  const executedCommands = [];
  const registeredCommands = new Map([
    ['goal', { run: async (agent, args) => ({ kind: 'success', text: `Goal armed on ${agent.id}: ${args}` }) }],
    ['compact', { run: async (agent) => ({ kind: 'success', text: `Compacted ${agent.id}` }) }],
    ['conductor', { run: async (agent, args) => ({ kind: 'success', text: `Conductor ${args} on ${agent.id}` }) }],
  ]);

  const commandsSvc = {
    register(def) {
      registeredCommands.set(def.name, { def, run: async (agent, rawInput) => def.handler({ agent, rawInput, attachments: [], signal: new AbortController().signal }) });
      return () => registeredCommands.delete(def.name);
    },
    async execute(agent, line, attachments, signal) {
      const m = String(line ?? '').trim().match(/^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
      if (!m) return undefined;
      const cmd = registeredCommands.get(m[1].toLowerCase());
      if (!cmd) return undefined;
      const result = await cmd.run(agent, String(m[2] ?? '').trim(), attachments, signal);
      executedCommands.push({ agentId: agent.id, name: m[1].toLowerCase(), args: String(m[2] ?? '').trim(), result });
      return { commandId: `cmd-${executedCommands.length}`, result };
    },
  };

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {}; }, get() { return undefined; } },
    get(key) {
      if (key === 'commands') return commandsSvc;
      return undefined;
    },
    inject(deps, fn) {
      if (deps.includes('commands')) return fn(ctx);
      return undefined;
    },
    on(event, fn, opts) {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    effect() {},
  };

  apply(ctx, { workspaces: [], stateDirectory: '' });

  const agent = {
    id: origin === 'subagent' ? 'child-sub-1' : 'main-session-1',
    session: {
      id: origin === 'subagent' ? 'child-sub-1' : 'main-session-1',
      header: {
        id: origin === 'subagent' ? 'child-sub-1' : 'main-session-1',
        origin,
        ...(origin === 'subagent' ? { parentSession: 'main-session-1', delegationDepth: 1 } : {}),
      },
      events: [],
      log: [],
      append() {},
    },
    inbox: { nextTurn: [], nextStep: [] },
  };

  async function runPreStep(messages, stepNum = 1) {
    const fns = listeners.get('agent/pre-step') ?? [];
    let idx = 0;
    const step = { agent, messages, step: stepNum, signal: new AbortController().signal };
    const dispatch = async () => {
      if (idx >= fns.length) return { kind: 'enter', messages: [...step.messages] };
      const fn = fns[idx++];
      return await fn(step, dispatch);
    };
    return await dispatch();
  }

  return { agent, executedCommands, runPreStep };
}

test('subagent session executes registered slash commands (/goal, /compact, /ds list) and suppresses redundant LLM turn', async () => {
  const h = makeSubagentCommandHarness({ origin: 'subagent' });
  const d1 = await h.runPreStep([
    { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/goal 完成全部端口验证' }] },
  ]);
  assert.equal(h.executedCommands.length, 1);
  assert.equal(h.executedCommands[0].name, 'goal');
  assert.equal(h.executedCommands[0].args, '完成全部端口验证');
  assert.equal(d1.kind, 'enter');
  assert.deepEqual(d1.messages, []);

  const d2 = await h.runPreStep([
    { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/compact' }] },
  ]);
  assert.equal(h.executedCommands.length, 2);
  assert.equal(h.executedCommands[1].name, 'compact');
  assert.deepEqual(d2.messages, []);

  const d3 = await h.runPreStep([
    { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/ds list' }] },
  ]);
  assert.equal(h.executedCommands.length, 3);
  assert.equal(h.executedCommands[2].name, 'ds');
  assert.deepEqual(d3.messages, []);
});

test('subagent slash-command bridge ignores unregistered paths like /etc/hosts and preserves normal messages in mixed batch', async () => {
  const h = makeSubagentCommandHarness({ origin: 'subagent' });
  const d1 = await h.runPreStep([
    { id: 'u-path', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/etc/hosts 里有什么内容？' }] },
  ]);
  assert.equal(h.executedCommands.length, 0);
  assert.equal(d1.messages.length, 1);
  assert.equal(d1.messages[0].id, 'u-path');

  const d2 = await h.runPreStep([
    { id: 'u-cmd', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/compact' }] },
    { id: 'u-normal', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续分析代理日志' }] },
  ]);
  assert.equal(h.executedCommands.length, 1);
  assert.equal(d2.messages.length, 1);
  assert.equal(d2.messages[0].id, 'u-normal');
});

test('main (non-subagent) session messages are not intercepted by subagent slash-command bridge', async () => {
  const h = makeSubagentCommandHarness({ origin: 'user' });
  const d = await h.runPreStep([
    { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/compact' }] },
  ]);
  assert.equal(h.executedCommands.length, 0);
  assert.equal(d.messages.length, 1);
});
