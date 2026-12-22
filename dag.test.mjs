import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const rootTmp = mkdtempSync(path.join(tmpdir(), 'conductor-dag-test-'));
after(() => {
  assert.equal(path.dirname(rootTmp), path.resolve(tmpdir()));
  rmSync(rootTmp, { recursive: true, force: true });
});

const { apply } = await import('./index.mjs');
const {
  validateDagSubmit, createDagRecord, createDagStore, isVerifyJobCleanPass,
  applyExecutionSettled, applyVerificationSettled, applyReviewRecorded,
  formatDagCompactProgress, getDescendants, DISPATCH_GRACE_MS,
} = await import('./dag.mjs');
const { createAliases, writeJsonAtomic } = await import('./handover.mjs');

const acceptance = ['完成目标任务并给出出处', '核对输出内容无误'];

function makeReport(criteria = acceptance, overrides = {}) {
  return {
    summary: '已完成任务并核对结果',
    criteria: criteria.map(criterion => ({ criterion, status: 'met', evidence: 'src/app.mjs:10 实测通过' })),
    files_changed: ['src/app.mjs'],
    deviations: [],
    unresolved: [],
    blockers: [],
    ...overrides,
  };
}

function makeAgent(id = 'dag-session', { cwd = '/work/project', log = [] } = {}) {
  return { id, session: { header: { cwd }, log } };
}

function makeJobsService() {
  const map = new Map();
  let nextId = 1;
  return {
    start({ owner, kind, label, run }) {
      const id = `bg-${nextId++}`;
      const record = { id, owner, kind, label, status: 'running', progress: '', result: '', logs: [] };
      const handle = {
        updateProgress(p) { record.progress = p; },
        append(text) { record.logs.push(text); },
      };
      const controller = run(handle);
      record.controller = controller;
      record.done = Promise.resolve(controller.done).then(res => {
        record.status = res?.status ?? 'completed';
        record.result = res?.result ?? '';
        record.detail = res?.detail ?? '';
        return res;
      });
      map.set(id, record);
      return id;
    },
    list(owner) {
      return [...map.values()].filter(j => !owner || j.owner === owner);
    },
    read(id) { return map.get(id); },
    async wait(id, timeoutMs = 50) {
      const rec = map.get(id);
      if (!rec) return undefined;
      if (rec.status !== 'running') return rec;
      await Promise.race([
        rec.done,
        new Promise(r => setTimeout(r, Math.min(timeoutMs, 20))),
      ]);
      return rec;
    },
    async waitAll() {
      await Promise.all([...map.values()].map(r => r.done));
    },
  };
}

function runnerListProjection(j, { includeDagFields = true } = {}) {
  const routing = j.context?.routing ?? {};
  const whitelist = [
    'speculative_on', 'concurrent_with', 'worktree_conv_branch', 'worktree_intent_branch', 'worktree_lock_base',
    'worktree_job_id', 'worktree_path', 'worktree_branch', 'worktree_repo', 'worktree_base', 'worktree_lock_all',
    'verification_base', 'worktree_trusted_merge_refs',
    'worktree_verify_owner', 'worktree_verify_slot', 'intent_id',
    'auto_resolve', 'auto_resolve_conflict_key', 'auto_resolve_kind', 'auto_resolve_attempt',
    'auto_resolve_target_branch', 'auto_resolve_source_job_id', 'auto_resolve_source_slot_id',
    'auto_resolve_source_commit',
    ...(includeDagFields ? ['dag_id', 'dag_node_id', 'dag_dispatch_token'] : []),
  ];
  const ctx = j.context ? {
    owner: j.context.owner,
    ...(Object.hasOwn(j.context, 'write') ? { write: j.context.write } : {}),
    task: String(j.context.task ?? '').trim().split('\n')[0].slice(0, 160),
    ...(j.context.verification_of ? { verification_of: j.context.verification_of } : {}),
    ...(j.context.fallback_of ? { fallback_of: j.context.fallback_of } : {}),
    ...Object.fromEntries(whitelist.filter(k => routing[k]).map(k => [k, routing[k]])),
  } : null;
  const { context: _drop, structured: _dropS, report: _dropR, ...rest } = j;
  return { ...rest, context: ctx };
}

