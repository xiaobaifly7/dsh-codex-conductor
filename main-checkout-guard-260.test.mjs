import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { buildSessionIntents, createIntentStore } from './intent.mjs';
import { buildWorkspaceOverview, createMergeHealthStore, createPurposeStore } from './purpose.mjs';
import * as worktree from './worktree.mjs';

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }));
  return dir;
}

function initGitRepo(dir, files = { 'src/a.txt': 'init-a\n' }) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  git('config', 'core.autocrlf', 'false');
  for (const [rel, content] of Object.entries(files)) {
    const fp = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(fp), { recursive: true });
    writeFileSync(fp, content);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return git;
}

function userEvent(text, at = Date.now()) {
  return {
    type: 'user/message',
    time: at,
    data: {
      role: 'user',
      source: { kind: 'user', principal: { kind: 'owner' } },
      content: [{ type: 'text', text }],
    },
  };
}

function toWslMount(p) {
  const norm = String(p).replace(/\\/g, '/');
  const m = /^([A-Za-z]):(\/.*)?$/.exec(norm);
  return m ? `/mnt/${m[1].toLowerCase()}${m[2] ?? '/'}` : norm;
}

function sha256Text(s) {
  return createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

function createHarness({ config, sessionId, workDir, log = [], onStart = null }) {
  const tools = new Map();
  const dispatched = [];
  const jobs = new Map();
  let promptProvider = null;
  let seq = 0;

  const sessions = new Map([[sessionId, { id: sessionId, cwd: workDir, log }]]);
  const run = async (_cfg, argv, options = {}) => {
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : '';
      const job_id = `G260-${++seq}`;
      const record = {
        job_id,
        status: 'running',
        execution_status: 'running',
        thread_id: `th-${job_id}`,
        cwd,
        scope_paths: payload.scope ?? [],
        log_dir: `/runner/jobs/${job_id}`,
        context: payload.context,
        prompt: payload.prompt,
        started_at: Date.now() / 1000,
      };
      dispatched.push({ job_id, cwd, payload, argv });
      jobs.set(job_id, record);
      if (typeof onStart === 'function') await onStart(record, { payload, argv });
      return {
        job_id,
        status: record.status,
        ...(record.status !== 'running' ? {
          execution_status: record.execution_status,
          report: record.report,
          finished_at: record.finished_at,
          cwd: record.cwd,
          context: record.context,
        } : {}),
      };
    }
    if (argv[0] === 'status') {
      return jobs.get(argv[1]) ?? { status: 'failed', job_id: argv[1] };
    }
    if (argv[0] === 'list') {
      return { jobs: [...jobs.values()], total: jobs.size };
    }
    if (argv[0] === 'review') {
      const id = argv[1];
      const rec = jobs.get(id);
      if (rec) {
        const stIdx = argv.indexOf('--status');
        if (stIdx >= 0) rec.verification_status = argv[stIdx + 1];
      }
      return { ok: true, job_id: id };
    }
    return { status: 'ok' };
  };

  const services = {
    tools: {
      register: (def) => {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
      guard: () => () => {},
    },
    systemPrompt: {
      section: (def) => {
        if (def?.name === 'codex-conductor:planner') promptProvider = def.text;
        return () => {};
      },
    },
    settings: { register: () => () => {} },
    connection: { requestRejection: () => undefined },
    sessions: {
      get: (id) => sessions.get(id),
      list: () => [...sessions.values()],
    },
    agents: {
      get: (id) => {
        const s = sessions.get(id);
        return s ? { id, status: 'idle', session: s } : undefined;
      },
      list: () => [...sessions.entries()].map(([id, s]) => ({ id, status: 'idle', session: s })),
    },
    sessionQuery: {
      readSession: async (id) => ({ events: sessions.get(id)?.log ?? [] }),
      listSessions: async () => [{ header: { id: sessionId, cwd: workDir, createdAt: Date.now() } }],
    },
  };

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: services.tools,
    get: (name) => services[name],
    inject: () => {},
    on: () => () => {},
    effect: () => {},
  };

  apply(ctx, {
    autoVerify: 'off',
    closeoutGuard: false,
    taskBriefGuard: 'off',
    dispatchConsistency: false,
    convergenceGuard: false,
    waitSeconds: 0,
    ...config,
  }, run);

  const exec = { agent: { id: sessionId, cwd: workDir, session: { id: sessionId, cwd: workDir, log } } };
  const getSystemPrompt = () => (typeof promptProvider === 'function' ? promptProvider({ scope: { id: sessionId } }) : '');
  return { tools, dispatched, jobs, exec, getSystemPrompt };
}

function windowsShortPath(p) {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TARGET_DIR).ShortPath',
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, TARGET_DIR: p } }).trim();
    return out && existsSync(out) && out.toLowerCase() !== String(p).toLowerCase() ? out : null;
  } catch {
    return null;
  }
}

test('N6 missing input detection handles nested cwd, incomplete snapshots, shared files and explicit outputs', context => {
  const root = makeTempDir(context, 'conductor-input-refs-');
  const repo = path.join(root, 'source');
  const target = path.join(root, 'slot');
  const cwd = path.join(target, 'reports');
  const routing = { worktree_repo: repo, worktree_path: target };
  for (const base of [repo, target]) mkdirSync(path.join(base, 'reports'), { recursive: true });
  for (const name of ['v49.json', 'shared.json', 'output.md', '基线 报告.md']) writeFileSync(path.join(repo, 'reports', name), 'data');
  writeFileSync(path.join(cwd, 'shared.json'), 'shared');
  const check = (task, extra = {}) => worktree.missingWorktreeInputs({ task, acceptance: [], ...extra }, cwd, routing);
  assert.deepEqual(check('先读取 ./v49.json 和 shared.json，再输出结果。'), ['reports/v49.json']);
  assert.deepEqual(check('读取 `基线 报告.md` 后给出判断。'), ['reports/基线 报告.md']);
  assert.deepEqual(check(`请参考 ${toWslMount(path.join(target, 'reports', 'v49.json'))}。`), ['reports/v49.json']);
  assert.deepEqual(check('写入 output.md，禁止读取 v49.json。', { scope: ['output.md'] }), []);
  assert.deepEqual(check('读取 https://example.org/reports/v49.json 中的内容。'), []);
  assert.deepEqual(check('读取 shared.json。', { acceptance: ['核对 v49.json'], expect_blocked: [1] }), []);
});

