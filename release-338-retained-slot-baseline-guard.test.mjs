import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });

function makeFixture(t, label) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), `conductor-r338-${label}-`)));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = path.join(base, 'repo');
  const stateDir = path.join(base, 'state');
  git(base, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(path.join(repo, 'shared.txt'), 'line1\nline2\n');
  git(repo, 'add', 'shared.txt');
  git(repo, 'commit', '-q', '-m', 'init');

  const tools = new Map();
  const stateJobs = new Map();
  let seq = 0;
  const run = async (_cfg, argv, { stdin } = {}) => {
    const cmd = argv[0];
    if (cmd === 'start') {
      const id = `JOB-R338-${++seq}`;
      const payload = JSON.parse(stdin || '{}');
      const cwd = argv[argv.indexOf('--cwd') + 1];
      const job = {
        job_id: id,
        status: 'running',
        execution_status: 'running',
        cwd,
        context: payload.context,
        files_changed: [],
        started_at: Date.now() / 1000,
      };
      stateJobs.set(id, job);
      return { status: 'running', job_id: id };
    }
    if (cmd === 'status') {
      const job = stateJobs.get(argv[1]);
      return job ? { ...job } : { status: 'failed', error_kind: 'unknown_job' };
    }
    if (cmd === 'list') {
      return { total: stateJobs.size, next_offset: null, jobs: [...stateJobs.values()] };
    }
    if (cmd === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    return { status: 'completed' };
  };
  const ctx = {
    tools: { register: d => { tools.set(d.name, d); return () => tools.delete(d.name); }, guard: () => () => {} },
    on: () => () => {},
    effect: fn => { const d = fn(); return () => d?.(); },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    get: () => undefined,
  };
  apply(ctx, {
    stateDir,
    workspaces: [base],
    allowHostAccess: true,
    defaultHostAccess: true,
    closeoutGuard: false,
    autoVerify: 'off',
    worktree: { repos: [repo], root: path.join(base, 'worktrees'), maxUntracked: 10, perJob: true },
  }, run);

  const sessionId = 'session-r3380001-0';
  const exec = { agent: { id: sessionId, session: { header: { cwd: repo }, log: [] } } };
  const readSlots = () => JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots;
  const writeSlots = (slots) => writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify({ slots }, null, 2));
  return { base, repo, stateDir, tools, stateJobs, exec, readSlots, writeSlots };
}

test('0.9.338: pinned codex_run sets worktree_retained_head ONLY for attributed merge_blocked:job_dirty, never for unattributed/rogue retained slots', async (t) => {
  const h = makeFixture(t, 'retained');
  const r1 = await h.tools.get('codex_run').execute({
    task: '写入初始交付文件并提交到独立槽位',
    acceptance: ['文件已落盘'],
    write: true,
    cwd: h.repo,
    scope: ['shared.txt'],
  }, h.exec);
  const j1 = h.stateJobs.get(r1.job_id);
  const slotPath = j1.context.routing.worktree_path;
  const initialBase = j1.context.routing.worktree_base;

  writeFileSync(path.join(slotPath, 'shared.txt'), 'committed-change\n');
  git(slotPath, 'add', 'shared.txt');
  git(slotPath, 'commit', '-q', '-m', 'slot commit');
  const newHead = git(slotPath, 'rev-parse', 'HEAD').trim();
  assert.notEqual(newHead, initialBase);

  const slots = h.readSlots();
  const [slotKey, baseSlot] = Object.entries(slots).find(([, s]) => s.path === slotPath);

  // 1) Unattributed retained slot (commit=null, like _j/43) and ignored_clash must NOT receive bypass head tokens.
  for (const guarded of [
    { ...baseSlot, status: 'retained', retained_reason: 'commit_error', commit: null, job_id: j1.job_id },
    { ...baseSlot, status: 'merge_blocked', retained_reason: 'ignored_clash', commit: newHead, job_id: j1.job_id },
    { ...baseSlot, status: 'merge_blocked', retained_reason: 'job_dirty', commit: '0'.repeat(40), job_id: j1.job_id },
  ]) {
    slots[slotKey] = guarded;
    h.writeSlots(slots);
    const r = await h.tools.get('codex_run').execute({
      task: '检查受保护保留槽位不注入基线放行标记',
      acceptance: ['完成检查'],
      write: true,
      cwd: slotPath,
      scope: ['shared.txt'],
    }, h.exec);
    const routing = h.stateJobs.get(r.job_id).context.routing;
    assert.equal(routing.worktree_selection, 'pinned');
    assert.equal(routing.worktree_base, initialBase);
    assert.equal(routing.worktree_conflict_head, undefined);
    assert.equal(routing.worktree_retained_head, undefined);
  }

  // 2) Attributed merge_blocked:job_dirty slot (slot.commit === HEAD, base ancestor of HEAD) receives worktree_retained_head.
  slots[slotKey] = {
    ...baseSlot,
    status: 'merge_blocked',
    retained_reason: 'job_dirty',
    commit: newHead,
    job_id: j1.job_id,
  };
  h.writeSlots(slots);
  const rDirty = await h.tools.get('codex_run').execute({
    task: '清理保留槽位未跟踪脏文件并复核',
    acceptance: ['槽位干净'],
    write: true,
    cwd: slotPath,
    scope: ['shared.txt'],
  }, h.exec);
  const dirtyRouting = h.stateJobs.get(rDirty.job_id).context.routing;
  assert.equal(dirtyRouting.worktree_selection, 'pinned');
  assert.equal(dirtyRouting.worktree_base, initialBase);
  assert.equal(dirtyRouting.worktree_conflict_head, undefined);
  assert.equal(dirtyRouting.worktree_retained_head, newHead);
});

