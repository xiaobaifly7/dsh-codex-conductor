import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const localAppData = mkdtempSync(path.join(tmpdir(), 'conductor-risktier-test-'));
after(() => {
  assert.equal(path.dirname(localAppData), path.resolve(tmpdir()));
  rmSync(localAppData, { recursive: true, force: true });
});

const { apply, autoVerifyRiskSkipReason, riskTierSampled } = await import('./index.mjs');
const exec = { agent: { id: 'risktier-session', session: { header: { cwd: '/work/project' }, log: [] } } };
const acceptance = ['完成文档更新并给出出处', '核对输出内容无误'];

function cleanReport(criteria = acceptance, overrides = {}) {
  return {
    summary: '已完成任务并核对结果',
    criteria: criteria.map(criterion => ({ criterion, status: 'met', evidence: 'docs/guide.md:10 已核对' })),
    files_changed: [],
    deviations: [],
    unresolved: [],
    blockers: [],
    ...overrides,
  };
}

function cleanJob(id, overrides = {}, contextOverrides = {}, reportOverrides = {}) {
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
    diff_bytes: 1200,
    structured: cleanReport(acceptance, reportOverrides),
    ...overrides,
  };
}

function makeHarness({ config = {}, running = true, jobs, statuses = {} } = {}) {
  const tools = {};
  const calls = [];
  const starts = [];
  const riskSkips = [];
  let seq = 0;
  const startedJobs = new Map();

  const run = async (_config, argv, options = {}) => {
    calls.push({ argv, ...options });
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const jobId = `JOB-${++seq}`;
      const record = {
        job_id: jobId,
        status: running ? 'running' : 'completed',
        execution_status: running ? 'running' : 'completed',
        cwd: '/work/project',
        sandbox: argv.includes('--sandbox') ? argv[argv.indexOf('--sandbox') + 1] : 'read-only',
        log_dir: `/runner/jobs/${jobId}`,
        context: payload.context,
        scope: [],
        scope_paths: [],
        structured: running ? undefined : cleanReport(payload.context.acceptance),
        files_changed: [],
      };
      starts.push({ jobId, argv, payload, record });
      startedJobs.set(jobId, record);
      return structuredClone(record);
    }
    if (argv[0] === 'status') {
      const id = argv[1];
      if (statuses[id]) return structuredClone(typeof statuses[id] === 'function' ? statuses[id](argv) : statuses[id]);
      if (startedJobs.has(id)) return structuredClone(startedJobs.get(id));
      return { error_kind: 'unknown_job', error: `unknown job ${id}` };
    }
    if (argv[0] === 'list') {
      const all = [
        ...startedJobs.values(),
        ...Object.values(statuses).map(v => typeof v === 'function' ? v(argv) : v).filter(v => v && typeof v === 'object'),
      ];
      return { jobs: all.map(j => structuredClone(j)), total: all.length };
    }
    if (argv[0] === 'record-risk-skip') {
      const reasonIdx = argv.indexOf('--reason');
      const entry = { job_id: argv[1], reason: reasonIdx >= 0 ? argv[reasonIdx + 1] : '' };
      riskSkips.push(entry);
      return { status: 'recorded', risk_tier_skipped: true, ...entry };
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
      on() {},
      get(key) { return key === 'jobs' ? jobs : undefined; },
    }, {
      workspaces: ['/work'],
      allowHostAccess: true,
      autoVerify: 'flagged',
      waitSeconds: 0,
      model: 'test-model',
      effort: 'high',
      ...config,
    }, run);
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
  }

  return { tools, calls, starts, riskSkips };
}

function findJobIds(sampleRate = 0.34) {
  let sampledId = '';
  let unsampledId = '';
  for (let i = 1; i <= 100 && (!sampledId || !unsampledId); i++) {
    const id = `RT-${i}`;
    if (!sampledId && riskTierSampled(id, sampleRate)) sampledId = id;
    if (!unsampledId && !riskTierSampled(id, sampleRate)) unsampledId = id;
  }
  assert.ok(sampledId && unsampledId, 'must find deterministic sampled and unsampled IDs');
  return { sampledId, unsampledId };
}