test('N6 unavailable original inputs stop both conversation and per-job dispatch before start and release the slot', async context => {
  for (const perJob of [true, false]) {
    const root = makeTempDir(context, 'conductor-missing-input-');
    const repo = path.join(root, 'project name');
    const stateDir = path.join(root, 'state');
    const git = initGitRepo(repo, { 'src/main.txt': 'base', 'data/known.json': '{}', '.gitignore': 'cache/\n' });
    const report = 'data/基线 v49.md';
    const data = 'data/v49.json';
    const output = 'data/v50.md';
    for (const file of [report, data, output, 'data/other.json']) writeFileSync(path.join(repo, file), 'local only');
    git('add', '--', report);
    const harness = createHarness({ sessionId: 'session-01234567', workDir: repo, log: [userEvent('核对数据并写报告')],
      config: { stateDir, dispatchConsistency: true, workspaces: [root], worktree: { repos: [repo], root: path.join(root, 'trees'), perJob } } });
    await harness.tools.get('codex_intent').execute({ action: 'open', quote: '核对数据并写报告', tag: '核对数据' }, harness.exec);
    const dispatch = (task, acceptance) => harness.tools.get('codex_run').execute({ task, acceptance, write: true, intent_id: 'I1',
      cwd: repo, scope: [output], required_writes: [output] }, harness.exec);
    await assert.rejects(dispatch(`读取 "${path.join(repo, report)}"，在 ${output} 写报告。`, [`根据 ${data} 复算结果`]), error => {
      assert.match(error.message, /worktree.*缺少输入/);
      assert.ok(error.message.includes(report) && error.message.includes(data));
      assert.doesNotMatch(error.message, /other\.json|v50\.md|local only/);
      assert.match(error.message, /未启动/);
      return true;
    });
    assert.equal(harness.dispatched.length, 0);
    if (perJob) {
      const slots = Object.values(JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8')).slots);
      assert.ok(slots.length > 0 && slots.every(slot => slot.status === 'idle' && !slot.owner));
      assert.equal(existsSync(path.join(slots[0].path, data)), false);
    }
    const success = await dispatch(`读取 data/known.json，写入 ${output}。不要读取 data/other.json。`, ['复算结果完整']);
    assert.ok(success.job_id);
    assert.equal(harness.dispatched.length, 1);
    assert.equal(readFileSync(path.join(repo, output), 'utf8'), 'local only');
  }
});

test('item 1: cross-repo write and direct main-checkout write are rejected before dispatch, while read-only and dedicated-cwd writes succeed', async (t) => {
  const root = makeTempDir(t, 'guard260-item1-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'des v45');
  const otherDir = path.join(root, 'outside-dir');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  mkdirSync(otherDir, { recursive: true });
  initGitRepo(repoA, { 'src/a.txt': 'a\n' });
  initGitRepo(repoB, { 'resources/tool.yaml': 'name: tool\n' });

  // Also test symlink/junction inside repoA pointing to repoB
  const linkToB = path.join(repoA, 'link-to-b');
  try {
    symlinkSync(repoB, linkToB, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    // Fallback if symlink creation is restricted on host
  }

  const sessionId = 'session-11112222';
  const h = createHarness({
    sessionId,
    workDir: repoA,
    log: [userEvent('修改 repoA 和 des v45 的配置')],
    config: {
      stateDir,
      workspaces: [root],
      worktree: { repos: [repoA, repoB], root: wtRoot, perJob: true },
    },
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '修改 repoA 和 des v45 的配置', tag: '改配置' }, h.exec);

  const shortB = windowsShortPath(repoB);
  const crossScopeVariants = [
    path.join(repoB, 'resources', 'tool.yaml'),
    `${repoB.toUpperCase()}\\resources\\tool.yaml`,
    `${repoB}/`,
    toWslMount(path.join(repoB, 'resources', 'tool.yaml')),
    '../des v45/resources/tool.yaml',
    ...(shortB ? [path.join(shortB, 'resources', 'tool.yaml')] : []),
    ...(existsSync(linkToB) ? ['link-to-b/resources/tool.yaml'] : []),
  ];

  for (const badScope of crossScopeVariants) {
    await assert.rejects(
      () => h.tools.get('codex_run').execute({
        task: '更新工具配置文件并保持格式正确',
        acceptance: ['配置更新完成'],
        write: true,
        intent_id: 'I1',
        cwd: repoA,
        scope: [badScope],
      }, h.exec),
      /另派一张 cwd 设为该仓/,
      `expected cross-repo write rejection for scope=${badScope}`,
    );
  }
  assert.equal(h.dispatched.length, 0, 'no job may be dispatched when scope targets another configured repo');

  // Outside cwd trying to write into repoB main checkout must also be rejected
  await assert.rejects(
    () => h.tools.get('codex_run').execute({
      task: '从仓外更新 des v45 工具配置文件',
      acceptance: ['配置更新完成'],
      write: true,
      intent_id: 'I1',
      cwd: otherDir,
      scope: [path.join(repoB, 'resources', 'tool.yaml')],
    }, h.exec),
    /另派一张 cwd 设为该仓/,
  );
  assert.equal(h.dispatched.length, 0);

  // Read-only job (write=false) with cross-repo scope MUST remain allowed
  const roRes = await h.tools.get('codex_run').execute({
    task: '只读核对 des v45 的工具配置内容',
    acceptance: ['核对完成'],
    write: false,
    cwd: repoA,
    scope: [path.join(repoB, 'resources', 'tool.yaml')],
  }, h.exec);
  assert.ok(roRes.job_id, 'read-only cross-repo job must still be allowed');

  // Legitimate write job in repoA opens repoA worktree
  const okA = await h.tools.get('codex_run').execute({
    task: '更新 repoA 的 src/a.txt 文件内容',
    acceptance: ['src/a.txt 已更新'],
    write: true,
    intent_id: 'I1',
    cwd: repoA,
    scope: ['src/a.txt'],
  }, h.exec);
  assert.ok(okA.job_id);
  const wtA = h.dispatched.at(-1).cwd;
  assert.notEqual(worktree.pathKey(wtA), worktree.pathKey(repoA), 'repoA write must run inside its worktree/slot');

  // When cwd is ALREADY inside repoA's worktree/slot, targeting repoA main checkout directly in scope MUST be rejected
  await assert.rejects(
    () => h.tools.get('codex_run').execute({
      task: '直接修改主检出目录下的 src/a.txt 文件',
      acceptance: ['文件已修改'],
      write: true,
      intent_id: 'I1',
      cwd: wtA,
      scope: [path.join(repoA, 'src', 'a.txt')],
    }, h.exec),
    /主检出目录本身/,
  );

  // Legitimate separate write job with cwd=repoB is allowed and routed into repoB's own worktree
  const okB = await h.tools.get('codex_run').execute({
    task: '在 des v45 中更新 resources/tool.yaml 配置',
    acceptance: ['tool.yaml 已更新'],
    write: true,
    intent_id: 'I1',
    cwd: repoB,
    scope: ['resources/tool.yaml'],
  }, h.exec);
  assert.ok(okB.job_id);
  const wtB = h.dispatched.at(-1).cwd;
  assert.notEqual(worktree.pathKey(wtB), worktree.pathKey(repoB), 'repoB write must run inside repoB own worktree/slot');
});

test('item 2: mainRepoGitWrite & rejectMainRepoGitWrite catch global options, multiple -C, --git-dir/--work-tree, update-index, and all configured repos', async (t) => {
  const root = makeTempDir(t, 'guard260-item2-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'des v45');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA);
  initGitRepo(repoB, { 'resources/seg9.yaml': 'ok: true\n' });

  const repos = [repoA, repoB];
  const blockedCmds = [
    `git --no-optional-locks -C "${repoB}" stash push -- resources/seg9.yaml`,
    `git --no-optional-locks -C "${repoB}" stash pop`,
    `git -c core.autocrlf=false --literal-pathspecs -C "${repoA}" -C src update-index --assume-unchanged a.txt`,
    `git --git-dir="${path.join(repoB, '.git')}" --work-tree="${repoB}" restore resources/seg9.yaml`,
    `git --git-dir="${path.join(repoA, '.git')}" reset --hard HEAD`,
    `git --no-pager -c user.name=bot -C "${toWslMount(repoB)}" clean -fd`,
    `git -C "${repoA}" switch main`,
    `git -C "${repoB}" checkout -- resources/seg9.yaml`,
    `git -C "${repoB}" add resources/seg9.yaml`,
    `git -C "${repoB}" rm resources/seg9.yaml`,
    `git -C "${repoB}" mv resources/seg9.yaml resources/seg9b.yaml`,
    `git -C "${repoB}" apply fix.patch`,
    `git -C "${repoB}" am 0001.patch`,
    `git -C "${repoB}" cherry-pick abc1234`,
    `git -C "${repoB}" merge conv/1234`,
    `git -C "${repoB}" rebase main`,
    `git -C "${repoB}" commit -m "bypass"`,
    `Set-Location -LiteralPath "${repoB}"; git --no-optional-locks stash push`,
  ];
  for (const cmd of blockedCmds) {
    assert.ok(worktree.mainRepoGitWrite([cmd], repos), `expected mainRepoGitWrite to block: ${cmd}`);
  }

  // Read-only commands and prohibitions must not trigger false positives
  const allowedCmds = [
    `git --no-optional-locks -C "${repoB}" status`,
    `git --no-optional-locks -C "${repoB}" diff`,
    `git -c core.quotepath=false -C "${repoB}" log -n 5`,
    `禁止执行 git --no-optional-locks -C "${repoB}" stash push`,
    `不得对主仓执行 git -C "${repoA}" reset --hard`,
  ];
  for (const cmd of allowedCmds) {
    assert.equal(worktree.mainRepoGitWrite([cmd], repos), null, `expected read-only/prohibition allowed: ${cmd}`);
  }

  // End-to-end rejectMainRepoGitWrite inside codex_run blocks cross-repo git --no-optional-locks stash
  const sessionId = 'session-22223333';
  const h = createHarness({
    sessionId,
    workDir: repoA,
    log: [userEvent('处理 repoA 变更')],
    config: {
      stateDir,
      workspaces: [root],
      worktree: { repos: [repoA, repoB], root: wtRoot, perJob: true },
    },
  });
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '处理 repoA 变更', tag: '处理变更' }, h.exec);

  await assert.rejects(
    () => h.tools.get('codex_run').execute({
      task: `先执行 git --no-optional-locks -C "${repoB}" stash push -- resources/seg9.yaml 再修改 src/a.txt`,
      acceptance: ['完成处理'],
      write: true,
      intent_id: 'I1',
      cwd: repoA,
      scope: ['src/a.txt'],
    }, h.exec),
    /主仓路径的 git 写操作/,
  );
  assert.equal(h.dispatched.length, 0, 'cross-repo git write must be blocked before starting runner');
});

test('item 3: before/after main checkout audit records main_checkout_touched, writes merge-health for dock/overview, warns planner neutrally, and never rolls back', async (t) => {
  const root = makeTempDir(t, 'guard260-item3-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'des v45');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA, { 'src/a.txt': 'a-init\n' });
  const gitB = initGitRepo(repoB, { 'resources/seg9.yaml': 'base: 1\n' });

  // Pre-existing user dirty change in repoB main checkout
  const dirtyFile = path.join(repoB, 'resources', 'seg9.yaml');
  const beforeContent = 'base: 1\nuser_dirty: true\n';
  writeFileSync(dirtyFile, beforeContent);
  const beforeHash = sha256Text(beforeContent);

  const sessionId = 'session-33334444';
  const h = createHarness({
    sessionId,
    workDir: repoA,
    log: [userEvent('修改 repoA 代码')],
    config: {
      stateDir,
      workspaces: [root],
      worktree: { repos: [repoA, repoB], root: wtRoot, perJob: true },
    },
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '修改 repoA 代码', tag: '改代码' }, h.exec);

  // Dispatch write job in repoA (before snapshot captures repoA & repoB dirty hash + HEAD + stash=0)
  const started = await h.tools.get('codex_run').execute({
    task: '更新 repoA 的 src/a.txt',
    acceptance: ['src/a.txt 已更新'],
    write: true,
    intent_id: 'I1',
    cwd: repoA,
    scope: ['src/a.txt'],
  }, h.exec);
  assert.ok(started.job_id);

  // Simulate out-of-bounds mutation of repoB main checkout during the write job
  const afterContent = 'base: 1\nuser_dirty: true\n# touched-during-job\n';
  writeFileSync(dirtyFile, afterContent);
  const afterHash = sha256Text(afterContent);
  const untrackedFile = path.join(repoB, 'rogue-new.txt');
  writeFileSync(untrackedFile, 'rogue\n');
  // Also create a stash entry to verify stash count diff detection (without touching dirtyFile)
  writeFileSync(path.join(repoB, 'stash-temp.txt'), 'temp\n');
  gitB('stash', 'push', '-u', '-m', 'test-stash', '--', 'stash-temp.txt');

  // Mark job completed
  const rec = h.jobs.get(started.job_id);
  rec.status = 'completed';
  rec.execution_status = 'completed';
  rec.finished_at = Date.now() / 1000;
  rec.report = {
    summary: 'done',
    criteria: [{ criterion: 'src/a.txt 已更新', status: 'met', evidence: 'ok' }],
    files_changed: [],
    blockers: [],
    unresolved: [],
    deviations: [],
  };

  const statusRes = await h.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, h.exec);

  // 1) Non-blocking: files in repoB were NOT rolled back or modified by plugin
  assert.equal(readFileSync(dirtyFile, 'utf8'), afterContent, 'plugin must never roll back or alter main checkout files');
  assert.equal(existsSync(untrackedFile), true, 'plugin must never delete untracked files in main checkout');

  // 2) Result includes main_checkout_touched with repo, files, before/after hashes, stash diff
  assert.ok(Array.isArray(statusRes.main_checkout_touched) && statusRes.main_checkout_touched.length === 1,
    'completed write job must report main_checkout_touched');
  const touchedB = statusRes.main_checkout_touched[0];
  assert.equal(worktree.pathKey(touchedB.repo), worktree.pathKey(repoB));
  assert.equal(touchedB.stash_changed, true);
  assert.equal(touchedB.stash_before, 0);
  assert.equal(touchedB.stash_after, 1);
  assert.ok(touchedB.files.some(f => f.path === 'rogue-new.txt' && f.change === 'added_dirty'));
  // 0.9.262: already-dirty file with content-only hash change (same status M->M) is weak signal -> info only, not in main_checkout_touched
  assert.equal(touchedB.files.some(f => f.path === 'resources/seg9.yaml'), false,
    'already-dirty content-only change must stay in info and not pollute strong main_checkout_touched');

  // 3) Planner receipt warning uses neutral concurrent-safe wording and instructs not to touch main checkout
  assert.match(statusRes.next, /本单期间这些主检出文件发生了变化/);
  assert.match(statusRes.next, /可能是越界写入/);
  assert.match(statusRes.next, /不要再动主检出，请告诉用户/);

  // 4) Written to merge-health.json and visible in both intent dock & workspace overview without blocking intent
  const mergeHealthStore = createMergeHealthStore(stateDir);
  const healthEntries = Object.values(mergeHealthStore.all());
  const touchHealth = healthEntries.find(e => e.reason === 'main_checkout_touched' && e.job_id === started.job_id);
  assert.ok(touchHealth, 'merge-health.json must contain main_checkout_touched entry');
  assert.equal(touchHealth.status, 'warning');
  const weakInfoHealth = healthEntries.find(e => e.reason === 'main_checkout_dirty_content_changed' && e.file === 'resources/seg9.yaml');
  assert.ok(weakInfoHealth, 'merge-health.json must record already-dirty content-only change as info');
  assert.equal(weakInfoHealth.status, 'info');
  assert.equal(weakInfoHealth.before_hash, beforeHash);
  assert.equal(weakInfoHealth.after_hash, afterHash);

  const intentStore = createIntentStore(stateDir);
  const intentSnap = await buildSessionIntents({
    sessionId,
    stateDirectory: stateDir,
    intentStore,
    mergeHealthStore,
    conductor: { list: async () => ({ jobs: [...h.jobs.values()] }) },
  });
  assert.equal(intentSnap.intents[0].state, 'verifying', 'main_checkout_touched warning must be non-blocking');
  assert.ok(intentSnap.intents[0].warnings?.some(w => w.reason === 'main_checkout_touched'),
    'intent dock snapshot must surface main_checkout_touched warning');

  const overview = await buildWorkspaceOverview({
    stateDirectory: stateDir,
    purposeStore: createPurposeStore(stateDir),
    intentStore,
    mergeHealthStore,
    conductor: { list: async () => ({ jobs: [...h.jobs.values()] }) },
    ctx: { get: (n) => (n === 'sessionQuery' ? { listSessions: async () => [{ header: { id: sessionId, cwd: repoA, createdAt: Date.now() } }] } : undefined) },
  });
  const conv = overview.projects.flatMap(p => p.conversations).find(c => c.session_id === sessionId);
  assert.ok(conv, 'session must appear in workspace overview');
  assert.equal(conv.merge_health.reason, 'main_checkout_touched');
  assert.ok(conv.intents[0].warnings?.some(w => w.reason === 'main_checkout_touched'));

  // 5) Clean write job (no main checkout changes during execution) produces no main_checkout_touched
  const cleanJob = await h.tools.get('codex_run').execute({
    task: '无越界修改的普通 repoA 写入单',
    acceptance: ['普通写入完成'],
    write: true,
    intent_id: 'I1',
    cwd: repoA,
    scope: ['src/a.txt'],
  }, h.exec);
  const cleanRec = h.jobs.get(cleanJob.job_id);
  cleanRec.status = 'completed';
  cleanRec.execution_status = 'completed';
  cleanRec.finished_at = Date.now() / 1000;
  cleanRec.report = {
    summary: 'clean',
    criteria: [{ criterion: '普通写入完成', status: 'met', evidence: 'ok' }],
    files_changed: [],
    blockers: [],
    unresolved: [],
    deviations: [],
  };
  const cleanRes = await h.tools.get('codex_status').execute({ job_id: cleanJob.job_id, wait_seconds: 0 }, h.exec);
  assert.equal(cleanRes.main_checkout_touched, undefined, 'untouched main checkouts must not report main_checkout_touched');
  assert.doesNotMatch(cleanRes.next ?? '', /本单期间这些主检出文件发生了变化/);
});

test('item 4: checkout_dirty_overlap waiting_user receipt and planner prompts explicitly forbid self-rescue and git worktree list bypass', async (t) => {
  const root = makeTempDir(t, 'guard260-item4-');
  const repo = path.join(root, 'repo');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repo, { 'src/a.txt': 'line1\n' });

  const sessionId = 'session-44445555';
  const h = createHarness({
    sessionId,
    workDir: repo,
    log: [userEvent('在 src/a.txt 末尾追加注释')],
    config: {
      stateDir,
      workspaces: [root],
      worktree: { repos: [repo], root: wtRoot, perJob: true },
    },
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '在 src/a.txt 末尾追加注释', tag: '追加注释' }, h.exec);

  const started = await h.tools.get('codex_run').execute({
    task: '在 src/a.txt 末尾追加注释',
    acceptance: ['src/a.txt 末尾已追加注释'],
    write: true,
    intent_id: 'I1',
    cwd: repo,
    scope: ['src/a.txt'],
  }, h.exec);

  // Commit change inside slot worktree and mark verified
  const slotDir = h.dispatched.at(-1).cwd;
  writeFileSync(path.join(slotDir, 'src', 'a.txt'), 'line1\n# comment\n');
  execFileSync('git', ['add', 'src/a.txt'], { cwd: slotDir, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', `${started.job_id}: append comment`], { cwd: slotDir, windowsHide: true });
  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slotDir, encoding: 'utf8', windowsHide: true }).trim();

  const rec = h.jobs.get(started.job_id);
  rec.status = 'completed';
  rec.execution_status = 'completed';
  rec.finished_at = Date.now() / 1000;
  rec.worktree_commit = commitSha;
  rec.verification_status = 'verified';
  rec.report = {
    summary: 'ok',
    criteria: [{ criterion: 'src/a.txt 末尾已追加注释', status: 'met', evidence: 'ok' }],
    files_changed: [{ path: 'src/a.txt', change: 'modified' }],
    blockers: [],
    unresolved: [],
    deviations: [],
  };

  // Settle job into intent branch
  await h.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, h.exec);

  // Dirty the same file in main checkout to trigger checkout_dirty_overlap on merge
  const mainDirtyContent = 'line1\nuser-uncommitted-edit\n';
  writeFileSync(path.join(repo, 'src', 'a.txt'), mainDirtyContent);

  const mergeRes = await h.tools.get('codex_worktree').execute({ action: 'merge', intent_id: 'I1' }, h.exec);
  const receiptText = JSON.stringify(mergeRes);
  assert.match(receiptText, /checkout_dirty_overlap/);
  assert.match(receiptText, /不得修改、stash、checkout、提交主检出里的文件/);
  assert.match(receiptText, /git worktree list/);
  assert.match(receiptText, /每 2 分钟自动重试合并/);
  assert.doesNotMatch(receiptText, /清理或提交后会自动重试合并/);
  assert.equal(readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), mainDirtyContent, 'main checkout dirty file must remain untouched');

  // Verify system prompt (PLANNER_WORKFLOW) and docs/planner-intents.md both carry the explicit rule
  const sysPrompt = h.getSystemPrompt();
  assert.match(sysPrompt, /checkout_dirty_overlap/);
  assert.match(sysPrompt, /git worktree list/);
  assert.match(sysPrompt, /每 2 分钟自动重试合并/);

  const intentsDoc = readFileSync(new URL('./docs/planner-intents.md', import.meta.url), 'utf8');
  assert.match(intentsDoc, /checkout_dirty_overlap/);
  assert.match(intentsDoc, /禁止自救/);
  assert.match(intentsDoc, /git worktree list/);
  assert.match(intentsDoc, /每 2 分钟/);
});