test('0.9.338: pinned codex_run sets worktree_conflict_head ONLY for genuine conflict slot with MERGE_HEAD and matching slot.commit', async (t) => {
  const h = makeFixture(t, 'conflict');
  const r1 = await h.tools.get('codex_run').execute({
    task: '编辑共享文件第一份版本',
    acceptance: ['文件已落盘'],
    write: true,
    cwd: h.repo,
    scope: ['shared.txt'],
  }, h.exec);
  const r2 = await h.tools.get('codex_run').execute({
    task: '编辑共享文件第二份版本',
    acceptance: ['文件已落盘'],
    write: true,
    cwd: h.repo,
    scope: ['shared.txt'],
  }, h.exec);
  const j1 = h.stateJobs.get(r1.job_id);
  const j2 = h.stateJobs.get(r2.job_id);
  const convPath = j1.context.routing.worktree_lock_base;

  writeFileSync(path.join(j1.cwd, 'shared.txt'), 'A-change\nline2\n');
  git(j1.cwd, 'add', 'shared.txt');
  git(j1.cwd, 'commit', '-q', '-m', 'A');
  const commit1 = git(j1.cwd, 'rev-parse', 'HEAD').trim();
  git(convPath, 'merge', '--no-ff', '-m', 'merge j1', commit1);

  writeFileSync(path.join(j2.cwd, 'shared.txt'), 'B-change\nline2\n');
  git(j2.cwd, 'add', 'shared.txt');
  git(j2.cwd, 'commit', '-q', '-m', 'B');
  const commit2 = git(j2.cwd, 'rev-parse', 'HEAD').trim();
  assert.throws(() => git(j2.cwd, 'merge', '--no-ff', j2.context.routing.worktree_conv_branch));

  const slots = h.readSlots();
  const [slotKey, slot2] = Object.entries(slots).find(([, s]) => s.path === j2.cwd);

  // 1) Rogue conflict slot (commit=null) or ignored_clash must NOT receive worktree_conflict_head.
  for (const guarded of [
    { ...slot2, status: 'conflict', commit: null, retained_reason: 'conflict' },
    { ...slot2, status: 'conflict', commit: commit2, retained_reason: 'ignored_clash' },
  ]) {
    slots[slotKey] = guarded;
    h.writeSlots(slots);
    const r = await h.tools.get('codex_run').execute({
      task: '在不可信冲突槽位派普通写单',
      acceptance: ['冲突已解决'],
      write: true,
      cwd: j2.cwd,
      scope: ['shared.txt'],
    }, h.exec);
    const routing = h.stateJobs.get(r.job_id).context.routing;
    assert.equal(routing.worktree_conflict_head, undefined);
    assert.equal(routing.worktree_retained_head, undefined);
  }

  // 2) Genuine conflict slot (status=conflict, commit===HEAD, MERGE_HEAD present, base ancestor of HEAD) sets worktree_conflict_head.
  slots[slotKey] = {
    ...slot2,
    status: 'conflict',
    commit: commit2,
    retained_reason: 'conflict',
    conflict_files: ['shared.txt'],
    job_id: j2.job_id,
  };
  h.writeSlots(slots);

  const rFix = await h.tools.get('codex_run').execute({
    task: '原地解决共享文件合并冲突并保留两方内容',
    acceptance: ['冲突已解决且无冲突标记'],
    write: true,
    cwd: j2.cwd,
    scope: ['shared.txt'],
  }, h.exec);
  const jFix = h.stateJobs.get(rFix.job_id);
  assert.equal(jFix.cwd, j2.cwd);
  assert.equal(jFix.context.routing.worktree_conflict_head, commit2);
  assert.equal(jFix.context.routing.worktree_retained_head, undefined);
});