test('risk-tier skip: clean low-risk doc and read-only jobs not sampled are skipped, recorded to runner metrics, and close cleanly without manual codex_verify', async () => {
  const { unsampledId } = findJobIds(0.34);

  // 1. Clean low-risk doc job (unsampled at 0.34) with plannerReads=products
  let docClosed = false;
  const docJob = cleanJob(unsampledId, {
    files_changed: [
      { path: 'docs/guide.md', change: 'modified' },
      { path: 'reports/summary.csv', change: 'added' },
    ],
    files_changed_total: 2,
    diff_files: 2,
    diff_bytes: 2400,
  });
  const hDoc = makeHarness({
    config: { autoVerify: 'flagged', plannerReads: 'products', closeoutGuard: true },
    statuses: { [unsampledId]: () => docClosed ? { ...docJob, verification_status: 'verified' } : docJob },
  });
  const rDoc = await hDoc.tools.codex_status.execute({ job_id: unsampledId }, exec);
  assert.equal(hDoc.starts.length, 0, 'unsampled clean low-risk doc job must skip verification');
  assert.equal(rDoc.auto_verify?.risk_tier, 'low');
  assert.equal(rDoc.auto_verify?.risk_tier_skipped, true);
  assert.match(rDoc.next, /风险分级跳过核验/);
  assert.match(rDoc.next, /无需手动补派 codex_verify/);
  assert.match(rDoc.next, new RegExp(`codex_review ${unsampledId}`));
  assert.doesNotMatch(rDoc.next, /内容是否属实用 codex_verify 交给独立 Codex 核验/);
  assert.equal(hDoc.riskSkips.length, 1, 'skip must be recorded into runner metrics');
  assert.equal(hDoc.riskSkips[0].job_id, unsampledId);

  // Planner closes directly with codex_review without codex_verify
  const rev = await hDoc.tools.codex_review.execute({
    job_id: unsampledId,
    status: 'verified',
    criteria: [
      { index: 1, status: 'met', evidence: '规划器核对报告及 docs/guide.md 改动描述一致' },
      { index: 2, status: 'met', evidence: '规划器核对 reports/summary.csv 输出说明完整' },
    ],
  }, exec);
  assert.equal(rev.verification_status, 'verified');
  docClosed = true;

  // 2. Clean read-only job (write=false, no files changed, unsampled)
  const roId = `${unsampledId}-RO`;
  const roJob = cleanJob(roId, {
    sandbox: 'read-only',
    files_changed: [],
    files_changed_total: 0,
    diff_files: 0,
    diff_bytes: 0,
  }, { write: false });
  const hRo = makeHarness({
    config: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 }, plannerReads: 'products' },
    statuses: { [roId]: roJob },
  });
  const rRo = await hRo.tools.codex_status.execute({ job_id: roId }, exec);
  assert.equal(hRo.starts.length, 0, 'unsampled clean read-only job must skip verification');
  assert.equal(rRo.auto_verify?.risk_tier, 'low');
  assert.equal(rRo.auto_verify?.risk_tier_skipped, true);
  assert.match(rRo.next, /风险分级跳过核验/);
  assert.match(rRo.next, /只读/);
  assert.equal(hRo.riskSkips.length, 1);
  assert.equal(hRo.riskSkips[0].job_id, roId);
});

