import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import {
  parseDeriveSubcommand,
  listSessionSubagents,
  resolveSubagentTarget,
  readSubagentTranscript,
  formatSubagentTranscriptCard,
  askSubagentFollowup,
  createDeriveRunStore,
} from './derive.mjs';
import { createPanelApi, PANEL_PATH } from './panel.mjs';

test('parseDeriveSubcommand parses list, show, and ask subcommands without hijacking normal tasks', () => {
  assert.deepEqual(parseDeriveSubcommand('list'), { action: 'list' });
  assert.deepEqual(parseDeriveSubcommand('状态'), { action: 'list' });
  assert.deepEqual(parseDeriveSubcommand('show'), { action: 'show', target: null, full: false });
  assert.deepEqual(parseDeriveSubcommand('show 16'), { action: 'show', target: '16', full: false });
  assert.deepEqual(parseDeriveSubcommand('show #16 --full'), { action: 'show', target: '#16', full: true });
  assert.deepEqual(parseDeriveSubcommand('查看 agent-27'), { action: 'show', target: 'agent-27', full: false });
  assert.deepEqual(parseDeriveSubcommand('ask 16 再查一下端口'), { action: 'ask', target: '16', prompt: '再查一下端口' });
  assert.deepEqual(parseDeriveSubcommand('追问 #16 再核对一下'), { action: 'ask', target: '#16', prompt: '再核对一下' });
  assert.deepEqual(parseDeriveSubcommand('ask 16'), { action: 'ask', target: '16', prompt: '' });
  assert.equal(parseDeriveSubcommand('帮我查一下 Ubuntu 代理池状态'), null);
  assert.equal(parseDeriveSubcommand('--fresh 帮我查一下日志'), null);
});

test('listSessionSubagents merges tracked /ds runs with native descendants and resolves targets', async () => {
  const store = createDeriveRunStore(null);
  store.recordLaunch({
    parentId: 'parent-1',
    childId: 'child-aaa-1111',
    name: 'agent-10',
    title: '查一下端口',
    provider: 'spawn',
    direct: true,
    startedAt: 1000,
  });
  store.recordSettled('parent-1', 'child-aaa-1111', {
    status: 'completed',
    stopReason: 'completed',
    finishedAt: 5000,
    summary: '7890 端口属于本机 Clash',
  });

  const ctx = {
    get(key) {
      if (key === 'subagents') {
        return {
          async listDescendants(rootId) {
            assert.equal(rootId, 'parent-1');
            return [
              { kind: 'child', id: 'child-aaa-1111', name: 'agent-10', mode: 'continuable', label: '查一下端口', parentId: 'parent-1', depth: 1, activity: 'idle' },
              { kind: 'child', id: 'child-bbb-2222', name: 'agent-11', mode: 'continuable', label: '原生子代理核查', parentId: 'parent-1', depth: 1, activity: 'running' },
            ];
          },
        };
      }
      return undefined;
    },
  };

  const list = await listSessionSubagents({ ctx, parentId: 'parent-1', deriveRunStore: store });
  assert.equal(list.length, 2);
  // Querying from inside a child subagent must also resolve up to root parent-1 and return all siblings
  const fromChild = await listSessionSubagents({ ctx, parentId: 'child-aaa-1111', deriveRunStore: store });
  assert.equal(fromChild.length, 2);
  // Running native child should be sorted first or newest first; both present with merged metadata
  const tracked = list.find((item) => item.childId === 'child-aaa-1111');
  const native = list.find((item) => item.childId === 'child-bbb-2222');
  assert.equal(tracked.seq, 1);
  assert.equal(tracked.direct, true);
  assert.equal(tracked.mode, 'continuable');
  assert.equal(tracked.status, 'completed');
  assert.equal(native.seq, null);
  assert.equal(native.name, 'agent-11');
  assert.equal(native.status, 'running');

  assert.equal(resolveSubagentTarget(list, '#1')?.childId, 'child-aaa-1111');
  assert.equal(resolveSubagentTarget(list, '1')?.childId, 'child-aaa-1111');
  assert.equal(resolveSubagentTarget(list, 'agent-11')?.childId, 'child-bbb-2222');
  assert.equal(resolveSubagentTarget(list, 'child-bbb')?.childId, 'child-bbb-2222');
  assert.equal(resolveSubagentTarget(list, null)?.childId, list[0].childId);
});