function makeHarness({
  stateDir,
  config = {},
  running = true,
  agents = null,
  listProjection = null,
  onStart = null,
  onList = null,
  onStatus = null,
  onCancel = null,
  onReview = null,
  preSeedJobs = null,
} = {}) {
  const dir = stateDir ?? mkdtempSync(path.join(rootTmp, 'state-'));
  const tools = {};
  const handlers = {};
  const effects = [];
  const starts = [];
  const reviews = [];
  const cancels = [];
  let seq = 0;
  const startedJobs = new Map();
  if (preSeedJobs) {
    for (const j of preSeedJobs) startedJobs.set(j.job_id, structuredClone(j));
  }
  const finishWaiters = new Map();
  const jobsService = makeJobsService();
  const agentMap = new Map();
  for (const ag of agents ?? [makeAgent('dag-session')]) agentMap.set(ag.id, ag);

  const run = async (_config, argv, options = {}) => {
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const jobId = `JOB-${++seq}`;
      const scopes = [];
      for (let i = 0; i < argv.length - 1; i++) {
        if (argv[i] === '--scope') scopes.push(argv[i + 1]);
      }
      const cwd = argv.includes('--cwd') ? argv[argv.indexOf('--cwd') + 1] : '/work/project';
      const engine = argv.includes('--engine') ? argv[argv.indexOf('--engine') + 1] : 'codex';
      const nowSec = Math.floor(Date.now() / 1000) + seq;
      const isVerify = Boolean(payload.context?.verification_of);
      const defaultFile = scopes[0] ?? 'src/app.mjs';
      const baseRecord = {
        job_id: jobId,
        status: running ? 'running' : 'completed',
        execution_status: running ? 'running' : 'completed',
        report_status: running ? undefined : 'valid',
        verification_status: 'unreviewed',
        started_at: nowSec,
        finished_at: running ? undefined : nowSec + 1,
        engine,
        cwd,
        sandbox: argv.includes('--sandbox') ? argv[argv.indexOf('--sandbox') + 1] : 'read-only',
        log_dir: `/runner/jobs/${jobId}`,
        context: payload.context,
        scope: scopes,
        scope_paths: scopes.map(s => path.posix.resolve(cwd, s)),
        structured: running ? undefined : makeReport(payload.context.acceptance, { files_changed: isVerify || !payload.context.write ? [] : [defaultFile] }),
        files_changed: isVerify ? [] : (payload.context.write ? [{ path: defaultFile, change: 'modified' }] : []),
      };
      const override = onStart ? await onStart(jobId, payload, argv, baseRecord) : null;
      const record = { ...baseRecord, ...(override ?? {}) };
      starts.push({ jobId, argv, payload, record });
      startedJobs.set(jobId, record);
      return structuredClone(record);
    }
    if (argv[0] === 'status') {
      const id = argv[1];
      if (onStatus) {
        const custom = await onStatus(id, argv, startedJobs);
        if (custom !== undefined) return structuredClone(custom);
      }
      const rec = startedJobs.get(id);
      if (rec) {
        if (rec.status === 'running' && argv.includes('--wait') && argv[argv.indexOf('--wait') + 1] !== '0') {
          return new Promise(resolve => {
            finishWaiters.set(id, (final) => {
              const nowSec = Math.floor(Date.now() / 1000) + 10;
              const isVerify = Boolean(rec.context?.verification_of);
              const changedPath = rec.scope?.[0] ?? 'src/app.mjs';
              const done = {
                ...rec,
                status: 'completed',
                execution_status: 'completed',
                report_status: 'valid',
                finished_at: nowSec,
                structured: makeReport(rec.context.acceptance, { files_changed: isVerify || !rec.context?.write ? [] : [changedPath] }),
                files_changed: isVerify ? [] : (rec.context?.write ? [{ path: changedPath, change: 'modified' }] : []),
                ...final,
              };
              startedJobs.set(id, done);
              resolve(structuredClone(done));
            });
          });
        }
        return structuredClone(rec);
      }
      return { error_kind: 'unknown_job', error: `unknown job ${id}` };
    }
    if (argv[0] === 'list') {
      if (onList) {
        const custom = await onList(argv, startedJobs);
        if (custom !== undefined) return structuredClone(custom);
      }
      let list = [...startedJobs.values()];
      if (argv.includes('--status')) {
        const want = argv[argv.indexOf('--status') + 1];
        list = list.filter(j => (j.execution_status ?? j.status) === want);
      }
      if (argv.includes('--parent-job')) {
        const pid = argv[argv.indexOf('--parent-job') + 1];
        list = list.filter(j => j.context?.continuation?.parent_job_id === pid || j.parent_job_id === pid);
      }
      if (argv.includes('--verification-of')) {
        const vid = argv[argv.indexOf('--verification-of') + 1];
        list = list.filter(j => j.context?.verification_of === vid);
      }
      const mapped = list.map(j => {
        const cloned = structuredClone(j);
        return listProjection ? runnerListProjection(cloned, listProjection) : cloned;
      });
      return { jobs: mapped, total: mapped.length };
    }
    if (argv[0] === 'cancel') {
      const id = argv[1];
      cancels.push(id);
      if (onCancel) return structuredClone(await onCancel(id, startedJobs));
      const rec = startedJobs.get(id);
      if (rec) {
        rec.status = 'cancelled';
        rec.execution_status = 'cancelled';
        const fn = finishWaiters.get(id);
        if (fn) { finishWaiters.delete(id); fn({ status: 'cancelled', execution_status: 'cancelled' }); }
        return structuredClone(rec);
      }
      return { job_id: id, status: 'cancelled', execution_status: 'cancelled' };
    }
    if (argv[0] === 'review') {
      const id = argv[1];
      const payload = JSON.parse(options.stdin);
      reviews.push({ id, payload });
      if (onReview) return structuredClone(await onReview(id, payload, startedJobs));
      const rec = startedJobs.get(id) ?? { job_id: id, status: 'completed', execution_status: 'completed' };
      rec.verification_status = payload.status;
      rec.verification = { ...payload, time: Date.now() / 1000 };
      startedJobs.set(id, rec);
      return structuredClone(rec);
    }
    if (argv[0] === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    if (argv[0] === 'record-risk-skip') return { status: 'recorded', job_id: argv[1], risk_tier_skipped: true };
    if (argv[0] === 'products') return { status: 'completed', owner: argv[2], paths: [] };
    if (argv[0] === 'summary') return { groups: [], usage_total: {} };
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };

  const ctx = {
    tools: {
      register(tool) { tools[tool.name] = tool; },
      guard() {},
      get(name) { return tools[name]; },
    },
    logger: { warn() {}, info() {} },
    on(name, handler) {
      handlers[name] ??= [];
      handlers[name].push(handler);
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
    },
    get(key) {
      if (key === 'jobs') return jobsService;
      if (key === 'agents') {
        return {
          get(id) { return agentMap.get(id); },
          list() { return [...agentMap.values()]; },
        };
      }
      return undefined;
    },
  };

  apply(ctx, {
    stateDir: dir,
    workspaces: ['/work'],
    allowHostAccess: true,
    autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 },
    waitSeconds: 0,
    model: 'test-model',
    effort: 'high',
    dagDispatch: { enabled: true, maxNodes: 32, maxConcurrency: 4, reconcileIntervalSeconds: 0, queueOverlappingWrites: false },
    ...config,
  }, run);

  const dispose = () => {
    for (const fn of effects.splice(0)) fn();
    for (const [id, fn] of finishWaiters.entries()) {
      finishWaiters.delete(id);
      try { fn({ status: 'cancelled', execution_status: 'cancelled' }); } catch {}
    }
  };

  async function waitForWatcher(jobId, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!finishWaiters.has(jobId)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for watcher on ${jobId}`);
      await new Promise(r => setTimeout(r, 10));
    }
  }

  async function finishJob(jobId, overrides = {}) {
    await waitForWatcher(jobId);
    const fn = finishWaiters.get(jobId);
    finishWaiters.delete(jobId);
    const bg = jobsService.list().find(j => j.label?.startsWith(`Codex ${jobId}`));
    fn(overrides);
    if (bg?.done) await bg.done;
    // Let any chained microtasks/locks settle
    await new Promise(r => setTimeout(r, 25));
  }

  async function emitAgentCreated(agent) {
    agentMap.set(agent.id, agent);
    for (const h of handlers['agent/created'] ?? []) await h({ agent });
    await new Promise(r => setTimeout(r, 40));
  }

  return {
    stateDir: dir,
    tools,
    handlers,
    starts,
    reviews,
    cancels,
    startedJobs,
    agentMap,
    jobsService,
    finishJob,
    waitForWatcher,
    emitAgentCreated,
    dispose,
  };
}

function walkSchema(node, cb, loc = '$') {
  if (!node || typeof node !== 'object') return;
  cb(node, loc);
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object') walkSchema(v, cb, `${loc}.${k}`);
  }
}

// ============================================================================
// 基础功能：默认关闭、DeepSeek strict Schema、graphlib 环检测与拓扑排序
// ============================================================================

test('cfg.dagDispatch.enabled defaults to false and registers no codex_dag tool or dags dir', () => {
  const h = makeHarness({ config: { dagDispatch: undefined } });
  try {
    assert.equal(h.tools.codex_dag, undefined);
    assert.equal(existsSync(path.join(h.stateDir, 'dags')), false);
  } finally {
    h.dispose();
  }
});

test('codex_dag schema obeys DeepSeek strict rules: zero minItems/maxItems anywhere and additionalProperties=false', () => {
  const h = makeHarness();
  try {
    const schema = h.tools.codex_dag.parameters;
    assert.ok(schema);
    const forbidden = [];
    walkSchema(schema, (obj, loc) => {
      if (Object.hasOwn(obj, 'minItems')) forbidden.push(`${loc}.minItems`);
      if (Object.hasOwn(obj, 'maxItems')) forbidden.push(`${loc}.maxItems`);
      if (obj.type === 'object') {
        assert.equal(obj.additionalProperties, false, `${loc} must set additionalProperties: false`);
      }
    });
    assert.deepEqual(forbidden, []);
  } finally {
    h.dispose();
  }
});

test('graphlib validates cycles (A→B→C→A), self-loops, dangling deps, duplicates, and node count limits', () => {
  const node = (id, depends_on = []) => ({
    id,
    depends_on,
    task: `完成节点 ${id} 的具体任务并留痕`,
    acceptance,
    write: false,
  });

  assert.throws(() => validateDagSubmit({ nodes: [] }, { maxNodes: 4 }), /1–4/);
  assert.throws(() => validateDagSubmit({ nodes: [node('a'), node('b'), node('c')] }, { maxNodes: 2 }), /1–2/);
  assert.throws(() => validateDagSubmit({ nodes: [node('a'), node('a')] }), /重复/);
  assert.throws(() => validateDagSubmit({ nodes: [node('a', ['a'])] }), /自身/);
  assert.throws(() => validateDagSubmit({ nodes: [node('a', ['missing'])] }), /不存在/);
  assert.throws(
    () => validateDagSubmit({ nodes: [node('A', ['C']), node('B', ['A']), node('C', ['B'])] }),
    /存在环.*→/,
  );

  const ok = validateDagSubmit({
    nodes: [node('A'), node('B', ['A']), node('C', ['A']), node('D', ['B', 'C'])],
  });
  assert.equal(ok.topo_order[0], 'A');
  assert.equal(ok.topo_order.at(-1), 'D');
  const desc = getDescendants(ok.nodes, 'A');
  assert.deepEqual(new Set(desc), new Set(['B', 'C', 'D']));
});

test('E2E happy path: A -> B -> C auto-dispatches downstream after verification all-met, plus status/cancel/resume', async () => {
  const h = makeHarness();
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const submitted = await h.tools.codex_dag.execute({
      action: 'submit',
      title: '三步写链',
      nodes: [
        { id: 'A', task: '实现模块 A 的核心逻辑与单元测试', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '基于 A 实现模块 B 的接口与单元测试', acceptance, write: true, scope: ['src/b.mjs'] },
        { id: 'C', depends_on: ['B'], task: '基于 B 做只读集成检查并输出结论', acceptance, write: false },
      ],
    }, exec);

    assert.equal(submitted.dispatched.length, 1);
    assert.equal(submitted.dispatched[0].node_id, 'A');
    const jobA = submitted.dispatched[0].job_id;
    assert.equal(h.starts.length, 1);

    // A 完工 -> 因为 A 是下游前置写节点，自动带 high_risk=true 触发自动核验
    await h.finishJob(jobA);
    assert.equal(h.starts.length, 2, 'A 完工后应自动派出核验单 V(A)');
    const verifyA = h.starts[1].jobId;
    assert.equal(h.starts[1].payload.context.verification_of, jobA);

    // 核验单还在跑时，B 绝不能派出
    assert.equal(h.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false);

    // V(A) 全 met 通过 -> B 自动派出
    await h.finishJob(verifyA);
    const startB = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'B');
    assert.ok(startB, 'V(A) 全 met 后应自动派出 B');
    assert.deepEqual(startB.payload.context.speculative_on ?? startB.payload.context.routing?.speculative_on, [jobA]);

    // B 完工 -> V(B) 派出 -> V(B) 通过 -> C（只读）自动派出 -> C 完工 -> 整图 completed
    await h.finishJob(startB.jobId);
    const verifyB = h.starts.find(s => s.payload.context.verification_of === startB.jobId);
    assert.ok(verifyB, 'B 是 C 的前置写节点，必须走独立核验');
    await h.finishJob(verifyB.jobId);
    const startC = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'C');
    assert.ok(startC, 'V(B) 通过后应自动派出 C');
    await h.finishJob(startC.jobId);

    const st = await h.tools.codex_dag.execute({ action: 'status' }, exec);
    assert.equal(st.status, 'completed');
    assert.match(st.summary, /passed=3/);
  } finally {
    h.dispose();
  }
});

// ============================================================================
// §4.1 误派风险（R1–R6）反例测试
// ============================================================================

test('R1 (§4.1 #1): two-phase persistence + dispatch_token prevents double-dispatch across restart/hot-reload', async () => {
  const sharedStateDir = mkdtempSync(path.join(rootTmp, 'r1-state-'));
  const agent = makeAgent('r1-session');
  // 模拟：旧实例在 Phase 1 已落盘 dispatching + dispatch_token，并发出了 runner start，
  // 但在 Phase 3 写回 job_id 前发生热重载/重启（disposed=true）。
  const token = 'tok123456789';
  const dagDir = path.join(sharedStateDir, 'dags');
  mkdirSync(dagDir, { recursive: true });
  const validated = validateDagSubmit({
    dag_id: 'dag-r1',
    nodes: [{ id: 'A', task: '实现核心变更并验证输出正确性', acceptance, write: false }],
  });
  const dag = createDagRecord(validated, { owner: 'r1-session', now: Date.now() });
  dag.nodes[0].state = 'dispatching';
  dag.nodes[0].dispatch_token = token;
  dag.nodes[0].dispatch_attempt_at = Date.now();
  writeJsonAtomic(path.join(dagDir, 'r1-session.json'), { owner: 'r1-session', active: dag, archived: [] });

  // runner 里其实已经存在携带该 dispatch_token 的运行中任务 JOB-EXISTING
  const existingJob = {
    job_id: 'JOB-EXISTING',
    status: 'running',
    execution_status: 'running',
    started_at: Math.floor(Date.now() / 1000),
    cwd: '/work/project',
    context: {
      owner: 'r1-session',
      write: false,
      acceptance,
      routing: { dag_id: 'dag-r1', dag_node_id: 'A', dag_dispatch_token: token },
    },
  };

  const h = makeHarness({
    stateDir: sharedStateDir,
    agents: [agent],
    preSeedJobs: [existingJob],
  });
  try {
    // 等待启动对账 reconcileDags() 完成
    await new Promise(r => setTimeout(r, 80));
    // 绝不能重复 start！必须认领 JOB-EXISTING
    assert.equal(h.starts.length, 0, '重启对账必须按 dispatch_token 认领已有 runner 任务，绝不双派');
    const st = await h.tools.codex_dag.execute({ action: 'status' }, { agent });
    assert.match(st.summary, /A \| running \| job=JOB-EXISTING/);
  } finally {
    h.dispose();
  }
});

test('R2 (§4.1 #2): user stop or session handover prevents automatic downstream dispatch', async () => {
  const log = [];
  const agent = makeAgent('r2-session', { log });
  const h = makeHarness({ agents: [agent] });
  const exec = { agent };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '执行只读前期检查任务并汇报结论', acceptance, write: false },
        { id: 'B', depends_on: ['A'], task: '执行下游任务并输出结果文件', acceptance, write: false },
      ],
    }, exec);
    const jobA = sub.dispatched[0].job_id;

    // 用户中途点了“停止”（向会话日志写入真实 DSH user abort 事件，时间晚于 DAG 创建时间）
    log.push({ type: 'turn/end', time: Date.now() + 50, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });

    // A 在后台完成，但因为用户已叫停，B 绝不能被自动派出，且整图转 paused(user_stopped)
    await h.finishJob(jobA);
    assert.equal(h.starts.length, 1, '用户叫停后绝不能自动派出下游 B');
    const st = await h.tools.codex_dag.execute({ action: 'status' }, exec);
    assert.equal(st.status, 'paused');
    assert.match(st.summary, /paused:user_stopped/);

    // 另一场景：已交接会话也不能派单
    writeJsonAtomic(path.join(h.stateDir, 'handover.json'), {
      links: { 'r2-successor': { from: 'r2-session', at: new Date().toISOString() } },
    });
    const toolsExecute = h.handlers['tools/execute'][0];
    const blocked = await toolsExecute({ name: 'codex_dag', agent, arguments: { action: 'resume' } }, async () => ({ ok: true }));
    assert.equal(blocked.isError, true);
    assert.match(blocked.error.message, /已交接给 r2-successor/);
  } finally {
    h.dispose();
  }
});

test('R3 (§4.1 #3): verification completed with not_met or sample-row not_met is fail-closed and pauses downstream', async () => {
  const h = makeHarness();
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '实现模块 A 的逻辑并更新代码文件', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '在 A 核验通过后实现模块 B 的逻辑', acceptance, write: false },
      ],
    }, exec);
    const jobA = sub.dispatched[0].job_id;
    await h.finishJob(jobA);
    const verifyA = h.starts[1].jobId;

    // 核验单 execution_status=completed, report_status=valid，但第 2 条（或抽查行）标 not_met！
    await h.finishJob(verifyA, {
      status: 'completed',
      execution_status: 'completed',
      report_status: 'valid',
      structured: makeReport(h.starts[1].payload.context.acceptance, {
        criteria: [
          { criterion: '核验第 1 条', status: 'met', evidence: 'ok' },
          { criterion: '随机抽查结论', status: 'not_met', evidence: '抽查发现返回值错误' },
        ],
        files_changed: [],
      }),
    });

    // B 绝不能被派出，且状态必须为 paused(upstream_failed:A)
    assert.equal(h.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false, '核验存在 not_met 时绝不能放行下游 B');
    const st = await h.tools.codex_dag.execute({ action: 'status' }, exec);
    assert.match(st.summary, /A \| failed/);
    assert.match(st.summary, /B \| paused.*upstream_failed:A/);
  } finally {
    h.dispose();
  }
});

test('R4 (§4.1 #4): upstream worktree merge conflict or active auto-resolve blocks downstream', async () => {
  const repoDir = mkdtempSync(path.join(rootTmp, 'r4-repo-'));
  const stateDir = mkdtempSync(path.join(rootTmp, 'r4-state-'));
  const agent = makeAgent('r4-session', { cwd: repoDir });
  // 写入一条冲突的 per-job 槽位，模拟 A 并回目的分支发生冲突
  const h = makeHarness({
    stateDir,
    agents: [agent],
    config: {
      workspaces: [repoDir],
      autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 },
    },
  });
  try {
    // 直接验证状态机与活跃 autoResolve / worktree conflict 门禁（fail-closed）
    const validated = validateDagSubmit({
      nodes: [
        { id: 'A', intent_id: 'I1', task: '修改冲突文件并提交改动结果', acceptance, write: true, scope: ['a.txt'] },
        { id: 'B', intent_id: 'I1', depends_on: ['A'], task: '在 A 并回后执行后续步骤', acceptance, write: false },
      ],
    });
    const dag = createDagRecord(validated, { owner: 'r4-session' });
    dag.nodes[0].state = 'running';
    dag.nodes[0].active_job_id = 'JOB-A';
    dag.nodes[0].job_history = ['JOB-A'];

    // 场景 4a：settleJobWorktree 报冲突（skipAutoVerify: true）
    applyExecutionSettled(dag, 'A', {
      job_id: 'JOB-A',
      status: 'completed',
      execution_status: 'completed',
      report_status: 'valid',
      report: makeReport(),
    }, { settled: { skipAutoVerify: true, line: '任务 JOB-A 并回目的分支发生冲突' } });

    assert.equal(dag.nodes[0].state, 'failed');
    assert.equal(dag.nodes[0].failure_reason, 'worktree_conflict');
    assert.equal(dag.nodes[1].state, 'paused');
    assert.equal(dag.nodes[1].blocked_reason, 'upstream_failed:A');

    // 场景 4b：活跃 autoResolve 进行中，即便核验单表面全 met 也不放行下游
    const dag2 = createDagRecord(validated, { owner: 'r4-session' });
    dag2.nodes[0].state = 'verifying';
    dag2.nodes[0].active_job_id = 'JOB-A2';
    dag2.nodes[0].verify_job_id = 'JOB-VA2';
    applyVerificationSettled(
      dag2,
      'A',
      { job_id: 'JOB-VA2', status: 'completed', execution_status: 'completed', report_status: 'valid', report: makeReport(), context: { verification_of: 'JOB-A2' } },
      { job_id: 'JOB-A2', status: 'completed', execution_status: 'completed', report_status: 'valid', report: makeReport() },
      { hasActiveAutoResolve: true },
    );
    assert.equal(dag2.nodes[0].state, 'failed');
    assert.equal(dag2.nodes[1].state, 'paused');

    // 场景 4c：端到端插件钩子——执行单带 worktree_commit_error，下游 B 绝不派出
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '写入文件并在 worktree 中自动提交', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '依赖 A 成功并回后执行的下游单', acceptance, write: false },
      ],
    }, { agent });
    await h.finishJob(sub.dispatched[0].job_id, {
      status: 'completed',
      execution_status: 'completed',
      report_status: 'valid',
      worktree_commit_error: 'merge conflict on src/a.mjs',
    });
    assert.equal(h.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false);
    const st = await h.tools.codex_dag.execute({ action: 'status' }, { agent });
    assert.match(st.summary, /A \| failed/);
    assert.match(st.summary, /B \| paused.*upstream_failed:A/);
  } finally {
    h.dispose();
  }
});

test('R5 (§4.1 #5): compact receipt and status warn planner not to manually duplicate paused downstream nodes', async () => {
  const h = makeHarness();
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '执行任务 A 并检查输出结果正确', acceptance, write: false },
        { id: 'B', depends_on: ['A'], task: '执行下游任务 B 并输出结果', acceptance, write: false },
      ],
    }, exec);
    await h.finishJob(sub.dispatched[0].job_id, {
      status: 'failed',
      execution_status: 'failed',
      error: 'script exited 1',
      error_kind: 'task_failed',
    });
    const bg = h.jobsService.list().find(j => j.label?.startsWith(`Codex ${sub.dispatched[0].job_id}`));
    assert.match(bg.result, /勿在图外重复手工派发.*codex_dag\(action='cancel'\)/);
    const st = await h.tools.codex_dag.execute({ action: 'status' }, exec);
    assert.match(st.summary, /勿在图外重复手工派发/);
  } finally {
    h.dispose();
  }
});

test('R6 (§4.1 #6): upstream write node defaults to force_high_risk (no riskTier skip), while leaf doc write node may skip', async () => {
  const h = makeHarness({
    onStart(_jobId, payload) {
      if (payload.context?.write) {
        return { files_changed: [{ path: 'docs/contract.md', change: 'modified' }] };
      }
      return null;
    },
  });
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '编写下游依赖的数据契约文档 docs/contract.md', acceptance, write: true, scope: ['docs/contract.md'] },
        { id: 'B', depends_on: ['A'], task: '按契约生成末级说明文档 docs/readme.md', acceptance, write: true, scope: ['docs/readme.md'] },
      ],
    }, exec);

    // A 是下游前置写节点，必须自动注入 routing.high_risk = true
    assert.equal(h.starts[0].payload.context.routing.high_risk, true);
    await h.finishJob(sub.dispatched[0].job_id, {
      files_changed: [{ path: 'docs/contract.md', change: 'modified' }],
    });
    // 即使只改了低风险 .md 文件，也绝不能 riskTier 跳过，必须派出独立核验单！
    assert.equal(h.starts.length, 2, '上游写节点绝不能被 riskTier 跳过核验');
    assert.equal(h.starts[1].payload.context.verification_of, sub.dispatched[0].job_id);
    assert.equal(h.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false);

    // V(A) 通过后，叶节点 B 派出（无下游依赖，不强加 high_risk）
    await h.finishJob(h.starts[1].jobId);
    const startB = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'B');
    assert.ok(startB);
    assert.equal(startB.payload.context.routing.high_risk, undefined);

    // 叶节点 B 只改 .md 文档 -> 走 riskTier 跳过直接 passed
    await h.finishJob(startB.jobId, {
      files_changed: [{ path: 'docs/readme.md', change: 'modified' }],
    });
    const st = await h.tools.codex_dag.execute({ action: 'status' }, exec);
    assert.equal(st.status, 'completed');
    assert.match(st.summary, /B \| passed .*via=risk_tier_skipped/);
  } finally {
    h.dispose();
  }
});

// ============================================================================
// §4.2 丢单 / 卡死风险（R7–R12）反例测试
// ============================================================================

test('271 A2: stop during DAG preflight pauses the claimed node', async (ctx) => {
  const agent = makeAgent();
  const stateDir = mkdtempSync(path.join(rootTmp, 'claim-'));
  const file = path.join(stateDir, 'dags', `${agent.id}.json`);
  const harness = makeHarness({ agents: [agent], stateDir, onList() {
    if (!existsSync(file) || agent.session.log.length) return;
    if (JSON.parse(readFileSync(file, 'utf8')).active?.nodes[1]?.state === 'dispatching') {
      agent.session.log.push({ type: 'turn/end', time: Date.now() + 50, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
    }
  } });
  ctx.after(harness.dispose);
  const sub = await harness.tools.codex_dag.execute({ action: 'submit', nodes: [
    { id: 'A', task: '执行只读前期检查任务并汇报结论', acceptance, write: false },
    { id: 'B', depends_on: ['A'], task: '执行下游检查并汇报结论', acceptance, write: false },
  ] }, { agent });
  await harness.finishJob(sub.dispatched[0].job_id);
  assert.equal(agent.session.log.length, 1);
  assert.equal(harness.starts.length, 1);
  const { active } = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(active.paused_reason, 'user_stopped');
  assert.equal(active.nodes[1].state, 'ready');
  assert.equal(active.nodes[1].dispatch_token, null);
});

test('Q8 DAG defers a long cooldown until its known end', async (ctx) => {
  const agent = makeAgent();
  const accountPool = path.join(rootTmp, 'cooldown.json');
  const reset = Date.now() + 86400000;
  writeJsonAtomic(accountPool, { accounts: [{ enabled: true, systemHome: true, cooldowns: { google: { cooldownUntil: reset } } }] });
  const harness = makeHarness({ agents: [agent], config: { defaultEngine: 'gemini', lockEngine: true,
    gemini: { command: 'C:\\tools\\agy.exe', accountPool } } });
  ctx.after(harness.dispose);
  const sub = await harness.tools.codex_dag.execute({ action: 'submit', nodes: [
    { id: 'A', task: '执行只读检查任务并汇报结论', acceptance, write: false },
  ] }, { agent });
  assert.match(sub.summary, /A \| ready .*capacity_or_lock/);
  writeJsonAtomic(accountPool, { accounts: [{ enabled: true, systemHome: true }] });
  await harness.emitAgentCreated(agent);
  assert.equal(harness.starts.length, 0);
  ctx.mock.method(Date, 'now', () => reset + 1);
  await harness.emitAgentCreated(agent);
  assert.equal(harness.starts.length, 1);
});

test('271 A3: Gemini 5h quota defers DAG until reset', async (ctx) => {
  const agent = makeAgent();
  const accountPool = path.join(rootTmp, 'quota.json');
  const reset = Date.now() + 3600000;
  writeJsonAtomic(accountPool, { accounts: [{ enabled: true, systemHome: true,
    quotas: { google: { remainingFraction: 0, resetTime: new Date(reset).toISOString() } } }] });
  const harness = makeHarness({ agents: [agent], config: { defaultEngine: 'gemini', lockEngine: true,
    gemini: { command: 'C:\\tools\\agy.exe', accountPool } } });
  ctx.after(harness.dispose);
  const sub = await harness.tools.codex_dag.execute({ action: 'submit', nodes: [
    { id: 'A', task: '执行只读检查任务并汇报结论', acceptance, write: false },
  ] }, { agent });
  assert.match(sub.summary, /A \| ready .*capacity_or_lock/);
  assert.equal(harness.starts.length, 0);
  writeJsonAtomic(accountPool, { accounts: [{ enabled: true, systemHome: true }] });
  await harness.emitAgentCreated(agent);
  assert.equal(harness.starts.length, 0);
  ctx.mock.method(Date, 'now', () => reset + 1);
  await harness.emitAgentCreated(agent);
  assert.equal(harness.starts.length, 1);
});

for (const legacy of [false, true]) {
  test(`nonp0 #9 reload clears only a different engine's ${legacy ? 'legacy cooldown' : 'quota wait'}`, async (ctx) => {
    const agent = makeAgent();
    const stateDir = mkdtempSync(path.join(rootTmp, 'quota-reload-'));
    const file = path.join(stateDir, 'dags', `${agent.id}.json`);
    const accountPool = path.join(stateDir, 'pool.json');
    const reset = Date.now() + 86400000;
    const limit = legacy ? { cooldowns: { google: { cooldownUntil: reset } } }
      : { quotas: { google: { remainingFraction: 0, resetTime: new Date(reset).toISOString() } } };
    writeJsonAtomic(accountPool, { accounts: [{ enabled: true, systemHome: true, ...limit }] });
    const gemini = { command: 'C:\\tools\\agy.exe', accountPool };
    const old = makeHarness({ stateDir, agents: [agent], config: { gemini, defaultEngine: 'gemini', lockEngine: true } });
    ctx.after(old.dispose);
    await old.tools.codex_dag.execute({ action: 'submit', nodes: [
      { id: 'A', engine: 'gemini', task: '执行只读检查任务并汇报结论', acceptance, write: false },
      { id: 'B', task: '独立核对测试结果并汇报结论', acceptance, write: false },
    ] }, { agent });
    old.dispose();
    const read = () => JSON.parse(readFileSync(file, 'utf8'));
    const doc = read();
    const [waiting, other] = doc.active.nodes;
    assert.equal(waiting.retry_at, reset);
    if (legacy) delete waiting.quota_retry_engine;
    delete other.quota_retry_engine;
    other.last_error = '写锁冲突';
    writeJsonAtomic(file, doc);
    writeJsonAtomic(accountPool, { accounts: [{ enabled: true, systemHome: true }] });

    const same = makeHarness({ stateDir, agents: [agent], config: { gemini, defaultEngine: 'codex' } });
    ctx.after(same.dispose);
    await same.emitAgentCreated(agent);
    assert.equal(same.starts.length, 0);
    same.dispose();

    const current = makeHarness({ stateDir, agents: legacy ? [] : [agent], config: { gemini, defaultEngine: 'codex', lockEngine: true } });
    ctx.after(current.dispose);
    await current.emitAgentCreated(agent);
    await current.emitAgentCreated(agent);
    assert.deepEqual(current.starts.map(start => [start.payload.context.routing.dag_node_id, start.record.engine]), [['A', 'codex']]);
    const [started, blocked] = read().active.nodes;
    assert.equal(started.retry_at, undefined);
    assert.equal(started.quota_retry_engine, undefined);
    assert.equal(blocked.retry_at, reset);
  });
}