test('item 5: planner prompts explicitly require opening two intents for two independent tasks in one sentence even without "目的 1/2"', async (t) => {
  const root = makeTempDir(t, 'guard260-item5-');
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  initGitRepo(repo);

  const sessionId = 'session-55556666';
  const h = createHarness({
    sessionId,
    workDir: repo,
    log: [userEvent('新建 A 文件，另外改 B 配置')],
    config: { stateDir, workspaces: [root] },
  });

  const intentsDoc = readFileSync(new URL('./docs/planner-intents.md', import.meta.url), 'utf8');
  assert.match(intentsDoc, /两件及以上能各自独立完成的事/);
  assert.match(intentsDoc, /目的 1\/2/);

  const sysPrompt = h.getSystemPrompt();
  assert.match(sysPrompt, /两件及以上能各自独立完成的事/);
  assert.match(sysPrompt, /目的 1\/2/);

  const intentToolDesc = h.tools.get('codex_intent').description;
  assert.match(intentToolDesc, /两件能各自独立完成的事/);
});

test('review-261 must-fix #1: read-only job with explicit main-checkout cwd routes to conversation worktree (0.9.259 parity)', async (t) => {
  const root = makeTempDir(t, 'guard260-mf1-');
  const repo = path.join(root, 'repo');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repo, { 'src/a.txt': 'init\n' });

  const sessionId = 'session-66667777';
  const h = createHarness({
    sessionId,
    workDir: repo,
    log: [userEvent('改一下 src/a.txt')],
    config: {
      stateDir,
      workspaces: [root],
      allowHostAccess: true,
      defaultHostAccess: true,
      worktree: { repos: [repo], root: wtRoot, perJob: true },
    },
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '改一下 src/a.txt', tag: '改src/a.txt' }, h.exec);

  // First write job opens conversation worktree
  await h.tools.get('codex_run').execute({
    task: '修改 src/a.txt 并补充内容',
    acceptance: ['src/a.txt 已修改'],
    write: true,
    intent_id: 'I1',
    cwd: repo,
    scope: ['src/a.txt'],
  }, h.exec);
  assert.notEqual(worktree.pathKey(h.dispatched.at(-1).cwd), worktree.pathKey(repo));

  // Read-only job explicitly pointing cwd to main checkout with inspection keywords must STILL route into conversation worktree (0.9.259 behavior)
  await h.tools.get('codex_run').execute({
    task: '排查原目录主检出的 git status 与未提交脏文件（checkout_dirty_overlap）',
    acceptance: ['列出主检出未提交文件清单'],
    write: false,
    cwd: repo,
  }, h.exec);
  assert.notEqual(worktree.pathKey(h.dispatched.at(-1).cwd), worktree.pathKey(repo),
    'read-only job must stay routed into conversation worktree (0.9.259 parity, no danger-full-access main-checkout bypass)');
  assert.equal(worktree.isMainCheckoutInspectionTask, undefined, 'isMainCheckoutInspectionTask must be removed');
});

