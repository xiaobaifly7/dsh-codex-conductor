import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { apply } from './index.mjs';
import { createAliases, lastSuccessor } from './handover.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-owner-gates-268-'));
process.env.LOCALAPPDATA = root;
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }));
const stateDir = () => fs.mkdtempSync(path.join(root, 'state-'));
const agent = id => ({ id, status: 'idle', session: { header: { cwd: root }, log: [] } });
const report = { summary: 'ok', criteria: [{ criterion: 'result complete', status: 'met', evidence: 'fixture' }],
  files_changed: [], deviations: [], unresolved: [], blockers: [] };
function harness({ directory = stateDir(), config = {}, run, jobs, subagents } = {}) {
  const tools = {}, commands = {}, handlers = {}, agents = new Map(), warnings = [];
  const ctx = { tools: { register(t) { tools[t.name] = t; }, guard() {} },
    on(name, cb) { (handlers[name] ??= []).push(cb); return () => {}; },
    get(name) { return { commands: { register(c) { commands[c.name] = c; } }, agents, jobs, subagents }[name]; },
    logger: { warn(message) { warnings.push(message); }, info() {} } };
  apply(ctx, { stateDir: directory, autoVerify: 'off', closeoutGuard: false, taskBriefGuard: 'off',
    convergenceGuard: false, historicalGapReview: false, continueFreshAboveTokens: 0,
    autoResume: { enabled: false }, autoHandover: { mode: 'off' }, ...config },
  run ?? (async () => ({ status: 'completed', jobs: [], total: 0, groups: [] })));
  return { tools, commands, handlers, agents, directory, warnings };
}

async function completeGoal(h, who) {
  const exec = { name: 'update_goal', arguments: { action: 'complete', acknowledge_open_items: true }, agent: who };
  let next = async () => 'called';
  for (const hook of [...h.handlers['tools/execute']].reverse()) {
    const following = next;
    next = () => hook(exec, following);
  }
  return next();
}

test('plannerFallback off keeps stale downstream checks inside the original closeout window', async () => {
  const directory = stateDir();
  fs.writeFileSync(path.join(directory, 'closeout-since.json'), JSON.stringify({ since: 100 }));
  const who = agent('S');
  who.session.log.push({ type: 'tool/call', time: 101000, data: { name: 'codex_run' } });
  const job = (job_id, started_at, status, extra = {}) => ({
    job_id, started_at, finished_at: started_at + 1, status: 'completed', execution_status: 'completed',
    context: { owner: 'S', write: true }, verification_status: status, verification: { status, time: started_at + 2 }, ...extra,
  });
  const jobs = [job('A', 1, 'needs_changes'), job('B', 3, 'verified', { context: { owner: 'S', speculative_on: ['A'] } }),
    job('A2', 6, 'verified', { parent_job_id: 'A' }), job('N', 101, 'accepted_deviations')];
  const windows = [];
  const h = harness({ directory, config: { workspaces: ['*'], plannerFallback: 'off', closeoutGuard: true },
    run: async (_cfg, argv) => {
      const window = argv.indexOf('--started-between');
      const since = Number(argv[window + 1]);
      const until = Number(argv[window + 2]);
      windows.push(since);
      const matches = jobs.filter(row => row.started_at >= since && row.started_at <= until);
      return { status: 'completed', jobs: matches, total: matches.length };
    } });
  assert.equal(await completeGoal(h, who), 'called');
  assert.deepEqual(windows, [100]);
  who.session.log.unshift({ type: 'tool/call', time: 1000, data: { name: 'codex_run' } });
  jobs.push(job('REFUSED', 9, 'unreviewed', { status: 'failed', execution_status: 'failed', error_kind: 'model_refused' }));
  assert.match((await completeGoal(h, who)).error?.message ?? '', /REFUSED.*本人/);
});

test('plannerFallback off skips runner lookups in unused managed sessions', async () => {
  let queries = 0;
  const h = harness({ config: { workspaces: ['*'], plannerFallback: 'off', closeoutGuard: true },
    run: async () => { queries++; throw new Error('runner unavailable'); } });
  assert.equal(await completeGoal(h, agent('S')), 'called');
  assert.equal(queries, 0);
});

