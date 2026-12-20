import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tempRoot = mkdtempSync(path.join(tmpdir(), 'conductor-agent-team-speed-'));
const localAppData = path.join(tempRoot, 'localappdata');
mkdirSync(localAppData, { recursive: true });
after(() => {
  assert.equal(path.dirname(tempRoot), path.resolve(tmpdir()));
  rmSync(tempRoot, { recursive: true, force: true });
});

const wt = await import('./worktree.mjs');
const { apply } = await import('./index.mjs');

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function makeGitRepo(name) {
  const repo = path.join(tempRoot, name);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

const acceptance = ['完成目标任务并给出出处', '核对输出内容无误'];
function report(criteria = acceptance) {
  return {
    summary: '已完成任务并核对结果',
    criteria: criteria.map(criterion => ({ criterion, status: 'met', evidence: 'docs/out.md:10 与源码相符' })),
    files_changed: [],
    deviations: [],
    unresolved: [],
    blockers: [],
  };
}

function makeHarness({ config = {}, running = false, startDelayMs = 0, onStart, finishDelayMs = 20 } = {}) {
  const tools = {};
  let seq = 0;
  let activeStarts = 0;
  let maxConcurrentStarts = 0;
  const startedJobs = new Map();

  const run = async (_config, argv, options = {}) => {
    if (argv[0] === 'start') {
      activeStarts++;
      if (activeStarts > maxConcurrentStarts) maxConcurrentStarts = activeStarts;
      if (startDelayMs > 0) await new Promise(r => setTimeout(r, startDelayMs));
      activeStarts--;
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
      startedJobs.set(jobId, record);
      return structuredClone(record);
    }
    if (argv[0] === 'status') {
      const id = argv[1];
      const rec = startedJobs.get(id);
      if (!rec) return { error_kind: 'unknown_job', error: `unknown job ${id}` };
      if (rec.status === 'running' && Number(argv[3] || 0) > 0) {
        await new Promise(r => setTimeout(r, finishDelayMs));
        const done = { ...rec, status: 'completed', execution_status: 'completed', structured: report(rec.context.acceptance) };
        startedJobs.set(id, done);
        return structuredClone(done);
      }
      return structuredClone(rec);
    }
    if (argv[0] === 'list') {
      const all = [...startedJobs.values()];
      const filtered = argv.includes('--status')
        ? all.filter(j => (j.execution_status ?? j.status) === argv[argv.indexOf('--status') + 1])
        : all;
      return { jobs: filtered.map(j => structuredClone(j)), total: filtered.length };
    }
    if (argv[0] === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    if (argv[0] === 'products') return { status: 'completed', owner: argv[2], paths: [] };
    if (argv[0] === 'summary') return { groups: [], usage_total: {} };
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };

  const prev = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  try {
    apply({
      tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
      logger: { warn() {}, info() {} },
      on() {},
      get() { return undefined; },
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
    process.env.LOCALAPPDATA = prev;
  }
  return { tools, startedJobs, getMaxConcurrentStarts: () => maxConcurrentStarts };
}

test('worktree: recycled detached idle slot on surviving intent/* ref is reused, while unpreserved orphan is still protected', async () => {
  const repo = makeGitRepo('wt-intent-reuse');
  const wtRoot = path.join(tempRoot, 'wt-intent-reuse-pool');
  git(repo, 'branch', 'conv/aaaa1111');
  git(repo, 'checkout', '-q', '-b', 'intent/aaaa1111/I1');
  writeFileSync(path.join(repo, 'feature.txt'), 'intent work\n');
  git(repo, 'add', 'feature.txt');
  git(repo, 'commit', '-q', '-m', 'intent commit');
  const intentSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');

  // Create two detached worktree slots:
  // _j/1 has an UNPRESERVED orphan commit (must NOT be reused)
  // _j/2 is detached at intentSha (preserved by intent/aaaa1111/I1, MUST be reused!)
  const poolParent = path.join(wtRoot, path.basename(repo), '_j');
  mkdirSync(poolParent, { recursive: true });
  const slot1 = path.join(poolParent, '1');
  const slot2 = path.join(poolParent, '2');
  git(repo, 'worktree', 'add', '--detach', slot1, 'main');
  writeFileSync(path.join(slot1, 'orphan.txt'), 'unmerged orphan\n');
  git(slot1, 'add', 'orphan.txt');
  git(slot1, 'commit', '-q', '-m', 'unpreserved orphan commit');
  git(repo, 'worktree', 'add', '--detach', slot2, intentSha);

  const existingSlots = [
    { slot_id: '_j/1', path: slot1, status: 'idle', owner: null, conv_branch: 'conv/aaaa1111', intent_branch: null, branch: null, commit: null, links: [], updated_at: '2026-12-10T00:00:00Z' },
    { slot_id: '_j/2', path: slot2, status: 'idle', owner: null, conv_branch: 'conv/aaaa1111', intent_branch: null, branch: null, commit: null, links: [], updated_at: '2026-12-11T00:00:00Z' },
  ];

  const acq = await wt.acquireJobWorktree({
    repo,
    root: wtRoot,
    convBranch: 'conv/aaaa1111',
    jobBranch: 'job/aaaa1111/test1',
    existingSlots,
    deferSync: true,
  });

  assert.equal(acq.reused, true, 'must reuse _j/2 instead of falling back to cold worktree add');
  assert.equal(acq.slot_id, '_j/2', 'must skip unpreserved orphan _j/1 and reuse preserved intent slot _j/2');
  assert.equal(git(slot1, 'log', '-1', '--pretty=%s'), 'unpreserved orphan commit', 'orphan slot _j/1 must remain untouched');
});

test('worktree: pruneStaleJunctions skips listIgnoredEntries when known links are empty', async () => {
  const repo = makeGitRepo('wt-skip-lsfiles');
  const slot = path.join(tempRoot, 'wt-skip-lsfiles-slot');
  git(repo, 'worktree', 'add', '--detach', slot, 'HEAD');
  let lsFilesCalls = 0;
  const spyGitRun = (dir, args, opts) => {
    if (args.includes('ls-files') && args.includes('--ignored')) lsFilesCalls++;
    return wt.gitRun(dir, args, opts);
  };
  const res = await wt.pruneStaleJunctions(repo, slot, [], { targetRefs: ['HEAD'], checkMainRepo: true, cacheMs: 0, _gitRun: spyGitRun });
  assert.equal(res.ok, true);
  assert.equal(lsFilesCalls, 0, 'must not run git ls-files --ignored when known links are empty');
});

test('codex_run_batch: dispatches items concurrently while preserving result order and FIFO maxRunningJobs', async () => {
  const exec = { agent: { id: 'batch-conc-session', session: { header: { cwd: '/work/project' }, log: [] } } };
  const h1 = makeHarness({ running: true, startDelayMs: 60 });
  const jobs = [0, 1, 2, 3].map(i => ({ task: `独立并发只读检查任务编号 ${i + 1}`, write: false, acceptance }));
  const res1 = await h1.tools.codex_run_batch.execute({ jobs }, exec);
  assert.equal(res1.succeeded, 4);
  assert.equal(res1.failed, 0);
  assert.deepEqual(res1.results.map(r => r.index), [0, 1, 2, 3]);
  assert.ok(h1.getMaxConcurrentStarts() >= 2, `expected concurrent starts >= 2, got ${h1.getMaxConcurrentStarts()}`);

  // FIFO maxRunningJobs: when cap is 2 and batch has 4 items, exactly 2 succeed and 2 fail (no false all-reject, no overshoot)
  const h2 = makeHarness({ running: true, startDelayMs: 30, config: { maxRunningJobs: 2 } });
  const res2 = await h2.tools.codex_run_batch.execute({ jobs }, exec);
  assert.equal(res2.succeeded, 2, `expected exactly 2 succeeded under maxRunningJobs=2, got ${res2.succeeded}`);
  assert.equal(res2.failed, 2, `expected exactly 2 rejected under maxRunningJobs=2, got ${res2.failed}`);
  assert.ok(res2.results[0].job_id && res2.results[1].job_id);
  assert.ok(res2.results[2].error && res2.results[3].error);
});

test('codex_run_batch: optional wait_seconds dispatches and waits in a single tool call', async () => {
  const exec = { agent: { id: 'batch-wait-session', session: { header: { cwd: '/work/project' }, log: [] } } };
  const h = makeHarness({ running: true, finishDelayMs: 15 });
  const jobs = [0, 1].map(i => ({ task: `批量派单一步等待测试任务 ${i + 1}`, write: false, acceptance }));
  const res = await h.tools.codex_run_batch.execute({ jobs, wait_seconds: 20 }, exec);
  assert.equal(res.succeeded, 2);
  assert.ok(res.wait_result, 'wait_result must be populated when wait_seconds > 0');
  assert.equal(res.wait_result.status, 'completed');
  assert.equal(typeof res.rendered, 'string');
  assert.ok(res.rendered.includes('=== 等待结果 ==='));
});

test('codex_dag(submit): optional wait_seconds dispatches wave 1 and waits in a single tool call', async () => {
  const exec = { agent: { id: 'dag-wait-session', session: { header: { cwd: '/work/project' }, log: [] } } };
  const h = makeHarness({
    running: true,
    finishDelayMs: 15,
    config: { dagDispatch: { enabled: true, maxConcurrency: 4, reconcileIntervalSeconds: 0 } },
  });
  await assert.rejects(
    () => h.tools.codex_dag.execute({
      action: 'submit',
      wait_seconds: -5,
      nodes: [{ id: 'a', task: 'DAG 参数校验测试节点 A 任务书', write: false, acceptance }],
    }, exec),
    /wait_seconds/,
  );
  const res = await h.tools.codex_dag.execute({
    action: 'submit',
    wait_seconds: 20,
    nodes: [
      { id: 'a', task: 'DAG 第一波并行节点 A 的完整任务书', write: false, acceptance },
      { id: 'b', task: 'DAG 第一波并行节点 B 的完整任务书', write: false, acceptance },
    ],
  }, exec);
  assert.equal(res.dispatched.length, 2);
  assert.ok(res.wait_result, 'wait_result must be present when wait_seconds > 0');
  assert.equal(res.wait_result.status, 'completed');
  assert.ok(res.next.includes('=== 等待结果 ==='));
});

test('geminiIdleSlotLine: dagDispatch=true nudges codex_dag + wait_seconds and adds heavy-job split hint cleanly', async () => {
  const exec = { agent: { id: 'dag-nudge-session', session: { header: { cwd: '/work/project' }, log: [] } } };
  const h = makeHarness({
    running: true,
    config: {
      gemini: { command: 'C:\\agy\\agy.exe', model: 'gemini-4-neon-high' },
      defaultEngine: 'gemini',
      maxGeminiRunningJobs: 8,
      defaultHostAccess: true,
      dagDispatch: { enabled: true, maxConcurrency: 6, reconcileIntervalSeconds: 0 },
    },
  });
  const r = await h.tools.codex_run.execute({
    task: '测试开启 dagDispatch 后的空闲槽位与并行引导回执',
    acceptance,
    write: false,
    engine: 'gemini',
  }, exec);
  assert.match(r.next, /codex_dag\(action="submit", wait_seconds=3600\)/);
  assert.match(r.next, /codex_run_batch\(wait_seconds=3600\)/);

  // Mark JOB-1 as a heavy completed job (28 cmds / 1100s) and verify heavy-job split hint appears once
  const j1 = h.startedJobs.get('JOB-1');
  h.startedJobs.set('JOB-1', { ...j1, status: 'completed', execution_status: 'completed', commands_run: 28, duration_s: 1100, structured: report(acceptance) });
  const s = await h.tools.codex_status.execute({ job_id: 'JOB-1' }, exec);
  assert.match(s.next, /刚完成的单较重：28 条命令 \/ 18 分钟/);
  assert.equal((s.next.match(/当前 Gemini 在跑/g) ?? []).length, 1);
});
