import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { formatBatchSummaryCard, formatSubagentCompletionCard } from './derive.mjs';

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
const body = '## 结论\n\n**通过**\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n~~~js\n42\n~~~';
const run = { seq: 2, title: '核对（数据）：结果', startedAt: 1, direct: true, goal: true };
const card = formatSubagentCompletionCard(run, { output: body }, { finishedAt: 3001 });

function client({ markdown = true, transcript } = {}) {
  let factory, definition, view, copied;
  const state = [];
  let index;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useEffect() {},
    useState(initial) {
      const i = index++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value; }];
    },
  };
  const window = { __ModuleLoader__: { load(spec) { factory = spec.factory; } } };
  vm.runInNewContext(source, { window, navigator: { clipboard: { writeText(text) { copied = text; } } } });
  const mod = factory(id => id === 'react' ? React : markdown ? { MarkdownText: 'MarkdownText' } : {});
  const services = {
    slots: {
      inject(name, mount) { if (name === 'conversation.chat.node') return mount(); },
      register(options, component) { view = { options, component }; },
    },
    uiConversation: { events: { register(def) { definition = def; } } },
  };
  mod.apply({
    inject(deps, mount) { if (deps.every(name => services[name])) mount(this); },
    get(name) { return services[name]; },
  });
  return {
    definition, view, copied: () => copied,
    render(node) {
      index = 0;
      if (node) return view.component({ node });
      state[1] = transcript;
      return mod.SubagentsModal({ sessionId: 'parent', subagents: [{ childId: 'child' }] });
    },
  };
}

function elements(tree, type) {
  if (!tree?.children) return [];
  return [...(tree.type === type ? [tree] : []), ...tree.children.flatMap(child => elements(child, type))];
}

function project(def, commandId, text, args = '#2 核对') {
  const start = { event: { type: 'command/run', seq: 1, data: { commandId, args, name: 'ds' } }, location: { kind: 'session' } };
  const done = { event: { type: 'command/done', seq: 2, data: { commandId, text } } };
  const context = { key: 'test', id: commandId, start, matches: [start] };
  for (const [match, role] of [[start, 'start'], [done, 'update']]) {
    const result = def.match(match.event);
    assert.equal(result?.id, commandId);
    assert.equal(result.role, role);
    assert.equal(result.exclusive, true);
  }
  context.state = def.start(context, start);
  assert.equal(def.buildViewNode(context), null);
  context.matches.push(done);
  context.state = def.update(context, done);
  const node = def.buildViewNode(context);
  assert.equal(node.visibility, 'visible');
  assert.equal(node.groupTree, 'turn');
  assert.equal(node.kind, def.kind);
  return node;
}

test('chat claims only paired results and recognizes historical completions and batches', () => {
  const { definition: def, view } = client();
  assert.equal(def.target, 'chat');
  assert.equal(view.options.key, def.kind);
  assert.equal(view.options.name, 'conversation.chat.node');
  project(def, 'derive-result-1', card.text);
  for (const stopReason of ['completed', 'aborted', 'error']) {
    const { text } = formatSubagentCompletionCard(run, { stopReason, output: body });
    project(def, 'derive-card-2', text, '追问 #2 核对');
    assert.equal(def.buildViewNode({ matches: [{ event: { type: 'command/done', data: { text }, seq: 3 } }] }).groupTree, 'turn');
  }
  const batch = formatBatchSummaryCard({ items: [{ ...run, status: 'completed', output: body }] });
  for (const title of ['✅ 批量并行', '⚠️ 批量并行', '📦 批量并行', batch.text]) {
    project(def, 'derive-card-3', title, '批次 abc 汇总');
  }
  for (const [commandId, args, text] of [
    ['other', '#2 核对', card.text],
    ['derive-card-4', '核对', '已启动并行子代理 #2'],
    ['derive-card-7', '启动', '✅ 并行 #2 已启动'],
    ['derive-card-5', '#2 自动切换轻装重试', '🔄 并行 #2 自动切换轻装重试'],
    ['derive-card-6', '队列转并发 (2 条)', '⚡ 已将主对话排队中的 2 条任务转为并行子代理'],
  ]) {
    assert.equal(def.match({ type: 'command/run', data: { commandId, args, name: 'ds' } }), null);
    assert.equal(def.match({ type: 'command/done', data: { commandId, text } }), null);
  }
});

test('result opens with clean Markdown, metadata, copy and disclosure controls', async () => {
  const fixture = client();
  const node = project(fixture.definition, 'derive-result-1', card.text);
  const tree = fixture.render(node);
  const [md] = elements(tree, 'MarkdownText');
  assert.equal(md.props.text, body);
  assert.equal(md.props.labels.code.copyLabel, '复制');
  const content = JSON.stringify(tree);
  for (const label of ['#2', '已完成', run.title, '用时 3 秒', 'DeepSeek 直接执行', 'Goal 跑到底']) assert.ok(content.includes(label), label);
  const button = (tree, label) => elements(tree, 'button').find(item => item.children.includes(label));
  await button(tree, '复制').props.onClick();
  assert.equal(fixture.copied(), body);
  button(tree, '收起').props.onClick();
  const closed = fixture.render(node);
  assert.equal(elements(closed, 'MarkdownText').length, 0);
  button(closed, '展开').props.onClick();
  assert.equal(elements(fixture.render(node), 'MarkdownText').length, 1);
  assert.ok(JSON.stringify(client({ markdown: false }).render(node)).includes('## 结论'));
});

test('modal renders assistant Markdown and initially collapses tools', () => {
  const toolCalls = Array.from({ length: 12 }, () => ({ name: 'ops_bash', summary: 'pwd' }));
  const transcript = { messages: [{ role: 'user', text: '任务' }, { role: 'assistant', toolCalls, text: body }] };
  const tree = client({ transcript }).render();
  assert.deepEqual(elements(tree, 'MarkdownText').map(item => item.props.text), [body]);
  const [details] = elements(tree, 'details');
  assert.ok(!details.props.open);
  assert.match(JSON.stringify(elements(details, 'summary')), /12 次工具调用/);
  assert.match(JSON.stringify(details), /ops_bash/);
});

test('subagent controls use the host theme throughout', () => {
  const subagents = source.slice(source.indexOf('const SUBAGENT_POLL_MS'), source.indexOf('function isSubagentGoalRoutingError'));
  assert.equal(subagents.match(/--dsw-alias-bg-layer-0|#18181b|#202024|#27272a/i)?.[0], undefined);
});