for (const lookup of ['current', 'earlier']) {
  test(`plannerFallback off blocks ordinary goal completion when the ${lookup} list fails`, async () => {
    const directory = stateDir();
    fs.writeFileSync(path.join(directory, 'closeout-since.json'), JSON.stringify({ since: 100 }));
    const who = agent('S');
    who.session.log.push({ type: 'tool/call', time: 101000, data: { name: 'codex_run' } });
    if (lookup === 'earlier') who.session.log.unshift({ type: 'tool/call', time: 1000, data: { name: 'codex_run' } });
    const job = { job_id: 'N', started_at: 101, finished_at: 102, status: 'completed', execution_status: 'completed',
      context: { owner: 'S', write: true }, verification_status: 'verified', verification: { status: 'verified', time: 103 } };
    const windows = [];
    const h = harness({ directory, config: { workspaces: ['*'], plannerFallback: 'off', closeoutGuard: true },
      run: async (_cfg, argv) => {
        const since = Number(argv[argv.indexOf('--started-between') + 1]);
        windows.push(since);
        if (lookup === 'current' || since === 0) throw new Error('runner unavailable');
        return { status: 'completed', jobs: [job], total: 1 };
      } });
    const result = await completeGoal(h, who);
    assert.equal(result.isError, true);
    assert.match(result.error.message, /任务清单查询失败.*暂不能完成目标/);
    assert.deepEqual(windows, lookup === 'current' ? [100] : [100, 0]);
    if (lookup === 'earlier') {
      Object.assign(job, { status: 'failed', execution_status: 'failed', error_kind: 'model_refused', verification_status: 'unreviewed' });
      assert.match((await completeGoal(h, who)).error?.message ?? '', /N.*本人/);
    }
  });
}

test('plannerFallback goal still checks a missing-report refusal and a passing replacement after restart', async () => {
  const context = { owner: 'S', write: true };
  const jobs = [
    { job_id: 'J1', status: 'failed', error_kind: 'model_refused', context, report_status: 'missing', verification_status: 'unreviewed' },
    { job_id: 'J2', status: 'completed', context, parent_job_id: 'J1', verification_status: 'verified' },
  ];
  const h = harness({ config: { workspaces: ['*'], plannerAnswers: true, ownerDecisions: 'planner' },
    run: async () => ({ status: 'completed', jobs, total: jobs.length }) });
  const who = agent('S');
  who.session.log.push({ type: 'tool/call', data: { name: 'codex_run' } });
  const complete = () => completeGoal(h, who);
  assert.match((await complete()).error?.message ?? '', /J1.*本人/);
  jobs[0].verification_status = 'accepted_deviations';
  jobs[0].verification = { time: Date.now() / 1000 + 1, reviewer: 'S', confirmed: true };
  assert.match((await complete()).error?.message ?? '', /J1.*本人/);
  jobs[0].verification.time = Date.now() / 1000 - 600;
  assert.equal(await complete(), 'called', 'previously closed historical jobs stay closed');
  jobs[1].context = { ...context, planner_parent_job_id: 'J1', supersedes_job_id: 'J1' };
  assert.match((await complete()).error?.message ?? '', /J2.*核验|J1.*本人/);
});

test('agy_ask shares a rolling hour across descendants, direct mode and reloads', async (context) => {
  const directory = stateDir();
  const lead = agent('lead'), child = agent('child'), nested = agent('nested'), other = agent('other');
  for (const [member, parent] of [[child, lead], [nested, child]]) {
    Object.assign(member.session.header, { origin: 'subagent', parentSession: parent.id });
  }
  const subagents = { rootOf: member => [child, nested].includes(member) ? lead : member };
  const load = () => harness({ directory, subagents, config: { workspaces: [root] } });
  let plugin = load();
  const invoke = (member, name = 'agy_ask') => plugin.handlers['tools/execute'][0](
    { name, agent: member, arguments: {} }, async () => 'called');
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  assert.equal(await invoke(lead), 'called');
  now += 90_000;
  assert.deepEqual(await Promise.all([child, nested, lead, child].map(member => invoke(member))), Array(4).fill('called'));
  plugin = load();
  assert.match((await invoke(nested)).error?.message ?? '', /本小时 agy_ask 次数已用完.*59 分钟后恢复.*codex_run/);
  assert.equal(plugin.commands.conductor.handler({ agent: lead, rawInput: 'on' }).kind, 'success');
  assert.equal((await invoke(lead)).isError, true);
  assert.equal(await invoke(other), 'called');
  for (const name of ['codex_run', 'codex_review', 'agy_status']) assert.equal(await invoke(lead, name), 'called');
  now += 3_510_000;
  assert.equal(await invoke(nested), 'called');
  assert.equal((await invoke(child)).isError, true);
});