function offlineVerification() {
  const sharedStateDir = mkdtempSync(path.join(rootTmp, 'r7-state-'));
  const agent = makeAgent('r7-session');

  // 模拟：DSH 重启前，A 处于 verifying（verify_job_id=JOB-VA），离线期间 JOB-VA 已在 runner 完工全 met
  const validated = validateDagSubmit({
    dag_id: 'dag-r7',
    nodes: [
      { id: 'A', task: '执行上游写单 A 并修改源码文件', acceptance, write: true, scope: ['src/a.mjs'] },
      { id: 'B', depends_on: ['A'], task: '执行下游任务 B 验证重启后自动接续', acceptance, write: false },
    ],
  });
  const dag = createDagRecord(validated, { owner: 'r7-session', now: Date.now() });
  dag.nodes[0].state = 'verifying';
  dag.nodes[0].active_job_id = 'JOB-A';
  dag.nodes[0].job_history = ['JOB-A'];
  dag.nodes[0].verify_job_id = 'JOB-VA';
  mkdirSync(path.join(sharedStateDir, 'dags'), { recursive: true });
  writeJsonAtomic(path.join(sharedStateDir, 'dags', 'r7-session.json'), { owner: 'r7-session', active: dag, archived: [] });

  const nowSec = Math.floor(Date.now() / 1000);
  const preSeedJobs = [
    {
      job_id: 'JOB-A', status: 'completed', execution_status: 'completed', report_status: 'valid',
      started_at: nowSec - 60, finished_at: nowSec - 30, cwd: '/work/project',
      context: { owner: 'r7-session', write: true, acceptance, routing: { dag_id: 'dag-r7', dag_node_id: 'A' } },
      structured: makeReport(), files_changed: [{ path: 'src/a.mjs', change: 'modified' }],
    },
    {
      job_id: 'JOB-VA', status: 'completed', execution_status: 'completed', report_status: 'valid',
      started_at: nowSec - 25, finished_at: nowSec - 5, cwd: '/work/project',
      context: { owner: 'r7-session', write: false, acceptance, verification_of: 'JOB-A' },
      structured: makeReport(acceptance, { files_changed: [] }), files_changed: [],
    },
  ];

  return { stateDir: sharedStateDir, agents: [agent], preSeedJobs };
}