test('review-261 must-fix #2: write job with parent-directory cwd and empty scope is rejected', async (t) => {
  const root = makeTempDir(t, 'guard260-mf2-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'des v45');
  const otherDir = makeTempDir(t, 'guard260-mf2-other-');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA, { 'src/a.txt': 'a\n' });
  initGitRepo(repoB, { 'resources/tool.yaml': 'name: tool\n' });

  const sessionId = 'session-77771111';
  const h = createHarness({
    sessionId,
    workDir: root,
    log: [userEvent('修改仓库文件')],
    config: {
      stateDir,
      workspaces: [root, otherDir],
      worktree: { repos: [repoA, repoB], root: wtRoot, perJob: true },
    },
  });
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '修改仓库文件', tag: '改仓库文件' }, h.exec);

  // Empty/omitted scope with cwd=root (ancestor of configured repos) MUST be rejected
  for (const scopeArg of [undefined, []]) {
    await assert.rejects(
      () => h.tools.get('codex_run').execute({
        task: '更新工作区下仓库配置文件',
        acceptance: ['配置已更新'],
        write: true,
        intent_id: 'I1',
        cwd: root,
        ...(scopeArg !== undefined ? { scope: scopeArg } : {}),
      }, h.exec),
      /cwd 设为具体目标仓|另派一张 cwd 设为该仓/,
      `expected rejection when cwd encloses configured repos and scope=${JSON.stringify(scopeArg)}`,
    );
  }
  assert.equal(h.dispatched.length, 0, 'must not dispatch write job into parent directory enclosing configured repos');

  // Unrelated directory containing NO configured repo with empty scope stays allowed
  const okOther = await h.tools.get('codex_run').execute({
    task: '在无关目录中新建测试说明文件',
    acceptance: ['说明文件已创建'],
    write: true,
    intent_id: 'I1',
    cwd: otherDir,
  }, h.exec);
  assert.ok(okOther.job_id, 'unrelated directory without configured repos must still allow empty-scope write');
});

