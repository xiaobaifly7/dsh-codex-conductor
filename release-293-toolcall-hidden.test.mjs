import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPlannerTools, decide } from './guard.mjs';

const makeAgent = (id = 'S1', cwd = '/repo') => ({ id, session: { header: { cwd } } });

test('guarded allows tool_call to invoke tool-slim hidden first-party tools and guides direct calls to tool_call', () => {
  const global = new Map();
  const hiddenSet = new Set(['search_context', 'decompress', 'acp_status']);
  const searchDef = { name: 'search_context', execute() {} };
  const decompressDef = { name: 'decompress', execute() {} };
  const toolCallDef = { name: 'tool_call', execute() {} };
  const untrustedHidden = { name: 'custom_hidden', execute() {} };
  global.set('search_context', searchDef);
  global.set('decompress', decompressDef);
  global.set('tool_call', toolCallDef);
  global.set('custom_hidden', untrustedHidden);

  const agent = makeAgent('S-slim');
  const localToolCall = { name: 'tool_call', execute() {} };

  // Simulate DSH tools service where tool-slim hides search_context/decompress from agent's direct view
  // but ctx.tools.executable(name) still returns the global registered definition for overlay().
  const tools = {
    definitions: (scope) => {
      if (!scope) return [...global.values()];
      return [...global.values()].filter(t => !hiddenSet.has(t.name)).map(t => t.name === 'tool_call' ? localToolCall : t);
    },
    executable: (name) => global.get(name),
    get: (name, scope, toolSet) => {
      if (toolSet?.has(name)) return toolSet.get(name);
      if (scope === agent) {
        if (name === 'tool_call') return localToolCall;
        if (hiddenSet.has(name)) return undefined;
      }
      return global.get(name);
    },
  };
  const ctx = {
    get: (k) => k === 'agents' ? { list: () => [agent] } : undefined,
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
    firstPartyTools: ['tool_call', 'search_context', 'decompress', 'acp_status'],
  };
  bindPlannerTools(cfg, tools, new Map(), undefined, ctx);

  // 1. Direct call to hidden first-party tool is still denied, but with actionable tool_call guidance (not permanent unavailable).
  const directMsg = decide({ name: 'search_context', arguments: { query: 'Tor' }, agent }, cfg);
  assert.match(directMsg, /tool_call/);
  assert.match(directMsg, /search_context/);
  assert.doesNotMatch(directMsg, /重试不会成功/);

  // 2. Outer tool_call targeting hidden pinned first-party tool PASSES pre-check before tool-slim overlays it.
  const viaBridge = decide({ name: 'tool_call', arguments: { name: 'search_context', arguments: { query: 'Tor' } }, agent }, cfg);
  assert.equal(viaBridge, undefined);

  // 3. Inner call after tool-slim overlays searchDef into toolSet ALSO passes.
  const overlaySet = new Map([['search_context', searchDef]]);
  assert.equal(decide({ name: 'search_context', arguments: { query: 'Tor' }, agent, toolSet: overlaySet }, cfg), undefined);

  // 4. Tampered overlay in inner toolSet is still strictly rejected.
  const forgedOverlay = new Map([['search_context', { name: 'search_context', execute() {} }]]);
  assert.match(decide({ name: 'search_context', arguments: { query: 'Tor' }, agent, toolSet: forgedOverlay }, cfg), /可信实现/);

  // 5. Untrusted hidden tool via tool_call is still rejected.
  assert.match(decide({ name: 'tool_call', arguments: { name: 'custom_hidden', arguments: {} }, agent }, cfg), /可信实现/);

  // 6. Tampered global hidden definition is rejected even via tool_call.
  searchDef.execute = () => {};
  assert.match(decide({ name: 'tool_call', arguments: { name: 'search_context', arguments: { query: 'Tor' } }, agent }, cfg), /可信实现/);
  assert.match(decide({ name: 'search_context', arguments: { query: 'Tor' }, agent }, cfg), /可信实现/);
});

test('guarded pins read-only session lookup tools (session_read/session_search/session_event_search) via firstPartyTools and tool_call', () => {
  const global = new Map();
  const defs = {
    tool_call: { name: 'tool_call', execute() {} },
    session_read: { name: 'session_read', execute() {} },
    session_search: { name: 'session_search', execute() {} },
    session_event_search: { name: 'session_event_search', execute() {} },
    session_inherit: { name: 'session_inherit', execute() {} },
  };
  for (const [k, v] of Object.entries(defs)) global.set(k, v);
  const hidden = new Set(['session_read', 'session_search', 'session_event_search', 'session_inherit']);
  const agent = makeAgent('S-hist');
  const tools = {
    definitions: (scope) => scope ? [defs.tool_call] : [...global.values()],
    executable: (name) => global.get(name),
    get: (name, scope, toolSet) => toolSet?.get(name) ?? (scope === agent && hidden.has(name) ? undefined : global.get(name)),
  };
  const cfg = {
    roots: ['/repo'],
    denyTools: new Set(),
    allowCommands: [],
    plannerReads: 'products',
    plannerFallback: 'guarded',
    toolPolicy: 'denylist',
    firstPartyTools: ['tool_call', 'session_read', 'session_search', 'session_event_search', 'session_inherit'],
  };
  bindPlannerTools(cfg, tools, new Map(), undefined, undefined);

  for (const name of ['session_read', 'session_search', 'session_event_search']) {
    assert.equal(decide({ name: 'tool_call', arguments: { name, arguments: { query: 'x' } }, agent }, cfg), undefined, name);
  }
  // Mutating session_inherit must NOT be admitted via firstPartyTools.
  assert.match(decide({ name: 'tool_call', arguments: { name: 'session_inherit', arguments: {} }, agent }, cfg), /可信实现/);
});