test('risk-tier skip: every mandatory verification condition is NEVER skipped even when riskTierSample=0', async () => {
  const mustVerifyCases = [
    [
      'must_verify',
      cleanJob('MV-1', {}, { must_verify: [1] }),
      true,
    ],
    [
      'flagged_not_met',
      cleanJob('FLAG-NM-1', { review_status: 'needs_attention' }, {}, {
        criteria: [
          { criterion: acceptance[0], status: 'met', evidence: 'ok' },
          { criterion: acceptance[1], status: 'not_met', evidence: '缺引用' },
        ],
      }),
      true,
    ],
    [
      'flagged_blocked',
      cleanJob('FLAG-BLK-1', { review_status: 'needs_attention' }, {}, {
        criteria: [
          { criterion: acceptance[0], status: 'met', evidence: 'ok' },
          { criterion: acceptance[1], status: 'blocked', evidence: '环境阻塞' },
        ],
        blockers: [{ id: 'B1', kind: 'environment', message: '目录被占用', question: '', resolution: '' }],
      }),
      true,
    ],
    [
      'reported_blocker_with_met_criteria',
      cleanJob('BLK-MET-1', {}, {}, {
        blockers: [{ id: 'B2', kind: 'implementation', message: '部分校验受阻', question: '', resolution: '' }],
      }),
      true,
    ],
    [
      'reported_deviation',
      cleanJob('DEV-1', {}, {}, {
        deviations: ['改用简化模板输出，跳过附录小节'],
      }),
      true,
    ],
    [
      'out_of_scope_change',
      cleanJob('OOS-1', { out_of_scope: ['docs/other.md'] }),
      true,
    ],
    [
      'file_deletion',
      cleanJob('DEL-1', {
        files_changed: [{ path: 'docs/old.md', change: 'deleted' }],
        files_changed_total: 1,
      }),
      true,
    ],
    [
      'bulk_rewrite_many_files',
      cleanJob('BULK-FILES-1', {
        files_changed: Array.from({ length: 6 }, (_, i) => ({ path: `docs/part-${i + 1}.md`, change: 'modified' })),
        files_changed_total: 6,
        diff_files: 6,
      }),
      true,
    ],
    [
      'bulk_rewrite_large_diff',
      cleanJob('BULK-BYTES-1', {
        files_changed: [{ path: 'docs/huge.md', change: 'modified' }],
        files_changed_total: 1,
        diff_files: 1,
        diff_bytes: 150_000,
      }),
      true,
    ],
    [
      'high_risk_flag',
      cleanJob('HR-1', { high_risk: true }),
      true,
    ],
    [
      'high_risk_routing',
      cleanJob('HR-ROUTING-1', {}, { routing: { high_risk: true } }),
      true,
    ],
    [
      'read_only_with_flagged_blocked',
      cleanJob('RO-BLK-1', {
        sandbox: 'read-only',
        files_changed: [],
        files_changed_total: 0,
        review_status: 'needs_attention',
      }, { write: false }, {
        criteria: [
          { criterion: acceptance[0], status: 'met', evidence: 'ok' },
          { criterion: acceptance[1], status: 'blocked', evidence: '权限不足' },
        ],
        blockers: [{ id: 'B3', kind: 'environment', message: '权限不足', question: '', resolution: '' }],
      }),
      false, // write=false never auto-dispatches via automaticCandidate, but MUST NOT be marked risk-tier skipped
    ],
    [
      'read_only_with_unexpected_file_changes',
      cleanJob('RO-MUT-1', {
        sandbox: 'read-only',
        files_changed: [{ path: 'docs/leak.md', change: 'added' }],
        files_changed_total: 1,
      }, { write: false }),
      false,
    ],
  ];

  for (const [label, job, expectAutoVerify] of mustVerifyCases) {
    assert.equal(autoVerifyRiskSkipReason(job), '', `${label}: autoVerifyRiskSkipReason must return empty string`);
    const h = makeHarness({
      config: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0 } },
      statuses: { [job.job_id]: job },
    });
    const res = await h.tools.codex_status.execute({ job_id: job.job_id }, exec);
    assert.equal(h.riskSkips.length, 0, `${label}: must NOT record risk_tier_skip`);
    assert.notEqual(res.auto_verify?.risk_tier, 'low', `${label}: must NOT be tagged risk_tier=low`);
    assert.doesNotMatch(res.next ?? '', /风险分级跳过核验|按风险分级跳过自动核验/, `${label}: receipt must NOT claim risk-tier skip`);
    if (expectAutoVerify) {
      assert.equal(h.starts.length, 1, `${label}: must dispatch auto-verification as usual`);
      assert.equal(res.auto_verify?.job_id, 'JOB-1', `${label}: auto_verify must contain verification job_id`);
    }
  }
});