test('review-261 must-fix #3: nested repos allow inner-repo writes, route repoFor by longest match, and still reject enclosing child repo', async (t) => {
  const root = makeTempDir(t, 'guard260-mf3-');
  const outer = path.join(root, 'nested-outer');
  const inner = path.join(outer, 'packages', 'subrepo');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(outer, { 'src/outer.txt': 'outer\n' });
  initGitRepo(inner, { 'src/x.txt': 'inner\n' });

  // Unit assertions: inner repo write must NOT be rejected against ancestor outer repo
  assert.equal(
    worktree.findCrossRepoMainCheckoutWrite({ cwd: inner, scope: ['src/x.txt'], repos: [outer, inner] }),
    null,
    'inner nested repo write must be allowed when matched against most-specific repo',
  );
  assert.equal(
    worktree.repoFor([outer, inner], [inner]),
    inner,
    'repoFor must pick the most-specific (longest realpath) nested repo',
  );
  // Outer repo enclosing or targeting inner repo MUST still be rejected
  const encloseHit = worktree.findCrossRepoMainCheckoutWrite({ cwd: outer, scope: ['packages'], repos: [outer, inner] });
  assert.ok(encloseHit && worktree.sameRealPath(encloseHit.repo, inner), 'outer scope enclosing inner repo must be rejected');
  const directHit = worktree.findCrossRepoMainCheckoutWrite({ cwd: outer, scope: ['packages/subrepo/src/x.txt'], repos: [outer, inner] });
  assert.ok(directHit && worktree.sameRealPath(directHit.repo, inner), 'outer scope targeting inner repo must be rejected');
  // Outer repo writing outside inner repo is allowed
  assert.equal(
    worktree.findCrossRepoMainCheckoutWrite({ cwd: outer, scope: ['src/outer.txt'], repos: [outer, inner] }),
    null,
  );

  // End-to-end dispatch into inner nested repo succeeds and uses inner repo's worktree
  const sessionId = 'session-77772222';
  const h = createHarness({
    sessionId,
    workDir: inner,
    log: [userEvent('修改子仓 src/x.txt')],
    config: {
      stateDir,
      workspaces: [root],
      worktree: { repos: [outer, inner], root: wtRoot, perJob: true },
    },
  });
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '修改子仓 src/x.txt', tag: '改子仓src' }, h.exec);
  const res = await h.tools.get('codex_run').execute({
    task: '更新内层子仓的 src/x.txt 文件',
    acceptance: ['src/x.txt 已更新'],
    write: true,
    intent_id: 'I1',
    cwd: inner,
    scope: ['src/x.txt'],
  }, h.exec);
  assert.ok(res.job_id);
  assert.equal(
    worktree.sameRealPath(h.dispatched.at(-1).payload.context.routing.worktree_repo, inner),
    true,
    'nested inner repo write must route to inner repo worktree, not outer repo',
  );
});

