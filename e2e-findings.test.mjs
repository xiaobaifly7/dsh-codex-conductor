import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { apply } from './index.mjs';
import { createAliases, handOver } from './handover.mjs';
import { createPurposeStore, buildWorkspaceOverview } from './purpose.mjs';
import { createIntentStore, createAutoResolveStore, buildSessionIntents, formatInheritedIntentsSection } from './intent.mjs';
import { deriveSession } from './derive.mjs';

const clientSource = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

function clientHost(handler = () => ({}), { window = {}, modules = {}, ...globals } = {}) {
  const slots = [], effects = [], timers = new Map();
  let index = 0, dirty = false, root, tree, definition, timerId = 0;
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
  vm.runInNewContext(clientSource, {
    ...globals,
    window: { ...window, __ModuleLoader__: { load: (value) => { definition = value; } } },
    AbortController,
    setTimeout: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => timers.delete(id),
    fetch: async (url, options) => {
      const reqPath = url.replace('/dsh-codex-conductor', '');
      const body = options?.body ? JSON.parse(options.body) : undefined;
      const result = await handler(reqPath, body, options?.signal);
      return { ok: !result?.error, status: result?.error ? 500 : 200, json: async () => result };
    },
  });
  const exports = definition.factory((name) => (name === 'react' ? react : modules[name] || { Button: 'button', Input: 'input', Checkbox: 'checkbox' }));
  function render() { index = 0; dirty = false; tree = root(); while (effects.length) effects.shift()(); }
  return {
    exports,
    mount(component, props = {}) { root = () => component(props); render(); },
    async flush() { for (let n = 0; n < 8; n++) { await new Promise(setImmediate); if (dirty) render(); } },
    get tree() { return tree; },
    dispose() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

function nodes(node) {
  if (node == null || node === false) return [];
  if (typeof node !== 'object') return [node];
  if (typeof node.type === 'function') return nodes(node.type({ ...node.props, children: node.children }));
  return [node, ...node.children.flatMap(nodes)];
}
const text = (node) => nodes(node).filter((n) => typeof n !== 'object').join(' ');

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }));
  return dir;
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'a.txt'), 'a-init\n');
  writeFileSync(path.join(dir, 'src', 'b.txt'), 'b-init\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return git;
}