test('agy_ask fails closed on unreadable counts or unresolved subagent ownership', async () => {
  const plugin = harness({ config: { agyAskPerHour: 1 } });
  const invoke = member => plugin.handlers['tools/execute'][0]({ name: 'agy_ask', agent: member }, async () => 'called');
  const child = agent('child');
  child.session.header.origin = 'subagent';
  assert.equal((await invoke(child)).isError, true);
  assert.equal(await invoke(agent('root')), 'called');
  assert.equal((await invoke(agent('root'))).isError, true);
  const file = path.join(plugin.directory, 'agy-ask.json');
  for (const invalid of ['{', '{}', '[{"root":"root","at":null}]']) {
    fs.writeFileSync(file, invalid);
    assert.equal((await invoke(agent('other'))).isError, true);
    assert.equal(fs.readFileSync(file, 'utf8'), invalid);
  }
});

test('A1 direct mode updates preserve other instances and refresh live readers', () => {
  const directory = stateDir();
  const a = agent('A'), b = agent('B');
  const command = (h, who, rawInput) => h.commands.conductor.handler({ agent: who, rawInput });
  command(harness({ directory }), a, 'on');
  const first = harness({ directory }), second = harness({ directory });
  assert.equal(command(first, a, 'off').kind, 'success');
  assert.equal(command(second, b, 'on').kind, 'success');
  assert.match(command(harness({ directory }), a, 'status').text, /「规划」/);
  assert.match(command(first, b, 'status').text, /「直接执行」/);
});

