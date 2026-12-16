import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Follow verify.test.mjs harness conventions: isolate LOCALAPPDATA and control runner calls directly.
const localAppData = mkdtempSync(path.join(tmpdir(), 'conductor-batch-test-'));
after(() => {
  assert.equal(path.dirname(localAppData), path.resolve(tmpdir()));
  rmSync(localAppData, { recursive: true, force: true });
});

const { apply, riskTierSampled } = await import('./index.mjs');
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
      const all = [
        ...startedJobs.values(),
        ...Object.values(statuses).map(v => typeof v === 'function' ? v(argv) : v).filter(v => v && typeof v === 'object'),
      ];
      const filtered = argv.includes('--status')
        ? all.filter(j => (j.execution_status ?? j.status) === argv[argv.indexOf('--status') + 1])
        : all;
      return { jobs: filtered.map(j => structuredClone(j)), total: filtered.length };
    }
    if (argv[0] === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    if (argv[0] === 'record-risk-skip') return { status: 'recorded', job_id: argv[1], risk_tier_skipped: true };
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
test('codex_run decodes JSON acceptance and preserves the original validation', async () => {
  const { tools, starts } = makeHarness();
  const args = { task: '检查本地输出是否包含指定字段', write: false, acceptance: JSON.stringify(acceptance) };
  await tools.codex_run.execute(args, exec);
  assert.deepEqual(starts[0].payload.context.acceptance, acceptance);
  await assert.rejects(tools.codex_run.execute({ ...args, acceptance: '["短"]' }, exec), /acceptance/);
  assert.equal(starts.length, 1);
});

test('codex_run_batch decodes jobs and nested acceptance before dispatch', async () => {
  const { tools, starts } = makeHarness();
  const item = { task: '检查本地输出是否包含指定字段', write: false, acceptance: JSON.stringify(acceptance) };
  const batch = await tools.codex_run_batch.execute({ jobs: JSON.stringify([item]) }, exec);
  assert.equal(batch.results[0].job_id, 'JOB-1');
  assert.deepEqual(starts[0].payload.context.acceptance, acceptance);
});

test('codex_status decodes a JSON array of additional job IDs', async () => {
  const { tools, calls } = makeHarness();
  await tools.codex_status.execute({ job_id: 'JOB-1', job_ids: '["JOB-2"]' }, exec);
  assert.ok(calls.some(({ argv }) => argv[0] === 'status' && argv[1] === 'JOB-2'));
});

test('codex_offset_check decodes a JSON object before validating the table', async () => {
  const { tools } = makeHarness();
  const table = { base_offset: '0x100', stride: '8', index: '1' };
  const check = input => tools.codex_offset_check.execute({ table: input }, exec);
  assert.deepEqual(await check(JSON.stringify(table)), await check(table));
});

test('JSON recovery leaves oversized or deeply nested fields to the original validator', async () => {
  const { tools } = makeHarness();
  const check = args => tools.codex_offset_check.execute(args, exec);
  const deep = '['.repeat(10000) + ']'.repeat(10000);
  assert.equal((await check({ sections: deep, target_va: '0x10' })).reason, 'empty_sections');
  const invalid = await check({ table: 'not JSON' });
  for (const table of [`{"extra":${deep}}`, `{"base_offset":"0x100","stride":"8","index":"1","extra":"${'x'.repeat(1_048_576)}"}`]) {
    assert.deepEqual(await check({ table }), invalid);
  }
});

test('Q1 array mistakes get a native JSON example without starting any work', async () => {
  const { tools, starts } = makeHarness();
  assert.match(tools.codex_run_batch.parameters.properties.jobs.description, /"jobs":\[\{/);
  await assert.rejects(tools.codex_run_batch.execute({ jobs: '[{' }, exec), /不要.*字符串.*"jobs":\[\{/);
  await assert.rejects(tools.codex_run.execute({ task: '检查本地输出是否包含指定字段', write: false, acceptance: '{}' }, exec), /"acceptance":\[/);
  await assert.rejects(tools.codex_status.execute({ job_id: 'JOB-1', job_ids: '["JOB-2"' }, exec), /"job_ids":\[/);
  assert.equal(starts.length, 0);
});

test('P5 engine locked to Codex skips Gemini capacity queries', async () => {
  const { tools, calls } = makeHarness({ config: { gemini: geminiCfg, defaultEngine: 'codex', lockEngine: true } });
  const result = await tools.codex_run.execute({ task: '只读核对当前任务输出清单及来源', acceptance, write: false }, exec);
  assert.doesNotMatch(result.next, /当前 Gemini 在跑/);
  assert.equal(calls.filter(({ argv }) => argv[0] === 'list' && argv.includes('running') && argv.includes('100')).length, 0);
});

test('U3 Gemini dispatch refusal names the actual engine and shared limit', async () => {
  const { tools } = makeHarness({ config: { gemini: geminiCfg, defaultEngine: 'gemini', maxSessionJobs: 1 } });
  const request = { task: '只读核对当前任务输出清单及来源', acceptance, write: false };
  await tools.codex_run.execute(request, exec);
  await assert.rejects(tools.codex_run.execute({ ...request, task: '只读核对其他目录的清单和来源' }, exec), /maxSessionJobs=1.*未启动 Gemini/);
});

test('Q4 zero usable accounts suppresses the fixed-cap batch nudge', async () => {
  const accountPool = path.join(localAppData, 'empty-pool.json');
  writeFileSync(accountPool, '{"accounts":[]}');
  const { tools } = makeHarness({ config: { gemini: { ...geminiCfg, accountPool, quotaTierCap: false }, maxGeminiRunningJobs: 18 } });
  const result = await tools.codex_run.execute({ task: '只读核对当前任务输出清单及来源', acceptance, write: false }, exec);
  assert.doesNotMatch(result.next, /空闲 18 个/);
  assert.match(result.next, /无可用账号/);
});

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

// ============================================================================
// Item 2: Idle Gemini slot hint at end of receipts
// ============================================================================
const geminiCfg = { command: 'C:\\tools\\agy.exe', model: 'gemini-4-neon-high', effort: 'high' };

test('Item 2: codex_run, codex_run_batch, codex_status, and completion receipts append idle Gemini slot line when K > 0', async () => {
  const h = makeHarness({
    running: true,
    config: { gemini: geminiCfg, defaultEngine: 'gemini', maxGeminiRunningJobs: 4, defaultHostAccess: true },
  });

  // 1. codex_run starts 1st Gemini job -> M=1, N=4, K=3
  const r1 = await h.tools.codex_run.execute({
    task: '执行第 1 个只读分析任务并核对数据',
    acceptance,
    write: false,
    engine: 'gemini',
  }, exec);
  assert.match(
    r1.next.trimEnd(),
    /当前 Gemini 在跑 1 张，上限 4，空闲 3 个；有独立的就绪任务请用 codex_run_batch 一次派齐。$/,
  );

  // 2. codex_run_batch starts 2 more Gemini jobs -> M=3, N=4, K=1
  const b1 = await h.tools.codex_run_batch.execute({
    jobs: [
      { task: '批量任务 A：只读分析模块 A 的依赖关系', acceptance, write: false, engine: 'gemini' },
      { task: '批量任务 B：只读分析模块 B 的依赖关系', acceptance, write: false, engine: 'gemini' },
    ],
  }, exec);
  assert.match(
    b1.next.trimEnd(),
    /当前 Gemini 在跑 3 张，上限 4，空闲 1 个；有独立的就绪任务请用 codex_run_batch 一次派齐。$/,
  );

  // 3. codex_status while running -> M=3, N=4, K=1
  const s1 = await h.tools.codex_status.execute({ job_id: 'JOB-1' }, exec);
  assert.match(
    s1.next.trimEnd(),
    /当前 Gemini 在跑 3 张，上限 4，空闲 1 个；有独立的就绪任务请用 codex_run_batch 一次派齐。$/,
  );

  // 4. Completion receipt (mark JOB-1 completed -> M=2, N=4, K=2)
  const j1 = h.startedJobs.get('JOB-1');
  h.startedJobs.set('JOB-1', { ...j1, status: 'completed', execution_status: 'completed', structured: report(acceptance) });
  const c1 = await h.tools.codex_status.execute({ job_id: 'JOB-1' }, exec);
  assert.match(
    c1.next.trimEnd(),
    /当前 Gemini 在跑 2 张，上限 4，空闲 2 个；有独立的就绪任务请用 codex_run_batch 一次派齐。$/,
  );
  // Ensure the hint is not duplicated.
  assert.equal((c1.next.match(/当前 Gemini 在跑/g) ?? []).length, 1);
});

test('Item 2: idle Gemini slot line is omitted when K <= 0 or Gemini is not configured', async () => {
  // Full capacity: M=2, N=2 -> K=0 -> no idle hint
  const full = makeHarness({
    running: true,
    config: { gemini: geminiCfg, defaultEngine: 'gemini', maxGeminiRunningJobs: 2, defaultHostAccess: true },
  });
  await full.tools.codex_run.execute({ task: '占满槽位任务 1：只读检查仓库结构', acceptance, write: false, engine: 'gemini' }, exec);
  const r2 = await full.tools.codex_run.execute({ task: '占满槽位任务 2：只读检查脚本配置', acceptance, write: false, engine: 'gemini' }, exec);
  assert.doesNotMatch(r2.next ?? '', /当前 Gemini 在跑/);

  const s2 = await full.tools.codex_status.execute({ job_id: 'JOB-1' }, exec);
  assert.doesNotMatch(s2.next ?? '', /当前 Gemini 在跑/);

  // Gemini not configured -> no idle hint
  const codexOnly = makeHarness({ running: true });
  const rc = await codexOnly.tools.codex_run.execute({ task: '纯 Codex 只读检查任务并核对清单', acceptance, write: false }, exec);
  assert.doesNotMatch(rc.next ?? '', /当前 Gemini 在跑/);
});

test('Item 2: background watch completion receipt appends idle Gemini slot line when K > 0', async () => {
  // Use the verify.test.mjs-style controlled jobs mock so watch() completes cleanly and immediately.
  const startedBg = [];
  let finishedResult;
  const jobsService = {
    start(spec) {
      const id = `bg-${startedBg.length + 1}`;
      const handle = { append() {}, updateProgress() {} };
      const runner = spec.run(handle);
      const entry = { id, owner: spec.owner, kind: spec.kind, label: spec.label, status: 'running', done: runner.done };
      startedBg.push(entry);
      runner.done.then(res => {
        entry.status = res.status;
        entry.result = res.result;
        finishedResult = res.result;
      });
      return id;
    },
    list(owner) { return startedBg.filter(j => !owner || j.owner === owner); },
    async wait(id) {
      const entry = startedBg.find(j => j.id === id);
      return { id, status: entry?.status ?? 'running' };
    },
    read(id) {
      const entry = startedBg.find(j => j.id === id);
      return { result: entry?.result };
    },
  };
  const h = makeHarness({
    running: true,
    jobs: jobsService,
    config: { gemini: geminiCfg, defaultEngine: 'gemini', maxGeminiRunningJobs: 3, defaultHostAccess: true },
  });
  await h.tools.codex_run.execute({ task: '后台等待测试任务：只读分析日志结构', acceptance, write: false, engine: 'gemini' }, exec);
  // Settle JOB-1 in watch() loop immediately so no loop can ever hang.
  await new Promise(resolve => setImmediate(resolve));
  h.finishJob('JOB-1', { execution_status: 'completed' });
  await startedBg[0].done;
  assert.ok(finishedResult, 'watch completion must produce a result');
  assert.match(
    finishedResult,
    /当前 Gemini 在跑 0 张，上限 3，空闲 3 个；有独立的就绪任务请用 codex_run_batch 一次派齐。/,
  );
});

// ============================================================================
// Item 3: Diff-first verificationTask prompt
// ============================================================================
test('Item 3: verificationTask points to diff.patch and worktree_base..worktree_commit, instructs diff-first yes/no checklist, and keeps skeleton compatibility', async () => {
  const sourcePlain = {
    job_id: 'SRC-DIFF-1',
    status: 'completed',
    execution_status: 'completed',
    cwd: '/work/project',
    log_dir: '/runner/jobs/SRC-DIFF-1',
    sandbox: 'workspace-write',
    context: { owner: exec.agent.id, task: '修改 src/app.js 修复边界条件', acceptance, write: true },
    scope: ['src/app.js'],
    scope_paths: ['/work/project/src/app.js'],
    files_changed: [{ path: 'src/app.js' }],
    structured: report(acceptance, { deviations: ['补了一个空值保护'] }),
  };

  const h1 = makeHarness({ statuses: { 'SRC-DIFF-1': sourcePlain } });
  const verifyRes = await h1.tools.codex_verify.execute({ job_id: 'SRC-DIFF-1' }, exec);
  const prompt1 = h1.starts[0].payload.prompt;

  // Points to diff.patch in runner job dir
  assert.ok(prompt1.includes('/runner/jobs/SRC-DIFF-1/diff.patch'), 'prompt must include diff.patch path');
  // Instructs diff-first, yes/no per criterion with one-line evidence, only open other files when diff cannot decide
  assert.match(prompt1, /先看.*差异/);
  assert.match(prompt1, /是\/否/);
  assert.match(prompt1, /一行证据/);
  assert.match(prompt1, /只有靠差异判断不了时才打开其他文件/);
  // Preserves existing requirements and safety rules
  assert.ok(prompt1.includes('按 report.v2.schema.json 返回'));
  assert.ok(prompt1.includes('预期从原任务目录实际运行验收检查'));
  assert.ok(prompt1.includes('files_changed 必须为 []'));
  assert.ok(prompt1.includes(acceptance[0]) && prompt1.includes(acceptance[1]));
  // Preserves reviewSkeleton compatibility on completion receipt
  assert.match(verifyRes.next, /codex_review \{"job_id":"SRC-DIFF-1"/);

  // With worktree_commit + worktree_base: also includes worktree_base..worktree_commit range
  const sourceWt = {
    ...sourcePlain,
    job_id: 'SRC-DIFF-WT',
    log_dir: '/runner/jobs/SRC-DIFF-WT',
    worktree_commit: 'abc1234deadbeef',
    context: {
      ...sourcePlain.context,
      routing: { worktree_base: '000base999' },
    },
  };
  const h2 = makeHarness({ statuses: { 'SRC-DIFF-WT': sourceWt } });
  await h2.tools.codex_verify.execute({ job_id: 'SRC-DIFF-WT' }, exec);
  const prompt2 = h2.starts[0].payload.prompt;
  assert.ok(prompt2.includes('/runner/jobs/SRC-DIFF-WT/diff.patch'), 'worktree prompt must include diff.patch');
  assert.ok(prompt2.includes('000base999..abc1234deadbeef'), 'worktree prompt must include worktree_base..worktree_commit range');
});

// ============================================================================
// Item 4: autoVerify.riskTier and closeout compatibility
// ============================================================================
function flaggedJob(id, overrides = {}, contextOverrides = {}) {
  const nowS = Math.floor(Date.now() / 1000) + 60;
  return {
    job_id: id,
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
    report_status: 'valid',
    started_at: nowS - 10,
    finished_at: nowS,
    cwd: '/work/project',
    log_dir: `/runner/jobs/${id}`,
    sandbox: 'workspace-write',
    context: {
      owner: exec.agent.id,
      task: '整理文档并核对验收标准',
      acceptance,
      write: true,
      ...contextOverrides,
    },
    files_changed: [{ path: 'docs/guide.md' }],
    structured: report(acceptance, {
      criteria: [
        { criterion: acceptance[0], status: 'met', evidence: 'docs/guide.md:10 已核对' },
        { criterion: acceptance[1], status: 'not_met', evidence: 'docs/guide.md:20 缺少一处引用' },
      ],
    }),
    ...overrides,
  };
}

function cleanDocJob(id, overrides = {}, contextOverrides = {}) {
  const nowS = Math.floor(Date.now() / 1000) + 60;
  return {
    job_id: id,
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'unreviewed',
    review_status: 'ok',
    report_status: 'valid',
    started_at: nowS - 10,
    finished_at: nowS,
    cwd: '/work/project',
    log_dir: `/runner/jobs/${id}`,
    sandbox: 'workspace-write',
    context: {
      owner: exec.agent.id,
      task: '整理文档并核对验收标准',
      acceptance,
      write: true,
      ...contextOverrides,
    },
    files_changed: [{ path: 'docs/guide.md', change: 'modified' }],
    files_changed_total: 1,
    diff_files: 1,
    diff_bytes: 1024,
    structured: report(acceptance, {
      criteria: [
        { criterion: acceptance[0], status: 'met', evidence: 'docs/guide.md:10 已核对' },
        { criterion: acceptance[1], status: 'met', evidence: 'docs/guide.md:20 已核对' },
      ],
    }),
    ...overrides,
  };
}

test('Item 4: autoVerify.riskTier skips clean read-only and low-risk doc/data jobs with clear direct-closeout receipt', async () => {
  // 1. Clean read-only job (write=false) with riskTierSample=0 -> skipped
  const roJob = cleanDocJob('RO-1', { sandbox: 'read-only', files_changed: [], files_changed_total: 0, diff_files: 0, diff_bytes: 0 }, { write: false });
  const hRo = makeHarness({ config: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 } }, statuses: { 'RO-1': roJob } });
  const rRo = await hRo.tools.codex_status.execute({ job_id: 'RO-1' }, exec);
  assert.equal(hRo.starts.length, 0, 'clean read-only job must not auto-dispatch verification');
  assert.equal(rRo.auto_verify?.risk_tier, 'low');
  assert.equal(rRo.auto_verify?.risk_tier_skipped, true);
  assert.match(rRo.next, /风险分级跳过核验/);
  assert.match(rRo.next, /只读/);
  assert.match(rRo.next, /codex_review RO-1/);

  // 2. Clean docs/data-only job (.md, .csv, .png, not under test/tests) with riskTierSample=0 -> skipped
  const docJob = cleanDocJob('DOC-1', {
    files_changed: [
      { path: 'docs/guide.md', change: 'modified' },
      { path: 'reports/table.csv', change: 'added' },
      { path: 'assets/chart.PNG', change: 'added' },
    ],
    files_changed_total: 3,
    diff_files: 3,
  });
  const hDoc = makeHarness({ config: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 } }, statuses: { 'DOC-1': docJob } });
  const rDoc = await hDoc.tools.codex_status.execute({ job_id: 'DOC-1' }, exec);
  assert.equal(hDoc.starts.length, 0, 'clean doc/data-only job must not auto-dispatch verification');
  assert.equal(rDoc.auto_verify?.risk_tier, 'low');
  assert.equal(rDoc.auto_verify?.risk_tier_skipped, true);
  assert.match(rDoc.next, /风险分级跳过核验/);
  assert.match(rDoc.next, /codex_review DOC-1/);
});

test('Item 4: autoVerify.riskTier still auto-verifies .json, config, code, test/tests files, flagged, high-risk, and must_verify jobs', async () => {
  const cases = [
    ['json', flaggedJob('J-JSON', { files_changed: [{ path: 'docs/a.md' }, { path: 'config/app.json' }] })],
    ['yaml', flaggedJob('J-YML', { files_changed: [{ path: 'config/app.yml' }] })],
    ['code', flaggedJob('J-CODE', { files_changed: [{ path: 'src/index.mjs' }] })],
    ['tests-dir-md', flaggedJob('J-TESTMD', { files_changed: [{ path: 'tests/README.md' }] })],
    ['test-dir-txt', flaggedJob('J-TESTTXT', { files_changed: [{ path: 'pkg/test/fixture.txt' }] })],
    ['flagged-doc', flaggedJob('J-FLAGDOC', { files_changed: [{ path: 'docs/guide.md' }] })],
    ['must-verify', flaggedJob('J-MUST', { files_changed: [{ path: 'docs/guide.md' }] }, { must_verify: [1] })],
    ['high-risk', flaggedJob('J-HIGH', { files_changed: [{ path: 'docs/guide.md' }], high_risk: true })],
  ];

  for (const [label, job] of cases) {
    const h = makeHarness({ running: true, config: { autoVerify: 'flagged' }, statuses: { [job.job_id]: job } });
    const res = await h.tools.codex_status.execute({ job_id: job.job_id }, exec);
    assert.equal(h.starts.length, 1, `${label}: must still auto-dispatch verification`);
    assert.equal(res.auto_verify?.job_id, 'JOB-1', `${label}: auto_verify must carry verification job_id`);
    assert.doesNotMatch(res.next ?? '', /风险分级跳过核验|按风险分级跳过自动核验/, `${label}: must not show risk-tier skip`);
  }
});

test('Item 4: autoVerify.riskTier=false preserves exact legacy behavior', async () => {
  const docJob = flaggedJob('DOC-LEGACY', { files_changed: [{ path: 'docs/guide.md' }] });
  const h = makeHarness({
    running: true,
    config: { autoVerify: { mode: 'flagged', riskTier: false } },
    statuses: { 'DOC-LEGACY': docJob },
  });
  const res = await h.tools.codex_status.execute({ job_id: 'DOC-LEGACY' }, exec);
  assert.equal(h.starts.length, 1, 'riskTier=false must auto-verify .md-only flagged job as before');
  assert.equal(res.auto_verify?.job_id, 'JOB-1');
  assert.doesNotMatch(res.next ?? '', /风险分级跳过核验|按风险分级跳过自动核验/);

  // Closeout with riskTier=false still enforces independent evidence level.
  await assert.rejects(
    h.tools.codex_review.execute({
      job_id: 'DOC-LEGACY',
      status: 'verified',
      criteria: [
        { index: 1, status: 'met', evidence: '规划器独立核对 docs/guide.md:10 确认无误' },
        { index: 2, status: 'met', evidence: '规划器直接打开 docs/guide.md:20 确认引用已存在' },
      ],
    }, exec),
    /没有独立依据/,
  );
});

test('Item 4: clean low-risk jobs skipped by autoVerify.riskTier close out cleanly via codex_review without getting stuck', async () => {
  const docJob = cleanDocJob('DOC-CLOSE', { files_changed: [{ path: 'docs/guide.md', change: 'modified' }] });
  const roJob = cleanDocJob('RO-CLOSE', { sandbox: 'read-only', files_changed: [], files_changed_total: 0, diff_files: 0, diff_bytes: 0 }, { write: false });
  let docClosed = false;
  const statuses = {
    'DOC-CLOSE': () => docClosed ? { ...docJob, verification_status: 'verified' } : docJob,
    'RO-CLOSE': () => roJob,
  };
  const h = makeHarness({
    config: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 }, closeoutEvidence: 'independent', acceptOpenEvidence: 'strict', closeoutGuard: true, plannerAnswers: true },
    statuses,
  });

  // 1. Both clean low-risk jobs skip verification with direct closeout receipt
  const rDoc = await h.tools.codex_status.execute({ job_id: 'DOC-CLOSE' }, exec);
  assert.equal(rDoc.auto_verify?.risk_tier_skipped, true);
  assert.match(rDoc.next, /风险分级跳过核验/);

  // 2. Planner closes DOC-CLOSE directly as verified without needing codex_verify.
  const revVerified = await h.tools.codex_review.execute({
    job_id: 'DOC-CLOSE',
    status: 'verified',
    criteria: [
      { index: 1, status: 'met', evidence: '规划器已直接检查 docs/guide.md 第 10 行确认与任务一致' },
      { index: 2, status: 'met', evidence: '规划器已直接检查 docs/guide.md 第 20 行确认引用已补齐' },
    ],
  }, exec);
  assert.equal(revVerified.verification_status, 'verified');
  docClosed = true;

  // 3. Planner closes skipped RO-CLOSE cleanly too.
  const revRo = await h.tools.codex_review.execute({
    job_id: 'RO-CLOSE',
    status: 'verified',
    criteria: [
      { index: 1, status: 'met', evidence: '规划器核对只读调查输出，第 1 条已完整覆盖' },
      { index: 2, status: 'met', evidence: '规划器核对只读调查输出，第 2 条已完整覆盖' },
    ],
  }, exec);
  assert.equal(revRo.verification_status, 'verified');

  // 4. After closing DOC-CLOSE and RO-CLOSE, closeoutGuard does not block subsequent codex_run.
  statuses['RO-CLOSE'] = () => ({ ...roJob, verification_status: 'verified' });
  const nextRun = await h.tools.codex_run.execute({
    task: '继续执行下一项独立只读检查任务并汇总结论',
    acceptance,
    write: false,
  }, exec);
  assert.equal(nextRun.job_id, 'JOB-1');
});

// ============================================================================
// Item 4b: autoVerify.riskTierSample quality sampling
// ============================================================================
test('Item 4b: autoVerify.riskTierSample deterministically samples ~0.34 by job_id hash, annotates receipt and routing, and preserves 0/false behavior', async () => {
  assert.equal(typeof riskTierSampled, 'function', 'riskTierSampled helper must be exported');

  // Deterministic proportion check over 200 job IDs at default 0.34
  let hits = 0;
  for (let i = 0; i < 200; i++) {
    const id = `20261206-000000-${String(i).padStart(6, '0')}`;
    const first = riskTierSampled(id, 0.34);
    assert.equal(first, riskTierSampled(id, 0.34), 'sampling must be deterministic per job_id');
    if (first) hits++;
  }
  assert.ok(hits >= 45 && hits <= 95, `expected roughly 34% of 200 sampled, got ${hits}`);
  assert.equal(riskTierSampled('SAMP-2', 0), false);
  assert.equal(riskTierSampled('SAMP-1', 1), true);

  // Pick one ID deterministically sampled at default 0.34 and one not sampled
  let sampledId = '';
  let skippedId = '';
  for (let i = 1; i <= 50 && (!sampledId || !skippedId); i++) {
    const id = `SAMP-${i}`;
    if (!sampledId && riskTierSampled(id, 0.34)) sampledId = id;
    if (!skippedId && !riskTierSampled(id, 0.34)) skippedId = id;
  }
  assert.ok(sampledId && skippedId, 'must find both a sampled and an unsampled job_id');

  // 1. Default config (autoVerify: 'flagged' -> riskTier=true, riskTierSample=0.34):
  //    sampled clean doc-only job dispatches verification with routing.risk_tier_sampled=true and receipt notice.
  const sampledDoc = cleanDocJob(sampledId, { files_changed: [{ path: 'docs/guide.md', change: 'modified' }] });
  const hSampled = makeHarness({ running: true, config: { autoVerify: 'flagged' }, statuses: { [sampledId]: sampledDoc } });
  const rSampled = await hSampled.tools.codex_status.execute({ job_id: sampledId }, exec);
  assert.equal(hSampled.starts.length, 1, 'sampled clean low-risk job must dispatch verification');
  assert.equal(rSampled.auto_verify?.job_id, 'JOB-1');
  assert.equal(rSampled.auto_verify?.risk_tier_sampled, true);
  assert.match(rSampled.next, /风险分级抽检：本单照常核验/);
  assert.equal(hSampled.starts[0].payload.context.routing?.risk_tier_sampled, true);

  // 2. Unsampled clean doc-only job at default 0.34 is skipped normally.
  const skippedDoc = cleanDocJob(skippedId, { files_changed: [{ path: 'docs/guide.md', change: 'modified' }] });
  const hSkipped = makeHarness({ running: true, config: { autoVerify: 'flagged' }, statuses: { [skippedId]: skippedDoc } });
  const rSkipped = await hSkipped.tools.codex_status.execute({ job_id: skippedId }, exec);
  assert.equal(hSkipped.starts.length, 0, 'unsampled low-risk job must stay skipped');
  assert.equal(rSkipped.auto_verify?.risk_tier, 'low');
  assert.equal(rSkipped.auto_verify?.risk_tier_skipped, true);
  assert.match(rSkipped.next, /风险分级跳过核验/);

  // 3. riskTierSample=0 skips even sampledId for clean low-risk jobs.
  const hZero = makeHarness({
    running: true,
    config: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 } },
    statuses: { [sampledId]: sampledDoc },
  });
  const rZero = await hZero.tools.codex_status.execute({ job_id: sampledId }, exec);
  assert.equal(hZero.starts.length, 0, 'riskTierSample=0 must skip all clean low-risk jobs');
  assert.match(rZero.next, /风险分级跳过核验/);

  // 4. riskTier=false behaves identically to original: clean job does not sample/skip; flagged doc job dispatches without risk_tier_sampled.
  const flaggedSampledDoc = flaggedJob(sampledId, { files_changed: [{ path: 'docs/guide.md' }] });
  const hOff = makeHarness({
    running: true,
    config: { autoVerify: { mode: 'flagged', riskTier: false, riskTierSample: 1 } },
    statuses: { [sampledId]: flaggedSampledDoc },
  });
  const rOff = await hOff.tools.codex_status.execute({ job_id: sampledId }, exec);
  assert.equal(hOff.starts.length, 1);
  assert.equal(hOff.starts[0].payload.context.routing?.risk_tier_sampled, undefined);
  assert.doesNotMatch(rOff.next ?? '', /风险分级抽检/);
});