function writeProjcache(dshHome, sessionId, rows, identity = {}) {
  const dir = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sessionId}.json`), JSON.stringify({
    version: 1,
    record: {
      identity: { id: sessionId, createdAt: Date.now() - 60_000, ...identity },
      rows,
    },
  }, null, 2));
}

function option(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

const okReport = () => ({
  schema_version: 2,
  summary: '修改已完成并通过核验。',
  criteria: [{ criterion: '修改文件', status: 'met', evidence: '已写入并提交' }],
  files_changed: ['src/a.txt'],
  deviations: [],
  unresolved: [],
  blockers: [],
});

function createPluginInstance({ config, stateJobs = new Map(), hooks = {} }) {
  const tools = {};
  const handlers = {};
  const infos = [];
  const warnings = [];
  let seq = stateJobs.size;
  const run = async (_cfg, argv, options = {}) => {
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const cwd = option(argv, '--cwd');
      const scope = [];
      for (let i = 0; i < argv.length; i++) if (argv[i] === '--scope') scope.push(argv[i + 1]);
      const job_id = `E2E-${++seq}`;
      const record = {
        job_id,
        status: 'running',
        execution_status: 'running',
        thread_id: `th-${job_id}`,
        cwd,
        sandbox: option(argv, '--sandbox') ?? 'workspace-write',
        scope,
        scope_paths: scope.map((s) => (path.isAbsolute(s) ? s : path.join(cwd, s))),
        log_dir: `/runner/jobs/${job_id}`,
        context: payload.context,
        prompt: payload.prompt,
        started_at: Date.now() / 1000,
        files_changed: [],
        write_paths: [],
      };
      if (hooks.onStart) {
        const override = await hooks.onStart({ argv, options, payload, record, stateJobs });
        if (override !== undefined) return override;
      }
      stateJobs.set(job_id, record);
      return { job_id, status: 'running' };
    }
    if (argv[0] === 'status') {
      const rec = stateJobs.get(argv[1]);
      return rec ? structuredClone(rec) : { status: 'failed', error_kind: 'unknown_job', job_id: argv[1] };
    }
    if (argv[0] === 'list') {
      if (hooks.onList) {
        const override = await hooks.onList({ argv, options, stateJobs });
        if (override !== undefined) return override;
      }
      let rows = [...stateJobs.values()];
      const st = option(argv, '--status');
      if (st) rows = rows.filter((r) => r.status === st);
      const owner = option(argv, '--owner');
      if (owner) {
        const owners = new Set([owner]);
        for (let i = 0; i < argv.length; i++) if (argv[i] === '--also-owner') owners.add(argv[i + 1]);
        rows = rows.filter((r) => owners.has(r.context?.owner));
      }
      return {
        jobs: rows.map((r) => ({
          ...structuredClone(r),
          context: {
            ...structuredClone(r.context),
            ...(r.context?.routing?.worktree_conv_branch ? { worktree_conv_branch: r.context.routing.worktree_conv_branch } : {}),
            ...(r.context?.routing?.worktree_lock_base ? { worktree_lock_base: r.context.routing.worktree_lock_base } : {}),
            ...(r.context?.routing?.worktree_job_id ? { worktree_job_id: r.context.routing.worktree_job_id } : {}),
            ...(r.context?.routing?.worktree_path ? { worktree_path: r.context.routing.worktree_path } : {}),
          },
        })),
        total: rows.length,
        offset: 0,
        next_offset: null,
        eof: true,
      };
    }
    if (argv[0] === 'repeat-guard') return { status: 'completed', standing: [] };
    if (argv[0] === 'verification-version') return { verification_version: 'v-commit-fixed' };
    if (argv[0] === 'cancel') return { status: 'cancelled' };
    if (argv[0] === 'review') return { verification_status: JSON.parse(options.stdin).status };
    if (argv[0] === 'products') return { status: 'completed', paths: [] };
    return { status: 'ok' };
  };
  const cleanups = [];
  const dispose = () => { while (cleanups.length) { try { cleanups.pop()(); } catch {} } };
  const ctx = {
    tools: { register: (t) => { tools[t.name] = t; }, get: (n) => tools[n], guard: () => () => {} },
    on: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
    get: () => undefined,
    logger: {
      info: (m) => infos.push(String(m)),
      warn: (m) => warnings.push(String(m)),
      error: (m) => warnings.push(String(m)),
    },
    effect: (fn) => { const stop = fn(); if (typeof stop === 'function') cleanups.push(stop); return stop; },
  };
  apply(ctx, {
    allowHostAccess: true,
    autoVerify: 'off',
    closeoutGuard: false,
    taskBriefGuard: 'off',
    dispatchConsistency: false,
    waitSeconds: 0,
    autoResume: { enabled: false },
    autoHandover: { mode: 'off' },
    plannerReads: 'open',
    ...config,
  }, run);
  return { tools, handlers, infos, warnings, stateJobs, dispose };
}

async function waitUntilCond(fn, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return false;
}

// ---------------------------------------------------------------------------
// F1: 总览里的“等你” — 对话级等待（如 goal.phase === 'blocked'）即使无 waiting_user 目的也计入项目“等你”并在卡片显示原因
// ---------------------------------------------------------------------------
test('F1: conversation-level waiting (goal.phase=blocked with queued I1 and no active questions) counts once in project summary and renders waiting reason on card', async (t) => {
  const root = makeTempDir(t, 'conductor-f1-');
  const repoDir = path.join(root, 'repo-pentest-sim');
  const stateDir = path.join(root, 'state');
  const dshHome = path.join(root, 'dsh-home');
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  const sidBlocked = 'session-d5eab5e4-0001-4000-8000-000000000001';
  const sidDedup = 'session-dedup111-0002-4000-8000-000000000002';

  // Realistic session-d5eab5e4 shape: has I1 (queued), goal.phase === 'blocked', NO active questions
  writeProjcache(dshHome, sidBlocked, {
    title: { ver: 1, seq: 10, val: '第五版收尾与合回主仓' },
    workingDirectory: { ver: 1, seq: 1, val: repoDir },
    subagent: { ver: 2, seq: 2, val: {} },
    turnBoundary: { ver: 1, seq: 12, val: { openTurnStartSeq: null } },
    userQuestions: { ver: 1, seq: 13, val: { questions: { active: [], settled: [] } } },
    goal: {
      ver: 1,
      seq: 14,
      val: {
        current: {
          goal: {
            id: 'goal-d5',
            phase: 'blocked',
            objective: '第五版收尾与合回主仓',
            blockedReason: { code: 'need_user_confirm', message: '请确认第五版收尾验收结果后再合回主仓' },
          },
        },
      },
    },
  }, { cwd: repoDir });

  // Second session in same project: BOTH conversation waiting AND intent I1 is waiting_user -> must NOT double count!
  writeProjcache(dshHome, sidDedup, {
    title: { ver: 1, seq: 10, val: '核对接口口径' },
    workingDirectory: { ver: 1, seq: 1, val: repoDir },
    subagent: { ver: 2, seq: 2, val: {} },
    turnBoundary: { ver: 1, seq: 12, val: { openTurnStartSeq: null } },
    userQuestions: {
      ver: 1,
      seq: 13,
      val: {
        questions: {
          active: [{
            id: 'q-1',
            questions: [{ header: '目的 1：确认接口字段', question: '目的 1：字段名用 snake_case 还是 camelCase？' }],
          }],
          settled: [],
        },
      },
    },
  }, { cwd: repoDir });

  const intentStore = createIntentStore(stateDir);
  intentStore.open(sidBlocked, {
    utterance: { u: 'u1', text: '给我列一下接下来建议目标', at: '2026-12-07T07:15:00.000Z' },
    quote: '接下来建议目标',
    tag: '接下来建议目标',
  });
  intentStore.open(sidDedup, {
    utterance: { u: 'u1', text: '把接口字段口径核对一下', at: '2026-12-07T07:20:00.000Z' },
    quote: '接口字段口径',
    tag: '接口字段口径',
  });

  const ctx = {
    get(name) {
      if (name === 'sessionQuery') {
        return {
          listSessions: async () => [
            { header: { id: sidBlocked, cwd: repoDir, createdAt: Date.now() - 30_000 } },
            { header: { id: sidDedup, cwd: repoDir, createdAt: Date.now() - 20_000 } },
          ],
        };
      }
      return undefined;
    },
  };

  const overview = await buildWorkspaceOverview({
    stateDirectory: stateDir,
    intentStore,
    ctx,
    dshHome,
  });

  assert.equal(overview.projects.length, 1);
  const proj = overview.projects[0];
  const convBlocked = proj.conversations.find((c) => c.session_id === sidBlocked);
  const convDedup = proj.conversations.find((c) => c.session_id === sidDedup);
  assert.ok(convBlocked, 'blocked session must appear in project');
  assert.equal(convBlocked.status, 'waiting');
  assert.equal(convBlocked.waiting_reason, '请确认第五版收尾验收结果后再合回主仓');
  assert.equal(convBlocked.intents.length, 1);
  assert.equal(convBlocked.intents[0].state, 'queued');
  assert.equal(convDedup.intents[0].state, 'waiting_user');

  // Project summary waiting_user must include sidBlocked (1) + sidDedup intent waiting_user (1) = 2 (no double count for sidDedup)
  assert.equal(proj.summary.waiting_user, 2, 'conversation-level waiting must be counted once in project summary without double-counting intent-level waiting_user');

  // Verify frontend ProjectOverviewContent and summarizeProjectCounts
  const host = clientHost();
  t.after(() => host.dispose());
  const recomputed = JSON.parse(JSON.stringify(host.exports.summarizeProjectCounts({ conversations: proj.conversations })));
  assert.equal(recomputed.waiting_user, 2, 'client summarizeProjectCounts fallback must match backend waiting_user count');

  host.mount(host.exports.ProjectOverviewContent, { data: overview, embedded: true });
  await host.flush();
  const rendered = text(host.tree);
  assert.ok(rendered.includes('等你 2'), `expected project pill "等你 2", got: ${rendered}`);
  const blockedCard = nodes(host.tree).find((n) => n.props?.['data-dcc-ov-conv'] === sidBlocked);
  assert.ok(blockedCard, 'blocked conversation card should render');
  const cardText = text(blockedCard);
  assert.ok(cardText.includes('接下来建议目标'), 'card must still show its intents');
  assert.ok(
    cardText.includes('请确认第五版收尾验收结果后再合回主仓'),
    `card with intents must still show conversation waiting_reason, got: ${cardText}`,
  );
});

// ---------------------------------------------------------------------------
// F2: 降级扫描清空总览 — rows.subagent.val={} 为普通会话，仅 val.identity 存在时才算子代理
// ---------------------------------------------------------------------------
test('F2: projcache fallback keeps ordinary sessions with rows.subagent.val={} and filters real subagents with val.identity', async (t) => {
  const root = makeTempDir(t, 'conductor-f2-');
  const repoDir = path.join(root, 'repo-fallback');
  const stateDir = path.join(root, 'state');
  const dshHome = path.join(root, 'dsh-home');
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  const normalSid = 'session-norm0001-4000-8000-000000000001';
  const subagentSid = 'session-suba0002-4000-8000-000000000002';

  writeProjcache(dshHome, normalSid, {
    title: { ver: 1, seq: 5, val: '普通对话应该保留' },
    workingDirectory: { ver: 1, seq: 1, val: repoDir },
    subagent: { ver: 2, seq: 2, val: {} },
  }, { cwd: repoDir });

  writeProjcache(dshHome, subagentSid, {
    title: { ver: 1, seq: 5, val: '真实子代理应该过滤' },
    workingDirectory: { ver: 1, seq: 1, val: repoDir },
    subagent: { ver: 2, seq: 2, val: { identity: { id: 'sub-child-1', parentSessionId: normalSid } } },
  }, { cwd: repoDir });

  // No sessionQuery (or returning empty array) forces projcacheDir fallback scan
  const overview = await buildWorkspaceOverview({
    stateDirectory: stateDir,
    ctx: { get: (name) => (name === 'sessionQuery' ? { listSessions: async () => [] } : undefined) },
    dshHome,
  });

  assert.equal(overview.projects.length, 1, 'fallback scan must not drop ordinary sessions with subagent.val={}');
  const ids = overview.projects[0].conversations.map((c) => c.session_id);
  assert.deepEqual(ids, [normalSid], 'ordinary session must be kept and subagent with val.identity must be filtered');
});

// ---------------------------------------------------------------------------
// F3: 交接兜底 — buildSessionIntents 抛错时首条消息仍含继承目的清单（状态未知），且 handover/derive 透传 autoResolveStore & activeGeminiWrites
// ---------------------------------------------------------------------------
test('F3: handOver includes inherited intents checklist with fallback "状态未知" even when buildSessionIntents throws, and forwards autoResolveStore/activeGeminiWrites', async (t) => {
  const root = makeTempDir(t, 'conductor-f3-');
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });

  const aliases = createAliases(stateDir);
  const intentStore = createIntentStore(stateDir);
  const from = 'session-from-f3';
  const to = 'session-to-f3';

  intentStore.open(from, {
    utterance: { u: 'u57', text: '全部帮我安装配置好啊，那之前怎么没有配置好？', at: '2026-12-07T08:00:00.000Z' },
    quote: '全部帮我安装配置好',
    tag: '安装配置',
  });
  const dropped = intentStore.open(from, {
    utterance: { u: 'u58', text: '旧功能不要做了', at: '2026-12-07T08:01:00.000Z' },
    quote: '旧功能不要做了',
    tag: '旧功能',
  });
  intentStore.drop(from, { intent_id: dropped.id, utterance: { u: 'u58', text: '旧功能不要做了', at: '2026-12-07T08:01:00.000Z' }, quote: '旧功能不要做了' });

  const delivered = [];
  const makeAgent = (id) => ({
    id,
    status: 'idle',
    session: { header: { id, cwd: root }, log: [] },
    inbox: { submit: async (msg) => { delivered.push(msg); return { ok: true }; } },
  });
  const agents = new Map([[from, makeAgent(from)], [to, makeAgent(to)]]);
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          resolveAgent: async (id) => ({ agent: agents.get(id) }),
          create: async () => ({ sessionId: to }),
          prompt: async (req) => { delivered.push(req); return {}; },
          rename: async () => ({ ok: true }),
        };
      }
      if (name === 'agents') return agents;
      if (name === 'goals') return { get: async () => null };
      return undefined;
    },
  };

  // Force buildSessionIntents to throw via mergeHealthStore.all() throwing
  const throwingMergeHealth = {
    all() {
      throw new Error('simulated mergeHealthStore failure');
    },
  };

  const res = await handOver(ctx, {
    aliases,
    intentStore,
    mergeHealthStore: throwingMergeHealth,
    directory: stateDir,
    sessionJobs: async () => [],
    pendingOf: () => ({ unverified: [], needsChanges: [], unreviewed: [], running: [] }),
    since: 0,
    deliverWaitMs: 50,
  }, { from, to, origin: 'panel', requestedAt: new Date().toISOString() });

  assert.equal(res.status, 'handed_over');
  assert.equal(res.steps.intents, 'inherited');
  assert.equal(delivered.length, 1);
  const briefText = delivered[0].content[0].text;
  assert.match(briefText, /## 继承的目的清单（未完成、未作废）/, 'handover brief must still include inherited intents section when buildSessionIntents throws');
  assert.ok(briefText.includes('I1｜安装配置'), `brief must include I1, got:\n${briefText}`);
  assert.ok(briefText.includes('全部帮我安装配置好'), 'brief must preserve verbatim quote');
  assert.ok(briefText.includes('状态：状态未知'), `brief must label unknown state as "状态未知", got:\n${briefText}`);
  assert.ok(!briefText.includes('I2｜旧功能'), 'dropped intent must not appear in fallback checklist');

  // Verify formatInheritedIntentsSection fallback label directly
  const formatted = formatInheritedIntentsSection([{ id: 'I9', tag: '无状态项', verbatim: [{ u: 'u1', quote: '原话内容' }] }]).join('\n');
  assert.ok(formatted.includes('状态：状态未知'), `formatInheritedIntentsSection must fall back to "状态未知", got:\n${formatted}`);

  // Verify activeGeminiWrites & autoResolveStore are forwarded in deriveSession and handOver
  const stateDir2 = path.join(root, 'state2');
  const arDir2 = path.join(root, 'ar-store-only');
  mkdirSync(stateDir2, { recursive: true });
  mkdirSync(arDir2, { recursive: true });
  const purposeStore2 = createPurposeStore(stateDir2);
  const intentStore2 = createIntentStore(stateDir2);
  const autoResolveStore2 = createAutoResolveStore(arDir2);
  const aliases2 = createAliases(stateDir2);
  const pSid = 'session-derive-parent-f3';
  const cSid = 'session-derive-child-f3';
  intentStore2.open(pSid, {
    utterance: { u: 'u1', text: '把长文档写完', at: '2026-12-07T08:10:00.000Z' },
    quote: '把长文档写完',
    tag: '长文档写完',
  });
  intentStore2.open(pSid, {
    utterance: { u: 'u2', text: '解决合并冲突', at: '2026-12-07T08:11:00.000Z' },
    quote: '解决合并冲突',
    tag: '解决合并冲突',
  });
  autoResolveStore2.beginAttempt({
    repo: root,
    convBranch: 'conv/parentf3',
    intentId: 'I2',
    conflictKey: 'ck-1',
    files: ['a.txt'],
    jobId: 'job-ar-1',
    sessionId: pSid,
  });

  const derivePrompts = [];
  const pAgent = { id: pSid, status: 'idle', session: { header: { id: pSid, cwd: root }, log: [] } };
  const deriveCtx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          create: async () => ({ sessionId: cSid }),
          prompt: async (req) => { derivePrompts.push(typeof req === 'string' ? req : (req?.content?.[0]?.text ?? '')); return {}; },
          rename: async () => ({ ok: true }),
          resolveAgent: async () => ({ agent: pAgent }),
        };
      }
      return undefined;
    },
  };
  const deriveRes = await deriveSession({
    ctx: deriveCtx,
    from: pSid,
    parentAgent: pAgent,
    args: { purpose: '并行推进新目的', task: '新任务', context: '背景说明', base: 'main' },
    stateDirectory: stateDir2,
    purposeStore: purposeStore2,
    intentStore: intentStore2,
    autoResolveStore: autoResolveStore2,
    activeGeminiWrites: [{ id: 'gw-1', session: pSid, intent_id: 'I1', output: path.join(root, 'doc.md'), started_at: new Date().toISOString() }],
    aliases: aliases2,
  });
  assert.equal(deriveRes.status, 'ok');
  assert.equal(derivePrompts.length, 1);
  assert.ok(derivePrompts[0].includes('I1｜长文档写完') && derivePrompts[0].includes('状态：执行中'), 'deriveSession must forward activeGeminiWrites to buildSessionIntents');
  assert.ok(derivePrompts[0].includes('I2｜解决合并冲突') && derivePrompts[0].includes('自动解冲突第 1 次'), 'deriveSession must forward autoResolveStore to buildSessionIntents');
});

// ---------------------------------------------------------------------------
// F4: 跨实例槽位 — 共享仓库的实例 B 绝不登记/收缩/删除实例 A 的 _j/* 槽位；实例 A 自己的孤儿槽位仍能正常恢复/回收
// ---------------------------------------------------------------------------
test('F4: cross-instance isolation keeps instance A slots untouched by instance B past IDLE_SHRINK_AGE_MS while instance A still recovers its own orphan slots', async (t) => {
  const base = makeTempDir(t, 'conductor-f4-');
  const repo = path.join(base, 'shared-repo');
  const wtRoot = path.join(base, 'wt-root');
  const stateDirA = path.join(base, 'state-desktop');
  const stateDirB = path.join(base, 'state-headless');
  const git = initGitRepo(repo);
  mkdirSync(stateDirA, { recursive: true });
  mkdirSync(stateDirB, { recursive: true });

  const stateJobs = new Map();
  const callerA = { agent: { id: 'session-desktop1-0', session: { header: { cwd: repo }, log: [] } } };
  const callerB = { agent: { id: 'session-headles2-0', session: { header: { cwd: repo }, log: [] } } };
  const acceptance = ['修改目标文件'];

  // 1. Instance A (desktop) creates and completes 2 parallel slots (_j/1 and _j/2) so both become idle.
  const instA = createPluginInstance({
    config: { stateDir: stateDirA, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 6 } },
    stateJobs,
  });
  t.after(() => instA.dispose());

  const r1 = await instA.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, callerA);
  const r2 = await instA.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, callerA);
  const j1 = stateJobs.get(r1.job_id);
  const j2 = stateJobs.get(r2.job_id);
  assert.ok(j1 && j2 && j1.cwd !== j2.cwd, 'instance A should acquire two distinct _j/* slots');

  // Complete both jobs in A so _j/1 and _j/2 are clean & idle
  writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'from-A-1\n');
  execFileSync('git', ['add', '-A'], { cwd: j1.cwd, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'A1'], { cwd: j1.cwd, windowsHide: true });
  j1.status = 'completed'; j1.execution_status = 'completed';
  j1.worktree_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: j1.cwd, encoding: 'utf8', windowsHide: true }).trim();
  j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = okReport();

  writeFileSync(path.join(j2.cwd, 'src', 'b.txt'), 'from-A-2\n');
  execFileSync('git', ['add', '-A'], { cwd: j2.cwd, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'A2'], { cwd: j2.cwd, windowsHide: true });
  j2.status = 'completed'; j2.execution_status = 'completed';
  j2.worktree_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: j2.cwd, encoding: 'utf8', windowsHide: true }).trim();
  j2.files_changed = [{ path: 'src/b.txt' }]; j2.structured = okReport();

  await instA.tools.codex_status.execute({ job_id: j1.job_id }, callerA);
  await instA.tools.codex_status.execute({ job_id: j2.job_id }, callerA);

  const slotFileA = path.join(stateDirA, 'job-worktrees.json');
  const slotFileB = path.join(stateDirB, 'job-worktrees.json');
  const slotsABefore = JSON.parse(readFileSync(slotFileA, 'utf8')).slots;
  const slotA1 = Object.values(slotsABefore).find((s) => s.slot_id === '_j/1');
  const slotA2 = Object.values(slotsABefore).find((s) => s.slot_id === '_j/2');
  assert.equal(slotA1?.status, 'idle');
  assert.equal(slotA2?.status, 'idle');
  assert.ok(existsSync(slotA1.path) && existsSync(slotA2.path), 'both A slots must exist on disk');

  // Remove owner marker from _j/2 if present to also test legacy unmarked slot protection!
  const legacyMarker2 = path.join(path.dirname(slotA2.path), '.dcc-owner-2.json');
  if (existsSync(legacyMarker2)) rmSync(legacyMarker2, { force: true });

  // 2. Instance B (headless) starts sharing the exact same repo & wtRoot, with maxJobPool: 0 so any wrongly registered idle slot past IDLE_SHRINK_AGE_MS gets deleted!
  const realDateNow = Date.now;
  let fakeOffsetMs = 0;
  Date.now = () => realDateNow() + fakeOffsetMs;
  t.after(() => { Date.now = realDateNow; });

  const instB = createPluginInstance({
    config: { stateDir: stateDirB, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 0 } },
    stateJobs,
  });
  t.after(() => instB.dispose());

  // Give startup reconcileJobSlots({ includeOrphans: true }) time to finish
  await new Promise((resolve) => setTimeout(resolve, 600));

  // Advance clock by 31 minutes (> IDLE_SHRINK_AGE_MS = 30m) and run a job in Instance B + codex_worktree(status) to trigger reconcileJobSlots + shrinkIdlePool
  fakeOffsetMs = 31 * 60_000;
  const rB = await instB.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, callerB);
  const jB = stateJobs.get(rB.job_id);
  jB.status = 'cancelled'; jB.execution_status = 'cancelled';
  await instB.tools.codex_status.execute({ job_id: jB.job_id }, callerB);
  await instB.tools.codex_worktree.execute({ action: 'status' }, callerB);

  // Assert Instance B NEVER registered Instance A's _j/1 or _j/2, and NEVER deleted them!
  const slotsBAfter = existsSync(slotFileB) ? JSON.parse(readFileSync(slotFileB, 'utf8')).slots : {};
  const bSlotIds = Object.values(slotsBAfter).map((s) => s.slot_id);
  assert.ok(!bSlotIds.includes('_j/1'), `instance B must NOT register instance A's _j/1, got B slots: ${JSON.stringify(bSlotIds)}`);
  assert.ok(!bSlotIds.includes('_j/2'), `instance B must NOT register instance A's legacy unmarked _j/2, got B slots: ${JSON.stringify(bSlotIds)}`);
  assert.ok(existsSync(slotA1.path), 'instance A slot _j/1 must remain untouched on disk after instance B runs past IDLE_SHRINK_AGE_MS');
  assert.ok(existsSync(slotA2.path), 'instance A legacy slot _j/2 must remain untouched on disk after instance B runs past IDLE_SHRINK_AGE_MS');
  assert.deepEqual(JSON.parse(readFileSync(slotFileA, 'utf8')).slots, slotsABefore, 'instance A job-worktrees.json must remain unchanged');

  // 3. Instance A simulates crash losing _j/1 from its own job-worktrees.json -> restarting Instance A MUST still recover/recycle its own orphan _j/1!
  const crashedData = JSON.parse(readFileSync(slotFileA, 'utf8'));
  for (const key of Object.keys(crashedData.slots)) {
    if (crashedData.slots[key].slot_id === '_j/1') delete crashedData.slots[key];
  }
  writeFileSync(slotFileA, JSON.stringify(crashedData, null, 2));

  const instARestart = createPluginInstance({
    config: { stateDir: stateDirA, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 6 } },
    stateJobs,
  });
  t.after(() => instARestart.dispose());

  const recoveredOwnOrphan = await waitUntilCond(() => {
    try {
      const s = Object.values(JSON.parse(readFileSync(slotFileA, 'utf8')).slots).find((x) => x.slot_id === '_j/1');
      return s?.status === 'idle';
    } catch { return false; }
  }, 6_000);
  assert.ok(recoveredOwnOrphan, 'instance A must still recover its own orphan _j/1 after crash');
  // Sanity check repo git worktree list still clean
  assert.ok(git('worktree', 'list').includes(path.basename(slotA1.path)));
});

