import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Follow verify.test.mjs harness conventions: isolate LOCALAPPDATA and control runner calls directly.
const localAppData = mkdtempSync(path.join(tmpdir(), 'conductor-batch-test-'));
after(() => {
  assert.equal(path.dirname(localAppData), path.resolve(tmpdir()));
  rmSync(localAppData, { recursive: true, force: true });
});

const { apply } = await import('./index.mjs');
const exec = { agent: { id: 'batch-session', session: { header: { cwd: '/work/project' }, log: [] } } };
const acceptance = ['完成目标任务并给出出处', '核对输出内容无误'];

function report(criteria = acceptance, overrides = {}) {
  return {
    summary: '已完成任务并核对结果',
    criteria: criteria.map(criterion => ({ criterion, status: 'met', evidence: 'docs/out.md:10 与源码相符' })),
    files_changed: [],
    deviations: [],
    unresolved: [],
    blockers: [],
    ...overrides,
  };
}

function makeHarness({ config = {}, running = false, jobs, listed, statuses = {}, onStart } = {}) {
  const tools = {};
  const handlers = {};
  const calls = [];
  const starts = [];
  let seq = 0;
  const startedJobs = new Map();
  const finishWaiters = new Map();

  const run = async (_config, argv, options = {}) => {
    calls.push({ argv, ...options });
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const jobId = `JOB-${++seq}`;
      const scopes = [];
      for (let i = 0; i < argv.length - 1; i++) {
        if (argv[i] === '--scope') scopes.push(argv[i + 1]);
      }
      const cwd = argv.includes('--cwd') ? argv[argv.indexOf('--cwd') + 1] : '/work/project';
      const engine = argv.includes('--engine') ? argv[argv.indexOf('--engine') + 1] : 'codex';
      const record = {
        job_id: jobId,
        status: running ? 'running' : 'completed',
        execution_status: running ? 'running' : 'completed',
        engine,
        cwd,
        sandbox: argv.includes('--sandbox') ? argv[argv.indexOf('--sandbox') + 1] : 'read-only',
        log_dir: `/runner/jobs/${jobId}`,
        context: payload.context,
        scope: scopes,
        scope_paths: scopes.map(s => path.posix.resolve(cwd, s)),
        structured: running ? undefined : report(payload.context.acceptance),
        files_changed: [],
        ...(onStart ? onStart(jobId, payload, argv) : {}),
      };
      starts.push({ jobId, argv, payload, record });
      startedJobs.set(jobId, record);
      return structuredClone(record);
    }
    if (argv[0] === 'status') {
      const id = argv[1];
      if (statuses[id]) return structuredClone(typeof statuses[id] === 'function' ? statuses[id](argv) : statuses[id]);
      const rec = startedJobs.get(id);
      if (rec) {
        if (rec.status === 'running' && argv[3] === '20') {
          return new Promise(resolve => {
            finishWaiters.set(id, (final) => {
              const done = { ...rec, status: 'completed', structured: report(rec.context.acceptance), ...final };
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
      if (listed) return listed(argv, startedJobs);
      const all = [...startedJobs.values(), ...Object.values(statuses).filter(v => v && typeof v === 'object')];
      const filtered = argv.includes('--status')
        ? all.filter(j => (j.execution_status ?? j.status) === argv[argv.indexOf('--status') + 1])
        : all;
      return { jobs: filtered.map(j => structuredClone(j)), total: filtered.length };
    }
    if (argv[0] === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    if (argv[0] === 'review') return { verification_status: JSON.parse(options.stdin).status };
    if (argv[0] === 'products') return { status: 'completed', owner: argv[2], paths: [] };
    if (argv[0] === 'summary') return { groups: [], usage_total: {} };
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };

  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  try {
    apply({
      tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
      logger: { warn() {}, info() {} },
      on(name, handler) { handlers[name] = handler; },
      get(key) { return key === 'jobs' ? jobs : undefined; },
    }, {
      workspaces: ['/work'],
      allowHostAccess: true,
      autoVerify: 'off',
      waitSeconds: 0,
      model: 'test-model',
      effort: 'high',
      ...config,
    }, run);
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
  }

  return {
    tools,
    calls,
    starts,
    handlers,
    startedJobs,
    finishJob(id, overrides = {}) {
      const fn = finishWaiters.get(id);
      if (fn) fn(overrides);
    },
  };
}

// ============================================================================
// Item 1: codex_run_batch
// ============================================================================
test('Item 1: codex_run_batch validates jobs count (1..8), documents batch preference, and dispatches through codex_run guards', async () => {
  const h = makeHarness();
  assert.ok(h.tools.codex_run_batch, 'codex_run_batch tool must be registered');
  assert.match(h.tools.codex_run_batch.description, /2 张以上.*独立.*就绪.*优先/);
  assert.equal(h.tools.codex_run_batch.parameters.properties.jobs.maxItems, 8);

  const validItem = (n, extra = {}) => ({
    task: `执行第 ${n} 个独立只读检查任务并记录证据`,
    acceptance,
    write: false,
    ...extra,
  });

  await assert.rejects(h.tools.codex_run_batch.execute({ jobs: [] }, exec), /1–8|1-8|非空/);
  await assert.rejects(
    h.tools.codex_run_batch.execute({ jobs: Array.from({ length: 9 }, (_, i) => validItem(i + 1)) }, exec),
    /8/,
  );

  // Partial rejection: item 1 fails codex_run validation (missing write / invalid task), items 0 and 2 still dispatch without rollback.
  const res = await h.tools.codex_run_batch.execute({
    jobs: [
      validItem(1),
      { task: 'short', acceptance, write: false }, // rejected by codex_run validateRun
      validItem(3),
    ],
  }, exec);

  assert.equal(res.results.length, 3);
  assert.equal(res.results[0].index, 0);
  assert.equal(res.results[0].job_id, 'JOB-1');
  assert.equal(res.results[0].error, undefined);

  assert.equal(res.results[1].index, 1);
  assert.equal(res.results[1].job_id, undefined);
  assert.match(res.results[1].error, /task/);

  assert.equal(res.results[2].index, 2);
  assert.equal(res.results[2].job_id, 'JOB-2');
  assert.equal(res.results[2].error, undefined);

  assert.equal(h.starts.length, 2, 'only the 2 valid jobs must be started');
});

test('Item 1: codex_run_batch enforces codex_run guards (e.g. closeoutGuard / allowHostAccess) and cannot bypass preflight', async () => {
  const unreviewed = {
    job_id: 'OLD-1',
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
    report_status: 'valid',
    finished_at: Math.floor(Date.now() / 1000) + 60,
    started_at: Math.floor(Date.now() / 1000) + 30,
    cwd: '/work/project',
    context: { owner: exec.agent.id, task: '旧任务', acceptance, write: true },
    structured: report(acceptance, { criteria: [{ criterion: acceptance[0], status: 'not_met', evidence: 'e' }, { criterion: acceptance[1], status: 'met', evidence: 'e' }] }),
  };
  const h = makeHarness({
    config: { allowHostAccess: false, closeoutGuard: true },
    statuses: { 'OLD-1': unreviewed },
  });
  const res = await h.tools.codex_run_batch.execute({
    jobs: [
      { task: '尝试绕过 host_access 护栏启动任务', acceptance, write: false, host_access: true },
      { task: '尝试绕过收尾护栏派发新的独立只读单', acceptance, write: false },
    ],
  }, exec);
  assert.equal(h.starts.length, 0);
  assert.match(res.results[0].error, /allowHostAccess/);
  assert.match(res.results[1].error, /OLD-1/);
});

test('Item 1: codex_run_batch dispatches overlapping write scopes normally and notes which items queue on write lock', async () => {
  const h = makeHarness({ running: true, config: { defaultHostAccess: true } });
  const res = await h.tools.codex_run_batch.execute({
    jobs: [
      { task: '修改 docs/a.md 补充接口说明章节', acceptance, write: true, host_access: true, scope: ['docs/a.md'] },
      { task: '修改 docs/a.md 补充示例章节并核对格式', acceptance, write: true, host_access: true, scope: ['docs/a.md'] },
      { task: '修改 docs/b.md 补充配置说明章节', acceptance, write: true, host_access: true, scope: ['docs/b.md'] },
    ],
  }, exec);

  assert.equal(h.starts.length, 3, 'all 3 write jobs must be dispatched normally');
  assert.deepEqual(res.results.map(r => r.job_id), ['JOB-1', 'JOB-2', 'JOB-3']);
  const rendered = h.tools.codex_run_batch.output.render({}, res)[0].text;
  assert.match(rendered, /写锁.*排队/);
  // Item index 1 (JOB-2) overlaps with item index 0 (JOB-1); item index 2 (JOB-3) is disjoint.
  assert.ok(Array.isArray(res.write_lock_queued), 'write_lock_queued summary must be present');
  assert.ok(res.write_lock_queued.some(q => q.index === 1 && q.job_id === 'JOB-2'));
  assert.ok(!res.write_lock_queued.some(q => q.index === 2 && q.job_id === 'JOB-3'));
  assert.match(rendered, /JOB-2/);
});