test('271 A4: source bridge error leaves verification retryable', async (ctx) => {
  const setup = offlineVerification();
  let offline = true;
  const harness = makeHarness({ ...setup, onStatus(id) {
    if (offline && id === 'JOB-A') return { error_kind: 'bridge_error' };
  } });
  ctx.after(harness.dispose);
  const [agent] = setup.agents;
  await harness.emitAgentCreated(agent);
  const status = () => harness.tools.codex_dag.execute({ action: 'status' }, { agent });
  assert.match((await status()).summary, /A \| verifying/);
  offline = false;
  await harness.emitAgentCreated(agent);
  assert.match((await status()).summary, /A \| passed/);
  assert.equal(harness.starts.length, 1);
});

for (const verdict of ['needs_changes', 'verified', 'accepted_deviations']) {
  test(`271 A5: replay ${verdict} before stale verification`, async (ctx) => {
    const setup = offlineVerification();
    setup.preSeedJobs[0].verification_status = verdict;
    setup.preSeedJobs[1].structured.criteria[0].status = 'not_met';
    const harness = makeHarness(setup);
    ctx.after(harness.dispose);
    const [agent] = setup.agents;
    await harness.emitAgentCreated(agent);
    const { active } = JSON.parse(readFileSync(path.join(setup.stateDir, 'dags', `${agent.id}.json`), 'utf8'));
    assert.equal(active.nodes[0].reviewed_status, verdict);
    assert.equal(active.nodes[0].state, verdict === 'needs_changes' ? 'failed' : 'passed');
    assert.equal(harness.starts.length, verdict === 'needs_changes' ? 0 : 1);
  });
}

test('R7 (§4.2 #1): offline completion during restart is recovered by reconcileDags and dispatches downstream B', async () => {
  const setup = offlineVerification();
  const [agent] = setup.agents;
  const h = makeHarness(setup);
  try {
    // 等待启动对账 Promise 完成
    await new Promise(r => setTimeout(r, 80));
    const startB = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'B');
    assert.ok(startB, '重启后 reconcileDags 必须补推离线已完工的核验并自动派出下游 B');
    const st = await h.tools.codex_dag.execute({ action: 'status' }, { agent });
    assert.match(st.summary, /A \| passed/);
    assert.match(st.summary, /B \| running/);
  } finally {
    h.dispose();
  }
});

test('R8 (§4.2 #2): transient capacity limit defers ready node and fallback reconcile timer retries once free', async () => {
  let otherSessionBusy = true;
  const h = makeHarness({
    config: {
      maxRunningJobs: 1,
      dagDispatch: { enabled: true, maxNodes: 32, maxConcurrency: 4, reconcileIntervalSeconds: 0.12, queueOverlappingWrites: false },
    },
    onList(argv, startedJobs) {
      const list = [...startedJobs.values()];
      if (otherSessionBusy) {
        list.push({ job_id: 'OTHER-1', status: 'running', execution_status: 'running', cwd: '/work/other', context: { owner: 'other-session', write: false } });
      }
      const filtered = argv.includes('--status')
        ? list.filter(j => (j.execution_status ?? j.status) === argv[argv.indexOf('--status') + 1])
        : list;
      return { jobs: filtered, total: filtered.length };
    },
  });
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [{ id: 'A', task: '等待其他会话释放槽位后再派发的任务', acceptance, write: false }],
    }, exec);
    assert.equal(sub.dispatched.length, 0);
    assert.match(sub.summary, /A \| ready .*capacity_or_lock/);

    // 另一会话释放槽位（本会话无事件）-> 靠兜底定时器自动重试派发！
    otherSessionBusy = false;
    await new Promise(r => setTimeout(r, 260));
    assert.equal(h.starts.length, 1, '兜底定时器应在槽位释放后自动补派 A');
    assert.equal(h.starts[0].payload.context.routing.dag_node_id, 'A');
  } finally {
    h.dispose();
  }
});

test('R9 (§4.2 #3): session handover migrates DAG ownership via aliases so successor advances and dispatches', async () => {
  const sharedStateDir = mkdtempSync(path.join(rootTmp, 'r9-state-'));
  const agentS1 = makeAgent('sess-S1');
  const agentS2 = makeAgent('sess-S2');
  const h = makeHarness({ stateDir: sharedStateDir, agents: [agentS1, agentS2] });
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '在旧会话 S1 派发的前置只读任务 A', acceptance, write: false },
        { id: 'B', depends_on: ['A'], task: '交接后应在新会话 S2 派发的下游任务 B', acceptance, write: false },
      ],
    }, { agent: agentS1 });
    const jobA = sub.dispatched[0].job_id;

    // 会话 S1 交接给 S2
    writeJsonAtomic(path.join(sharedStateDir, 'handover.json'), {
      links: { 'sess-S2': { from: 'sess-S1', at: new Date().toISOString() } },
    });

    // S2 查询 status 应自动通过 aliases 看到原图（只读查询不写盘）
    const stBefore = await h.tools.codex_dag.execute({ action: 'status' }, { agent: agentS2 });
    assert.equal(stBefore.dag_id, sub.dag_id);

    // A 完成后，B 必须在继任会话 S2 名下派出，并把持久化文件迁移到 sess-S2.json
    await h.finishJob(jobA);
    assert.equal(existsSync(path.join(sharedStateDir, 'dags', 'sess-S2.json')), true);
    const startB = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'B');
    assert.ok(startB, '交接后下游 B 应自动派出');
    assert.equal(startB.payload.context.owner, 'sess-S2', '下游 B 必须归属继任会话 sess-S2');
  } finally {
    h.dispose();
  }
});

test('R10 (§4.2 #4): multi-round codex_continue rework and fallbackOnFailure track latest job and unlock downstream', async () => {
  const h = makeHarness({
    config: {
      gemini: { command: 'C:\\tools\\agy.exe' },
      geminiFallback: true,
    },
  });
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '执行需要返工与故障切换的写入单 A', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '等待 A 最终返工核验通过的下游单 B', acceptance, write: false },
      ],
    }, exec);
    const jobA1 = sub.dispatched[0].job_id;

    // A1 失败 -> B 暂停，绝不自动返工
    await h.finishJob(jobA1, {
      status: 'failed',
      execution_status: 'failed',
      error: 'tests failed',
      error_kind: 'task_failed',
      structured: makeReport(acceptance, {
        criteria: [
          { criterion: acceptance[0], status: 'not_met', evidence: '断言失败' },
          { criterion: acceptance[1], status: 'met', evidence: 'ok' },
        ],
      }),
    });
    assert.equal(h.starts.length, 1, '失败后绝不自动返工，也不派 B');
    const stPaused = await h.tools.codex_dag.execute({ action: 'status' }, exec);
    assert.match(stPaused.summary, /A \| failed/);
    assert.match(stPaused.summary, /B \| paused.*upstream_failed:A/);

    // 规划端手动 codex_continue(A1) 返工 -> 产出 A2
    const cont = await h.tools.codex_continue.execute({ job_id: jobA1, resolution: '已修复断言条件，重新运行测试并更新实现' }, exec);
    const jobA2 = cont.job_id;
    assert.ok(jobA2 && jobA2 !== jobA1);
    const stRework = await h.tools.codex_dag.execute({ action: 'status', verbose: true }, exec);
    assert.match(stRework.summary, new RegExp(`A \\| running \\| job=${jobA2}`));

    // A2 发生零写入 Codex 上游故障 -> fallbackOnFailure 自动改派 Gemini 产出 A3
    await h.finishJob(jobA2, {
      status: 'failed',
      execution_status: 'failed',
      error: 'upstream timeout',
      error_kind: 'upstream_timeout',
      fallback_safe: true,
    });
    const fallbackStart = h.starts.find(s => s.payload.context?.continuation?.parent_job_id === jobA2);
    assert.ok(fallbackStart, '应触发 fallbackOnFailure 派出 A3');
    const jobA3 = fallbackStart.jobId;
    const stFallback = await h.tools.codex_dag.execute({ action: 'status', verbose: true }, exec);
    assert.match(stFallback.summary, new RegExp(`A \\| running \\| job=${jobA3}`));
    assert.match(stFallback.summary, new RegExp(`${jobA1}→${jobA2}→${jobA3}`));

    // A3 完成 -> 核验（或复核）通过 -> B 自动解除暂停并派出！
    await h.finishJob(jobA3);
    const verifyA3 = h.starts.find(s => s.payload.context?.verification_of === jobA3);
    if (verifyA3) {
      await h.finishJob(verifyA3.jobId);
    } else {
      await h.tools.codex_review.execute({
        job_id: jobA3,
        status: 'verified',
        criteria: acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: '核对实测通过' })),
      }, exec);
    }
    const startB = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'B');
    assert.ok(startB, '最新返工/接替轮 A3 通过后，下游 B 必须自动解除暂停并派出');
  } finally {
    h.dispose();
  }
});

test('R11 (§4.2 #5): startup reconcile before agent is loaded keeps node ready(agent_unloaded) and dispatches on agent/created', async () => {
  const sharedStateDir = mkdtempSync(path.join(rootTmp, 'r11-state-'));
  const validated = validateDagSubmit({
    dag_id: 'dag-r11',
    nodes: [{ id: 'A', task: '等待会话加载完毕后自动派发的任务', acceptance, write: false }],
  });
  const dag = createDagRecord(validated, { owner: 'r11-session', now: Date.now() });
  mkdirSync(path.join(sharedStateDir, 'dags'), { recursive: true });
  writeJsonAtomic(path.join(sharedStateDir, 'dags', 'r11-session.json'), { owner: 'r11-session', active: dag, archived: [] });

  // 启动时 agents 列表为空（会话尚未加载）
  const h = makeHarness({ stateDir: sharedStateDir, agents: [] });
  try {
    await new Promise(r => setTimeout(r, 80));
    assert.equal(h.starts.length, 0);
    // 节点必须保持 ready(agent_unloaded)，绝不能标 failed
    const raw = JSON.parse(readFileSync(path.join(sharedStateDir, 'dags', 'r11-session.json'), 'utf8'));
    assert.equal(raw.active.nodes[0].state, 'ready');
    assert.equal(raw.active.nodes[0].blocked_reason, 'agent_unloaded');

    // 会话加载完成（agent/created）-> recoverAgent 补对账并自动派出 A
    await h.emitAgentCreated(makeAgent('r11-session'));
    assert.equal(h.starts.length, 1, 'agent/created 后应自动派出此前等待的 ready 节点 A');
    assert.equal(h.starts[0].payload.context.routing.dag_node_id, 'A');
  } finally {
    h.dispose();
  }
});

test('R12 (§4.2 #6): concurrent sibling completions serialize via withDagLock + monotonic revision without lost updates', async () => {
  const h = makeHarness();
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '并行兄弟只读任务 A 检查前半部分', acceptance, write: false },
        { id: 'B', task: '并行兄弟只读任务 B 检查后半部分', acceptance, write: false },
        { id: 'C', depends_on: ['A', 'B'], task: '汇聚节点 C 汇总 A 与 B 的检查结果', acceptance, write: false },
      ],
    }, exec);
    assert.equal(sub.dispatched.length, 2);
    const jobA = sub.dispatched.find(d => d.node_id === 'A').job_id;
    const jobB = sub.dispatched.find(d => d.node_id === 'B').job_id;

    // 同一时刻并发结束 A 和 B
    await Promise.all([h.finishJob(jobA), h.finishJob(jobB)]);

    const startC = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'C');
    assert.ok(startC, 'A 与 B 并发结束不得丢更新，汇聚节点 C 必须被派出');
    const raw = JSON.parse(readFileSync(path.join(h.stateDir, 'dags', 'dag-session.json'), 'utf8'));
    assert.equal(raw.active.nodes.find(n => n.id === 'A').state, 'passed');
    assert.equal(raw.active.nodes.find(n => n.id === 'B').state, 'passed');
    assert.ok(raw.active.revision >= 6, 'revision 必须随每次持久化单调递增');

    // 额外验证：store 显式拒绝过期 revision 覆盖写
    const store = createDagStore({ directory: h.stateDir, aliases: createAliases(h.stateDir) });
    const staleDoc = store.load('dag-session');
    assert.throws(
      () => store.saveDoc('dag-session', staleDoc, { expectedRevision: 1 }),
      /修订冲突/,
    );
  } finally {
    h.dispose();
  }
});