test('risk-tier sampling: deterministic and reproducible at 0.34 across 200 clean low-risk jobs', async () => {
  const ids = Array.from({ length: 200 }, (_, i) => `20261206-120000-${String(i).padStart(6, '0')}`);

  const runBatch = async () => {
    const statuses = Object.fromEntries(ids.map(id => [id, cleanJob(id)]));
    const h = makeHarness({
      config: { autoVerify: { mode: 'flagged', riskTier: true, riskTierSample: 0.34 } },
      statuses,
    });
    const sampled = [];
    const skipped = [];
    for (const id of ids) {
      const res = await h.tools.codex_status.execute({ job_id: id }, exec);
      if (res.auto_verify?.risk_tier_sampled === true) sampled.push(id);
      else if (res.auto_verify?.risk_tier_skipped === true) skipped.push(id);
    }
    return { sampled, skipped, starts: h.starts, riskSkips: h.riskSkips };
  };

  const first = await runBatch();
  const second = await runBatch();

  assert.deepEqual(first.sampled, second.sampled, 'sampled job IDs must be strictly reproducible');
  assert.deepEqual(first.skipped, second.skipped, 'skipped job IDs must be strictly reproducible');
  assert.equal(first.sampled.length + first.skipped.length, 200, 'every clean low-risk job must be either sampled or skipped');
  assert.ok(first.sampled.length >= 45 && first.sampled.length <= 95, `expected ~34% sampled out of 200, got ${first.sampled.length}`);
  assert.ok(first.skipped.length >= 105 && first.skipped.length <= 155, `expected ~66% skipped out of 200, got ${first.skipped.length}`);
  assert.equal(first.starts.length, first.sampled.length, 'each sampled job must dispatch 1 verification');
  assert.equal(first.riskSkips.length, first.skipped.length, 'each skipped job must record 1 risk-tier skip metric');
  assert.ok(first.starts.every(s => s.payload.context.routing?.risk_tier_sampled === true), 'sampled verifications must tag routing.risk_tier_sampled=true');
});

test('risk-tier skip: background rendered completion (verifyRendered) strips manual verify nudge and records skip idempotently', async () => {
  const { unsampledId } = findJobIds(0.34);
  const docJob = cleanJob(unsampledId);
  const renderedText = [
    `completed · 2 met · 1 files · 10 s  job_id: ${unsampledId}`,
    '--- 下一步 ---',
    'Codex 的答复不是完成证据。先对产物做机械核对，逐条检查。',
    '任务结束后只做机械核对：产物在不在、结论有没有带出处、数字对不对得上；内容是否属实用 codex_verify 交给独立 Codex 核验。',
  ].join('\n');
  const bgJobs = {
    list() { return [{ id: 'bg-doc', owner: exec.agent.id, kind: 'codex', label: `Codex ${unsampledId}`, status: 'running' }]; },
    wait(id) { return Promise.resolve({ id, status: 'completed' }); },
    read(id) { return id === 'bg-doc' ? { result: renderedText } : undefined; },
    start() { return 'bg-ver'; },
  };
  const h = makeHarness({
    jobs: bgJobs,
    config: { autoVerify: 'flagged', plannerReads: 'products' },
    statuses: { [unsampledId]: docJob },
  });
  const res = await h.tools.codex_status.execute({ job_id: unsampledId }, exec);
  assert.equal(h.starts.length, 0);
  assert.equal(res.auto_verify?.risk_tier_skipped, true);
  assert.match(res.rendered, /风险分级跳过核验/);
  assert.doesNotMatch(res.rendered, /内容是否属实用 codex_verify 交给独立 Codex 核验/);
  assert.equal(h.riskSkips.length, 1);

  // Second status check does not duplicate runner metric recording
  await h.tools.codex_status.execute({ job_id: unsampledId }, exec);
  assert.equal(h.riskSkips.length, 1);
});