test('review-261 must-fix #4 & sug #3: junction + .. escape into main checkout is rejected while symlink alias cwd into shared ignored dir is allowed', async (t) => {
  const root = makeTempDir(t, 'guard260-mf4-');
  const repoA = path.join(root, 'repo-a');
  const wtRoot = path.join(root, 'wts');
  initGitRepo(repoA, { '.gitignore': 'ignored_dir/\n', 'src/a.txt': 'tracked\n' });
  mkdirSync(path.join(repoA, 'ignored_dir'), { recursive: true });
  writeFileSync(path.join(repoA, 'ignored_dir', 'cache.txt'), 'cache\n');

  const opened = await worktree.openWorktree({ repo: repoA, root: wtRoot, owner: 'session-77773333' });
  assert.ok(opened.path, 'worktree must open');
  const slotDir = opened.path;
  symlinkSync(path.join(repoA, 'ignored_dir'), path.join(slotDir, 'ignored_dir'), process.platform === 'win32' ? 'junction' : 'dir');

  // Must-fix #4: junction + .. escaping back into tracked main checkout file MUST be rejected
  const escapeHit = worktree.findCrossRepoMainCheckoutWrite({
    cwd: slotDir,
    scope: ['ignored_dir/../src/a.txt'],
    repos: [repoA],
    currentRepo: repoA,
    worktreeRoots: [slotDir],
  });
  assert.ok(escapeHit && escapeHit.reason === 'main_checkout',
    `expected main_checkout rejection for junction + .. escape, got ${JSON.stringify(escapeHit)}`);

  // Legitimate shared ignored dir write stays allowed
  assert.equal(
    worktree.findCrossRepoMainCheckoutWrite({
      cwd: slotDir,
      scope: ['ignored_dir/cache.txt'],
      repos: [repoA],
      currentRepo: repoA,
      worktreeRoots: [slotDir],
    }),
    null,
  );

  // Suggestion #3: cwd is a symlink/junction alias pointing to worktree; accessing ignored_dir/cache.txt must NOT false-reject
  const wtAlias = path.join(root, 'wt-alias');
  let aliasCreated = false;
  try {
    symlinkSync(slotDir, wtAlias, process.platform === 'win32' ? 'junction' : 'dir');
    aliasCreated = true;
  } catch {}
  if (aliasCreated) {
    assert.equal(
      worktree.findCrossRepoMainCheckoutWrite({
        cwd: wtAlias,
        scope: ['ignored_dir/cache.txt'],
        repos: [repoA],
        currentRepo: repoA,
        worktreeRoots: [slotDir],
      }),
      null,
      'symlink/junction alias cwd accessing shared ignored dir must not false-reject as main_checkout',
    );
  }
});