// ============================================================================
// 额外协调验证：写锁避让、mergeIntentGate 3 行检查、update_goal 结案拦截、cancel
// ============================================================================

test('write-lock avoidance tells named hosts apart', async () => {
  const h = makeHarness();
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'K1', task: '更新 kali 上的服务配置文件', acceptance, write: true, scope: ['kali:/opt/app.conf'], host_access: true },
        { id: 'V1', task: '更新 vps 上的服务配置文件', acceptance, write: true, scope: ['vps:/opt/app.conf'], host_access: true },
        { id: 'K2', task: '再次更新 kali 上的同一配置', acceptance, write: true, scope: ['kali:/opt/app.conf'], host_access: true },
      ],
    }, exec);
    assert.deepEqual(sub.dispatched.map(d => d.node_id), ['K1', 'V1']);
    assert.match(sub.summary, /K2 \| ready .*write_lock_busy/);
  } finally {
    h.dispose();
  }
});

test('write-lock overlap avoidance skips overlapping write node, dispatches non-overlapping sibling, and retries on release', async () => {
  const h = makeHarness();
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'W1', task: '写入目录 dirA 的第一项代码实现', acceptance, write: true, scope: ['src/dirA/a.mjs'], host_access: true },
        { id: 'W2', task: '写入目录 dirA 的第二项重叠代码实现', acceptance, write: true, scope: ['src/dirA/a.mjs'], host_access: true },
        { id: 'W3', task: '写入目录 dirB 的独立不重叠代码实现', acceptance, write: true, scope: ['src/dirB/b.mjs'], host_access: true },
      ],
    }, exec);

    // W1 派出，W2 因与 W1 scope 重叠被避让，W3 不重叠应立即并行派出！
    const dispatchedIds = sub.dispatched.map(d => d.node_id);
    assert.deepEqual(dispatchedIds, ['W1', 'W3']);
    assert.match(sub.summary, /W2 \| ready .*write_lock_busy/);

    // W1 完成释放写锁 -> W2 立即补派
    const jobW1 = sub.dispatched.find(d => d.node_id === 'W1').job_id;
    await h.finishJob(jobW1);
    const startW2 = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'W2');
    assert.ok(startW2, 'W1 释放写锁后 W2 必须自动补派');
  } finally {
    h.dispose();
  }
});

test('mergeIntentGate defers merging an intent while an active DAG still has pending/ready/dispatching nodes for it', async () => {
  const repoDir = mkdtempSync(path.join(rootTmp, 'intent-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(path.join(repoDir, 'a.txt'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const stateDir = mkdtempSync(path.join(rootTmp, 'intent-state-'));
  const agent = makeAgent('intent-sess', {
    cwd: repoDir,
    log: [{ type: 'user/message', time: Date.now() - 1000, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '把模块 A 和模块 B 按顺序改完' }] } }],
  });
  const h = makeHarness({
    stateDir,
    agents: [agent],
    config: {
      workspaces: [repoDir],
      worktree: { repos: [repoDir], root: path.join(rootTmp, 'wt-root'), maxUntracked: 200, perJob: true, maxJobPool: 4 },
      autoVerify: 'off',
    },
  });
  try {
    // 开目的 I1
    await h.tools.codex_intent.execute({
      action: 'open',
      source_utterance: 'u1',
      quote: '把模块 A 和模块 B 按顺序改完',
      tag: '把模块A和模块B改完',
    }, { agent });

    // 提交同目的两节点写链 A -> B
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      intent_id: 'I1',
      nodes: [
        { id: 'A', task: '改造模块 A 并更新 a.txt 文件内容', acceptance, write: true, scope: ['a.txt'] },
        { id: 'B', depends_on: ['A'], task: '改造模块 B 并更新 b.txt 文件内容', acceptance, write: true, scope: ['b.txt'] },
      ],
    }, { agent });
    const jobA = sub.dispatched[0].job_id;
    await h.finishJob(jobA, { files_changed: [{ path: 'a.txt', change: 'modified' }] });

    // 此时 B 还在 DAG 里处于 pending；规划端提前对 A 调 codex_review(verified)
    // mergeIntentGate 必须检测到活跃 DAG 中目的 I1 还有待派节点 B，暂缓合并回 main！
    const rev = await h.tools.codex_review.execute({
      job_id: jobA,
      status: 'verified',
      criteria: acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: '核验 A 通过' })),
    }, { agent });
    assert.match(rev.next ?? '', /目的 I1 在活跃 DAG 中还有未完成节点（B），暂不合并回 main/);
  } finally {
    h.dispose();
  }
});

test('update_goal(complete) is blocked while active DAG has unfinished nodes, and cancel(cancel_running) stops DAG', async () => {
  const h = makeHarness();
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '运行中的只读前置任务 A 检查状态', acceptance, write: false },
        { id: 'B', depends_on: ['A'], task: '待派发的下游任务 B 汇总结果', acceptance, write: false },
      ],
    }, exec);

    const toolsExecute = h.handlers['tools/execute'][0];
    const goalBlocked = await toolsExecute({ name: 'update_goal', agent: exec.agent, arguments: { action: 'complete' } }, async () => ({ ok: true }));
    assert.equal(goalBlocked.isError, true);
    assert.match(goalBlocked.error.message, /活跃 DAG/);

    const cancelled = await h.tools.codex_dag.execute({ action: 'cancel', cancel_running: true }, exec);
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(h.cancels, [sub.dispatched[0].job_id]);
  } finally {
    h.dispose();
  }
});

// ============================================================================
// PR #211 审查必修回归测试（M1–M10 + S2）
// ============================================================================

test('M1: restart claim reads flattened runner list_jobs dag_dispatch_token and fail-closes unfound dispatching without double-dispatch', async () => {
  // Part A: 真实 runner list_jobs 平铺投影（无 context.routing 子对象，仅 context.dag_dispatch_token）能准确认领 JOB-EXISTING，不双派
  const dirA = mkdtempSync(path.join(rootTmp, 'm1a-'));
  const agentA = makeAgent('m1a-sess');
  const validatedA = validateDagSubmit({
    dag_id: 'dag-m1a',
    nodes: [{ id: 'A', task: '执行不可幂等的写盘迁移任务 A', acceptance, write: true, scope: ['src/a.mjs'] }],
  });
  const dagA = createDagRecord(validatedA, { owner: 'm1a-sess', now: Date.now() - DISPATCH_GRACE_MS - 5000 });
  dagA.nodes[0].state = 'dispatching';
  dagA.nodes[0].dispatch_token = 'tok-abc12345';
  dagA.nodes[0].dispatch_attempt_at = Date.now() - DISPATCH_GRACE_MS - 1000;
  mkdirSync(path.join(dirA, 'dags'), { recursive: true });
  writeJsonAtomic(path.join(dirA, 'dags', 'm1a-sess.json'), { owner: 'm1a-sess', active: dagA, archived: [] });

  const existingJob = {
    job_id: 'JOB-EXISTING',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    started_at: Math.floor(Date.now() / 1000) - 35,
    finished_at: Math.floor(Date.now() / 1000) - 5,
    cwd: '/work/project',
    context: {
      owner: 'm1a-sess',
      write: true,
      task: '执行不可幂等的写盘迁移任务 A',
      acceptance,
      routing: { dag_id: 'dag-m1a', dag_node_id: 'A', dag_dispatch_token: 'tok-abc12345' },
    },
    structured: makeReport(acceptance, { files_changed: ['src/a.mjs'] }),
    files_changed: [{ path: 'src/a.mjs', change: 'modified' }],
  };

  const hA = makeHarness({
    stateDir: dirA,
    agents: [agentA],
    preSeedJobs: [existingJob],
    onList(argv) {
      if (argv.includes('--status') || !argv.includes('--owner') || argv[argv.indexOf('--limit') + 1] !== '5000') return;
      if (argv[argv.indexOf('--offset') + 1] === '0') return { jobs: [{ job_id: 'UNRELATED' }], total: 2, next_offset: 1 };
      return { jobs: [runnerListProjection(structuredClone(existingJob), { includeDagFields: true })], total: 2, next_offset: null };
    },
    listProjection: { includeDagFields: true },
  });
  try {
    await new Promise(r => setTimeout(r, 80));
    assert.equal(hA.starts.filter(s => !s.payload.context?.verification_of).length, 0, '必须通过平铺 dag_dispatch_token 认领已有写单，绝不双派');
    const stA = await hA.tools.codex_dag.execute({ action: 'status' }, { agent: agentA });
    assert.match(stA.summary, /JOB-EXISTING/);
  } finally {
    hA.dispose();
  }

  // Part B: 即使 runner 中查不到该 token（或旧版 runner 未投影），超时后也必须停在 dispatching(dispatch_unconfirmed)，绝不退回 ready 双派
  const dirB = mkdtempSync(path.join(rootTmp, 'm1b-'));
  const agentB = makeAgent('m1b-sess');
  const dagB = createDagRecord(validatedA, { owner: 'm1b-sess', now: Date.now() - DISPATCH_GRACE_MS - 5000 });
  dagB.nodes[0].state = 'dispatching';
  dagB.nodes[0].dispatch_token = 'tok-unfound';
  dagB.nodes[0].dispatch_attempt_at = Date.now() - DISPATCH_GRACE_MS - 1000;
  mkdirSync(path.join(dirB, 'dags'), { recursive: true });
  writeJsonAtomic(path.join(dirB, 'dags', 'm1b-sess.json'), { owner: 'm1b-sess', active: dagB, archived: [] });

  const hB = makeHarness({
    stateDir: dirB,
    agents: [agentB],
    preSeedJobs: [existingJob],
    listProjection: { includeDagFields: false },
  });
  try {
    await new Promise(r => setTimeout(r, 80));
    assert.equal(hB.starts.length, 0, '查不到对应单时必须停在 dispatching 交规划端处理，绝不退回 ready 重复派单');
    const stB = await hB.tools.codex_dag.execute({ action: 'status' }, { agent: agentB });
    assert.match(stB.summary, /A \| dispatching .*dispatch_unconfirmed/);
  } finally {
    hB.dispose();
  }
});

test('M2: periodic reconcile during slow Phase 2 never resets dispatching node and Phase 3 binds JOB-1 without double-dispatch', async () => {
  let startCount = 0;
  const dir = mkdtempSync(path.join(rootTmp, 'm2-'));
  const agent = makeAgent('m2-sess');
  const h = makeHarness({
    stateDir: dir,
    agents: [agent],
    config: {
      dagDispatch: { enabled: true, maxNodes: 32, maxConcurrency: 4, reconcileIntervalSeconds: 0.1, queueOverlappingWrites: true },
    },
    async onStart() {
      startCount++;
      if (startCount === 1) {
        const file = path.join(dir, 'dags', 'm2-sess.json');
        const doc = JSON.parse(readFileSync(file, 'utf8'));
        doc.active.nodes[0].dispatch_attempt_at = Date.now() - DISPATCH_GRACE_MS - 5000;
        writeJsonAtomic(file, doc);
        await new Promise(r => setTimeout(r, 200));
      }
      return null;
    },
  });
  try {
    await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [{ id: 'A', task: '执行慢启动写任务验证并发双派竞态', acceptance, write: true, scope: ['src/a.mjs'] }],
    }, { agent });
    assert.equal(h.starts.length, 1, 'Phase 2 进行中对账不得重置节点，也不得触发重复派单');
    const st = await h.tools.codex_dag.execute({ action: 'status' }, { agent });
    assert.match(st.summary, new RegExp(`A \\| running \\| job=${h.starts[0].jobId}`));
  } finally {
    h.dispose();
  }
});

