import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

// apply() writes a planner template and runtime marker; keep both away from real DSH state.
const localAppData = mkdtempSync(path.join(tmpdir(), 'conductor-verify-test-'));
after(() => {
  assert.equal(path.dirname(localAppData), path.resolve(tmpdir()));
  rmSync(localAppData, { recursive: true, force: true });
});
const { apply, composePrompt, nextStep, normPath, productPaths } = await import('./index.mjs');
const { PAUSED_REVIEW } = await import('./closeout.mjs');
const { defaultEngineLine, poolAccount, geminiQuotaCap } = await import('./engines.mjs');
const schema = JSON.parse(readFileSync(new URL('./report.v2.schema.json', import.meta.url), 'utf8'));
const exec = { agent: { id: 'verify-session', session: { header: { cwd: '/work/planner' }, log: [] } } };
const acceptance = ['核对原任务书及产物', '逐条核实结论的原始出处'];
const gemini = { command: 'C:\\tools\\agy.exe', model: 'gemini-4-carbon-high', effort: 'high' };

function report(criteria = acceptance) {
  return { summary: '已核对结论及其出处',
    criteria: criteria.map(criterion => ({ criterion, status: 'met', evidence: 'docs/result.md:12 与 src/input.js:8 相符' })),
    files_changed: [], deviations: [], unresolved: [], blockers: [] };
}

function sourceJob() {
  return { job_id: 'SOURCE-1', status: 'completed', thread_id: 'original-thread',
    cwd: '/work/original', log_dir: '/runner/jobs/SOURCE-1', sandbox: 'workspace-write',
    context: { owner: exec.agent.id, task: '阅读 src/input.js 并生成带出处的分析报告', acceptance, write: true },
    task_options: { model: 'original-model', effort: 'low', service_tier: 'priority', use_user_config: true,
      writable_roots: ['/work/extra'] },
    scope: ['docs'], scope_paths: ['/work/original/docs'],
    files_changed: [{ path: 'docs/snapshot.md' }, { path: 'docs/result.md' }], write_paths: ['/work/original/docs/written.md'],
    structured: { ...report(), files_changed: ['docs/result.md'] } };
}

test('Q8 waits for all active limits per account and uses the earliest reliable recovery', (context) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-recovery-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'pool.json');
  const now = Date.now();
  const recovery = now + 7200000;
  const account = { enabled: true, dir: 'D:/pool/one', cooldowns: { google: { cooldownUntil: now + 900000 } },
    quotas: { google: { remainingFraction: 0, resetTime: new Date(now + 3600000).toISOString(),
      weeklyFraction: 0, weeklyResetTime: new Date(recovery).toISOString() } } };
  const later = { enabled: true, dir: 'D:/pool/two', cooldowns: { google: { cooldownUntil: recovery + 3600000 } } };
  writeFileSync(file, JSON.stringify({ accounts: [account, later] }));
  assert.throws(() => poolAccount(file, 'gemini'), error => error.retryAt === recovery && error.message.includes('预计'));
  delete account.quotas.google.weeklyResetTime;
  writeFileSync(file, JSON.stringify({ accounts: [account] }));
  assert.throws(() => poolAccount(file, 'gemini'), error => !error.retryAt);
});

test('P6 bounded review cache evicts the oldest template without hiding the next review', async () => {
  const source = { ...sourceJob(), verification_status: 'unreviewed', report_status: 'valid' };
  source.context.must_verify = [1];
  const others = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`OLD-${index}`, { ...source, job_id: `OLD-${index}` }]));
  const { tools } = harness({ source, others });
  const read = async job_id => (await tools.codex_status.execute({ job_id }, exec)).next;
  assert.match(await read(source.job_id), /codex_review \{/);
  assert.match(await read(source.job_id), /沿用之前/);
  for (const jobId of Object.keys(others)) await read(jobId);
  assert.match(await read(source.job_id), /codex_review \{/);
});

test('Q2 repeated invalid reviews get corrections without another template', async () => {
  const { tools } = harness();
  const submit = () => tools.codex_review.execute({ job_id: 'SOURCE-1', status: 'verified', criteria: [] }, exec);
  await assert.rejects(submit(), /可直接修改后提交的骨架/);
  await assert.rejects(submit(), /沿用任务 SOURCE-1 上次的模板/);
});

test('Q6 mandatory and flagged criteria appear once with their original indices', async () => {
  const source = sourceJob();
  source.context.must_verify = [2];
  source.structured.criteria[0].status = 'not_met';
  const fixture = harness({ source });
  await fixture.verify({});
  const { prompt, context } = fixture.payload();
  for (const criterion of acceptance) assert.equal(prompt.split(criterion).length - 1, 1);
  assert.match(context.acceptance[0], /^原验收第 2 条（必须实测）/);
  assert.match(context.acceptance.at(-1), /^原验收第 1 条（原报告标 not_met）/);
});

function harness({ source = sourceJob(), config = {}, running = false, jobs, verificationResult = {}, disposers, others = {}, listed, onStart, sections } = {}) {
  const tools = {};
  const handlers = {};
  const calls = [];
  const warnings = [];
  let guard;
  let payload;
  let finishBackground;
  let backgroundFinished = false;
  const final = () => ({ job_id: 'VERIFY-1', status: 'completed', cwd: source.cwd,
    log_dir: '/runner/jobs/VERIFY-1', sandbox: source.sandbox === 'danger-full-access' ? source.sandbox : 'read-only',
    context: payload.context, structured: report(payload.context.acceptance), files_changed: [],
    ...verificationResult });
  const run = async (_config, argv, options = {}) => {
    calls.push({ argv, ...options });
    if (argv[0] === 'start') {
      payload = JSON.parse(options.stdin);
      if (onStart) await onStart();
      return running ? { job_id: 'VERIFY-1', status: 'running' } : final();
    }
    if (argv[0] === 'status' && argv[1] === 'SOURCE-1') return structuredClone(source);
    if (argv[0] === 'status' && others[argv[1]]) return structuredClone(others[argv[1]]);
    if (argv[0] === 'status' && argv[1] === 'VERIFY-1') {
      if (!running || backgroundFinished) return final();
      if (argv[3] === '20') return new Promise(resolve => {
        finishBackground = () => { backgroundFinished = true; resolve(final()); };
      });
      return { job_id: 'VERIFY-1', status: 'running' };
    }
    const listing = () => ({ jobs: payload ? [final()] : [], total: payload ? 1 : 0 });
    if (argv[0] === 'list' && listed) return listed(argv, listing);
    if (argv[0] === 'list') return listing();
    if (argv[0] === 'review') return { verification_status: JSON.parse(options.stdin).status };
    if (argv[0] === 'products') return { status: 'completed', owner: argv[2], paths: [] };
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  try {
    apply({ tools: { register(tool) { tools[tool.name] = tool; }, guard(value) { guard = value; } },
      logger: { warn(msg) { warnings.push(String(msg)); } },
      on(name, handler) { handlers[name] = handler; },
      ...(disposers ? { effect(setup) { const dispose = setup(); if (dispose) disposers.push(dispose); } } : {}),
      get(key) { return key === 'jobs' ? jobs : key === 'systemPrompt' && sections ? { section: s => sections.push(s) } : undefined; } },
    { workspaces: ['/work'], allowHostAccess: true, autoVerify: 'off', waitSeconds: 0, model: 'new-default-model',
      effort: 'high', readOnlyEffort: 'medium', serviceTier: 'new-default-tier', ...config }, run);
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
  }
  return { tools, calls, warnings, verify: (args = {}, caller = exec) => tools.codex_verify.execute({ job_id: 'SOURCE-1', ...args }, caller),
    guard: caller => guard(caller),
    execute: (caller, next) => handlers['tools/execute'](caller, next),
    start: () => calls.find(call => call.argv[0] === 'start'), payload: () => payload,
    finishBackground: () => { assert.ok(finishBackground, 'background watcher must be running'); finishBackground(); } };
}

test('plannerFallback requires a matching independent Astra snapshot with evidence for every item', async t => {
  const { plannerVerificationMatches } = await import('./index.mjs');
  assert.equal(typeof plannerVerificationMatches, 'function');
  const source = sourceJob();
  source.worktree_commit = '1'.repeat(40);
  source.context.routing = { planner_parent_job_id: 'P', intent_id: 'I1' };
  const { mustVerifyCriteria, verifyCriterionItem } = await import('./closeout.mjs');
  const required = mustVerifyCriteria({ context: { acceptance, must_verify: [1, 2] } }).map(verifyCriterionItem);
  const items = [...required, '范围', '抽查', '结论', '只读'];
  const check = { job_id: 'V', status: 'completed', report_status: 'valid', verification_version: 'snapshot-1',
    task_options: { engine: 'codex', model: 'codex/gpt-6.3-astra' }, structured: report(items),
    context: { owner: source.context.owner, verification_of: source.job_id, write: false, acceptance: items,
      routing: { worktree_verify_commit: source.worktree_commit, intent_id: 'I1' } } };
  const matches = value => plannerVerificationMatches(source, value, 'snapshot-1');
  assert.equal(matches(check), true);
  await t.test('plannerVerificationMatches rejects a single minor finding', () => {
    const patch = structuredClone(check);
    patch.context.routing.planner_verify_parent = 'P';
    assert.equal(matches(patch), true);
    Object.assign(patch.structured.criteria[0], { status: 'not_met', severity: 'minor' });
    assert.equal(matches(patch), false);
  });
  await t.test('planner verification keeps a minor finding open in the receipt', async () => {
    const { withReport } = await import('./receipts.mjs');
    const patch = structuredClone(check);
    patch.context.routing.planner_verify_parent = 'P';
    Object.assign(patch.structured.criteria[0], { status: 'not_met', severity: 'minor' });
    const value = withReport(patch);
    assert.equal(value.blocking.state, 'needs_fix');
    assert.equal(value.review_status, 'needs_attention');
    assert.doesNotMatch(nextStep(value), /通过（附小问题）|按通过结案/);
  });
  for (const patch of [
    { status: 'failed', error_kind: 'model_refused', refusal_scope: 'full' },
    { refusal_scope: 'partial' }, { verification_version: 'stale' }, { verification_integrity: 'changed' },
    { context: { ...check.context, owner: 'other' } }, { task_options: { engine: 'gemini' } },
    { context: { ...check.context, routing: { ...check.context.routing, worktree_verify_commit: '2'.repeat(40) } } },
    { structured: report(items.slice(1)) }, { structured: { ...check.structured, deviations: ['something left'] } },
  ]) assert.equal(matches({ ...check, ...patch }), false);
  check.structured.criteria[0].evidence = '';
  assert.equal(matches(check), false);
});

test('codex_run validates, stores and prompts for must_verify indices', async () => {
  const input = { task: 'Inspect the project layout.', acceptance, write: false };
  for (const must_verify of [[0], [3], [1.5], ['1'], '1']) {
    const h = harness();
    await assert.rejects(h.tools.codex_run.execute({ ...input, must_verify }, exec), /must_verify.*1–2/);
    assert.equal(h.start(), undefined);
  }
  for (const must_verify of [undefined, [2]]) {
    const h = harness();
    await h.tools.codex_run.execute({ ...input, must_verify }, exec);
    assert.deepEqual(h.payload().context.must_verify, must_verify);
    assert.equal(h.payload().prompt.includes('验收第 2 条必须实测'), must_verify !== undefined);
  }
});

const option = (argv, flag) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
const modelOptions = argv => ['--model', '--effort', '--service-tier'].map(flag => option(argv, flag));
const verifyOverrides = { verifyModel: 'codex/gpt-6.1-sol', verifyEffort: 'high', verifyServiceTier: 'fast' };

function pausedSource() {
  const source = sourceJob();
  source.context.must_verify = [1];
  return { ...source, execution_status: 'completed', report_status: 'valid', verification_status: 'unreviewed',
    review_status: 'needs_verification', finished_at: Date.now() / 1000 + 60 };
}

for (const mode of ['automatic', 'manual']) {
  test(`Codex verification overrides apply to ${mode} checks`, async () => {
    const source = pausedSource();
    Object.assign(source.task_options, { model: 'codex/gpt-6-astra', effort: 'xhigh' });
    const check = harness({ source, config: { ...verifyOverrides, model: 'codex/gpt-6-astra', effort: 'xhigh',
      autoVerify: mode === 'automatic' ? 'flagged' : 'off' } });
    if (mode === 'automatic') await check.tools.codex_status.execute({ job_id: source.job_id }, exec);
    else await check.verify();
    assert.equal(check.payload().context.verification_of, source.job_id);
    assert.deepEqual(modelOptions(check.start().argv), ['codex/gpt-6.1-sol', 'high', 'fast']);
  });
}

test('Codex verification overrides leave execution, ordinary reads and continuation unchanged', async () => {
  const config = { ...verifyOverrides, model: 'codex/gpt-6-astra', effort: 'xhigh', serviceTier: 'fast' };
  for (const write of [true, false]) {
    const run = harness({ config });
    await run.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write, scope: write ? ['docs'] : [] }, exec);
    assert.deepEqual(modelOptions(run.start().argv), ['codex/gpt-6-astra', write ? 'xhigh' : 'medium', 'fast']);
  }
  const source = sourceJob();
  source.structured.criteria[0].status = 'not_met';
  const continued = harness({ source, config: { ...config, serviceTier: 'default' } });
  await continued.tools.codex_continue.execute({ job_id: source.job_id }, exec);
  assert.equal(option(continued.start().argv, '--resume'), source.thread_id);
  assert.deepEqual(modelOptions(continued.start().argv), ['codex/gpt-6-astra', 'low', 'default']);
});

test('Codex verification overrides fall back independently and respect model A/B and provider prefixes', async () => {
  for (const [config, model, effort] of [
    [{ verifyModel: '', verifyEffort: '' }, 'original-model', 'medium'],
    [{ verifyModel: 'plain-model', readOnlyEffort: '' }, 'plain-model', 'low'],
    [{ modelAB: { enabled: true }, verifyEffort: 'max' }, 'new-default-model', 'max'],
    [{ modelAB: { enabled: true }, verifyModel: 'codex/check' }, 'codex/check', 'medium'],
  ]) {
    const check = harness({ config });
    await check.verify();
    assert.deepEqual(modelOptions(check.start().argv), [model, effort, 'priority']);
    assert.ok(!check.start().argv.includes('--model-ab'));
  }
});

test('Codex verification overrides reject invalid values before recording or forwarding them', async () => {
  for (const [verifyModel, verifyEffort] of [['bare', 'ultra'], ['  ', 1], [false, null], ['codex/', 'HIGH']]) {
    const check = harness({ config: { model: 'codex/default', verifyModel, verifyEffort } });
    await check.verify();
    assert.deepEqual(modelOptions(check.start().argv), ['original-model', 'medium', 'priority']);
    const loaded = JSON.parse(readFileSync(path.join(localAppData, 'dsh-codex-conductor', 'loaded.json'), 'utf8'));
    for (const key of ['verifyModel', 'verifyEffort']) {
      assert.equal(loaded[key], '');
      assert.ok(check.warnings.some(message => message.includes(`忽略无效的配置 ${key}`)));
    }
  }
});

test('verifyPaused suppresses automatic verification and points the planner to report review', async () => {
  const check = harness({ source: pausedSource(), config: { ...verifyOverrides, verifyPaused: true, autoVerify: 'flagged', plannerReads: 'products' } });
  const value = await check.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(check.start(), undefined);
  assert.equal(value.auto_verify, undefined);
  assert.match(value.next, /核验已按用户要求暂停/);
  assert.match(value.next, /codex_review/);
  assert.doesNotMatch(value.next, /codex_verify|核验后填写/);
});

for (const stage of ['later round', 'verification preflight', 'explicit verification']) {
  test(`nonp0 #1 reload during ${stage}`, async () => {
    const source = pausedSource();
    const jobs = backgroundJobs();
    const config = { autoVerify: 'flagged' };
    const disposers = [];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const old = harness({ source, jobs, config, disposers, async listed(argv, listing) {
      if (stage === 'later round' ? argv.includes('--parent-job') : argv.includes('--verification-of')) {
        entered.resolve();
        await release.promise;
      }
      return listing();
    } });
    const status = instance => instance.tools.codex_status.execute({ job_id: source.job_id }, exec);
    const explicit = stage === 'explicit verification';
    const pending = explicit ? old.verify() : status(old);
    await entered.promise;
    disposers.forEach(dispose => dispose());
    const paused = stage !== 'verification preflight';
    const current = harness({ source, jobs, config: { ...config, verifyPaused: paused } });
    const takeover = paused ? status(current) : Promise.all([status(current), status(current)]);
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    const [result] = await Promise.all([pending, takeover]);
    assert.equal(old.calls.filter(call => call.argv[0] === 'start').length, explicit ? 1 : 0);
    assert.equal(current.calls.filter(call => call.argv[0] === 'start').length, paused ? 0 : 1);
    if (explicit) assert.equal(result.job_id, 'VERIFY-1');
    else assert.equal(result.auto_verify, undefined);
  });
}

test('nonp0 #1 reload shares an automatic start already sent to the runner', async () => {
  const shared = { source: pausedSource(), jobs: backgroundJobs(), config: { autoVerify: 'flagged' } };
  const disposers = [];
  const sent = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const old = harness({ ...shared, disposers, onStart() { sent.resolve(); return reply.promise; } });
  const status = instance => instance.tools.codex_status.execute({ job_id: shared.source.job_id }, exec);
  const first = status(old);
  await sent.promise;
  disposers.forEach(dispose => dispose());
  const current = harness(shared);
  const second = status(current);
  await new Promise(resolve => setImmediate(resolve));
  reply.resolve();
  const receipts = await Promise.all([first, second]);
  assert.deepEqual(receipts.map(value => value.auto_verify?.job_id), ['VERIFY-1', 'VERIFY-1']);
  assert.equal(current.start(), undefined);
});

test('verifyPaused refuses codex_verify and verify_previous before querying or starting a job', async () => {
  for (const perJob of [false, true]) {
    const { tools } = harness({ config: { verifyPaused: true, plannerReads: 'products', worktree: { repos: ['/work'], perJob } } });
    for (const tool of [tools.codex_worktree, tools.codex_run, tools.codex_review]) {
      assert.match(tool.description, /按执行报告/);
      assert.doesNotMatch(tool.description, /核验通过|内容是否属实用 codex_verify|verify_previous 可在/);
    }
    assert.match(tools.codex_review.description, /report_accepted/);
    for (const tool of [tools.codex_run, tools.codex_continue]) {
      assert.match(tool.parameters.properties.verify_previous.description, /暂停/);
      assert.doesNotMatch(tool.description, /verify_previous 可在/);
    }
  }
  const check = harness({ config: { ...verifyOverrides, verifyPaused: true } });
  const run = { task: 'Inspect project layout', acceptance, write: false, verify_previous: 'SOURCE-1' };
  await assert.rejects(check.verify(), /核验已按用户要求暂停/);
  await assert.rejects(check.tools.codex_run.execute(run, exec), /核验已按用户要求暂停/);
  await assert.rejects(check.tools.codex_run_batch.execute({ jobs: [run] }, exec), /核验已按用户要求暂停/);
  await assert.rejects(check.tools.codex_continue.execute({ job_id: 'SOURCE-1', verify_previous: 'OTHER' }, exec), /核验已按用户要求暂停/);
  assert.equal(check.calls.length, 0);
});

test('verifyPaused prevents an old verification from being continued as a work order', async () => {
  const source = sourceJob();
  source.context.verification_of = 'PARENT';
  source.context.write = false;
  const check = harness({ source, config: { verifyPaused: true } });
  await assert.rejects(check.tools.codex_continue.execute({ job_id: source.job_id, resolution: 'Recheck the source report' }, exec),
    /核验已按用户要求暂停/);
  assert.equal(check.start(), undefined);
});

test('verifyPaused closes must_verify from a met report with a durable unverified label', async () => {
  const check = harness({ source: pausedSource(), config: { verifyPaused: true } });
  const criteria = acceptance.map((criterion, index) => ({ index: index + 1, status: 'met', evidence: `报告 ${criterion}` }));
  await check.tools.codex_review.execute({ job_id: 'SOURCE-1', status: 'verified', criteria, notes: '保留原注' }, exec);
  const saved = JSON.parse(check.calls.find(call => call.argv[0] === 'review').stdin);
  assert.equal(saved.status, 'report_accepted');
  assert.match(saved.notes, /保留原注/);
  assert.match(saved.notes, /未核验（核验已暂停）/);
  const closed = { ...pausedSource(), verification_status: saved.status, verification: saved };
  assert.match(nextStep(closed), /未核验（核验已暂停）/);
  assert.doesNotMatch(nextStep(closed), /已核验|核验通过/);
});

test('paused report receipts distinguish the recorder from an independent reviewer', () => {
  const { tools } = harness({ config: { verifyPaused: true } });
  for (const [status, notes, report] of [
    ['report_accepted', '', true], ['accepted_deviations', PAUSED_REVIEW, true],
    ['accepted_deviations', 'checked independently', false], ['verified', '', false],
  ]) {
    const value = { ...pausedSource(), verification_status: status, verification: { reviewer: 'planner', notes } };
    for (const tool of [tools.codex_status, tools.codex_review]) {
      const text = tool.output.render({}, value)[0].text;
      assert.ok(text.includes(status));
      if (report) {
        assert.match(text.split('\n')[0], /核验已暂停/);
        assert.match(text, /记录人：planner/);
        assert.doesNotMatch(text, /独立核验：|核验人：/);
      } else {
        assert.match(text, /独立核验：/);
        assert.match(text, /核验人：planner/);
        assert.doesNotMatch(text, /核验已暂停|记录人：/);
      }
    }
  }
});

test('paused failure advice never offers a disabled verification entry point', () => {
  const base = { status: 'failed', job_id: 'CHECK', context: { verification_of: 'SOURCE' } };
  for (const result of [
    { ...base, error_kind: 'verification_tree_changed', verification_changed_paths: ['a.txt'] },
    { ...base, status: 'completed', report_status: 'missing' },
    { ...base, context: { write: true }, error_kind: 'schema_invalid' },
  ]) {
    assert.doesNotMatch(nextStep(result, [], false, { verifyPaused: true }), /codex_verify|verify_previous/);
    assert.match(nextStep(result, [], false, { verifyPaused: false }), /codex_verify/);
  }
});

test('verifyPaused preserves unmet criteria and does not accept a missing execution report', async () => {
  for (const missing of [false, true]) {
    const source = pausedSource();
    if (missing) delete source.structured;
    else source.structured.criteria[0].status = 'not_met';
    const check = harness({ source, config: { verifyPaused: true, closeoutEvidence: 'off' } });
    const criteria = acceptance.map((criterion, index) => ({ index: index + 1, status: 'met', evidence: criterion }));
    await assert.rejects(check.tools.codex_review.execute({ job_id: source.job_id, status: 'verified', criteria }, exec), /执行报告/);
    assert.ok(!check.calls.some(call => call.argv[0] === 'review'));
    if (!missing) {
      criteria[0].status = 'not_met';
      await check.tools.codex_review.execute({ job_id: source.job_id, status: 'needs_changes', criteria }, exec);
      const saved = JSON.parse(check.calls.find(call => call.argv[0] === 'review').stdin);
      assert.equal(saved.criteria[0].status, 'not_met');
      assert.equal(saved.status, 'needs_changes');
    }
  }
});

test('verifyPaused overrides mandatory planner rules at runtime and leaves the prompt file intact', () => {
  const plannerPromptFile = path.join(localAppData, 'paused-planner.md');
  const text = '必须先派 codex_verify。';
  writeFileSync(plannerPromptFile, text);
  for (const verifyPaused of [true, false]) {
    const sections = [];
    harness({ sections, config: { ...verifyOverrides, plannerPromptFile, verifyPaused, autoVerify: 'flagged' } });
    const prompt = sections[0].text();
    assert.equal(prompt.includes('核验已按用户要求暂停'), verifyPaused);
    if (verifyPaused) assert.match(prompt, /执行报告.*codex_review/);
    else assert.ok(prompt.includes(text));
    assert.equal(readFileSync(plannerPromptFile, 'utf8'), text);
    const loaded = JSON.parse(readFileSync(path.join(localAppData, 'dsh-codex-conductor', 'loaded.json'), 'utf8'));
    assert.equal(loaded.verifyPaused, verifyPaused);
    assert.equal(loaded.verifyModel, 'codex/gpt-6.1-sol');
    assert.equal(loaded.verifyEffort, 'high');
    assert.equal(loaded.autoVerify.mode, verifyPaused ? 'off' : 'flagged');
  }
});

const receiptSkeleton = value => {
  const line = (value.next ?? value.rendered ?? '').split('\n').find(line => line.startsWith('codex_review {'));
  assert.ok(line, 'completion receipt must carry a codex_review skeleton');
  return JSON.parse(line.slice('codex_review '.length));
};

test('review skeleton first: completed deviations supply an unfilled skeleton that passes codex_review on the first submission', async () => {
  const now = Math.floor(Date.now() / 1000) + 60;
  const source = { ...sourceJob(), started_at: now - 10, finished_at: now,
    context: { ...sourceJob().context, must_verify: [1] },
    out_of_scope: ['extra.txt'], files_changed: [...sourceJob().files_changed, { path: 'extra.txt' }],
    structured: { ...report(), deviations: ['使用本地缓存'], unresolved: ['刷新记录待核对'],
      blockers: [{ id: 'B1', kind: 'environment', message: '网络不可达', question: '', resolution: '恢复网络' }],
      criteria: [...report().criteria, { criterion: '报告附加项', status: 'blocked', evidence: '待检查' }] } };
  const h = harness({ source, config: { plannerAnswers: true },
    verificationResult: { started_at: now + 1, finished_at: now + 2, execution_status: 'completed' } });
  const first = await h.tools.codex_status.execute({ job_id: 'SOURCE-1', wait_seconds: 3600 }, exec);
  assert.match(first.next, /codex_review \{"job_id":"SOURCE-1"/);
  const skeleton = receiptSkeleton(first);
  assert.deepEqual(skeleton, { job_id: 'SOURCE-1', status: '<待填>',
    criteria: [{ index: 1, status: '<待填>', evidence: '<待填>' }, { index: 2, status: '<待填>', evidence: '<待填>' }],
    report_rows: [{ row: 3, status: '<待填>', evidence: '<待填>' }],
    accepted_deviations: [{ kind: 'reported', index: 1, evidence: '<待填>' }, { kind: 'scope', index: 1, evidence: '<待填>' }],
    notes: 'unresolved#1: <待填>\nblocker:B1: <待填>' });
  await h.verify();
  skeleton.status = 'accepted_deviations';
  for (const c of [...skeleton.criteria, ...skeleton.report_rows]) {
    c.status = 'met';
    c.evidence = '独立核验 VERIFY-1 的对应条目已实测通过，docs/result.md:12 与原始出处相符';
  }
  for (const d of skeleton.accepted_deviations) d.evidence = '按已有授权核对缓存及 extra.txt，符合原始目标';
  skeleton.notes = 'unresolved#1: 已核对刷新记录\nblocker:B1: 已独立确认网络恢复';
  assert.equal((await h.tools.codex_review.execute(skeleton, exec)).verification_status, 'accepted_deviations');
  assert.equal(h.calls.filter(c => c.argv[0] === 'review').length, 1);
});

test('review skeleton first: unchanged second query reuses the earlier template and a changed shape sends a new one', async () => {
  const source = { ...sourceJob(), structured: { ...report(), deviations: ['使用本地缓存'] } };
  const h = harness({ source });
  await h.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  const second = await h.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.doesNotMatch(second.next, /codex_review \{/);
  assert.match(second.next, /沿用.*模板/);
  source.structured.deviations.push('补充偏差');
  const changed = receiptSkeleton(await h.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec));
  assert.deepEqual(changed.accepted_deviations.map(({ kind, index }) => ({ kind, index })),
    [{ kind: 'reported', index: 1 }, { kind: 'reported', index: 2 }]);
});

test('review skeleton first: must_verify, scope deviations, open criteria, unresolved and blockers each trigger the template', async () => {
  for (const fields of [
    { context: { ...sourceJob().context, must_verify: [2] } },
    { out_of_scope: ['extra.txt'], files_changed: [...sourceJob().files_changed, { path: 'extra.txt' }] },
    { structured: { ...report(), criteria: report().criteria.map((c, i) => i ? { ...c, status: 'not_met' } : c) } },
    { structured: { ...report(), unresolved: ['待核对记录'] } },
    { structured: { ...report(), blockers: [{ id: 'B1', kind: 'environment', message: '网络中断', question: '', resolution: '恢复网络' }] } },
  ]) {
    const first = await harness({ source: { ...sourceJob(), ...fields } }).tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
    assert.match(first.next, /codex_review \{"job_id":"SOURCE-1"/, JSON.stringify(fields));
  }
});

test('review skeleton first: auto-verification keeps the dispatch hint on the first line and the template in acceptance advice', async () => {
  const source = { ...sourceJob(), verification_status: 'unreviewed', finished_at: Math.floor(Date.now() / 1000) + 60,
    context: { ...sourceJob().context, must_verify: [1] } };
  const first = await harness({ source, running: true, config: { autoVerify: 'flagged' } })
    .tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.match(first.next.split('\n')[0], /^核验 VERIFY-1 已在后台运行，现在不要调 codex_status 干等。/);
  assert.match(first.next, /验收说明[\s\S]*codex_review \{"job_id":"SOURCE-1"/);
  assert.deepEqual(receiptSkeleton(first).criteria, [
    { index: 1, status: '<待填>', evidence: '<待填>' }, { index: 2, status: '<待填>', evidence: '<待填>' },
  ]);
});

test('review skeleton first: a rendered completion from an older instance receives the template before delivery', async () => {
  const source = { ...sourceJob(), structured: { ...report(), deviations: ['使用本地缓存'] } };
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/review-skeleton-clean-receipts.json', import.meta.url), 'utf8'));
  let delivered = false;
  const jobs = {
    list() { return [{ id: 'bg-src', owner: exec.agent.id, kind: 'codex', label: 'Codex SOURCE-1', status: 'running' }]; },
    wait() { return Promise.resolve({ id: 'bg-src', status: 'completed' }); },
    read() {
      if (delivered) return {};
      delivered = true;
      return { result: baseline[0].rendered[0].text.replace('偏离计划：无', '偏离计划：使用本地缓存') };
    },
  };
  const h = harness({ source, jobs });
  const first = await h.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.deepEqual(receiptSkeleton(first).accepted_deviations, [{ kind: 'reported', index: 1, evidence: '<待填>' }]);
  const second = await h.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.doesNotMatch(second.next, /codex_review \{/);
  assert.match(second.next, /沿用.*模板/);
});

test('review skeleton first: clean and review-exempt receipts stay byte-for-byte identical to the baseline', async () => {
  const cases = [sourceJob(), { ...sourceJob(), context: { ...sourceJob().context, verification_of: 'ROOT-1' },
    structured: { ...report(), deviations: ['只读核验的偏差'] } }];
  const actual = [];
  for (const source of cases) {
    const h = harness({ source });
    const value = await h.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
    actual.push({ value, rendered: h.tools.codex_status.output.render({}, value) });
  }
  assert.deepEqual(actual, JSON.parse(readFileSync(new URL('./fixtures/review-skeleton-clean-receipts.json', import.meta.url), 'utf8')));
});

test('codex_verify waits for running writers overlapping cwd or monitored paths across sessions', async () => {
  const cases = [
    { cwd: '/work/original' },
    { cwd: '/work/original/docs' },
    { cwd: '/work' },
    { cwd: '/work/other', task_options: { writable_roots: ['/work/original/docs'] } },
    { cwd: '/work/other', scope_paths: ['/work/original/docs'] },
    { cwd: '/work/other', scope: ['../original/docs'] },
  ];
  for (const fields of cases) {
    const writer = { job_id: 'WRITER-1', status: 'running', sandbox: 'workspace-write',
      context: { owner: 'another-session', write: true }, ...fields };
    const h = harness({ listed: () => ({ jobs: [writer], total: 1 }) });
    const value = await h.verify();
    assert.equal(h.start(), undefined, JSON.stringify(fields));
    assert.equal(value.status, 'blocked');
    assert.deepEqual(value.blocking_jobs, ['WRITER-1']);
    assert.match(value.next, /WRITER-1.*结束后.*codex_verify/);
    assert.ok(h.calls.some(({ argv }) => argv[0] === 'list' && !argv.includes('--owner') && !argv.includes('--cwd')));
  }
  const source = sourceJob();
  source.cwd = '/mnt/E/Project';
  source.scope_paths = ['E:/Shared/docs'];
  source.files_changed = [{ path: 'E:/Products/report.md' }];
  source.write_paths = ['E:/Evidence/result.json'];
  for (const cwd of ['/mnt/e/shared/docs', 'e:/products', '/mnt/e/evidence']) {
    const writer = { job_id: 'WRITER-2', status: 'running', cwd, context: { write: true } };
    const h = harness({ source, listed: () => ({ jobs: [writer], total: 1 }) });
    assert.equal((await h.verify()).status, 'blocked', cwd);
    assert.equal(h.start(), undefined);
  }
  // The runner monitors only the declared scope and products, so a writer elsewhere under the source cwd cannot fail the check.
  const elsewhere = { job_id: 'WRITER-3', status: 'running', cwd: 'e:\\PROJECT\\src', context: { write: true } };
  const h = harness({ source, listed: () => ({ jobs: [elsewhere], total: 1 }) });
  await h.verify();
  assert.ok(h.start());
});

test('codex_verify compares declared write scopes, not the cwd two research jobs share (e2e5 seq 59/60)', async () => {
  // e2e5: the last30days engine job and the Reddit job both ran in D:/AI-Workspace/ops with disjoint scope directories.
  const scope = ['/work/ops/collectors/last30days/data/monero-30d', '/work/ops/collectors/last30days/config'];
  const source = { ...sourceJob(), cwd: '/work/ops', scope, scope_paths: scope,
    files_changed: [{ path: 'collectors/last30days/data/monero-30d/engine.json' }], write_paths: [] };
  const run = async (fields, sourceFields = {}) => {
    const writer = { job_id: 'REDDIT-1', status: 'running', cwd: '/work/ops', sandbox: 'workspace-write',
      context: { owner: exec.agent.id, write: true }, ...fields };
    const h = harness({ source: { ...source, ...sourceFields }, listed: () => ({ jobs: [writer], total: 1 }) });
    return { value: await h.verify(), started: Boolean(h.start()) };
  };
  const reddit = { scope: ['/work/ops/tech-frontier-research/data/monero-30d-reddit'],
    scope_paths: ['/work/ops/tech-frontier-research/data/monero-30d-reddit'] };
  assert.equal((await run(reddit)).started, true);
  for (const [fields, sourceFields] of [
    [{ scope: ['collectors/last30days/config'], scope_paths: ['/work/ops/collectors/last30days/config'] }],
    [{ scope: ['collectors'], scope_paths: ['/work/ops/collectors'] }],
    [{}],
    [{ ...reddit, task_options: { writable_roots: ['/work/ops/collectors/last30days/config'] } }],
    [reddit, { scope: [], scope_paths: [], files_changed: [] }],
  ]) {
    const { value, started } = await run(fields, sourceFields);
    assert.equal(started, false, JSON.stringify([fields, sourceFields]));
    assert.equal(value.error_kind, 'verification_writes_running');
  }
});

test('codex_verify ignores non-overlapping, read-only and finished jobs', async () => {
  for (const fields of [
    { cwd: '/work/original-other' },
    { context: { write: false }, sandbox: 'danger-full-access' },
    { context: { write: false }, sandbox: 'workspace-write' },
    { context: {}, sandbox: 'read-only' },
    { status: 'completed' },
  ]) {
    const job = { job_id: 'OTHER-1', status: 'running', cwd: '/work/original', sandbox: 'workspace-write',
      context: { owner: exec.agent.id, write: true }, ...fields };
    const h = harness({ listed: () => ({ jobs: [job], total: 1 }) });
    await h.verify();
    assert.ok(h.start(), JSON.stringify(fields));
  }
});

test('codex_verify lists all writer pages and names every overlapping job', async () => {
  const h = harness({ listed: argv => {
    if (argv.includes('--owner')) return { jobs: [], total: 0 };
    const offset = Number(option(argv, '--offset'));
    return { jobs: [{ job_id: `WRITER-${offset}`, status: 'running', cwd: '/work/original', context: { write: true } }],
      total: 2, next_offset: offset === 0 ? 1 : null };
  } });
  const value = await h.verify();
  assert.equal(h.start(), undefined);
  assert.deepEqual(value.blocking_jobs, ['WRITER-0', 'WRITER-1']);
  assert.match(value.next, /WRITER-0.*WRITER-1/);
});

test('codex_verify still dispatches when the running-writer query fails', async () => {
  for (const failure of ['throw', 'error', 'invalid']) {
    const h = harness({ listed: argv => {
      if (argv.includes('--owner')) return { jobs: [], total: 0 };
      if (failure === 'throw') throw new Error('runner unavailable');
      return failure === 'error' ? { error_kind: 'bridge_error', error: 'runner unavailable' } : {};
    } });
    await h.verify();
    assert.ok(h.start(), failure);
  }
});

test('Gemini verification leaves the model and effort to agy when unconfigured', async () => {
  const h = harness({ config: { ...verifyOverrides, gemini: { command: gemini.command } } });
  await h.verify();
  assert.equal(option(h.start().argv, '--engine'), 'gemini');
  assert.equal(option(h.start().argv, '--model'), undefined);
  assert.equal(option(h.start().argv, '--effort'), undefined);
  assert.equal(option(h.start().argv, '--service-tier'), undefined);
});

test('Gemini execution passes effort only when explicitly configured or inherited', async () => {
  const h = harness({ config: { gemini: { command: gemini.command, model: gemini.model, forceEffort: true } } });
  await h.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false, engine: 'gemini' }, exec);
  assert.equal(option(h.start().argv, '--model'), gemini.model);
  assert.equal(option(h.start().argv, '--effort'), undefined);
  assert.match(h.tools.gemini_write.parameters.properties.effort.description, /模型名自带的档位/);
  const source = sourceJob();
  source.structured.criteria[0].status = 'not_met';
  source.engine = 'gemini';
  source.conversation_id = source.thread_id;
  delete source.thread_id;
  source.task_options = { ...source.task_options, model: null, effort: null };
  const resumed = harness({ source, config: { gemini } });
  await resumed.tools.codex_continue.execute({ job_id: source.job_id, fresh: false }, exec);
  assert.equal(option(resumed.start().argv, '--resume'), source.conversation_id);
  assert.equal(option(resumed.start().argv, '--model'), undefined);
  assert.equal(option(resumed.start().argv, '--effort'), undefined);
  const verification = harness({ source, config: { gemini: { command: gemini.command } } });
  await verification.verify({ engine: 'gemini' });
  assert.equal(option(verification.start().argv, '--resume'), undefined);
  assert.equal(option(verification.start().argv, '--effort'), undefined);
});

test('Gemini leases its account from dsh-agy-link and continues under the same one', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-pool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accountPool = path.join(dir, 'pool.json');
  const pool = { mode: 'sequential', activeAccountIds: { google: 'acc_a' }, lastActiveAccountId: 'acc_b', accounts: [
    { id: 'acc_off', dir: 'D:\pool\off', enabled: false },
    { id: 'acc_login', dir: 'D:\pool\login', enabled: true, authRequired: true },
    { id: 'acc_a', dir: 'D:\pool\a', enabled: true, proxyUrl: 'http://127.0.0.1:7894',
      cooldowns: { google: { cooldownUntil: Date.now() + 3600e3 } } },
    { id: 'acc_b', dir: 'D:\pool\b', enabled: true }] };
  writeFileSync(accountPool, JSON.stringify(pool));
  const config = { gemini: { command: gemini.command, model: gemini.model, proxy: 'http://127.0.0.1:7890', accountPool } };
  const run = async () => {
    const h = harness({ config });
    await h.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false, engine: 'gemini' }, exec);
    return h.start().argv;
  };
  // A fresh job leaves the choice to dsh-agy-link: the runner leases an account right before agy starts.
  let argv = await run();
  assert.equal(option(argv, '--agy-pool'), accountPool);
  assert.equal(option(argv, '--agy-home'), undefined);
  // The primary's HOME is this host's home directory, for a primary lease and for running without one.
  assert.equal(option(argv, '--agy-primary-home'), homedir());
  assert.equal(option(argv, '--agy-proxy'), 'http://127.0.0.1:7890');

  const source = sourceJob();
  source.structured.criteria[0].status = 'not_met';
  source.engine = 'gemini';
  source.conversation_id = 'conversation-a';
  delete source.thread_id;
  source.task_options = { ...source.task_options, engine: 'gemini', agy_home: 'd:\POOL\a' };
  const resume = async (input) => {
    const h = harness({ source, config });
    await h.tools.codex_continue.execute({ job_id: source.job_id, ...input }, exec);
    return h.start().argv;
  };
  await assert.rejects(resume({ fresh: false }), /原会话账号不可用/);
  pool.accounts[2].cooldowns.google.cooldownUntil = Date.now() + 30000;
  writeFileSync(accountPool, JSON.stringify(pool));
  argv = await resume({ fresh: false });
  assert.equal(option(argv, '--resume'), 'conversation-a');
  assert.equal(option(argv, '--agy-home'), 'D:\pool\a');
  assert.equal(option(argv, '--agy-pool'), accountPool);
  assert.equal(option(await resume({ fresh: true }), '--agy-home'), undefined);
  assert.equal(option(await resume({ engine: 'codex' }), '--agy-home'), undefined);
  assert.equal(option(await resume({ engine: 'codex' }), '--agy-pool'), undefined);
  // A conversation without agy_home ran on the primary, whose conversations live under this host's home directory.
  writeFileSync(accountPool, JSON.stringify({ ...pool, accounts: [...pool.accounts, { id: 'acc_primary', dir: '', systemHome: true, enabled: true }] }));
  delete source.task_options.agy_home;
  argv = await resume({ fresh: false });
  assert.equal(option(argv, '--resume'), 'conversation-a');
  assert.equal(option(argv, '--agy-home'), homedir());
  assert.equal(option(argv, '--agy-pool'), accountPool);
  source.task_options.agy_home = 'd:\POOL\a';
  writeFileSync(accountPool, JSON.stringify({ ...pool, accounts: pool.accounts.filter(a => a.id !== 'acc_a') }));
  await assert.rejects(resume({ fresh: false }), /已不在 DSH 账号池/);
  writeFileSync(accountPool, JSON.stringify({ ...pool, accounts: pool.accounts.slice(0, 2) }));
  await assert.rejects(run(), /没有可用账号/);
  writeFileSync(accountPool, '{');
  await assert.rejects(run(), /读取 DSH agy 账号池失败/);
});

test('a Codex usage limit stops Codex dispatch until the stated reset time', async () => {
  const { codexQuotaUntil } = await import('./engines.mjs');
  assert.equal(codexQuotaUntil('You’ve hit your usage limit. Visit the usage page or try again at Nov 23rd, 2026 11:23 PM.'),
    new Date(2026, 10, 23, 23, 23).getTime());
  assert.equal(codexQuotaUntil('You have hit your usage limit.', 1000), 1000 * 1000 + 30 * 60_000);
  assert.equal(codexQuotaUntil('You have hit your usage limit.'), 0);
  // A reset later the same day is stated as a time only; one that already passed that day means tomorrow.
  const noon = new Date(2026, 10, 21, 12, 0).getTime() / 1000;
  assert.equal(codexQuotaUntil('You’ve hit your usage limit. Try again at 11:23 PM.', noon), new Date(2026, 10, 21, 23, 23).getTime());
  assert.equal(codexQuotaUntil('You’ve hit your usage limit. Try again at 9:05 AM.', noon), new Date(2026, 10, 22, 9, 5).getTime());
  assert.equal(codexQuotaUntil('You’ve hit your usage limit. Try again at 11:23 PM.'), 0);
  assert.equal(codexQuotaUntil('stream disconnected'), 0);
  assert.equal(codexQuotaUntil(undefined), 0);

  const limited = { status: 'failed', error_kind: 'permanent', structured: undefined,
    error: 'You’ve hit your usage limit. Visit the usage page or try again at Jan 2nd, 2099 1:00 AM.' };
  const input = { task: 'Inspect the project layout.', acceptance, write: false };
  const starts = h => h.calls.filter(call => call.argv[0] === 'start');
  const windows = { cwd: 'D:/work/project' };
  const h = harness({ config: { gemini, defaultHostAccess: true }, verificationResult: limited });
  await h.tools.codex_run.execute(input, exec);
  assert.equal(option(starts(h)[0].argv, '--engine'), undefined, 'the first task still goes to Codex');
  // A new task with no engine of its own moves to Gemini, without the Codex-only options.
  const moved = await h.tools.codex_run.execute({ ...input, ...windows, model: 'codex/other', use_user_config: true }, exec);
  assert.equal(option(starts(h)[1].argv, '--engine'), 'gemini');
  assert.equal(option(starts(h)[1].argv, '--model'), gemini.model);
  assert.ok(!starts(h)[1].argv.includes('--service-tier') && !starts(h)[1].argv.includes('--use-user-config'));
  assert.match(moved.next, /Codex 额度已用完（预计 2099.*恢复），本单已改派 Gemini/);
  // Codex asked for by name, or a Codex thread, is refused before anything starts.
  for (const extra of [{ engine: 'codex' }, { resume: 'thread-1' }]) {
    await assert.rejects(h.tools.codex_run.execute({ ...input, ...extra }, exec), /Codex 额度已用完，预计 2099.*未启动任务。改传 engine: "gemini"/);
  }
  await assert.rejects(h.verify({ engine: 'codex' }), /Codex 额度已用完/);
  assert.equal(starts(h).length, 2);
  // Gemini is not handed a task it cannot run (no host access, or a directory outside the Windows drives),
  // and another model's exhausted channel does not stop the configured one.
  for (const [config, extra] of [[{ gemini, defaultHostAccess: true, geminiFallback: false }, windows], [{ gemini }, windows],
    [{ gemini, defaultHostAccess: true }, {}]]) {
    const off = harness({ config, verificationResult: limited });
    await off.tools.codex_run.execute(input, exec);
    await assert.rejects(off.tools.codex_run.execute({ ...input, ...extra }, exec), /Codex 额度已用完.*重新加载插件/);
    assert.equal(starts(off).length, 1);
  }
  const other = harness({ config: { gemini, defaultHostAccess: true },
    verificationResult: { ...limited, task_options: { model: 'other/model' } } });
  await other.tools.codex_run.execute(input, exec);
  await other.tools.codex_run.execute(input, exec);
  assert.deepEqual(starts(other).map(call => option(call.argv, '--engine')), [undefined, undefined]);
});

test('codex_run refuses a bare model name when the configured model carries a provider prefix', async () => {
  const input = { task: 'Inspect the project layout.', acceptance, write: false };
  const h = harness({ config: { model: 'codex/gpt-default' } });
  await assert.rejects(h.tools.codex_run.execute({ ...input, model: 'gpt-other' }, exec), /model 要带提供方前缀，例如 codex\/gpt-other/);
  assert.equal(h.start(), undefined);
  await h.tools.codex_run.execute({ ...input, model: 'codex/gpt-other' }, exec);
  assert.equal(option(h.start().argv, '--model'), 'codex/gpt-other');
  const plain = harness();
  await plain.tools.codex_run.execute({ ...input, model: 'gpt-other' }, exec);
  assert.equal(option(plain.start().argv, '--model'), 'gpt-other');
});

test('Gemini provider failure tells the planner how to redispatch on Codex', async () => {
  const failure = { status: 'failed', error_kind: 'provider_permanent', error: 'model not available',
    task_options: { engine: 'gemini' }, structured: undefined };
  const h = harness({ config: { gemini }, verificationResult: failure });
  assert.match((await h.verify()).next, /codex_verify.*SOURCE-1.*engine: "codex"/);
  const task = await h.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false, engine: 'gemini' }, exec);
  assert.match(task.next, /codex_run.*engine: "codex"/);
  assert.match(task.next, /model not available/);
  assert.match(nextStep({ ...failure, error_kind: 'bad_arguments', error: 'agy rejected flag --json-schema' }),
    /Gemini 启动参数无效.*--json-schema/);
  assert.match(nextStep({ ...failure, error_kind: 'bad_arguments', error: 'agy requires a local Windows drive path: /home/user/project' }),
    /不在 Windows 盘符下.*engine: "codex"/);
  // With the executor locked to Gemini an engine switch is ignored, so the receipt says to stop and tell the user.
  for (const verification_of of [undefined, 'SOURCE-1']) {
    const locked = nextStep({ ...failure, job_id: 'JOB-1', context: { verification_of } }, undefined, undefined, { lockEngine: true });
    assert.match(locked, /model not available.*执行端已锁定为 Gemini.*不要再派新任务：先向用户说明原因/);
    assert.doesNotMatch(locked, /engine: "codex"/);
    assert.match(locked, verification_of ? /对原任务 SOURCE-1 重新 codex_verify/ : /codex_run.*builds_on: \["JOB-1"\]/);
    if (!verification_of) assert.doesNotMatch(locked, /codex_continue/);
  }
  const lockedRun = harness({ config: { gemini, lockEngine: true, defaultEngine: 'gemini' }, verificationResult: failure });
  assert.match((await lockedRun.verify()).next, /执行端已锁定为 Gemini/);
});

test('a fresh Codex continuation without Gemini uses the current model and service tier', async () => {
  const source = sourceJob();
  source.structured.criteria[0].status = 'not_met';
  const h = harness({ source });
  await h.tools.codex_continue.execute({ job_id: source.job_id, fresh: true }, exec);
  assert.equal(option(h.start().argv, '--resume'), undefined);
  assert.equal(option(h.start().argv, '--model'), 'new-default-model');
  assert.equal(option(h.start().argv, '--service-tier'), 'new-default-tier');
});

test('codex_run uses the configured default engine and a per-task override', async () => {
  const args = { task: 'Inspect the project layout.', acceptance, write: false };
  for (const [requested, selected] of [[undefined, 'gemini'], ['codex', 'codex'], ['gemini', 'gemini']]) {
    const h = harness({ config: { gemini, defaultEngine: 'gemini', maxGeminiRunningJobs: 3, defaultHostAccess: true } });
    await h.tools.codex_run.execute({ ...args, ...(requested ? { engine: requested } : {}) }, exec);
    const { argv } = h.start();
    assert.equal(option(argv, '--sandbox'), 'danger-full-access');
    assert.equal(option(argv, '--engine') ?? 'codex', selected);
    assert.equal(option(argv, '--model'), selected === 'gemini' ? gemini.model : 'new-default-model');
    assert.equal(option(argv, '--effort'), selected === 'gemini' ? gemini.effort : 'medium');
    assert.equal(option(argv, '--max-engine-running'), selected === 'gemini' ? '3' : undefined);
    assert.equal(option(argv, '--service-tier'), selected === 'gemini' ? undefined : 'new-default-tier');
  }
});

test('codex_verify switches engines by default and starts an independent read-only session', async () => {
  for (const [from, override, enabled, to] of [
    ['codex', undefined, true, 'gemini'], ['gemini', undefined, true, 'codex'],
    ['codex', 'codex', true, 'codex'], ['gemini', undefined, false, 'gemini'],
  ]) {
    const source = sourceJob();
    if (from === 'gemini') {
      source.engine = 'gemini';
      source.conversation_id = source.thread_id;
      delete source.thread_id;
    }
    const h = harness({ source, config: { gemini, crossEngineVerify: enabled } });
    await h.verify(override ? { engine: override } : {});
    const { argv } = h.start();
    assert.equal(option(argv, '--engine') ?? 'codex', to);
    assert.equal(option(argv, '--resume'), undefined);
    assert.equal(option(argv, '--sandbox'), undefined);
    assert.equal(h.payload().context.write, false);
    assert.equal(h.payload().context.verification_of, 'SOURCE-1');
    assert.equal(option(argv, '--model'), from === to ? 'original-model' : to === 'gemini' ? gemini.model : 'new-default-model');
  }
});

test('codex_continue retains the native session and settings or starts fresh on an engine switch', async () => {
  for (const [from, to, fresh] of [['gemini', 'gemini', false], ['gemini', 'codex', false], ['codex', 'gemini', false], ['codex', 'codex', true]]) {
    const source = sourceJob();
    source.structured.criteria[0].status = 'not_met';
    if (from === 'gemini') {
      source.engine = 'gemini';
      source.conversation_id = source.thread_id;
      delete source.thread_id;
    }
    const h = harness({ source, config: { gemini, defaultEngine: from === 'codex' ? 'gemini' : 'codex' } });
    await h.tools.codex_continue.execute({ job_id: source.job_id, ...(to !== from ? { engine: to } : {}), fresh }, exec);
    const { argv } = h.start();
    assert.equal(option(argv, '--engine') ?? 'codex', to);
    assert.equal(option(argv, '--resume'), !fresh && from === to ? 'original-thread' : undefined);
    assert.equal(option(argv, '--model'), from === to && !fresh ? 'original-model' : to === 'gemini' ? gemini.model : 'new-default-model');
    assert.equal(option(argv, '--effort'), from === to ? 'low' : 'high');
    assert.equal(option(argv, '--sandbox'), 'workspace-write');
    assert.equal(option(argv, '--service-tier'), to === 'gemini' ? undefined : 'new-default-tier');
    assert.match(h.payload().prompt, /上轮未满足项/);
  }
});

test('271 A6: compatible cooling account determines selection and runtime cap', async () => {
  const accountPool = path.join(localAppData, 'pool271.json');
  const modelCatalog = path.join(localAppData, 'catalog271.json');
  writeFileSync(accountPool, JSON.stringify({ accounts: [
    { id: 'a', dir: 'D:/one', enabled: true },
    { id: 'b', dir: 'D:/two', enabled: true, cooldowns: { google: { cooldownUntil: Date.now() + 30000 } } },
  ] }));
  writeFileSync(modelCatalog, JSON.stringify({ accounts: {
    a: { models: [{ id: 'other' }] }, b: { models: [{ id: gemini.model }] },
  } }));
  const options = { modelCatalog, maxWaitMs: 60000 };
  assert.equal(poolAccount(accountPool, gemini.model, undefined, options).id, 'b');
  assert.equal(geminiQuotaCap(accountPool, gemini.model, 18, options).tier, 'cooling_down');
  const runtime = harness({ config: { gemini: { ...gemini, accountPool, modelCatalog }, lockTimeoutSeconds: 60, maxGeminiRunningJobs: 18 } });
  const result = await runtime.execute({ name: 'codex_runtime', arguments: {}, agent: exec.agent }, async () => ({ value: {}, content: [] }));
  assert.equal(result.value.gemini_quota_cap.cap, 3);
});

test('271 S1: pinned account cannot borrow another account eligibility', () => {
  const pool = path.join(localAppData, 'pinned271.json');
  for (const flags of [{ enabled: false }, { authRequired: true }, { quotas: { google: { remainingFraction: 0 } } },
    { cooldowns: { google: { cooldownUntil: Date.now() + 30000 } } }]) {
    writeFileSync(pool, JSON.stringify({ accounts: [{ dir: 'D:/one', enabled: true, ...flags }, { dir: 'D:/two', enabled: true }] }));
    assert.throws(() => poolAccount(pool, gemini.model, 'D:/one'), /原会话账号不可用/);
  }
  assert.equal(poolAccount(pool, gemini.model, 'D:/one', { maxWaitMs: 60000 }).dir, 'D:/one');
});

test('271 A7: locked engine refuses fallback and a takeover never recurses', async () => {
  const source = { ...sourceJob(), status: 'failed', error_kind: 'upstream_rejected', fallback_safe: true };
  for (const locked of [true, false]) {
    const parent = locked ? source : { ...source, context: { ...source.context, fallback_of: 'parent' } };
    const runner = harness({ source: parent, config: { gemini, lockEngine: locked, defaultEngine: 'codex' } });
    const value = await runner.tools.codex_status.execute({ job_id: source.job_id }, exec);
    assert.equal(Boolean(runner.start()), false);
    if (locked) assert.match(value.fallback.error, /锁定/);
    else assert.equal(value.fallback, undefined);
  }
  const runner = harness({ source, config: { gemini }, verificationResult: { engine: 'codex' } });
  const value = await runner.tools.codex_status.execute({ job_id: source.job_id }, exec);
  assert.equal(value.fallback.engine, 'codex');
  assert.match(value.next, /已转交 Codex 任务 VERIFY-1/);
});

test('terminal Codex failure starts Gemini only on a runner-confirmed no-write result', async () => {
  for (const [fallbackSafe, enabled, lockEngine = false] of [[true, true], [false, true], [true, false], [true, true, true]]) {
    const source = { ...sourceJob(), status: 'failed', error_kind: 'upstream_rejected', fallback_safe: fallbackSafe };
    const h = harness({ source, config: { gemini, geminiFallback: enabled, lockEngine } });
    const value = await h.tools.codex_status.execute({ job_id: source.job_id }, exec);
    if (!fallbackSafe || !enabled || lockEngine) {
      assert.equal(h.start(), undefined);
      if (lockEngine) assert.match(value.fallback.error, /引擎已锁定/);
      else assert.equal(value.fallback, undefined);
      continue;
    }
    assert.equal(option(h.start().argv, '--engine'), 'gemini');
    assert.equal(option(h.start().argv, '--resume'), undefined);
    assert.equal(h.payload().context.fallback_of, source.job_id);
    assert.equal(h.payload().context.continuation.parent_job_id, source.job_id);
    assert.deepEqual(h.payload().context.acceptance, acceptance);
    assert.match(h.payload().prompt, /上一轮报告摘要/);
    assert.equal(value.fallback.job_id, 'VERIFY-1');
    assert.equal(value.fallback.engine, 'gemini');
    assert.match(value.next, /已转交 Gemini 任务 VERIFY-1/);
  }
});

test('an unloaded instance does not start a Gemini takeover on its stale configuration', async () => {
  const source = { ...sourceJob(), status: 'failed', error_kind: 'upstream_rejected', fallback_safe: true };
  const disposers = [];
  const h = harness({ source, config: { gemini }, disposers });
  disposers.forEach((dispose) => dispose());
  const value = await h.tools.codex_status.execute({ job_id: source.job_id }, exec);
  assert.equal(h.start(), undefined);
  assert.equal(value.fallback, undefined);
});

test('must_verify is checked before sampling and needs a matching independent result at closeout', async () => {
  const source = { ...sourceJob(), started_at: 10, finished_at: 20 };
  source.context.must_verify = [2, 1];
  const h = harness({ source, config: { closeoutEvidence: 'off' },
    verificationResult: { execution_status: 'completed', started_at: 21, finished_at: 23 } });
  const criteria = acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: 'Reviewed the original report.' }));
  for (const status of ['verified', 'accepted_deviations']) {
    await assert.rejects(h.tools.codex_review.execute({ job_id: source.job_id, status, criteria }, exec),
      /验收第 2 条.*codex_verify[\s\S]*验收第 1 条/);
  }
  assert.ok(!h.calls.some(call => call.argv[0] === 'review'));
  await h.verify({ samples: 1 });
  const { context, prompt } = h.payload();
  assert.match(context.acceptance[0], /^原验收第 2 条（必须实测）/);
  assert.match(context.acceptance[1], /^原验收第 1 条（必须实测）/);
  assert.match(context.acceptance[3], /抽查 1 条/);
  assert.match(prompt, /第 5 条验收的 evidence/);
  for (const status of ['verified', 'accepted_deviations']) {
    const result = await h.tools.codex_review.execute({ job_id: source.job_id, status, criteria }, exec);
    assert.equal(result.verification_status, status);
  }
  delete source.context.must_verify;
  const legacy = harness({ source });
  assert.equal((await legacy.tools.codex_review.execute({ job_id: source.job_id, status: 'verified', criteria }, exec)).verification_status, 'verified');
});

// codex_review 中位 3.2 秒，主要耗在串行起 wsl.exe：抽查行与复核依据互不依赖，并行查。
test('a verified closeout looks up the sample verdict and the criterion support in parallel', async () => {
  const source = { ...sourceJob(), started_at: 10, finished_at: 20 };
  source.context.must_verify = [1];
  let inflight = 0;
  let most = 0;
  const h = harness({ source, config: { closeoutEvidence: 'off' }, verificationResult: { execution_status: 'completed', started_at: 21, finished_at: 23 },
    listed: async (_argv, listing) => {
      most = Math.max(most, ++inflight);
      await new Promise(resolve => setImmediate(resolve));
      inflight--;
      return listing();
    } });
  await h.verify({ samples: 1 });
  most = 0;
  const criteria = acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: 'Reviewed the original report.' }));
  assert.equal((await h.tools.codex_review.execute({ job_id: source.job_id, status: 'verified', criteria }, exec)).verification_status, 'verified');
  assert.equal(most, 2);
});

function reworkHistory(rounds, severity, config = {}, pageFields = () => ({})) {
  const records = [];
  let source, check;
  for (let i = 0; i <= rounds; i++) {
    const parent = source?.job_id;
    source = { ...sourceJob(), job_id: i === rounds ? 'SOURCE-1' : `R${i}`, thread_id: undefined,
      execution_status: 'completed', started_at: 10 * i + 1, finished_at: 10 * i + 2, verification_status: 'unreviewed' };
    if (i === 1) source.context.supersedes_job_id = parent;
    else if (i === 2) source.context.planner_parent_job_id = parent;
    else if (parent) source.parent_job_id = parent;
    check = { job_id: `CHECK-${i}`, status: 'completed', execution_status: 'completed', report_status: 'valid',
      started_at: 10 * i + 3, finished_at: 10 * i + 4,
      context: { owner: exec.agent.id, acceptance, write: false, verification_of: source.job_id }, structured: report() };
    const row = check.structured.criteria[0];
    row.status = 'not_met';
    row.evidence = '重算只有 224 次';
    if (i === rounds && severity) row.severity = severity;
    records.push(source, check);
  }
  const others = Object.fromEntries(records.map(job => [job.job_id, job]));
  const fixture = harness({ source, others, running: true,
    config: { closeoutGuard: false, convergenceGuard: false, ...config },
    listed(argv) {
      const filter = key => argv[argv.indexOf(key) + 1];
      const jobs = records.filter(job => (!argv.includes('--parent-job') || job.parent_job_id === filter('--parent-job')) &&
        (!argv.includes('--verification-of') || job.context.verification_of === filter('--verification-of')) &&
        !argv.includes('--status')).reverse();
      return { jobs, total: jobs.length, ...pageFields(argv) };
    } });
  const caller = { agent: { ...exec.agent, session: { ...exec.agent.session, log: [] } } };
  const reply = (text, time, source = { kind: 'user', principal: { kind: 'owner' } }) =>
    caller.agent.session.log.push({ type: 'user/message', time, data: { source, content: [{ type: 'text', text }] } });
  const review = () => fixture.tools.codex_review.execute({ job_id: source.job_id, status: 'needs_changes',
    criteria: acceptance.map((_, i) => ({ index: i + 1, status: i ? 'met' : 'not_met', evidence: '复查报告数字和出处' })) }, caller);
  const resume = () => fixture.tools.codex_continue.execute({ job_id: source.job_id, resolution: '按核对结果修正报告' }, caller);
  const replace = () => fixture.tools.codex_run.execute({ task: source.context.task, acceptance, write: true,
    scope: ['docs'], supersedes_job_id: source.job_id }, caller);
  return { ...fixture, source, check, records, others, caller, review, resume, replace, reply };
}

test('severity: minor passes, mixed fails, missing severity remains substantive', async () => {
  const { withReport, render } = await import('./receipts.mjs');
  const { check } = reworkHistory(0, 'minor');
  const receipt = () => {
    const value = withReport(check);
    assert.equal(value.report_status, 'valid');
    return render({ ...value, next: nextStep(value) })[0].text;
  };
  check.structured.criteria[0].evidence = '证据表多三列';
  assert.match(receipt(), /通过（附小问题）[\s\S]*小问题[\s\S]*证据表多三列[\s\S]*按通过结案/);
  assert.equal(withReport(check).blocking.state, 'clear');
  const second = check.structured.criteria[1];
  Object.assign(second, { status: 'not_met', severity: 'substantive', evidence: '实测仍有四处缺口' });
  assert.match(receipt(), /不通过[\s\S]*实质问题[\s\S]*实测仍有四处缺口[\s\S]*小问题[\s\S]*证据表多三列/);
  delete second.severity;
  assert.match(receipt(), /不通过[\s\S]*实质问题[\s\S]*实测仍有四处缺口/);
  second.status = 'blocked';
  assert.doesNotMatch(receipt(), /按通过结案/);
  assert.equal(withReport(check).blocking.state, 'unclassified');
});

test('severity: legacy receipt keeps original rows and needs_fix', async () => {
  const { withReport, render } = await import('./receipts.mjs');
  const { check } = reworkHistory(0);
  const value = withReport(check);
  assert.equal(value.report_status, 'valid');
  assert.equal(value.blocking.state, 'needs_fix');
  assert.deepEqual(value.report, check.structured);
  const text = render(value)[0].text;
  assert.match(text, /completed · 1 met \/ 1 not_met · 待关注/);
  assert.match(text, /✗ 1\. 核对原任务书及产物 —— 重算只有 224 次\n✓ 2\./);
  assert.doesNotMatch(text, /附小问题|实质问题/);
});

test('severity: latest minor stops review, continue and replacement until an owner message', async () => {
  const h = reworkHistory(0, 'minor');
  h.records.push({ ...structuredClone(h.check), job_id: 'OLDER', finished_at: 3,
    structured: { ...report(), criteria: [{ criterion: '数字', status: 'not_met', evidence: '错误' }] } });
  h.check.structured.criteria[0].evidence = '证据表多三列';
  const denied = /没有实质问题.*按通过结案.*回执.*不要返工/;
  await assert.rejects(h.review(), denied);
  await assert.rejects(h.resume(), denied);
  await assert.rejects(h.replace(), denied);
  h.reply('请修改报告', 3900);
  h.reply('请修改报告', 4900, { kind: 'user', via: 'bark-ring-night' });
  await assert.rejects(h.review(), denied);
  h.reply('现在进度如何？', 5000);
  h.reply('继续', 6000, { kind: 'plugin:dsh-client-auto-continue' });
  assert.equal((await h.review()).verification_status, 'needs_changes');
  h.source.verification_status = 'needs_changes';
  await h.resume();
  assert.ok(h.start());
});

test('rework: legacy not_met cannot start an unreviewed all-met source', async () => {
  const h = reworkHistory(0);
  const result = await h.resume();
  assert.equal(result.continuation_ready, false);
  assert.match(result.next, /原任务自报已满足验收，先独立核验/);
  assert.equal(h.start(), undefined);
});

test('rework: incomplete history warns and preserves all three original entry points', async t => {
  for (const gap of ['corrupt check', 'missing source', 'missing parent']) {
    for (const entry of ['review', 'resume', 'replace']) await t.test(`${gap} / ${entry}`, async () => {
      const h = reworkHistory(0, 'minor', {}, argv =>
        gap === 'corrupt check' && argv.includes('--rework-for') ? { eof: false } : {});
      if (gap === 'missing source') h.records.shift();
      if (gap === 'missing parent') h.source.parent_job_id = 'MISSING';
      if (entry === 'resume') h.source.verification_status = 'needs_changes';
      if (entry === 'replace') Object.assign(h.source, { status: 'failed', execution_status: 'failed', report_status: 'missing' });
      const result = await h[entry]();
      if (entry === 'review') assert.equal(result.verification_status, 'needs_changes');
      else assert.ok(h.start());
      assert.ok(h.warnings.some(line => line.includes('返工') && line.includes('不完整')));
    });
  }
});

test('rework: incomplete closeout page without next_offset cannot block continue', async () => {
  const h = reworkHistory(0, 'minor', { closeoutGuard: true }, argv =>
    argv.includes('--started-between') ? { eof: false } : {});
  h.source.verification_status = 'needs_changes';
  await h.resume();
  assert.ok(h.start());
  assert.ok(h.warnings.some(line => line.includes('返工') && line.includes('不完整')));
  assert.equal(h.calls.filter(call => call.argv.includes('--rework-for')).length, 0);
});

test('severity: clean and blocked checks keep the original review behavior', async () => {
  const h = reworkHistory(0, 'substantive');
  h.check.structured = report();
  assert.equal((await h.review()).verification_status, 'needs_changes');
  h.check.structured.criteria[0].status = 'blocked';
  assert.equal((await h.review()).verification_status, 'needs_changes');
});

test('rework: unavailable history or unreadable check warns and falls back to ordinary review', async () => {
  const source = { ...sourceJob(), started_at: 1, finished_at: 2 };
  const target = { job_id: 'V', execution_status: 'completed', finished_at: 3,
    context: { owner: exec.agent.id, verification_of: source.job_id } };
  for (const response of [{ error_kind: 'bridge_error' }, { jobs: [target] }]) {
    const h = harness({ source, listed: () => response });
    const criteria = acceptance.map((_, i) => ({ index: i + 1, status: 'not_met', evidence: '检查有缺口' }));
    const result = await h.tools.codex_review.execute({ job_id: source.job_id, status: 'needs_changes', criteria }, exec);
    assert.equal(result.verification_status, 'needs_changes');
    assert.equal(h.calls.filter(({ argv }) => argv[0] === 'list').length, 1);
    assert.equal(h.calls.filter(({ argv }) => argv[0] === 'status').length, 1);
    assert.ok(h.warnings.some(line => line.includes('返工')));
  }
});

test('severity: minor sample and measured row support verified closeout with receipt notes', async () => {
  const source = { ...sourceJob(), started_at: 10, finished_at: 20 };
  source.context.must_verify = [1];
  const h = harness({ source, verificationResult: { execution_status: 'completed', started_at: 21, finished_at: 23,
    get structured() {
      const value = report(h.payload().context.acceptance);
      for (const row of value.criteria.filter((c, i) => i === 0 || c.criterion.startsWith('每条写明核对的结论'))) {
        Object.assign(row, { status: 'not_met', severity: 'minor', evidence: '行号有误，已另行逐字核实' });
      }
      return value;
    } } });
  const result = await h.verify();
  assert.match(result.next, /通过（附小问题）/);
  assert.doesNotMatch(result.next, /needs_changes|误判依据/);
  const criteria = acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: '独立实测结果与验收要求相符' }));
  await h.tools.codex_review.execute({ job_id: source.job_id, status: 'verified', criteria }, exec);
  assert.match(JSON.parse(h.calls.find(call => call.argv[0] === 'review').stdin).notes, /小问题.*行号有误/);
});

test('rework: fourth round stops across supersedes, planner child and continue, only owner can renew', async () => {
  const h = reworkHistory(3, 'substantive');
  // 满额不再请用户决定：这里没有临时许可（非 Gemini、未开 guarded），写明未能转交并自动按偏差结案。
  const denied = /已返工 3 轮[\s\S]*未能转交 DeepSeek[\s\S]*重算只有 224 次/;
  await assert.rejects(h.review(), error => denied.test(error.message) && !/用户本人决定|等用户/.test(error.message));
  const closing = h.calls.filter(call => call.argv[0] === 'review').map(call => JSON.parse(call.stdin));
  assert.ok(closing.some(review => review.status === 'accepted_deviations' && /未能转交 DeepSeek/.test(review.notes)));
  await assert.rejects(h.resume(), denied);
  await assert.rejects(h.replace(), denied);
  for (const source of [{ kind: 'user', via: 'bark-ring-night' }, { kind: 'plugin:dsh-client-auto-continue' },
    { kind: 'user', principal: { kind: 'owner' }, rpcId: 'resume-1' }, { kind: 'user-question-reply' }]) {
    h.reply('请继续返工', 35000, source);
    await assert.rejects(h.review(), denied);
  }
  h.reply('Harness 已重启，接着上次中断的地方继续。', 36000);
  await assert.rejects(h.review(), denied);
  h.reply('继续', 37000);
  await assert.rejects(h.review(), denied);
  h.reply('收到', 38000);
  assert.equal((await h.review()).verification_status, 'needs_changes');
  h.source.verification_status = 'needs_changes';
  await h.resume();
  assert.ok(h.start());
});

test('rework: continue reuses the closeout list and counts pre-upgrade checks from runner summaries', async () => {
  const h = reworkHistory(3, 'substantive', { closeoutGuard: true });
  h.source.verification_status = 'needs_changes';
  for (const row of h.records) {
    if (!row.context.verification_of || row === h.check) continue;
    delete row.structured;
    row.criteria_counts = { met: 1, not_met: 1, blocked: 0 };
  }
  await assert.rejects(h.resume(), /已返工 3 轮/);
  assert.equal(h.calls.filter(call => call.argv.includes('--started-between')).length, 1);
  assert.equal(h.calls.filter(call => call.argv.includes('--rework-for')).length, 0);
});

test('rework: renewal grants exactly one more window and owner new work costs no round', async () => {
  const full = reworkHistory(7, 'substantive');
  full.reply('收到', 35000);
  await assert.rejects(full.review(), /已返工 6 轮/);
  const open = reworkHistory(6, 'substantive');
  open.reply('收到', 35000);
  assert.equal((await open.review()).verification_status, 'needs_changes');
  const user = reworkHistory(3, 'substantive');
  user.reply('收到', 15000);
  assert.equal((await user.review()).verification_status, 'needs_changes');
  const custom = reworkHistory(1, 'substantive', { maxReworkRounds: 1 });
  custom.others.R0.verification_status = 'needs_changes';
  custom.others['CHECK-0'].status = custom.others['CHECK-0'].execution_status = 'failed';
  await assert.rejects(custom.review(), /已返工 1 轮/);
});

test('a verified closeout must answer a verification whose sample verdict is not_met', async () => {
  const source = { ...sourceJob(), started_at: 10, finished_at: 20 };
  let h;
  h = harness({ source, config: { closeoutEvidence: 'off' }, verificationResult: { execution_status: 'completed', started_at: 21, finished_at: 23,
    get structured() {
      const value = report(h.payload().context.acceptance);
      value.criteria.find(c => c.criterion.startsWith('每条写明核对的结论')).status = 'not_met';
      return value;
    } } });
  const criteria = acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: 'Reviewed the original report.' }));
  await h.verify({ samples: 1 });
  await assert.rejects(h.tools.codex_review.execute({ job_id: source.job_id, status: 'verified', criteria }, exec),
    /核验 VERIFY-1 的抽查结论一行（第 3 条）判 not_met[\s\S]*codex_continue SOURCE-1[\s\S]*needs_changes 并把不属实结论所在的验收项标 not_met[\s\S]*sample:VERIFY-1/);
  assert.ok(!h.calls.some(call => call.argv[0] === 'review'));
  const noted = await h.tools.codex_review.execute({ job_id: source.job_id, status: 'verified', criteria,
    notes: 'sample:VERIFY-1: 核验把已更正的结论当成旧值，docs/result.md:12 已是新值' }, exec);
  assert.equal(noted.verification_status, 'verified');
  // needs_changes stays open for rework and is not held up.
  const open = await h.tools.codex_review.execute({ job_id: source.job_id, status: 'needs_changes',
    criteria: criteria.map(c => c.index === 1 ? { ...c, status: 'not_met' } : c) }, exec);
  assert.equal(open.verification_status, 'needs_changes');
});

test('batch3 verification completion refreshes the original skeleton and current verified restrictions', async () => {
  const source = { ...sourceJob(), started_at: 10, finished_at: 20, verification_status: 'unreviewed' };
  source.context.must_verify = [1, 2];
  let h;
  let measured = 'blocked';
  let sampled = 'not_met';
  h = harness({ source, config: { plannerAnswers: true }, verificationResult: { execution_status: 'completed', started_at: 21, finished_at: 23,
    get structured() {
      const value = report(h.payload().context.acceptance);
      value.criteria[1].status = measured;
      value.criteria.find(c => c.criterion.startsWith('每条写明核对的结论')).status = sampled;
      return value;
    } } });
  const original = await h.tools.codex_status.execute({ job_id: source.job_id }, exec);
  assert.ok(original.next.includes('codex_review {'), 'initial original skeleton');
  source.structured.deviations.push('新发现的报告偏差');
  source.structured.unresolved.push('等待处理的未决项');
  const value = await h.verify();
  assert.match(value.next.split('\n')[0], /原任务 SOURCE-1 · 核验 VERIFY-1 · 当前可用 status：/);
  assert.ok(value.next.includes('codex_review {"job_id":"SOURCE-1"'), 'verification must deliver the latest original skeleton');
  const skeleton = JSON.parse(value.next.match(/codex_review (\{[^\n]+\})/)[1]);
  assert.deepEqual(skeleton.criteria, [1, 2].map(index => ({ index, status: '<待填>', evidence: '<待填>' })));
  assert.deepEqual(skeleton.accepted_deviations, [{ kind: 'reported', index: 1, evidence: '<待填>' }]);
  assert.equal(skeleton.notes, 'unresolved#1: <待填>');
  assert.match(value.next, /在 notes 补「sample:VERIFY-1: <待填误判依据>」/);
  assert.ok(value.next.includes('当前可用 status：needs_changes、accepted_deviations'), 'blocked verified must not be advertised as available');
  assert.ok(value.next.includes('验收第 2 条（must_verify）缺少独立实测依据'), 'missing measured evidence must identify the original index');
  assert.ok(!value.next.includes('验收第 1 条（must_verify）缺少'), 'measured met must be recognized');
  assert.ok(value.next.includes('核验 VERIFY-1 的抽查结论一行（第 5 条）判 not_met'), 'sample restriction must identify the verification and row');
  const repeat = await h.tools.codex_status.execute({ job_id: 'VERIFY-1' }, exec);
  assert.ok(repeat.next.includes('沿用之前'), 'unchanged verification must reuse the template');
  assert.ok(!repeat.next.includes('codex_review {'), 'unchanged verification must not repeat JSON');
  measured = 'met';
  sampled = 'met';
  const updated = await h.tools.codex_status.execute({ job_id: 'VERIFY-1' }, exec);
  assert.ok(updated.next.includes('codex_review {"job_id":"SOURCE-1"'), 'changed verification must refresh even if skeleton shape is unchanged');
  assert.ok(updated.next.includes('当前可用 status：verified、needs_changes、accepted_deviations'), 'latest independent evidence must unlock verified');
  assert.ok(!updated.next.includes('不能记 verified：'), 'stale restrictions must disappear');
  assert.ok(!h.calls.some(call => call.argv[0] === 'review'), 'completion must not record a verdict');
});

test('verification completion identifies deviation confirmation before offering closeout', async () => {
  const source = sourceJob();
  source.structured.deviations.push('变更了交付格式');
  source.files_changed.push({ path: 'outside.txt', change: 'modified' });
  const h = harness({ source, config: { plannerAnswers: false, ownerDecisions: 'owner' } });
  const value = await h.verify();
  assert.match(value.next.split('\n')[0], /原任务 SOURCE-1 · 核验 VERIFY-1 · 当前可用 status：needs_changes。/);
  assert.match(value.next, /reported#1、scope#1.*用户确认/);
  const skeleton = receiptSkeleton(value);
  assert.equal(skeleton.status, '<待填>');
  assert.ok(skeleton.criteria.every(item => item.status === '<待填>' && item.evidence === '<待填>'));
  assert.deepEqual(skeleton.accepted_deviations, ['reported', 'scope'].map(kind => ({ kind, index: 1, evidence: '<待填>' })));
  assert.ok(!h.calls.some(call => call.argv[0] === 'review'));
});

test('verification receipt hides accepted_deviations under ownerDecisions=owner without user confirmation even with no deviations', async () => {
  const source = { ...sourceJob(), started_at: 10, finished_at: 20, verification_status: 'unreviewed' };
  source.context.must_verify = [1];
  let h;
  h = harness({ source, config: { plannerAnswers: false, ownerDecisions: 'owner' }, verificationResult: {
    execution_status: 'completed', started_at: 21, finished_at: 23,
    get structured() {
      const value = report(h.payload().context.acceptance);
      value.criteria[0].status = 'blocked';
      return value;
    },
  } });
  const unconfirmed = await h.verify();
  assert.equal(unconfirmed.next.split('\n')[0], '原任务 SOURCE-1 · 核验 VERIFY-1 · 当前可用 status：needs_changes。');
  assert.doesNotMatch(unconfirmed.next.split('\n')[0], /accepted_deviations/);

  const repliedExec = { agent: { id: exec.agent.id, session: { header: { cwd: '/work/planner' }, log: [
    { type: 'user/message', at: 25_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '确认接受 SOURCE-1 第 1 条未满足' }] } },
  ] } } };
  const confirmed = await h.tools.codex_status.execute({ job_id: 'VERIFY-1' }, repliedExec);
  assert.equal(confirmed.next.split('\n')[0], '原任务 SOURCE-1 · 核验 VERIFY-1 · 当前可用 status：needs_changes、accepted_deviations。');
});

test('invalid or failed verification keeps diagnostic guidance without offering a review template', async () => {
  for (const verificationResult of [
    { status: 'completed', report_status: 'invalid', structured: undefined },
    { status: 'completed', structured: undefined },
    { status: 'failed', error_kind: 'verification_tree_changed' },
  ]) {
    const h = harness({ verificationResult });
    const value = await h.verify();
    assert.doesNotMatch(value.next, /当前可用 status|codex_review \{/);
    assert.match(value.next, /核验失败|报告格式不合格|缺少任务完成报告/);
    if (verificationResult.status === 'completed') {
      assert.match(value.next, /对原任务 SOURCE-1 调用 codex_verify/);
    }
    assert.ok(!h.calls.some(call => call.argv[0] === 'review'));
  }
});

test('batch3 background verification delivers the original skeleton as it exists at completion', async () => {
  const source = { ...sourceJob(), started_at: 10, finished_at: 20 };
  const jobs = backgroundJobs();
  const h = harness({ source, jobs, running: true, verificationResult: {
    execution_status: 'completed', started_at: 21, finished_at: 23 } });
  await h.verify();
  source.structured.deviations.push('核验期间补充的偏差');
  source.structured.blockers.push({ id: 'latest', kind: 'user_input', message: '新增约束', question: '保留哪个格式？', resolution: '' });
  h.finishBackground();
  const done = await jobs.entries[0].done;
  const skeleton = receiptSkeleton({ rendered: done.result });
  assert.equal(skeleton.job_id, source.job_id);
  assert.deepEqual(skeleton.accepted_deviations, [{ kind: 'reported', index: 1, evidence: '<待填>' }]);
  assert.equal(skeleton.notes, 'blocker:latest: <待填>');
  assert.match(done.result, /--- 下一步 ---\n原任务 SOURCE-1 · 核验 VERIFY-1 · 当前可用 status：/);
  assert.match(done.result, /待决定的阻塞：latest.*codex_continue.*不可逆数据变更.*留给所有者/);
  assert.ok(!h.calls.some(call => call.argv[0] === 'review'));
});

test('supplemental skeleton lookup failure preserves completed notification', async () => {
  const jobs = backgroundJobs();
  let failLookup = false;
  const h = harness({ jobs, running: true,
    listed(argv, listing) { if (failLookup && argv.includes('--verification-of')) throw new Error('spawn wsl.exe ENOENT'); return listing(); } });
  await h.verify();
  failLookup = true;
  h.finishBackground();
  const done = await jobs.entries[0].done;
  assert.equal(done.status, 'completed');
  assert.match(done.result, /--- Codex 逐条汇报/);
  assert.doesNotMatch(done.result, /^monitor_failed/);
  const warning = '[codex-conductor] 原单验收说明未生成：spawn wsl.exe ENOENT';
  assert.deepEqual(h.warnings, [warning]);

  for (const aborted of [false, true]) {
    const stop = new AbortController();
    const direct = harness({ listed(argv, listing) {
      const page = listing();
      if (page.total && argv.includes('--verification-of')) {
        if (aborted) stop.abort(new Error('supplemental lookup aborted'));
        throw new Error('spawn wsl.exe ENOENT');
      }
      return page;
    } });
    const response = direct.verify({}, { ...exec, signal: stop.signal });
    if (aborted) {
      await assert.rejects(response, /supplemental lookup aborted/);
      assert.deepEqual(direct.warnings, []);
    } else {
      const completed = await response;
      assert.equal(completed.status, 'completed');
      assert.equal(completed.report.summary, '已核对结论及其出处');
      assert.deepEqual(direct.warnings, [warning]);
    }
  }
});

test('batch3 clean original receives a skeleton after verification and unrelated owners stay private', async () => {
  const source = { ...sourceJob(), started_at: 10, finished_at: 20 };
  const h = harness({ source, verificationResult: { execution_status: 'completed', started_at: 21, finished_at: 23 } });
  const value = await h.verify();
  assert.ok(value.next.includes('codex_review {"job_id":"SOURCE-1"'), 'clean original still needs its own acceptance skeleton after verification');
  source.context.owner = 'another-session';
  const other = await h.tools.codex_status.execute({ job_id: 'VERIFY-1' }, exec);
  assert.ok(!other.next.includes('codex_review {"job_id":"SOURCE-1"'), 'do not disclose another owner original');
  assert.ok(!other.next.includes('沿用之前'), 'do not reference another owner template');
});

test('batch3 verification rendered by an older instance receives the current original skeleton', async () => {
  const source = sourceJob();
  source.structured.unresolved.push('旧实例回执之后出现的未决项');
  const verification = { job_id: 'OLD-VERIFY', status: 'completed',
    context: { owner: exec.agent.id, verification_of: source.job_id, acceptance }, structured: report() };
  const jobs = {
    list: () => [{ id: 'bg-old', owner: exec.agent.id, kind: 'codex', label: 'Codex OLD-VERIFY', status: 'running' }],
    wait: async () => ({ id: 'bg-old', status: 'completed' }),
    read: () => ({ result: 'completed\n--- Codex 逐条汇报（保留原记录）---\n旧实例的核验回执' }),
  };
  const h = harness({ source, jobs, others: { 'OLD-VERIFY': verification } });
  const value = await h.tools.codex_status.execute({ job_id: verification.job_id }, exec);
  assert.deepEqual(receiptSkeleton(value), { job_id: source.job_id, status: '<待填>',
    criteria: [1, 2].map(index => ({ index, status: '<待填>', evidence: '<待填>' })), notes: 'unresolved#1: <待填>' });
  assert.ok(value.rendered.includes('当前可用 status：'));
});

for (const evidence of ['实测解析仍丢失空列，src/input.js:8 未通过', '实现及实测均通过，仅报告引文、行号、计数、时间戳写错']) {
  test(`batch3 sample refusal distinguishes implementation failures from report errors: ${evidence}`, async () => {
    const source = { ...sourceJob(), started_at: 10, finished_at: 20 };
    let h;
    h = harness({ source, config: { closeoutEvidence: 'off' }, verificationResult: {
      execution_status: 'completed', started_at: 21, finished_at: 23,
      get structured() {
        const value = report(h.payload().context.acceptance);
        Object.assign(value.criteria.find(c => c.criterion.startsWith('每条写明核对的结论')), { status: 'not_met', evidence });
        return value;
      } } });
    await h.verify();
    const criteria = acceptance.map((_, i) => ({ index: i + 1, status: 'met', evidence: '已核对' }));
    await assert.rejects(h.tools.codex_review.execute({ job_id: source.job_id, status: 'verified', criteria }, exec), error => {
      assert.ok(error.message.includes('实现或实测失败'), 'receipt must distinguish implementation or measured failure');
      assert.ok(error.message.includes('仅报告里的引文、行号、计数、时间戳写错'), 'receipt must distinguish report-only errors');
      assert.ok(error.message.includes('不等于实现失败'), 'report errors must not imply implementation failure');
      assert.ok(error.message.includes('① codex_continue SOURCE-1 返工后再核验'), 'keep rework path');
      assert.ok(error.message.includes('② 改记 needs_changes'), 'keep needs_changes path');
      assert.ok(error.message.includes('accepted_deviations 写明为什么接受'), 'keep acceptance path');
      assert.ok(error.message.includes('③ 确认是核验误判时，在 notes 写「sample:VERIFY-1: 误判的依据」'), 'keep supported correction path');
      return true;
    });
    assert.ok(!h.calls.some(call => call.argv[0] === 'review'), 'both types must still be refused without handling');
  });
}

function backgroundJobs() {
  const entries = [];
  const view = job => ({ id: job.id, owner: job.owner, kind: job.kind, label: job.label, status: job.status });
  return { entries,
    list: owner => entries.filter(job => job.owner === owner).map(view),
    start(spec) {
      const job = { ...spec, id: `background-${entries.length + 1}`, status: 'running', logs: [] };
      entries.push(job);
      const work = spec.run({ append: text => job.logs.push(text), updateProgress() {} });
      job.done = work.done.then(result => { Object.assign(job, result); return result; });
      return job.id;
    },
    async wait(id, _milliseconds, owner) {
      const job = entries.find(entry => entry.id === id && entry.owner === owner);
      assert.ok(job);
      return view(job);
    },
    read(id, owner) {
      const job = entries.find(entry => entry.id === id && entry.owner === owner);
      assert.ok(job);
      const result = job.delivered ? undefined : job.result;
      job.delivered ||= result !== undefined;
      return { result };
    },
  };
}

test('codex_verify exposes engine selection and sample/wait bounds', () => {
  const { parameters } = harness().tools.codex_verify;
  assert.deepEqual(parameters.required, ['job_id']);
  assert.deepEqual(Object.keys(parameters.properties).sort(), ['engine', 'focus', 'job_id', 'samples', 'wait_seconds']);
  assert.deepEqual(parameters.properties.engine.enum, ['codex', 'gemini']);
  assert.equal(parameters.properties.job_id.type, 'string');
  assert.equal(parameters.properties.focus.type, 'string');
  assert.equal(parameters.properties.samples.type, 'integer');
  assert.equal(parameters.properties.samples.minimum, 1);
  assert.equal(parameters.properties.samples.maximum, 30);
  assert.equal(parameters.properties.wait_seconds.type, 'integer');
  assert.equal(parameters.properties.wait_seconds.minimum, 0);
});

test('dispatch descriptions keep waiting on the current runner job and accept the returned report', () => {
  const { tools } = harness();
  for (const name of ['codex_run', 'codex_continue', 'codex_verify']) {
    for (const text of [tools[name].description, tools[name].parameters.properties.wait_seconds.description]) {
      for (const required of ['本轮', 'runner', 'job_id', 'codex_status', '报告', '验收']) {
        assert.ok(text.includes(required), `${name}: ${required}`);
      }
      assert.match(text, /wait_seconds\s*:\s*3600/, name);
      assert.match(text, /留在本轮/, name);
      assert.match(text, /先验收已收到的报告，再用 codex_status/, name);
    }
  }
});

for (const [field, values] of [
  ['job_id', [undefined, null, '', ' ', '../SOURCE-1', 'SOURCE/1', 'SOURCE 1', 1]],
  ['focus', [null, 1, {}, []]],
  ['samples', [null, 0, -1, 31, 1.5, '8', NaN, Infinity]],
  ['wait_seconds', [null, -1, 0.5, '0', NaN, Infinity]],
]) test(`codex_verify rejects invalid ${field} before any runner call`, async () => {
  const h = harness();
  for (const value of values) {
    await assert.rejects(h.verify({ [field]: value }), field === 'job_id'
      ? { message: value === undefined ? '缺少 job_id 参数。' : 'codex_verify: job_id 无效；请用 codex_jobs 找回 runner 任务编号' }
      : new RegExp(`codex_verify: ${field}`), String(value));
  }
  if (field === 'job_id') {
    for (const args of [undefined, {}]) await assert.rejects(h.tools.codex_verify.execute(args, exec), {
      message: '缺少 job_id 参数。',
    });
  }
  assert.deepEqual(h.calls, []);
});

test('codex_verify requires the current session before querying the runner', async () => {
  const h = harness();
  for (const caller of [undefined, {}, { agent: {} }]) {
    await assert.rejects(h.tools.codex_verify.execute({ job_id: 'SOURCE-1' }, caller), /会话 ID/);
  }
  assert.deepEqual(h.calls, []);
});

test('codex_verify rejects another session and unknown ownership without dispatching', async () => {
  for (const owner of ['another-session', undefined, null, '']) {
    const source = sourceJob();
    source.context.owner = owner;
    const h = harness({ source });
    await assert.rejects(h.verify(), /归属未知或不属于当前会话/);
    assert.deepEqual(h.calls.map(call => call.argv), [['status', 'SOURCE-1', '--wait', '0']]);
  }
});

test('codex_verify rejects running and unknown states, including bridge failures', async () => {
  for (const [patch, message] of [
    [{ status: 'running' }, /还在运行[\s\S]*codex_status\(\{"job_id":"SOURCE-1","wait_seconds":3600\}\)/], [{ status: 'unknown' }, /状态未知/],
    [{ status: undefined }, /状态未知/], [{ status: 'queued' }, /状态未知/],
    [{ status: 'failed', error_kind: 'unknown_job' }, /状态未知/],
    [{ status: 'failed', error_kind: 'bridge_error' }, /状态未知/],
    [{ status: 'completed', error_kind: 'invalid_record' }, /状态未知/],
  ]) {
    const h = harness({ source: { ...sourceJob(), ...patch } });
    await assert.rejects(h.verify(), message);
    assert.equal(h.calls.length, 1);
    assert.equal(h.start(), undefined);
  }
});

test('codex_verify refuses missing original task, acceptance, directory or execution settings', async () => {
  for (const change of [
    source => { delete source.cwd; }, source => { delete source.log_dir; },
    source => { delete source.context.task; }, source => { source.context.acceptance = []; },
    source => { source.sandbox = 'unknown'; },
  ]) {
    const source = sourceJob();
    delete source.scope;
    delete source.scope_paths;
    change(source);
    const h = harness({ source });
    await assert.rejects(h.verify(), /原任务缺少/);
    assert.equal(h.start(), undefined);
  }
});

test('missing cwd with scope_paths and relative changed files returns a clear validation error', async () => {
  const source = sourceJob();
  delete source.cwd;
  const h = harness({ source });
  await assert.rejects(h.verify(), {
    name: 'Error',
    message: 'codex_verify: 原任务缺少目录、任务书、验收标准或执行设置，无法独立核验',
  });
  assert.deepEqual(h.calls.map(call => call.argv), [['status', 'SOURCE-1', '--wait', '0']]);
  assert.equal(h.start(), undefined);
});

test('all known terminal states can be independently verified', async () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    const h = harness({ source: { ...sourceJob(), status } });
    const result = await h.verify();
    assert.equal(result.status, 'completed');
    assert.equal(result.context.verification_of, 'SOURCE-1');
    assert.equal(h.calls.filter(call => call.argv[0] === 'start').length, 1);
  }
});

test('verification inherits original cwd and model options, never original write scope or thread', async () => {
  for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access']) {
    const source = { ...sourceJob(), sandbox };
    const original = structuredClone(source);
    const h = harness({ source, config: { defaultHostAccess: true } });
    const result = await h.verify();
    const argv = h.start().argv;
    const flag = name => argv[argv.indexOf(name) + 1];
    assert.equal(flag('--cwd'), source.cwd);
    assert.equal(flag('--model'), source.task_options.model);
    assert.equal(flag('--effort'), 'medium');
    assert.equal(flag('--service-tier'), source.task_options.service_tier);
    assert.ok(argv.includes('--use-user-config'));
    if (sandbox === 'danger-full-access') assert.equal(flag('--sandbox'), sandbox);
    else assert.equal(argv.includes('--sandbox'), false);
    for (const forbidden of ['--resume', '--scope', '--writable-root']) assert.equal(argv.includes(forbidden), false, forbidden);
    assert.equal(h.payload().context.write, false);
    assert.equal(h.payload().context.owner, exec.agent.id);
    assert.equal(h.payload().context.verification_of, source.job_id);
    assert.equal(h.payload().context.continuation, undefined);
    assert.equal(result.context.verification_of, source.job_id);
    assert.match(h.payload().prompt, /新线程，不续接原作者的思路/);
    assert.match(h.payload().prompt, /写入范围为空/);
    assert.match(h.payload().prompt, /预期从原任务目录实际运行验收检查/);
    if (sandbox === 'danger-full-access') assert.match(h.payload().prompt, /放到项目外的临时目录/);
    else assert.match(h.payload().prompt, /放到 TMPDIR/);
    assert.deepEqual(source, original);
  }
});

test('original false user-config and explicit empty model/tier do not use current defaults', async () => {
  const source = sourceJob();
  Object.assign(source.task_options, { use_user_config: false, model: null, service_tier: '' });
  const h = harness({ source });
  await h.verify();
  for (const flag of ['--use-user-config', '--model', '--service-tier']) assert.equal(h.start().argv.includes(flag), false, flag);
});

test('verification uses readOnlyEffort when set and the original effort otherwise', async () => {
  for (const [readOnlyEffort, expected] of [['medium', 'medium'], ['', 'low']]) {
    const h = harness({ config: { readOnlyEffort } });
    await h.verify();
    const argv = h.start().argv;
    assert.equal(argv[argv.indexOf('--effort') + 1], expected, readOnlyEffort);
  }
});

test('unspecified original model options keep Codex defaults instead of changed plugin defaults', async () => {
  for (const options of [undefined, { effort: null, use_user_config: false }]) {
    const source = sourceJob();
    source.task_options = options;
    const h = harness({ source, config: { readOnlyEffort: '' } });
    await h.verify();
    for (const flag of ['--use-user-config', '--model', '--service-tier', '--effort']) {
      assert.equal(h.start().argv.includes(flag), false, flag);
    }
  }
});

test('self-reported changes cannot grant planner access to unwritten source files', async () => {
  const source = sourceJob();
  source.structured.files_changed.push('src/raw.js');
  const h = harness({ source, config: { plannerReads: 'products' } });
  await h.verify();
  const read = async file => {
    const caller = { ...exec, name: 'read', arguments: { file_path: file } };
    const reason = h.guard(caller);
    assert.ok(reason === undefined || typeof reason === 'string', 'host guards must return synchronously');
    if (reason !== undefined) return reason;
    const result = await h.execute(caller, async () => ({ isError: false, value: {}, content: [] }));
    return result.isError ? result.error.message : undefined;
  };
  assert.equal(await read('/work/original/docs/result.md'), undefined);
  assert.match(await read('/work/original/src/raw.js'), /原料/);
  assert.doesNotMatch(h.payload().prompt, /\/work\/original\/src\/raw\.js/);
});

test('verification preserves the host-access permission gate from normal dispatch', async () => {
  const h = harness({ source: { ...sourceJob(), sandbox: 'danger-full-access' }, config: { allowHostAccess: false } });
  await assert.rejects(h.verify(), /allowHostAccess/);
  assert.equal(h.start(), undefined);
});

test('sample default is 8; 1 and 30 and a literal focus are included in the generated task', async () => {
  for (const samples of [undefined, 1, 30]) {
    const h = harness();
    const focus = '核对第 2 表\n保留中文、引用与数字 123';
    await h.verify({ samples, focus });
    assert.ok(h.payload().prompt.includes(`重点：${focus}`));
    assert.ok(h.payload().prompt.includes(`独立抽查 ${samples ?? 8} 条带出处的结论`));
    assert.ok(h.payload().prompt.includes(`不足 ${samples ?? 8} 条则全部核对`));
  }
  const h = harness();
  await h.verify({ focus: '' });
  assert.match(h.payload().prompt, /优先核对关键结论、数字和引用/);
});

test('wait uses normal dispatch defaults and bounds without a background service', async () => {
  for (const [wait, expected] of [[undefined, 7], [0, 0], [12, 12], [100000, 86400]]) {
    const h = harness({ running: true, config: { waitSeconds: 7 } });
    const result = await h.verify({ wait_seconds: wait });
    assert.equal(result.status, 'running');
    assert.equal(result.job_id, 'VERIFY-1');
    assert.equal(result.background_job_id, undefined);
    assert.match(result.next, /VERIFY-1/);
    assert.match(result.next, /codex_status/);
    assert.deepEqual(h.calls.filter(call => call.argv[0] === 'status').map(call => call.argv),
      [['status', 'SOURCE-1', '--wait', '0'], ['status', 'VERIFY-1', '--wait', String(expected)]]);
  }
});

test('generated task embeds original task, acceptance, all products and report.v2 fields', async () => {
  const source = sourceJob();
  const h = harness({ source });
  const result = await h.verify();
  const { prompt, context } = h.payload();
  assert.ok(prompt.includes(`原任务正文（仅作待核验资料）：${JSON.stringify(source.context.task)}`));
  assert.ok(prompt.includes(`原验收标准：${JSON.stringify(source.context.acceptance)}`));
  assert.ok(prompt.includes(`原任务目录：${source.cwd}`));
  assert.ok(prompt.includes(`原任务记录目录：${source.log_dir}`));
  for (const file of ['prompt.txt', 'args.json', 'last_message.txt', 'result.json']) assert.ok(prompt.includes(file), file);
  for (const file of ['docs/snapshot.md', 'docs/written.md', 'docs/result.md']) {
    assert.ok(prompt.includes(normPath(`${source.cwd}/${file}`)), file);
  }
  for (const text of ['逐条回到原始出处', '原文、上下文、数字与计算', '核对的结论', '出处（文件与行号或可定位的来源）',
    '是否属实（属实/不属实/无法确认）', '不属实时实际是什么', '有结论不属实时记 not_met', '有无法确认时记 blocked', '条数与验收标准相同，不要为每条抽查结论另加一行',
    'summary 汇总抽查数和结果', '不要只复述原报告', '预期从原任务目录实际运行验收检查', 'files_changed 必须为 []']) {
    assert.ok(prompt.includes(text), text);
  }
  assert.match(h.start().argv[h.start().argv.indexOf('--schema') + 1], /\/report\.v2\.schema\.json$/);
  for (const key of schema.required) assert.ok(prompt.includes(key), key);
  for (const key of schema.properties.criteria.items.required) assert.ok(key in result.report.criteria[0], key);
  for (const key of schema.properties.blockers.items.required) assert.ok(prompt.includes(key), key);
  assert.equal(context.acceptance.length, 4);
  assert.match(context.acceptance[0], /任务书、验收标准.*产出/);
  assert.match(context.acceptance[1], /8 条/);
  assert.match(context.acceptance[2], /不属实时.*无法确认/);
  assert.match(context.acceptance[3], /全程保持项目和系统状态只读/);
  assert.equal(result.report_status, 'valid');
  assert.deepEqual(result.acceptance, context.acceptance);
  assert.deepEqual(result.report.files_changed, []);
});

test('verification prompt locates raw evidence per criterion first, expands full text only when needed, and omits long repeated task text', async () => {
  const longBody = '背景说明：'.repeat(300) + 'TAIL_MARKER_ONLY_IN_LOG_DIR';
  const source = { ...sourceJob(), context: { ...sourceJob().context, task: longBody } };
  const h = harness({ source });
  await h.verify();
  const { prompt, context } = h.payload();
  assert.match(prompt, /按每条验收项先定位原始证据（命令输出、文件、差异）/);
  assert.match(prompt, /仅在.*需要时.*展开|按需展开/);
  assert.ok(!prompt.includes('TAIL_MARKER_ONLY_IN_LOG_DIR'), 'must not paste long original task verbatim');
  assert.ok(prompt.includes(`${source.log_dir}/args.json`), 'must point to args.json for on-demand full text');
  assert.ok(prompt.includes(`原验收标准：${JSON.stringify(source.context.acceptance)}`), 'must keep all acceptance criteria');
  assert.match(prompt, /全程保持项目和系统状态只读|保持项目、产物、日志和系统状态不变/);
  assert.ok(prompt.includes('files_changed 必须为 []'));
  assert.equal(context.acceptance.length, 4);
});

test('verification reuses background registration, result processing and status/jobs association', async () => {
  const jobs = backgroundJobs();
  const h = harness({ jobs, running: true, config: { plannerReads: 'products' } });
  const result = await h.verify({ wait_seconds: 60 });
  assert.equal(result.job_id, 'VERIFY-1');
  assert.equal(result.background_job_id, 'background-1');
  assert.equal(result.status, 'running');
  assert.match(result.next, /VERIFY-1/);
  assert.match(result.next, /codex_status/);
  assert.match(result.note, /job_output/);
  assert.equal(jobs.entries.length, 1);
  const job = jobs.entries[0];
  assert.equal(job.kind, 'codex');
  assert.equal(job.owner, exec.agent.id);
  assert.match(job.label, /Codex VERIFY-1/);
  assert.match(job.label, /独立核验/);
  assert.equal(h.calls.some(call => call.argv[0] === 'status' && call.argv[3] === '60'), false);
  const pending = await h.tools.codex_status.execute({ job_id: 'VERIFY-1' }, exec);
  assert.equal(pending.background_job_id, result.background_job_id);
  assert.equal(jobs.entries.length, 1, 'status must reuse the existing background entry');
  h.finishBackground();
  const done = await job.done;
  assert.equal(done.status, 'completed');
  assert.equal(job.result, done.result);
  assert.match(done.result, /独立核验任务；核验对象：SOURCE-1/);
  assert.match(done.result, /完整结果入口/);
  assert.match(done.result, /全程保持项目和系统状态只读/);
  const status = await h.tools.codex_status.execute({ job_id: 'VERIFY-1' }, exec);
  assert.equal(status.context.verification_of, 'SOURCE-1');
  assert.equal(status.report_status, 'valid');
  assert.doesNotMatch(status.next, /codex_verify/);
  assert.match(status.next, /原任务 SOURCE-1.*独立核验已结束/);
  assert.match(status.next, /codex_review/);
  const history = await h.tools.codex_jobs.execute({}, exec);
  assert.equal(history.jobs[0].context.verification_of, 'SOURCE-1');
  assert.equal(history.jobs[0].background_job_id, result.background_job_id);
  assert.equal(jobs.entries.length, 1);
  assert.equal(h.calls.filter(call => call.argv[0] === 'start').length, 1);
  assert.equal(jobs.read(job.id, exec.agent.id).result, done.result);
  assert.equal(jobs.read(job.id, exec.agent.id).result, undefined);
});

test('verification jobs are neither reviewed nor verified again; the refusal names the original task', async () => {
  // SOURCE-1 verifies MID-1, which an older version let verify ROOT-1: the refusal follows the chain to ROOT-1.
  const source = sourceJob();
  source.context.verification_of = 'MID-1';
  const mid = sourceJob();
  Object.assign(mid, { job_id: 'MID-1' }).context.verification_of = 'ROOT-1';
  const h = harness({ source, others: { 'MID-1': mid, 'ROOT-1': { ...sourceJob(), job_id: 'ROOT-1' } } });
  await assert.rejects(h.verify(), /codex_verify: SOURCE-1 是核验任务（核验对象 MID-1）.*codex_review 记录原任务 ROOT-1.*对 ROOT-1 再派 codex_verify/);
  await assert.rejects(h.tools.codex_review.execute({ job_id: 'SOURCE-1', status: 'verified', criteria: [] }, exec),
    /codex_review: SOURCE-1 是核验任务.*原任务 ROOT-1/);
  await assert.rejects(h.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false, verify_previous: 'SOURCE-1' }, exec),
    /SOURCE-1 是核验任务.*原任务 ROOT-1.*未派出这一单/);
  assert.deepEqual(h.calls.filter(call => ['start', 'review'].includes(call.argv[0])), []);
  // The completion receipt of a verification names the original task to record.
  assert.match(nextStep({ ...sourceJob(), job_id: 'VERIFY-1', report: report(), context: { ...sourceJob().context, verification_of: 'ROOT-1' } }),
    /codex_review 记录原任务 ROOT-1（核验任务本身不复核、不再核验）/);
});

test('a write dispatch says how many writers with an overlapping write area run ahead of it', async () => {
  const writer = (job_id, owner, extra = {}) => ({ job_id, status: 'running', phase: 'lock_wait', context: { owner, write: true }, ...extra });
  // Host-access writers lock only their scope (runner write_lock_roots): a disjoint scope is not ahead, a nested one is.
  const scoped = (job_id, path) => writer(job_id, 'other-session', { cwd: '/work/original', sandbox: 'danger-full-access', scope_paths: [path] });
  const cases = [
    [[writer('MINE-1', exec.agent.id), writer('OTHER-1', 'other-session')], false,
      /有 2 单写入范围与这一单重叠的写任务在跑或排队（本会话的：MINE-1），写锁让这一单排在它们后面串行执行/],
    [[scoped('SIDE-1', '/work/original/src'), scoped('NEST-1', '/work/original/docs/a.md')], true, /有 1 单写入范围与这一单重叠的写任务/],
    [[scoped('SIDE-1', '/work/original/src')], true, null],
    [[], false, null]];
  for (const [others, hostAccess, expected] of cases) {
    const queried = [];
    const h = harness({ running: true, listed: (argv) => {
      if (!argv.includes('--cwd') || argv[argv.indexOf('--status') + 1] !== 'running') return { jobs: [], total: 0 };
      queried.push(argv);
      const jobs = [writer('VERIFY-1', exec.agent.id), ...others, { job_id: 'READ-1', status: 'running', context: { owner: exec.agent.id, write: false } }];
      return { jobs, total: jobs.length };
    } });
    const result = await h.tools.codex_run.execute({ task: 'Edit docs/result.md.', acceptance, write: true, scope: ['docs'], cwd: '/work/original',
      host_access: hostAccess }, exec);
    assert.equal(queried.length, 1);
    if (expected) assert.match(result.next, expected);
    else assert.doesNotMatch(result.next ?? '', /写入范围与这一单重叠/);
  }
});

test('open nextStep remains the default; products points mechanical checks to codex_verify', async () => {
  const completed = { ...sourceJob(), report: report() };
  const open = nextStep(completed);
  assert.equal(nextStep(completed, undefined, undefined, { plannerReads: 'open' }), open);
  assert.match(open, /用只读检查逐条核验/);
  assert.doesNotMatch(open, /codex_verify/);
  assert.doesNotMatch(open, /本轮已关闭/);
  const products = nextStep(completed, undefined, undefined, { plannerReads: 'products' });
  assert.match(products, /先对产物做机械核对/);
  assert.match(products, /产物在不在、结论有没有带出处、数字对不对得上/);
  assert.match(products, /内容是否属实用 codex_verify/);
  assert.doesNotMatch(products, /用只读检查逐条核验/);
  assert.doesNotMatch(products, /本轮已关闭/);
  for (const plannerReads of ['open', 'products']) {
    const h = harness({ config: { plannerReads } });
    const result = await h.verify();
    assert.doesNotMatch(result.next, /codex_verify/);
    assert.match(result.next, /原任务 SOURCE-1.*独立核验已结束/);
    assert.match(result.next, /先机械核对抽查条数、出处与证据是否齐全.*codex_review/);
    assert.match(result.next, /不把核验结束当作全部通过/);
    assert.equal(h.tools.codex_run.description.includes('内容是否属实用 codex_verify'), plannerReads === 'products');
  }
});

test('nextStep closes verified and accepted_deviations jobs before products or verification guidance', () => {
  for (const verification_status of ['verified', 'accepted_deviations']) {
    for (const plannerReads of ['open', 'products']) {
      for (const verification_of of [undefined, 'ORIGINAL-1']) {
        const completed = { ...sourceJob(), report: report(), verification_status };
        if (verification_of) completed.context.verification_of = verification_of;
        const next = nextStep(completed, undefined, undefined, { plannerReads });
        assert.match(next, /本轮已关闭/);
        assert.ok(next.includes(verification_status));
        assert.match(next, /codex_output artifact=review/);
        assert.doesNotMatch(next, /codex_verify|codex_review|机械核对|独立核验已结束/);
      }
    }
  }
});

test('codex_verify is never subject to the close-out guard', async () => {
  // 收尾护栏默认开启；核验原任务正是收尾的一步，不查也不拦。
  const h = harness();
  await h.verify();
  assert.ok(h.calls.some(({ argv }) => argv[0] === 'start'));
  assert.ok(!h.calls.some(({ argv }) => argv[0] === 'list' && argv.includes('--started-between')));
});

test('a successor session may verify its predecessor\'s job; an unrelated session may not', async (t) => {
  const { createAliases } = await import('./handover.mjs');
  const aliases = createAliases(path.join(localAppData, 'dsh-codex-conductor'));
  aliases.link(exec.agent.id, 'successor-session');
  t.after(() => aliases.unlink(exec.agent.id, 'successor-session'));
  const h = harness();
  const caller = (id) => ({ agent: { ...exec.agent, id } });
  await h.verify({}, caller('successor-session'));
  assert.equal(h.payload().context.owner, 'successor-session');
  assert.equal(h.payload().context.verification_of, 'SOURCE-1');
  await assert.rejects(harness().verify({}, caller('stranger-session')), /不属于当前会话/);
});

test('verify_previous starts the verification with the new unit, only when their files cannot overlap', async () => {
  const unit = { task: '在另一个子目录整理测试夹具并补说明', acceptance: ['夹具说明已补全'], wait_seconds: 0 };
  const starts = (h) => h.calls.filter(({ argv }) => argv[0] === 'start').map(({ stdin }) => JSON.parse(stdin).context);
  // 只读新单：总是允许；核验任务与 codex_verify 派出的一样（原任务、归属、只读）。
  const readOnly = harness();
  const value = await readOnly.tools.codex_run.execute({ ...unit, write: false, verify_previous: 'SOURCE-1' }, exec);
  const [main, verification] = starts(readOnly);
  assert.equal(main.verification_of, undefined);
  assert.deepEqual([verification.verification_of, verification.owner, verification.write], ['SOURCE-1', exec.agent.id, false]);
  assert.equal(value.verify_previous.job_id, 'VERIFY-1');
  assert.match(value.next, /已同时派出对 SOURCE-1 的只读核验[\s\S]*codex_continue 返工原任务/);
  // 可写新单与被核验任务的 scope 或产物重叠（任一方向包含）：拒绝，什么都不派。
  for (const args of [{ cwd: '/work/original', scope: ['docs/sub'] }, { cwd: '/work/original' }, { cwd: '/work', scope: ['original'] }]) {
    const h = harness();
    await assert.rejects(h.tools.codex_run.execute({ ...unit, write: true, ...args, verify_previous: 'SOURCE-1' }, exec),
      /与任务 SOURCE-1 的产物或 scope 重叠，不能边改边核验[\s\S]*先 codex_verify SOURCE-1/, JSON.stringify(args));
    assert.equal(starts(h).length, 0);
  }
  // /mnt 下不分大小写。
  const mnt = { ...sourceJob(), cwd: '/mnt/E/Work', scope: ['docs'], scope_paths: ['/mnt/E/Work/docs'], files_changed: [], write_paths: [] };
  await assert.rejects(harness({ source: mnt }).tools.codex_run.execute({ ...unit, write: true, cwd: '/mnt/e/work', scope: ['DOCS/a.md'], verify_previous: 'SOURCE-1' }, exec),
    /重叠/);
  // 不重叠的可写新单：两单都派出。
  const apart = harness();
  await apart.tools.codex_run.execute({ ...unit, write: true, cwd: '/work/original', scope: ['fixtures'], verify_previous: 'SOURCE-1' }, exec);
  assert.equal(starts(apart).length, 2);
  // 不属于本会话的任务：拒绝。
  await assert.rejects(harness().tools.codex_run.execute({ ...unit, write: false, verify_previous: 'SOURCE-1' },
    { agent: { ...exec.agent, id: 'stranger-session' } }), /归属未知或不属于当前会话/);
});

test('verify_previous reports a verification that could not start without undoing the new unit', async () => {
  // 运行数上限只够一单：新单派出，核验被上限挡住，结果里说明，规划端之后再 codex_verify。
  const h = harness({ config: { maxRunningJobs: 1 } });
  const value = await h.tools.codex_run.execute({ task: '在另一个子目录整理测试夹具并补说明', acceptance: ['夹具说明已补全'], write: false,
    wait_seconds: 0, verify_previous: 'SOURCE-1' }, exec);
  assert.ok(value.job_id);
  assert.match(value.verify_previous.error, /maxRunningJobs/);
  assert.match(value.next, /对 SOURCE-1 的核验没有派出[\s\S]*之后再用 codex_verify SOURCE-1/);
});

test('two verifications can be in flight: verify_previous on two units starts one verification each', async () => {
  const h = harness();
  for (const task of ['在另一个子目录整理测试夹具并补说明', '再核对一遍发布说明的链接与版本号']) {
    await h.tools.codex_run.execute({ task, acceptance: ['结果已写清楚'], write: false, wait_seconds: 0, verify_previous: 'SOURCE-1' }, exec);
  }
  const contexts = h.calls.filter(({ argv }) => argv[0] === 'start').map(({ stdin }) => JSON.parse(stdin).context);
  assert.equal(contexts.filter((context) => context.verification_of === 'SOURCE-1').length, 2);
  assert.equal(contexts.filter((context) => !context.verification_of).length, 2);
});

test('a verification lists every criterion the original report marked blocked or not met as its own acceptance item', async () => {
  const source = sourceJob();
  source.structured.criteria[1] = { ...source.structured.criteria[1], status: 'blocked' };
  const h = harness({ source });
  await h.verify();
  const items = h.payload().context.acceptance;
  assert.equal(items.filter((item) => item.startsWith('原验收第 ')).length, 1);
  assert.match(items.at(-1), /^原验收第 2 条（原报告标 blocked）：逐条核实结论的原始出处——独立核实现在是否满足/);
  const clean = harness();
  await clean.verify();
  assert.ok(!clean.payload().context.acceptance.some((item) => item.startsWith('原验收第 ')));
  // 报告比验收多出一行且这一行对不上验收原文：按报告行号单列。
  const extra = sourceJob();
  extra.structured.criteria.push({ criterion: '额外抽查的一条', status: 'not_met', evidence: '不属实' });
  const hx = harness({ source: extra });
  await hx.verify();
  assert.equal(hx.payload().context.acceptance.at(-1), '原报告第 3 行（原报告标 not_met，未对上原验收清单）：额外抽查的一条——独立核实现在是否满足：满足记 met，不满足记 not_met，无法核实记 blocked，evidence 写出处。');
});

test('codex_model sets this conversation\'s Gemini model only when the user named it, and leaves verification alone', async () => {
  const locked = { command: gemini.command, model: 'gemini-4-neon-high', effort: '', forceModel: true, forceEffort: true };
  const config = { gemini: locked, defaultEngine: 'gemini', lockEngine: true, defaultHostAccess: true, verifyEngine: 'codex', model: 'codex/gpt-6.1-sol' };
  const said = (text, source = { kind: 'user' }) => ({ type: 'user/message', time: Date.now(), data: { source, content: [{ type: 'text', text }] } });
  const caller = (...log) => ({ agent: { id: 'model-session', session: { header: { cwd: '/work/planner' }, log } } });
  const input = { task: 'Inspect the project layout.', acceptance, write: false };
  const h = harness({ config });
  // The planner cannot pick a model the user did not ask for, nor take it from a plugin-sent or other-source message.
  await assert.rejects(h.tools.codex_model.execute({ model: 'gemini-4-carbon-high' }, caller(said('继续推进'))), /没有写出 gemini-4-carbon-high/);
  await assert.rejects(h.tools.codex_model.execute({ model: 'gemini-4-carbon-high' },
    caller(said('这个对话改用 carbon high'), said('carbon high', { kind: 'user', via: 'codex-conductor' }), said('别的话'))), /没有写出/);
  await assert.rejects(h.tools.codex_model.execute({ model: 'carbon' }, caller(said('carbon'))), /必须是 Gemini 模型名/);
  const set = await h.tools.codex_model.execute({ model: 'gemini-4-carbon-high' }, caller(said('这个对话改用 Gemini carbon high')));
  assert.equal(set.model, 'gemini-4-carbon-high');
  const run = await h.tools.codex_run.execute(input, caller());
  assert.equal(option(h.start().argv, '--model'), 'gemini-4-carbon-high');
  assert.match(JSON.stringify(run), /本单按本对话的设置使用 gemini-4-carbon-high/);
  // Another conversation keeps the configured model; this one's verification stays on its own engine.
  const other = harness({ config });
  await other.tools.codex_run.execute(input, exec);
  assert.equal(option(other.start().argv, '--model'), 'gemini-4-neon-high');
  const owner = { agent: { ...exec.agent, session: { ...exec.agent.session, log: [said('这个对话用 carbon high')] } } };
  for (const [settings, model] of [[config, 'codex/gpt-6.1-sol'], [{ ...config, verifyEngine: '' }, 'gemini-4-neon-high']]) {
    const source = sourceJob();
    Object.assign(source, { engine: 'gemini', cwd: 'D:/work/project', sandbox: 'danger-full-access' });
    source.task_options = { ...source.task_options, engine: 'gemini', model: 'gemini-4-neon-high' };
    const verified = harness({ source, config: settings });
    await verified.tools.codex_model.execute({ model: 'gemini-4-carbon-high' }, owner);
    await verified.verify();
    assert.equal(option(verified.start().argv, '--model'), model);
  }
  await harness({ config }).tools.codex_model.execute({ model: 'default' }, owner);
  // default goes back to the configured model.
  await h.tools.codex_model.execute({ model: 'default' }, caller());
  const back = harness({ config });
  await back.tools.codex_run.execute(input, caller());
  assert.equal(option(back.start().argv, '--model'), 'gemini-4-neon-high');
});

test('verifyEngine sends verifications to Codex with verifyServiceTier while lockEngine keeps the rest on Gemini', async () => {
  const locked = { command: gemini.command, model: 'gemini-4-neon-high', effort: '', forceModel: true, forceEffort: true };
  const config = { gemini: locked, defaultEngine: 'gemini', lockEngine: true, defaultHostAccess: true, verifyEngine: 'codex',
    verifyServiceTier: 'fast', serviceTier: 'default', model: 'codex/gpt-6.1-sol', readOnlyEffort: 'medium' };
  const geminiSource = () => {
    const source = sourceJob();
    Object.assign(source, { engine: 'gemini', cwd: 'D:/work/project', sandbox: 'danger-full-access' });
    source.task_options = { ...source.task_options, engine: 'gemini', model: 'gemini-4-neon-high' };
    return source;
  };
  const codexOnly = (argv) => [option(argv, '--engine'), option(argv, '--model'), option(argv, '--effort'), option(argv, '--service-tier')];
  const h = harness({ source: geminiSource(), config });
  await h.verify({ engine: 'gemini' });
  assert.deepEqual(codexOnly(h.start().argv), [undefined, 'codex/gpt-6.1-sol', 'medium', 'fast']);
  assert.match(h.tools.codex_verify.parameters.properties.engine.description, /核验引擎固定为 Codex/);
  const run = harness({ config });
  await run.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false }, exec);
  assert.deepEqual(codexOnly(run.start().argv), ['gemini', 'gemini-4-neon-high', undefined, undefined]);

  const limited = { status: 'failed', error_kind: 'permanent', structured: undefined,
    error: 'You’ve hit your usage limit. Visit the usage page or try again at Jan 2nd, 2099 1:00 AM.' };
  const lockedVerify = harness({ source: geminiSource(), config, verificationResult: limited });
  await lockedVerify.verify();
  await assert.rejects(lockedVerify.verify(), /额度已用完.*锁定/);
  assert.equal(lockedVerify.calls.filter(call => call.argv[0] === 'start').length, 1);
  const spent = harness({ source: geminiSource(), config: { ...config, ...verifyOverrides, model: 'codex/gpt-6-astra',
    gemini: { ...locked, forceEffort: false }, lockEngine: false }, verificationResult: limited });
  await spent.verify();
  const moved = await spent.verify();
  const starts = spent.calls.filter(call => call.argv[0] === 'start');
  assert.equal(starts.length, 2);
  assert.deepEqual(modelOptions(starts[0].argv), ['codex/gpt-6.1-sol', 'high', 'fast']);
  assert.equal(option(starts[1].argv, '--engine'), 'gemini');
  assert.deepEqual(modelOptions(starts[1].argv), [locked.model, 'medium', undefined]);
  assert.match(JSON.stringify(moved), /本单已改派 Gemini/);
});

test('unlocked engine guidance names the configured default instead of suggesting Codex', async () => {
  // 未锁定时以前只写“常规工程用 Codex”：默认改成 Gemini 后，规划端照这句显式传 engine: "codex"，覆盖了配置。
  for (const [defaultEngine, name] of [['gemini', 'Gemini'], ['codex', 'Codex']]) {
    const run = harness({ config: { gemini: { command: gemini.command, model: 'gemini-4-neon-medium' }, defaultEngine, lockEngine: false } });
    for (const text of [run.tools.codex_run.description, run.tools.codex_run.parameters.properties.engine.description,
      run.tools.codex_continue.parameters.properties.engine.description]) {
      assert.match(text, new RegExp(`当前新任务默认用 ${name}，省略 engine 就用它；只有用户明确要求换引擎`));
    }
    // Verification defaults to the other engine, so its text must not claim the new-task default.
    for (const text of [run.tools.codex_verify.description, run.tools.codex_verify.parameters.properties.engine.description]) {
      assert.doesNotMatch(text, /当前新任务默认用/);
    }
  }
  const quota = defaultEngineLine({ defaultEngine: 'codex' }, Date.now() + 3_600_000);
  assert.match(quota, /当前新任务默认用 Codex（Codex 额度用完，预计 .+ 恢复，这期间可接替的新任务实际改派 Gemini）/);
  assert.doesNotMatch(defaultEngineLine({ defaultEngine: 'codex' }, Date.now() - 1), /额度/);
  assert.doesNotMatch(readFileSync(new URL('./engine-prompt.md', import.meta.url), 'utf8'), /常规工程和原 Codex 线程续接用 Codex/);

  // 注入的规划提示每次组装现算：Codex 报额度用完后，下一次组装写出恢复时间和改派。
  const sections = [];
  const limited = { status: 'failed', error_kind: 'permanent', structured: undefined,
    error: 'You’ve hit your usage limit. Visit the usage page or try again at Jan 2nd, 2099 1:00 AM.' };
  const h = harness({ sections, verificationResult: limited,
    config: { gemini, defaultEngine: 'codex', lockEngine: false, plannerPromptFile: path.join(localAppData, 'no-planner-prompt.md') } });
  assert.match(sections[0].text(), /- 当前新任务默认用 Codex，省略 engine 就用它/);
  await h.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false }, exec);
  assert.match(sections[0].text(), /- 当前新任务默认用 Codex（Codex 额度用完，预计 2099.+恢复，这期间可接替的新任务实际改派 Gemini）/);
});

test('lockEngine runs every task, continuation and verification on Gemini with the configured model', async () => {
  const locked = { command: gemini.command, model: 'gemini-4-neon-medium', effort: '', forceModel: true, forceEffort: true };
  const config = { gemini: locked, defaultEngine: 'gemini', lockEngine: true, defaultHostAccess: true };
  const geminiOnly = (argv) => [option(argv, '--engine'), option(argv, '--model'), option(argv, '--effort'), option(argv, '--resume')];
  const run = harness({ config });
  const value = await run.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false,
    engine: 'codex', model: 'codex/other', effort: 'high' }, exec);
  assert.deepEqual(geminiOnly(run.start().argv), ['gemini', 'gemini-4-neon-medium', undefined, undefined]);
  assert.match(JSON.stringify(value), /执行端已锁定为 Gemini/);
  assert.match(run.tools.codex_run.description, /执行端已锁定为 Gemini（gemini-4-neon-medium）/);
  assert.match(run.tools.codex_run.parameters.properties.engine.description, /传 engine 会被忽略/);
  assert.match(run.tools.codex_run.parameters.properties.resume.description, /不能填写.*conversation_id.*codex_continue/);
  assert.match(harness({}).tools.codex_run.parameters.properties.resume.description, /^仅在继续已有 Codex 会话时/);
  await assert.rejects(run.tools.codex_run.execute({ task: 'Fix it.', acceptance, write: false, resume: 'thread-1' }, exec),
    /锁定为 Gemini.*codex_continue/);

  // A Codex job is continued on Gemini with the previous round handed over; a Gemini one keeps its conversation.
  const codexSource = sourceJob();
  codexSource.structured.criteria[0].status = 'not_met';
  const moved = harness({ source: codexSource, config });
  await moved.tools.codex_continue.execute({ job_id: codexSource.job_id, engine: 'codex', fresh: false }, exec);
  assert.deepEqual(geminiOnly(moved.start().argv), ['gemini', 'gemini-4-neon-medium', undefined, undefined]);
  assert.match(moved.payload().prompt, /上轮未满足项/);
  const geminiSource = sourceJob();
  geminiSource.structured.criteria[0].status = 'not_met';
  geminiSource.engine = 'gemini';
  geminiSource.conversation_id = geminiSource.thread_id;
  delete geminiSource.thread_id;
  geminiSource.task_options = { ...geminiSource.task_options, engine: 'gemini', model: 'gemini-4-carbon-high', effort: 'low' };
  const kept = harness({ source: geminiSource, config });
  await kept.tools.codex_continue.execute({ job_id: geminiSource.job_id, fresh: false }, exec);
  assert.deepEqual(geminiOnly(kept.start().argv), ['gemini', 'gemini-4-neon-medium', undefined, geminiSource.conversation_id]);

  const verified = harness({ config });
  await verified.verify({ engine: 'codex' });
  assert.deepEqual(geminiOnly(verified.start().argv), ['gemini', 'gemini-4-neon-medium', undefined, undefined]);
});

test('Neon accepts uncached Ultra after reset and excludes a Hydrogen-only account even when active', async () => {
  const { geminiArgv } = await import('./engines.mjs');
  const accountPool = path.join(localAppData, 'neon-pool.json');
  const modelCatalog = path.join(localAppData, 'neon-catalog.json');
  const model = 'gemini-4-neon-high';
  const config = { gemini: { ...gemini, executionModel: model, accountPool, modelCatalog } };
  const pool = { activeAccountIds: { google: 'hydro' }, accounts: [
    { id: 'hydro', dir: 'D:/pool/hydro', enabled: true },
    { id: 'ultra', dir: 'D:/pool/ultra', enabled: true, quotas: { google: { weeklyFraction: 0.04,
      weeklyResetTime: new Date(Date.now() + 3600_000).toISOString(), description: 'Gemini 4 Neon, Hydrogen' } } },
  ] };
  writeFileSync(accountPool, JSON.stringify(pool));
  const accounts = { hydro: { models: [{ id: 'gemini-4-hydrogen', efforts: ['high'] }] } };
  writeFileSync(modelCatalog, JSON.stringify({ accounts }));
  assert.throws(() => geminiArgv({}, config), /没有可用账号/);
  assert.equal(geminiQuotaCap(accountPool, model, 10, { modelCatalog }).usableCount, 0);
  pool.accounts[1].quotas.google.weeklyResetTime = new Date(Date.now() - 1000).toISOString();
  writeFileSync(accountPool, JSON.stringify(pool));
  const candidates = (args = {}) => {
    const argv = geminiArgv(args, config);
    return argv.filter((value, index) => argv[index - 1] === '--agy-account-id');
  };
  assert.deepEqual(candidates(), ['ultra']);
  assert.equal(geminiQuotaCap(accountPool, model, 10, { modelCatalog }).usableCount, 1);
  assert.deepEqual(candidates({ conversation_id: 'old', agy_home: 'D:/pool/ultra' }), ['ultra']);
  assert.throws(() => candidates({ conversation_id: 'old', agy_home: 'D:/pool/hydro' }), /目录/);
  pool.accounts.push({ id: 'full', dir: 'D:/pool/full', enabled: true });
  writeFileSync(accountPool, JSON.stringify(pool));
  accounts.full = { models: [{ id: 'gemini-4-neon', efforts: ['high'] }] };
  writeFileSync(modelCatalog, JSON.stringify({ accounts }));
  assert.deepEqual(candidates(), ['full', 'ultra']);
  assert.deepEqual(candidates({ conversation_id: 'old', agy_home: 'D:/pool/ultra' }), ['ultra']);
  rmSync(modelCatalog);
  assert.equal(candidates()[0], 'ultra');
});

function writeQuotaCatalog(dir, ids) {
  const models = [{ id: 'gemini-4-neon', efforts: ['medium', 'high'] }, { id: 'gemini-2.5-pro' }];
  writeFileSync(path.join(dir, 'model-catalog.json'), JSON.stringify({
    accounts: Object.fromEntries(ids.map(id => [id, { models }])),
  }));
}

test('the agy pool account must support the model and have quota left', async (t) => {
  const { poolAccount } = await import('./engines.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-pool-model-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'pool.json');
  const later = new Date(Date.now() + 3600e3).toISOString();
  const neon = { remainingFraction: 0.9, resetTime: later, models: [{ modelId: 'gemini-4-neon-high' }, { modelId: 'gemini-4-carbon-low' }] };
  const pool = (quota) => ({ activeAccountIds: { google: 'old' }, accounts: [
    { id: 'old', dir: 'D:\pool\old', enabled: true, quotas: { google: { remainingFraction: 1, models: [{ modelId: 'gemini-2.5-pro' }] } } },
    { id: 'new', dir: 'D:\pool\new', enabled: true, quotas: { google: quota } }] });
  writeQuotaCatalog(dir, ['old', 'new', 'acc_primary', 'other']);
  writeFileSync(file, JSON.stringify(pool(neon)));
  // The pinned account has no Gemini 4, so a Neon task goes to the one whose quota lists it (any effort variant).
  assert.equal(poolAccount(file, 'gemini-4-neon-medium').id, 'new');
  assert.equal(poolAccount(file, 'gemini-2.5-pro').id, 'old');
  // Out of quota there, so the other account backs it up: an unlisted model may still run (the primary account's list
  // has no Gemini 4, yet agy runs Neon on it).
  writeFileSync(file, JSON.stringify(pool({ ...neon, remainingFraction: 0.05 })));
  assert.equal(poolAccount(file, 'gemini-4-neon-medium').id, 'old');
  const spent = pool({ ...neon, remainingFraction: 0.05 });
  spent.accounts[0].quotas.google.remainingFraction = 0.05;
  writeFileSync(file, JSON.stringify(spent));
  assert.throws(() => poolAccount(file, 'gemini-4-neon-medium'), /没有能用 gemini-4-neon-medium 的账号/);
  writeFileSync(file, JSON.stringify(pool({ ...neon, remainingFraction: 0.05, resetTime: new Date(Date.now() - 1000).toISOString() })));
  assert.equal(poolAccount(file, 'gemini-4-neon-medium').id, 'new');
  // The primary account lives in the system user profile and has no dir of its own.
  const { homedir } = await import('node:os');
  writeFileSync(file, JSON.stringify({ activeAccountIds: { google: 'acc_primary' }, accounts: [
    { id: 'acc_primary', systemHome: true, enabled: true }, { id: 'other', dir: 'D:\\pool\\other', enabled: true }] }));
  assert.deepEqual([poolAccount(file, 'gemini-4-neon-medium').id, poolAccount(file, 'gemini-4-neon-medium').dir], ['acc_primary', homedir()]);
  assert.equal(poolAccount(file, 'gemini-4-neon-medium', homedir()).id, 'acc_primary');
});

test('conversation worktree: a new conversation writes in its own worktree and merges back once its writes are verified; earlier work and reads stay put', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, realpathSync } = await import('node:fs');
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-convwt-')));
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  const root = path.join(base, 'repo');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'a.txt'), 'a\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false'); // Windows CI 的全局 autocrlf=true 会让合并检出的文件变成 CRLF
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  try {
    const config = { workspaces: [base], closeoutGuard: false, worktree: { repos: [root], maxUntracked: 10 } };
    const as = id => ({ agent: { id, session: { header: { cwd: root }, log: [] } } });
    const input = { task: `修改 ${path.join(root, 'src', 'a.txt')} 并补测试`, acceptance, write: true, scope: ['src'] };
    const h = harness({ config });
    const run = await h.tools.codex_run.execute(input, as('session-0a0a0a0a-1'));
    const wt = path.join(base, 'conversation-worktrees', 'repo', '0a0a0a0a');
    assert.equal(option(h.start().argv, '--cwd'), wt);
    assert.deepEqual([h.payload().context.routing.worktree_path, h.payload().context.routing.worktree_branch, h.payload().context.routing.worktree_repo], [wt, 'conv/0a0a0a0a', root]);
    assert.ok(h.payload().prompt.includes(path.join(wt, 'src', 'a.txt')) && !h.payload().prompt.includes(path.join(root, 'src', 'a.txt')));
    assert.match(JSON.stringify(run), /独立的 git worktree/);
    // The next job of the same conversation goes to the same worktree without a second checkout.
    const next = harness({ config });
    await next.tools.codex_run.execute(input, as('session-0a0a0a0a-1'));
    assert.equal(option(next.start().argv, '--cwd'), wt);
    // A rework that already names the worktree as cwd still carries it, so the runner commits its changes.
    const rework = harness({ config });
    await rework.tools.codex_run.execute({ ...input, cwd: path.join(wt, 'src') }, as('session-0a0a0a0a-1'));
    assert.equal(option(rework.start().argv, '--cwd'), path.join(wt, 'src'));
    assert.equal(rework.payload().context.routing.worktree_path, wt);

    const original = sourceJob();
    original.cwd = root;
    original.context = { ...original.context, owner: 'session-0a0a0a0a-1', task: `Read ${path.join(root, 'src', 'a.txt')} and report findings.` };
    original.scope = ['src']; original.scope_paths = [path.join(root, 'src')];
    original.files_changed = []; original.write_paths = [];
    const originalVerification = harness({ config, source: original });
    await originalVerification.verify({}, as('session-0a0a0a0a-1'));
    assert.equal(option(originalVerification.start().argv, '--cwd'), root, 'verify the original checkout, not a later worktree');
    assert.ok(originalVerification.payload().context.task.includes(JSON.stringify(original.context.task)));
    assert.equal(originalVerification.payload().context.task.includes(JSON.stringify(original.context.task.replace(root, wt))), false);

    // A conversation that already wrote in the main checkout stays there; a read-only first job opens nothing.
    const old = harness({ config, listed: () => ({ jobs: [{ job_id: 'OLD-1', status: 'completed', cwd: base,
      scope_paths: [path.join(root, 'src')], context: { owner: 'session-0b0b0b0b-1', write: true } }], total: 1 }) });
    writeFileSync(path.join(root, 'src', 'a.txt'), 'edited in the main checkout\n');
    const stayed = await old.tools.codex_run.execute(input, as('session-0b0b0b0b-1'));
    assert.equal(option(old.start().argv, '--cwd'), root);
    assert.match(JSON.stringify(stayed), /本对话在原目录.*1 处未提交的改动.*提交干净后/);
    // Once the main checkout is committed clean, its next write (after the recheck interval) moves it into a worktree:
    // everything it wrote before is in HEAD, so nothing is lost.
    git(root, 'checkout', '--', 'src/a.txt');
    const state = path.join(localAppData, 'dsh-codex-conductor', 'session-worktrees.json');
    const saved = JSON.parse(readFileSync(state, 'utf8'));
    for (const key of Object.keys(saved)) if (key.startsWith('session-0b0b0b0b')) saved[key].at = new Date(Date.now() - 6 * 60_000).toISOString();
    writeFileSync(state, JSON.stringify(saved));
    const again = harness({ config, listed: () => ({ jobs: [{ job_id: 'OLD-1', status: 'completed', cwd: base,
      scope_paths: [path.join(root, 'src')], context: { owner: 'session-0b0b0b0b-1', write: true } }], total: 1 }) });
    const moved = await again.tools.codex_run.execute(input, as('session-0b0b0b0b-1'));
    assert.equal(option(again.start().argv, '--cwd'), path.join(base, 'conversation-worktrees', 'repo', '0b0b0b0b'));
    assert.match(JSON.stringify(moved), /原目录已满足条件，本对话从这一单起在独立的 git worktree/);
    // A conversation whose write job is still running in the main checkout waits for it before moving.
    const busy = harness({ config, listed: () => ({ jobs: [{ job_id: 'RUN-1', status: 'running', cwd: root,
      context: { owner: 'session-0e0e0e0e-1', write: true } }], total: 1 }) });
    const waited = await busy.tools.codex_run.execute(input, as('session-0e0e0e0e-1'));
    assert.equal(option(busy.start().argv, '--cwd'), root);
    assert.match(JSON.stringify(waited), /还有写入单在跑/);
    const reader = harness({ config });
    await reader.tools.codex_run.execute({ ...input, write: false, scope: [] }, as('session-0c0c0c0c-1'));
    assert.equal(option(reader.start().argv, '--cwd'), root);
    // Only earlier writes keep a conversation in the main checkout: reading the repository first still opens a worktree.
    const looked = harness({ config, listed: () => ({ jobs: [{ job_id: 'READ-1', status: 'completed', cwd: root,
      context: { owner: 'session-0d0d0d0d-1', write: false } }], total: 1 }) });
    await looked.tools.codex_run.execute(input, as('session-0d0d0d0d-1'));
    assert.equal(option(looked.start().argv, '--cwd'), path.join(base, 'conversation-worktrees', 'repo', '0d0d0d0d'));

    // Merge gate: nothing merges while a job in the worktree runs or a completed write is not verified.
    writeFileSync(path.join(wt, 'src', 'a.txt'), 'changed in the worktree\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'job work');
    const worktreeCommit = git(wt, 'rev-parse', 'HEAD').trim();
    const job = (extra) => ({ jobs: [{ job_id: 'W-1', cwd: wt, scope: ['src'], worktree_commit: worktreeCommit,
      context: { owner: 'session-0a0a0a0a-1', write: true, ...h.payload().context.routing }, ...extra }], total: 1 });
    const merge = (listed) => harness({ config, listed }).tools.codex_worktree.execute({ action: 'merge' }, as('session-0a0a0a0a-1'));
    assert.match((await merge(() => job({ status: 'running' }))).worktrees[0].note, /还有单在跑（W-1）/);
    assert.match((await merge(() => job({ status: 'completed', verification_status: 'unreviewed' }))).worktrees[0].note, /没核验通过（W-1）/);
    // A write booked needs_changes is named with what clears it, not reported as merely unverified.
    const flagged = (await merge(() => job({ status: 'completed', verification_status: 'needs_changes' }))).worktrees[0].note;
    assert.match(flagged, /needs_changes，挡着合并回 main：W-1。.*codex_continue.*accepted_deviations/);
    assert.doesNotMatch(flagged, /没核验通过/);
    const merged = (await merge(() => job({ status: 'completed', verification_status: 'verified' }))).worktrees[0];
    assert.equal(merged.status, 'merged');
    assert.equal(readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'changed in the worktree\n');
    const closed = (await harness({ config, listed: () => job({ status: 'completed', verification_status: 'verified' }) })
      .tools.codex_worktree.execute({ action: 'close' }, as('session-0a0a0a0a-1'))).worktrees[0];
    assert.deepEqual([closed.action, closed.status], ['close', 'closed']);
    assert.equal(harness({ config: {} }).tools.codex_worktree, undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('N1 confirmed peer changes are excluded from scope checks without overriding a failed report', async () => {
  const source = { ...sourceJob(), files_changed_elsewhere: [{ path: 'peer.md', change: 'modified', job_id: 'OTHER', confirmed: true }],
    files_changed_elsewhere_total: 1 };
  const check = harness({ source });
  await check.verify();
  assert.match(check.payload().prompt, /已确认归属其他作业.*peer\.md.*OTHER/);
  assert.match(check.payload().prompt, /无法归属.*本单越界/);
  const report = { summary: 'scope', criteria: [{ criterion: 'scope', status: 'not_met', evidence: 'check scope' }], files_changed: [], deviations: [], unresolved: [] };
  const rendered = check.tools.codex_run.output.render({}, { ...source, report, structured: report })[0].text;
  assert.match(rendered, /已确认归属其他作业/);
  assert.match(rendered, /not_met/);
});

test('N5 large outputs stay in authorized evidence with only relevant lines and counts in context', () => {
  for (const options of [{}, { verification: true }, { evidenceAvailable: false }]) {
    const prompt = composePrompt('执行检查并保存可复查证据。', acceptance, [], options);
    assert.match(prompt, /相关行、计数和失败摘要/);
    if (options.verification || options.evidenceAvailable === false) assert.doesNotMatch(prompt, /\{\{CONDUCTOR_EVIDENCE_DIR\}\}/);
    else assert.match(prompt, /禁止落盘时，证据目录也不得写入/);
  }
});

test('execution prompts retain raw observations outside the project, including read-only jobs', async () => {
  for (const write of [true, false]) {
    const h = harness({ config: { defaultHostAccess: true } });
    await h.tools.codex_run.execute({ task: 'Run the acceptance observation.', acceptance, write }, exec);
    assert.match(h.payload().prompt, /完整原始输出[\s\S]*\{\{CONDUCTOR_EVIDENCE_DIR\}\}/);
    assert.match(h.payload().prompt, /evidence 写文件路径/);
    assert.match(h.payload().prompt, /终端里看过的不算留证/);
    if (!write) assert.match(h.payload().prompt, /证据目录外/);
  }
});

test('verification checks retained evidence first and asks for classified blocked reasons', async () => {
  const source = { ...sourceJob(), evidence_dir: '/runner/jobs/SOURCE-1/evidence',
    evidence_dir_windows: '\\\\wsl.localhost\\Ubuntu-24.04\\runner\\jobs\\SOURCE-1\\evidence' };
  const h = harness({ source });
  await h.verify();
  const prompt = h.payload().prompt;
  assert.match(prompt, /先查证据目录.*\/runner\/jobs\/SOURCE-1\/evidence/);
  assert.ok(prompt.includes(JSON.stringify(source.evidence_dir)));
  assert.ok(prompt.includes(`Windows 路径：${source.evidence_dir_windows}`));
  assert.ok(prompt.includes(JSON.stringify(source.evidence_dir_windows)));
  for (const label of ['[缺证据]', '[环境]', '[需用户]', '[需改状态]']) assert.ok(prompt.includes(label), label);
  assert.doesNotMatch(prompt, /\{\{CONDUCTOR_EVIDENCE_DIR\}\}/);
});

test('verification receipts group only tagged blocked rows and leave their status unchanged', async () => {
  const rows = [
    ['[缺证据] output not retained', 'blocked'], ['[环境] timeout', 'blocked'],
    ['[需用户] missing material', 'blocked'], ['[需改状态] requires deployment', 'blocked'],
    ['[缺证据] another missing output', 'blocked'], ['unclassified', 'blocked'],
    ['[环境] measured failure', 'not_met'], ['text [缺证据] is not a prefix', 'blocked'],
  ].map(([evidence, status], i) => ({ criterion: `criterion ${i + 1}`, evidence, status }));
  const structured = { ...report(), criteria: rows };
  const h = harness({ verificationResult: { structured } });
  const value = await h.verify();
  for (const receipt of [value, await h.tools.codex_status.execute({ job_id: 'VERIFY-1' }, exec)]) {
    assert.match(receipt.next, /\[缺证据\] 第 1、5 条.*codex_continue.*SOURCE-1.*证据目录.*codex_verify/);
    assert.match(receipt.next, /\[环境\] 第 2 条.*codex_verify.*expect_blocked/);
    assert.match(receipt.next, /\[需用户\] 第 3 条.*accepted_deviations.*owner_only.*用户/);
    assert.match(receipt.next, /\[需改状态\] 第 4 条.*accepted_deviations.*owner_only.*用户/);
    assert.doesNotMatch(receipt.next, /第 [678] 条/);
    assert.deepEqual(receipt.report.criteria, rows);
  }
  const plain = nextStep({ status: 'completed', context: { verification_of: 'SOURCE-1' }, structured: report() });
  assert.doesNotMatch(plain, /\[缺证据\]|expect_blocked|owner_only/);
});

test('Gemini read-only execution prompts do not promise external evidence access', async () => {
  for (const defaultHostAccess of [false, true]) {
    const h = harness({ config: { defaultEngine: 'gemini', defaultHostAccess, gemini: { command: gemini.command } } });
    await h.tools.codex_run.execute({ task: 'Inspect the project.', acceptance, write: false }, exec);
    assert.match(h.payload().prompt, /没有证据目录/);
    assert.doesNotMatch(h.payload().prompt, /CONDUCTOR_EVIDENCE_DIR|该项目外证据目录允许写入/);
  }
});

test('verification does not invent evidence paths for a non-host Gemini source', async () => {
  const source = { ...sourceJob(), evidence_available: false };
  const h = harness({ source });
  await h.verify();
  assert.match(h.payload().prompt, /原执行单没有证据目录/);
  assert.doesNotMatch(h.payload().prompt, /先查证据目录|\/SOURCE-1\/evidence|undefined/);
});

test('quota-aware Gemini concurrency cap adjusts by pool tier, respects smaller config cap, falls back on read error, and surfaces in receipt and codex_runtime', async (t) => {
  const engines = await import('./engines.mjs');
  assert.equal(typeof engines.geminiQuotaCap, 'function', 'engines.mjs must export geminiQuotaCap');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quota-cap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accountPool = path.join(dir, 'pool.json');
  const later5h = new Date(Date.now() + 3600e3).toISOString();
  const laterWeek = new Date(Date.now() + 5 * 86400e3).toISOString();
  const secretToken = 'sk-secret-pool-token-999';
  writeQuotaCatalog(dir, ['a1', 'a2', 'acc_auth_req', 'acc_disabled']);
  const makePool = (accounts) => ({
    version: 1,
    activeAccountIds: { google: accounts[0]?.id },
    accounts: [
      ...accounts.map(a => ({ enabled: true, accessToken: secretToken, email: 'hidden@example.com', ...a })),
      // Logged-out / disabled accounts must be ignored when computing quota tiers.
      { id: 'acc_auth_req', systemHome: true, enabled: true, authRequired: true, accessToken: secretToken,
        quotas: { google: { remainingFraction: 1, resetTime: later5h, weeklyFraction: 1, weeklyResetTime: laterWeek } } },
      { id: 'acc_disabled', dir: 'D:\\pool\\off', enabled: false,
        quotas: { google: { remainingFraction: 1, resetTime: later5h, weeklyFraction: 1, weeklyResetTime: laterWeek } } },
    ],
  });
  const dispatchWith = async (poolObj, maxGeminiRunningJobs) => {
    writeFileSync(accountPool, JSON.stringify(poolObj));
    const h = harness({ config: {
      gemini: { command: gemini.command, model: 'gemini-4-neon-high', effort: 'high', accountPool },
      defaultEngine: 'gemini', maxGeminiRunningJobs, defaultHostAccess: true,
    } });
    const receipt = await h.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false }, exec);
    return { h, receipt, capArg: option(h.start().argv, '--max-engine-running') };
  };

  // Healthy: max 5h > 40% AND weekly sum > 60% -> configured value (18).
  const healthyPool = makePool([
    { id: 'a1', dir: 'D:\\pool\\a1', quotas: { google: { remainingFraction: 0.65, resetTime: later5h, weeklyFraction: 0.40, weeklyResetTime: laterWeek } } },
    { id: 'a2', dir: 'D:\\pool\\a2', quotas: { google: { remainingFraction: 0.30, resetTime: later5h, weeklyFraction: 0.35, weeklyResetTime: laterWeek } } },
  ]);
  const healthy = await dispatchWith(healthyPool, 18);
  assert.equal(healthy.capArg, '18');
  assert.match(healthy.receipt.next, /健康.*18/);
  assert.ok(!JSON.stringify(healthy.receipt).includes(secretToken));

  // Tight by 5h (max 5h in 20%–40%, weekly sum > 60%) -> min(18, 8) = 8.
  const tight5hPool = makePool([
    { id: 'a1', dir: 'D:\\pool\\a1', quotas: { google: { remainingFraction: 0.35, resetTime: later5h, weeklyFraction: 0.50, weeklyResetTime: laterWeek } } },
    { id: 'a2', dir: 'D:\\pool\\a2', quotas: { google: { remainingFraction: 0.25, resetTime: later5h, weeklyFraction: 0.45, weeklyResetTime: laterWeek } } },
  ]);
  const tight5h = await dispatchWith(tight5hPool, 18);
  assert.equal(tight5h.capArg, '8');
  assert.match(tight5h.receipt.next, /偏紧.*8/);

  // Tight by weekly sum (25%–60%, max 5h > 40%) -> min(18, 8) = 8; smaller config cap (5) wins -> 5.
  const tightWeeklyPool = makePool([
    { id: 'a1', dir: 'D:\\pool\\a1', quotas: { google: { remainingFraction: 0.80, resetTime: later5h, weeklyFraction: 0.30, weeklyResetTime: laterWeek } } },
    { id: 'a2', dir: 'D:\\pool\\a2', quotas: { google: { remainingFraction: 0.70, resetTime: later5h, weeklyFraction: 0.20, weeklyResetTime: laterWeek } } },
  ]);
  const tightWeekly = await dispatchWith(tightWeeklyPool, 18);
  assert.equal(tightWeekly.capArg, '8');
  const smallerCfg = await dispatchWith(tightWeeklyPool, 5);
  assert.equal(smallerCfg.capArg, '5');
  assert.match(smallerCfg.receipt.next, /偏紧.*5/);

  // Critical by 5h (max 5h in 10%–20%) -> min(18, 3) = 3; critical by weekly sum (<25%) -> 3; smaller config cap (2) -> 2.
  const critical5hPool = makePool([
    { id: 'a1', dir: 'D:\\pool\\a1', quotas: { google: { remainingFraction: 0.15, resetTime: later5h, weeklyFraction: 0.70, weeklyResetTime: laterWeek } } },
  ]);
  const crit5h = await dispatchWith(critical5hPool, 18);
  assert.equal(crit5h.capArg, '3');
  assert.match(crit5h.receipt.next, /临近停用.*3/);

  const criticalWeeklyPool = makePool([
    { id: 'a1', dir: 'D:\\pool\\a1', quotas: { google: { remainingFraction: 0.85, resetTime: later5h, weeklyFraction: 0.20, weeklyResetTime: laterWeek } } },
  ]);
  assert.equal((await dispatchWith(criticalWeeklyPool, 18)).capArg, '3');
  assert.equal((await dispatchWith(criticalWeeklyPool, 2)).capArg, '2');

  // codex_runtime shows current tier and effective cap; unreadable pool.json falls back to configured cap and warns.
  writeFileSync(accountPool, JSON.stringify(tight5hPool));
  const rtOk = harness({ config: {
    gemini: { command: gemini.command, model: 'gemini-4-neon-high', effort: 'high', accountPool },
    maxGeminiRunningJobs: 18,
  } });
  const rtRes = await rtOk.execute({ name: 'codex_runtime', arguments: {}, agent: exec.agent }, async () => ({ value: {}, content: [] }));
  const rtText = rtRes.content.map(c => c.text).join('\n');
  assert.match(rtText, /偏紧.*8/);
  assert.equal(rtRes.value.gemini_quota_cap?.cap, 8);
  assert.ok(!rtText.includes(secretToken));

  const missingPool = path.join(dir, 'does-not-exist.json');
  const warned = [];
  const fallback = engines.geminiQuotaCap(missingPool, 'gemini-4-neon-high', 18, { warn: msg => warned.push(msg) });
  assert.equal(fallback.cap, 18);
  assert.equal(fallback.tier, 'fallback');
  assert.equal(warned.length, 1);

  const rtBad = harness({ config: {
    gemini: { command: gemini.command, model: 'gemini-4-neon-high', effort: 'high', accountPool: missingPool },
    maxGeminiRunningJobs: 18,
  } });
  const rtBadRes = await rtBad.execute({ name: 'codex_runtime', arguments: {}, agent: exec.agent }, async () => ({ value: {}, content: [] }));
  assert.equal(rtBadRes.value.gemini_quota_cap?.cap, 18);
  assert.match(rtBadRes.content.map(c => c.text).join('\n'), /18/);
  assert.ok(rtBad.warnings.some(line => /账号池|pool/i.test(line)));
});

test('gemini.quotaTierCap false passes the configured cap even at tight and critical quota', async (t) => {
  const { geminiArgv } = await import('./engines.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quota-switch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accountPool = path.join(dir, 'pool.json');
  const resetTime = new Date(Date.now() + 3600e3).toISOString();
  for (const [remainingFraction, tier, limitedCap] of [[0.35, 'tight', 8], [0.15, 'critical', 3]]) {
    writeFileSync(accountPool, JSON.stringify({ accounts: [{ enabled: true, systemHome: true,
      quotas: { google: { remainingFraction, resetTime, weeklyFraction: 0.9, weeklyResetTime: resetTime } } }] }));
    for (const quotaTierCap of [false, undefined, true]) {
      for (const [configured, disabledArg, enabledArg] of [[18, '18', String(limitedCap)], [2, '2', '2'], [null, undefined, String(limitedCap)]]) {
        await t.test(`${tier}, quotaTierCap=${quotaTierCap}, configured=${configured}`, () => {
          let capInfo;
          const argv = geminiArgv({}, { maxGeminiRunningJobs: configured,
            gemini: { ...gemini, accountPool, quotaTierCap } }, { onQuotaCap: value => { capInfo = value; } });
          const expected = quotaTierCap === false ? disabledArg : enabledArg;
          assert.equal(option(argv, '--max-engine-running'), expected);
          assert.equal(option(argv, '--agy-pool'), accountPool, 'account leasing remains enabled');
          assert.equal(capInfo.tier, tier);
          assert.equal(capInfo.cap, expected === undefined ? null : Number(expected));
        });
      }
    }
  }
});

test('gemini.quotaTierCap false survives config parsing and labels dispatch and runtime as not tier-limited', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quota-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accountPool = path.join(dir, 'pool.json');
  const resetTime = new Date(Date.now() + 3600e3).toISOString();
  writeFileSync(accountPool, JSON.stringify({ accounts: [{ enabled: true, systemHome: true,
    quotas: { google: { remainingFraction: 0.15, resetTime, weeklyFraction: 0.9, weeklyResetTime: resetTime } } }] }));
  for (const maxGeminiRunningJobs of [18, null]) {
    const h = harness({ config: { gemini: { ...gemini, accountPool, quotaTierCap: false },
      defaultEngine: 'gemini', maxGeminiRunningJobs, defaultHostAccess: true } });
    const receipt = await h.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false }, exec);
    assert.equal(option(h.start().argv, '--max-engine-running'), maxGeminiRunningJobs === null ? undefined : '18');
    assert.match(receipt.next, /未启用限流/);
    assert.ok(receipt.next.includes(maxGeminiRunningJobs === null ? '不设单独上限' : '配置并发上限 18'));
    assert.doesNotMatch(receipt.next, /实际上限 3/);
    const runtime = await h.execute({ name: 'codex_runtime', arguments: {}, agent: exec.agent }, async () => ({ value: {}, content: [] }));
    assert.equal(runtime.value.gemini_quota_cap.cap, maxGeminiRunningJobs);
    assert.equal(runtime.value.gemini_quota_cap.tier, 'critical');
    assert.match(runtime.content.map(c => c.text).join('\n'), /未启用限流/);
    assert.doesNotMatch(runtime.content.map(c => c.text).join('\n'), /实际上限 3/);
    assert.deepEqual(h.warnings, []);
  }
});

test('gemini.quotaTierCap rejects non-booleans with a warning and retains default quota limiting', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quota-invalid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accountPool = path.join(dir, 'pool.json');
  const resetTime = new Date(Date.now() + 3600e3).toISOString();
  writeFileSync(accountPool, JSON.stringify({ accounts: [{ enabled: true, systemHome: true,
    quotas: { google: { remainingFraction: 0.15, resetTime, weeklyFraction: 0.9, weeklyResetTime: resetTime } } }] }));
  for (const quotaTierCap of ['false', 0, null, {}]) {
    const h = harness({ config: { gemini: { ...gemini, accountPool, quotaTierCap },
      defaultEngine: 'gemini', maxGeminiRunningJobs: 18, defaultHostAccess: true } });
    await h.tools.codex_run.execute({ task: 'Inspect the project layout.', acceptance, write: false }, exec);
    assert.equal(option(h.start().argv, '--max-engine-running'), '3');
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0], /gemini\.quotaTierCap.*true.*false/);
  }
});

test('gemini.quotaTierCap false preserves account quota prechecks', async (t) => {
  const { geminiArgv } = await import('./engines.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quota-precheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accountPool = path.join(dir, 'pool.json');
  const resetTime = new Date(Date.now() + 3600e3).toISOString();
  for (const [remainingFraction, weeklyFraction] of [[0.10, 0.9], [0.9, 0.05]]) {
    writeFileSync(accountPool, JSON.stringify({ accounts: [{ enabled: true, systemHome: true,
      quotas: { google: { remainingFraction, resetTime, weeklyFraction, weeklyResetTime: resetTime } } }] }));
    assert.throws(() => geminiArgv({}, { maxGeminiRunningJobs: 18, gemini: { ...gemini, accountPool, quotaTierCap: false } }), /没有可用账号/);
  }
});

test('when all usable accounts are benched only by 5h quota, rejection states the earliest resetTime and advises waiting until reset', async (t) => {
  const { poolAccount } = await import('./engines.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-5h-reset-'));
  writeQuotaCatalog(dir, ['a1', 'a2', 'acc_primary']);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'pool.json');
  const earlierReset = new Date(Date.now() + 3600e3).toISOString();
  const laterReset = new Date(Date.now() + 3 * 3600e3).toISOString();
  const weekReset = new Date(Date.now() + 5 * 86400e3).toISOString();
  const secretToken = 'tok-do-not-expose-5h';

  writeFileSync(file, JSON.stringify({
    accounts: [
      { id: 'a1', dir: 'D:\\pool\\a1', enabled: true, accessToken: secretToken,
        quotas: { google: { remainingFraction: 0.05, resetTime: laterReset, weeklyFraction: 0.70, weeklyResetTime: weekReset } } },
      { id: 'a2', dir: 'D:\\pool\\a2', enabled: true, accessToken: secretToken,
        quotas: { google: { remainingFraction: 0.08, resetTime: earlierReset, weeklyFraction: 0.65, weeklyResetTime: weekReset } } },
      { id: 'acc_primary', systemHome: true, enabled: true, authRequired: true,
        quotas: { google: { remainingFraction: 1, resetTime: earlierReset, weeklyFraction: 0.02, weeklyResetTime: weekReset } } },
    ],
  }));
  assert.throws(
    () => poolAccount(file, 'gemini-4-neon-high'),
    (err) => {
      assert.ok(err.message.includes(earlierReset), `expected earliest resetTime ${earlierReset}, got: ${err.message}`);
      assert.ok(!err.message.includes(laterReset), `should cite earliest resetTime, not later one: ${err.message}`);
      assert.match(err.message, /先做其他获准工作，等到重置时间再派单/);
      assert.ok(!err.message.includes(secretToken));
      return true;
    },
  );

  // If weekly quota also benches an account, do not claim 5h-only benching.
  writeFileSync(file, JSON.stringify({
    accounts: [
      { id: 'a1', dir: 'D:\\pool\\a1', enabled: true,
        quotas: { google: { remainingFraction: 0.05, resetTime: earlierReset, weeklyFraction: 0.02, weeklyResetTime: weekReset } } },
    ],
  }));
  assert.throws(
    () => poolAccount(file, 'gemini-4-neon-high'),
    (err) => {
      assert.doesNotMatch(err.message, /先做其他获准工作，等到重置时间再派单/);
      return true;
    },
  );
});

test('latency: refusal reports the first usable account after all its gates clear', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conductor-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const accountPool = path.join(directory, 'pool.json');
  const model = 'example-neon-high';
  const now = Date.now();
  const reset = new Date(now + 200_000).toISOString();
  const accounts = [
    { id: 'both', enabled: true, dir: '/both', quotas: { google: { remainingFraction: 0, weeklyFraction: 0,
      resetTime: new Date(now + 100_000).toISOString(), weeklyResetTime: reset } } },
    { id: 'cool', enabled: true, dir: '/cool', cooldowns: { google: { cooldownUntil: now + 900_000 } } },
    { id: 'login', enabled: true, dir: '/login', authRequired: true },
  ];
  writeFileSync(accountPool, JSON.stringify({ accounts }));
  const host = harness({ config: { defaultEngine: 'gemini', gemini: { ...gemini, model, accountPool } } });
  const run = () => host.tools.codex_run.execute({ task: 'Check files.', acceptance, write: false }, exec);
  await assert.rejects(run(), error => {
    assert.equal(error.retryAt, now + 200_000);
    assert.ok(error.message.includes(reset));
    for (const hint of [/每周的额度/, /冷却/, /用户本人.*登录/, /再试/]) assert.match(error.message, hint);
    return true;
  });
  writeFileSync(path.join(directory, 'model-catalog.json'), JSON.stringify({ accounts: Object.fromEntries(
    accounts.map(account => [account.id, { models: [{ id: 'hydrogen' }] }])) }));
  await assert.rejects(run(), error => {
    assert.match(error.message, /没有支持.*example-neon-high/);
    assert.match(error.message, /用户本人.*再试/);
    assert.equal(error.retryAt, null);
    return true;
  });
  assert.equal(host.start(), undefined);
});

test('account model catalog mismatch fails fast in preflight with model, account, and catalog list before enqueueing', async (t) => {
  const { poolAccount } = await import('./engines.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-catalog-mismatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const poolFile = path.join(dir, 'pool.json');
  const catalogFile = path.join(dir, 'model-catalog.json');
  const secretEmail = 'secret-user@example.com';
  const secretToken = 'tok-secret-catalog-test';
  writeFileSync(poolFile, JSON.stringify({
    activeAccountIds: { google: 'acc_hydro' },
    accounts: [
      { id: 'acc_hydro', alias: 'hydro-only', dir: 'D:\\pool\\hydro', enabled: true, email: secretEmail, token: secretToken,
        quotas: { google: { remainingFraction: 0.9, resetTime: new Date(Date.now() + 3600e3).toISOString() } } },
    ],
  }));
  writeFileSync(catalogFile, JSON.stringify({
    accounts: {
      acc_hydro: { models: [{ id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] }] },
      acc_full: { models: [
        { id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-carbon', efforts: ['low', 'medium', 'high'] },
      ] },
    },
  }));
  // 1. Dispatch via codex_run fails in preflight without ever calling runner start.
  const h = harness({ config: { defaultEngine: 'gemini', defaultHostAccess: true,
    gemini: { command: gemini.command, model: 'gemini-4-carbon-high', accountPool: poolFile, modelCatalog: catalogFile } } });
  await assert.rejects(
    h.tools.codex_run.execute({ task: 'Check files.', acceptance, write: false }, exec),
    (err) => {
      assert.match(err.message, /gemini-4-carbon-high/);
      assert.match(err.message, /hydro-only.*acc_hydro|acc_hydro/);
      assert.match(err.message, /gemini-4-hydrogen/);
      assert.ok(!err.message.includes(secretEmail), 'must not expose email');
      assert.ok(!err.message.includes(secretToken), 'must not expose token');
      return true;
    },
  );
  assert.equal(h.calls.filter(c => c.argv[0] === 'start').length, 0, 'must not enqueue job into runner');

  // 2. Multi-account pool: picks another usable account whose catalog includes carbon.
  writeFileSync(poolFile, JSON.stringify({
    activeAccountIds: { google: 'acc_hydro' },
    accounts: [
      { id: 'acc_hydro', alias: 'hydro-only', dir: 'D:\\pool\\hydro', enabled: true },
      { id: 'acc_full', alias: 'full-acct', dir: 'D:\\pool\\full', enabled: true },
    ],
  }));
  assert.equal(poolAccount(poolFile, 'gemini-4-carbon-high', undefined, { modelCatalog: catalogFile }).id, 'acc_full');

  // 3. Pinned continuation on mismatched account still fails fast with fresh: true guidance.
  assert.throws(
    () => poolAccount(poolFile, 'gemini-4-carbon-high', 'D:\\pool\\hydro', { modelCatalog: catalogFile }),
    /gemini-4-carbon-high[\s\S]*acc_hydro[\s\S]*gemini-4-hydrogen[\s\S]*fresh: true/,
  );
});

test('temporarily cooling-down pool accounts pass preflight for runner queueing while long cooldowns still fail fast', async (t) => {
  const { geminiArgv } = await import('./engines.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-cooldown-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const poolFile = path.join(dir, 'pool.json');
  const now = Date.now();
  // 1. Short cooldown (30s) within lockTimeoutSeconds (120s) -> allowed to enqueue into runner engine_wait.
  writeFileSync(poolFile, JSON.stringify({
    accounts: [{
      id: 'acc_cool', dir: 'D:\\pool\\cool', enabled: true,
      cooldowns: { google: { cooldownUntil: now + 30_000 } },
      quotas: { google: { remainingFraction: 0.8, resetTime: new Date(now + 3600e3).toISOString() } },
    }],
  }));
  let capInfo;
  const argv = geminiArgv({}, {
    lockTimeoutSeconds: 120,
    maxGeminiRunningJobs: 6,
    gemini: { ...gemini, accountPool: poolFile },
  }, { onQuotaCap: (info) => { capInfo = info; } });
  assert.ok(argv.includes('--agy-pool'), 'short cooldown should pass preflight and enqueue');
  assert.equal(capInfo?.tier, 'cooling_down');
  assert.ok(capInfo?.cap > 0, 'cooling-down queue cap must stay positive');

  // 2. Cooldown longer than lockTimeoutSeconds (300s > 120s) -> still fails fast in preflight.
  writeFileSync(poolFile, JSON.stringify({
    accounts: [{
      id: 'acc_cool', dir: 'D:\\pool\\cool', enabled: true,
      cooldowns: { google: { cooldownUntil: now + 300_000 } },
      quotas: { google: { remainingFraction: 0.8, resetTime: new Date(now + 3600e3).toISOString() } },
    }],
  }));
  assert.throws(
    () => geminiArgv({}, { lockTimeoutSeconds: 120, maxGeminiRunningJobs: 6, gemini: { ...gemini, accountPool: poolFile } }),
    /没有可用账号/,
  );
});

test('starting verification appends continue-dispatch hint only when no other execution job is running in this session', async () => {
  // 1. Direct codex_verify with no other running execution jobs -> hint present.
  const idle = harness({ running: true });
  const vIdle = await idle.verify({ wait_seconds: 0 });
  assert.equal(vIdle.status, 'running');
  assert.match(vIdle.next, /^核验 VERIFY-1 已在后台运行，现在不要调 codex_status 干等[\s\S]*codex_run（wait_seconds: 0）[\s\S]*builds_on/);

  // 2. Direct codex_verify when another execution job in this session is running -> hint omitted.
  const busyExec = { job_id: 'EXEC-OTHER', execution_status: 'running', status: 'running', cwd: '/work/other',
    sandbox: 'read-only', context: { owner: exec.agent.id, write: false } };
  const busy = harness({ running: true, listed: (argv, listing) => argv.includes('--status') ? { jobs: [busyExec], total: 1 } : listing() });
  const vBusy = await busy.verify({ wait_seconds: 0 });
  assert.equal(vBusy.status, 'running');
  assert.doesNotMatch(vBusy.next ?? '', /现在不要调 codex_status 干等/);

  // 3. Running verification job or another session's execution job does NOT suppress the hint.
  const otherJobs = [
    { job_id: 'OTHER-VERIFY', execution_status: 'running', status: 'running', cwd: '/work/other',
      sandbox: 'read-only', context: { owner: exec.agent.id, write: false, verification_of: 'OLD-1' } },
    { job_id: 'OTHER-SESS-EXEC', execution_status: 'running', status: 'running', cwd: '/work/other',
      sandbox: 'read-only', context: { owner: 'another-session', write: false } },
  ];
  const nonBlocking = harness({ running: true, listed: (argv, listing) => argv.includes('--status') ? { jobs: otherJobs, total: 2 } : listing() });
  const vNonBlocking = await nonBlocking.verify({ wait_seconds: 0 });
  assert.match(vNonBlocking.next, /核验 VERIFY-1 已在后台运行，现在不要调 codex_status 干等/);

  // 4. autoVerify starting verification on codex_status: hint present when idle, omitted when another execution job runs.
  const flaggedSource = {
    ...sourceJob(),
    execution_status: 'completed',
    verification_status: 'unreviewed',
    report_status: 'valid',
    review_status: 'needs_attention',
    finished_at: Math.floor(Date.now() / 1000) + 60,
    files_changed: [{ path: 'src/app.js' }],
    write_paths: [],
    structured: {
      ...report(),
      criteria: [
        { criterion: acceptance[0], status: 'met', evidence: 'ok' },
        { criterion: acceptance[1], status: 'not_met', evidence: 'missing' },
      ],
    },
  };
  const autoIdle = harness({ source: flaggedSource, running: true, config: { autoVerify: 'flagged' } });
  const sIdle = await autoIdle.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(sIdle.auto_verify?.status, 'running');
  assert.match(sIdle.next, /核验 VERIFY-1 已在后台运行，现在不要调 codex_status 干等[\s\S]*codex_run（wait_seconds: 0）[\s\S]*builds_on/);

  const autoBusy = harness({ source: flaggedSource, running: true, config: { autoVerify: 'flagged' },
    listed: (argv, listing) => argv.includes('--status') ? { jobs: [busyExec], total: 1 } : listing() });
  const sBusy = await autoBusy.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(sBusy.auto_verify?.status, 'running');
  assert.doesNotMatch(sBusy.next ?? '', /现在不要调 codex_status 干等/);

  // 5. autoVerify starting verification during synchronous codex_run completion: hint present when idle.
  let startCount = 0;
  const runTools = {};
  apply({ tools: { register(tool) { runTools[tool.name] = tool; }, guard() {} }, on() {}, get() {} },
    { workspaces: ['/work'], allowHostAccess: true, autoVerify: 'flagged', waitSeconds: 0, closeoutGuard: false },
    async (_cfg, argv, options = {}) => {
      if (argv[0] === 'start') {
        startCount += 1;
        const p = JSON.parse(options.stdin);
        if (startCount === 1) {
          return { ...flaggedSource, job_id: 'RUN-FLAGGED', context: p.context };
        }
        return { job_id: 'VERIFY-FROM-RUN', status: 'running', context: p.context };
      }
      if (argv[0] === 'status' && argv[1] === 'RUN-FLAGGED') return { ...flaggedSource, job_id: 'RUN-FLAGGED' };
      if (argv[0] === 'status' && argv[1] === 'VERIFY-FROM-RUN') return { job_id: 'VERIFY-FROM-RUN', status: 'running' };
      if (argv[0] === 'list') return { jobs: [], total: 0 };
      if (argv[0] === 'repeat-guard') return { status: 'completed', standing: [] };
      throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
    });
  const rAuto = await runTools.codex_run.execute({ task: 'Write report.', acceptance, write: true, cwd: '/work/original', scope: ['docs'] }, exec);
  assert.equal(rAuto.auto_verify?.job_id, 'VERIFY-FROM-RUN');
  assert.match(rAuto.next, /核验 VERIFY-FROM-RUN 已在后台运行，现在不要调 codex_status 干等[\s\S]*codex_run（wait_seconds: 0）[\s\S]*builds_on/);
});

test('rejection receipts clarify full-directory verification overlap and cancelled needs_changes continuations', async () => {
  // 1. Full-directory verified task (no scope): overlap refusal tells planner not to retry by changing subpaths.
  const fullDirSource = { ...sourceJob(), scope: [], scope_paths: [], files_changed: [], write_paths: [] };
  const runningCheck = { job_id: 'V-FULL', execution_status: 'running', status: 'running', cwd: '/work/original',
    scope_paths: [], context: { owner: exec.agent.id, write: false, verification_of: 'SOURCE-1' } };
  const hOverlap = harness({
    source: fullDirSource,
    others: { 'V-FULL': runningCheck },
    listed: (argv, listing) => argv.includes('--status') ? { jobs: [runningCheck], total: 1 } : listing(),
  });
  await assert.rejects(
    hOverlap.tools.codex_run.execute({ task: 'Write another note.', acceptance, write: true, cwd: '/work/original', scope: ['sub/new.md'] }, exec),
    /未声明 scope.*监控整个任务目录.*不要仅换子路径重试/,
  );

  // 2. Cancelled continuation of a needs_changes root: closeout refusal names the root needs_changes job.
  const nowS = Math.floor(Date.now() / 1000) + 120;
  const rootNc = {
    job_id: 'ROOT-NC', execution_status: 'completed', status: 'completed', verification_status: 'needs_changes',
    verification: { status: 'needs_changes', time: nowS }, report_status: 'valid', review_status: 'needs_attention',
    started_at: nowS - 20, finished_at: nowS - 10, thread_id: 'T-NC', parent_job_id: null,
    cwd: '/work/original', context: { owner: exec.agent.id, task: 'orig', acceptance, write: true }, structured: report(),
  };
  const cancelledCont = {
    job_id: 'CONT-CANCELLED', execution_status: 'cancelled', status: 'cancelled', verification_status: 'unreviewed',
    report_status: 'missing', started_at: nowS + 5, finished_at: nowS + 15, thread_id: 'T-NC-2', parent_job_id: 'ROOT-NC',
    cwd: '/work/original', context: { owner: exec.agent.id, task: 'rework', acceptance, write: true },
  };
  const hCloseout = harness({
    config: { closeoutGuard: true },
    others: { 'ROOT-NC': rootNc, 'CONT-CANCELLED': cancelledCont },
    listed: (_argv, _listing) => ({ jobs: [rootNc, cancelledCont], total: 2 }),
  });
  await assert.rejects(
    hCloseout.tools.codex_run.execute({ task: 'Start next task.', acceptance, write: false, cwd: '/work/original' }, exec),
    /CONT-CANCELLED.*cancelled.*ROOT-NC.*codex_review/,
  );
});

test('productless failed continuation retains the original needs_changes closeout skeleton', async () => {
  const nowS = Math.floor(Date.now() / 1000) + 120;
  const original = {
    job_id: 'A', execution_status: 'completed', status: 'completed', verification_status: 'needs_changes',
    verification: { status: 'needs_changes', time: nowS }, report_status: 'valid', review_status: 'needs_attention',
    started_at: nowS - 20, finished_at: nowS - 10, thread_id: 'T-A', parent_job_id: null,
    cwd: '/work/original', context: { owner: exec.agent.id, task: 'orig', acceptance, write: true }, structured: report(),
  };
  const failed = {
    job_id: 'B', execution_status: 'failed', status: 'failed', error_kind: 'model_refused', files_changed: [],
    verification_status: 'unreviewed', report_status: 'missing', started_at: nowS + 5, finished_at: nowS + 15,
    thread_id: 'T-B', parent_job_id: 'A', cwd: '/work/original',
    context: { owner: exec.agent.id, task: 'rework', acceptance, write: true },
  };
  const h = harness({ config: { closeoutGuard: true }, others: { A: original, B: failed },
    listed: () => ({ jobs: [original, failed], total: 2 }) });
  await assert.rejects(
    h.tools.codex_run.execute({ task: 'Start next task.', acceptance, write: false, cwd: '/work/original' }, exec),
    error => {
      assert.match(error.message, /原 needs_changes 任务 A/);
      assert.match(error.message, /codex_review \{"job_id":"A"/);
      assert.match(error.message, /任务 B：.*model_refused.*不可调用 codex_continue/);
      assert.doesNotMatch(error.message, /用 codex_continue 提交 answers|对其记 codex_review 不能结案/);
      return true;
    },
  );
  assert.equal(h.start(), undefined);
});

test('parallel-nudge 1: codex_verify puts continue hint first without premature codex_status template when idle, and keeps receipt unchanged when busy', async () => {
  const makeBgJobs = () => {
    const started = [];
    return {
      started,
      start(spec) {
        const job = { id: `bg-${started.length + 1}`, owner: spec.owner, kind: spec.kind, label: spec.label, status: 'running' };
        started.push(job);
        spec.run({ updateProgress() {}, append() {} }, new AbortController().signal).catch(() => {});
        return job;
      },
      list(owner) { return started.filter(j => !owner || j.owner === owner); },
      get(id) { return started.find(j => j.id === id); },
      wait() { return new Promise(() => {}); },
    };
  };

  // 1. With DSH background job service (notifyOnDone) and idle session: hint is first line of next, no premature codex_status in note or earlier in next.
  const idleBg = harness({ running: true, jobs: makeBgJobs() });
  const vBg = await idleBg.verify({ wait_seconds: 0 });
  assert.equal(vBg.status, 'running');
  assert.equal(vBg.background_job_id, 'bg-1');
  const expectedHint = '核验 VERIFY-1 已在后台运行，现在不要调 codex_status 干等。如果有不修改被核验文件或 scope 的下一棒或独立任务（包括只读调查、写新文件），立即用 codex_run（wait_seconds: 0）派出，有依赖就填 builds_on；确认本会话已经没有可派的任务时，再调 codex_status({"job_id":"VERIFY-1","wait_seconds":3600})。';
  assert.equal(vBg.next.split('\n')[0], expectedHint);
  assert.doesNotMatch(vBg.note ?? '', /codex_status\(/);
  assert.equal((vBg.next.match(/codex_status\(/g) ?? []).length, 1);

  // 2. Without background job service and idle session: hint is also first line of next, no premature codex_status template.
  const idleSync = harness({ running: true });
  const vSync = await idleSync.verify({ wait_seconds: 0 });
  assert.equal(vSync.status, 'running');
  assert.equal(vSync.next.split('\n')[0], expectedHint);
  assert.doesNotMatch(vSync.note ?? '', /codex_status\(/);
  assert.equal((vSync.next.match(/codex_status\(/g) ?? []).length, 1);

  // 3. When another execution job is running in this session: keep one standard wait action.
  const busyExec = { job_id: 'EXEC-OTHER', execution_status: 'running', status: 'running', cwd: '/work/other',
    sandbox: 'read-only', context: { owner: exec.agent.id, write: false } };
  const busyBg = harness({ running: true, jobs: makeBgJobs(),
    listed: (argv, listing) => argv.includes('--status') ? { jobs: [busyExec], total: 1 } : listing() });
  const vBusy = await busyBg.verify({ wait_seconds: 0 });
  assert.equal(vBusy.status, 'running');
  assert.doesNotMatch(vBusy.next ?? '', /现在不要调 codex_status 干等/);
  assert.doesNotMatch(vBusy.note ?? '', /codex_status\(/);
  assert.match(vBusy.next.split('\n')[0], /codex_status\(\{"job_id":"VERIFY-1","wait_seconds":3600\}\)/);
});

test('parallel-nudge 2a: auto-verify receipt prioritizes codex_run and does not prompt immediate codex_review when must_verify or flagged criteria exist', async () => {
  const nowS = Math.floor(Date.now() / 1000) + 60;
  // Case A: all criteria met, but must_verify=[1] is set -> codex_review cannot close before verification completes.
  const mustVerifySource = {
    ...sourceJob(),
    execution_status: 'completed',
    verification_status: 'unreviewed',
    report_status: 'valid',
    review_status: 'needs_verification',
    finished_at: nowS,
    context: { ...sourceJob().context, must_verify: [1] },
    structured: report(),
  };
  const hMust = harness({ source: mustVerifySource, running: true, config: { autoVerify: 'flagged' } });
  const rMust = await hMust.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(rMust.auto_verify?.status, 'running');
  assert.match(rMust.next, /插件已自动派出对 SOURCE-1 的只读核验 VERIFY-1，正在跑。如果有写入不重叠的下一单或独立任务，立刻用 codex_run（wait_seconds: 0）派出/);
  assert.doesNotMatch(rMust.next, /现在就可以记 codex_review/);
  assert.match(rMust.next, /核验结束后再按结论记 codex_review SOURCE-1/);

  // Case B: flagged (not_met) criterion on a code-change job -> must not prompt immediate codex_review before dispatch.
  const flaggedSource = {
    ...sourceJob(),
    execution_status: 'completed',
    verification_status: 'unreviewed',
    report_status: 'valid',
    review_status: 'needs_attention',
    finished_at: nowS,
    files_changed: [{ path: 'src/app.js' }],
    write_paths: [],
    structured: {
      ...report(),
      criteria: [
        { criterion: acceptance[0], status: 'met', evidence: 'ok' },
        { criterion: acceptance[1], status: 'not_met', evidence: 'missing' },
      ],
    },
  };
  const hFlagged = harness({ source: flaggedSource, running: true, config: { autoVerify: 'flagged' } });
  const rFlagged = await hFlagged.tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(rFlagged.auto_verify?.status, 'running');
  assert.match(rFlagged.next, /插件已自动派出对 SOURCE-1 的只读核验 VERIFY-1，正在跑。如果有写入不重叠的下一单或独立任务，立刻用 codex_run（wait_seconds: 0）派出/);
  assert.doesNotMatch(rFlagged.next, /现在就可以记 codex_review/);
});

test('parallel-nudge 2b: codex_run tool description reflects multi-pending closeout deferral instead of outdated single-job wording', () => {
  const h = harness({ config: { closeoutGuard: true } });
  const desc = h.tools.codex_run.description;
  assert.doesNotMatch(desc, /仅一单待验收|仅有一单待验收/);
  assert.match(desc, /所有待验收任务.*首次核验.*无其他返工欠账.*不超过 2 层未验收/);
});

test('auto-verify hint first: codex_status puts continue hint then auto-verify line at top of next with and without deviations', async () => {
  const nowS = Math.floor(Date.now() / 1000) + 60;
  const expectedHint = '核验 VERIFY-1 已在后台运行，现在不要调 codex_status 干等。如果有不修改被核验文件或 scope 的下一棒或独立任务（包括只读调查、写新文件），立即用 codex_run（wait_seconds: 0）派出，有依赖就填 builds_on；确认本会话已经没有可派的任务时，再调 codex_status({"job_id":"VERIFY-1","wait_seconds":3600})。';
  const expectedAutoLine = '插件已自动派出对 SOURCE-1 的只读核验 VERIFY-1，正在跑。如果有写入不重叠的下一单或独立任务，立刻用 codex_run（wait_seconds: 0）派出（有依赖就填 builds_on，收尾护栏照常核对），不必等核验；核验结束后再按结论记 codex_review SOURCE-1。';
  const makeSource = (deviations) => ({
    ...sourceJob(),
    execution_status: 'completed',
    verification_status: 'unreviewed',
    report_status: 'valid',
    review_status: 'needs_verification',
    finished_at: nowS,
    context: { ...sourceJob().context, must_verify: [1] },
    structured: { ...report(), deviations },
  });

  // Case A: completed execution job WITH self-reported deviations.
  const devSource = makeSource(['改用本地缓存绕过网络限流']);
  const baseDev = await harness({ source: devSource, config: { autoVerify: 'off', plannerReads: 'products' } })
    .tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  const sDev = await harness({ source: devSource, running: true, config: { autoVerify: 'flagged', plannerReads: 'products' } })
    .tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(sDev.auto_verify?.job_id, 'VERIFY-1');
  assert.equal(sDev.auto_verify?.status, 'running');
  const devLines = sDev.next.split('\n');
  assert.equal(devLines[0], expectedHint);
  assert.equal(devLines[1], expectedAutoLine);
  const devTail = devLines.slice(2).join('\n');
  assert.equal(devTail, baseDev.next);
  assert.match(devTail, /^Codex 自报偏离计划：改用本地缓存绕过网络限流\n偏离或冲突需要用户取舍的，先向用户说明，不要替用户选。\nCodex 的答复不是完成证据。[\s\S]*codex_review[\s\S]*codex_continue[\s\S]*任务结束后只做机械核对/);
  assert.equal((sDev.next.match(/codex_status\(/g) ?? []).length, 1);
  assert.doesNotMatch(sDev.next, /先派齐本批获准的独立任务/);

  // Case B: completed execution job WITHOUT self-reported deviations.
  const plainSource = makeSource([]);
  const basePlain = await harness({ source: plainSource, config: { autoVerify: 'off', plannerReads: 'products' } })
    .tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  const sPlain = await harness({ source: plainSource, running: true, config: { autoVerify: 'flagged', plannerReads: 'products' } })
    .tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(sPlain.auto_verify?.job_id, 'VERIFY-1');
  assert.equal(sPlain.auto_verify?.status, 'running');
  const plainLines = sPlain.next.split('\n');
  assert.equal(plainLines[0], expectedHint);
  assert.equal(plainLines[1], expectedAutoLine);
  const plainTail = plainLines.slice(2).join('\n');
  assert.equal(plainTail, basePlain.next);
  assert.doesNotMatch(plainTail, /Codex 自报偏离计划/);
  assert.match(plainTail, /^Codex 的答复不是完成证据。[\s\S]*codex_review[\s\S]*codex_continue[\s\S]*任务结束后只做机械核对/);
  assert.equal((sPlain.next.match(/codex_status\(/g) ?? []).length, 1);
  assert.doesNotMatch(sPlain.next, /先派齐本批获准的独立任务/);

  // Case C: rendered completion path (verifyRendered) with existing "--- 下一步 ---" section.
  const renderedText = `completed · 2 met · 2 files · 10 s  job_id: SOURCE-1\n--- 下一步 ---\n${baseDev.next}\n向用户汇报时先用大白话说明完成情况、核对结果和剩余问题，不必带任务号和内部状态名。`;
  const bgJobs = {
    list() { return [{ id: 'bg-src', owner: exec.agent.id, kind: 'codex', label: 'Codex SOURCE-1', status: 'running' }]; },
    wait(id) { return Promise.resolve({ id, status: id === 'bg-src' ? 'completed' : 'running' }); },
    read(id) { return id === 'bg-src' ? { result: renderedText } : undefined; },
    start() { return 'bg-ver'; },
  };
  const sRendered = await harness({ source: devSource, running: true, jobs: bgJobs, config: { autoVerify: 'flagged', plannerReads: 'products' } })
    .tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(sRendered.auto_verify?.job_id, 'VERIFY-1');
  const afterNextHeader = sRendered.rendered.split('--- 下一步 ---\n')[1];
  const renderedNextLines = afterNextHeader.split('\n');
  assert.equal(renderedNextLines[0], expectedHint);
  assert.equal(renderedNextLines[1], expectedAutoLine);
  assert.ok(renderedNextLines.slice(2).join('\n').startsWith(baseDev.next));
});

test('auto-verify hint first: receipt stays identical to 8ce974f when another execution job is running or auto-verify fails', async () => {
  const nowS = Math.floor(Date.now() / 1000) + 60;
  const expectedAutoLine = '插件已自动派出对 SOURCE-1 的只读核验 VERIFY-1，正在跑。如果有写入不重叠的下一单或独立任务，立刻用 codex_run（wait_seconds: 0）派出（有依赖就填 builds_on，收尾护栏照常核对），不必等核验；核验结束后再按结论记 codex_review SOURCE-1。';
  const busyExec = { job_id: 'EXEC-OTHER', execution_status: 'running', status: 'running', cwd: '/work/other',
    sandbox: 'read-only', context: { owner: exec.agent.id, write: false } };
  const makeSource = (deviations) => ({
    ...sourceJob(),
    execution_status: 'completed',
    verification_status: 'unreviewed',
    report_status: 'valid',
    review_status: 'needs_verification',
    finished_at: nowS,
    context: { ...sourceJob().context, must_verify: [1] },
    structured: { ...report(), deviations },
  });

  // 1. Another execution job is running in this session (with and without deviations): exact 8ce974f receipt.
  for (const deviations of [['改用本地缓存绕过网络限流'], []]) {
    const source = makeSource(deviations);
    const baseline = await harness({ source, config: { autoVerify: 'off', plannerReads: 'products' } })
      .tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
    const sBusy = await harness({
      source,
      running: true,
      config: { autoVerify: 'flagged', plannerReads: 'products' },
      listed: (argv, listing) => argv.includes('--status') ? { jobs: [busyExec], total: 1 } : listing(),
    }).tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
    assert.equal(sBusy.auto_verify?.job_id, 'VERIFY-1');
    assert.equal(sBusy.auto_verify?.status, 'running');
    assert.equal(sBusy.next, `${baseline.next}\n${expectedAutoLine}`);
    assert.doesNotMatch(sBusy.next, /现在不要调 codex_status 干等/);
  }

  // 2. Auto-verify dispatch fails (error receipt): exact 8ce974f receipt.
  const devSource = makeSource(['改用本地缓存绕过网络限流']);
  const baseDev = await harness({ source: devSource, config: { autoVerify: 'off', plannerReads: 'products' } })
    .tools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  const failTools = {};
  apply({ tools: { register(tool) { failTools[tool.name] = tool; }, guard() {} }, on() {}, get() {} },
    { workspaces: ['/work'], allowHostAccess: true, autoVerify: 'flagged', waitSeconds: 0, plannerReads: 'products' },
    async (_cfg, argv) => {
      if (argv[0] === 'status' && argv[1] === 'SOURCE-1') return structuredClone(devSource);
      if (argv[0] === 'list') return { jobs: [], total: 0 };
      if (argv[0] === 'start') return { status: 'failed', error_kind: 'worker_start_failed', error: 'spawn boom' };
      throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
    });
  const sFail = await failTools.codex_status.execute({ job_id: 'SOURCE-1' }, exec);
  assert.equal(sFail.auto_verify?.error, 'spawn boom');
  assert.equal(sFail.next, `${baseDev.next}\n插件未自动派出对 SOURCE-1 的核验：spawn boom。之后可用 codex_verify SOURCE-1。`);
});


test('structured verify lookup errors retain message code and stderr', async () => {
  const error = { message: 'verification lookup failed', code: 'EIO', stderr: 'runner unavailable' };
  const h = harness({ listed: () => ({ status: 'failed', error_kind: 'bridge_error', error }) });
  await assert.rejects(h.verify(), failure => {
    for (const field of Object.values(error)) assert.ok(failure.message.includes(field));
    assert.doesNotMatch(failure.message, /\[object Object\]/);
    return true;
  });
  assert.equal(h.calls.some(({ argv }) => argv[0] === 'start'), false);
});

async function makeTempGitRepo(prefix) {
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, realpathSync } = await import('node:fs');
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  const root = path.join(base, 'repo');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  mkdirSync(path.join(root, 'vm'), { recursive: true });
  writeFileSync(path.join(root, '.gitignore'), 'vm\n*.bin\n');
  writeFileSync(path.join(root, 'src', 'a.txt'), 'line1\nline2\n');
  writeFileSync(path.join(root, 'src', 'b.txt'), 'b1\n');
  writeFileSync(path.join(root, 'vm', 'disk.vhdx'), 'shared\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  return { base, root, git };
}

function perJobHarness({ config = {}, stateJobs = new Map(), hooks = {} } = {}) {
  const tools = {};
  const handlers = {};
  const calls = [];
  const warnings = [];
  const infos = [];
  let guard;
  let seq = stateJobs.size;
  const run = async (_cfg, argv, options = {}) => {
    calls.push({ argv, ...options });
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const cwd = option(argv, '--cwd');
      const scope = [];
      for (let i = 0; i < argv.length; i++) if (argv[i] === '--scope') scope.push(argv[i + 1]);
      const writableRoots = [];
      for (let i = 0; i < argv.length; i++) if (argv[i] === '--writable-root') writableRoots.push(argv[i + 1]);
      const sandbox = option(argv, '--sandbox') ?? 'workspace-write';
      const resumeArg = option(argv, '--resume');
      const job_id = `PJ-${++seq}`;
      const record = {
        job_id, status: 'running', execution_status: 'running',
        thread_id: resumeArg || `th-${job_id}`,
        cwd, sandbox, scope, scope_paths: scope.map(s => path.isAbsolute(s) ? s : path.join(cwd, s)),
        log_dir: `/runner/jobs/${job_id}`,
        context: payload.context,
        prompt: payload.prompt,
        started_at: Date.now() / 1000,
        task_options: { writable_roots: writableRoots },
        files_changed: [], write_paths: [],
      };
      if (hooks.onStart) {
        const override = await hooks.onStart({ argv, options, payload, record, stateJobs });
        if (override !== undefined) return override;
      }
      stateJobs.set(job_id, record);
      return { job_id, status: 'running' };
    }
    if (argv[0] === 'status') {
      if (hooks.onStatus) {
        const override = await hooks.onStatus({ argv, options, stateJobs });
        if (override !== undefined) return override;
      }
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
      if (st) rows = rows.filter(r => r.status === st);
      const vof = option(argv, '--verification-of');
      if (vof) rows = rows.filter(r => r.context?.verification_of === vof);
      const pj = option(argv, '--parent-job');
      if (pj) rows = rows.filter(r => r.context?.continuation?.parent_job_id === pj);
      const total = rows.length;
      const offsetArg = option(argv, '--offset');
      const limitArg = option(argv, '--limit');
      const offset = offsetArg !== undefined ? Number(offsetArg) : 0;
      const limit = limitArg !== undefined ? Number(limitArg) : rows.length || 20;
      const sliced = rows.slice(offset, offset + limit);
      const nextOffset = offset + sliced.length < total ? offset + sliced.length : null;
      return {
        jobs: sliced.map(r => ({
          ...structuredClone(r),
          context: {
            ...structuredClone(r.context),
            ...(r.context?.routing?.worktree_conv_branch ? { worktree_conv_branch: r.context.routing.worktree_conv_branch } : {}),
            ...(r.context?.routing?.worktree_lock_base ? { worktree_lock_base: r.context.routing.worktree_lock_base } : {}),
            ...(r.context?.routing?.worktree_job_id ? { worktree_job_id: r.context.routing.worktree_job_id } : {}),
            ...(r.context?.routing?.worktree_path ? { worktree_path: r.context.routing.worktree_path } : {}),
            ...(r.context?.routing?.worktree_branch ? { worktree_branch: r.context.routing.worktree_branch } : {}),
            ...(r.context?.routing?.worktree_repo ? { worktree_repo: r.context.routing.worktree_repo } : {}),
            ...(r.context?.routing?.worktree_lock_all ? { worktree_lock_all: r.context.routing.worktree_lock_all } : {}),
            ...(r.context?.routing?.worktree_verify_owner ? { worktree_verify_owner: r.context.routing.worktree_verify_owner } : {}),
            ...(r.context?.routing?.worktree_verify_slot ? { worktree_verify_slot: r.context.routing.worktree_verify_slot } : {}),
          },
        })),
        total,
        offset,
        limit,
        next_offset: nextOffset,
      };
    }
    if (argv[0] === 'repeat-guard') return { status: 'completed', standing: [] };
    if (argv[0] === 'verification-version') return { verification_version: 'v-commit-fixed' };
    if (argv[0] === 'cancel') {
      if (hooks.onCancel) {
        const override = await hooks.onCancel({ argv, options, stateJobs });
        if (override !== undefined) return override;
      }
      return { status: 'cancelled' };
    }
    if (argv[0] === 'review') return { verification_status: JSON.parse(options.stdin).status };
    if (argv[0] === 'products') return { status: 'completed', paths: [] };
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  const cleanups = [];
  const dispose = () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { fn(); } catch {}
    }
  };
  try {
    apply({
      tools: { register(tool) { tools[tool.name] = tool; }, guard(fn) { guard = fn; } },
      logger: { warn(msg) { warnings.push(String(msg)); }, info(msg) { infos.push(String(msg)); } },
      on(event, fn) { handlers[event] = fn; },
      effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanups.push(stop); },
      get() {},
    }, {
      workspaces: [path.dirname(config.worktree?.repos?.[0] ?? '/work')],
      allowHostAccess: true, autoVerify: 'off', closeoutGuard: false,
      taskBriefGuard: 'off', dispatchConsistency: false, waitSeconds: 0,
      ...config,
    }, run);
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
  }
  return { tools, calls, stateJobs, warnings, infos, dispose, guard: (c) => guard?.(c), execute: (c, next) => handlers['tools/execute']?.(c, next) };
}

test('perJob T1 & T7: perJob=true runs disjoint writes in separate _j slots and auto-merges cleanly; perJob=false keeps legacy behavior', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-t1-');
  try {
    const as = id => ({ agent: { id, session: { header: { cwd: root }, log: [] } } });
    // First prove perJob=false (default) keeps legacy shared conv_wt behavior.
    const legacy = perJobHarness({ config: { workspaces: [base], worktree: { repos: [root], maxUntracked: 10 } } });
    assert.doesNotMatch(legacy.tools.codex_run.description, /每单独立/);
    await legacy.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, as('session-77770001-0'));
    await legacy.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, as('session-77770001-0'));
    const convLegacy = path.join(base, 'conversation-worktrees', 'repo', '77770001');
    assert.equal(legacy.stateJobs.get('PJ-1').cwd, convLegacy);
    assert.equal(legacy.stateJobs.get('PJ-2').cwd, convLegacy);
    assert.equal(legacy.stateJobs.get('PJ-1').context.routing.worktree_job_id, undefined);

    // Now enable perJob: true for a fresh conversation.
    const h = perJobHarness({ config: { workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });
    assert.match(h.tools.codex_run.description, /每单独立/);
    const caller = as('session-88880001-0');
    const r1 = await h.tools.codex_run.execute({ task: `修改 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const r2 = await h.tools.codex_run.execute({ task: `修改 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    const j2 = h.stateJobs.get(r2.job_id);
    const convWt = path.join(base, 'conversation-worktrees', 'repo', '88880001');
    assert.notEqual(j1.cwd, j2.cwd);
    assert.match(j1.cwd, /[\\/]_j[\\/]1$/);
    assert.match(j2.cwd, /[\\/]_j[\\/]2$/);
    assert.equal(j1.context.routing.worktree_lock_base, convWt);
    assert.equal(j2.context.routing.worktree_lock_base, convWt);
    assert.equal(j1.context.routing.worktree_conv_branch, 'conv/88880001');
    assert.ok(j1.context.routing.worktree_job_id);

    const rShared = await h.tools.codex_run.execute({ task: `写入 ${path.join(root, 'vm', 'out.log')}`, acceptance, write: true, scope: ['vm/out.log'] }, caller);
    const isolated = h.stateJobs.get(rShared.job_id);
    assert.equal(isolated.context.routing.worktree_lock_all, undefined);
    writeFileSync(path.join(isolated.cwd, 'vm', 'out.log'), 'isolated');
    assert.equal(existsSync(path.join(root, 'vm', 'out.log')), false);

    // Simulate both disjoint jobs committing independently in their slots.
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'line1\nA-parallel\n');
    git(j1.cwd, 'add', '-A');
    git(j1.cwd, 'commit', '-q', '-m', 'A');
    j1.status = 'completed'; j1.execution_status = 'completed';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt', change: 'modified' }];
    j1.structured = report();

    writeFileSync(path.join(j2.cwd, 'src', 'b.txt'), 'b1\nB-parallel\n');
    git(j2.cwd, 'add', '-A');
    git(j2.cwd, 'commit', '-q', '-m', 'B');
    j2.status = 'completed'; j2.execution_status = 'completed';
    j2.worktree_commit = git(j2.cwd, 'rev-parse', 'HEAD').trim();
    j2.files_changed = [{ path: 'src/b.txt', change: 'modified' }];
    j2.structured = report();

    // Completing via codex_status auto-merges both into conv_wt!
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);
    await h.tools.codex_status.execute({ job_id: j2.job_id }, caller);
    assert.equal(readFileSync(path.join(convWt, 'src', 'a.txt'), 'utf8'), 'line1\nA-parallel\n');
    assert.equal(readFileSync(path.join(convWt, 'src', 'b.txt'), 'utf8'), 'b1\nB-parallel\n');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('perJob T3: merge conflict keeps slot retained, skips autoVerify, blocks conv->main merge, and succeeds after conflict resolution', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-t3-');
  try {
    const caller = { agent: { id: 'session-88880003-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { workspaces: [base], autoVerify: 'all', worktree: { repos: [root], maxUntracked: 10, perJob: true } } });
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const r2 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    const j2 = h.stateJobs.get(r2.job_id);
    const convWt = path.join(base, 'conversation-worktrees', 'repo', '88880003');

    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'A-line1\nline2\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'A');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();

    writeFileSync(path.join(j2.cwd, 'src', 'a.txt'), 'B-line1\nline2\n');
    git(j2.cwd, 'add', '-A'); git(j2.cwd, 'commit', '-q', '-m', 'B');
    j2.status = 'completed'; j2.execution_status = 'completed'; j2.verification_status = 'verified';
    j2.worktree_commit = git(j2.cwd, 'rev-parse', 'HEAD').trim();
    j2.files_changed = [{ path: 'src/a.txt' }]; j2.structured = report();

    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);
    const s2 = await h.tools.codex_status.execute({ job_id: j2.job_id }, caller);
    assert.match(s2.next, /冲突/);
    assert.ok(s2.next.includes(j2.cwd), 'conflict guidance names the retained slot path');
    assert.equal(s2.auto_verify, undefined, 'conflict job skips autoVerify');
    assert.equal(readFileSync(path.join(convWt, 'src', 'a.txt'), 'utf8'), 'A-line1\nline2\n');
    assert.match(readFileSync(path.join(j2.cwd, 'src', 'a.txt'), 'utf8'), /^<{7} /m);

    // mergeGate blocks conv -> main while conflict slot exists.
    const blockedMerge = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.match(blockedMerge.worktrees[0].note, /冲突|未并回/);

    // Resolve conflict by running a job in the retained conflict slot (reused in place without wiping MERGE_HEAD).
    const rFix = await h.tools.codex_run.execute({
      task: `在 ${j2.cwd} 解决冲突`, acceptance, write: true, cwd: j2.cwd, scope: ['src/a.txt'],
    }, caller);
    const jFix = h.stateJobs.get(rFix.job_id);
    assert.equal(jFix.cwd, j2.cwd, 'conflict resolution reuses retained slot in place');
    writeFileSync(path.join(jFix.cwd, 'src', 'a.txt'), 'A+B-line1\nline2\n');
    git(jFix.cwd, 'add', '-A'); git(jFix.cwd, 'commit', '-q', '--no-edit');
    jFix.status = 'completed'; jFix.execution_status = 'completed'; jFix.verification_status = 'verified';
    jFix.worktree_commit = git(jFix.cwd, 'rev-parse', 'HEAD').trim();
    jFix.files_changed = [{ path: 'src/a.txt' }]; jFix.structured = report();
    await h.tools.codex_status.execute({ job_id: jFix.job_id }, caller);

    assert.equal(readFileSync(path.join(convWt, 'src', 'a.txt'), 'utf8'), 'A+B-line1\nline2\n');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('perJob T4: verification reads immutable job commit, allows disjoint concurrent writes, blocks overlapping writes, and uses detached checkout after slot recycle', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-t4-');
  try {
    const caller = { agent: { id: 'session-88880004-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'A-v1\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'A-v1');
    const commitA = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.status = 'completed'; j1.execution_status = 'completed';
    j1.worktree_commit = commitA;
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // Start verification of j1: fast path binds j1's slot on commitA and includes commit range in task.
    const v1 = await h.tools.codex_verify.execute({ job_id: j1.job_id, wait_seconds: 0 }, caller);
    const vj1 = h.stateJobs.get(v1.job_id);
    assert.equal(vj1.cwd, j1.cwd);
    assert.equal(vj1.context.routing.worktree_verify_commit, commitA);
    assert.ok(vj1.context.task.includes(commitA));

    // While v1 is running: disjoint write B (src/b.txt) is ALLOWED and runs in _j/2!
    const rB = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jB = h.stateJobs.get(rB.job_id);
    assert.notEqual(jB.cwd, vj1.cwd);
    assert.equal(readFileSync(path.join(vj1.cwd, 'src', 'a.txt'), 'utf8'), 'A-v1\n');

    // Overlapping write C (src/a.txt) is STILL BLOCKED by runningVerificationRefusal!
    await assert.rejects(
      h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller),
      /重叠|不能边改边核验/,
    );

    // Finish v1 -> slot _j/1 recycles; finish jB; launch jD which reuses _j/1 and modifies src/a.txt to D-v2.
    vj1.status = 'completed'; vj1.execution_status = 'completed'; vj1.report_status = 'valid'; vj1.structured = report();
    await h.tools.codex_status.execute({ job_id: vj1.job_id }, caller);
    writeFileSync(path.join(jB.cwd, 'src', 'b.txt'), 'B-v1\n');
    git(jB.cwd, 'add', '-A'); git(jB.cwd, 'commit', '-q', '-m', 'B-v1');
    jB.status = 'completed'; jB.execution_status = 'completed'; jB.worktree_commit = git(jB.cwd, 'rev-parse', 'HEAD').trim();
    jB.files_changed = [{ path: 'src/b.txt' }]; jB.structured = report();
    await h.tools.codex_status.execute({ job_id: jB.job_id }, caller);

    const rD = await h.tools.codex_run.execute({ task: `改写 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jD = h.stateJobs.get(rD.job_id);
    writeFileSync(path.join(jD.cwd, 'src', 'a.txt'), 'D-v2\n');
    git(jD.cwd, 'add', '-A'); git(jD.cwd, 'commit', '-q', '-m', 'D-v2');

    // Delayed second verification of j1: slot _j/1 is busy/moved, so plugin checks out commitA detached in a separate slot!
    const v2 = await h.tools.codex_verify.execute({ job_id: j1.job_id, focus: '复查 A-v1', wait_seconds: 0 }, caller);
    const vj2 = h.stateJobs.get(v2.job_id);
    assert.notEqual(vj2.cwd, jD.cwd);
    assert.equal(git(vj2.cwd, 'rev-parse', 'HEAD').trim(), commitA);
    assert.equal(readFileSync(path.join(vj2.cwd, 'src', 'a.txt'), 'utf8'), 'A-v1\n', 'delayed verifier still reads original commit A-v1');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('perJob T6 & T7 transition: codex_continue remaps paths and forces fresh when parent slot is reused; legacy running write in conv_wt transitions smoothly', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-t6-');
  const t7Env = await makeTempGitRepo('conductor-perjob-t7-');
  const activeHarnesses = [];
  const track = (harness) => { activeHarnesses.push(harness); return harness; };
  try {
    const stateDirT6 = path.join(base, 'state');
    const caller = { agent: { id: 'session-88880006-0', session: { header: { cwd: root }, log: [] } } };
    const h = track(perJobHarness({ config: { stateDir: stateDirT6, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } }));

    const r1 = await h.tools.codex_run.execute({ task: `修改 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'A-round1\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'A-r1');
    j1.status = 'completed'; j1.execution_status = 'completed';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }];
    j1.structured = {
      summary: 'r1 needs tweak',
      criteria: acceptance.map((c, i) => ({ criterion: c, status: i === 0 ? 'met' : 'not_met', evidence: 'gap' })),
      files_changed: ['src/a.txt'], deviations: [], unresolved: [], blockers: [],
    };
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // Another job takes over the recycled slot _j/1.
    const rOther = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jOther = h.stateJobs.get(rOther.job_id);
    assert.equal(jOther.cwd, j1.cwd, 'recycled slot _j/1 is now occupied by another running job');

    // Now codex_continue on j1: allocates _j/2, remaps cwd/scope/task, and forces fresh thread (no --resume).
    const startCallsBefore = h.calls.filter(c => c.argv[0] === 'start').length;
    const rCont = await h.tools.codex_continue.execute({ job_id: j1.job_id, resolution: '补齐第 2 条' }, caller);
    const jCont = h.stateJobs.get(rCont.job_id);
    const startCall = h.calls.filter(c => c.argv[0] === 'start')[startCallsBefore];
    assert.notEqual(jCont.cwd, j1.cwd);
    assert.match(jCont.cwd, /[\\/]_j[\\/]2$/);
    assert.equal(readFileSync(path.join(jCont.cwd, 'src', 'a.txt'), 'utf8'), 'A-round1\n');
    assert.equal(option(startCall.argv, '--resume'), undefined, 'slot change forces fresh thread (no resume)');
    assert.ok(jCont.scope_paths.every(p => p.startsWith(jCont.cwd)), 'scope remapped to new slot');

    // Contrast: when a failed/dirty parent slot is still retained in place, codex_continue reuses it in place without forcing fresh.
    writeFileSync(path.join(jCont.cwd, 'src', 'a.txt'), 'dirty-wip\n');
    jCont.status = 'failed'; jCont.execution_status = 'failed';
    jCont.structured = {
      summary: 'stopped with wip',
      criteria: acceptance.map((c, i) => ({ criterion: c, status: i === 0 ? 'met' : 'not_met', evidence: 'wip' })),
      files_changed: ['src/a.txt'], deviations: [], unresolved: [], blockers: [],
    };
    await h.tools.codex_status.execute({ job_id: jCont.job_id }, caller);
    const startCallsRetained = h.calls.filter(c => c.argv[0] === 'start').length;
    const rContRetained = await h.tools.codex_continue.execute({ job_id: jCont.job_id, resolution: '接着改完 dirty 现场', rerun_after_change: '保留 dirty 现场后补齐缺失改动' }, caller);
    const jContRetained = h.stateJobs.get(rContRetained.job_id);
    const retainedStartCall = h.calls.filter(c => c.argv[0] === 'start')[startCallsRetained];
    assert.equal(jContRetained.cwd, jCont.cwd, 'retained dirty slot is reused in place');
    assert.equal(option(retainedStartCall.argv, '--resume'), jCont.thread_id, 'in-place reuse preserves resume thread');
    assert.equal(readFileSync(path.join(jContRetained.cwd, 'src', 'a.txt'), 'utf8'), 'dirty-wip\n', 'uncommitted wip preserved');

    h.dispose();

    // Smooth transition test (T7): a conversation with a running legacy write directly in conv_wt keeps next write in conv_wt until clean.
    const { base: base7, root: root7, git: git7 } = t7Env;
    const stateDirT7 = path.join(base7, 'state');
    const callerLegacy = { agent: { id: 'session-88880007-0', session: { header: { cwd: root7 }, log: [] } } };
    const hLegacy = track(perJobHarness({ config: { stateDir: stateDirT7, workspaces: [base7], worktree: { repos: [root7], maxUntracked: 10, perJob: false } } }));
    const rOld = await hLegacy.tools.codex_run.execute({ task: `旧写单 ${path.join(root7, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, callerLegacy);
    const jOld = hLegacy.stateJobs.get(rOld.job_id);
    const conv7 = path.join(base7, 'conversation-worktrees', 'repo', '88880007');
    assert.equal(jOld.cwd, conv7);

    // Flip perJob: true while jOld is STILL running in conv7!
    hLegacy.dispose();
    const hNext = track(perJobHarness({ config: { stateDir: stateDirT7, workspaces: [base7], worktree: { repos: [root7], maxUntracked: 10, perJob: true } }, stateJobs: hLegacy.stateJobs }));
    const rStay = await hNext.tools.codex_run.execute({ task: `过渡写单 ${path.join(root7, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, callerLegacy);
    assert.equal(hNext.stateJobs.get(rStay.job_id).cwd, conv7, 'stays in conv_wt while legacy write is still running there');

    // Mark both legacy jobs completed and clean -> next write smoothly switches into _j/*!
    jOld.status = 'completed'; jOld.execution_status = 'completed';
    hNext.stateJobs.get(rStay.job_id).status = 'completed';
    hNext.stateJobs.get(rStay.job_id).execution_status = 'completed';
    const rSwitched = await hNext.tools.codex_run.execute({ task: `切换后写单 ${path.join(root7, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, callerLegacy);
    assert.match(hNext.stateJobs.get(rSwitched.job_id).cwd, /[\\/]_j[\\/]\d+$/, 'smoothly enters per-job worktree once conv_wt is clean');

    // Rollback (perJob: true -> false): in-flight per-job task still settles & merges cleanly, while new writes return to conv_wt.
    const jInFlight = hNext.stateJobs.get(rSwitched.job_id);
    writeFileSync(path.join(jInFlight.cwd, 'src', 'b.txt'), 'inflight-rollback-ok\n');
    git7(jInFlight.cwd, 'add', '-A'); git7(jInFlight.cwd, 'commit', '-q', '-m', 'inflight');
    jInFlight.status = 'completed'; jInFlight.execution_status = 'completed'; jInFlight.verification_status = 'verified';
    jInFlight.worktree_commit = git7(jInFlight.cwd, 'rev-parse', 'HEAD').trim();
    jInFlight.files_changed = [{ path: 'src/b.txt' }]; jInFlight.structured = report();

    hNext.dispose();
    const hRollback = track(perJobHarness({ config: { stateDir: stateDirT7, workspaces: [base7], worktree: { repos: [root7], maxUntracked: 10, perJob: false } }, stateJobs: hNext.stateJobs }));
    await hRollback.tools.codex_status.execute({ job_id: jInFlight.job_id }, callerLegacy);
    assert.equal(readFileSync(path.join(conv7, 'src', 'b.txt'), 'utf8'), 'inflight-rollback-ok\n', 'in-flight per-job write merges even after perJob=false');
    const rAfterOff = await hRollback.tools.codex_run.execute({ task: `回滚后写单 ${path.join(root7, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, callerLegacy);
    assert.equal(hRollback.stateJobs.get(rAfterOff.job_id).cwd, conv7, 'new write after perJob=false returns to conv_wt');
    // Close cleans up idle per-job slots and conversation worktree once all jobs are verified.
    const jAfterOff = hRollback.stateJobs.get(rAfterOff.job_id);
    jAfterOff.status = 'completed'; jAfterOff.execution_status = 'completed'; jAfterOff.verification_status = 'verified';
    jOld.verification_status = 'verified';
    hNext.stateJobs.get(rStay.job_id).verification_status = 'verified';
    const wtStatus = await hRollback.tools.codex_worktree.execute({ action: 'status' }, callerLegacy);
    assert.equal(wtStatus.status, 'ok');
    const wtClosed = await hRollback.tools.codex_worktree.execute({ action: 'close' }, callerLegacy);
    assert.equal(wtClosed.worktrees[0].status, 'closed');
  } finally {
    for (const harness of activeHarnesses) harness.dispose();
    rmSync(base, { recursive: true, force: true });
    rmSync(t7Env.base, { recursive: true, force: true });
  }
});

test('Review #1: codex_continue on A must NOT hijack slot _j/1 now retained/conflict by B', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r1-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r1000001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    // 1. A runs in _j/1, completes, merges into conv, and _j/1 recycles to idle.
    const rA = await h.tools.codex_run.execute({ task: `修改 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-done\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }];
    jA.structured = {
      summary: 'A partial',
      criteria: acceptance.map((c, i) => ({ criterion: c, status: i === 0 ? 'met' : 'not_met', evidence: 'gap' })),
      files_changed: ['src/a.txt'], deviations: [], unresolved: [], blockers: [],
    };
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // 2. B borrows _j/1, writes dirty uncommitted WIP, and fails -> _j/1 is retained (owned by B).
    const rB = await h.tools.codex_run.execute({ task: `修改 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jB = h.stateJobs.get(rB.job_id);
    assert.equal(jB.cwd, jA.cwd, 'B reused idle slot _j/1');
    writeFileSync(path.join(jB.cwd, 'src', 'b.txt'), 'B-dirty-wip\n');
    jB.status = 'failed'; jB.execution_status = 'failed';
    await h.tools.codex_status.execute({ job_id: jB.job_id }, caller);

    // 3. Call codex_continue on A (inherits cwd=_j/1): must NOT hijack B's retained _j/1!
    const startBefore = h.calls.filter(c => c.argv[0] === 'start').length;
    const rContA = await h.tools.codex_continue.execute({ job_id: jA.job_id, resolution: '补齐 A 的第 2 项' }, caller);
    const jContA = h.stateJobs.get(rContA.job_id);
    const startCall = h.calls.filter(c => c.argv[0] === 'start')[startBefore];
    assert.notEqual(jContA.cwd, jB.cwd, 'codex_continue(A) must NOT reuse slot _j/1 retained by B');
    assert.equal(readFileSync(path.join(jB.cwd, 'src', 'b.txt'), 'utf8'), 'B-dirty-wip\n', 'B dirty WIP untouched');
    assert.equal(option(startCall.argv, '--resume'), undefined, 'new slot must force fresh thread');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Review #2: two concurrent dispatches targeting the same retained/conflict slot cannot both acquire it', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r2000002-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    // Create a retained dirty slot _j/1.
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'dirty-wip\n');
    j1.status = 'failed'; j1.execution_status = 'failed';
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // Dispatch TWO concurrent jobs targeting the same retained slot path j1.cwd.
    const [p1, p2] = await Promise.allSettled([
      h.tools.codex_run.execute({ task: `修复 ${j1.cwd} 改动 1`, acceptance, write: true, cwd: j1.cwd, scope: ['src/a.txt'] }, caller),
      h.tools.codex_run.execute({ task: `修复 ${j1.cwd} 改动 2`, acceptance, write: true, cwd: j1.cwd, scope: ['src/a.txt'] }, caller),
    ]);
    const fulfilled = [p1, p2].filter(r => r.status === 'fulfilled');
    const rejected = [p1, p2].filter(r => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'at most one concurrent job may acquire the retained slot');
    assert.equal(rejected.length, 1, 'second concurrent job targeting same retained slot must be rejected');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Review #3: settleJobWorktree(A) must NOT hijack _j/1 owned by un-bound B (job_id=null) and delete B branch', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r3-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r3000003-0', session: { header: { cwd: root }, log: [] } } };
    let pauseBStart = false;
    let bStartEntered;
    let releaseBStart;
    const bStartEnteredPromise = new Promise(resolve => { bStartEntered = resolve; });
    const bStartReleasePromise = new Promise(resolve => { releaseBStart = resolve; });

    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        async onStart({ record, stateJobs }) {
          if (pauseBStart) {
            pauseBStart = false;
            bStartEntered(record);
            await bStartReleasePromise;
            stateJobs.set(record.job_id, record);
            return { job_id: record.job_id, status: 'running' };
          }
        },
      },
    });

    // 1. A completes and merges in _j/1 -> _j/1 becomes idle.
    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-done\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // 2. B borrows _j/1 (status='in_use', job_id=null) and pauses inside conductor.start before bindJobSlot.
    pauseBStart = true;
    const bPromise = h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const bRecord = await bStartEnteredPromise;
    assert.equal(bRecord.cwd, jA.cwd, 'B acquired idle slot _j/1');
    const bBranch = bRecord.context.routing.worktree_branch;

    // 3. While B is un-bound (job_id=null), query A -> triggers settleJobWorktree(A)!
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // Assert B's branch still exists and _j/1 is still in_use on B's branch (NOT detached/deleted/idle!).
    const branchCheck = git(root, 'branch', '--list', bBranch).trim();
    assert.ok(branchCheck.includes(bBranch), `B branch ${bBranch} must NOT be deleted by settle(A)`);
    const slots = JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots;
    const slot1 = Object.values(slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'in_use', 'slot _j/1 must remain in_use for B');
    assert.equal(slot1.branch, bBranch, 'slot _j/1 branch must remain B branch');

    releaseBStart();
    await bPromise;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Review #4: unknown start outcome (runner_timeout / unknownState / aborted) must keep slot occupied and NOT recycle to idle', async () => {
  const { base, root } = await makeTempGitRepo('conductor-perjob-r4-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r4000004-0', session: { header: { cwd: root }, log: [] } } };
    let mode = 'runner_timeout';
    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        async onStart({ record, stateJobs }) {
          if (mode === 'runner_timeout') {
            mode = 'normal';
            // Process actually started in runner, but bridge returned runner_timeout!
            stateJobs.set(record.job_id, record);
            return { status: 'failed', error_kind: 'runner_timeout', error: 'start timed out' };
          }
          if (mode === 'aborted') {
            mode = 'normal';
            stateJobs.set(record.job_id, record);
            return { job_id: record.job_id, status: 'running' };
          }
        },
        async onCancel() {
          // Cancel unconfirmed!
          return { status: 'unknown', error_kind: 'bridge_error', error: 'cancel timed out' };
        },
      },
    });

    // Sub-case 4a: runner_timeout on A -> _j/1 must NOT become idle, so next job B MUST get _j/2!
    await h.tools.codex_run.execute({ task: `任务 A ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const slotsAfterTimeout = JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots;
    const slot1 = Object.values(slotsAfterTimeout).find(s => s.slot_id === '_j/1');
    assert.notEqual(slot1.status, 'idle', 'slot _j/1 must NOT recycle to idle on runner_timeout');

    const rB = await h.tools.codex_run.execute({ task: `任务 B ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jB = h.stateJobs.get(rB.job_id);
    assert.match(jB.cwd, /[\\/]_j[\\/]2$/, 'next job must allocate _j/2 and must NOT overwrite _j/1');

    // Sub-case 4b: signal.aborted right as start finishes with unconfirmed cancel -> slot _j/3 must NOT become idle!
    mode = 'aborted';
    const ac = new AbortController();
    const abortedCaller = { ...caller, signal: ac.signal };
    // Abort during start via hook: let's abort immediately after start returns by wrapping signal in a fresh call.
    const ac2 = new AbortController();
    const hAbort = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      stateJobs: h.stateJobs,
      hooks: {
        async onStart({ record, stateJobs }) {
          stateJobs.set(record.job_id, record);
          ac2.abort(new Error('aborted during start'));
          return { job_id: record.job_id, status: 'running' };
        },
        async onCancel() {
          return { status: 'unknown', error_kind: 'bridge_error', error: 'cancel timed out' };
        },
      },
    });
    await assert.rejects(
      hAbort.tools.codex_run.execute({ task: `任务 C ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, { ...caller, signal: ac2.signal }),
    );
    const slotsAfterAbort = JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots;
    const slot3 = Object.values(slotsAfterAbort).find(s => s.slot_id === '_j/3');
    assert.ok(slot3, 'slot _j/3 exists');
    assert.notEqual(slot3.status, 'idle', 'slot _j/3 must NOT recycle to idle when abort cancel is unconfirmed');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Review #6b: perJob=false productPaths must NOT allow original repo path (matches origin/main)', async () => {
  const { base, root } = await makeTempGitRepo('conductor-perjob-r6b-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r6b00001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({
      config: { stateDir, workspaces: [base], plannerReads: 'products', worktree: { repos: [root], maxUntracked: 10, perJob: false } },
    });
    const r = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j = h.stateJobs.get(r.job_id);
    j.status = 'completed'; j.execution_status = 'completed';
    j.files_changed = [{ path: 'src/a.txt', change: 'modified' }];
    j.structured = report();
    await h.tools.codex_status.execute({ job_id: j.job_id }, caller);

    const checkRead = async (filePath) => {
      const call = { ...caller, name: 'read', arguments: { file_path: filePath } };
      const reason = h.guard(call);
      if (reason !== undefined) return reason;
      const res = await h.execute(call, async () => ({ isError: false, value: {}, content: [] }));
      return res?.isError ? res.error.message : undefined;
    };
    // Direct parity check against origin/main productPaths (only conv_wt/src/a.txt + log_dir artifacts, never repo/src/a.txt).
    const expectedMainPaths = [
      normPath(path.join(j.cwd, 'src', 'a.txt')),
      `${j.log_dir}/evidence`,
      ...['prompt.txt', 'args.json', 'last_message.txt', 'result.json', 'reviews.json', 'events.jsonl', 'stderr.log'].map(f => `${j.log_dir}/${f}`),
    ];
    assert.deepEqual(productPaths(j), expectedMainPaths,
      'perJob=false productPaths must match origin/main identically');
    // conv_wt product path is allowed, while original repo path must NOT be allowed when perJob=false (matches origin/main)!
    assert.equal(await checkRead(path.join(j.cwd, 'src', 'a.txt')), undefined, 'conv_wt product path allowed');
    assert.match(String(await checkRead(path.join(root, 'src', 'a.txt')) ?? ''), /原料|只能读取/,
      'perJob=false must NOT extra-allow original repo path (matches origin/main)');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Review #7c & #8b: plugin queueLine locks writable_roots and isolates new ignored directories', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r78-');
  try {
    const { mkdirSync } = await import('node:fs');
    const stateDir = path.join(base, 'state');
    const sharedOut = path.join(base, 'shared_out');
    mkdirSync(sharedOut, { recursive: true });
    const caller = { agent: { id: 'session-r7800001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
    });

    // 7c: Two workspace-write per-job writers with disjoint in-repo scopes but shared writable_roots -> queueLine detects overlap!
    await h.tools.codex_run.execute({
      task: `写入 ${path.join(root, 'src', 'a.txt')} 与外部目录`, acceptance, write: true,
      host_access: false, scope: ['src/a.txt'], writable_roots: [sharedOut],
    }, caller);
    const r2 = await h.tools.codex_run.execute({
      task: `写入 ${path.join(root, 'src', 'b.txt')} 与同一外部目录`, acceptance, write: true,
      host_access: false, scope: ['src/b.txt'], writable_roots: [sharedOut],
    }, caller);
    assert.match(String(r2.next ?? ''), /重叠|排队/, 'plugin writeLockRoots must detect shared writable_roots overlap');

    // 8b: Create a NEW ignored dir `data/` in repo AFTER conv_wt was already created (not in convEntry.links, not in SHARED_IGNORED_DIR_HINTS).
    writeFileSync(path.join(root, '.gitignore'), 'vm\n*.bin\ndata/\n');
    mkdirSync(path.join(root, 'data'), { recursive: true });
    writeFileSync(path.join(root, 'data', 'seed.txt'), 'seed\n');
    const { clearIgnoredCache } = await import('./worktree.mjs');
    clearIgnoredCache(root);

    const rData = await h.tools.codex_run.execute({
      task: `写入 ${path.join(root, 'data', 'out.json')}`, acceptance, write: true,
      scope: ['data/out.json'],
    }, caller);
    const jData = h.stateJobs.get(rData.job_id);
    assert.equal(jData.context.routing.worktree_lock_all, undefined);
    assert.equal(jData.context.routing.worktree_shared_ignored_roots, undefined);
    writeFileSync(path.join(jData.cwd, 'data', 'out.json'), '{}');
    assert.equal(existsSync(path.join(root, 'data', 'out.json')), false);
    assert.equal(existsSync(path.join(jData.cwd, 'data', 'seed.txt')), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Review #9: perJob true->false blocks mergeJobToConv while a write job is running in conv_wt, then auto-merges after it finishes', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r9-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r9000001-0', session: { header: { cwd: root }, log: [] } } };
    const hOn = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
    });

    // 1. A starts in _j/1 while perJob=true.
    const rA = await hOn.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = hOn.stateJobs.get(rA.job_id);
    const convWt = jA.context.routing.worktree_lock_base;
    const convHeadBefore = git(convWt, 'rev-parse', 'HEAD').trim();

    // 2. Switch config to perJob=false and start write job B directly in conv_wt (running, clean disk).
    const hOff = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: false } },
      stateJobs: hOn.stateJobs,
    });
    const rB = await hOff.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jB = hOff.stateJobs.get(rB.job_id);
    assert.equal(jB.cwd, convWt, 'B runs directly in conv_wt under perJob=false');

    // 3. A finishes and commits -> settleJobWorktree(A) must NOT advance conv_wt while B is running!
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-from-slot\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await hOff.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    assert.equal(git(convWt, 'rev-parse', 'HEAD').trim(), convHeadBefore,
      'conv_wt HEAD must NOT change while writer B is running in conv_wt');
    const slots = JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots;
    const slot1 = Object.values(slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'merge_blocked', 'A slot must be marked merge_blocked');

    // 4. Once B finishes cleanly, auto-retry merges A into conv_wt!
    jB.status = 'completed'; jB.execution_status = 'completed'; jB.structured = report();
    await hOff.tools.codex_status.execute({ job_id: jB.job_id }, caller);
    assert.equal(readFileSync(path.join(convWt, 'src', 'a.txt'), 'utf8'), 'A-from-slot\n',
      'after B finishes, blocked merge of A automatically completes into conv_wt');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// The on-disk state production slots (_j/10, _j/51) were stuck in: a verified job committed its deliverable (ahead>0)
// and left in-scope evidence UNTRACKED (the runner stages only delivery.changed), parked at merge_blocked/job_dirty.
// With evidenceCopy the leftover is byte-identical to the runner's own evidence_dir file: the evidence copy the runner's
// anti-fabrication check deliberately refuses to attribute, which reconcile must not commit either.
// wsl reproduces the production result.json shape: the WSL runner records cwd/scope_paths as /mnt/<drive>/…, evidence_dir
// as a Linux path (only evidence_dir_windows is readable from Windows) and worktree_head equal to worktree_commit.
async function reconcileStuckEvidenceSlot({ evidenceCopy = false, unreadableEvidenceDir = false, wsl = false,
  worktreeHead = wsl, prepare, drive } = {}, check) {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-evid-');
  try {
    const { mkdirSync } = await import('node:fs');
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-ev000001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });
    const r1 = await h.tools.codex_run.execute({
      task: `修改 ${path.join(root, 'src', 'a.txt')} 并把证据写到 proof/`,
      acceptance, write: true, scope: ['src/a.txt', 'proof'],
    }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    const jobBranch = j1.context.routing.worktree_branch;
    assert.ok(jobBranch, 'job slot has a job branch');
    git(j1.cwd, 'checkout', '-q', '-B', jobBranch);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'A-done\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'j1 deliverable');
    const commit1 = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    mkdirSync(path.join(j1.cwd, 'proof'), { recursive: true });
    writeFileSync(path.join(j1.cwd, 'proof', 'run.log'), 'evidence line\n'); // untracked, in-scope, never staged
    j1.evidence_dir = path.join(base, 'runner-evidence');
    mkdirSync(j1.evidence_dir, { recursive: true });
    writeFileSync(path.join(j1.evidence_dir, 'run.log'), evidenceCopy ? 'evidence line\n' : 'runner own log\n');
    if (unreadableEvidenceDir) j1.evidence_dir = '/home/runner/.local/state/codex-runner/jobs/PJ-1/evidence'; // WSL-only path
    const slotPath = j1.cwd;
    if (wsl) {
      const toWsl = p => /^[A-Za-z]:[\\/]/.test(p) ? `/mnt/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, '/')}` : p;
      j1.scope_paths = j1.scope_paths.map(toWsl);
      j1.cwd = toWsl(slotPath);
      j1.evidence_dir_windows = j1.evidence_dir;
      j1.evidence_dir = '/home/runner/.local/state/codex-runner/jobs/PJ-1/evidence';
    }
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = commit1;
    if (worktreeHead) j1.worktree_head = commit1;
    j1.files_changed = [{ path: 'src/a.txt' }]; // runner reported only the deliverable, not the evidence
    j1.structured = report();

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const slotKey = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    data.slots[slotKey] = {
      ...data.slots[slotKey],
      status: 'merge_blocked', retained_reason: 'job_dirty', merge_status: 'blocked',
      job_id: j1.job_id, branch: jobBranch, commit: commit1,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));
    const convWt = j1.context.routing.worktree_lock_base;
    const convBefore = git(convWt, 'rev-parse', 'HEAD').trim();
    const reconcile = () => h.tools.codex_worktree.execute({ action: 'status' }, caller); // drives reconcileJobSlots block (C)
    const readSlot = () => Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    const ctx = { git, convWt, convBefore, slotPath, commit1, reconcile, readSlot };
    await prepare?.(ctx);
    if (drive) await drive(ctx);
    else await reconcile();
    check({ ...ctx, after: readSlot() });
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
}

test('worktree-evidence leftover: reconcile auto-commits untracked in-scope evidence on an ahead merge_blocked slot so the blocked job merge completes instead of staying stuck', () =>
  reconcileStuckEvidenceSlot({ evidenceCopy: false }, ({ git, convWt, convBefore, after }) => {
    assert.equal(readFileSync(path.join(convWt, 'src', 'a.txt'), 'utf8'), 'A-done\n', 'deliverable merged into conv');
    assert.equal(existsSync(path.join(convWt, 'proof', 'run.log')), true,
      'leftover in-scope evidence auto-committed and merged into conv (no longer stuck on worktree_dirty)');
    assert.equal(readFileSync(path.join(convWt, 'proof', 'run.log'), 'utf8'), 'evidence line\n');
    assert.notEqual(git(convWt, 'rev-parse', 'HEAD').trim(), convBefore, 'conv advanced past the blocked state');
    assert.notEqual(after?.status, 'merge_blocked', 'slot must not remain stuck at merge_blocked after reconcile');
  }));

test('worktree-evidence leftover: a leftover byte-identical to the runner evidence_dir copy is never auto-committed and the slot stays merge_blocked', () =>
  reconcileStuckEvidenceSlot({ evidenceCopy: true }, ({ git, convWt, convBefore, after, slotPath, commit1 }) => {
    assert.equal(after?.status, 'merge_blocked', 'evidence-copy leftover keeps the slot blocked for a human');
    assert.equal(git(slotPath, 'rev-parse', 'HEAD').trim(), commit1, 'no auto-commit on the job branch');
    assert.match(git(slotPath, 'status', '--porcelain'), /\?\? proof\//, 'evidence copy stays untracked');
    assert.equal(git(convWt, 'rev-parse', 'HEAD').trim(), convBefore, 'conv untouched');
    assert.equal(existsSync(path.join(convWt, 'proof', 'run.log')), false, 'evidence copy never reaches conv');
  }));

test('worktree-evidence leftover: an evidence_dir that cannot be read from this host fails closed and the slot stays merge_blocked', () =>
  reconcileStuckEvidenceSlot({ evidenceCopy: false, unreadableEvidenceDir: true }, ({ git, convWt, convBefore, after, slotPath, commit1 }) => {
    assert.equal(after?.status, 'merge_blocked', 'unverifiable evidence_dir keeps the slot blocked for a human');
    assert.equal(git(slotPath, 'rev-parse', 'HEAD').trim(), commit1, 'no auto-commit on the job branch');
    assert.equal(git(convWt, 'rev-parse', 'HEAD').trim(), convBefore, 'conv untouched');
  }));

test('worktree-evidence review A: an untracked nested git repo in scope is never auto-committed as a gitlink', () =>
  reconcileStuckEvidenceSlot({
    prepare: ({ git, slotPath }) => {
      const nested = path.join(slotPath, 'proof', 'nested');
      mkdirSync(nested, { recursive: true });
      git(nested, 'init', '-q');
      writeFileSync(path.join(nested, 'x.txt'), 'nested\n');
      git(nested, 'add', '-A'); git(nested, 'commit', '-q', '-m', 'nested'); // a repo with a HEAD is what git add links
      assert.match(git(slotPath, 'status', '--porcelain', '--untracked-files=all'), /\?\? proof\/nested\/$/m);
    },
  }, ({ git, convWt, convBefore, after, slotPath, commit1 }) => {
    assert.equal(after?.status, 'merge_blocked', 'nested repo keeps the slot blocked for a human');
    assert.equal(git(slotPath, 'rev-parse', 'HEAD').trim(), commit1, 'no auto-commit on the job branch');
    assert.equal(git(convWt, 'rev-parse', 'HEAD').trim(), convBefore, 'conv untouched');
    assert.equal(git(convWt, 'ls-tree', '-r', 'HEAD', '--', 'proof/nested').trim(), '', 'no gitlink reached conv');
  }));

test('worktree-evidence review B: production WSL-shaped cwd/scope_paths/evidence_dir and worktree_head still auto-commit, merge and recycle', () =>
  reconcileStuckEvidenceSlot({ wsl: true }, ({ git, convWt, convBefore, after }) => {
    assert.equal(readFileSync(path.join(convWt, 'src', 'a.txt'), 'utf8'), 'A-done\n', 'deliverable merged into conv');
    assert.equal(readFileSync(path.join(convWt, 'proof', 'run.log'), 'utf8'), 'evidence line\n', 'evidence merged into conv');
    assert.notEqual(git(convWt, 'rev-parse', 'HEAD').trim(), convBefore, 'conv advanced');
    assert.equal(after?.status, 'idle', `slot recycled to idle, got ${JSON.stringify({ status: after?.status, reason: after?.retained_reason })}`);
  }));

test('worktree-evidence review C: an extra commit after the runner commit is not swept in under this job', () => {
  let extra;
  return reconcileStuckEvidenceSlot({
    prepare: ({ git, slotPath }) => {
      writeFileSync(path.join(slotPath, 'src', 'a.txt'), 'other flow\n');
      git(slotPath, 'commit', '-q', '-am', 'commit made outside the runner');
      extra = git(slotPath, 'rev-parse', 'HEAD').trim();
    },
  }, ({ git, convWt, convBefore, after, slotPath }) => {
    assert.equal(after?.status, 'merge_blocked', 'slot whose tip is not worktree_commit stays blocked for a human');
    assert.equal(git(slotPath, 'rev-parse', 'HEAD').trim(), extra, 'no auto-commit on top of the foreign commit');
    assert.equal(git(convWt, 'rev-parse', 'HEAD').trim(), convBefore, 'conv untouched');
  });
});

test('worktree-evidence review D: a transient block on the retry after the auto-commit clears on a later reconcile instead of sticking on commit_mismatch', () =>
  reconcileStuckEvidenceSlot({
    worktreeHead: true,
    drive: async ({ convWt, reconcile, readSlot }) => {
      const stray = path.join(convWt, 'stray-user-note.txt');
      writeFileSync(stray, 'user scratch\n');
      await reconcile(); // round 1: auto-commit succeeds, the retry hits conv_dirty
      assert.equal(readSlot().status, 'merge_blocked');
      rmSync(stray);
      await reconcile();
      await reconcile();
    },
  }, ({ git, convWt, after }) => {
    assert.equal(readFileSync(path.join(convWt, 'src', 'a.txt'), 'utf8'), 'A-done\n', 'deliverable merged after conv cleared');
    assert.equal(readFileSync(path.join(convWt, 'proof', 'run.log'), 'utf8'), 'evidence line\n', 'evidence merged after conv cleared');
    assert.equal(after?.status, 'idle', `slot recycled to idle, got ${JSON.stringify({ status: after?.status, reason: after?.retained_reason })}`);
  }));

test('Review #10b/c: verify fast-path skips in_use slot and slot writes never wipe concurrent verify_job_ids', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r10-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r1000001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
    });

    // 1. A finishes & merges on commitA -> _j/1 recycles idle at commitA.
    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-commit\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    const commitA = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = commitA;
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // 2. B borrows _j/1 (starts from conv HEAD == commitA, clean so far, status === 'in_use').
    const rB = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jB = h.stateJobs.get(rB.job_id);
    assert.equal(jB.cwd, jA.cwd, 'B took _j/1');
    assert.equal(git(jB.cwd, 'rev-parse', 'HEAD').trim(), commitA, 'B HEAD equals commitA and is clean');

    // 3. codex_verify(A) must NOT run inside B's in_use _j/1!
    const vA = await h.tools.codex_verify.execute({ job_id: jA.job_id, wait_seconds: 0 }, caller);
    const vjA = h.stateJobs.get(vA.job_id);
    assert.notEqual(vjA.cwd, jB.cwd, 'codex_verify must NOT enter in_use slot _j/1');
    assert.equal(git(vjA.cwd, 'rev-parse', 'HEAD').trim(), commitA);
    const slots = JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots;
    const vSlot = Object.values(slots).find(s => s.path === vjA.cwd);
    assert.equal(vSlot.status, 'verifying');
    assert.ok(vSlot.owner, 'verifying slot must have an explicit owner token');
    assert.ok(vSlot.verify_job_ids.includes(vjA.job_id));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Review #11: codex_continue falling back to conv_wt must force fresh thread and attach previousRoundBrief', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r11-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r1100001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
    });

    // 1. A completes & merges in _j/1 -> _j/1 recycles.
    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    const convWt = jA.context.routing.worktree_lock_base;
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-r1\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A-r1');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }];
    jA.structured = {
      summary: 'A round 1 summary marker',
      criteria: acceptance.map((c, i) => ({ criterion: c, status: i === 0 ? 'met' : 'not_met', evidence: 'gap' })),
      files_changed: ['src/a.txt'], deviations: [], unresolved: [], blockers: [],
    };
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // 2. Make conv_wt dirty so acquirePerJobSlot returns null and codex_continue(A) falls back to conv_wt!
    writeFileSync(path.join(convWt, 'src', 'b.txt'), 'conv-dirty-triggers-fallback\n');
    const startBefore = h.calls.filter(c => c.argv[0] === 'start').length;
    const rCont = await h.tools.codex_continue.execute({ job_id: jA.job_id, resolution: '补齐第 2 项' }, caller);
    const jCont = h.stateJobs.get(rCont.job_id);
    const startCall = h.calls.filter(c => c.argv[0] === 'start')[startBefore];

    assert.equal(jCont.cwd, convWt, 'continuation fell back to conv_wt');
    assert.equal(option(startCall.argv, '--resume'), undefined,
      'continuation falling back from _j/1 to conv_wt MUST force fresh thread (no --resume)');
    assert.match(jCont.prompt, /上一轮交接/,
      'continuation falling back to conv_wt MUST include previousRoundBrief');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Review #12: recoverJobWorktrees checks runner running list before recycling orphans, and recovers completed in_use slots even when perJob=false', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r12-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r1200001-0', session: { header: { cwd: root }, log: [] } } };
    const h1 = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
    });

    // 1. Start job X in _j/1 (running, clean disk) and job Y in _j/2 (completed, committed, NOT yet settled).
    const rX = await h1.tools.codex_run.execute({ task: `运行中任务 X ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jX = h1.stateJobs.get(rX.job_id);
    const xBranch = jX.context.routing.worktree_branch;

    const rY = await h1.tools.codex_run.execute({ task: `已完成任务 Y ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jY = h1.stateJobs.get(rY.job_id);
    const convWt = jY.context.routing.worktree_lock_base;
    writeFileSync(path.join(jY.cwd, 'src', 'b.txt'), 'Y-committed-before-crash\n');
    git(jY.cwd, 'add', '-A'); git(jY.cwd, 'commit', '-q', '-m', 'Y');
    jY.status = 'completed'; jY.execution_status = 'completed';
    jY.worktree_commit = git(jY.cwd, 'rev-parse', 'HEAD').trim();
    jY.files_changed = [{ path: 'src/b.txt' }]; jY.structured = report();

    // Simulate crash losing _j/1 from job-worktrees.json (making _j/1 an orphan while X is STILL running in runner!).
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    for (const key of Object.keys(data.slots)) {
      if (data.slots[key].slot_id === '_j/1') delete data.slots[key];
    }
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    const waitUntil = async (fn, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    };

    // 2a. Restart plugin with perJob: true -> startup recovery MUST check runner running list and NOT recycle orphan _j/1 or delete X's branch!
    perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      stateJobs: h1.stateJobs,
    });
    await waitUntil(() => {
      try {
        const s = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots);
        return s.some(x => x.slot_id === '_j/1') && readFileSync(path.join(convWt, 'src', 'b.txt'), 'utf8') === 'Y-committed-before-crash\n';
      } catch { return false; }
    });

    const branchCheck = git(root, 'branch', '--list', xBranch).trim();
    assert.ok(branchCheck.includes(xBranch), `running orphan X branch ${xBranch} must NOT be deleted on recovery`);
    const slotsAfter = JSON.parse(readFileSync(slotFile, 'utf8')).slots;
    const recovered1 = Object.values(slotsAfter).find(s => s.slot_id === '_j/1');
    assert.equal(recovered1?.status, 'in_use', 'running orphan _j/1 must be recorded as in_use, NOT idle');
    assert.equal(readFileSync(path.join(convWt, 'src', 'b.txt'), 'utf8'), 'Y-committed-before-crash\n',
      'completed in_use slot Y must be settled and merged on startup recovery');

    // 2b. Also verify recovery runs when perJob: false for an in-flight completed slot!
    const hOn2 = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      stateJobs: h1.stateJobs,
    });
    const rZ = await hOn2.tools.codex_run.execute({ task: `已完成任务 Z ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jZ = hOn2.stateJobs.get(rZ.job_id);
    writeFileSync(path.join(jZ.cwd, 'src', 'b.txt'), 'Z-committed-before-perjob-off\n');
    git(jZ.cwd, 'add', '-A'); git(jZ.cwd, 'commit', '-q', '-m', 'Z');
    jZ.status = 'completed'; jZ.execution_status = 'completed';
    jZ.worktree_commit = git(jZ.cwd, 'rev-parse', 'HEAD').trim();
    jZ.files_changed = [{ path: 'src/b.txt' }]; jZ.structured = report();
    perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: false } },
      stateJobs: hOn2.stateJobs,
    });
    await waitUntil(() => {
      try {
        const s = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots);
        const zSlot = s.find(x => x.path === jZ.cwd);
        return zSlot?.status === 'idle' && readFileSync(path.join(convWt, 'src', 'b.txt'), 'utf8') === 'Z-committed-before-perjob-off\n';
      } catch { return false; }
    });
    assert.equal(readFileSync(path.join(convWt, 'src', 'b.txt'), 'utf8'), 'Z-committed-before-perjob-off\n',
      'startup recovery must still run and settle completed slots when perJob=false');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

// ============================================================================
// PR #182 Round-2 Review Regression Tests (Items 1-7)
// ============================================================================

async function waitUntilCond(fn, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
}

test('R2 #1: startup recovery must NOT race with first dispatch and recycle/delete A branch', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-1-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r2010001-0', session: { header: { cwd: root }, log: [] } } };
    let releaseRecoveryList;
    let recoveryListEntered;
    const recoveryListEnteredPromise = new Promise(resolve => { recoveryListEntered = resolve; });
    const recoveryListReleasePromise = new Promise(resolve => { releaseRecoveryList = resolve; });
    let interceptedRecoveryList = false;

    let releaseAStart;
    let aStartEntered;
    const aStartEnteredPromise = new Promise(resolve => { aStartEntered = resolve; });
    const aStartReleasePromise = new Promise(resolve => { releaseAStart = resolve; });
    let pauseFirstStart = true;

    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        async onList({ argv }) {
          if (!interceptedRecoveryList && option(argv, '--status') === 'running') {
            interceptedRecoveryList = true;
            recoveryListEntered();
            await recoveryListReleasePromise;
            // Empty running list: A has not been written into runner yet!
            return { jobs: [], total: 0, offset: 0, limit: 500, next_offset: null };
          }
        },
        async onStart({ record, stateJobs }) {
          if (pauseFirstStart) {
            pauseFirstStart = false;
            aStartEntered(record);
            await aStartReleasePromise;
            stateJobs.set(record.job_id, record);
            return { job_id: record.job_id, status: 'running' };
          }
        },
      },
    });

    // 1. Startup recovery is waiting on conductor.list(running) outside repo lock.
    await recoveryListEnteredPromise;

    // 2. Write job A borrows _j/1 (status=in_use, job_id=null) and pauses inside conductor.start.
    const aPromise = h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const aRecord = await aStartEnteredPromise;
    const aBranch = aRecord.context.routing.worktree_branch;

    // 3. Release startup recovery's empty running list and give recovery time to enter lock and scan.
    releaseRecoveryList();
    await new Promise(resolve => setTimeout(resolve, 400));

    // Assert: recovery MUST have skipped _j/1 (A's branch intact, slot still in_use, NOT idle!).
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const slotBeforeAReturn = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slotBeforeAReturn?.status, 'in_use', 'startup recovery must NOT reset active dispatching slot _j/1 to idle');
    assert.ok(git(root, 'branch', '--list', aBranch).includes(aBranch), `A branch ${aBranch} must NOT be deleted by startup recovery`);

    // 4. A finishes starting, then B dispatches -> B must get _j/2, NOT collide on _j/1!
    releaseAStart();
    await aPromise;
    const rB = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jB = h.stateJobs.get(rB.job_id);
    assert.notEqual(jB.cwd, aRecord.cwd, 'B must NOT reuse slot _j/1 owned by running A');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #2a: verifying slot recovers after plugin restart once verify job completes', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-2a-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r202a001-0', session: { header: { cwd: root }, log: [] } } };
    const h1 = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const rA = await h1.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h1.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-v2a\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await h1.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    const vRes = await h1.tools.codex_verify.execute({ job_id: jA.job_id, wait_seconds: 0 }, caller);
    const jV = h1.stateJobs.get(vRes.job_id);
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    assert.equal(Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots)[0].status, 'verifying');

    // Restart while V is still running -> slot stays verifying.
    perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } }, stateJobs: h1.stateJobs });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots)[0].status, 'verifying', 'running verify slot stays verifying across restart');

    // V completes, then plugin restarts (missed settle) -> startup reconcile must release verifying slot to idle!
    jV.status = 'completed'; jV.execution_status = 'completed'; jV.structured = report();
    perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } }, stateJobs: h1.stateJobs });
    const recovered = await waitUntilCond(() => {
      try {
        const s = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(x => x.slot_id === '_j/1');
        return s?.status === 'idle';
      } catch { return false; }
    }, 5_000);
    assert.ok(recovered, 'verifying slot must recover to idle after plugin restart once verify job is terminal');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #2b: verify start returning runner_timeout / no job_id keeps slot occupied then reconciles (both started and not-started)', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-2b-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r202b001-0', session: { header: { cwd: root }, log: [] } } };
    let verifyStartMode = 'timeout_not_started';
    let hiddenVerifyJob = null;

    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        async onStart({ record, stateJobs }) {
          if (record.context?.verification_of) {
            if (verifyStartMode === 'timeout_not_started') {
              verifyStartMode = 'normal';
              return { status: 'failed', error_kind: 'runner_timeout', error: 'verify start timed out' };
            }
            if (verifyStartMode === 'timeout_actually_started') {
              verifyStartMode = 'normal';
              hiddenVerifyJob = record;
              stateJobs.set(record.job_id, record);
              return { status: 'failed', error_kind: 'runner_timeout', error: 'verify start timed out after spawn' };
            }
          }
        },
      },
    });

    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-v2b\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');

    // Case 2b-1: runner_timeout without job_id, process did NOT start in runner.
    await h.tools.codex_verify.execute({ job_id: jA.job_id, wait_seconds: 0 }, caller);
    let slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'verifying', 'slot must stay verifying right after unknown verify start');
    assert.ok(slot1.verify_job_ids.some(id => id.startsWith('pending-')), 'pending token present before reconcile');

    // Reconcile via codex_status: runner confirms not started -> clears pending token and recycles to idle!
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);
    slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'idle', 'reconcile must clear unstarted pending verify token and recycle slot to idle');
    assert.deepEqual(slot1.verify_job_ids, []);

    // Case 2b-2: runner_timeout without job_id, process ACTUALLY started in runner!
    verifyStartMode = 'timeout_actually_started';
    await h.tools.codex_verify.execute({ job_id: jA.job_id, wait_seconds: 0 }, caller);
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);
    slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'verifying', 'slot must remain verifying while hidden verify job is still running');
    assert.ok(slot1.verify_job_ids.includes(hiddenVerifyJob.job_id), 'pending token must be replaced by real verify job_id');
    assert.ok(!slot1.verify_job_ids.some(id => id.startsWith('pending-')), 'pending token must be removed once bound to real job_id');

    // Once hidden verify job finishes, next reconcile releases slot to idle!
    hiddenVerifyJob.status = 'completed'; hiddenVerifyJob.execution_status = 'completed'; hiddenVerifyJob.structured = report();
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);
    slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'idle', 'verifying slot must recycle to idle once discovered verify job finishes');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #2c: verify start followed by signal.aborted releases slot on confirmed cancel and reconciles on unconfirmed cancel', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-2c-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r202c001-0', session: { header: { cwd: root }, log: [] } } };
    let ac = null;
    let cancelMode = 'confirmed';
    let lastVerifyJob = null;

    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        async onStart({ record, stateJobs }) {
          if (record.context?.verification_of && ac) {
            lastVerifyJob = record;
            stateJobs.set(record.job_id, record);
            ac.abort(new Error('aborted right after verify start'));
            return { job_id: record.job_id, status: 'running' };
          }
        },
        async onCancel() {
          if (cancelMode === 'confirmed') {
            if (lastVerifyJob) { lastVerifyJob.status = 'cancelled'; lastVerifyJob.execution_status = 'cancelled'; }
            return { status: 'cancelled' };
          }
          return { status: 'unknown', error_kind: 'bridge_error', error: 'cancel timed out' };
        },
      },
    });

    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-v2c\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');

    // Case 2c-1: abort after verify start + cancel confirmed -> slot immediately recycled to idle (NOT stuck in verifying!).
    ac = new AbortController();
    cancelMode = 'confirmed';
    await assert.rejects(h.tools.codex_verify.execute({ job_id: jA.job_id, wait_seconds: 0 }, { ...caller, signal: ac.signal }));
    let slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'idle', 'confirmed cancel on aborted verify must immediately release verify slot to idle');
    assert.deepEqual(slot1.verify_job_ids, []);

    // Case 2c-2: abort after verify start + cancel unconfirmed -> slot stays verifying with real job_id, then reconciles after job ends!
    ac = new AbortController();
    cancelMode = 'unconfirmed';
    await assert.rejects(h.tools.codex_verify.execute({ job_id: jA.job_id, wait_seconds: 0 }, { ...caller, signal: ac.signal }));
    slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'verifying', 'unconfirmed cancel on aborted verify must keep slot verifying');
    assert.ok(slot1.verify_job_ids.includes(lastVerifyJob.job_id), 'verify slot must track real job_id after unconfirmed abort cancel');

    lastVerifyJob.status = 'cancelled'; lastVerifyJob.execution_status = 'cancelled';
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);
    slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'idle', 'reconcile must release verify slot once aborted verify job terminates');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #2d: verify conductor.start throwing error must NOT recycle slot prematurely; reconciles later', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-2d-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r202d001-0', session: { header: { cwd: root }, log: [] } } };
    let throwOnVerifyStart = true;
    let leakedVerifyJob = null;

    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        async onStart({ record, stateJobs }) {
          if (record.context?.verification_of && throwOnVerifyStart) {
            throwOnVerifyStart = false;
            // Process actually started in runner before bridge threw!
            leakedVerifyJob = record;
            stateJobs.set(record.job_id, record);
            throw new Error('bridge pipe closed unexpectedly');
          }
        },
      },
    });

    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-v2d\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    await assert.rejects(h.tools.codex_verify.execute({ job_id: jA.job_id, wait_seconds: 0 }, caller), /bridge pipe closed/);

    // Must NOT be recycled to idle!
    let slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'verifying', 'verify slot must stay verifying when conductor.start throws');

    // Next write job B must NOT borrow _j/1!
    const rB = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jB = h.stateJobs.get(rB.job_id);
    assert.notEqual(jB.cwd, jA.cwd, 'write job B must NOT hijack verifying slot _j/1 after start throw');

    // Once leaked verify job completes, reconcile releases _j/1 to idle!
    leakedVerifyJob.status = 'completed'; leakedVerifyJob.execution_status = 'completed'; leakedVerifyJob.structured = report();
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);
    slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'idle', 'reconcile must release _j/1 once leaked verify job completes');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('271 S3: Gemini local preflight failure releases per-job slot', async (ctx) => {
  const { base, root } = await makeTempGitRepo('conductor-271-');
  ctx.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }));
  const stateDir = path.join(base, 'state');
  const accountPool = path.join(base, 'pool.json');
  writeFileSync(accountPool, '{"accounts":[]}');
  const runner = perJobHarness({ config: { stateDir, workspaces: [base], defaultEngine: 'gemini', gemini: { ...gemini, accountPool },
    worktree: { repos: [root], maxUntracked: 10, perJob: true } } });
  const caller = { agent: { id: 'session-271', session: { header: { cwd: root }, log: [] } } };
  await assert.rejects(runner.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller), /没有可用账号/);
  const { slots } = JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8'));
  assert.equal(Object.values(slots)[0].status, 'idle');
});

test('R2 #3a: start_unconfirmed with job_id=null recovers during runtime and across > 500 paginated jobs', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-3a-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r203a001-0', session: { header: { cwd: root }, log: [] } } };
    let firstStart = true;
    let timedOutJob = null;

    // Seed 505 newer dummy completed jobs so our timed-out job sits on page 2 (> 500 limit)!
    const stateJobs = new Map();
    for (let i = 1; i <= 505; i++) {
      const id = `DUMMY-${i}`;
      stateJobs.set(id, {
        job_id: id, status: 'completed', execution_status: 'completed',
        cwd: base, sandbox: 'read-only', scope: [], scope_paths: [],
        context: { owner: 'other-session', task: 'dummy', acceptance, write: false },
        started_at: 1000 + i, task_options: {}, files_changed: [], write_paths: [],
      });
    }

    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      stateJobs,
      hooks: {
        async onStart({ record }) {
          if (firstStart) {
            firstStart = false;
            timedOutJob = record;
            // Put timedOutJob at the END (beyond offset 500) after it completes!
            return { status: 'failed', error_kind: 'runner_timeout', error: 'start timed out' };
          }
        },
      },
    });

    // 1. Dispatch A -> returns runner_timeout without job_id -> _j/1 is start_unconfirmed, job_id=null.
    await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    let slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'start_unconfirmed');
    assert.equal(slot1.job_id, null);

    // 2. Simulate A actually ran, committed, completed, and sits at index 505 (page 2 of runner list!).
    const convWt = timedOutJob.context.routing.worktree_lock_base;
    writeFileSync(path.join(timedOutJob.cwd, 'src', 'a.txt'), 'A-beyond-500\n');
    git(timedOutJob.cwd, 'add', '-A'); git(timedOutJob.cwd, 'commit', '-q', '-m', 'A-page2');
    timedOutJob.status = 'completed'; timedOutJob.execution_status = 'completed';
    timedOutJob.worktree_commit = git(timedOutJob.cwd, 'rev-parse', 'HEAD').trim();
    timedOutJob.files_changed = [{ path: 'src/a.txt' }]; timedOutJob.structured = report();
    stateJobs.set(timedOutJob.job_id, timedOutJob);

    // 3. Runtime reconcile via codex_worktree(status) (NO restart!) must paginate > 500, settle A, merge to conv_wt, recycle _j/1!
    await h.tools.codex_worktree.execute({ action: 'status' }, caller);
    slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'idle', 'start_unconfirmed job on page 2 (>500) must be settled and recycled during runtime');
    assert.equal(readFileSync(path.join(convWt, 'src', 'a.txt'), 'utf8'), 'A-beyond-500\n', 'commit from page-2 job must be merged into conv_wt');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #3b: retained orphan:runner_unavailable recovers automatically once runner comes back online', async () => {
  const { base, root } = await makeTempGitRepo('conductor-perjob-r2-3b-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r203b001-0', session: { header: { cwd: root }, log: [] } } };
    const h1 = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    // Create a clean _j/1 slot, then remove it from job-worktrees.json to make it an orphan.
    const rA = await h1.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h1.stateJobs.get(rA.job_id);
    jA.status = 'cancelled'; jA.execution_status = 'cancelled';
    await h1.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    writeFileSync(slotFile, JSON.stringify({ slots: {} }, null, 2));

    // Restart while runner is offline -> orphan is saved as retained(orphan:runner_unavailable).
    let runnerOffline = true;
    const h2 = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      stateJobs: h1.stateJobs,
      hooks: {
        async onList() {
          if (runnerOffline) throw new Error('runner unavailable');
        },
      },
    });
    const recordedOffline = await waitUntilCond(() => {
      try {
        const s = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(x => x.slot_id === '_j/1');
        return s?.status === 'retained' && s?.retained_reason === 'orphan:runner_unavailable';
      } catch { return false; }
    }, 5_000);
    assert.ok(recordedOffline, 'orphan must be retained with orphan:runner_unavailable while runner is offline');

    // Runner comes back online -> codex_worktree(status) reconciles and recycles clean orphan to idle!
    runnerOffline = false;
    await h2.tools.codex_worktree.execute({ action: 'status' }, caller);
    const slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1?.status, 'idle', 'orphan:runner_unavailable must recover to idle once runner is online');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #3c: close transient dirty/EBUSY leaving owner:null retained slot recovers on retry and unblocks mergeGate/close', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-3c-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r203c001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    // 1. A completes, merges, reviewed -> _j/1 is idle with owner=null.
    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-close-ok\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    jA.verification_status = 'verified';
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // 2. Simulate transient dirty file in idle _j/1 during first close -> close writes slot back as retained(owner=null).
    const tempDirty = path.join(jA.cwd, 'transient.tmp');
    writeFileSync(tempDirty, 'transient\n');
    const close1 = await h.tools.codex_worktree.execute({ action: 'close' }, caller);
    assert.equal(close1.worktrees[0].status, 'blocked', 'first close blocked by transient dirty idle slot');
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const retainedSlot = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(retainedSlot.status, 'retained');
    assert.equal(retainedSlot.owner, null);

    // 3. Transient file disappears -> second close MUST reclaim clean owner=null retained slot and succeed!
    rmSync(tempDirty, { force: true });
    const close2 = await h.tools.codex_worktree.execute({ action: 'close' }, caller);
    assert.equal(close2.worktrees[0].status, 'closed', `retry close must succeed once owner:null retained slot is clean, got: ${JSON.stringify(close2)}`);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #4b (Windows): 8.3 short path vs long path consistency in hasRunningConvWriter, confirmJobNotStartedInRunner, and legacyRunning', { skip: process.platform !== 'win32' }, async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { realpathSync } = await import('node:fs');
  const toShortPath = (p) => {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TARGET_SHORT_PATH).ShortPath'],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, TARGET_SHORT_PATH: p } },
    ).trim();
    return out;
  };
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-longdirname-r2-4b-');
  try {
    const longBase = realpathSync.native(base);
    const shortBase = toShortPath(longBase);
    const shortRoot = toShortPath(root);
    if (shortRoot.toLowerCase() === realpathSync.native(root).toLowerCase()) {
      t.skip('Windows volume does not have 8.3 short names enabled');
      return;
    }

    const stateDir = path.join(shortBase, 'state');
    const caller = { agent: { id: 'session-r204b001-0', session: { header: { cwd: shortRoot }, log: [] } } };

    // 1. Start job A with perJob=true under shortRoot -> conv_wt and _j/1 are stored with SHORT paths.
    const hOn = perJobHarness({ config: { stateDir, workspaces: [shortBase, longBase], worktree: { repos: [shortRoot], maxUntracked: 10, perJob: true } } });
    const rA = await hOn.tools.codex_run.execute({ task: `编辑 ${path.join(shortRoot, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = hOn.stateJobs.get(rA.job_id);
    const shortConvWt = jA.context.routing.worktree_lock_base;
    const longConvWt = realpathSync.native(shortConvWt);
    assert.notEqual(shortConvWt.toLowerCase(), longConvWt.toLowerCase(), 'conv_wt short vs long path differ');

    // 2. Inject a running legacy writer in conv_wt whose runner-reported cwd is LONG path (realpathSync.native)!
    const legacyWriter = {
      job_id: 'LEGACY-LONG-1', status: 'running', execution_status: 'running',
      cwd: longConvWt, sandbox: 'workspace-write', scope: ['src/b.txt'], scope_paths: [path.join(longConvWt, 'src', 'b.txt')],
      context: { owner: caller.agent.id, task: 'legacy writer', acceptance, write: true },
      started_at: Date.now() / 1000, task_options: {}, files_changed: [], write_paths: [],
    };
    hOn.stateJobs.set(legacyWriter.job_id, legacyWriter);

    // 2a. hasRunningConvWriter: A completes while legacyWriter (LONG cwd) runs in SHORT conv_wt -> MUST block merge!
    const convHeadBefore = git(longConvWt, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-short-long\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await hOn.tools.codex_status.execute({ job_id: jA.job_id }, caller);
    assert.equal(git(longConvWt, 'rev-parse', 'HEAD').trim(), convHeadBefore,
      'hasRunningConvWriter must match LONG runner cwd against SHORT convPath and block merge');

    // 2b. acquirePerJobSlot legacyRunning: new write job under perJob=true must see LONG legacy writer and stay in conv_wt!
    const rStay = await hOn.tools.codex_run.execute({ task: `编辑 ${path.join(shortRoot, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const jStay = hOn.stateJobs.get(rStay.job_id);
    assert.equal(jStay.context?.routing?.worktree_job_id, undefined,
      'acquirePerJobSlot legacyRunning must detect LONG runner cwd in SHORT conv_wt and fall back to conv_wt');

    // Finish legacy writers so next dispatch allocates a per-job slot.
    legacyWriter.status = 'completed'; legacyWriter.execution_status = 'completed';
    jStay.status = 'completed'; jStay.execution_status = 'completed';
    await hOn.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // 2c. confirmJobNotStartedInRunner: start fails without job_id, while runner actually has a running job with LONG slot cwd!
    let failNoJobId = true;
    const hConfirm = perJobHarness({
      config: { stateDir, workspaces: [shortBase, longBase], worktree: { repos: [shortRoot], maxUntracked: 10, perJob: true } },
      stateJobs: hOn.stateJobs,
      hooks: {
        async onStart({ record, stateJobs }) {
          if (failNoJobId) {
            failNoJobId = false;
            const longSlotCwd = realpathSync.native(record.cwd);
            stateJobs.set('RUNNER-LONG-2', {
              ...record,
              job_id: 'RUNNER-LONG-2',
              cwd: longSlotCwd,
              // Omit worktree_job_id so matching MUST rely on cwd path comparison!
              context: { owner: caller.agent.id, task: 'hidden', acceptance, write: true },
            });
            return { status: 'failed', error_kind: 'worker_start_failed', error: 'no job id returned' };
          }
        },
      },
    });
    await hConfirm.tools.codex_run.execute({ task: `编辑 ${path.join(shortRoot, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const activeSlots = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots);
    assert.ok(activeSlots.some(s => s.status === 'start_unconfirmed'),
      'confirmJobNotStartedInRunner must match LONG runner cwd against SHORT slot.path and keep slot start_unconfirmed');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #5: paginated running list (next_offset) handled in hasRunningConvWriter, confirmJobNotStartedInRunner, legacyRunning, and reconcileJobSlots', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-5-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r2050001-0', session: { header: { cwd: root }, log: [] } } };
    const stateJobs = new Map();

    // Custom paginated list hook: page size = 1 for status=running so target job is ALWAYS on page 2 (offset=1)!
    let pageRunningByOne = false;
    let failNoJobId = false;
    const makeListHook = () => async ({ argv, stateJobs: sj }) => {
      if (pageRunningByOne && option(argv, '--status') === 'running') {
        const rows = [...sj.values()].filter(r => r.status === 'running');
        const offset = Number(option(argv, '--offset') ?? 0);
        const pageSize = 1;
        const sliced = rows.slice(offset, offset + pageSize);
        const nextOffset = offset + sliced.length < rows.length ? offset + sliced.length : null;
        return {
          jobs: sliced.map(r => structuredClone(r)),
          total: rows.length, offset, limit: pageSize, next_offset: nextOffset,
        };
      }
    };

    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      stateJobs,
      hooks: {
        onList: makeListHook(),
        async onStart({ record, stateJobs: sj }) {
          if (failNoJobId) {
            failNoJobId = false;
            // Put a dummy running job BEFORE the real hidden running job so real job is on page 2!
            sj.set('RUN-HIDDEN', { ...record, job_id: 'RUN-HIDDEN' });
            return { status: 'failed', error_kind: 'worker_start_failed', error: 'no job id' };
          }
        },
      },
    });

    // 1. Start A in _j/1.
    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = stateJobs.get(rA.job_id);
    const convWt = jA.context.routing.worktree_lock_base;

    // Add unrelated running job FIRST (page 1) and legacy conv_wt writer SECOND (page 2).
    stateJobs.set('UNRELATED-RUN-1', {
      job_id: 'UNRELATED-RUN-1', status: 'running', execution_status: 'running',
      cwd: base, sandbox: 'read-only', scope: [], scope_paths: [],
      context: { owner: 'other', task: 'unrelated', acceptance, write: false },
      started_at: Date.now() / 1000, task_options: {}, files_changed: [], write_paths: [],
    });
    const convWriter = {
      job_id: 'CONV-WRITER-PAGE2', status: 'running', execution_status: 'running',
      cwd: convWt, sandbox: 'workspace-write', scope: ['src/b.txt'], scope_paths: [path.join(convWt, 'src', 'b.txt')],
      context: { owner: caller.agent.id, task: 'conv writer on page 2', acceptance, write: true },
      started_at: Date.now() / 1000, task_options: {}, files_changed: [], write_paths: [],
    };
    stateJobs.set(convWriter.job_id, convWriter);

    // 5a. hasRunningConvWriter must follow next_offset to page 2 and block merge!
    pageRunningByOne = true;
    const convHeadBefore = git(convWt, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-page2-block\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }]; jA.structured = report();
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);
    assert.equal(git(convWt, 'rev-parse', 'HEAD').trim(), convHeadBefore,
      'hasRunningConvWriter must paginate running list and detect conv_wt writer on page 2');

    // 5c. acquirePerJobSlot legacyRunning must follow next_offset to page 2 and fall back to conv_wt!
    const rLegacy = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    assert.equal(stateJobs.get(rLegacy.job_id).context?.routing?.worktree_job_id, undefined,
      'acquirePerJobSlot legacyRunning must paginate running list and stay on conv_wt');

    // Finish conv writers and let A finish merging.
    convWriter.status = 'completed'; convWriter.execution_status = 'completed';
    stateJobs.get(rLegacy.job_id).status = 'completed'; stateJobs.get(rLegacy.job_id).execution_status = 'completed';
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // 5b. confirmJobNotStartedInRunner must paginate running list (UNRELATED-RUN-1 on page 1, RUN-HIDDEN on page 2) and keep start_unconfirmed!
    failNoJobId = true;
    await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    let slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'start_unconfirmed',
      'confirmJobNotStartedInRunner must paginate running list and NOT recycle slot when job is on page 2');

    // 5d. Startup reconcileJobSlots orphan scan must paginate running list and find RUN-HIDDEN on page 2!
    writeFileSync(slotFile, JSON.stringify({ slots: {} }, null, 2));
    perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      stateJobs,
      hooks: { onList: makeListHook() },
    });
    const orphanFound = await waitUntilCond(() => {
      try {
        const s = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(x => x.slot_id === '_j/1');
        return s?.status === 'in_use' && s?.job_id === 'RUN-HIDDEN';
      } catch { return false; }
    }, 5_000);
    assert.ok(orphanFound, 'reconcileJobSlots orphan scan must paginate running list and detect running job on page 2');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #6: prepareVerifySlot must overwrite stale conv_branch and conv_path from previous conversation', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-6-');
  try {
    const stateDir = path.join(base, 'state');
    const caller1 = { agent: { id: 'session-r206c001-0', session: { header: { cwd: root }, log: [] } } };
    const caller2 = { agent: { id: 'session-r206c002-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    // 1. Conversation 1 runs A1 in _j/1, completes, merges, reviewed -> _j/1 becomes idle with conv1's conv_branch/conv_path.
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller1);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'conv1-edit\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'conv1');
    j1.status = 'completed'; j1.execution_status = 'completed';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    j1.verification_status = 'verified';
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller1);

    // 2. Hold _j/1 idle (make conv2 run in _j/2 by temporarily starting another job? Even simpler: let conv2 run A2 in _j/1?
    // Wait: if conv2 runs A2 in _j/1, acquirePerJobSlot overwrites conv_branch.
    // To trigger prepareVerifySlot reusing conv1's idle _j/1:
    // Hold _j/1 occupied by conv1's second job -> conv2 runs A2 in _j/2 -> conv1's job finishes (_j/1 idle with conv1 metadata!) ->
    // conv2's job finishes & another job takes _j/2 -> codex_verify(A2) borrows idle _j/1 (which has conv1's stale conv_branch/conv_path)!)
    const r1b = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller1);
    const j1b = h.stateJobs.get(r1b.job_id);
    assert.match(j1b.cwd, /[\\/]_j[\\/]1$/);

    const r2 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller2);
    const j2 = h.stateJobs.get(r2.job_id);
    assert.match(j2.cwd, /[\\/]_j[\\/]2$/);
    const conv2Branch = j2.context.routing.worktree_conv_branch;
    const conv2Path = j2.context.routing.worktree_lock_base;

    // Finish j1b (no changes, cancelled -> _j/1 becomes idle with conv1's conv_branch/conv_path!).
    j1b.status = 'cancelled'; j1b.execution_status = 'cancelled';
    await h.tools.codex_status.execute({ job_id: j1b.job_id }, caller1);

    // Finish j2 (commits on conv2) -> _j/2 becomes idle; then occupy _j/2 (or make _j/1 older LRU so verify borrows _j/1).
    writeFileSync(path.join(j2.cwd, 'src', 'a.txt'), 'conv2-edit\n');
    git(j2.cwd, 'add', '-A'); git(j2.cwd, 'commit', '-q', '-m', 'conv2');
    j2.status = 'completed'; j2.execution_status = 'completed';
    j2.worktree_commit = git(j2.cwd, 'rev-parse', 'HEAD').trim();
    j2.files_changed = [{ path: 'src/a.txt' }]; j2.structured = report();
    await h.tools.codex_status.execute({ job_id: j2.job_id }, caller2);

    // Occupy _j/2 with a write job (wait: LRU picks _j/1 first, so let's make _j/2 busy by keeping a dirty file in _j/2? No, simply touch _j/1's updated_at to be older or put another job in _j/2 directly —
    // Actually, let's verify! _j/2 HEAD === j2.worktree_commit, so preferredSlot would pick _j/2 unless _j/2 is not idle!
    // Let's occupy _j/2 by making _j/2 in_use (write job on conv2), wait: if we run a job on conv2 it picks LRU _j/1 first!
    // So let's update _j/2 updated_at to older so conv2's non-overlapping job B2 borrows _j/2, leaving _j/1 idle with conv1 metadata!)
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    for (const s of Object.values(data.slots)) {
      if (s.slot_id === '_j/2') s.updated_at = '2020-01-01T00:00:00.000Z';
    }
    writeFileSync(slotFile, JSON.stringify(data, null, 2));
    const r2b = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller2);
    assert.match(h.stateJobs.get(r2b.job_id).cwd, /[\\/]_j[\\/]2$/, 'B2 occupies _j/2 so _j/1 (with conv1 metadata) is the only idle slot');

    // 3. codex_verify(j2) borrows idle _j/1 (previously owned by conv1)!
    const v2 = await h.tools.codex_verify.execute({ job_id: j2.job_id, wait_seconds: 0 }, caller2);
    assert.match(h.stateJobs.get(v2.job_id).cwd, /[\\/]_j[\\/]1$/, 'verify(j2) borrowed idle _j/1');

    // Assert _j/1 now belongs to conv2 (NOT conv1)!
    const slotsNow = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots);
    const slot1 = slotsNow.find(s => s.slot_id === '_j/1');
    assert.equal(slot1.conv_branch, conv2Branch, 'prepareVerifySlot must overwrite stale conv_branch with routing.worktree_conv_branch');
    assert.equal(slot1.conv_path, conv2Path, 'prepareVerifySlot must overwrite stale conv_path with routing.worktree_lock_base');

    // Assert conv1 merge is NOT falsely blocked by conv2's verifying slot _j/1!
    const merge1 = await h.tools.codex_worktree.execute({ action: 'merge' }, caller1);
    assert.equal(merge1.worktrees[0].status, 'merged', `conv1 merge must NOT be blocked by conv2 verifying _j/1, got: ${JSON.stringify(merge1)}`);

    // Assert conv2 overlapping write to src/a.txt IS blocked by runningVerificationRefusal while _j/1 verifies j2!
    await assert.rejects(
      h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller2),
      /不能边改边核验/,
      'conv2 overlapping write must be refused while _j/1 is verifying j2',
    );
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('R2 #7: codex_continue when parent slot was physically deleted recovers conv_wt via parent.context.routing, borrows new slot, and forces fresh', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r2-7-');
  try {
    const { existsSync } = await import('node:fs');
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r2070001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    // 1. Parent A completes & merges in _j/1 with 1 unmet criterion.
    const rA = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const jA = h.stateJobs.get(rA.job_id);
    writeFileSync(path.join(jA.cwd, 'src', 'a.txt'), 'A-round1\n');
    git(jA.cwd, 'add', '-A'); git(jA.cwd, 'commit', '-q', '-m', 'A');
    jA.status = 'completed'; jA.execution_status = 'completed';
    jA.worktree_commit = git(jA.cwd, 'rev-parse', 'HEAD').trim();
    jA.files_changed = [{ path: 'src/a.txt' }];
    jA.structured = {
      summary: 'A partial round 1',
      criteria: acceptance.map((c, i) => ({ criterion: c, status: i === 0 ? 'met' : 'not_met', evidence: 'gap' })),
      files_changed: ['src/a.txt'], deviations: [], unresolved: [], blockers: [],
    };
    await h.tools.codex_status.execute({ job_id: jA.job_id }, caller);

    // 2. Physically delete _j/1 (simulating shrinkIdlePool removing idle slot) and remove its slot record.
    const { recycleJobWorktree } = await import('./worktree.mjs');
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const slot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    const rem = await recycleJobWorktree({
      repo: slot1.repo, slotPath: slot1.path, convPath: slot1.conv_path,
      convBranch: slot1.conv_branch, jobBranch: slot1.branch, links: slot1.links ?? [], remove: true,
    });
    assert.equal(rem.status, 'removed');
    writeFileSync(slotFile, JSON.stringify({ slots: {} }, null, 2));
    assert.equal(existsSync(jA.cwd), false, 'parent slot _j/1 physically deleted');

    // 3. Call codex_continue(A): MUST recover conv_wt via parent.context.routing, allocate a real slot, and force fresh (no --resume)!
    const startBefore = h.calls.filter(c => c.argv[0] === 'start').length;
    const rCont = await h.tools.codex_continue.execute({ job_id: jA.job_id, resolution: '补齐第 2 项' }, caller);
    const jCont = h.stateJobs.get(rCont.job_id);
    const startCall = h.calls.filter(c => c.argv[0] === 'start')[startBefore];

    assert.equal(existsSync(jCont.cwd), true, 'continued job cwd MUST exist on disk (new slot allocated)');
    assert.ok(jCont.context?.routing?.worktree_job_id, 'continued job must have a new per-job worktree_job_id');
    assert.equal(option(startCall.argv, '--resume'), undefined,
      'continued job after physical deletion of parent slot MUST force fresh (no --resume)');
    assert.match(jCont.prompt, /上一轮交接/, 'continued job must include previousRoundBrief');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('perJob ignored_clash: mergeGate allows conv->main merge when retained slot is already-merged ignored_clash, while still blocking dirty or branchless slots', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-mg-clash-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-mg000001-0', session: { header: { cwd: root }, log: [] } } };
    const unavailableJobId = '20261206-030806-0ed71a';
    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        // Keep reconcileJobSlots from recycling the simulated retained slot so mergeGate itself is directly exercised.
        onStatus({ argv }) {
          if (argv[1] === unavailableJobId) throw new Error('simulated transient status lookup failure');
        },
      },
    });

    // 1. Run a write job, commit, merge to conv, and mark verified.
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'merged-into-conv\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'j1');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // 2. Recreate a real retained(ignored_clash) write slot state: checked out on an existing job branch at merged commit (ahead=0).
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const slotKey = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slotPath = data.slots[slotKey].path;
    const jobBranch = 'job/mg000001/clash001';
    git(slotPath, 'checkout', '-q', '-B', jobBranch, j1.worktree_commit);
    data.slots[slotKey] = {
      ...data.slots[slotKey],
      status: 'retained',
      retained_reason: 'ignored_clash',
      merge_status: 'merged',
      owner: 'j-clash001',
      job_id: unavailableJobId,
      branch: jobBranch,
      commit: j1.worktree_commit,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    // 3. First verify that if the retained slot ALSO has a dirty file, mergeGate STILL blocks.
    writeFileSync(path.join(slotPath, 'src', 'uncommitted.txt'), 'dirty\n');
    const blockedDirty = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.notEqual(blockedDirty.worktrees[0].status, 'merged', 'retained ignored_clash slot with dirty worktree MUST still block mergeGate');
    rmSync(path.join(slotPath, 'src', 'uncommitted.txt'));

    // 4. With clean worktree, live HEAD ancestor of conv, and existing branch with ahead=0, mergeGate MUST NOT block conv->main!
    const merged = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.equal(merged.worktrees[0].status, 'merged', `mergeGate must not block already-merged ignored_clash slot, got: ${JSON.stringify(merged)}`);
    assert.equal(readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'merged-into-conv\n');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('Review190 #4: mergeGate must block retained ignored_clash slot when live HEAD is unmerged C2 even if stale slot.commit is merged C1', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r190-4-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r1900004-0', session: { header: { cwd: root }, log: [] } } };
    const unavailableJobId = '20261206-041000-r19004';
    const h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        onStatus({ argv }) {
          if (argv[1] === unavailableJobId) throw new Error('simulated transient status lookup failure');
        },
      },
    });

    // 1. j1 commits C1 and merges into conv branch.
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'c1-merged\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'C1');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // 2. Make an unmerged commit C2 directly in _j/1 (clean working tree, detached HEAD),
    // while job-worktrees.json still records stale merged commit C1 and branch=null.
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const slotKey = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slotPath = data.slots[slotKey].path;
    writeFileSync(path.join(slotPath, 'src', 'a.txt'), 'c2-unmerged\n');
    git(slotPath, 'add', '-A'); git(slotPath, 'commit', '-q', '-m', 'C2 unmerged');
    data.slots[slotKey] = {
      ...data.slots[slotKey],
      status: 'retained',
      retained_reason: 'ignored_clash',
      merge_status: 'merged',
      owner: 'j-stale004',
      job_id: unavailableJobId,
      commit: j1.worktree_commit, // stale merged C1
      branch: null,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    // 3. mergeGate MUST block conv->main because live HEAD is unmerged C2 (and branch is missing).
    const blocked = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.notEqual(blocked.worktrees[0].status, 'merged',
      `mergeGate MUST block unmerged live HEAD C2 despite stale merged slot.commit C1, got: ${JSON.stringify(blocked)}`);
    assert.equal(readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'line1\nline2\n', 'main must remain untouched');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('Review190 #1: failed/cancelled slot or verify slot modifying ignored file must leave repo unchanged and retain slot on recycle', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-r190-1-');
  try {
    const { renameSync } = await import('node:fs');
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, 'src', 'blob.bin'), 'repo-original\n');
    const caller = { agent: { id: 'session-r1900001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'blob.bin.tmp'), 'CORRUPTED-BY-CANCELLED-JOB\n');
    renameSync(path.join(j1.cwd, 'src', 'blob.bin.tmp'), path.join(j1.cwd, 'src', 'blob.bin'));

    j1.status = 'cancelled'; j1.execution_status = 'cancelled';
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // Repo file MUST remain untouched, and slot MUST stay retained(ignored_clash) without overwriting or saving .job-*.
    assert.equal(readFileSync(path.join(root, 'src', 'blob.bin'), 'utf8'), 'repo-original\n',
      'cancelled slot must NEVER overwrite original repo ignored file');
    const slots = Object.values(JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots);
    const slot1 = slots.find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'retained', `slot must stay retained on real ignored_clash, got: ${JSON.stringify(slot1)}`);
    assert.equal(slot1.retained_reason, 'ignored_clash');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('junction-tracked-overlap #4: isIgnoredClashOnlySlot allows clean detached verify slot at borrowed/ancestor HEAD, blocks modified/dirty/running verify slot, and writes conflict files to retained_detail', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-vslot-clash-');
  try {
    const { renameSync } = await import('node:fs');
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, 'src', 'blob.bin'), 'repo-original\n');
    const caller = { agent: { id: 'session-vslot001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    // 1. j1 commits C1, merges to conv, and gets verified.
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'c1-conv-edit\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'C1');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    // Create a genuine ignored_clash in _j/1 during recycle so retained_detail gets populated.
    writeFileSync(path.join(j1.cwd, 'src', 'blob.bin.tmp'), 'clashing-copy\n');
    renameSync(path.join(j1.cwd, 'src', 'blob.bin.tmp'), path.join(j1.cwd, 'src', 'blob.bin'));
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const afterSettle = JSON.parse(readFileSync(slotFile, 'utf8'));
    const slotKey = Object.keys(afterSettle.slots).find(k => afterSettle.slots[k].slot_id === '_j/1');
    const slot1 = afterSettle.slots[slotKey];
    assert.equal(slot1.status, 'retained');
    assert.equal(slot1.retained_reason, 'ignored_clash');
    assert.ok(Array.isArray(slot1.retained_detail?.files) && slot1.retained_detail.files.includes('src/blob.bin'),
      `retained_detail must contain conflict files, got: ${JSON.stringify(slot1.retained_detail)}`);

    // 2. Turn _j/1 into a detached verification slot (branch: null, owner: 'v-verify01', clean worktree, no active verifications).
    // Keep the ignored clash file on disk so reconcileJobSlots leaves it retained(ignored_clash) and mergeGate exercises isIgnoredClashOnlySlot directly.
    const slotPath = slot1.path;
    git(slotPath, 'checkout', '-q', '--detach', j1.worktree_commit);
    const writeVerifySlot = (patch) => {
      const cur = JSON.parse(readFileSync(slotFile, 'utf8'));
      cur.slots[slotKey] = {
        ...cur.slots[slotKey],
        status: 'retained',
        retained_reason: 'ignored_clash',
        owner: 'v-verify01',
        worktree_job_id: null,
        job_id: null,
        branch: null,
        commit: j1.worktree_commit,
        verify_job_ids: [],
        ...patch,
      };
      writeFileSync(slotFile, JSON.stringify(cur, null, 2));
    };

    // Case A (cannot pass): dirty working tree -> MUST BLOCK mergeGate.
    writeVerifySlot({});
    writeFileSync(path.join(slotPath, 'src', 'dirty.txt'), 'dirty\n');
    const blockedDirty = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.notEqual(blockedDirty.worktrees[0].status, 'merged', 'dirty detached verify slot must block mergeGate');
    rmSync(path.join(slotPath, 'src', 'dirty.txt'));

    // Case B (cannot pass): active verification still listed -> MUST BLOCK mergeGate.
    writeVerifySlot({ verify_job_ids: ['V-running-1'] });
    const blockedVerifying = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.notEqual(blockedVerifying.worktrees[0].status, 'merged', 'detached verify slot with active verify_job_ids must block mergeGate');

    // Case C (cannot pass): slot wrote a brand-new commit (HEAD !== borrowed commit AND not ancestor of conv) -> MUST BLOCK mergeGate.
    writeVerifySlot({ verify_job_ids: [] });
    writeFileSync(path.join(slotPath, 'src', 'a.txt'), 'stray-verify-commit\n');
    git(slotPath, 'add', '-A'); git(slotPath, 'commit', '-q', '-m', 'stray verify commit');
    const strayCommit = git(slotPath, 'rev-parse', 'HEAD').trim();
    const blockedNewCommit = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.notEqual(blockedNewCommit.worktrees[0].status, 'merged',
      'detached verify slot with a new unmerged commit must block mergeGate');

    // Case D (can pass): detached verify slot at borrowed commit (even if borrowed commit is NOT ancestor of conv, e.g. strayCommit),
    // clean worktree, no active verifications -> MUST ALLOW mergeGate!
    writeVerifySlot({ commit: strayCommit, verify_job_ids: [] });
    const allowedMerged = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.equal(allowedMerged.worktrees[0].status, 'merged',
      `clean detached verify slot at borrowed commit must pass mergeGate, got: ${JSON.stringify(allowedMerged)}`);
    assert.equal(readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'c1-conv-edit\n');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('junction-tracked-overlap #2 (plugin): mergeJobToConv (perJob=true) and mergeConversation (perJob=false) block unexpected_deletions with file list', async () => {
  // Part A: perJob=true -> settleJobWorktree marks slot merge_blocked with unexpected_deletions and file list.
  const envA = await makeTempGitRepo('conductor-perjob-del-a-');
  try {
    mkdirSync(path.join(envA.root, 'keepdir'), { recursive: true });
    writeFileSync(path.join(envA.root, 'keepdir', 'keep.txt'), 'keep\n');
    envA.git(envA.root, 'add', '-A'); envA.git(envA.root, 'commit', '-q', '-m', 'add keepdir');
    const stateDir = path.join(envA.base, 'state');
    const caller = { agent: { id: 'session-delpj001-0', session: { header: { cwd: envA.root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [envA.base], worktree: { repos: [envA.root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(envA.root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'edited\n');
    rmSync(path.join(j1.cwd, 'keepdir', 'keep.txt'));
    envA.git(j1.cwd, 'add', '-A'); envA.git(j1.cwd, 'commit', '-q', '-m', 'delete keepdir outside scope');
    j1.status = 'completed'; j1.execution_status = 'completed';
    j1.worktree_commit = envA.git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();

    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);
    const slots = Object.values(JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots);
    const slot1 = slots.find(s => s.slot_id === '_j/1');
    assert.equal(slot1.status, 'merge_blocked', `expected merge_blocked, got: ${JSON.stringify(slot1)}`);
    assert.equal(slot1.retained_reason, 'unexpected_deletions');
    assert.deepEqual(slot1.conflict_files, ['keepdir/keep.txt']);
  } finally {
    rmSync(envA.base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }

  // Part B: perJob=false -> mergeConversation blocks with unexpected_deletions and file list.
  const envB = await makeTempGitRepo('conductor-conv-del-b-');
  try {
    mkdirSync(path.join(envB.root, 'keepdir'), { recursive: true });
    writeFileSync(path.join(envB.root, 'keepdir', 'keep.txt'), 'keep\n');
    envB.git(envB.root, 'add', '-A'); envB.git(envB.root, 'commit', '-q', '-m', 'add keepdir');
    const stateDir = path.join(envB.base, 'state');
    const caller = { agent: { id: 'session-delcv001-0', session: { header: { cwd: envB.root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [envB.base], worktree: { repos: [envB.root], maxUntracked: 10, perJob: false } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(envB.root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'edited\n');
    rmSync(path.join(j1.cwd, 'keepdir', 'keep.txt'));
    envB.git(j1.cwd, 'add', '-A'); envB.git(j1.cwd, 'commit', '-q', '-m', 'delete keepdir outside scope in conv_wt');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = envB.git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();

    const mergeRes = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.equal(mergeRes.worktrees[0].status, 'blocked', `expected blocked, got: ${JSON.stringify(mergeRes)}`);
    assert.equal(mergeRes.worktrees[0].reason, 'unexpected_deletions');
    assert.deepEqual(mergeRes.worktrees[0].files, ['keepdir/keep.txt']);
    assert.equal(existsSync(path.join(envB.root, 'keepdir', 'keep.txt')), true, 'main repo must keep keepdir/keep.txt');
  } finally {
    rmSync(envB.base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('review195 #2 (ba679ec4 & conv/d70d85ff): mergeConversation checks each deleting commit by leading job_id without historical scope union and rejects root scope', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-r195-ba679ec4-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-d70d85ff-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: false } } });

    // 1. Earlier job PJ-1 in the same conversation has scope: ['T172-work'] and creates 11 files, merged to main.
    const r1 = await h.tools.codex_run.execute({
      task: `创建 ${path.join(root, 'T172-work')} 下 11 个文件`, acceptance, write: true, scope: ['T172-work'],
    }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    mkdirSync(path.join(j1.cwd, 'T172-work'), { recursive: true });
    for (let i = 1; i <= 11; i++) {
      writeFileSync(path.join(j1.cwd, 'T172-work', `f${String(i).padStart(2, '0')}.txt`), `v1-${i}\n`);
    }
    git(j1.cwd, 'add', '-A');
    git(j1.cwd, 'commit', '-q', '-m', `${j1.job_id}: create 11 files in T172-work`);
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'T172-work/f01.txt' }]; j1.structured = report();

    const m1 = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.equal(m1.worktrees[0].status, 'merged', `first merge creating T172-work must succeed, got: ${JSON.stringify(m1)}`);

    // 2. Later job PJ-2 has ROOT scope (exact ba679ec4 shape) and accidentally deletes all 11 T172-work files on conv branch!
    const convPath = j1.cwd;
    const r2 = await h.tools.codex_run.execute({
      task: `检查仓库状态并输出核对报告`, acceptance, write: true, scope: [convPath],
    }, caller);
    const j2 = h.stateJobs.get(r2.job_id);
    for (let i = 1; i <= 11; i++) {
      rmSync(path.join(convPath, 'T172-work', `f${String(i).padStart(2, '0')}.txt`));
    }
    git(convPath, 'add', '-A');
    git(convPath, 'commit', '-q', '-m', `${j2.job_id}: ba679ec4 accidental deletion of 11 files`);
    j2.status = 'completed'; j2.execution_status = 'completed'; j2.verification_status = 'verified';
    j2.worktree_commit = git(convPath, 'rev-parse', 'HEAD').trim();
    j2.files_changed = []; j2.structured = report();

    // mergeConversation MUST NOT borrow PJ-1's historical scope ['T172-work'] and MUST reject PJ-2's root scope!
    const m2 = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.equal(m2.worktrees[0].status, 'blocked', `ba679ec4-shape conv merge MUST be blocked, got: ${JSON.stringify(m2)}`);
    assert.equal(m2.worktrees[0].reason, 'unexpected_deletions');
    assert.equal(m2.worktrees[0].count, 11);
    assert.equal(existsSync(path.join(root, 'T172-work', 'f01.txt')), true, 'main repo must keep all 11 files');

    // 3. Reset conv back to main and test a deleting commit with NO matching job_id -> MUST be blocked.
    git(convPath, 'reset', '--hard', 'HEAD~1');
    rmSync(path.join(convPath, 'T172-work', 'f01.txt'));
    git(convPath, 'add', '-A');
    git(convPath, 'commit', '-q', '-m', 'UNKNOWN-JOB-999: stray deletion without matching job');
    const m3 = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.equal(m3.worktrees[0].status, 'blocked', `deleting commit with unknown job_id must block, got: ${JSON.stringify(m3)}`);
    assert.equal(m3.worktrees[0].reason, 'unexpected_deletions');
    assert.deepEqual(m3.worktrees[0].files, ['T172-work/f01.txt']);

    // 4. Reset conv back to main and test a legitimate deleting commit whose leading job_id has non-root scope ['T172-work'] -> MUST be allowed!
    git(convPath, 'reset', '--hard', 'HEAD~1');
    const r3 = await h.tools.codex_run.execute({
      task: `清理 T172-work/f01.txt`, acceptance, write: true, scope: ['T172-work'],
    }, caller);
    const j3 = h.stateJobs.get(r3.job_id);
    rmSync(path.join(convPath, 'T172-work', 'f01.txt'));
    git(convPath, 'add', '-A');
    git(convPath, 'commit', '-q', '-m', `${j3.job_id}: legitimate cleanup in T172-work`);
    j3.status = 'completed'; j3.execution_status = 'completed'; j3.verification_status = 'verified';
    j3.worktree_commit = git(convPath, 'rev-parse', 'HEAD').trim();
    j3.files_changed = [{ path: 'T172-work/f01.txt' }]; j3.structured = report();
    const m4 = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.ok(['merged', 'nothing'].includes(m4.worktrees[0].status),
      `legitimate deletion covered by its own job_id scope must merge, got: ${JSON.stringify(m4)}`);
    assert.equal(existsSync(path.join(root, 'T172-work', 'f01.txt')), false,
      'main repo must reflect legitimate deletion covered by PJ-3 scope');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

function legacyAsarLinks(root, slot, ...dirs) {
  for (const dir of dirs) {
    const rel = path.join('409-work', dir, 'app.asar');
    linkSync(path.join(root, rel), path.join(slot, rel));
  }
}

test('perJob broken slot (all hardlinks): reconcileJobSlots cleans missing-.git slot, keeps repo originals & sibling worktree intact, clears merge_health, and unblocks conv->main merge', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-broken-hl-');
  try {
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, '.gitignore'), '*.bin\n*.asar\n');
    mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
    mkdirSync(path.join(root, '409-work', 'gates-before-r2'), { recursive: true });
    writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before-r2', 'config.yaml'), 'tracked: 2\n');
    writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'orig-asar-1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before-r2', 'app.asar'), 'orig-asar-2\n');
    git(root, 'add', '.gitignore', '409-work/gates-before/config.yaml', '409-work/gates-before-r2/config.yaml');
    git(root, 'commit', '-q', '-m', 'ignore asar with tracked siblings');

    const caller = { agent: { id: 'session-br000001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    // 1. Run two write jobs concurrently so _j/1 and _j/2 both exist; complete j1 (verified) and keep j2 running as sibling.
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const r2 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'merged-from-j1\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'j1');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // Complete j2 cleanly too so only _j/1 will be broken while _j/2 stays a healthy idle sibling worktree.
    const j2 = h.stateJobs.get(r2.job_id);
    writeFileSync(path.join(j2.cwd, 'src', 'b.txt'), 'merged-from-j2\n');
    git(j2.cwd, 'add', '-A'); git(j2.cwd, 'commit', '-q', '-m', 'j2');
    j2.status = 'completed'; j2.execution_status = 'completed'; j2.verification_status = 'verified';
    j2.worktree_commit = git(j2.cwd, 'rev-parse', 'HEAD').trim();
    j2.files_changed = [{ path: 'src/b.txt' }]; j2.structured = report();
    await h.tools.codex_status.execute({ job_id: j2.job_id }, caller);

    // 2. Break _j/1 into half-deleted state: remove .git & all tracked files, leaving ONLY hardlinked app.asar files,
    // while .git/worktrees/1 metadata still exists and job-worktrees.json records _j/1 as retained(ignored_clash).
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const k2 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/2');
    const slot1Path = data.slots[k1].path;
    const slot2Path = data.slots[k2].path;
    legacyAsarLinks(root, slot1Path, 'gates-before', 'gates-before-r2');
    const meta1 = path.join(root, '.git', 'worktrees', '1');
    const meta2 = path.join(root, '.git', 'worktrees', '2');
    assert.equal(existsSync(meta1), true);
    assert.equal(existsSync(meta2), true);

    rmSync(path.join(slot1Path, '.git'), { force: true });
    rmSync(path.join(slot1Path, '.gitignore'), { force: true });
    rmSync(path.join(slot1Path, 'src'), { recursive: true, force: true });
    rmSync(path.join(slot1Path, '409-work', 'gates-before', 'config.yaml'), { force: true });
    rmSync(path.join(slot1Path, '409-work', 'gates-before-r2', 'config.yaml'), { force: true });
    assert.equal(lstatSync(path.join(slot1Path, '409-work')).isSymbolicLink(), false, '409-work must be a real dir');
    assert.equal(existsSync(path.join(slot1Path, '.git')), false);
    assert.equal(existsSync(path.join(slot1Path, '409-work', 'gates-before', 'app.asar')), true);
    assert.equal(existsSync(path.join(slot1Path, '409-work', 'gates-before-r2', 'app.asar')), true);

    data.slots[k1] = {
      ...data.slots[k1],
      status: 'retained',
      retained_reason: 'ignored_clash',
      merge_status: 'merged',
      owner: 'j-broken01',
      job_id: j1.job_id,
      branch: null,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    // 3. Trigger reconcileJobSlots via codex_worktree status.
    await h.tools.codex_worktree.execute({ action: 'status' }, caller);

    // _j/1 directory, metadata, job-worktrees record, and merge-health entry must all be cleanly removed.
    assert.equal(existsSync(slot1Path), false, 'broken hardlink-only slot directory must be removed');
    assert.equal(existsSync(meta1), false, 'broken slot .git/worktrees/1 metadata must be removed');
    assert.equal(existsSync(slot2Path), true, 'sibling slot _j/2 directory must stay untouched');
    assert.equal(existsSync(meta2), true, 'sibling slot .git/worktrees/2 metadata must stay untouched');
    assert.equal(readFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'utf8'), 'orig-asar-1\n');
    assert.equal(readFileSync(path.join(root, '409-work', 'gates-before-r2', 'app.asar'), 'utf8'), 'orig-asar-2\n');

    const afterSlots = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots);
    assert.equal(afterSlots.find(s => s.slot_id === '_j/1'), undefined, 'cleaned slot record must be removed');
    assert.ok(afterSlots.find(s => s.slot_id === '_j/2'), 'sibling slot record must remain');

    const healthFile = path.join(stateDir, 'merge-health.json');
    const health = existsSync(healthFile) ? JSON.parse(readFileSync(healthFile, 'utf8')) : { entries: {} };
    assert.equal(Object.values(health.entries).find(e => e.slot_id === '_j/1'), undefined, 'merge-health entry for _j/1 must be cleared');

    // 4. conv->main merge must now succeed unblocked!
    const merged = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
    assert.equal(merged.worktrees[0].status, 'merged', `expected conv->main merged after broken slot cleanup, got: ${JSON.stringify(merged)}`);
    assert.equal(readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'merged-from-j1\n');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('review195 #1 (perJob=false): conversationWorktree restores tracked files after unlinking legacy overlapping junction so next write job sees clean worktree', async () => {
  const { symlinkSync } = await import('node:fs');
  const { base, root, git } = await makeTempGitRepo('conductor-r195-conv-restore-');
  try {
    mkdirSync(path.join(root, 'T172-work'), { recursive: true });
    writeFileSync(path.join(root, 'T172-work', 'a.txt'), 'tracked-a\n');
    writeFileSync(path.join(root, 'T172-work', 'b.txt'), 'tracked-b\n');
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'add T172-work');
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r195conv-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: false } } });

    // Open conv_wt via first write job.
    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    const convPath = j1.cwd;
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.structured = report();

    // Simulate legacy overlapping junction on conv_wt while WORKTREE_HEAD tracks T172-work/{a,b}.txt.
    rmSync(path.join(convPath, 'T172-work'), { recursive: true, force: true });
    symlinkSync(path.join(root, 'T172-work'), path.join(convPath, 'T172-work'), 'junction');
    const gitDir = git(convPath, 'rev-parse', '--absolute-git-dir').trim();
    writeFileSync(path.join(gitDir, 'conversation-links.exclude'), '/T172-work\n/vm\n');

    // Dispatch next write job in perJob=false mode: conversationWorktree must unlink junction AND restore HEAD files with 0 D deletions!
    await h.tools.codex_run.execute({ task: `继续编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    assert.equal(git(convPath, 'status', '--porcelain').trim(), '',
      `conv_wt must have 0 D deletions after refreshing stale junction, got: ${git(convPath, 'status', '--porcelain')}`);
    assert.equal(readFileSync(path.join(convPath, 'T172-work', 'a.txt'), 'utf8'), 'tracked-a\n');
    assert.equal(readFileSync(path.join(convPath, 'T172-work', 'b.txt'), 'utf8'), 'tracked-b\n');

    // Now simulate restore failure (index.lock blocks git checkout HEAD --): must stop reuse and mark conv_wt needs_manual_review!
    rmSync(path.join(convPath, 'T172-work'), { recursive: true, force: true });
    symlinkSync(path.join(root, 'T172-work'), path.join(convPath, 'T172-work'), 'junction');
    writeFileSync(path.join(gitDir, 'conversation-links.exclude'), '/T172-work\n/vm\n');
    const lockFile = path.join(gitDir, 'index.lock');
    writeFileSync(lockFile, 'lock');
    try {
      await assert.rejects(
        h.tools.codex_run.execute({ task: `再次编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller),
        /需要人工处理|恢复被跟踪文件失败/,
      );
      const wtMap = JSON.parse(readFileSync(path.join(stateDir, 'session-worktrees.json'), 'utf8'));
      const entry = Object.values(wtMap).find(e => e?.path === convPath);
      assert.equal(entry?.status, 'needs_manual_review', `conv_wt must be flagged needs_manual_review, got: ${JSON.stringify(entry)}`);
      assert.equal(entry?.manual_review_reason, 'junction_restore_failed');
    } finally {
      rmSync(lockFile, { force: true });
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('perJob broken slot (non-hardlink file): reconcileJobSlots keeps retained, deletes nothing, and writes reason to logs and merge_health', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-perjob-broken-nonhl-');
  try {
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, '.gitignore'), '*.bin\n*.asar\n');
    mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
    mkdirSync(path.join(root, '409-work', 'gates-before-r2'), { recursive: true });
    writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before-r2', 'config.yaml'), 'tracked: 2\n');
    writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'orig-asar-1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before-r2', 'app.asar'), 'orig-asar-2\n');
    git(root, 'add', '.gitignore', '409-work/gates-before/config.yaml', '409-work/gates-before-r2/config.yaml');
    git(root, 'commit', '-q', '-m', 'ignore asar with tracked siblings');

    const caller = { agent: { id: 'session-br000002-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'merged-from-j1\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'j1');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // Break _j/1: remove .git & tracked files; keep gates-before/app.asar as hardlink,
    // but replace gates-before-r2/app.asar with an independent non-hardlinked file (different file ID)!
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slot1Path = data.slots[k1].path;
    const meta1 = path.join(root, '.git', 'worktrees', '1');
    const slotAsar1 = path.join(slot1Path, '409-work', 'gates-before', 'app.asar');
    const slotAsar2 = path.join(slot1Path, '409-work', 'gates-before-r2', 'app.asar');
    legacyAsarLinks(root, slot1Path, 'gates-before', 'gates-before-r2');

    rmSync(path.join(slot1Path, '.git'), { force: true });
    rmSync(path.join(slot1Path, '.gitignore'), { force: true });
    rmSync(path.join(slot1Path, 'src'), { recursive: true, force: true });
    rmSync(path.join(slot1Path, '409-work', 'gates-before', 'config.yaml'), { force: true });
    rmSync(path.join(slot1Path, '409-work', 'gates-before-r2', 'config.yaml'), { force: true });
    assert.equal(lstatSync(path.join(slot1Path, '409-work')).isSymbolicLink(), false, '409-work must be a real dir');
    rmSync(slotAsar2, { force: true });
    writeFileSync(slotAsar2, 'INDEPENDENT-NON-HARDLINK-CONTENT\n');

    data.slots[k1] = {
      ...data.slots[k1],
      status: 'retained',
      retained_reason: 'ignored_clash',
      merge_status: 'merged',
      owner: 'j-broken02',
      job_id: j1.job_id,
      branch: null,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    // Trigger reconcileJobSlots via codex_worktree status.
    await h.tools.codex_worktree.execute({ action: 'status' }, caller);

    // MUST stay retained and MUST NOT delete a single file, dir, or metadata!
    const afterSlot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(afterSlot1?.status, 'retained', 'slot with non-hardlink file must stay retained');
    assert.equal(afterSlot1?.retained_reason, 'broken_slot_non_hardlink', `expected broken_slot_non_hardlink, got: ${JSON.stringify(afterSlot1)}`);
    assert.equal(existsSync(slotAsar1), true, 'hardlinked app.asar #1 must NOT be deleted when another file is non-hardlink');
    assert.equal(existsSync(slotAsar2), true, 'non-hardlinked app.asar #2 must NOT be deleted');
    assert.equal(readFileSync(slotAsar2, 'utf8'), 'INDEPENDENT-NON-HARDLINK-CONTENT\n');
    assert.equal(existsSync(meta1), true, '.git/worktrees/1 metadata must NOT be deleted');
    assert.equal(readFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'utf8'), 'orig-asar-1\n');
    assert.equal(readFileSync(path.join(root, '409-work', 'gates-before-r2', 'app.asar'), 'utf8'), 'orig-asar-2\n');

    // Logs AND merge-health.json must both explicitly explain the reason and offending file.
    assert.match(h.warnings.join('\n'), /_j\/1.*409-work\/gates-before-r2\/app\.asar|409-work\/gates-before-r2\/app\.asar.*_j\/1/,
      `warnings must record slot and non-hardlink file, got: ${JSON.stringify(h.warnings)}`);
    const health = JSON.parse(readFileSync(path.join(stateDir, 'merge-health.json'), 'utf8'));
    const healthEntry = Object.values(health.entries).find(e => e.slot_id === '_j/1');
    assert.ok(healthEntry, 'merge-health.json must retain entry for _j/1');
    assert.equal(healthEntry.status, 'retained');
    assert.equal(healthEntry.reason, 'broken_slot_non_hardlink');
    assert.ok(healthEntry.files.includes('409-work/gates-before-r2/app.asar'), `merge-health files must include offending file: ${JSON.stringify(healthEntry)}`);
    assert.match(healthEntry.message, /硬链接|409-work\/gates-before-r2\/app\.asar/);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('self_blocked gate #3: conversationWorktree rewrites acceptance paths and rejects main-repo git write commands', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, realpathSync } = await import('node:fs');
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-selfblocked-wt-')));
  const root = path.join(base, 'repo');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'a.txt'), 'one\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  try {
    const config = { workspaces: [base], closeoutGuard: false, worktree: { repos: [root], maxUntracked: 10 } };
    const as = id => ({ agent: { id, session: { header: { cwd: root }, log: [] } } });
    const wt = path.join(base, 'conversation-worktrees', 'repo', '0f0f0f0f');

    // 1) acceptance paths must be rewritten via relocateText identically to task
    const h1 = harness({ config });
    const targetFile = path.join(root, 'src', 'a.txt');
    const wtTargetFile = path.join(wt, 'src', 'a.txt');
    await h1.tools.codex_run.execute({
      task: `更新 ${targetFile} 并记录变更`,
      acceptance: [`确认 ${targetFile} 已更新且包含新内容`],
      write: true,
      scope: ['src'],
    }, as('session-0f0f0f0f-1'));
    assert.deepEqual(h1.payload().context.acceptance, [`确认 ${wtTargetFile} 已更新且包含新内容`]);
    assert.ok(!h1.payload().context.acceptance[0].includes(targetFile));

    // 2) write=true with git write commands targeting main repo in task OR acceptance must be rejected before starting Codex
    const forwardRoot = root.replace(/\\/g, '/');
    for (const bad of [
      { task: `执行 git -C ${forwardRoot} merge --ff-only conv/0f0f0f0f 合回主仓`, acceptance: ['合并完成'] },
      { task: `执行 git -C "${root}" checkout main 并更新`, acceptance: ['切换完成'] },
      { task: '同步当前工作区并核实主仓分支状态', acceptance: [`已执行 git -C ${forwardRoot} reset --hard HEAD`] },
      { task: `执行 git -C ${forwardRoot} commit -m "sync"`, acceptance: ['提交完成'], cwd: wt },
      { task: `执行 git -C ${forwardRoot} cherry-pick HEAD`, acceptance: ['摘取完成'] },
      { task: `执行 git -C ${forwardRoot} rebase main`, acceptance: ['变基完成'] },
      { task: `执行 git -C ${forwardRoot} pull --ff-only`, acceptance: ['拉取完成'] },
    ]) {
      const hBad = harness({ config });
      await assert.rejects(
        hBad.tools.codex_run.execute({ ...bad, write: true, scope: ['src'] }, as('session-0f0f0f0f-1')),
        /worktree 隔离模式.*自动并回.*codex_worktree.*merge/,
      );
      assert.equal(hBad.calls.some(c => c.argv[0] === 'start'), false);
    }

    // 3) Read-only git inspection on main repo (git -C <repo> status/log) or write=false is NOT rejected
    const hInspect = harness({ config });
    await hInspect.tools.codex_run.execute({
      task: `先用 git -C ${forwardRoot} status 检查主仓状态，再更新 ${targetFile}`,
      acceptance: [`确认 ${targetFile} 更新成功`],
      write: true,
      scope: ['src'],
    }, as('session-0f0f0f0f-1'));
    assert.equal(hInspect.calls.some(c => c.argv[0] === 'start'), true);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('narrowing #4 (retained slot with finished job_id but active runner job in slot.path): reconcileJobSlots must not clean broken slot while another runner job is running in slot.path', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-narrow-active-slot-');
  try {
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, '.gitignore'), '*.bin\n*.asar\n');
    mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
    writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'orig-asar-1\n');
    git(root, 'add', '.gitignore', '409-work/gates-before/config.yaml');
    git(root, 'commit', '-q', '-m', 'ignore asar');

    const caller = { agent: { id: 'session-na000001-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'merged-from-j1\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'j1');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slot1Path = data.slots[k1].path;
    legacyAsarLinks(root, slot1Path, 'gates-before');
    rmSync(path.join(slot1Path, '.git'), { force: true });
    rmSync(path.join(slot1Path, '.gitignore'), { force: true });
    rmSync(path.join(slot1Path, 'src'), { recursive: true, force: true });
    rmSync(path.join(slot1Path, '409-work', 'gates-before', 'config.yaml'), { force: true });

    data.slots[k1] = {
      ...data.slots[k1],
      status: 'retained',
      retained_reason: 'ignored_clash',
      merge_status: 'merged',
      owner: 'j-old-finished',
      job_id: j1.job_id,
      branch: null,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    // Another runner job is actively running inside slot1Path while slot.job_id (j1) is already completed!
    h.stateJobs.set('job-active-in-slot', {
      job_id: 'job-active-in-slot',
      status: 'running',
      execution_status: 'running',
      cwd: slot1Path,
      context: { owner: caller.agent.id, worktree_path: slot1Path },
    });

    await h.tools.codex_worktree.execute({ action: 'status' }, caller);

    assert.equal(existsSync(slot1Path), true, 'broken slot directory MUST NOT be cleaned while another runner job is active in slot.path');
    const afterSlots = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots);
    assert.ok(afterSlots.find(s => s.slot_id === '_j/1'), 'slot record MUST remain while another runner job is active in slot.path');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('review199 #5 (healthy retained slot with finished job_id and active runner job in slot.path): reconcileJobSlots must check running jobs BEFORE isDotGitConfirmedMissing and keep slot retained', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-r199-5-active-healthy-');
  try {
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-r19905-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'merged-from-j1\n');
    git(j1.cwd, 'add', '-A'); git(j1.cwd, 'commit', '-q', '-m', 'j1');
    j1.status = 'completed'; j1.execution_status = 'completed'; j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    // Keep .git intact (healthy retained slot), slot.job_id points to finished j1, branch is null,
    // while another runner job is actively running inside slot1Path!
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slot1Path = data.slots[k1].path;
    assert.equal(existsSync(path.join(slot1Path, '.git')), true, '.git must remain intact for this test');
    data.slots[k1] = {
      ...data.slots[k1],
      status: 'retained',
      retained_reason: 'ignored_clash',
      merge_status: 'merged',
      owner: 'j-old-finished',
      job_id: j1.job_id,
      branch: null,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    h.stateJobs.set('job-active-in-healthy-slot', {
      job_id: 'job-active-in-healthy-slot',
      status: 'running',
      execution_status: 'running',
      cwd: slot1Path,
      context: { owner: caller.agent.id, worktree_path: slot1Path },
    });

    await h.tools.codex_worktree.execute({ action: 'status' }, caller);

    const afterSlot1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
    assert.equal(afterSlot1?.status, 'retained', `healthy retained slot with active runner job MUST NOT be recycled to idle, got: ${JSON.stringify(afterSlot1)}`);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('slot-reclaim #4 (_j/1 merge_blocked/job_dirty broken slot): reconcileJobSlots reclaims broken merge_blocked slot with 0-ahead branch and verified content', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-slot-reclaim-j1-');
  try {
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, '.gitignore'), '*.bin\n*.asar\n');
    mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
    writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'orig-asar-j1\n');
    git(root, 'add', '.gitignore', '409-work/gates-before/config.yaml');
    git(root, 'commit', '-q', '-m', 'setup j1 scenario');

    const caller = { agent: { id: 'session-d70d85ff-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    // Simulate a job that finished with 0 commits (jobBranch ahead=0 relative to both main and conv), leaving slot in merge_blocked/job_dirty and .git removed.
    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slot1 = data.slots[k1];
    const jobBranch = slot1.branch;
    assert.ok(jobBranch && jobBranch.startsWith('job/d70d85ff/'), `expected job/d70d85ff/* branch, got ${jobBranch}`);
    assert.equal(git(root, 'rev-list', '--count', `main..${jobBranch}`).trim(), '0');
    assert.equal(git(root, 'rev-list', '--count', `${slot1.conv_branch}..${jobBranch}`).trim(), '0');

    j1.status = 'completed';
    j1.execution_status = 'completed';
    j1.verification_status = 'verified';
    j1.structured = report();

    // Break _j/1: remove .git & leave hardlink app.asar + non-hardlink same-bytes config.yaml.
    legacyAsarLinks(root, slot1.path, 'gates-before');
    rmSync(path.join(slot1.path, '.git'), { force: true });
    rmSync(path.join(slot1.path, '.gitignore'), { force: true });
    rmSync(path.join(slot1.path, 'src'), { recursive: true, force: true });
    const cfgAt = path.join(slot1.path, '409-work', 'gates-before', 'config.yaml');
    rmSync(cfgAt, { force: true });
    writeFileSync(cfgAt, 'tracked: 1\n');

    data.slots[k1] = {
      ...slot1,
      status: 'merge_blocked',
      retained_reason: 'job_dirty',
      branch: null, // mirrors _j/1 in slots-audit-13.json where jw_job_branch is null while .git/worktrees/1/HEAD still points to jobBranch
      job_id: j1.job_id,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    await h.tools.codex_worktree.execute({ action: 'status' }, caller);

    const afterSlots = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots);
    assert.equal(afterSlots.find(s => s.slot_id === '_j/1'), undefined, '_j/1 must be reclaimed and removed from job-worktrees.json');
    assert.equal(existsSync(slot1.path), false, '_j/1 directory must be removed');
    assert.equal(existsSync(path.join(root, '.git', 'worktrees', '1')), false, '_j/1 metadata must be removed');
    const { spawnSync } = await import('node:child_process');
    const branchCheck = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `refs/heads/${jobBranch}`]);
    assert.notEqual(branchCheck.status, 0, '0-ahead job branch should be deleted via git branch -d');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('slot-reclaim #5 (mergeGate broken_slot_remove_failed vs unique file): EBUSY remove failure on content-verified broken slot does not block merge; unique file still blocks merge', async () => {
  const nodeFs = await import('node:fs');
  const nodeFsp = await import('node:fs/promises');
  const wt = await import('./worktree.mjs');
  const { base, root, git } = await makeTempGitRepo('conductor-slot-reclaim-gate-');
  try {
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, '.gitignore'), '*.bin\n*.asar\n');
    mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
    writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'locked-asar-bytes\n');
    git(root, 'add', '.gitignore', '409-work/gates-before/config.yaml');
    git(root, 'commit', '-q', '-m', 'setup mergeGate asar');

    const caller = { agent: { id: 'session-sr000005-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'verified-change-from-j1\n');
    git(j1.cwd, 'add', '-A');
    git(j1.cwd, 'commit', '-q', '-m', 'j1 change');
    j1.status = 'completed';
    j1.execution_status = 'completed';
    j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }];
    j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slot1Path = data.slots[k1].path;
    const lockedAsar = path.join(slot1Path, '409-work', 'gates-before', 'app.asar');
    legacyAsarLinks(root, slot1Path, 'gates-before');

    // Break _j/1: remove .git & src; keep hardlinked app.asar + same-bytes config.yaml + a unique file.
    rmSync(path.join(slot1Path, '.git'), { force: true });
    rmSync(path.join(slot1Path, '.gitignore'), { force: true });
    rmSync(path.join(slot1Path, 'src'), { recursive: true, force: true });
    const cfgAt = path.join(slot1Path, '409-work', 'gates-before', 'config.yaml');
    rmSync(cfgAt, { force: true });
    writeFileSync(cfgAt, 'tracked: 1\n');
    const uniquePath = path.join(slot1Path, 'unique-unsaved.txt');
    writeFileSync(uniquePath, 'user-unique-data\n');

    data.slots[k1] = {
      ...data.slots[k1],
      status: 'retained',
      retained_reason: 'broken_slot_remove_failed',
      merge_status: 'merged',
      owner: 'j-broken-gate',
      job_id: j1.job_id,
      branch: null,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    // Inject fake original-fs whose unlink always throws EBUSY on lockedAsar.
    const ebusyFsp = {
      ...nodeFsp,
      async unlink(p, ...rest) {
        if (path.resolve(p) === path.resolve(lockedAsar)) {
          const err = new Error(`EBUSY: resource busy or locked, unlink '${p}'`);
          err.code = 'EBUSY';
          throw err;
        }
        return nodeFsp.unlink(p, ...rest);
      },
    };
    wt.configureRawFs({ fs: nodeFs, fsp: ebusyFsp, degraded: false, reason: null });
    try {
      // Case A: unique file present -> MUST stay retained(broken_slot_non_hardlink) with first_unique_file recorded AND MUST BLOCK conv->main merge!
      const blocked = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
      assert.notEqual(blocked.worktrees?.[0]?.status, 'merged', `broken slot with unique file MUST block conv->main merge, got: ${JSON.stringify(blocked)}`);
      const slotAfterA = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
      assert.equal(slotAfterA?.retained_reason, 'broken_slot_non_hardlink');
      assert.equal(slotAfterA?.first_unique_file, 'unique-unsaved.txt');
      assert.equal(slotAfterA?.content_verified, false);

      // Case B: remove unique file so only content-verified files remain (locked app.asar fails unlink with EBUSY) ->
      // reconcile updates slot to retained(broken_slot_remove_failed, content_verified=true) AND mergeGate MUST ALLOW conv->main merge!
      rmSync(uniquePath, { force: true });
      const merged = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
      assert.equal(merged.worktrees?.[0]?.status, 'merged', `content-verified broken slot failing with EBUSY must NOT block conv->main merge, got: ${JSON.stringify(merged)}`);
      assert.equal(readFileSync(path.join(root, 'src', 'a.txt'), 'utf8'), 'verified-change-from-j1\n');
      const slotAfterB = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
      assert.equal(slotAfterB?.status, 'retained');
      assert.equal(slotAfterB?.retained_reason, 'broken_slot_remove_failed');
      assert.equal(slotAfterB?.content_verified, true);
      assert.equal(existsSync(lockedAsar), true, 'EBUSY locked app.asar still on disk until DSH restarts');
    } finally {
      wt.configureRawFs(null);
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('slot-reclaim #7 (retained cache & large remove_failed cache): second reconcile skips rescan until mtime or TTL changes, and mergeGate reuses cache for large remove_failed slots', async () => {
  const nodeFs = await import('node:fs');
  const nodeFsp = await import('node:fs/promises');
  const wt = await import('./worktree.mjs');
  const { base, root, git } = await makeTempGitRepo('conductor-slot-reclaim-cache-');
  try {
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, '.gitignore'), '*.bin\n*.asar\n');
    mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
    mkdirSync(path.join(root, 'many'), { recursive: true });
    writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'locked-asar-cache\n');
    const manyCount = wt.BROKEN_SLOT_LIVE_RECHECK_MAX_FILES + 16;
    for (let i = 0; i < manyCount; i++) {
      writeFileSync(path.join(root, 'many', `m-${String(i).padStart(3, '0')}.txt`), `same-${i}\n`);
    }
    git(root, 'add', '.gitignore', '409-work/gates-before/config.yaml', 'many');
    git(root, 'commit', '-q', '-m', 'setup cache test with >64 files');

    const caller = { agent: { id: 'session-sr000007-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'change-for-cache-test\n');
    git(j1.cwd, 'add', '-A');
    git(j1.cwd, 'commit', '-q', '-m', 'j1 cache change');
    j1.status = 'completed';
    j1.execution_status = 'completed';
    j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }];
    j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slot1Path = data.slots[k1].path;
    const lockedAsar = path.join(slot1Path, '409-work', 'gates-before', 'app.asar');
    legacyAsarLinks(root, slot1Path, 'gates-before');

    rmSync(path.join(slot1Path, '.git'), { force: true });
    rmSync(path.join(slot1Path, '.gitignore'), { force: true });
    rmSync(path.join(slot1Path, 'src'), { recursive: true, force: true });
    const uniquePath = path.join(slot1Path, 'unique-kept.txt');
    writeFileSync(uniquePath, 'still-unique\n');

    data.slots[k1] = {
      ...data.slots[k1],
      status: 'retained',
      retained_reason: 'ignored_clash',
      merge_status: 'merged',
      owner: 'j-cache-test',
      job_id: j1.job_id,
      branch: null,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    let slotReaddirCalls = 0;
    let slotOpenCalls = 0;
    const slotPrefix = path.resolve(slot1Path).toLowerCase();
    const insideSlot = (p) => {
      const rp = path.resolve(String(p || '')).toLowerCase();
      return rp === slotPrefix || rp.startsWith(`${slotPrefix}${path.sep}`);
    };
    const spyFs = {
      ...nodeFs,
      readdirSync(p, ...rest) {
        if (insideSlot(p)) slotReaddirCalls++;
        return nodeFs.readdirSync(p, ...rest);
      },
    };
    const spyFsp = {
      ...nodeFsp,
      async readdir(p, ...rest) {
        if (insideSlot(p)) slotReaddirCalls++;
        return nodeFsp.readdir(p, ...rest);
      },
      async open(p, ...rest) {
        if (insideSlot(p)) slotOpenCalls++;
        return nodeFsp.open(p, ...rest);
      },
      async unlink(p, ...rest) {
        if (path.resolve(p) === path.resolve(lockedAsar)) {
          const err = new Error(`EBUSY: resource busy or locked, unlink '${p}'`);
          err.code = 'EBUSY';
          throw err;
        }
        return nodeFsp.unlink(p, ...rest);
      },
    };

    wt.configureRawFs({ fs: spyFs, fsp: spyFsp, degraded: false, reason: null });
    try {
      // 1st reconcile: scans slot, detects unique-kept.txt, saves first_unique_file + content_verified_at + broken_slot_mtime_ms.
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.ok(slotReaddirCalls > 0, 'first reconcile must scan the broken slot');
      const after1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
      assert.equal(after1?.retained_reason, 'broken_slot_non_hardlink');
      assert.equal(after1?.first_unique_file, 'unique-kept.txt');
      assert.ok(Number.isFinite(Date.parse(after1?.content_verified_at || '')), 'must record content_verified_at timestamp');
      assert.ok(Number.isFinite(after1?.broken_slot_mtime_ms), 'must record broken_slot_mtime_ms');

      // 2nd reconcile: cache is fresh & mtime unchanged -> MUST NOT rescan slot!
      slotReaddirCalls = 0;
      slotOpenCalls = 0;
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.equal(slotReaddirCalls, 0, 'second reconcile must skip rescanning retained unique-file slot');
      assert.equal(slotOpenCalls, 0, 'second reconcile must not open files in cached retained slot');

      // Expired TTL (> 6h): must rescan.
      const staleData = JSON.parse(readFileSync(slotFile, 'utf8'));
      staleData.slots[k1].content_verified_at = new Date(Date.now() - wt.BROKEN_SLOT_VERIFY_CACHE_TTL_MS - 60_000).toISOString();
      writeFileSync(slotFile, JSON.stringify(staleData, null, 2));
      slotReaddirCalls = 0;
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.ok(slotReaddirCalls > 0, 'expired verification cache (>6h) must trigger a rescan');

      // Directory mtime changed: must rescan.
      const futureSec = (Date.now() + 10_000) / 1000;
      nodeFs.utimesSync(slot1Path, futureSec, futureSec);
      slotReaddirCalls = 0;
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.ok(slotReaddirCalls > 0, 'changed slot directory mtime must invalidate cache and trigger rescan');

      // Now remove unique file so slot has >64 verified files + 1 EBUSY-locked app.asar:
      // reconcile verifies all files once, skips the locked app.asar while deleting the remaining unlocked files
      // (recording verified_file_count = 1 remaining locked file), and mergeGate live-verifies the <=64 remaining
      // entries (without re-opening the deleted many/ files) and allows conv->main merge!
      rmSync(uniquePath, { force: true });
      slotOpenCalls = 0;
      const merged = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
      assert.equal(merged.worktrees?.[0]?.status, 'merged', `broken slot reduced to 1 locked verified file must unblock merge after live verification, got: ${JSON.stringify(merged)}`);
      const afterMerge = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
      assert.equal(afterMerge?.retained_reason, 'broken_slot_remove_failed');
      assert.equal(afterMerge?.content_verified, true);
      assert.equal(afterMerge?.verified_file_count, 1, 'verified_file_count must record remaining locked files (1), not pre-delete total');
      assert.equal(existsSync(path.join(slot1Path, 'many')), false, 'unlocked verified files and their empty dir must be cleaned during phase 2');
      assert.equal(existsSync(lockedAsar), true, 'EBUSY locked app.asar remains on disk');
      // Only the single reconcile pass should have opened the many/ files (not a second full pass in mergeGate).
      assert.ok(slotOpenCalls <= manyCount + 2, `mergeGate must not re-open the deleted many/ files twice (got slotOpenCalls=${slotOpenCalls}, manyCount=${manyCount})`);
    } finally {
      wt.configureRawFs(null);
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('review-fix #3 (mergeGate fail-closed >64 & live checks without cache): >64 locked entries block merge despite fresh mtime cache; subdir unique file, mutated same_bytes, unmerged branch, and >64 subdirs all fail-closed', async () => {
  const nodeFs = await import('node:fs');
  const nodeFsp = await import('node:fs/promises');
  const wt = await import('./worktree.mjs');
  const { base, root, git } = await makeTempGitRepo('conductor-rfix3-gate-');
  try {
    const stateDir = path.join(base, 'state');
    writeFileSync(path.join(root, '.gitignore'), '*.bin\n*.asar\n');
    mkdirSync(path.join(root, '409-work', 'gates-before'), { recursive: true });
    mkdirSync(path.join(root, 'many'), { recursive: true });
    writeFileSync(path.join(root, '409-work', 'gates-before', 'config.yaml'), 'tracked: 1\n');
    writeFileSync(path.join(root, '409-work', 'gates-before', 'app.asar'), 'locked-asar-rfix3\n');
    const manyCount = wt.BROKEN_SLOT_LIVE_RECHECK_MAX_FILES + 10;
    for (let i = 0; i < manyCount; i++) {
      writeFileSync(path.join(root, 'many', `m-${String(i).padStart(3, '0')}.txt`), `same-${i}\n`);
    }
    git(root, 'add', '.gitignore', '409-work/gates-before/config.yaml', 'many');
    git(root, 'commit', '-q', '-m', 'setup rfix3 >64 files');

    const caller = { agent: { id: 'session-rfix03-0', session: { header: { cwd: root }, log: [] } } };
    const h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });

    const r1 = await h.tools.codex_run.execute({ task: `编辑 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'change-for-rfix3\n');
    git(j1.cwd, 'add', '-A');
    git(j1.cwd, 'commit', '-q', '-m', 'j1 rfix3 change');
    j1.status = 'completed';
    j1.execution_status = 'completed';
    j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }];
    j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slot1Path = data.slots[k1].path;
    const convBranch = data.slots[k1].conv_branch;
    legacyAsarLinks(root, slot1Path, 'gates-before');

    rmSync(path.join(slot1Path, '.git'), { force: true });
    rmSync(path.join(slot1Path, '.gitignore'), { force: true });
    rmSync(path.join(slot1Path, 'src'), { recursive: true, force: true });

    // Record a fresh root-mtime cache BEFORE mutating a subdirectory (Windows root mtime does not change on subdir writes!).
    const cachedMtimeMs = nodeFs.lstatSync(slot1Path).mtimeMs;
    const freshCacheSlot = {
      ...data.slots[k1],
      status: 'retained',
      retained_reason: 'broken_slot_remove_failed',
      merge_status: 'merged',
      owner: 'j-rfix3',
      job_id: j1.job_id,
      branch: null,
      content_verified: true,
      content_verified_at: new Date().toISOString(),
      broken_slot_mtime_ms: cachedMtimeMs,
      verified_file_count: manyCount + 2,
      first_unique_file: null,
    };
    data.slots[k1] = freshCacheSlot;
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    // Mock unlink so every file in many/ and app.asar fails with EBUSY (so >64 files remain locked).
    const allManyLockedFsp = {
      ...nodeFsp,
      async unlink(p, ...rest) {
        const norm = path.resolve(p).replace(/\\/g, '/').toLowerCase();
        if (norm.includes('/many/') || norm.endsWith('/app.asar') || norm.endsWith('/config.yaml')) {
          const err = new Error(`EBUSY: resource busy or locked, unlink '${p}'`);
          err.code = 'EBUSY';
          throw err;
        }
        return nodeFsp.unlink(p, ...rest);
      },
    };
    wt.configureRawFs({ fs: nodeFs, fsp: allManyLockedFsp, degraded: false, reason: null });
    try {
      // Sub-case A: add a unique file inside many/ (subdir) while root mtime stays identical to cachedMtimeMs!
      const subdirUnique = path.join(slot1Path, 'many', 'secret-unique-in-subdir.txt');
      writeFileSync(subdirUnique, 'brand-new-unique-in-subdir\n');
      assert.equal(nodeFs.lstatSync(slot1Path).mtimeMs, cachedMtimeMs, 'sanity: subdir write on Windows leaves root mtime unchanged');
      const blockedA = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
      assert.notEqual(blockedA.worktrees?.[0]?.status, 'merged', `subdir unique file with unchanged root mtime MUST block merge, got: ${JSON.stringify(blockedA)}`);

      // Sub-case B: remove the subdir unique file; slot still has >64 EBUSY-locked verified files with fresh cache ->
      // mergeGate MUST fail-closed (>64 entries never allowed via cache).
      rmSync(subdirUnique, { force: true });
      const dataB = JSON.parse(readFileSync(slotFile, 'utf8'));
      dataB.slots[k1] = {
        ...dataB.slots[k1],
        status: 'retained',
        retained_reason: 'broken_slot_remove_failed',
        content_verified: true,
        content_verified_at: new Date().toISOString(),
        broken_slot_mtime_ms: nodeFs.lstatSync(slot1Path).mtimeMs,
        verified_file_count: manyCount + 2,
        first_unique_file: null,
      };
      writeFileSync(slotFile, JSON.stringify(dataB, null, 2));
      const blockedB = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
      assert.notEqual(blockedB.worktrees?.[0]?.status, 'merged', `>64 remaining locked entries MUST fail-closed and block merge, got: ${JSON.stringify(blockedB)}`);

      // Sub-case C1: reduce entries to <=64, mutate an ignored main-repo same_bytes file with unchanged root mtime ->
      // live content check MUST block merge!
      rmSync(path.join(slot1Path, 'many'), { recursive: true, force: true });
      writeFileSync(path.join(root, '409-work', 'gates-before', 'same-only.bin'), 'mutated-main-same-bytes\n');
      writeFileSync(path.join(slot1Path, '409-work', 'gates-before', 'same-only.bin'), 'original-slot-same-bytes\n');
      const dataC1 = JSON.parse(readFileSync(slotFile, 'utf8'));
      dataC1.slots[k1] = {
        ...dataC1.slots[k1],
        status: 'retained',
        retained_reason: 'broken_slot_remove_failed',
        branch: null,
        content_verified: true,
        content_verified_at: new Date().toISOString(),
        broken_slot_mtime_ms: nodeFs.lstatSync(slot1Path).mtimeMs,
        verified_file_count: 3,
        first_unique_file: null,
      };
      writeFileSync(slotFile, JSON.stringify(dataC1, null, 2));
      const blockedC1 = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
      assert.notEqual(blockedC1.worktrees?.[0]?.status, 'merged', `mutated main-repo same_bytes file MUST block merge even with fresh cache, got: ${JSON.stringify(blockedC1)}`);
      rmSync(path.join(slot1Path, '409-work', 'gates-before', 'same-only.bin'), { force: true });
      rmSync(path.join(root, '409-work', 'gates-before', 'same-only.bin'), { force: true });

      // Sub-case C2: attach an unmerged branch to slot.branch (root mtime untouched) ->
      // live branch check MUST block merge!
      const unmergedBranch = 'job/rfix03/unmerged-branch';
      git(root, 'checkout', '-q', '-b', unmergedBranch, convBranch);
      writeFileSync(path.join(root, 'src', 'unmerged-rfix3.txt'), 'not-merged-back\n');
      git(root, 'add', 'src/unmerged-rfix3.txt');
      git(root, 'commit', '-q', '-m', 'unmerged slot branch commit');
      git(root, 'checkout', '-q', 'main');
      const dataC = JSON.parse(readFileSync(slotFile, 'utf8'));
      dataC.slots[k1] = {
        ...dataC.slots[k1],
        status: 'retained',
        retained_reason: 'broken_slot_remove_failed',
        branch: unmergedBranch,
        content_verified: true,
        content_verified_at: new Date().toISOString(),
        broken_slot_mtime_ms: nodeFs.lstatSync(slot1Path).mtimeMs,
        verified_file_count: 2,
        first_unique_file: null,
      };
      writeFileSync(slotFile, JSON.stringify(dataC, null, 2));
      const blockedC = await h.tools.codex_worktree.execute({ action: 'merge' }, caller);
      assert.notEqual(blockedC.worktrees?.[0]?.status, 'merged', `unmerged slot branch MUST block merge even with fresh cache, got: ${JSON.stringify(blockedC)}`);

      // Sub-case D: countSlotFilesUpTo is async, counts directories AND files, and stops immediately past maxEntries.
      const dirsOnlyRoot = path.join(base, 'dirs-only-slot');
      mkdirSync(dirsOnlyRoot, { recursive: true });
      for (let i = 0; i < wt.BROKEN_SLOT_LIVE_RECHECK_MAX_FILES + 10; i++) {
        mkdirSync(path.join(dirsOnlyRoot, `d-${String(i).padStart(3, '0')}`));
      }
      const countedDirs = await wt.countSlotFilesUpTo(dirsOnlyRoot, wt.BROKEN_SLOT_LIVE_RECHECK_MAX_FILES, { fsOps: nodeFs, fspOps: nodeFsp });
      assert.equal(countedDirs.ok, true);
      assert.equal(countedDirs.exceeded, true, `>64 empty subdirs must count toward entry limit, got: ${JSON.stringify(countedDirs)}`);
      assert.equal(countedDirs.count, wt.BROKEN_SLOT_LIVE_RECHECK_MAX_FILES + 1, 'bounded counter must stop immediately upon exceeding limit');
    } finally {
      wt.configureRawFs(null);
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('hot-reload dispose stops in-flight reconcileJobSlots from mutating job-worktrees.json', async () => {
  const { base, root } = await makeTempGitRepo('conductor-perjob-dispose-reconcile-');
  const stateDir = path.join(base, 'state');
  const caller = { agent: { id: 'session-88880099-0', session: { header: { cwd: root }, log: [] } } };
  let hSeed;
  let hOld;
  try {
    hSeed = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });
    const r1 = await hSeed.tools.codex_run.execute({ task: `修改 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    hSeed.dispose();

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const before = JSON.parse(readFileSync(slotFile, 'utf8'));
    const slotKey = Object.keys(before.slots)[0];
    assert.equal(before.slots[slotKey].status, 'in_use');
    assert.equal(before.slots[slotKey].job_id, r1.job_id);

    let enteredResolve;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    let releaseResolve;
    const release = new Promise((resolve) => { releaseResolve = resolve; });

    // Start a second instance whose startup reconcileJobSlots pauses mid-flight while querying r1.job_id.
    hOld = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        async onStatus({ argv }) {
          if (argv[1] === r1.job_id) {
            enteredResolve();
            await release;
            return { status: 'failed', error_kind: 'unknown_job', job_id: r1.job_id };
          }
          return undefined;
        },
      },
    });

    await entered;
    // Simulate host hot-reload disposing the old instance before its reconcile resumes.
    hOld.dispose();
    releaseResolve();
    // Wait long enough for any unguarded reconcile pass to finish recycling _j/1 if it did not respect disposed.
    await new Promise((r) => setTimeout(r, 400));

    const after = JSON.parse(readFileSync(slotFile, 'utf8'));
    assert.equal(after.slots[slotKey].status, 'in_use', 'disposed instance reconcileJobSlots must not recycle/overwrite slot');
    assert.equal(after.slots[slotKey].job_id, r1.job_id);
  } finally {
    hSeed?.dispose();
    hOld?.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('suggestion #8: canSkipRetainedUniqueBrokenSlotRescan invalidates cache when first_unique_file size/mtime or main repo HEAD changes', async () => {
  const wt = await import('./worktree.mjs');
  const nodeFs = await import('node:fs');
  const nodeFsp = await import('node:fs/promises');
  const { base, root, git } = await makeTempGitRepo('conductor-suggestion-8-cache-');
  const stateDir = path.join(base, 'state');
  const caller = { agent: { id: 'session-88880008-0', session: { header: { cwd: root }, log: [] } } };
  let h;
  try {
    h = perJobHarness({ config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } } });
    const r1 = await h.tools.codex_run.execute({ task: `修改 ${path.join(root, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
    const j1 = h.stateJobs.get(r1.job_id);
    writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'a-updated\n');
    git(j1.cwd, 'add', 'src/a.txt');
    git(j1.cwd, 'commit', '-q', '-m', `${j1.job_id}: update a`);
    j1.status = 'completed';
    j1.execution_status = 'completed';
    j1.verification_status = 'verified';
    j1.worktree_commit = git(j1.cwd, 'rev-parse', 'HEAD').trim();
    j1.files_changed = [{ path: 'src/a.txt' }];
    j1.structured = report();
    await h.tools.codex_status.execute({ job_id: j1.job_id }, caller);

    const slotFile = path.join(stateDir, 'job-worktrees.json');
    const data = JSON.parse(readFileSync(slotFile, 'utf8'));
    const k1 = Object.keys(data.slots).find(k => data.slots[k].slot_id === '_j/1');
    const slot1Path = data.slots[k1].path;

    rmSync(path.join(slot1Path, '.git'), { force: true });
    rmSync(path.join(slot1Path, '.gitignore'), { force: true });
    rmSync(path.join(slot1Path, 'src'), { recursive: true, force: true });
    rmSync(path.join(slot1Path, 'vm'), { recursive: true, force: true });
    mkdirSync(path.join(slot1Path, 'nested'), { recursive: true });
    const uniquePath = path.join(slot1Path, 'nested', 'only-here.txt');
    writeFileSync(uniquePath, 'unique-v1\n');

    data.slots[k1] = {
      ...data.slots[k1],
      status: 'retained',
      retained_reason: 'ignored_clash',
      merge_status: 'merged',
      owner: 'j-sugg8',
      job_id: j1.job_id,
      branch: null,
    };
    writeFileSync(slotFile, JSON.stringify(data, null, 2));

    let slotReaddirCalls = 0;
    const slotPrefix = path.resolve(slot1Path).toLowerCase();
    const insideSlot = (p) => {
      const rp = path.resolve(String(p || '')).toLowerCase();
      return rp === slotPrefix || rp.startsWith(`${slotPrefix}${path.sep}`);
    };
    const spyFs = {
      ...nodeFs,
      readdirSync(p, ...rest) {
        if (insideSlot(p)) slotReaddirCalls++;
        return nodeFs.readdirSync(p, ...rest);
      },
    };
    const spyFsp = {
      ...nodeFsp,
      async readdir(p, ...rest) {
        if (insideSlot(p)) slotReaddirCalls++;
        return nodeFsp.readdir(p, ...rest);
      },
    };
    wt.configureRawFs({ fs: spyFs, fsp: spyFsp, degraded: false, reason: null });
    try {
      // 1st scan populates cache including first_unique_file size/mtime and main repo HEAD.
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.ok(slotReaddirCalls > 0, 'first scan must traverse broken slot');
      const rec1 = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find(s => s.slot_id === '_j/1');
      assert.equal(rec1?.retained_reason, 'broken_slot_non_hardlink');
      assert.equal(rec1?.first_unique_file, 'nested/only-here.txt');
      assert.equal(rec1?.first_unique_file_size, Buffer.byteLength('unique-v1\n'));
      assert.ok(typeof rec1?.first_unique_file_mtime_ns === 'string' && rec1.first_unique_file_mtime_ns.length > 0);
      assert.equal(rec1?.broken_slot_repo_head, git(root, 'rev-parse', 'HEAD').trim());

      // 2nd scan with nothing changed skips rescan.
      slotReaddirCalls = 0;
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.equal(slotReaddirCalls, 0, 'unchanged unique file and HEAD must hit rescan cache');

      // Sub-case A: modify nested/only-here.txt in-place (root dir mtime stays identical) -> cache MUST invalidate!
      const rootMtimeBefore = nodeFs.lstatSync(slot1Path).mtimeMs;
      writeFileSync(uniquePath, 'unique-v2-longer-content\n');
      assert.equal(nodeFs.lstatSync(slot1Path).mtimeMs, rootMtimeBefore, 'sanity: root mtime unchanged on nested file edit');
      slotReaddirCalls = 0;
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.ok(slotReaddirCalls > 0, 'first_unique_file size/mtime change must invalidate cache even when root mtime is unchanged');

      // Re-verify cache hits again after updating cached size/mtime.
      slotReaddirCalls = 0;
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.equal(slotReaddirCalls, 0, 'fresh updated cache should skip rescan');

      // Sub-case B: advance main repo HEAD by committing the same content as nested/only-here.txt ->
      // cache MUST invalidate on HEAD change, rescan, recognize reachable blob, and clean the slot!
      writeFileSync(path.join(root, 'committed-copy.txt'), 'unique-v2-longer-content\n');
      git(root, 'add', 'committed-copy.txt');
      git(root, 'commit', '-m', 'add reachable blob matching unique file');
      slotReaddirCalls = 0;
      await h.tools.codex_worktree.execute({ action: 'status' }, caller);
      assert.ok(slotReaddirCalls > 0, 'main repo HEAD change must invalidate cache and trigger rescan');
      assert.equal(existsSync(slot1Path), false, 'after HEAD advances with matching blob, rescan must clean broken slot');
    } finally {
      wt.configureRawFs(null);
    }
  } finally {
    h?.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('own cwd in ignored .agents/worktrees/x: codex_continue and absolute-scope codex_run on own files must not set worktree_lock_all', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-own-cwd-agents-');
  let h;
  try {
    const { mkdirSync, realpathSync } = await import('node:fs');
    // Ignore .agents by name so POSIX symlinks match Windows junctions in worktreeStatus (cf. makeTempGitRepo).
    writeFileSync(path.join(root, '.gitignore'), 'vm\n*.bin\n.agents\n');
    git(root, 'add', '.gitignore');
    git(root, 'commit', '-q', '-m', 'ignore .agents');

    const ownWt = path.join(root, '.agents', 'worktrees', 'dsh-4a7562d3-b642');
    const otherWt = path.join(root, '.agents', 'worktrees', 'other-session');
    mkdirSync(path.join(ownWt, 'tools', 'optimization-ledger'), { recursive: true });
    mkdirSync(path.join(ownWt, 'tools', 'ledger-vs-doc'), { recursive: true });
    mkdirSync(path.join(otherWt, 'tools', 'x'), { recursive: true });
    writeFileSync(path.join(ownWt, 'tools', 'optimization-ledger', 'report.md'), 'v1\n');
    const { clearIgnoredCache } = await import('./worktree.mjs');
    clearIgnoredCache(root);

    const stateDir = path.join(base, 'state');
    h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        // Mirror codex_runner.py:6765 which resolves args.cwd via os.path.realpath before saving args.json/result.json.
        onStart({ record }) {
          const realCwd = realpathSync(record.cwd);
          record.cwd = realCwd;
          record.scope_paths = record.scope.map(s => (path.isAbsolute(s) ? realpathSync(s) : path.join(realCwd, s.replace(/[\\/]+$/, ''))));
        },
      },
    });

    const wtCaller = { agent: { id: 'session-4a7562d3-0', session: { header: { cwd: ownWt }, log: [] } } };
    const rParent = await h.tools.codex_run.execute({
      task: '整理 tools/optimization-ledger 报告并核对数据',
      acceptance,
      write: true,
      host_access: true,
      scope: ['tools/optimization-ledger/'],
    }, wtCaller);
    const jParent = h.stateJobs.get(rParent.job_id);
    assert.equal(jParent.context.routing.worktree_lock_all, undefined, 'initial relative-scope run must not lock all');

    // Mark parent completed with not_met criterion and settle via codex_status so codex_continue reworks it
    // carrying resolved absolute scope_paths under .agents/worktrees/dsh-4a7562d3-b642/tools/optimization-ledger.
    jParent.status = 'completed';
    jParent.execution_status = 'completed';
    jParent.files_changed = [{ path: 'tools/optimization-ledger/report.md' }];
    jParent.structured = {
      summary: '初版完成',
      criteria: acceptance.map((c, i) => ({ criterion: c, status: i === 0 ? 'met' : 'not_met', evidence: '报告数字有误' })),
      files_changed: ['tools/optimization-ledger/report.md'],
      deviations: [],
      unresolved: [],
      blockers: [],
    };
    await h.tools.codex_status.execute({ job_id: rParent.job_id }, wtCaller);

    const rCont = await h.tools.codex_continue.execute({
      job_id: rParent.job_id,
      resolution: '按核验意见修正报告中的 3 处数字并更新校验值',
    }, wtCaller);
    assert.notEqual(rCont.job_id, rParent.job_id, `codex_continue must dispatch a new job (got: ${JSON.stringify(rCont)})`);
    const jCont = h.stateJobs.get(rCont.job_id);
    assert.equal(
      jCont.context.routing.worktree_lock_all,
      undefined,
      'codex_continue on own files inside .agents/worktrees/x must NOT set worktree_lock_all',
    );
    assert.equal(
      jCont.context.routing.worktree_shared_ignored_roots,
      undefined,
      'codex_continue on own files inside .agents/worktrees/x must NOT record .agents as shared ignored root',
    );

    // Fresh codex_run with absolute scope inside own cwd must also NOT set worktree_lock_all.
    const rAbs = await h.tools.codex_run.execute({
      task: '更新 tools/ledger-vs-doc 核对表',
      acceptance,
      write: true,
      host_access: true,
      scope: [path.join(ownWt, 'tools', 'ledger-vs-doc')],
    }, wtCaller);
    const jAbs = h.stateJobs.get(rAbs.job_id);
    assert.equal(
      jAbs.context.routing.worktree_lock_all,
      undefined,
      'fresh codex_run with absolute scope inside own cwd under .agents/worktrees/x must NOT set worktree_lock_all',
    );

    const rCross = await h.tools.codex_run.execute({
      task: `修改 ${path.join(otherWt, 'tools', 'x')}`,
      acceptance,
      write: true,
      host_access: true,
      scope: [path.join(otherWt, 'tools', 'x')],
    }, wtCaller);
    const cross = h.stateJobs.get(rCross.job_id);
    assert.equal(cross.context.routing.worktree_lock_all, undefined);
    assert.equal(realpathSync(cross.cwd), path.join(cross.context.routing.worktree_path, path.relative(root, ownWt)));
    writeFileSync(path.join(cross.scope_paths[0], 'local.txt'), 'slot');
    assert.equal(existsSync(path.join(otherWt, 'tools', 'x', 'local.txt')), false);
  } finally {
    h?.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('repo-root cwd with scope pointing into ignored .agents/... keeps writes inside the slot', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-root-agents-lock-');
  let h;
  try {
    const { mkdirSync } = await import('node:fs');
    // Ignore .agents by name so POSIX symlinks match Windows junctions in worktreeStatus (cf. makeTempGitRepo).
    writeFileSync(path.join(root, '.gitignore'), 'vm\n*.bin\n.agents\n');
    git(root, 'add', '.gitignore');
    git(root, 'commit', '-q', '-m', 'ignore .agents');

    const ownWt = path.join(root, '.agents', 'worktrees', 'dsh-4a7562d3-b642');
    mkdirSync(path.join(ownWt, 'tools', 'optimization-ledger'), { recursive: true });
    const { clearIgnoredCache } = await import('./worktree.mjs');
    clearIgnoredCache(root);

    const stateDir = path.join(base, 'state');
    h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
    });

    const rootCaller = { agent: { id: 'session-root0001-0', session: { header: { cwd: root }, log: [] } } };
    const rRootAgents = await h.tools.codex_run.execute({
      task: `修改 ${path.join(root, '.agents', 'worktrees', 'dsh-4a7562d3-b642', 'tools', 'optimization-ledger')}`,
      acceptance,
      write: true,
      host_access: true,
      scope: ['.agents/worktrees/dsh-4a7562d3-b642/tools/optimization-ledger'],
    }, rootCaller);
    const jRootAgents = h.stateJobs.get(rRootAgents.job_id);
    assert.equal(jRootAgents.context.routing.worktree_lock_all, undefined);
    assert.equal(jRootAgents.context.routing.worktree_shared_ignored_roots, undefined);
    const output = path.join(ownWt, 'tools', 'optimization-ledger', 'local.txt');
    writeFileSync(path.join(jRootAgents.cwd, path.relative(root, output)), 'slot');
    assert.equal(existsSync(output), false);
  } finally {
    h?.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('review counterexamples 1a/1b/1c/2 (plugin dispatch): reject source junctions and resolve ignored cwd and .. inside the slot', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-review-ce-');
  let h;
  try {
    const { mkdirSync, realpathSync, symlinkSync } = await import('node:fs');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    writeFileSync(path.join(root, '.gitignore'), 'vm\n*.bin\n.agents\nsub_link\nconv_link\n');
    git(root, 'add', '.gitignore');
    git(root, 'commit', '-q', '-m', 'ignore .agents, sub_link, conv_link');

    const ownWt = path.join(root, '.agents', 'worktrees', 'dsh-4a7562d3-b642');
    const otherWt = path.join(root, '.agents', 'worktrees', 'dsh-other');
    mkdirSync(path.join(ownWt, 'tools', 'a'), { recursive: true });
    mkdirSync(path.join(otherWt, 'tools', 'b'), { recursive: true });
    writeFileSync(path.join(ownWt, 'tools', 'a', 'seed.txt'), 'ok\n');
    // 1a: ignored junction repo/sub_link -> repo/src (tracked directory!)
    const repoSubLink = path.join(root, 'sub_link');
    symlinkSync(path.join(root, 'src'), repoSubLink, linkType);

    const { clearIgnoredCache } = await import('./worktree.mjs');
    clearIgnoredCache(root);

    const stateDir = path.join(base, 'state');
    h = perJobHarness({
      config: { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } },
      hooks: {
        onStart({ record }) {
          const realCwd = realpathSync(record.cwd);
          record.cwd = realCwd;
          record.scope_paths = record.scope.map(s => (path.isAbsolute(s) ? realpathSync(s) : path.resolve(realCwd, s)));
        },
      },
    });

    const agentsRootCaller = { agent: { id: 'session-ce1c0001-0', session: { header: { cwd: path.join(root, '.agents') }, log: [] } } };
    const r1c = await h.tools.codex_run.execute({
      task: '修改 worktrees/dsh-other/tools/b',
      acceptance,
      write: true,
      host_access: true,
      scope: ['worktrees/dsh-other/tools/b'],
    }, agentsRootCaller);
    const job1c = h.stateJobs.get(r1c.job_id);
    assert.equal(job1c.context.routing.worktree_lock_all, undefined);
    writeFileSync(path.join(job1c.scope_paths[0], 'local.txt'), 'slot');
    assert.equal(existsSync(path.join(otherWt, 'tools', 'b', 'local.txt')), false);
    h.stateJobs.get(r1c.job_id).status = 'completed';
    h.stateJobs.get(r1c.job_id).execution_status = 'completed';

    const subLinkCaller = { agent: { id: 'session-ce1a0001-0', session: { header: { cwd: repoSubLink }, log: [] } } };
    await assert.rejects(h.tools.codex_run.execute({
      task: '修改 sub_link 下的 a.txt 文件内容并核对',
      acceptance,
      write: true,
      host_access: true,
      scope: ['a.txt'],
    }, subLinkCaller), /ignored_link_unverified.*sub_link/);

    const ownWtCaller = { agent: { id: 'session-ce020001-0', session: { header: { cwd: ownWt }, log: [] } } };
    const r2 = await h.tools.codex_run.execute({
      task: '修改 ../../../src/a.txt',
      acceptance,
      write: true,
      host_access: true,
      scope: ['../../../src/a.txt'],
    }, ownWtCaller);
    const job2 = h.stateJobs.get(r2.job_id);
    assert.equal(job2.context.routing.worktree_lock_all, undefined);
    assert.equal(job2.scope_paths[0], path.join(job2.context.routing.worktree_path, 'src', 'a.txt'));
    const convPathFor1b = h.stateJobs.get(r2.job_id).context.routing.worktree_lock_base;
    h.stateJobs.get(r2.job_id).status = 'completed';
    h.stateJobs.get(r2.job_id).execution_status = 'completed';

    const repoConvLink = path.join(root, 'conv_link');
    symlinkSync(convPathFor1b, repoConvLink, linkType);
    clearIgnoredCache(root);
    const convLinkCaller = { agent: { id: 'session-ce1b0001-0', session: { header: { cwd: repoConvLink }, log: [] } } };
    await assert.rejects(h.tools.codex_run.execute({
      task: '修改 conv_link 下的 src/a.txt 文件内容并核对',
      acceptance,
      write: true,
      host_access: true,
      scope: ['src/a.txt'],
    }, convLinkCaller), /ignored_link_unverified.*conv_link/);
  } finally {
    h?.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});


test('external scope stays path-locked after switching perJob off for an existing job', async () => {
  const { base, root, git } = await makeTempGitRepo('conductor-external-off-');
  let seed, h;
  try {
    writeFileSync(path.join(root, '.gitignore'), '.agents\nvm\n');
    git(root, 'add', '.gitignore'); git(root, 'commit', '-qm', 'ignore own worktrees');
    const own = path.join(root, '.agents', 'worktrees', 'own');
    mkdirSync(path.join(own, 'src'), { recursive: true });
    const stateDir = path.join(base, 'state');
    const caller = { agent: { id: 'session-extoff01-0', session: { header: { cwd: own }, log: [] } } };
    const config = { stateDir, workspaces: [base], worktree: { repos: [root], maxUntracked: 10, perJob: true } };
    seed = perJobHarness({ config });
    const parent = await seed.tools.codex_run.execute({ task: '更新 src/a.js 和外部报告', acceptance,
      write: true, host_access: true, scope: ['/opt/x/y.md', 'src/a.js'] }, caller);
    const record = seed.stateJobs.get(parent.job_id);
    record.status = 'completed'; record.execution_status = 'completed';
    record.structured = report();
    record.structured.criteria[1].status = 'not_met';
    await seed.tools.codex_status.execute({ job_id: parent.job_id }, caller);
    seed.dispose();
    h = perJobHarness({ config: { ...config, worktree: { ...config.worktree, perJob: false } }, stateJobs: seed.stateJobs });
    const continued = await h.tools.codex_continue.execute({ job_id: parent.job_id, resolution: '继续更新原范围内的文件' }, caller);
    const child = h.stateJobs.get(continued.job_id);
    assert.ok(child && child.job_id !== parent.job_id, JSON.stringify(continued));
    assert.ok(child.scope.includes("/opt/x/y.md"), JSON.stringify(child.scope));
    assert.equal(child.context.routing.worktree_lock_all, undefined);
    assert.equal(child.context.routing.worktree_shared_ignored_roots, undefined);
    record.status = 'completed'; record.execution_status = 'completed';
    const run = scope => h.tools.codex_run.execute({ task: '更新独立范围内的报告', acceptance,
      write: true, host_access: true, scope }, caller);
    await assert.rejects(run(['/opt/x', 'src/b.js']), /父子目录写锁冲突/);
    const overlap = await run(['/opt/x/y.md', 'src/b.js']);
    assert.match(overlap.next, /写锁让这一单排在/);
    const disjoint = await run(['/opt/another/y.md', 'src/c.js']);
    assert.doesNotMatch(disjoint.next, /写锁让这一单排在/);
    assert.equal(h.stateJobs.get(disjoint.job_id).context.routing.worktree_job_id, undefined,
      'perJob=false must not allocate a slot for the new job');
  } finally {
    seed?.dispose(); h?.dispose();
    rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});
