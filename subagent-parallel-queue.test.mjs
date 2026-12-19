import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import {
  parseDeriveSubcommand,
  parseBatchTasks,
  inspectParentQueuedMessages,
  removeParentQueuedMessages,
  createSubagentBatchTracker,
  formatBatchSummaryCard,
  listSessionSubagents,
  createDeriveRunStore,
} from './derive.mjs';
import { createPanelApi, PANEL_PATH } from './panel.mjs';

test('parseDeriveSubcommand parses batch, drain, and queue subcommands cleanly', () => {
  assert.deepEqual(
    parseDeriveSubcommand('batch --wake\n1. 查代理池\n2. 查防火墙'),
    { action: 'batch', body: '--wake\n1. 查代理池\n2. 查防火墙' },
  );
  assert.deepEqual(
    parseDeriveSubcommand('并行 任务A；任务B'),
    { action: 'batch', body: '任务A；任务B' },
  );
  assert.deepEqual(
    parseDeriveSubcommand('drain --wake'),
    { action: 'drain', wake: true, direct: null, goal: false },
  );
  assert.deepEqual(
    parseDeriveSubcommand('并发队列 --goal'),
    { action: 'drain', wake: false, direct: null, goal: true },
  );
  assert.deepEqual(
    parseDeriveSubcommand('queue'),
    { action: 'queue' },
  );
});

test('parseBatchTasks splits numbered lines, bullet lines, and single-line semicolons with flags', () => {
  const multi = parseBatchTasks('--wake --goal\n1. 检查 Ubuntu 代理池\n2) 检查 Windows 防火墙\n- 整理排查报告');
  assert.equal(multi.wake, true);
  assert.equal(multi.goal, true);
  assert.deepEqual(multi.tasks, ['检查 Ubuntu 代理池', '检查 Windows 防火墙', '整理排查报告']);

  const inline = parseBatchTasks('查端口 7890；查进程状态；核对日志尾部');
  assert.equal(inline.wake, false);
  assert.deepEqual(inline.tasks, ['查端口 7890', '查进程状态', '核对日志尾部']);

  const single = parseBatchTasks('只有一个任务');
  assert.deepEqual(single.tasks, ['只有一个任务']);
});

test('inspectParentQueuedMessages filters only human queued messages and removeParentQueuedMessages splices cleanly', () => {
  const queue = [
    { id: 'sys-1', role: 'user', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'Background subagent finished' }] },
    { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一个排队任务' }] },
    { id: 'u-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', url: 'x' }, { type: 'text', text: '第二个带图排队任务' }] },
    { id: 'sys-2', role: 'user', source: { kind: 'tool-contract-guard' }, content: [{ type: 'text', text: '[本机工具契约 v2]' }] },
  ];
  const agent = {
    inbox: {
      get nextTurn() { return queue; },
      splice(target, start, deleteCount, inserted = []) {
        assert.equal(target, 'next-turn');
        queue.splice(start, deleteCount, ...inserted);
      },
    },
  };

  const items = inspectParentQueuedMessages(agent);
  assert.equal(items.length, 2);
  assert.equal(items[0].id, 'u-1');
  assert.equal(items[0].text, '第一个排队任务');
  assert.equal(items[1].id, 'u-2');
  assert.equal(items[1].attachmentCount, 1);

  const removed = removeParentQueuedMessages(agent, ['u-1', 'u-2']);
  assert.equal(removed.length, 2);
  assert.deepEqual(removed.map((m) => m.id), ['u-1', 'u-2']);
  // System notices stay untouched in queue
  assert.deepEqual(queue.map((m) => m.id), ['sys-1', 'sys-2']);
});

