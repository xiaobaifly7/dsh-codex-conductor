import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { createAliases, handOver } from './handover.mjs';
import { createIntentStore, buildSessionIntents } from './intent.mjs';
import {
  acquireJobWorktree,
  checkoutVerifyWorktree,
  pathKey,
  readSlotOwnerMarker,
  resolveRealPath,
  slotOwnerMarkerPath,
  writeSlotOwnerMarker,
} from './worktree.mjs';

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
  writeFileSync(path.join(dir, 'src', 'c.txt'), 'c-init\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return git;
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
      const job_id = `RW-${++seq}`;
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
// M1: shrinkIdlePool 绝不删除孤儿来源无标记槽位、绝不删除标记损坏槽位；readSlotOwnerMarker 区分 missing/corrupt/valid
// ---------------------------------------------------------------------------
test('M1: shrinkIdlePool skips unmarked orphan-origin slot and corrupt-marker slot past IDLE_SHRINK_AGE_MS without deleting from disk', async (t) => {
  const base = makeTempDir(t, 'conductor-m1-');
  const repo = path.join(base, 'repo');
  const wtRoot = path.join(base, 'wt-root');
  const stateDirA = path.join(base, 'state-desktop');
  const stateDirB = path.join(base, 'state-headless');
  initGitRepo(repo);
  mkdirSync(stateDirA, { recursive: true });
  mkdirSync(stateDirB, { recursive: true });

  const stateJobs = new Map();
  const callerA = { agent: { id: 'session-m1a00001-0', session: { header: { cwd: repo }, log: [] } } };
  const callerB = { agent: { id: 'session-m1b00002-0', session: { header: { cwd: repo }, log: [] } } };
  const acceptance = ['更新目标文件'];

  // Desktop creates 2 slots (_j/1 and _j/2) and settles them to idle.
  const instA = createPluginInstance({
    config: { stateDir: stateDirA, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 6 } },
    stateJobs,
  });
  t.after(() => instA.dispose());

  const r1 = await instA.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, callerA);
  const r2 = await instA.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, callerA);
  const j1 = stateJobs.get(r1.job_id);
  const j2 = stateJobs.get(r2.job_id);
  for (const [j, rel] of [[j1, 'src/a.txt'], [j2, 'src/b.txt']]) {
    writeFileSync(path.join(j.cwd, rel), 'done-by-A\n');
    execFileSync('git', ['add', '-A'], { cwd: j.cwd, windowsHide: true });
    execFileSync('git', ['commit', '-q', '-m', 'A'], { cwd: j.cwd, windowsHide: true });
    j.status = 'completed'; j.execution_status = 'completed';
    j.worktree_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: j.cwd, encoding: 'utf8', windowsHide: true }).trim();
    j.files_changed = [{ path: rel }]; j.structured = okReport();
    await instA.tools.codex_status.execute({ job_id: j.job_id }, callerA);
  }

  const slotsA = JSON.parse(readFileSync(path.join(stateDirA, 'job-worktrees.json'), 'utf8')).slots;
  const s1 = Object.values(slotsA).find((s) => s.slot_id === '_j/1');
  const s2 = Object.values(slotsA).find((s) => s.slot_id === '_j/2');

  // Remove marker from _j/1 (unmarked orphan-origin slot) and corrupt marker on _j/2
  rmSync(slotOwnerMarkerPath(s1.path), { force: true });
  writeFileSync(slotOwnerMarkerPath(s2.path), '{corrupt json!!!');

  // Simulate Instance B having old <= 0.9.256 job-worktrees.json entries:
  // - _j/1: unmarked orphan-origin idle slot (no normal provenance fields, just like <= 0.9.256 orphan scan wrote)
  // - _j/2: slot with corrupt marker file
  const oldTs = new Date(Date.now() - 40 * 60_000).toISOString();
  writeFileSync(path.join(stateDirB, 'job-worktrees.json'), JSON.stringify({
    slots: {
      [`${pathKey(repo)}::_j/1`]: {
        slot_id: '_j/1',
        path: s1.path,
        repo,
        status: 'idle',
        owner: null,
        session_owner: null,
        conv_branch: s1.conv_branch,
        conv_path: null,
        job_id: null,
        worktree_job_id: null,
        branch: null,
        verify_job_ids: [],
        links: [],
        retained_reason: '',
        updated_at: oldTs,
      },
      [`${pathKey(repo)}::_j/2`]: {
        slot_id: '_j/2',
        path: s2.path,
        repo,
        status: 'idle',
        owner: null,
        session_owner: 'session-m1b00002-0',
        conv_branch: s2.conv_branch,
        conv_path: s2.conv_path,
        job_id: null,
        worktree_job_id: null,
        branch: null,
        verify_job_ids: [],
        links: [],
        retained_reason: '',
        updated_at: oldTs,
      },
    },
  }, null, 2));

  // Instance B starts with maxJobPool: 1, runs & completes a job (creating _j/3 since _j/1 & _j/2 are skipped) -> triggers shrinkIdlePool(repo) with 3 idle slots > maxJobPool(1)!
  const instB = createPluginInstance({
    config: { stateDir: stateDirB, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 1 } },
    stateJobs,
  });
  t.after(() => instB.dispose());

  const rB = await instB.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'c.txt')}`, acceptance, write: true, scope: ['src/c.txt'] }, callerB);
  const jB = stateJobs.get(rB.job_id);
  writeFileSync(path.join(jB.cwd, 'src', 'c.txt'), 'done-by-B\n');
  execFileSync('git', ['add', '-A'], { cwd: jB.cwd, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'B'], { cwd: jB.cwd, windowsHide: true });
  jB.status = 'completed'; jB.execution_status = 'completed';
  jB.worktree_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: jB.cwd, encoding: 'utf8', windowsHide: true }).trim();
  jB.files_changed = [{ path: 'src/c.txt' }]; jB.structured = okReport();
  await instB.tools.codex_status.execute({ job_id: jB.job_id }, callerB);

  // Neither _j/1 (unmarked orphan-origin) nor _j/2 (corrupt marker) may be deleted from disk!
  assert.ok(existsSync(s1.path), 'shrinkIdlePool must NOT delete unmarked orphan-origin slot _j/1 from disk');
  assert.ok(existsSync(s2.path), 'shrinkIdlePool must NOT delete corrupt-marker slot _j/2 from disk');
  assert.equal(readFileSync(slotOwnerMarkerPath(s2.path), 'utf8'), '{corrupt json!!!', 'corrupt marker must not be overwritten or deleted');
  assert.ok(instB.warnings.some((w) => w.includes('_j/1')), 'should log warning for skipped unmarked orphan slot');
  assert.ok(instB.warnings.some((w) => w.includes('_j/2')), 'should log warning for skipped corrupt-marker slot');
  // Also assert readSlotOwnerMarker explicitly distinguishes missing / corrupt / valid
  assert.equal(readSlotOwnerMarker(s1.path)?.status, 'missing');
  assert.equal(readSlotOwnerMarker(s2.path)?.status, 'corrupt');
  assert.equal(readSlotOwnerMarker(jB.cwd)?.status, 'valid');
});

// ---------------------------------------------------------------------------
// M2-Path A: 桌面版槽位带桌面版标记，另一实例旧状态登记为 idle -> 派写单和核验单都不复用、不覆写标记
// ---------------------------------------------------------------------------
test('M2-A: foreign-marked idle slot in instance B registry is never reused or overwritten by write/verify dispatch', async (t) => {
  const base = makeTempDir(t, 'conductor-m2a-');
  const repo = path.join(base, 'repo');
  const wtRoot = path.join(base, 'wt-root');
  const stateDirA = path.join(base, 'state-desktop');
  const stateDirB = path.join(base, 'state-headless');
  initGitRepo(repo);
  mkdirSync(stateDirA, { recursive: true });
  mkdirSync(stateDirB, { recursive: true });

  const stateJobs = new Map();
  const callerA = { agent: { id: 'session-m2a00001-0', session: { header: { cwd: repo }, log: [] } } };
  const acceptance = ['更新文件'];

  const instA = createPluginInstance({
    config: { stateDir: stateDirA, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 6 } },
    stateJobs,
  });
  t.after(() => instA.dispose());

  const r1 = await instA.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, callerA);
  const j1 = stateJobs.get(r1.job_id);
  writeFileSync(path.join(j1.cwd, 'src', 'a.txt'), 'desktop-edit-0\n');
  execFileSync('git', ['add', '-A'], { cwd: j1.cwd, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'A-0'], { cwd: j1.cwd, windowsHide: true });
  j1.status = 'completed'; j1.execution_status = 'completed';
  j1.worktree_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: j1.cwd, encoding: 'utf8', windowsHide: true }).trim();
  j1.files_changed = [{ path: 'src/a.txt' }]; j1.structured = okReport();
  await instA.tools.codex_status.execute({ job_id: j1.job_id }, callerA);

  const slotsA = JSON.parse(readFileSync(path.join(stateDirA, 'job-worktrees.json'), 'utf8')).slots;
  const s1 = Object.values(slotsA).find((s) => s.slot_id === '_j/1');
  const desktopKey = pathKey(resolveRealPath(stateDirA));

  // Write dispatch (acquireJobWorktree) & verify dispatch (checkoutVerifyWorktree) MUST NOT reuse _j/1 or overwrite its Desktop marker!
  const acqWrite = await acquireJobWorktree({
    repo,
    root: wtRoot,
    convBranch: s1.conv_branch,
    jobBranch: 'job/m2b/testwrite',
    existingSlots: [{ ...s1, status: 'idle', owner: null }],
    ownerStateDir: stateDirB,
  });
  assert.notEqual(acqWrite.slot_id, '_j/1', 'Path A (write): instance B must NOT reuse Desktop-marked idle slot _j/1');
  assert.equal(
    JSON.parse(readFileSync(slotOwnerMarkerPath(s1.path), 'utf8')).state_dir_key,
    desktopKey,
    'Path A (write): Desktop marker on _j/1 must NOT be overwritten by instance B',
  );

  const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: s1.path, encoding: 'utf8', windowsHide: true }).trim();
  const acqVerify = await checkoutVerifyWorktree({
    repo,
    root: wtRoot,
    commit: headCommit,
    existingSlots: [{ ...s1, status: 'idle', owner: null, commit: headCommit }],
    preferredSlot: { ...s1, status: 'idle', owner: null, commit: headCommit },
    ownerStateDir: stateDirB,
  });
  assert.notEqual(acqVerify.slot_id, '_j/1', 'Path A (verify): instance B must NOT reuse Desktop-marked preferred/idle slot _j/1');
  assert.equal(
    JSON.parse(readFileSync(slotOwnerMarkerPath(s1.path), 'utf8')).state_dir_key,
    desktopKey,
    'Path A (verify): Desktop marker on _j/1 must NOT be overwritten by instance B',
  );
});

// ---------------------------------------------------------------------------
// M2-Path B: 另一实例对账步骤 2 遇到桌面版槽位（retained、merge_blocked、残缺 idle）以及 close，不回收、不删除
// ---------------------------------------------------------------------------
test('M2-B: instance B reconcileJobSlots step 2 and codex_worktree(close) never recycle or delete Desktop-marked retained/merge_blocked/broken-idle slots', async (t) => {
  const base = makeTempDir(t, 'conductor-m2b-');
  const repo = path.join(base, 'repo');
  const wtRoot = path.join(base, 'wt-root');
  const stateDirA = path.join(base, 'state-desktop');
  const stateDirB = path.join(base, 'state-headless');
  initGitRepo(repo);
  mkdirSync(stateDirA, { recursive: true });
  mkdirSync(stateDirB, { recursive: true });

  const stateJobs = new Map();
  const callerA = { agent: { id: 'session-m2a00001-0', session: { header: { cwd: repo }, log: [] } } };
  const callerB = { agent: { id: 'session-m2b00002-0', session: { header: { cwd: repo }, log: [] } } };
  const acceptance = ['更新文件'];

  const instA = createPluginInstance({
    config: { stateDir: stateDirA, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 6 } },
    stateJobs,
  });
  t.after(() => instA.dispose());

  const r1 = await instA.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, callerA);
  const r2 = await instA.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, callerA);
  const r3 = await instA.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'c.txt')}`, acceptance, write: true, scope: ['src/c.txt'] }, callerA);
  const jobsA = [stateJobs.get(r1.job_id), stateJobs.get(r2.job_id), stateJobs.get(r3.job_id)];
  for (const [idx, rel] of [[0, 'src/a.txt'], [1, 'src/b.txt'], [2, 'src/c.txt']]) {
    const j = jobsA[idx];
    writeFileSync(path.join(j.cwd, rel), `desktop-edit-${idx}\n`);
    execFileSync('git', ['add', '-A'], { cwd: j.cwd, windowsHide: true });
    execFileSync('git', ['commit', '-q', '-m', `A-${idx}`], { cwd: j.cwd, windowsHide: true });
    j.status = 'completed'; j.execution_status = 'completed';
    j.worktree_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: j.cwd, encoding: 'utf8', windowsHide: true }).trim();
    j.files_changed = [{ path: rel }]; j.structured = okReport();
    await instA.tools.codex_status.execute({ job_id: j.job_id }, callerA);
  }

  const slotsA = JSON.parse(readFileSync(path.join(stateDirA, 'job-worktrees.json'), 'utf8')).slots;
  const s1 = Object.values(slotsA).find((s) => s.slot_id === '_j/1');
  const s2 = Object.values(slotsA).find((s) => s.slot_id === '_j/2');
  const s3 = Object.values(slotsA).find((s) => s.slot_id === '_j/3');
  const desktopKey = pathKey(resolveRealPath(stateDirA));

  // Mutate _j/1 to a distinct branch so any recycle switches HEAD; remove .git from _j/3 to simulate broken idle slot!
  const s1Branch = 'job/m2a00001/keepme';
  execFileSync('git', ['checkout', '-q', '-b', s1Branch], { cwd: s1.path, windowsHide: true });
  rmSync(path.join(s3.path, '.git'), { force: true });

  writeFileSync(path.join(stateDirB, 'job-worktrees.json'), JSON.stringify({
    slots: {
      [`${pathKey(repo)}::_j/1`]: {
        ...s1,
        status: 'retained',
        owner: 'orphan-_j/1',
        branch: s1Branch,
        retained_reason: 'orphan:runner_unavailable',
        job_id: null,
      },
      [`${pathKey(repo)}::_j/2`]: {
        ...s2,
        status: 'merge_blocked',
        owner: 'wj-foreign-2',
        retained_reason: 'blocked',
        job_id: null,
      },
      [`${pathKey(repo)}::_j/3`]: {
        ...s3,
        status: 'idle',
        owner: null,
        verify_job_ids: [],
      },
    },
  }, null, 2));

  const instB = createPluginInstance({
    config: { stateDir: stateDirB, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 6 } },
    stateJobs,
  });
  t.after(() => instB.dispose());

  // Wait for startup reconcileJobSlots step 2 to finish
  await new Promise((resolve) => setTimeout(resolve, 900));

  // Verify Path B: NONE of Desktop's 3 slots were recycled or deleted on disk!
  const s1HeadAfter = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: s1.path, encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(s1HeadAfter, s1Branch, 'Path B: Desktop retained slot _j/1 must NOT be recycled (branch must remain intact)');
  assert.ok(existsSync(s2.path), 'Path B: Desktop merge_blocked slot _j/2 must remain intact on disk');
  assert.ok(existsSync(s3.path), 'Path B: Desktop broken idle slot _j/3 must NOT be deleted by instance B reconcileBrokenSlot');
  assert.equal(JSON.parse(readFileSync(slotOwnerMarkerPath(s1.path), 'utf8')).state_dir_key, desktopKey);
  assert.equal(JSON.parse(readFileSync(slotOwnerMarkerPath(s2.path), 'utf8')).state_dir_key, desktopKey);
  assert.equal(JSON.parse(readFileSync(slotOwnerMarkerPath(s3.path), 'utf8')).state_dir_key, desktopKey);

  // Also test codex_worktree(close) in Instance B does NOT delete Desktop-marked _j/1 even if conv_branch matches!
  const convClosePath = path.join(wtRoot, 'b-close-conv');
  execFileSync('git', ['worktree', 'add', '-b', 'conv/m2b00002', convClosePath, 'main'], { cwd: repo, windowsHide: true });
  writeFileSync(path.join(stateDirB, 'session-worktrees.json'), JSON.stringify({
    [`${callerB.agent.id}::${pathKey(repo)}`]: {
      status: 'open',
      repo,
      branch: 'conv/m2b00002',
      base_branch: 'main',
      path: convClosePath,
    },
  }, null, 2));
  writeFileSync(path.join(stateDirB, 'job-worktrees.json'), JSON.stringify({
    slots: {
      [`${pathKey(repo)}::_j/1`]: {
        ...s1,
        status: 'idle',
        owner: null,
        conv_branch: 'conv/m2b00002',
        verify_job_ids: [],
      },
    },
  }, null, 2));

  await instB.tools.codex_worktree.execute({ action: 'close' }, callerB);
  assert.ok(existsSync(s1.path), 'codex_worktree(close) in instance B must NOT remove Desktop-marked slot _j/1');
  assert.equal(JSON.parse(readFileSync(slotOwnerMarkerPath(s1.path), 'utf8')).state_dir_key, desktopKey);
});