test('readSubagentTranscript extracts clean multi-turn conversation and filters injected noise', async () => {
  const events = [
    {
      type: 'user/message',
      seq: 5,
      time: 1000,
      data: { role: 'user', source: { kind: 'hooks-codex' }, content: [{ type: 'text', text: 'Call ctx_resume' }] },
    },
    {
      type: 'user/message',
      seq: 6,
      time: 1001,
      data: {
        role: 'user',
        source: { kind: 'subagent' },
        content: [{ type: 'text', text: '# 主对话并行子代理任务：代理池\n\n## 任务描述\nUbuntu 代理池搞定了没有？\n\n## 分工边界与汇回要求\n不要改主对话' }],
      },
    },
    {
      type: 'user/message',
      seq: 7,
      time: 1002,
      data: { role: 'user', source: { kind: 'tool-contract-guard' }, content: [{ type: 'text', text: '[本机工具契约 v2]' }] },
    },
    {
      type: 'user/message',
      seq: 8,
      time: 1003,
      data: { role: 'user', content: [{ type: 'text', text: '<skill_content name="ASA">noise</skill_content>' }] },
    },
    {
      type: 'assistant/message',
      seq: 9,
      time: 2000,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '先检查代理配置' },
            { type: 'tool-call', id: 'c1', name: 'ops_bash', arguments: '{"command":"curl -s ifconfig.me"}' },
          ],
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 10,
      time: 3000,
      data: {
        turn: 1,
        step: 2,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '结论：Ubuntu 代理池已正常运行在 7890 端口。' }],
        },
      },
    },
    {
      type: 'user/message',
      seq: 11,
      time: 4000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '再确认一下白名单 IP' }] },
    },
    {
      type: 'assistant/message',
      seq: 12,
      time: 5000,
      data: {
        turn: 2,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '白名单已包含当前出口 IP。' }],
        },
      },
    },
  ];

  const ctx = {
    get(key) {
      if (key === 'sessionQuery') {
        return {
          async readSurface(id) {
            assert.equal(id, 'child-1');
            return { session: { id, origin: 'subagent' }, inheritedEventCount: 0, events };
          },
        };
      }
      return undefined;
    },
  };

  const transcript = await readSubagentTranscript({ ctx, childId: 'child-1' });
  assert.equal(transcript.messages.length, 4);
  assert.equal(transcript.messages[0].role, 'user');
  assert.match(transcript.messages[0].text, /Ubuntu 代理池搞定了没有/);
  assert.doesNotMatch(transcript.messages[0].text, /分工边界与汇回要求/);
  assert.equal(transcript.messages[1].role, 'assistant');
  assert.equal(transcript.messages[1].toolCalls.length, 1);
  assert.equal(transcript.messages[1].toolCalls[0].name, 'ops_bash');
  assert.match(transcript.messages[1].text, /7890 端口/);
  assert.equal(transcript.messages[2].role, 'user');
  assert.equal(transcript.messages[2].text, '再确认一下白名单 IP');
  assert.equal(transcript.messages[3].role, 'assistant');
  assert.match(transcript.messages[3].text, /白名单已包含/);

  const card = formatSubagentTranscriptCard(
    { seq: 16, name: 'agent-27', childId: 'child-1', title: '代理池状态', status: 'completed', direct: true, startedAt: 1000, finishedAt: 5000 },
    transcript,
  );
  assert.match(card, /#16/);
  assert.match(card, /Ubuntu 代理池搞定了没有/);
  assert.match(card, /ops_bash/);
  assert.match(card, /白名单已包含/);
  assert.match(card, /\/ds ask 16/);
});

