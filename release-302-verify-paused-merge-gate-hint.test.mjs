import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';

test('0.9.302: verifyPaused mergeGate annotates closed continuation successors and guides accepted_deviations closeout', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-302-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = path.join(root, 'repo');
  const wtRoot = path.join(root, 'worktrees');
  const stateDir = path.join(root, 'state');
  mkdirSync(repo, { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

  const wtPath = path.join(wtRoot, 'conv1');
  execFileSync('git', ['worktree', 'add', '-b', 'conv/conv1', wtPath, 'main'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(path.join(wtPath, 'a.txt'), 'v2\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: wtPath, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'wt'], { cwd: wtPath, stdio: 'ignore' });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtPath, encoding: 'utf8' }).trim();

  const owner = 'session-302';
  const wtKey = `${owner}::${repo.toLowerCase().replace(/\\/g, '/')}`;
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [wtKey]: { status: 'open', repo, path: wtPath, branch: 'conv/conv1', base_branch: 'main', links: [] },
  }));

  const jobs = [
    {
      job_id: 'W-1',
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'needs_changes',
      cwd: wtPath,
      scope: ['a.txt'],
      worktree_commit: commit,
      started_at: 1000,
      finished_at: 1100,
      context: { owner, write: true, worktree_repo: repo, worktree_path: wtPath, worktree_branch: 'conv/conv1', worktree_conv_branch: 'conv/conv1' },
    },
    {
      job_id: 'W-2',
      parent_job_id: 'W-1',
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'accepted_deviations',
      cwd: wtPath,
      scope: ['a.txt'],
      worktree_commit: commit,
      started_at: 1200,
      finished_at: 1300,
      context: { owner, write: true, continuation: { parent_job_id: 'W-1' }, worktree_repo: repo, worktree_path: wtPath, worktree_branch: 'conv/conv1', worktree_conv_branch: 'conv/conv1' },
    },
    {
      job_id: 'W-3',
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'needs_changes',
      cwd: wtPath,
      scope: ['a.txt'],
      worktree_commit: commit,
      started_at: 1400,
      finished_at: 1500,
      context: { owner, write: true, worktree_repo: repo, worktree_path: wtPath, worktree_branch: 'conv/conv1', worktree_conv_branch: 'conv/conv1' },
    },
  ];

  const tools = new Map();
  const ctx = {
    tools: { register: (d) => { tools.set(d.name, d); return () => tools.delete(d.name); }, guard: () => () => {} },
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => d?.(); },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: () => undefined,
  };
  apply(ctx, {
    stateDir,
    verifyPaused: true,
    workspaces: [repo],
    worktree: { repos: [repo], root: wtRoot, perJob: false },
  }, async () => ({ total: jobs.length, next_offset: null, jobs }));

  const res = await tools.get('codex_worktree').execute({ action: 'merge' }, { agent: { id: owner } });
  const note = res.worktrees[0].note;
  assert.match(note, /W-1（后续轮 W-2 已结案）/, 'superseded needs_changes parent must be annotated with closed successor');
  assert.match(note, /、W-3。/, 'standalone needs_changes job must keep plain job id');
  assert.match(note, /codex_review 记 accepted_deviations/, 'verifyPaused merge gate must include accepted_deviations guidance');
});