// ---------------------------------------------------------------------------
// 回归: 桌面版自己正常登记、没有标记的老槽位照常复用/补写标记/收缩；桌面版自己带标记的孤儿槽位崩溃后照常恢复
// ---------------------------------------------------------------------------
test('F4 regression: Desktop legacy unmarked normally-registered slot is reused (backfilling marker) and shrunk normally; own marked orphan recovers after crash', async (t) => {
  const base = makeTempDir(t, 'conductor-f4-reg-');
  const repo = path.join(base, 'repo');
  const wtRoot = path.join(base, 'wt-root');
  const stateDir = path.join(base, 'state-desktop');
  initGitRepo(repo);
  mkdirSync(stateDir, { recursive: true });

  const stateJobs = new Map();
  const caller = { agent: { id: 'session-reg00001-0', session: { header: { cwd: repo }, log: [] } } };
  const acceptance = ['更新目标文件'];

  const inst1 = createPluginInstance({
    config: { stateDir, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 6 } },
    stateJobs,
  });
  t.after(() => inst1.dispose());

  // 1. Create 2 normal slots (_j/1, _j/2) and settle both to idle
  const r1 = await inst1.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
  const r2 = await inst1.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'b.txt')}`, acceptance, write: true, scope: ['src/b.txt'] }, caller);
  const j1 = stateJobs.get(r1.job_id);
  const j2 = stateJobs.get(r2.job_id);
  for (const [j, rel] of [[j1, 'src/a.txt'], [j2, 'src/b.txt']]) {
    writeFileSync(path.join(j.cwd, rel), 'reg-1\n');
    execFileSync('git', ['add', '-A'], { cwd: j.cwd, windowsHide: true });
    execFileSync('git', ['commit', '-q', '-m', 'R'], { cwd: j.cwd, windowsHide: true });
    j.status = 'completed'; j.execution_status = 'completed';
    j.worktree_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: j.cwd, encoding: 'utf8', windowsHide: true }).trim();
    j.files_changed = [{ path: rel }]; j.structured = okReport();
    await inst1.tools.codex_status.execute({ job_id: j.job_id }, caller);
  }

  const slotFile = path.join(stateDir, 'job-worktrees.json');
  const slots1 = JSON.parse(readFileSync(slotFile, 'utf8')).slots;
  const s1 = Object.values(slots1).find((s) => s.slot_id === '_j/1');
  const s2 = Object.values(slots1).find((s) => s.slot_id === '_j/2');

  // Remove markers from BOTH _j/1 and _j/2 to simulate legacy Desktop slots created before 0.9.258
  rmSync(slotOwnerMarkerPath(s1.path), { force: true });
  rmSync(slotOwnerMarkerPath(s2.path), { force: true });
  assert.equal(existsSync(slotOwnerMarkerPath(s1.path)), false);

  // 2. Desktop dispatches a new write job -> MUST reuse legacy unmarked _j/1 and backfill its owner marker!
  const r3 = await inst1.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
  const j3 = stateJobs.get(r3.job_id);
  assert.equal(pathKey(j3.cwd), pathKey(s1.path), 'Desktop must reuse its own legacy unmarked slot _j/1');
  assert.equal(existsSync(slotOwnerMarkerPath(s1.path)), true, 'reusing Desktop legacy slot must backfill owner marker');
  const backfilled = JSON.parse(readFileSync(slotOwnerMarkerPath(s1.path), 'utf8'));
  assert.equal(backfilled.state_dir_key, pathKey(resolveRealPath(stateDir)));

  // Finish j3, then start r4 on _j/1 (newest vs older: first start r4 while _j/1 is older, OR backdate _j/2 AFTER r4 acquires _j/1!)
  j3.status = 'cancelled'; j3.execution_status = 'cancelled';
  await inst1.tools.codex_status.execute({ job_id: j3.job_id }, caller);

  const inst2 = createPluginInstance({
    config: { stateDir, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 1 } },
    stateJobs,
  });
  t.after(() => inst2.dispose());

  // Make _j/1 older than _j/2 momentarily? No: start r4 on _j/1 (first push _j/2 updated_at slightly into future so r4 picks _j/1),
  // then while r4 holds _j/1, backdate _j/2 past IDLE_SHRINK_AGE_MS, then finish r4 -> shrinkIdlePool shrinks legacy unmarked _j/2!
  const rawSlotsBeforeR4 = JSON.parse(readFileSync(slotFile, 'utf8'));
  const futureTs = new Date(Date.now() + 60_000).toISOString();
  for (const k of Object.keys(rawSlotsBeforeR4.slots)) {
    if (rawSlotsBeforeR4.slots[k].slot_id === '_j/2') rawSlotsBeforeR4.slots[k].updated_at = futureTs;
  }
  writeFileSync(slotFile, JSON.stringify(rawSlotsBeforeR4, null, 2));

  const r4 = await inst2.tools.codex_run.execute({ task: `编辑 ${path.join(repo, 'src', 'a.txt')}`, acceptance, write: true, scope: ['src/a.txt'] }, caller);
  const j4 = stateJobs.get(r4.job_id);
  assert.equal(pathKey(j4.cwd), pathKey(s1.path), 'r4 should occupy _j/1 while _j/2 stays idle');

  const rawSlotsDuringR4 = JSON.parse(readFileSync(slotFile, 'utf8'));
  const oldTs = new Date(Date.now() - 40 * 60_000).toISOString();
  for (const k of Object.keys(rawSlotsDuringR4.slots)) {
    if (rawSlotsDuringR4.slots[k].slot_id === '_j/2') rawSlotsDuringR4.slots[k].updated_at = oldTs;
  }
  writeFileSync(slotFile, JSON.stringify(rawSlotsDuringR4, null, 2));

  writeFileSync(path.join(j4.cwd, 'src', 'a.txt'), 'reg-4\n');
  execFileSync('git', ['add', '-A'], { cwd: j4.cwd, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'R4'], { cwd: j4.cwd, windowsHide: true });
  j4.status = 'completed'; j4.execution_status = 'completed';
  j4.worktree_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: j4.cwd, encoding: 'utf8', windowsHide: true }).trim();
  j4.files_changed = [{ path: 'src/a.txt' }]; j4.structured = okReport();
  await inst2.tools.codex_status.execute({ job_id: j4.job_id }, caller);
  assert.equal(existsSync(s2.path), false, 'Desktop must still shrink its own normally-registered legacy unmarked slot _j/2');

  // 3. Simulate Desktop crash losing marked _j/1 from job-worktrees.json -> Desktop restart recovers _j/1!
  writeFileSync(slotFile, JSON.stringify({ slots: {} }, null, 2));
  const inst3 = createPluginInstance({
    config: { stateDir, workspaces: [base], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true, maxJobPool: 6 } },
    stateJobs,
  });
  t.after(() => inst3.dispose());

  const recovered = await waitUntilCond(() => {
    try {
      const s = Object.values(JSON.parse(readFileSync(slotFile, 'utf8')).slots).find((x) => x.slot_id === '_j/1');
      return s?.status === 'idle';
    } catch { return false; }
  }, 6_000);
  assert.ok(recovered, 'Desktop must recover its own marked orphan slot _j/1 after crash');
});

// ---------------------------------------------------------------------------
// S1: writeSlotOwnerMarker 直接用 resolveRealPath 处理 /mnt/<盘> 路径，不再被 path.resolve 破坏
// ---------------------------------------------------------------------------
test('S1: writeSlotOwnerMarker preserves /mnt/<drive> paths via resolveRealPath without mangling drive prefix', { skip: process.platform !== 'win32' }, (t) => {
  const root = makeTempDir(t, 'conductor-s1-');
  const slotPath = path.join(root, '_j', '1');
  const realStateDir = path.join(root, 'state-dir');
  mkdirSync(slotPath, { recursive: true });
  mkdirSync(realStateDir, { recursive: true });

  const resolvedReal = resolveRealPath(realStateDir);
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(resolvedReal);
  assert.ok(m, `expected Windows drive path, got: ${resolvedReal}`);
  const wslStateDir = `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;

  const wrote = writeSlotOwnerMarker(slotPath, wslStateDir, '_j/1');
  assert.equal(wrote, true);
  const raw = JSON.parse(readFileSync(slotOwnerMarkerPath(slotPath), 'utf8'));
  const expectedKey = pathKey(resolvedReal);
  assert.equal(raw.state_dir_key, expectedKey, `WSL /mnt path must resolve to ${expectedKey}, got ${raw.state_dir_key}`);
  assert.ok(!raw.state_dir_key.includes('/mnt/'), `state_dir_key must not contain mangled /mnt/ prefix: ${raw.state_dir_key}`);
  const readBack = readSlotOwnerMarker(slotPath);
  assert.equal(readBack?.status, 'valid');
  assert.equal(readBack?.state_dir_key, expectedKey);
});