test('A1 direct mode waits for the cross-process lock before reading and writing', async () => {
  const directory = stateDir(), h = harness({ directory });
  const file = path.join(directory, 'direct-sessions.json');
  fs.writeFileSync(file, JSON.stringify({ sessions: ['A'], retained: 'keep' }));
  const writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    const file = process.argv[1], lock = file + '.lock';
    const fd = fs.openSync(lock, 'wx');
    process.stdout.write('locked');
    setTimeout(() => {
      fs.writeFileSync(file, JSON.stringify({ sessions: [], retained: 'keep' }));
      fs.closeSync(fd); fs.unlinkSync(lock);
    }, 150);
  `, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const done = once(writer, 'exit');
  await once(writer.stdout, 'data');
  const result = h.commands.conductor.handler({ agent: agent('B'), rawInput: 'on' });
  assert.deepEqual(await done, [0, null]);
  assert.equal(result.kind, 'success');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { sessions: ['B'], retained: 'keep' });
});

test('A1 corrupt direct mode state preserves tool access, guards and the last valid mode', async (t) => {
  for (const invalid of ['{', '{"sessions":null}', '{}', '{"sessions":[1]}', 'null']) {
    await t.test(invalid, async () => {
      const h = harness({ config: { workspaces: ['*'], plannerReads: 'products' } });
      const file = path.join(h.directory, 'direct-sessions.json');
      const success = { isError: false, content: [] };
      const execute = async (id, name, args) => {
        const exec = { agent: agent(id), name, arguments: args };
        let next = async () => success;
        for (const hook of [...h.handlers['tools/execute']].reverse()) {
          const following = next; next = () => hook(exec, following);
        }
        return next();
      };
      const read = id => execute(id, 'read', { path: path.join(root, 'raw.txt') });
      const warnings = () => h.warnings.filter(message => message.includes('direct-sessions.json'));
      fs.writeFileSync(file, invalid);
      for (let i = 0; i < 2; i++) {
        assert.equal(await execute('OWNER', 'web_fetch', { url: 'https://github.com/' }), success);
        assert.equal((await read('OWNER')).isError, true, 'first failed read must keep guards enabled');
      }
      assert.equal(warnings().length, 1, 'repeated failed reads must warn only once');
      assert.equal(h.commands.conductor.handler({ agent: agent('OWNER'), rawInput: 'on' }).kind, 'error');
      assert.equal(fs.readFileSync(file, 'utf8'), invalid, 'failed writes must preserve the invalid file');
      fs.writeFileSync(file, JSON.stringify({ sessions: ['OWNER'] }));
      assert.equal(await read('OWNER'), success);
      fs.writeFileSync(file, invalid);
      for (let i = 0; i < 2; i++) {
        assert.equal(await read('OWNER'), success, 'read failure must preserve the last successful mode');
        assert.equal((await read('OBSERVER')).isError, true);
      }
      assert.equal(warnings().length, 2, 'a new failure after recovery is logged once');
      fs.unlinkSync(file);
      assert.equal((await read('OWNER')).isError, true, 'missing state resets to guarded mode');
      assert.equal(warnings().length, 2, 'ENOENT is not a warning');
    });
  }
});

test('A1 direct mode recovers a stale lock before updating state', () => {
  const h = harness();
  const file = path.join(h.directory, 'direct-sessions.json'), lock = `${file}.lock`;
  fs.writeFileSync(file, JSON.stringify({ sessions: ['OTHER'], retained: 'keep' }));
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const result = h.commands.conductor.handler({ agent: agent('OWNER'), rawInput: 'on' });
  assert.equal(result.kind, 'success', result.text);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { sessions: ['OTHER', 'OWNER'], retained: 'keep' });
  assert.equal(fs.existsSync(lock), false);
});

test('A2 cancel during DAG dispatch cancels the late job and exposes unconfirmed cancellation', async () => {
  let started, release;
  const startReached = new Promise(resolve => { started = resolve; });
  const startRelease = new Promise(resolve => { release = resolve; });
  const cancellations = [], records = [];
  const h = harness({ config: { dagDispatch: { enabled: true, maxNodes: 8, maxConcurrency: 2, reconcileIntervalSeconds: 0 }, waitSeconds: 0 },
    run: async (_cfg, argv, options) => {
      if (argv[0] === 'start') {
        const job = { job_id: 'LATE-START', status: 'running', cwd: root, log_dir: root,
          started_at: Date.now() / 1000, context: JSON.parse(options.stdin).context };
        started(); await startRelease; records.push(job); return job;
      }
      if (argv[0] === 'cancel') {
        cancellations.push(argv[1]);
        return { job_id: argv[1], status: cancellations.length === 1 ? 'running' : 'cancelled' };
      }
      if (argv[0] === 'status') return records.find(j => j.job_id === argv[1]) ?? { status: 'failed', error_kind: 'unknown_job' };
      return { jobs: [...records], total: records.length, groups: [] };
    } });
  const owner = agent('DAG-OWNER'); h.agents.set(owner.id, owner);
  const exec = { agent: owner };
  const submitted = h.tools.codex_dag.execute({ action: 'submit', dag_id: 'cancel-race',
    nodes: [{ id: 'A', task: 'Read one fixture file and report the result', acceptance: ['result complete'], write: false }] }, exec);
  await startReached;
  const requested = await h.tools.codex_dag.execute({ action: 'cancel', cancel_running: true }, exec);
  release(); await submitted;
  assert.deepEqual(cancellations, ['LATE-START']);
  assert.equal(requested.status, 'cancelling');
  const pending = await h.tools.codex_dag.execute({ action: 'status', verbose: true }, exec);
  assert.equal(pending.status, 'cancelling');
  assert.match(pending.summary, /cancel_unconfirmed/);
  await h.tools.codex_dag.execute({ action: 'cancel', cancel_running: true }, exec);
  assert.deepEqual(cancellations, ['LATE-START', 'LATE-START']);
  const after = await h.tools.codex_dag.execute({ action: 'status', verbose: true }, exec);
  assert.equal(after.status, 'cancelled');
  assert.match(after.summary, /LATE-START/);
});

test('A2 terminal receipt clears an unconfirmed DAG cancellation', async () => {
  let job;
  const h = harness({ config: { dagDispatch: { enabled: true, reconcileIntervalSeconds: 0 }, waitSeconds: 0 },
    run: async (_cfg, argv, options) => {
      if (argv[0] === 'start') return job = { job_id: 'FINISHED-LATER', status: 'running', cwd: root,
        started_at: Date.now() / 1000, context: JSON.parse(options.stdin).context };
      if (argv[0] === 'cancel') return { job_id: job.job_id, status: 'running' };
      if (argv[0] === 'status') return job;
      return { jobs: job ? [job] : [], total: job ? 1 : 0, groups: [] };
    } });
  const owner = agent('DAG-OWNER'); h.agents.set(owner.id, owner);
  const exec = { agent: owner };
  await h.tools.codex_dag.execute({ action: 'submit', dag_id: 'finished-later', nodes: [
    { id: 'A', task: 'Read one fixture and report it', acceptance: ['result complete'], write: false },
  ] }, exec);
  assert.equal((await h.tools.codex_dag.execute({ action: 'cancel', cancel_running: true }, exec)).status, 'cancelling');
  job = { ...job, status: 'cancelled' };
  await h.tools.codex_status.execute({ job_id: job.job_id }, exec);
  assert.equal((await h.tools.codex_dag.execute({ action: 'status' }, exec)).status, 'cancelled');
});

test('A3 open status reads never register observer cancellation or completion delivery', async () => {
  const records = [], waiters = [], cancellations = [];
  const source = { job_id: 'FOREIGN', status: 'running', cwd: root, log_dir: root,
    started_at: Date.now() / 1000, context: { owner: 'OWNER', task: 'Read a fixture', acceptance: ['result complete'], write: false } };
  const jobs = { list(owner) { return records.filter(r => r.owner === owner); }, start(spec) {
    const record = { id: `bg${records.length}`, owner: spec.owner, kind: spec.kind, label: spec.label, status: 'running' };
    records.push(record); record.active = spec.run({ append() {}, updateProgress() {} }); return record.id;
  } };
  const h = harness({ jobs, run: async (_cfg, argv) => {
    if (argv[0] === 'status') {
      if (Number(argv[argv.indexOf('--wait') + 1]) > 0) return new Promise(resolve => waiters.push(resolve));
      return source;
    }
    if (argv[0] === 'cancel') { cancellations.push(argv[1]); return { job_id: argv[1], status: 'cancelled' }; }
    return { status: 'completed', jobs: [], total: 0, groups: [] };
  } });
  const observer = agent('OBSERVER'), owner = agent('OWNER');
  h.agents.set(observer.id, observer); h.agents.set(owner.id, owner);
  try {
    const seen = await h.tools.codex_status.execute({ job_id: source.job_id }, { agent: observer });
    assert.equal(seen.status, 'running');
    assert.equal(seen.background_job_id, undefined);
    assert.deepEqual(records.map(r => r.owner), []);
    const owned = await h.tools.codex_status.execute({ job_id: source.job_id }, { agent: owner });
    assert.equal(typeof owned.background_job_id, 'string');
    assert.deepEqual(records.map(r => r.owner), ['OWNER']);
    await records[0].active.cancel();
    assert.deepEqual(cancellations, ['FOREIGN']);
  } finally {
    for (const resolve of waiters) resolve({ ...source, status: 'completed', structured: report });
    await Promise.all(records.map(r => r.active.done));
  }
});

test('A3 handed-over owner can register only through its latest successor', async () => {
  const directory = stateDir();
  createAliases(directory).link('OWNER', 'NEXT');
  const records = [], waiters = [];
  const source = { job_id: 'INHERITED', status: 'running', started_at: Date.now() / 1000,
    context: { owner: 'OWNER', task: 'Read a fixture', acceptance: ['result complete'], write: false } };
  const h = harness({ directory, jobs: { list() { return []; }, start(spec) {
    const record = { owner: spec.owner, active: spec.run({ append() {}, updateProgress() {} }) };
    records.push(record); return 'bg-inherited';
  } }, run: async (_cfg, argv) => argv[0] === 'status'
    ? Number(argv[argv.indexOf('--wait') + 1]) > 0 ? new Promise(resolve => waiters.push(resolve)) : source
    : { jobs: [], total: 0, groups: [] } });
  try {
    await h.tools.codex_status.execute({ job_id: source.job_id }, { agent: agent('OWNER') });
    await h.tools.codex_status.execute({ job_id: source.job_id }, { agent: agent('NEXT') });
    assert.deepEqual(records.map(r => r.owner), ['NEXT']);
  } finally {
    for (const resolve of waiters) resolve({ ...source, status: 'completed', structured: report });
    await Promise.all(records.map(r => r.active.done));
  }
});

// Exercise the internal conflict entry point without creating real merge conflicts or executor processes.
function conflictHarness({ liveOwner, resolvedOwner, successor = false, ownerDecisions = 'owner' } = {}) {
  const source = fs.readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');
  const directory = stateDir(), aliases = createAliases(directory);
  if (successor) aliases.link('OWNER', 'NEXT');
  const expectedOwner = successor ? 'NEXT' : 'OWNER';
  const calls = [], recorded = [], resolutions = [];
  const agents = new Map(liveOwner ? [[expectedOwner, agent(liveOwner)]] : []);
  const ctx = { get: name => ({ agents, sessionController: { async resolveAgent(id) {
    resolutions.push(id); return resolvedOwner ? { agent: agent(resolvedOwner) } : { error: { code: 'session/not-found' } };
  } } }[name]), logger: { warn() {} } };
  const deps = { aliases, lastSuccessor, ctx, cfg: { ownerDecisions }, mergeAcceptance: '核验通过', dispatchingAutoResolveJobs: new Set(),
    intentStore: { resolve: () => ({ intents: [{ id: 'I1', tag: 'test' }] }) },
    autoResolveStore: { getConflict: () => null, findActiveForIntent: () => null, getTotalAttempts: () => 0,
      beginAttempt: value => recorded.push(value) },
    mergeHealthStore: { recordIntentMerge() {} }, automaticJobAllowed: () => true,
    sanitizeAutoResolveConflictFiles: x => x, autoResolveConflictKey: () => 'conflict-1',
    AUTO_RESOLVE_MAX_ATTEMPTS: 2, AUTO_RESOLVE_INTENT_MAX_ATTEMPTS: 6,
    gitRun: async () => ({ code: 0, stdout: 'abc123' }), resolveConflictingCounterpartIntents: async () => [],
    buildAutoResolvePrompt: () => ({ task: 'resolve conflict', acceptance: ['keep both'], quotes: [], ownQuotes: [],
      counterpartQuoteGroups: [], conflictingJobGroups: [] }), checkAutoResolveM2: () => [],
    unknownState: () => false, errorText: e => e?.message ?? String(e),
    dispatch: async (_args, exec) => { calls.push(exec.agent.id); return { job_id: 'child', status: 'running' }; } };
  const ownershipStart = source.indexOf('  const isExecutionOwner =');
  const ownership = ownershipStart < 0 ? '' : source.slice(ownershipStart, source.indexOf('  // 直接执行模式', ownershipStart));
  const start = source.indexOf('  async function _attemptAutoResolveConflictUnlocked(');
  const end = source.indexOf('  async function attemptAutoResolveConflict(', start);
  const attempt = vm.runInNewContext(`${ownership}\n${source.slice(start, end)}\n_attemptAutoResolveConflictUnlocked`, deps);
  const input = { owner: 'OWNER', entry: { repo: root, branch: 'conv-owner', base_branch: 'main', status: 'open' },
    cid: 'I1', intentBranch: 'intent/owner/I1', targetBranch: 'main', files: ['file.js'], execAgent: agent('OBSERVER'),
    ...(ownerDecisions === 'planner' ? { plannerDecision: { decision: 'keep both', reason: 'preserve requirements' } } : {}) };
  return { attempt, input, calls, recorded, resolutions };
}

for (const ownerDecisions of ['owner', 'planner']) {
test(`A4 ${ownerDecisions} auto-resolve defers when only an observer is available`, async () => {
  const h = conflictHarness({ ownerDecisions });
  const result = await h.attempt(h.input);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.recorded, []);
  assert.equal(result.status, 'owner_unavailable');
  assert.deepEqual(h.resolutions, ['OWNER']);
});

test(`A4 ${ownerDecisions} auto-resolve dispatches through the actual owner or resolved successor`, async () => {
  for (const options of [{ liveOwner: 'OWNER' }, { resolvedOwner: 'NEXT', successor: true }]) {
    const h = conflictHarness({ ...options, ownerDecisions });
    const result = await h.attempt(h.input);
    const owner = options.successor ? 'NEXT' : 'OWNER';
    assert.equal(result.status, 'dispatched', result.error);
    assert.deepEqual(h.calls, [owner]);
    assert.equal(h.recorded[0].sessionId, owner);
  }
});

}

test('A5 retired sessions cannot merge or close worktrees but can read status', async () => {
  const directory = stateDir();
  createAliases(directory).link('OWNER', 'NEXT');
  const h = harness({ directory, config: { worktree: { repos: [root] } } });
  const retired = agent('OWNER'), successor = agent('NEXT');
  h.agents.set(retired.id, retired); h.agents.set(successor.id, successor);
  const execute = async (who, action, serialize = false) => {
    let reached = false;
    const exec = { name: 'codex_worktree', arguments: serialize ? JSON.stringify({ action }) : { action }, agent: who };
    let next = async () => { reached = true; return { status: 'read-or-mutate' }; };
    for (const hook of [...h.handlers['tools/execute']].reverse()) {
      const following = next; next = () => hook(exec, following);
    }
    return { result: await next(), reached };
  };
  for (const action of ['merge', 'close']) {
    for (const serialize of [false, true]) {
      const blocked = await execute(retired, action, serialize);
      assert.equal(blocked.reached, false, `${action} must not reach worktree mutation`);
      assert.equal(blocked.result.isError, true);
      assert.match(blocked.result.error.message, /NEXT/);
    }
    assert.equal((await execute(successor, action)).reached, true);
  }
  assert.equal((await execute(retired, 'status')).reached, true);
});