// ---------------------------------------------------------------------------
// F5: 等旧分支合并的目的一直显示“排队” -> state 保持 queued，state_label 显示“排队（等旧分支合并）”且带 reason（不每次刷新跑 git）
// ---------------------------------------------------------------------------
test('F5: zero-job queued intent shows "排队（等旧分支合并）" and reason when legacy conv branch is pending (no git on refresh), keeping state="queued"', async (t) => {
  const root = makeTempDir(t, 'conductor-f5-');
  const repo = path.join(root, 'repo-legacy');
  const wtRoot = path.join(root, 'wt-root');
  const stateDir = path.join(root, 'state');
  const git = initGitRepo(repo);
  mkdirSync(stateDir, { recursive: true });

  // Part A: Pure state-file check via buildSessionIntents (zero git calls for legacy conv)
  const sid1 = 'session-61fac1b9-0001-4000-8000-000000000001';
  const intentStore1 = createIntentStore(stateDir);
  intentStore1.open(sid1, {
    utterance: { u: 'u1', text: '把接口改成新协议', at: '2026-12-07T09:00:00.000Z' },
    quote: '把接口改成新协议',
    tag: '改新协议',
  });
  intentStore1.open(sid1, {
    utterance: { u: 'u2', text: '顺便跑一遍单测', at: '2026-12-07T09:01:00.000Z' },
    quote: '跑一遍单测',
    tag: '跑单测',
  });

  // Record an open conv branch and a blocking legacy slot (intent_branch: null, status: 'in_use')
  const convBranch = 'conv/61fac1b9';
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sid1}::${repo.toLowerCase()}`]: {
      status: 'open',
      repo,
      branch: convBranch,
      base_branch: 'main',
      path: path.join(wtRoot, 'conv-wt'),
    },
  }, null, 2));
  writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify({
    slots: {
      [`${repo.toLowerCase()}::_j/1`]: {
        slot_id: '_j/1',
        repo,
        conv_branch: convBranch,
        intent_branch: null,
        status: 'in_use',
        session_owner: sid1,
      },
    },
  }, null, 2));

  // I2 has an active running job, while I1 has 0 jobs
  const runningJobI2 = {
    job_id: 'job-i2-run',
    status: 'running',
    execution_status: 'running',
    context: { owner: sid1, write: true, intent_id: 'I2', routing: { intent_id: 'I2', worktree_repo: repo } },
  };
  let branchAheadChecks = 0;
  const snapPending = await buildSessionIntents({
    sessionId: sid1,
    stateDirectory: stateDir,
    intentStore: intentStore1,
    jobs: [runningJobI2],
    intentBranchAheadFn: async () => { branchAheadChecks += 1; return { exists: false, ahead: 0 }; },
  });
  const i1 = snapPending.intents.find((x) => x.id === 'I1');
  const i2 = snapPending.intents.find((x) => x.id === 'I2');
  assert.equal(i1.state, 'queued', 'state machine value must remain "queued"');
  assert.equal(i1.state_label, '排队（等旧分支合并）');
  assert.ok(i1.reason && i1.reason.includes(convBranch), `reason should mention pending legacy branch ${convBranch}, got: ${i1.reason}`);
  assert.equal(i2.state, 'running', 'intent with existing jobs must keep its own running state');
  assert.equal(branchAheadChecks, 2, 'only normal intentBranchAhead checks run, no extra legacy git call');

  // Verify client.js overviewStateLabel & intentStateLabel both preserve "排队（等旧分支合并）"
  const host = clientHost();
  t.after(() => host.dispose());
  assert.equal(host.exports.intentStateLabel(i1), '排队（等旧分支合并）');
  assert.equal(host.exports.overviewStateLabel(i1), '排队（等旧分支合并）');

  // Once legacy slot clears and conv branch is merged, label returns to plain "排队"
  writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify({ slots: {} }, null, 2));
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sid1}::${repo.toLowerCase()}`]: {
      status: 'open',
      repo,
      branch: convBranch,
      base_branch: 'main',
      path: path.join(wtRoot, 'conv-wt'),
      last_merge: { status: 'merged', at: new Date().toISOString() },
    },
  }, null, 2));
  const snapCleared = await buildSessionIntents({
    sessionId: sid1,
    stateDirectory: stateDir,
    intentStore: intentStore1,
    jobs: [runningJobI2],
    intentBranchAheadFn: async () => ({ exists: false, ahead: 0 }),
  });
  const i1Cleared = snapCleared.intents.find((x) => x.id === 'I1');
  assert.equal(i1Cleared.state, 'queued');
  assert.equal(i1Cleared.state_label, '排队');
  assert.equal(i1Cleared.reason, undefined);

  // Part B: End-to-end S8 cache path via apply() — pre-existing unmerged commit on conv/s8legacy
  const stateDirS8 = path.join(root, 'state-s8');
  mkdirSync(stateDirS8, { recursive: true });
  const sidS8 = 'session-s8legacy-0001';
  const convS8 = 'conv/s8legacy';
  const convWtPath = path.join(wtRoot, 's8-conv');
  mkdirSync(wtRoot, { recursive: true });
  git('worktree', 'add', '-b', convS8, convWtPath, 'main');
  writeFileSync(path.join(convWtPath, 'legacy_seed.txt'), 'unmerged legacy commit\n');
  execFileSync('git', ['add', '-A'], { cwd: convWtPath, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'legacy commit ahead of main'], { cwd: convWtPath, windowsHide: true });

  writeFileSync(path.join(stateDirS8, 'session-worktrees.json'), JSON.stringify({
    [`${sidS8}::${repo.toLowerCase()}`]: {
      status: 'open',
      repo,
      branch: convS8,
      base_branch: 'main',
      path: convWtPath,
    },
  }, null, 2));

  const s8Log = [{
    type: 'user/message',
    time: Date.now(),
    data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '把 src/a.txt 更新一下' }] },
  }];
  const callerS8 = { agent: { id: sidS8, session: { header: { id: sidS8, cwd: repo }, log: s8Log } } };
  const instS8 = createPluginInstance({
    config: { stateDir: stateDirS8, workspaces: [root], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true } },
  });
  t.after(() => instS8.dispose());

  await instS8.tools.codex_intent.execute({ action: 'open', quote: '把 src/a.txt 更新一下', tag: 'a.txt更新' }, callerS8);
  await assert.rejects(
    () => instS8.tools.codex_run.execute({
      task: `编辑 ${path.join(repo, 'src', 'a.txt')}`,
      acceptance: ['更新完成'],
      write: true,
      intent_id: 'I1',
      scope: ['src/a.txt'],
    }, callerS8),
    /旧分支.*还有未合并改动/,
  );

  // Immediately listing intents uses cached findPendingLegacyConvs result without re-running git
  const listed = await instS8.tools.codex_intent.execute({ action: 'list' }, callerS8);
  const s8I1 = listed.intents.find((x) => x.id === 'I1');
  assert.equal(s8I1.state, 'queued');
  assert.equal(s8I1.state_label, '排队（等旧分支合并）');
  assert.ok(s8I1.reason && s8I1.reason.includes(convS8));
});
