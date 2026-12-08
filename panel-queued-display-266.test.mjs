// 0.9.266 交接排队在面板上的两处文案：最近结果（handover.result.status === 'queued'）和排队列表（handover.queued）。
// 面板 POST /handover/request 写出 origin: 'panel' 的请求文件并返回 submitted，已由 panel.test.mjs 的
// 'panel hand-over posts a request file with origin panel, ...' 覆盖；该路由不看回合是否在跑，排队由 handover-queue-266.test.mjs 覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

// 最小 hook 宿主：只挂载 Panel、跑 effect、按 handler 回 fetch，写法同 client-panel.test.mjs。
function mountPanel(handover) {
  const slots = [], effects = [];
  let index = 0, dirty = false, tree, definition;
  const react = {
    Component: class { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const i = index++;
      slots[i] ??= { value: initial };
      return [slots[i].value, (value) => { slots[i].value = typeof value === 'function' ? value(slots[i].value) : value; dirty = true; }];
    },
    useRef(current) { const i = index++; slots[i] ??= { current }; return slots[i]; },
    useEffect(fn, deps) {
      const i = index++, prior = slots[i];
      if (!prior || deps.some((v, n) => v !== prior.deps[n])) {
        slots[i] = { deps, cleanup: prior?.cleanup };
        effects.push(() => { slots[i].cleanup?.(); slots[i].cleanup = fn(); });
      }
    },
  };
  const status = { settings: {}, runtime: { state: 'synchronized', active_tasks: 0, active_sessions: 0, can_reload: true, pending_settings: null },
    handover: { mode: 'confirm', suggestions: [], prompts: [], links: [], recent: [], ...handover } };
  const reply = (path) => path === '/status' ? structuredClone(status) : path === '/settings' ? {} : path === '/prompt' ? { text: '' }
    : path === '/attention' ? { total: 0 } : path.startsWith('/jobs') ? { total: 0, jobs: [] } : path === '/gemini' ? { entries: [] } : {};
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (value) => { definition = value; } } }, AbortController,
    setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (url) => { const result = reply(url.replace('/dsh-codex-conductor', '')); return { ok: true, status: 200, json: async () => result }; },
  });
  const { Panel } = definition.factory((name) => name === 'react' ? react : { Button: 'button', Input: 'input', Checkbox: 'checkbox' });
  const render = () => { index = 0; dirty = false; tree = Panel({}); while (effects.length) effects.shift()(); };
  render();
  return {
    async flush() { for (let n = 0; n < 12; n++) { await new Promise(setImmediate); if (dirty) render(); } },
    section() { return nodes(tree).find((node) => node.type === 'section' && node.props['aria-label'] === '会话交接'); },
    dispose() { for (const slot of slots) slot?.cleanup?.(); },
  };
}
function nodes(node) {
  if (node == null || node === false) return [];
  if (typeof node !== 'object') return [node];
  if (typeof node.type === 'function') return nodes(node.type({ ...node.props, children: node.children }));
  return [node, ...node.children.flatMap(nodes)];
}
const text = (node) => nodes(node).filter((n) => typeof n !== 'object').join('');

async function section(t, handover) {
  const host = mountPanel(handover); t.after(() => host.dispose());
  await host.flush();
  const found = host.section();
  assert.ok(found, '会话交接区块已渲染');
  return found;
}

test('a queued hand-over result reads "已排队" with origin, and the stop-cancels hint', async (t) => {
  const s = await section(t, { result: { status: 'queued', from: 'session-A', origin: 'panel' } });
  assert.ok(text(s).includes('最近结果：已排队：session-A 当前回复结束后自动交接，来自面板。期间点停止会取消这次交接。'), text(s));
  assert.ok(!text(s).includes('不重复排队'));
});

test('a repeated queued hand-over result adds the "不重复排队" suffix', async (t) => {
  const s = await section(t, { result: { status: 'queued', from: 'session-A', origin: 'panel', alreadyQueued: true } });
  assert.ok(text(s).includes('最近结果：已排队：session-A 当前回复结束后自动交接（已在排队，不重复排队），来自面板。'), text(s));
});

test('/status handover.queued lists the queued sessions, and nothing shows when it is empty or missing', async (t) => {
  const listed = (s) => nodes(s).find((node) => node.props?.['aria-label'] === '排队中的交接');
  const one = await section(t, { queued: [{ sessionId: 'session-A' }, { sessionId: 'session-B' }] });
  assert.equal(text(listed(one)), '已排队：session-A、session-B，当前回复结束后自动交接。');
  for (const queued of [[], undefined]) {
    const none = await section(t, { queued });
    assert.equal(listed(none), undefined);
    assert.ok(!text(none).includes('已排队'), '空排队不显示');
  }
});