test('M3: worktree merge gate blocks downstream across out-of-order verify, merge_blocked, codex_review, and retained slots', async () => {
  // M3a: 核验单先于执行单结算到达 -> 不得提前置 passed，后续 worktree 冲突到达必须标记 failed 并暂停 B
  const v3a = validateDagSubmit({
    dag_id: 'dag-m3a',
    nodes: [
      { id: 'A', intent_id: 'I1', task: '修改文件 A 并在 worktree 中提交', acceptance, write: true, scope: ['src/a.mjs'] },
      { id: 'B', intent_id: 'I1', depends_on: ['A'], task: '依赖 A 并回成功后再修改文件 B', acceptance, write: true, scope: ['src/b.mjs'] },
    ],
  });
  const dag3a = createDagRecord(v3a, { owner: 'sess-m3a' });
  dag3a.nodes[0].state = 'running';
  dag3a.nodes[0].active_job_id = 'JOB-A';
  dag3a.nodes[0].job_history = ['JOB-A'];
  applyVerificationSettled(
    dag3a,
    'A',
    { job_id: 'JOB-VA', status: 'completed', execution_status: 'completed', report_status: 'valid', report: makeReport(acceptance, { files_changed: [] }), context: { verification_of: 'JOB-A' } },
    { job_id: 'JOB-A', status: 'completed', execution_status: 'completed', report_status: 'valid', report: makeReport(acceptance, { files_changed: ['src/a.mjs'] }) },
    { hasActiveAutoResolve: false },
  );
  assert.notEqual(dag3a.nodes[0].state, 'passed', '执行单尚未完成并回结算前，核验单不得提前放行 A');
  assert.equal(dag3a.nodes[1].state, 'pending');
  applyExecutionSettled(
    dag3a,
    'A',
    { job_id: 'JOB-A', status: 'completed', execution_status: 'completed', report_status: 'valid', report: makeReport(acceptance, { files_changed: ['src/a.mjs'] }) },
    { settled: { skipAutoVerify: true, line: '任务 JOB-A 并回目的分支发生冲突' }, hasWorktreeConflict: true },
  );
  assert.equal(dag3a.nodes[0].state, 'failed');
  assert.equal(dag3a.nodes[1].state, 'paused');

  // M3b: merge_blocked 槽位下核验全 met 绝不能覆写 failed 放行下游 B
  const dir3b = mkdtempSync(path.join(rootTmp, 'm3b-'));
  const ag3b = makeAgent('m3b-sess');
  const h3b = makeHarness({ stateDir: dir3b, agents: [ag3b] });
  try {
    const sub = await h3b.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '写入模块 A 并在独立槽位提交更改', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '依赖 A 已并回目标分支后执行 B', acceptance, write: true, scope: ['src/b.mjs'] },
      ],
    }, { agent: ag3b });
    const jobA = sub.dispatched[0].job_id;
    writeJsonAtomic(path.join(dir3b, 'job-worktrees.json'), {
      slots: [{
        slot_id: 'slot-1', repo: '/work/project', path: '/wt/slot-1', branch: 'job/s/1',
        conv_branch: 'conv/s', job_id: jobA, owner: 'wj-1', status: 'merge_blocked', retained_reason: 'conv_writer_running',
      }],
    });
    await h3b.finishJob(jobA);
    const verifyA = h3b.starts.find(s => s.payload.context?.verification_of === jobA);
    if (verifyA) await h3b.finishJob(verifyA.jobId);
    assert.equal(h3b.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false, 'merge_blocked 槽位未并回前绝不能派出 B');
  } finally {
    h3b.dispose();
  }

  // M3c: conflict 槽位下调用 codex_review(verified) 绝不能放行下游 B
  const dir3c = mkdtempSync(path.join(rootTmp, 'm3c-'));
  const ag3c = makeAgent('m3c-sess');
  const h3c = makeHarness({ stateDir: dir3c, agents: [ag3c], config: { autoVerify: 'off' } });
  try {
    const sub = await h3c.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '写入模块 A 发生 worktree 合并冲突', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '依赖 A 并回成功后才能运行的下游 B', acceptance, write: true, scope: ['src/b.mjs'] },
      ],
    }, { agent: ag3c });
    const jobA = sub.dispatched[0].job_id;
    writeJsonAtomic(path.join(dir3c, 'job-worktrees.json'), {
      slots: [{
        slot_id: 'slot-1', repo: '/work/project', path: '/wt/slot-1', branch: 'job/s/1',
        conv_branch: 'conv/s', job_id: jobA, owner: 'wj-1', status: 'conflict', retained_reason: 'conflict',
      }],
    });
    await h3c.finishJob(jobA);
    await h3c.tools.codex_review.execute({
      job_id: jobA,
      status: 'verified',
      criteria: acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: '复核通过' })),
    }, { agent: ag3c });
    assert.equal(h3c.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false, 'conflict 槽位未解前 codex_review 绝不能放行下游 B');
  } finally {
    h3c.dispose();
  }

  // M3d: retained(unmerged) 槽位必须拦住下游 B
  const dir3d = mkdtempSync(path.join(rootTmp, 'm3d-'));
  const ag3d = makeAgent('m3d-sess');
  const h3d = makeHarness({ stateDir: dir3d, agents: [ag3d] });
  try {
    const sub = await h3d.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '执行前置任务 A 并在工作树留下 retained(unmerged) 槽位', acceptance, write: false },
        { id: 'B', depends_on: ['A'], task: '下游单 B 不应在 A 槽位 retained 时派出', acceptance, write: true, scope: ['src/b.mjs'] },
      ],
    }, { agent: ag3d });
    const jobA = sub.dispatched[0].job_id;
    writeJsonAtomic(path.join(dir3d, 'job-worktrees.json'), {
      slots: [{
        slot_id: 'slot-1', repo: '/work/project', path: '/wt/slot-1', branch: 'job/s/1',
        conv_branch: 'conv/s', job_id: jobA, owner: 'wj-1', status: 'retained', retained_reason: 'unmerged',
      }],
    });
    await h3d.finishJob(jobA);
    assert.equal(h3d.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false, 'retained(unmerged) 槽位必须阻断下游 B');
  } finally {
    h3d.dispose();
  }
});

test('M4: terminal nodes never resurrect, stale round reviews ignored, verification never overrides needs_changes, read-only status never corrupts failed', async () => {
  // M4a: 取消节点 A 后原在跑 JOB-A 完成不得复活 A 或派出 B
  const h4a = makeHarness();
  const exec4a = { agent: h4a.agentMap.get('dag-session') };
  try {
    const sub = await h4a.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '准备被取消的前置只读检查任务 A', acceptance, write: false },
        { id: 'B', depends_on: ['A'], task: '依赖 A 的下游写单 B（A 取消后绝不应派出）', acceptance, write: true, scope: ['src/b.mjs'] },
        { id: 'C', task: '独立分支节点 C 保持整图活跃', acceptance, write: false },
      ],
    }, exec4a);
    const jobA = sub.dispatched.find(d => d.node_id === 'A').job_id;
    await h4a.tools.codex_dag.execute({ action: 'cancel', node_ids: ['A'] }, exec4a);
    await h4a.finishJob(jobA);
    assert.equal(h4a.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false, '已取消节点 A 绝不能复活并派出 B');
    const st = await h4a.tools.codex_dag.execute({ action: 'status' }, exec4a);
    assert.match(st.summary, /A \| cancelled/);
  } finally {
    h4a.dispose();
  }

  // M4b: 旧轮次 JOB-1 复核不得覆盖当前轮次 JOB-2
  const v4b = validateDagSubmit({
    nodes: [
      { id: 'A', task: '执行前置写入任务 A（有两轮返工）', acceptance, write: true, scope: ['src/a.mjs'] },
      { id: 'B', depends_on: ['A'], task: '等待最新轮次 A 通过后才执行的下游 B', acceptance, write: true, scope: ['src/b.mjs'] },
    ],
  });
  const dag4b = createDagRecord(v4b, { owner: 'sess-m4b' });
  dag4b.nodes[0].state = 'failed';
  dag4b.nodes[0].active_job_id = 'JOB-2';
  dag4b.nodes[0].job_history = ['JOB-1', 'JOB-2'];
  dag4b.nodes[1].state = 'paused';
  dag4b.nodes[1].blocked_reason = 'upstream_failed:A';
  applyReviewRecorded(dag4b, 'JOB-1', 'verified');
  assert.equal(dag4b.nodes[0].state, 'failed', '旧轮次 JOB-1 复核不得放行已失败的最新轮次 JOB-2');
  assert.equal(dag4b.nodes[1].state, 'paused');

  // M4c: 规划端记 needs_changes 后，在跑核验单全 met 完成不得覆盖 needs_changes
  const h4c = makeHarness({ config: { closeoutGuard: false } });
  const exec4c = { agent: h4c.agentMap.get('dag-session') };
  try {
    const sub = await h4c.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '写入核心逻辑 A 并触发独立核验', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '依赖 A 验收通过后的下游写单 B', acceptance, write: true, scope: ['src/b.mjs'] },
      ],
    }, exec4c);
    const jobA = sub.dispatched[0].job_id;
    await h4c.finishJob(jobA);
    const verifyA = h4c.starts.find(s => s.payload.context?.verification_of === jobA);
    await h4c.tools.codex_review.execute({
      job_id: jobA,
      status: 'needs_changes',
      notes: '核心逻辑存在竞态缺陷',
      criteria: [
        { index: 1, status: 'not_met', evidence: '存在竞态缺陷' },
        { index: 2, status: 'met', evidence: 'ok' },
      ],
    }, exec4c);
    await h4c.finishJob(verifyA.jobId);
    assert.equal(h4c.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false, '核验结果绝不能覆盖规划端 needs_changes');
    const st = await h4c.tools.codex_dag.execute({ action: 'status' }, exec4c);
    assert.match(st.summary, /A \| failed/);
  } finally {
    h4c.dispose();
  }

  // M4d: 只读 codex_status 不得把已 failed 的节点覆盖回 verifying(running)
  const h4d = makeHarness();
  const exec4d = { agent: h4d.agentMap.get('dag-session') };
  try {
    const sub = await h4d.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '写入代码模块 A 接受独立核验', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '下游单 B 等待 A 通过', acceptance, write: false },
      ],
    }, exec4d);
    const jobA = sub.dispatched[0].job_id;
    await h4d.finishJob(jobA);
    const verifyA = h4d.starts.find(s => s.payload.context?.verification_of === jobA);
    await h4d.finishJob(verifyA.jobId, {
      structured: makeReport(verifyA.payload.context.acceptance, {
        criteria: [{ criterion: 'c1', status: 'not_met', evidence: '核验失败' }],
        files_changed: [],
      }),
    });
    await h4d.tools.codex_status.execute({ job_id: jobA, wait_seconds: 0 }, exec4d);
    const stAfter = await h4d.tools.codex_dag.execute({ action: 'status' }, exec4d);
    assert.match(stAfter.summary, /A \| failed/, '只读 codex_status 不得破坏已 failed 的节点状态');
  } finally {
    h4d.dispose();
  }
});

test('M5: upstream write node ALWAYS forces independent verification even when planner passes high_risk=false', async () => {
  const h = makeHarness({
    onStart(_id, payload) {
      return payload.context?.write ? { files_changed: [{ path: 'docs/spec.md', change: 'modified' }] } : null;
    },
  });
  const exec = { agent: h.agentMap.get('dag-session') };
  try {
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', high_risk: false, task: '编写下游依赖的接口规范 docs/spec.md', acceptance, write: true, scope: ['docs/spec.md'] },
        { id: 'B', depends_on: ['A'], task: '按规范实现业务代码 src/b.mjs', acceptance, write: true, scope: ['src/b.mjs'] },
      ],
    }, exec);
    assert.equal(h.starts[0].payload.context.routing?.high_risk, true, '作为下游前置的写节点即使传 high_risk=false 也必须强制 high_risk=true');
    await h.finishJob(sub.dispatched[0].job_id, {
      files_changed: [{ path: 'docs/spec.md', change: 'modified' }],
    });
    assert.equal(h.starts.some(s => s.payload.context?.verification_of === sub.dispatched[0].job_id), true, '上游写节点必须触发独立核验，不能 riskTier 跳过');
    assert.equal(h.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), false, '核验未完成前绝不能自动派出 B');
  } finally {
    h.dispose();
  }
});