test('createSubagentBatchTracker tracks retry swaps and emits consolidated summary only when all items settle', () => {
  const tracker = createSubagentBatchTracker();
  const batch = tracker.createBatch({
    parentId: 'parent-1',
    direct: true,
    wake: true,
    items: [
      { seq: 1, childId: 'c1', title: '查代理池' },
      { seq: 2, childId: 'c2', title: '查防火墙' },
    ],
    startedAt: 1000,
  });
  assert.ok(batch.id);

  // Fork->spawn retry swaps c1 -> c1-spawn
  tracker.replaceChildId('c1', 'c1-spawn', 'agent-10');

  const first = tracker.recordItemSettled('c1-spawn', {
    status: 'completed',
    stopReason: 'completed',
    summary: '代理池 7890 正常',
    output: '详细结论：Ubuntu 代理池 7890 监听正常。',
    finishedAt: 3000,
  });
  assert.equal(first, null, 'batch should not complete while item 2 is still running');

  const done = tracker.recordItemSettled('c2', {
    status: 'completed',
    stopReason: 'completed',
    summary: '防火墙放行',
    output: '详细结论：3389 仅本地监听，防火墙规则正常。',
    finishedAt: 5000,
  });
  assert.ok(done, 'batch should complete once all items settle');
  assert.equal(done.items.length, 2);

  const card = formatBatchSummaryCard(done, { finishedAt: 5000 });
  assert.equal(card.kind, 'success');
  assert.match(card.text, /批次并发已完成（2\/2 成功/);
  assert.match(card.text, /#1/);
  assert.match(card.text, /#2/);
  assert.match(card.text, /7890/);
  assert.match(card.text, /3389/);
});

test('listSessionSubagents reports live per-subagent queuedCount and queuedPreviews', async () => {
  const store = createDeriveRunStore(null);
  store.recordLaunch({
    parentId: 'parent-1',
    childId: 'child-1',
    name: 'agent-10',
    title: '代理池排查',
    direct: true,
    startedAt: 1000,
  });
  const childInbox = [
    { id: 'q1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '再查一下 DNS 泄漏' }] },
    { id: 'q2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '顺便把结果写成表格' }] },
  ];
  const ctx = {
    get(key) {
      if (key === 'agents') {
        return {
          get(id) {
            if (id === 'child-1') {
              return { status: 'running', inbox: { nextTurn: childInbox } };
            }
            return undefined;
          },
          list() { return []; },
        };
      }
      return undefined;
    },
  };
  const list = await listSessionSubagents({ ctx, parentId: 'parent-1', deriveRunStore: store });
  assert.equal(list.length, 1);
  assert.equal(list[0].queuedCount, 2);
  assert.deepEqual(list[0].queuedPreviews, ['再查一下 DNS 泄漏', '顺便把结果写成表格']);
});

test('panel API exposes POST /session/subagent/batch and POST /session/subagent/drain with strict validation', async () => {
  const api = createPanelApi({
    cfg: { workspaces: [] },
    conductor: {},
    runtime: {},
    history: () => ({}),
    handover: () => ({}),
    subagentBatch: async ({ sessionId, tasks, direct, wake }) => ({
      ok: true,
      sessionId,
      launched: tasks.length,
      direct: Boolean(direct),
      wake: Boolean(wake),
    }),
    subagentDrain: async ({ sessionId, messageIds, direct, wake }) => ({
      ok: true,
      sessionId,
      drained: messageIds ? messageIds.length : 2,
      direct: Boolean(direct),
      wake: Boolean(wake),
    }),
  });

  const bRes = await api('POST', `${PANEL_PATH}/session/subagent/batch`, {}, {
    sessionId: 'parent-1',
    tasks: ['任务一', '任务二'],
    direct: true,
    wake: true,
  });
  assert.equal(bRes.ok, true);
  assert.equal(bRes.launched, 2);

  const dRes = await api('POST', `${PANEL_PATH}/session/subagent/drain`, {}, {
    sessionId: 'parent-1',
    messageIds: ['u-1'],
    direct: true,
    wake: false,
  });
  assert.equal(dRes.ok, true);
  assert.equal(dRes.drained, 1);
});

test('SubagentsModal renders batch launcher, parentQueue drain banner, and per-subagent queue badges cleanly', () => {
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
    const tree = mod.SubagentsModal({
      sessionId: 'parent-1',
      subagents: [{
        childId: 'c1',
        name: 'agent-10',
        seq: 1,
        title: '查代理池',
        status: 'running',
        mode: 'continuable',
        direct: true,
        queuedCount: 2,
        queuedPreviews: ['下一步查 DNS', '最后整理结论'],
      }],
      parentQueue: [{ id: 'u1', text: '顺便查一下防火墙', preview: '顺便查一下防火墙', attachmentCount: 0 }],
      loadingList: false,
      listError: '',
      onRefreshList: () => {},
      onOpenSidebarTasks: null,
      onClose: () => {},
    });
    const serialized = JSON.stringify(tree);
    assert.match(serialized, /⚡ 批量并发/);
    assert.match(serialized, /全部转并发 \(1 条\)/);
    assert.match(serialized, /排队 2/);
    assert.match(serialized, /下一步查 DNS/);
    assert.match(serialized, /排入队列/);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});