test('askSubagentFollowup wakes continuable subagent via subagents.prompt and rejects one-shot', async () => {
  const calls = [];
  const directEnabled = [];
  const subagents = {
    async prompt(req) {
      calls.push(req);
      return { messageId: 'msg-99' };
    },
  };

  const res = await askSubagentFollowup({
    subagents,
    targetSubagent: { childId: 'child-cont', name: 'agent-27', seq: 16, mode: 'continuable', direct: true },
    prompt: '帮我查一下日志末尾',
    onBeforePrompt: (cid) => directEnabled.push(cid),
  });
  assert.equal(res.status, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].childSessionId, 'child-cont');
  assert.equal(calls[0].delivery, 'queue');
  assert.equal(calls[0].content.at(-1).text, '帮我查一下日志末尾');
  assert.deepEqual(directEnabled, ['child-cont']);

  const bad = await askSubagentFollowup({
    subagents,
    targetSubagent: { childId: 'child-once', name: 'agent-1', mode: 'one-shot' },
    prompt: '继续',
  });
  assert.equal(bad.status, 'failed');
  assert.match(bad.error, /不支持续聊|一次性/);
});

test('panel API exposes subagents list, transcript (with ownership check), and follow-up ask', async () => {
  const api = createPanelApi({
    cfg: { workspaces: [] },
    conductor: {},
    runtime: {},
    history: () => ({}),
    handover: () => ({}),
    sessionSubagents: async ({ sessionId }) => ({
      sessionId,
      subagents: [{ childId: 'child-1', name: 'agent-1', seq: 1, title: '测试', status: 'completed', mode: 'continuable' }],
    }),
    subagentTranscript: async ({ sessionId, childId }) => ({
      sessionId,
      subagent: { childId, name: 'agent-1', seq: 1 },
      transcript: { childId, messages: [{ role: 'assistant', text: '完成结果' }] },
    }),
    subagentAsk: async ({ sessionId, childId, prompt }) => ({
      ok: true,
      sessionId,
      childId,
      prompt,
      status: 'running',
    }),
  });

  const listRes = await api('GET', `${PANEL_PATH}/session/subagents`, { session_id: 'parent-1' });
  assert.equal(listRes.subagents.length, 1);

  const trRes = await api('GET', `${PANEL_PATH}/session/subagent/transcript`, { session_id: 'parent-1', child_id: 'child-1' });
  assert.equal(trRes.transcript.messages[0].text, '完成结果');

  const askRes = await api('POST', `${PANEL_PATH}/session/subagent/ask`, {}, { sessionId: 'parent-1', childId: 'child-1', prompt: '继续核查' });
  assert.equal(askRes.ok, true);
  assert.equal(askRes.childId, 'child-1');
});

test('client SubagentsDock renders safely even when strict Cordis ctx.get throws on uninjected services', () => {
  const src = fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8');
  let factory = null;
  const prevWin = globalThis.window;
  try {
    globalThis.window = {
      __ModuleLoader__: { load(spec) { factory = spec.factory; } },
      addEventListener() {},
      removeEventListener() {},
    };
    new Function(src)();
    assert.equal(typeof factory, 'function');
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useEffect: () => {},
      useRef: (v) => ({ current: v }),
      useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    };
    const mod = factory((id) => {
      if (id === 'react') return fakeReact;
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return { Button: 'button', Input: 'input', Checkbox: 'input' };
      throw new Error(`unexpected require: ${id}`);
    });
    const registered = [];
    const strictCtx = {
      get(name) {
        if (name === 'slots') {
          return {
            inject(_slot, fn) { return fn(); },
            register(meta, comp) { registered.push({ meta, comp }); return () => {}; },
          };
        }
        throw new Error(`uninjected service: ${name}`);
      },
      inject(_deps, fn) { return fn(strictCtx); },
    };
    mod.apply(strictCtx);
    const subSlot = registered.find((r) => r.meta.id === 'dsh-codex-conductor-subagents');
    assert.ok(subSlot, 'SubagentsDock should register in conversation.input.dock');
    const tree = subSlot.comp({ sessionId: 'session-parent-1' });
    assert.equal(tree?.props?.['data-dcc-subagents-dock'], 'session-parent-1');
    const tree2 = subSlot.comp({ session: { id: 'session-parent-2' } });
    assert.equal(tree2?.props?.['data-dcc-subagents-dock'], 'session-parent-2');
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});