test('verifyPaused releases only clean settled DAG writes, including previously awaiting nodes', () => {
  const validated = validateDagSubmit({ nodes: [
    { id: 'A', task: 'Write the report', acceptance, must_verify: [1], write: true, scope: ['src/a.mjs'] },
    { id: 'B', depends_on: ['A'], task: 'Use the report', acceptance, write: false },
  ] });
  for (const scenario of ['clean', 'awaiting_review', 'cross_intent', 'blocked', 'invalid', 'conflict', 'failed']) {
    const dag = createDagRecord(validated, { owner: 'paused-dag' });
    const [first, second] = dag.nodes;
    if (scenario === 'cross_intent') {
      first.intent_id = 'I1';
      second.intent_id = 'I2';
    }
    first.state = scenario === 'awaiting_review' ? scenario : 'running';
    first.active_job_id = 'JOB-A';
    const report = makeReport();
    if (scenario === 'blocked') report.criteria[0].status = 'blocked';
    const job = { job_id: 'JOB-A', status: scenario === 'failed' ? 'failed' : 'completed',
      report: scenario === 'invalid' ? null : report, context: { acceptance, must_verify: [1] } };
    applyExecutionSettled(dag, 'A', job, { verifyPaused: true, autoVerifyMode: 'off', hasWorktreeConflict: scenario === 'conflict' });
    if (['clean', 'awaiting_review', 'cross_intent'].includes(scenario)) {
      assert.equal(first.state, 'passed', scenario);
      assert.equal(first.verify_status, '未核验（核验已暂停）');
      assert.equal(second.state, 'ready');
    } else {
      assert.equal(first.state, 'failed', scenario);
      assert.notEqual(second.state, 'ready');
    }
  }
});

test('verifyPaused skips DAG catch-up verification and dispatches the dependent task', async () => {
  const dir = mkdtempSync(path.join(rootTmp, 'paused-'));
  const owner = 'paused-session';
  const dag = createDagRecord(validateDagSubmit({ dag_id: 'dag-paused', nodes: [
    { id: 'A', task: 'Write the report', acceptance, write: true, scope: ['src/a.mjs'] },
    { id: 'B', depends_on: ['A'], task: 'Use the report', acceptance, write: false },
  ] }), { owner });
  Object.assign(dag.nodes[0], { state: 'awaiting_review', active_job_id: 'JOB-A', job_history: ['JOB-A'] });
  mkdirSync(path.join(dir, 'dags'), { recursive: true });
  writeJsonAtomic(path.join(dir, 'dags', `${owner}.json`), { owner, active: dag, archived: [] });
  const preSeedJobs = [{ job_id: 'JOB-A', status: 'completed', execution_status: 'completed', report_status: 'valid',
    verification_status: 'unreviewed', cwd: '/work/project', sandbox: 'workspace-write', finished_at: Date.now() / 1000 + 60,
    context: { owner, write: true, acceptance, must_verify: [1], task: 'Write the report', routing: { dag_id: dag.dag_id, dag_node_id: 'A' } },
    structured: makeReport() }];
  const check = makeHarness({ stateDir: dir, agents: [], config: { verifyPaused: true, autoVerify: 'flagged' }, preSeedJobs });
  assert.match(check.tools.codex_dag.description, /执行报告/);
  assert.doesNotMatch(check.tools.codex_dag.description, /核验通过/);
  try {
    await check.emitAgentCreated(makeAgent(owner));
    assert.deepEqual(check.starts.map(start => start.payload.context.routing?.dag_node_id), ['B']);
    assert.ok(!check.starts.some(start => start.payload.context.verification_of));
  } finally {
    check.dispose();
  }
});

test('M6: offline-completed write node before agent/created recovers and dispatches verification once agent/created fires', async () => {
  const dir = mkdtempSync(path.join(rootTmp, 'm6-'));
  const validated = validateDagSubmit({
    dag_id: 'dag-m6',
    nodes: [
      { id: 'A', task: '离线期间完工的上游写单 A', acceptance, write: true, scope: ['src/a.mjs'] },
      { id: 'B', depends_on: ['A'], task: '等待 A 自动核验通过后的下游单 B', acceptance, write: false },
    ],
  });
  const dag = createDagRecord(validated, { owner: 'm6-sess' });
  dag.nodes[0].state = 'running';
  dag.nodes[0].active_job_id = 'JOB-A';
  dag.nodes[0].job_history = ['JOB-A'];
  mkdirSync(path.join(dir, 'dags'), { recursive: true });
  writeJsonAtomic(path.join(dir, 'dags', 'm6-sess.json'), { owner: 'm6-sess', active: dag, archived: [] });

  const nowSec = Math.floor(Date.now() / 1000);
  writeJsonAtomic(path.join(dir, 'auto-verify-since.json'), { since: nowSec - 3600 });
  const preSeedJobs = [{
    job_id: 'JOB-A', status: 'completed', execution_status: 'completed', report_status: 'valid',
    verification_status: 'unreviewed', started_at: nowSec - 30, finished_at: nowSec - 5,
    cwd: '/work/project', log_dir: '/runner/jobs/JOB-A', sandbox: 'workspace-write', scope: ['src/a.mjs'], scope_paths: ['/work/project/src/a.mjs'],
    context: { owner: 'm6-sess', write: true, acceptance, task: '离线期间完工的上游写单 A', routing: { dag_id: 'dag-m6', dag_node_id: 'A', high_risk: true } },
    structured: makeReport(acceptance, { files_changed: ['src/a.mjs'] }),
    files_changed: [{ path: 'src/a.mjs', change: 'modified' }],
  }];

  const h = makeHarness({ stateDir: dir, agents: [], preSeedJobs });
  try {
    await new Promise(r => setTimeout(r, 80));
    await h.emitAgentCreated(makeAgent('m6-sess'));
    const verifyA = h.starts.find(s => s.payload.context?.verification_of === 'JOB-A');
    assert.ok(verifyA, 'agent/created 后必须为离线完工的上游写单补派独立核验');
    await h.finishJob(verifyA.jobId);
    const startB = h.starts.find(s => s.payload.context.routing?.dag_node_id === 'B');
    assert.ok(startB, '补派核验全 met 通过后必须自动派出下游 B');
  } finally {
    h.dispose();
  }
});

test('M7: disposed old instance after hot-reload never writes to dags/<owner>.json', async () => {
  const dir = mkdtempSync(path.join(rootTmp, 'm7-'));
  const effects = [];
  const tools = {};
  const finishWaiters = new Map();
  const startedJobs = new Map();
  const jobsService = makeJobsService();
  const ag = makeAgent('m7-sess');
  const run = async (_cfg, argv, opts = {}) => {
    if (argv[0] === 'start') {
      const payload = JSON.parse(opts.stdin);
      const id = 'JOB-HOT-1';
      const rec = {
        job_id: id, status: 'running', execution_status: 'running', verification_status: 'unreviewed',
        started_at: Math.floor(Date.now() / 1000), engine: 'codex', cwd: '/work/project', sandbox: 'workspace-write',
        log_dir: `/runner/${id}`, context: payload.context, scope: ['src/a.mjs'], scope_paths: ['/work/project/src/a.mjs'],
        files_changed: [{ path: 'src/a.mjs', change: 'modified' }],
      };
      startedJobs.set(id, rec);
      return structuredClone(rec);
    }
    if (argv[0] === 'status') {
      const rec = startedJobs.get(argv[1]);
      if (rec?.status === 'running' && argv.includes('--wait') && argv[argv.indexOf('--wait') + 1] !== '0') {
        return new Promise(resolve => {
          finishWaiters.set(argv[1], () => {
            const done = {
              ...rec, status: 'completed', execution_status: 'completed', report_status: 'valid',
              finished_at: Math.floor(Date.now() / 1000) + 5,
              structured: makeReport(acceptance, { files_changed: ['src/a.mjs'] }),
            };
            startedJobs.set(argv[1], done);
            resolve(structuredClone(done));
          });
        });
      }
      return structuredClone(rec);
    }
    if (argv[0] === 'list') return { jobs: [...startedJobs.values()], total: startedJobs.size };
    if (argv[0] === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    if (argv[0] === 'products') return { status: 'completed', owner: argv[2], paths: [] };
    return {};
  };
  apply({
    tools: { register(t) { tools[t.name] = t; }, guard() {}, get(n) { return tools[n]; } },
    logger: { warn() {}, info() {} },
    on() {},
    effect(fn) { const c = fn(); if (typeof c === 'function') effects.push(c); },
    get(k) { return k === 'jobs' ? jobsService : k === 'agents' ? { get: () => ag, list: () => [ag] } : undefined; },
  }, {
    stateDir: dir, workspaces: ['/work'], allowHostAccess: true, waitSeconds: 0,
    autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 },
    dagDispatch: { enabled: true, maxNodes: 32, maxConcurrency: 4, reconcileIntervalSeconds: 0, queueOverlappingWrites: false },
  }, run);

  await tools.codex_dag.execute({
    action: 'submit',
    nodes: [
      { id: 'A', task: '热重载前派出的上游写单 A', acceptance, write: true, scope: ['src/a.mjs'] },
      { id: 'B', depends_on: ['A'], task: '等待 A 核验通过后的下游单 B', acceptance, write: false },
    ],
  }, { agent: ag });
  while (!finishWaiters.has('JOB-HOT-1')) await new Promise(r => setTimeout(r, 10));

  for (const fn of effects.splice(0)) fn();
  const before = JSON.parse(readFileSync(path.join(dir, 'dags', 'm7-sess.json'), 'utf8'));

  const bg = jobsService.list()[0];
  finishWaiters.get('JOB-HOT-1')();
  await bg.done;
  await new Promise(r => setTimeout(r, 30));

  const afterDoc = JSON.parse(readFileSync(path.join(dir, 'dags', 'm7-sess.json'), 'utf8'));
  assert.equal(afterDoc.active.revision, before.active.revision, 'disposed 旧实例绝不能再写盘修改 revision');
  assert.equal(afterDoc.active.nodes[0].state, 'running', 'disposed 旧实例绝不能篡改磁盘上的节点状态');
});

test('M8: verification fallback keeps active_job_id intact, codex_continue/fallback preserve high_risk, and sync-completed rework advances immediately', async () => {
  // M8a: 核验单走 fallbackOnFailure 时只更新 verify_job_id，不得破坏 active_job_id，V2 通过后自动派出 B
  const h8a = makeHarness({ config: { gemini: { command: 'C:\\tools\\agy.exe' }, geminiFallback: true } });
  const exec8a = { agent: h8a.agentMap.get('dag-session') };
  try {
    const sub = await h8a.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '上游写单 A 完成后由 Codex 核验并模拟核验单故障接替', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '等待 A 核验通过后的下游单 B', acceptance, write: false },
      ],
    }, exec8a);
    const jobA = sub.dispatched[0].job_id;
    await h8a.finishJob(jobA);
    const verify1 = h8a.starts.find(s => s.payload.context?.verification_of === jobA);
    h8a.startedJobs.get(verify1.jobId).engine = 'codex';
    await h8a.finishJob(verify1.jobId, {
      engine: 'codex', status: 'failed', execution_status: 'failed',
      error: 'upstream timeout', error_kind: 'upstream_timeout', fallback_safe: true,
    });
    const verify2 = h8a.starts.find(s => s.payload.context?.fallback_of === verify1.jobId || s.payload.context?.continuation?.parent_job_id === verify1.jobId);
    assert.ok(verify2);
    const stMid = await h8a.tools.codex_dag.execute({ action: 'status' }, exec8a);
    assert.match(stMid.summary, new RegExp(`A \\| verifying \\| job=${jobA} \\| verify=${verify2.jobId}`), '核验单接替不得覆写 active_job_id');
    await h8a.finishJob(verify2.jobId);
    const startB = h8a.starts.find(s => s.payload.context.routing?.dag_node_id === 'B');
    assert.ok(startB, '接替核验单 V2 全 met 后必须自动派出下游 B');
  } finally {
    h8a.dispose();
  }

  // M8b-1: codex_continue 必须保留 high_risk=true，使返工单自动触发独立核验并自动解锁下游 B
  const h8b1 = makeHarness();
  const exec8b1 = { agent: h8b1.agentMap.get('dag-session') };
  try {
    const sub = await h8b1.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '实现模块 A 的核心功能并测试通过', acceptance, write: true, scope: ['src/a.mjs'] },
        { id: 'B', depends_on: ['A'], task: '在 A 返工并通过核验后自动执行的下游 B', acceptance, write: false },
      ],
    }, exec8b1);
    const jobA1 = sub.dispatched[0].job_id;
    await h8b1.finishJob(jobA1, { status: 'failed', execution_status: 'failed', error: 'fail', error_kind: 'task_failed' });
    const cont = await h8b1.tools.codex_continue.execute({ job_id: jobA1, resolution: '修复问题后重试' }, exec8b1);
    const jobA2 = cont.job_id;
    const startA2 = h8b1.starts.find(s => s.jobId === jobA2);
    assert.equal(startA2.payload.context.routing?.high_risk, true, 'codex_continue 必须保留 routing.high_risk=true');
    await h8b1.finishJob(jobA2);
    const verifyA2 = h8b1.starts.find(s => s.payload.context?.verification_of === jobA2);
    assert.ok(verifyA2, '返工单 A2 完工后必须自动派出独立核验');
    await h8b1.finishJob(verifyA2.jobId);
    assert.ok(h8b1.starts.find(s => s.payload.context.routing?.dag_node_id === 'B'), '返工单核验全 met 后自动解锁并派出 B');
  } finally {
    h8b1.dispose();
  }

  // M8b-2: 同步完工的 codex_continue 返工单不能卡在 running，必须立即推进并派出下游 B
  let syncRework = false;
  const h8b2 = makeHarness({
    onStart(_id, payload) {
      if (syncRework) {
        return {
          status: 'completed', execution_status: 'completed', report_status: 'valid',
          finished_at: Math.floor(Date.now() / 1000) + 2,
          structured: makeReport(payload.context.acceptance, { files_changed: [] }),
        };
      }
      return null;
    },
  });
  const exec8b2 = { agent: h8b2.agentMap.get('dag-session') };
  try {
    const sub = await h8b2.tools.codex_dag.execute({
      action: 'submit',
      nodes: [
        { id: 'A', task: '执行只读检查单 A 验证同步返工竞态', acceptance, write: false },
        { id: 'B', depends_on: ['A'], task: '等待 A 返工通过后的下游单 B', acceptance, write: false },
      ],
    }, exec8b2);
    const jobA1 = sub.dispatched[0].job_id;
    await h8b2.finishJob(jobA1, { status: 'failed', execution_status: 'failed', error: 'err', error_kind: 'task_failed' });
    syncRework = true;
    const cont = await h8b2.tools.codex_continue.execute({ job_id: jobA1, resolution: '同步完工的返工轮次' }, exec8b2);
    assert.equal(cont.status, 'completed');
    const st = await h8b2.tools.codex_dag.execute({ action: 'status' }, exec8b2);
    assert.match(st.summary, new RegExp(`A \\| passed \\| job=${cont.job_id}`), '同步完工返工单绝不能卡在 running');
    assert.ok(h8b2.starts.some(s => s.payload.context.routing?.dag_node_id === 'B'), '同步完工返工单通过后必须自动派出下游 B');
  } finally {
    h8b2.dispose();
  }
});