// ---------------------------------------------------------------------------
// S3: handOver catch 兜底过滤 inherited_state.state 为 done/dropped 的目的，并加上实时状态查询失败提示句
// ---------------------------------------------------------------------------
test('S3: handOver catch fallback filters inherited_state done/dropped intents and prepends live-query-failed warning notice', async (t) => {
  const root = makeTempDir(t, 'conductor-s3-');
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir, { recursive: true });

  const aliases = createAliases(stateDir);
  const intentStore = createIntentStore(stateDir);
  const from = 'session-from-s3';
  const to = 'session-to-s3';

  intentStore.open(from, {
    utterance: { u: 'u1', text: '把配置全部装好', at: '2026-12-07T08:00:00.000Z' },
    quote: '把配置全部装好',
    tag: '配置装好',
  });
  intentStore.open(from, {
    utterance: { u: 'u2', text: '跑完回归测试', at: '2026-12-07T08:01:00.000Z' },
    quote: '跑完回归测试',
    tag: '回归测试',
  });
  intentStore.open(from, {
    utterance: { u: 'u3', text: '旧方案不做了', at: '2026-12-07T08:02:00.000Z' },
    quote: '旧方案不做了',
    tag: '旧方案',
  });

  // Inject inherited_state.state = 'done' on I2 and 'dropped' on I3 in persisted session-intents.json
  const intentFile = path.join(stateDir, 'session-intents.json');
  const rawIntents = JSON.parse(readFileSync(intentFile, 'utf8'));
  rawIntents[from].intents.find((i) => i.id === 'I2').inherited_state = { state: 'done', state_label: '完成' };
  rawIntents[from].intents.find((i) => i.id === 'I3').inherited_state = { state: 'dropped', state_label: '作废' };
  writeFileSync(intentFile, JSON.stringify(rawIntents, null, 2));

  const delivered = [];
  const makeAgent = (id) => ({
    id,
    status: 'idle',
    session: { header: { id, cwd: root }, log: [] },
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

  const res = await handOver(ctx, {
    aliases,
    intentStore,
    mergeHealthStore: { all() { throw new Error('boom'); } },
    directory: stateDir,
    sessionJobs: async () => [],
    pendingOf: () => ({ unverified: [], needsChanges: [], unreviewed: [], running: [] }),
    since: 0,
    deliverWaitMs: 50,
  }, { from, to, origin: 'panel', requestedAt: new Date().toISOString() });

  assert.equal(res.status, 'handed_over');
  assert.equal(delivered.length, 1);
  const briefText = delivered[0].content[0].text;
  assert.ok(
    briefText.includes('实时状态查询失败，以下清单可能包含已完成目的，请先调用 codex_intent(action="list") 核对'),
    `fallback brief must include live-query-failed notice, got:\n${briefText}`,
  );
  assert.ok(briefText.includes('I1｜配置装好'), 'active I1 must appear');
  assert.ok(!briefText.includes('I2｜回归测试'), 'intent with inherited_state.state="done" must be filtered out');
  assert.ok(!briefText.includes('I3｜旧方案'), 'intent with inherited_state.state="dropped" must be filtered out');
});

// ---------------------------------------------------------------------------
// S4: pending:false 负面缓存透传 + mergeConversation('nothing') 刷新 last_merge，旧分支干净后目的栏不再显示“排队（等旧分支合并）”
// ---------------------------------------------------------------------------
test('S4: once legacy conv branch is clean (pending:false negative cache or merge status="nothing"), intent dock stops showing "排队（等旧分支合并）"', async (t) => {
  const root = makeTempDir(t, 'conductor-s4-');
  const repo = path.join(root, 'repo-s4');
  const wtRoot = path.join(root, 'wt-root');
  const stateDir = path.join(root, 'state');
  const git = initGitRepo(repo);
  mkdirSync(stateDir, { recursive: true });

  // Part A: buildSessionIntents directly with stale blocked last_merge & legacy completed job, overridden by newer pending:false cache
  const sidA = 'session-s4a00001-0';
  const convBranchA = 'conv/s4a00001';
  const intentStore = createIntentStore(stateDir);
  intentStore.open(sidA, {
    utterance: { u: 'u1', text: '把配置模板更新好', at: '2026-12-07T09:00:00.000Z' },
    quote: '把配置模板更新好',
    tag: '配置模板更新',
  });
  const oldMergeAt = new Date(Date.now() - 120_000).toISOString();
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sidA}::${pathKey(repo)}`]: {
      status: 'open',
      repo,
      branch: convBranchA,
      base_branch: 'main',
      path: path.join(wtRoot, 's4a-conv'),
      last_merge: { status: 'conflict', at: oldMergeAt },
    },
  }, null, 2));
  const oldLegacyJob = {
    job_id: 'job-legacy-old',
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'verified',
    finished_at: Math.floor((Date.now() - 120_000) / 1000),
    context: { owner: sidA, write: true, routing: { worktree_repo: repo, worktree_conv_branch: convBranchA } },
  };

  // Without negative cache -> still shows 排队（等旧分支合并）
  const snapBefore = await buildSessionIntents({
    sessionId: sidA,
    stateDirectory: stateDir,
    intentStore,
    jobs: [oldLegacyJob],
    intentBranchAheadFn: async () => ({ exists: false, ahead: 0 }),
  });
  assert.equal(snapBefore.intents[0].state_label, '排队（等旧分支合并）');

  // With newer pending:false cache entry (and no blocking slot) -> treated as clean, shows plain 排队!
  const snapCleanCache = await buildSessionIntents({
    sessionId: sidA,
    stateDirectory: stateDir,
    intentStore,
    jobs: [oldLegacyJob],
    pendingLegacyConvs: [{ repo, branch: convBranchA, pending: false, reason: 'clean', checkedAt: Date.now() }],
    intentBranchAheadFn: async () => ({ exists: false, ahead: 0 }),
  });
  assert.equal(snapCleanCache.intents[0].state, 'queued');
  assert.equal(snapCleanCache.intents[0].state_label, '排队', 'newer pending:false cache must clear legacy waiting label');

  // Also verify last_merge.status === 'nothing' is treated as cleared just like 'merged'
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sidA}::${pathKey(repo)}`]: {
      status: 'open',
      repo,
      branch: convBranchA,
      base_branch: 'main',
      path: path.join(wtRoot, 's4a-conv'),
      last_merge: { status: 'nothing', at: new Date().toISOString() },
    },
  }, null, 2));
  const snapNothing = await buildSessionIntents({
    sessionId: sidA,
    stateDirectory: stateDir,
    intentStore,
    jobs: [oldLegacyJob],
    intentBranchAheadFn: async () => ({ exists: false, ahead: 0 }),
  });
  assert.equal(snapNothing.intents[0].state_label, '排队', 'last_merge.status="nothing" must clear legacy waiting label');

  // Part B: End-to-end mergeConversation returning 'nothing' refreshes entry.last_merge and clears label via codex_intent(list)!
  const stateDirB = path.join(root, 'state-b');
  mkdirSync(stateDirB, { recursive: true });
  const sidB = 'session-s4b00002-0';
  const convB = 'conv/s4b00002';
  const convWtB = path.join(wtRoot, 's4b-conv');
  mkdirSync(wtRoot, { recursive: true });
  git('worktree', 'add', '-b', convB, convWtB, 'main');
  // Seed stale blocked last_merge in session-worktrees.json (branch itself is already clean / 0 ahead of main)
  writeFileSync(path.join(stateDirB, 'session-worktrees.json'), JSON.stringify({
    [`${sidB}::${pathKey(repo)}`]: {
      status: 'open',
      repo,
      branch: convB,
      base_branch: 'main',
      path: convWtB,
      last_merge: { status: 'conflict', at: oldMergeAt },
    },
  }, null, 2));
  const logB = [{
    type: 'user/message',
    time: Date.now(),
    data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '把 src/a.txt 更新一下' }] },
  }];
  const callerB = { agent: { id: sidB, session: { header: { id: sidB, cwd: repo }, log: logB } } };
  const instB = createPluginInstance({
    config: { stateDir: stateDirB, workspaces: [root], worktree: { repos: [repo], root: wtRoot, maxUntracked: 10, perJob: true } },
  });
  t.after(() => instB.dispose());

  await instB.tools.codex_intent.execute({ action: 'open', quote: '把 src/a.txt 更新一下', tag: 'a.txt更新' }, callerB);
  const beforeMerge = await instB.tools.codex_intent.execute({ action: 'list' }, callerB);
  assert.equal(beforeMerge.intents[0].state_label, '排队（等旧分支合并）');

  // Run codex_worktree(merge) -> returns status: 'nothing' -> refreshes last_merge & sets pending:false cache
  await instB.tools.codex_worktree.execute({ action: 'merge' }, callerB);
  const swAfter = JSON.parse(readFileSync(path.join(stateDirB, 'session-worktrees.json'), 'utf8'));
  const wtEntryAfter = Object.values(swAfter)[0];
  assert.equal(wtEntryAfter.last_merge?.status, 'nothing', 'mergeConversation("nothing") must refresh entry.last_merge.status to "nothing"');

  const afterMerge = await instB.tools.codex_intent.execute({ action: 'list' }, callerB);
  assert.equal(afterMerge.intents[0].state, 'queued');
  assert.equal(afterMerge.intents[0].state_label, '排队', 'after legacy branch is clean, intent dock must no longer show "排队（等旧分支合并）"');
});