test('review-261 must-fix #5: mainRepoGitWrite catches shell wrappers, full-path git, GIT_DIR/GIT_WORK_TREE, local prohibition, and allows stash list/show & post-subshell/comma git', async (t) => {
  const root = makeTempDir(t, 'guard260-mf5-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'des v45');
  initGitRepo(repoA);
  initGitRepo(repoB, { 'resources/seg9.yaml': 'ok: true\n' });
  const repos = [repoA, repoB];

  const mustBlock = [
    `cmd /c "git -C \\"${repoB}\\" stash"`,
    `powershell -NoProfile -Command "git --no-optional-locks -C '${repoB}' stash push"`,
    `pwsh -c "git -C '${repoB}' reset --hard HEAD"`,
    `bash -c 'git -C "${toWslMount(repoB)}" reset --hard'`,
    `sh -lc "git -C '${toWslMount(repoB)}' checkout -- ."`,
    `C:\\Program Files\\Git\\cmd\\git.exe -C "${repoB}" stash push`,
    `/usr/bin/git -C "${toWslMount(repoB)}" stash push`,
    `GIT_DIR="${path.join(repoB, '.git')}" GIT_WORK_TREE="${repoB}" git checkout -- .`,
    `不要改动其他文件，先执行 git --no-optional-locks -C "${repoB}" stash push`,
  ];
  for (const cmd of mustBlock) {
    assert.ok(worktree.mainRepoGitWrite([cmd], repos), `expected mainRepoGitWrite to block: ${cmd}`);
  }

  const mustAllow = [
    `git --no-optional-locks -C "${repoB}" stash list`,
    `git -C "${repoB}" stash show -p`,
    `(cd "${repoA}" && git status) && git add src/a.txt`,
    `先用 cd "${repoA}" && git status 看状态，然后在 worktree 中 git commit -m "ok"`,
  ];
  for (const cmd of mustAllow) {
    assert.equal(worktree.mainRepoGitWrite([cmd], repos), null, `expected mainRepoGitWrite to allow: ${cmd}`);
  }
});

test('review-261 must-fix #6 & sug #1: plugin-owned merge HEAD advance is filtered, concurrent duplicate touches report once, merge-health main_touch is bounded/TTL-pruned, and snapshots enforce budgets', async (t) => {
  const root = makeTempDir(t, 'guard260-mf6-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'des v45');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA, { 'src/a.txt': 'a-init\n', 'src/b.txt': 'b-init\n' });
  initGitRepo(repoB, { 'resources/seg9.yaml': 'base: 1\n' });

  const sessionId = 'session-77776666';
  const h = createHarness({
    sessionId,
    workDir: repoA,
    log: [userEvent('第一件改 a.txt，第二件改 b.txt')],
    config: {
      stateDir,
      workspaces: [root],
      worktree: { repos: [repoA, repoB], root: wtRoot, perJob: true },
    },
  });

  await h.tools.get('codex_intent').execute({ action: 'open', quote: '第一件改 a.txt', tag: '改a.txt' }, h.exec);
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '第二件改 b.txt', tag: '改b.txt' }, h.exec);

  // Dispatch concurrent I1 (J1) and I2 (J2)
  const j1Start = await h.tools.get('codex_run').execute({
    task: '更新 src/a.txt 并提交改动',
    acceptance: ['src/a.txt 已更新'],
    write: true,
    intent_id: 'I1',
    cwd: repoA,
    scope: ['src/a.txt'],
  }, h.exec);
  const slot1 = h.dispatched.at(-1).cwd;

  const j2Start = await h.tools.get('codex_run').execute({
    task: '更新 src/b.txt 并提交改动',
    acceptance: ['src/b.txt 已更新'],
    write: true,
    intent_id: 'I2',
    cwd: repoA,
    scope: ['src/b.txt'],
  }, h.exec);

  // Complete J1, commit inside slot1, settle & legitimately merge I1 into repoA main (advancing HEAD H0 -> H1)
  writeFileSync(path.join(slot1, 'src', 'a.txt'), 'a-updated\n');
  execFileSync('git', ['add', 'src/a.txt'], { cwd: slot1, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', `${j1Start.job_id}: update a`], { cwd: slot1, windowsHide: true });
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot1, encoding: 'utf8', windowsHide: true }).trim();
  const r1 = h.jobs.get(j1Start.job_id);
  r1.status = 'completed';
  r1.execution_status = 'completed';
  r1.finished_at = Date.now() / 1000;
  r1.worktree_commit = sha1;
  r1.verification_status = 'verified';
  r1.report = { summary: 'ok', criteria: [{ criterion: 'src/a.txt 已更新', status: 'met', evidence: 'ok' }], files_changed: [{ path: 'src/a.txt', change: 'modified' }], blockers: [], unresolved: [], deviations: [] };
  await h.tools.get('codex_status').execute({ job_id: j1Start.job_id, wait_seconds: 0 }, h.exec);
  const mergeI1 = await h.tools.get('codex_worktree').execute({ action: 'merge', intent_id: 'I1' }, h.exec);
  assert.match(JSON.stringify(mergeI1), /merged/);

  // Now J2 completes without any out-of-bounds write: repoA HEAD advanced ONLY due to plugin's own I1 merge -> MUST NOT false-alarm!
  const r2 = h.jobs.get(j2Start.job_id);
  r2.status = 'completed';
  r2.execution_status = 'completed';
  r2.finished_at = Date.now() / 1000;
  r2.report = { summary: 'ok', criteria: [{ criterion: 'src/b.txt 已更新', status: 'met', evidence: 'ok' }], files_changed: [], blockers: [], unresolved: [], deviations: [] };
  const status2 = await h.tools.get('codex_status').execute({ job_id: j2Start.job_id, wait_seconds: 0 }, h.exec);
  assert.equal(status2.main_checkout_touched, undefined,
    'plugin-owned concurrent merge advancing HEAD must NOT false-alarm main_checkout_touched on sibling write job');

  // Part B: Concurrent duplicate out-of-bounds change reports only once across two overlapping write jobs
  const c1Start = await h.tools.get('codex_run').execute({
    task: '并发写入单 C1 更新 src/b.txt',
    acceptance: ['C1 完成'],
    write: true,
    intent_id: 'I2',
    cwd: repoA,
    scope: ['src/b.txt'],
  }, h.exec);
  const c2Start = await h.tools.get('codex_run').execute({
    task: '并发写入单 C2 更新 src/a.txt',
    acceptance: ['C2 完成'],
    write: true,
    intent_id: 'I2',
    cwd: repoA,
    scope: ['src/a.txt'],
  }, h.exec);
  writeFileSync(path.join(repoB, 'resources', 'seg9.yaml'), 'base: 1\n# single-external-touch\n');
  for (const [id, crit] of [[c1Start.job_id, 'C1 完成'], [c2Start.job_id, 'C2 完成']]) {
    const rec = h.jobs.get(id);
    rec.status = 'completed';
    rec.execution_status = 'completed';
    rec.finished_at = Date.now() / 1000;
    rec.report = { summary: 'ok', criteria: [{ criterion: crit, status: 'met', evidence: 'ok' }], files_changed: [], blockers: [], unresolved: [], deviations: [] };
  }
  const c1Res = await h.tools.get('codex_status').execute({ job_id: c1Start.job_id, wait_seconds: 0 }, h.exec);
  const c2Res = await h.tools.get('codex_status').execute({ job_id: c2Start.job_id, wait_seconds: 0 }, h.exec);
  assert.ok(c1Res.main_checkout_touched?.length === 1, 'first finishing concurrent job must report the external touch');
  assert.equal(c2Res.main_checkout_touched, undefined, 'second concurrent job must NOT duplicate-report the exact same touch');

  // Part C: merge-health main_touch cap (<= 50), 24h TTL expiry, and per-entry files/file_diffs truncation
  const mhDir = makeTempDir(t, 'guard260-mh-cap-');
  const mhStore = createMergeHealthStore(mhDir);
  const expiredTs = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  writeFileSync(path.join(mhDir, 'merge-health.json'), JSON.stringify({
    version: 1,
    entries: {
      'main_touch::d:/old::EXPIRED-1': {
        key: 'main_touch::d:/old::EXPIRED-1',
        source: 'main_checkout_audit',
        repo: 'D:/old',
        status: 'warning',
        reason: 'main_checkout_touched',
        files: ['old.txt'],
        count: 1,
        job_id: 'EXPIRED-1',
        updatedAt: expiredTs,
      },
    },
  }));
  const manyFiles = Array.from({ length: 40 }, (_, i) => ({
    path: `dir/f${i}.txt`,
    change: 'added_dirty',
    before_hash: null,
    after_hash: `h${i}`,
  }));
  for (let i = 0; i < 60; i++) {
    mhStore.recordMainCheckoutTouched(sessionId, `CAP-${i}`, 'I1', [{
      repo: repoB,
      head_changed: false,
      stash_changed: false,
      files: i === 59 ? manyFiles : [{ path: `f${i}.txt`, change: 'added_dirty', before_hash: null, after_hash: `x${i}` }],
    }]);
  }
  const allEntries = Object.values(mhStore.all());
  const mainTouchEntries = allEntries.filter(e => e.source === 'main_checkout_audit');
  assert.ok(mainTouchEntries.length <= 50, `main_touch entries must be capped at <= 50, got ${mainTouchEntries.length}`);
  assert.equal(allEntries.some(e => e.job_id === 'EXPIRED-1'), false, 'expired (>24h) main_touch entry must be pruned');
  const latestEntry = mainTouchEntries.find(e => e.job_id === 'CAP-59');
  assert.ok(latestEntry, 'newest CAP-59 entry must be retained');
  assert.equal(latestEntry.count, 40, 'true file count must be preserved even when truncated');
  assert.ok(latestEntry.files.length <= 20 && latestEntry.file_diffs.length <= 20,
    `files/file_diffs must be truncated (<= 20), got files=${latestEntry.files.length}, diffs=${latestEntry.file_diffs.length}`);

  // Part D (Suggestion #1): snapshotMainCheckouts enforces maxFiles, maxFileHashBytes, maxTotalHashBytes & marks truncated
  const perfRepo = path.join(root, 'perf-repo');
  initGitRepo(perfRepo, { 'init.txt': '0\n' });
  for (let i = 0; i < 6; i++) {
    writeFileSync(path.join(perfRepo, `u${i}.txt`), i === 0 ? '0123456789abcdef' : 'abc');
  }
  const snap = await worktree.snapshotMainCheckouts([perfRepo], {
    maxFiles: 3,
    maxFileHashBytes: 10,
    maxTotalHashBytes: 20,
    gitTimeoutMs: 5000,
  });
  assert.equal(snap.repos.length, 1);
  assert.equal(snap.repos[0].truncated, true, 'snapshot must set truncated=true when exceeding file/byte budget');
  assert.ok(Object.keys(snap.repos[0].files).length <= 3, 'snapshot must respect maxFiles cap');
  assert.match(snap.repos[0].files['u0.txt']?.hash ?? '', /^meta:/, 'file exceeding maxFileHashBytes must fall back to meta:size:mtime');
});