test('M9: mergeIntentGate counts paused (and all non-terminal) DAG nodes as unfinished and blocks premature merge', async () => {
  const repoDir = mkdtempSync(path.join(rootTmp, 'm9-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(path.join(repoDir, 'a.txt'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const dir = mkdtempSync(path.join(rootTmp, 'm9-state-'));
  const agent = makeAgent('m9-sess', {
    cwd: repoDir,
    log: [{ type: 'user/message', time: Date.now() - 1000, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '把模块 A 和模块 B 都改完再合并' }] } }],
  });
  const h = makeHarness({
    stateDir: dir,
    agents: [agent],
    config: {
      workspaces: [repoDir],
      worktree: { repos: [repoDir], root: path.join(rootTmp, 'm9-wt'), maxUntracked: 200, perJob: true, maxJobPool: 4 },
      autoVerify: 'off',
    },
  });
  try {
    await h.tools.codex_intent.execute({
      action: 'open', source_utterance: 'u1', quote: '把模块 A 和模块 B 都改完再合并', tag: '模块A和模块B改完',
    }, { agent });
    const sub = await h.tools.codex_dag.execute({
      action: 'submit',
      intent_id: 'I1',
      nodes: [
        { id: 'A', task: '完成 I1 的前半部分改造 A', acceptance, write: true, scope: ['a.txt'] },
        { id: 'X', task: '独立检查节点 X 失败将导致 B 暂停', acceptance, write: false },
        { id: 'B', depends_on: ['A', 'X'], task: '完成 I1 的后半部分改造 B', acceptance, write: true, scope: ['b.txt'] },
      ],
    }, { agent });
    const jobA = sub.dispatched.find(d => d.node_id === 'A').job_id;
    const jobX = sub.dispatched.find(d => d.node_id === 'X').job_id;
    await h.finishJob(jobX, { status: 'failed', execution_status: 'failed', error: 'check failed', error_kind: 'task_failed' });
    await h.finishJob(jobA, { files_changed: [{ path: 'a.txt', change: 'modified' }] });

    const rev = await h.tools.codex_review.execute({
      job_id: jobA,
      status: 'verified',
      criteria: acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: '核验 A 通过' })),
    }, { agent });
    assert.match(rev.next ?? '', /目的 I1 在活跃 DAG 中还有.*节点（.*B.*），暂不合并回 main/, 'paused 节点 B 必须拦住目的 I1 合并');
  } finally {
    h.dispose();
  }
});

test('M10: reconcileDagForOwner re-validates dag_id after await and read-only dagStore.load never mutates disk', async () => {
  // M10a: 跨 await 校验 dag_id，防止旧图对账串写新图同名节点 A 并误派 B
  const dirA = mkdtempSync(path.join(rootTmp, 'm10a-'));
  const agA = makeAgent('m10a-sess');
  const v1 = validateDagSubmit({
    dag_id: 'dag-old',
    nodes: [{ id: 'A', task: '旧图 dag-old 的节点 A 任务', acceptance, write: false }],
  });
  const dag1 = createDagRecord(v1, { owner: 'm10a-sess' });
  dag1.nodes[0].state = 'running';
  dag1.nodes[0].active_job_id = 'JOB-OLD';
  dag1.nodes[0].job_history = ['JOB-OLD'];
  mkdirSync(path.join(dirA, 'dags'), { recursive: true });
  writeJsonAtomic(path.join(dirA, 'dags', 'm10a-sess.json'), { owner: 'm10a-sess', active: dag1, archived: [] });

  let swapped = false;
  const hA = makeHarness({
    stateDir: dirA,
    agents: [agA],
    preSeedJobs: [{
      job_id: 'JOB-OLD', status: 'completed', execution_status: 'completed', report_status: 'valid',
      started_at: Math.floor(Date.now() / 1000) - 20, finished_at: Math.floor(Date.now() / 1000) - 5,
      cwd: '/work/project', context: { owner: 'm10a-sess', write: false, acceptance, task: '旧图任务' },
      structured: makeReport(acceptance, { files_changed: [] }), files_changed: [],
    }],
    async onStatus(id, _argv, jobs) {
      if (id !== 'JOB-OLD') return undefined;
      if (!swapped) {
        swapped = true;
        const v2 = validateDagSubmit({
          dag_id: 'dag-new',
          nodes: [
            { id: 'PRE', task: '新图的前置门禁任务 PRE（尚未完成）', acceptance, write: false },
            { id: 'A', depends_on: ['PRE'], task: '新图 dag-new 的节点 A（依赖 PRE，绝不能直接通过）', acceptance, write: false },
            { id: 'B', depends_on: ['A'], task: '新图 dag-new 的下游写单 B', acceptance, write: true, scope: ['src/b.mjs'] },
          ],
        });
        const d2 = createDagRecord(v2, { owner: 'm10a-sess' });
        writeJsonAtomic(path.join(dirA, 'dags', 'm10a-sess.json'), { owner: 'm10a-sess', active: d2, archived: [dag1] });
      }
      return jobs.get(id);
    },
  });
  try {
    await new Promise(r => setTimeout(r, 100));
    const st = await hA.tools.codex_dag.execute({ action: 'status' }, { agent: agA });
    assert.equal(st.dag_id, 'dag-new');
    assert.doesNotMatch(st.summary, /A \| passed \| job=JOB-OLD/, '旧图对账绝不能串写新图的同名节点 A');
    assert.equal(hA.starts.some(s => s.payload.context.routing?.dag_id === 'dag-new' && s.payload.context.routing?.dag_node_id === 'B'), false, '绝不能绕过 PRE 误派新图下游 B');
  } finally {
    hA.dispose();
  }

  // M10b: 无锁只读 load() / pendingNodesForIntent() 绝不能写盘、删旧文件或递增 revision
  const dirB = mkdtempSync(path.join(rootTmp, 'm10b-'));
  const dagB = createDagRecord(validateDagSubmit({
    dag_id: 'dag-m10b',
    nodes: [{ id: 'A', task: '交接前 S1 提交的任务节点 A', acceptance, write: false }],
  }), { owner: 'sess-old' });
  mkdirSync(path.join(dirB, 'dags'), { recursive: true });
  writeJsonAtomic(path.join(dirB, 'dags', 'sess-old.json'), { owner: 'sess-old', active: dagB, archived: [] });
  writeJsonAtomic(path.join(dirB, 'handover.json'), {
    links: { 'sess-new': { from: 'sess-old', at: new Date().toISOString() } },
  });
  const store = createDagStore({ directory: dirB, aliases: createAliases(dirB) });
  store.pendingNodesForIntent('sess-new', 'I1');
  assert.equal(existsSync(path.join(dirB, 'dags', 'sess-old.json')), true, '无锁只读查询不得删除旧文件');
  assert.equal(existsSync(path.join(dirB, 'dags', 'sess-new.json')), false, '无锁只读查询不得写盘创建新文件');
  const diskOld = JSON.parse(readFileSync(path.join(dirB, 'dags', 'sess-old.json'), 'utf8'));
  assert.equal(diskOld.active.revision, 1, '无锁只读查询不得递增 revision');
});

test('S2: validateDagSubmit rejects Object.prototype property names like __proto__, constructor, toString as node IDs', () => {
  for (const badId of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'prototype']) {
    assert.throws(
      () => validateDagSubmit({
        nodes: [{ id: badId, task: `尝试使用原型键 ${badId} 作为节点 ID`, acceptance, write: false }],
      }),
      /保留关键字|无效/,
      `节点 ID ${badId} 必须被拒绝`,
    );
  }
});

test('refusal direct_delivered review unlocks paused downstream DAG nodes and preserves paused verify_status', () => {
  const validated = validateDagSubmit({
    nodes: [
      { id: 'A', task: '执行上游写任务节点 A 并产出文件', acceptance, write: true, scope: ['src/a.mjs'] },
      { id: 'B', depends_on: ['A'], task: '依赖 A 的下游任务 B', acceptance, write: false },
    ],
  });
  const dag = createDagRecord(validated, { owner: 'dag-refusal-owner' });
  const [nodeA, nodeB] = dag.nodes;
  nodeA.state = 'running';
  nodeA.active_job_id = 'JOB-REFUSED-A';
  // 1) Gemini refusal fails node A and pauses downstream B.
  const refusedJob = {
    job_id: 'JOB-REFUSED-A', status: 'failed', error_kind: 'model_refused',
    context: { acceptance },
  };
  applyExecutionSettled(dag, 'A', refusedJob, { verifyPaused: true, autoVerifyMode: 'off' });
  assert.equal(nodeA.state, 'failed');
  assert.equal(nodeA.failure_reason, 'model_refused');
  assert.equal(nodeB.state, 'paused');
  assert.equal(nodeB.blocked_reason, 'upstream_failed:A');

  // 2) After closePermit records accepted_deviations (direct_delivered + reportAccepted), node A passes and B unlocks to ready.
  const reviewRes = applyReviewRecorded(dag, 'JOB-REFUSED-A', 'accepted_deviations', { reportAccepted: true });
  assert.equal(reviewRes.changed, true);
  assert.equal(nodeA.state, 'passed');
  assert.equal(nodeA.verify_status, '未核验（核验已暂停）');
  assert.equal(nodeB.state, 'ready');
  assert.equal(nodeB.blocked_reason, null);

  // 3) Replay of execution settled for a failed node already closed via direct_delivered also unlocks downstream.
  const dag2 = createDagRecord(validated, { owner: 'dag-refusal-replay' });
  dag2.nodes[0].state = 'failed';
  dag2.nodes[0].active_job_id = 'JOB-REFUSED-2';
  dag2.nodes[1].state = 'paused';
  dag2.nodes[1].blocked_reason = 'upstream_failed:A';
  const closedRefusedJob = {
    job_id: 'JOB-REFUSED-2', status: 'failed', error_kind: 'model_refused',
    verification_status: 'accepted_deviations',
    verification: { planner_resolution: { outcome: 'direct_delivered', report_accepted: true } },
    context: { acceptance },
  };
  const replay = applyExecutionSettled(dag2, 'A', closedRefusedJob, { verifyPaused: true, autoVerifyMode: 'off' });
  assert.equal(replay.changed, true);
  assert.equal(dag2.nodes[0].state, 'passed');
  assert.equal(dag2.nodes[0].verify_status, '未核验（核验已暂停）');
  assert.equal(dag2.nodes[1].state, 'ready');
});
