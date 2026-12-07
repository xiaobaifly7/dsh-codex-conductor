import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { buildSessionIntents, computeIntentState, createAutoResolveStore, createIntentStore, findUnsupersededFailedWriteJobs, formatInheritedIntentsSection, validateIntentTag } from './intent.mjs';
import { buildWorkspaceOverview, createPurposeStore } from './purpose.mjs';
import {
  acquireJobWorktree,
  checkoutVerifyWorktree,
  gitRun,
  openWorktree,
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

function createPanelHarness({ config, dshHome, sessions = new Map(), stateJobs = new Map() }) {
  const tools = new Map();
  let webHandler = null;
  let seq = stateJobs.size;
  const run = async (_cfg, argv, options = {}) => {
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : '';
      const job_id = `FU-${++seq}`;
      const record = {
        job_id,
        status: 'running',
        execution_status: 'running',
        thread_id: `th-${job_id}`,
        cwd,
        log_dir: `/runner/jobs/${job_id}`,
        context: payload.context,
        prompt: payload.prompt,
        started_at: Date.now() / 1000,
      };
      stateJobs.set(job_id, record);
      return { job_id, status: 'running' };
    }
    if (argv[0] === 'status') {
      return stateJobs.get(argv[1]) ?? { status: 'failed', job_id: argv[1] };
    }
    if (argv[0] === 'list') {
      return { jobs: [...stateJobs.values()] };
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
    webServer: {
      register: ({ handler }) => {
        webHandler = handler;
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
    },
  };

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: services.tools,
    get: (name) => services[name],
    on: () => () => {},
    onDispose: () => {},
    inject: (_names, fn) => {
      try { return fn(ctx); } catch { return undefined; }
    },
    plugin: () => {},
    registerTool: (def) => {
      tools.set(def.name, def);
      return () => tools.delete(def.name);
    },
  };

  const oldDshHome = process.env.DSH_HOME;
  if (dshHome) process.env.DSH_HOME = dshHome;
  try {
    apply(ctx, { ...config, closeoutGuard: false }, run);
  } finally {
    if (oldDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldDshHome;
  }

  async function panelGet(relPath) {
    assert.ok(webHandler, 'panel webServer handler must be registered');
    let statusCode = 200;
    let body = '';
    const prev = process.env.DSH_HOME;
    if (dshHome) process.env.DSH_HOME = dshHome;
    try {
      await webHandler(
        { method: 'GET', url: `/dsh-codex-conductor${relPath}`, headers: {} },
        {
          set statusCode(v) { statusCode = v; },
          get statusCode() { return statusCode; },
          setHeader() {},
          end(chunk = '') { body += String(chunk); },
        },
      );
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prev;
    }
    return { statusCode, data: JSON.parse(body) };
  }

  return { tools, panelGet };
}

test('review-257 S2a: cold slot creation atomically pre-reserves owner marker before git worktree add and skips foreign marker without overwriting', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-s2a-');
  const repo = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'wts');
  const stateA = path.join(dir, 'state-a');
  const stateB = path.join(dir, 'state-b');
  mkdirSync(stateA, { recursive: true });
  mkdirSync(stateB, { recursive: true });
  const git = initGitRepo(repo);
  const head = git('rev-parse', 'HEAD').trim();

  // Compute the _j/1 slot path using a temporary probe or direct path structure.
  const first = await acquireJobWorktree({
    repo,
    root: wtRoot,
    convBranch: 'conv/probe0001',
    baseCommit: head,
    jobBranch: 'job/probe0001/init',
    existingSlots: [],
    ownerStateDir: stateA,
    deferSync: true,
  });
  const poolParent = path.dirname(first.path);
  // Pre-seed a foreign marker for _j/2 WITHOUT creating _j/2 directory (simulating another instance mid-cold-create).
  const foreignSlot2Path = path.join(poolParent, '2');
  assert.equal(existsSync(foreignSlot2Path), false);
  writeSlotOwnerMarker(foreignSlot2Path, stateB, '_j/2');
  const marker2Before = readSlotOwnerMarker(foreignSlot2Path);
  assert.equal(marker2Before.status, 'valid');
  assert.equal(marker2Before.state_dir_key, pathKey(resolveRealPath(stateB)));

  // 1) acquireJobWorktree for instance A must skip _j/2 (reserved by stateB's marker), NOT overwrite .dcc-owner-2.json,
  //    and pre-write .dcc-owner-3.json BEFORE git worktree add executes!
  let markerExistsDuringAdd = null;
  const acquired = await acquireJobWorktree({
    repo,
    root: wtRoot,
    convBranch: 'conv/probe0001',
    baseCommit: head,
    jobBranch: 'job/probe0001/j2',
    existingSlots: [],
    ownerStateDir: stateA,
    deferSync: true,
    _gitRun: async (d, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'add') {
        const targetPath = args[args.indexOf('-b') >= 0 ? 4 : 2];
        const m = readSlotOwnerMarker(targetPath);
        markerExistsDuringAdd = m.status === 'valid' && m.state_dir_key === pathKey(resolveRealPath(stateA));
      }
      return gitRun(d, args, opts);
    },
  });
  assert.equal(acquired.slot_id, '_j/3', 'acquireJobWorktree must skip _j/2 when foreign marker .dcc-owner-2.json exists');
  assert.equal(markerExistsDuringAdd, true, 'owner marker must already exist on disk before git worktree add runs');
  const marker2AfterAcq = readSlotOwnerMarker(foreignSlot2Path);
  assert.equal(marker2AfterAcq.state_dir_key, pathKey(resolveRealPath(stateB)), 'foreign marker .dcc-owner-2.json must not be overwritten');

  // 2) checkoutVerifyWorktree must also skip _j/2 when only .dcc-owner-2.json exists, picking _j/4.
  const verify = await checkoutVerifyWorktree({
    repo,
    root: wtRoot,
    commit: head,
    existingSlots: [],
    ownerStateDir: stateA,
    deferSync: true,
  });
  assert.equal(verify.slot_id, '_j/4', 'checkoutVerifyWorktree must skip _j/2 when foreign marker .dcc-owner-2.json exists');
  const marker2AfterVer = readSlotOwnerMarker(foreignSlot2Path);
  assert.equal(marker2AfterVer.state_dir_key, pathKey(resolveRealPath(stateB)), 'foreign marker .dcc-owner-2.json must remain intact after verify cold create');
});

test('review-257 S2b: concurrent cold slot creation never collides, failed worktree add cleans up own marker, and dir collision retries next slot', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-s2b-');
  const repo = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'wts');
  const stateA = path.join(dir, 'state-a');
  const stateB = path.join(dir, 'state-b');
  mkdirSync(stateA, { recursive: true });
  mkdirSync(stateB, { recursive: true });
  const git = initGitRepo(repo);
  const head = git('rev-parse', 'HEAD').trim();

  // 1) Concurrent cold slot creation by two instances with empty existingSlots: both must succeed with distinct slots & markers.
  const [slotA, slotB] = await Promise.all([
    acquireJobWorktree({
      repo,
      root: wtRoot,
      convBranch: 'conv/race0001',
      baseCommit: head,
      jobBranch: 'job/race0001/a',
      existingSlots: [],
      ownerStateDir: stateA,
      deferSync: true,
    }),
    acquireJobWorktree({
      repo,
      root: wtRoot,
      convBranch: 'conv/race0002',
      baseCommit: head,
      jobBranch: 'job/race0002/b',
      existingSlots: [],
      ownerStateDir: stateB,
      deferSync: true,
    }),
  ]);
  assert.notEqual(slotA.slot_id, slotB.slot_id, 'concurrent instances must reserve distinct slot IDs');
  assert.equal(readSlotOwnerMarker(slotA.path).state_dir_key, pathKey(resolveRealPath(stateA)));
  assert.equal(readSlotOwnerMarker(slotB.path).state_dir_key, pathKey(resolveRealPath(stateB)));

  const poolParent = path.dirname(slotA.path);

  // 2) Failed git worktree add (e.g. checking out a branch already used by another worktree) cleans up our pre-reserved marker.
  await assert.rejects(
    () => acquireJobWorktree({
      repo,
      root: wtRoot,
      convBranch: 'conv/fail0001',
      baseCommit: head,
      jobBranch: slotA.branch,
      checkoutExistingBranch: true,
      existingSlots: [],
      ownerStateDir: stateA,
      deferSync: true,
    }),
    /git worktree add 失败/,
  );
  const slot3Marker = slotOwnerMarkerPath(path.join(poolParent, '3'));
  assert.equal(existsSync(slot3Marker), false, 'failed git worktree add must clean up the pre-reserved marker');

  // 3) Simulated race where another process creates _j/3 directory right before our git worktree add executes:
  //    acquireJobWorktree must clean up its own .dcc-owner-3.json, increment to _j/4, and succeed!
  let injectedCollision = false;
  const retried = await acquireJobWorktree({
    repo,
    root: wtRoot,
    convBranch: 'conv/retry001',
    baseCommit: head,
    jobBranch: 'job/retry001/j1',
    existingSlots: [],
    ownerStateDir: stateA,
    deferSync: true,
    _gitRun: async (d, args, opts) => {
      if (!injectedCollision && args[0] === 'worktree' && args[1] === 'add') {
        injectedCollision = true;
        const collidedPath = args[4];
        mkdirSync(collidedPath, { recursive: true });
        writeFileSync(path.join(collidedPath, 'other-instance.txt'), 'busy\n');
        return { code: 128, spawnError: false, stdout: '', stderr: `fatal: '${collidedPath}' already exists` };
      }
      return gitRun(d, args, opts);
    },
  });
  assert.equal(injectedCollision, true);
  assert.equal(retried.slot_id, '_j/4', 'collision on _j/3 must retry with _j/4 and succeed');
  assert.equal(existsSync(slotOwnerMarkerPath(path.join(poolParent, '3'))), false, 'cleaned up our marker for collided _j/3');
  assert.equal(readSlotOwnerMarker(retried.path).state_dir_key, pathKey(resolveRealPath(stateA)));
});

test('review-257 S5a: buildWorkspaceOverview forwards getPendingLegacyConvs (directly and via plugin panel overview)', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-s5a-');
  const dshHome = path.join(dir, 'dsh');
  const stateDir = path.join(dir, 'state');
  const wtRoot = path.join(dir, 'wts');
  const repo = path.join(dir, 'repo');
  mkdirSync(path.join(dshHome, 'storages', 'session_projcache', 'sessions'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const git = initGitRepo(repo);

  const sid = 'session-259s5a01-1111';
  const opened = await openWorktree({ repo, root: wtRoot, owner: sid });
  // Manual commit directly on conv branch (no blocking slot, no last_merge error, no legacy job)
  writeFileSync(path.join(opened.path, 'src', 'a.txt'), 'manual-commit\n');
  execFileSync('git', ['add', '-A'], { cwd: opened.path, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'manual conv commit'], { cwd: opened.path, windowsHide: true });

  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sid}::${repo}`]: { status: 'open', repo, ...opened, at: new Date().toISOString() },
  }, null, 2));

  // Direct buildWorkspaceOverview unit test with getPendingLegacyConvs callback
  const intentStore = createIntentStore(stateDir);
  const purposeStore = createPurposeStore(stateDir);
  purposeStore.set(sid, { purpose: '测试项目总览旧分支透传', cwd: repo });
  intentStore.open(sid, {
    utterance: { u: 'u1', text: '把项目总览的旧分支标签透传过去', at: new Date().toISOString() },
    quote: '把项目总览的旧分支标签透传过去',
    tag: '总览旧分支透传',
  });
  writeFileSync(path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sid}.json`), JSON.stringify({
    id: sid,
    header: { cwd: repo, updatedAt: Date.now() },
    status: 'idle',
  }));

  const directOverview = await buildWorkspaceOverview({
    stateDirectory: stateDir,
    purposeStore,
    intentStore,
    dshHome,
    getPendingLegacyConvs: (sessionId) => (
      sessionId === sid ? [{ repo, branch: opened.branch, pending: true, reason: 'ahead', checkedAt: Date.now() }] : []
    ),
  });
  const directConv = directOverview.projects.flatMap((p) => p.conversations).find((c) => c.session_id === sid);
  assert.ok(directConv, 'conversation must appear in direct overview');
  assert.equal(directConv.intents[0]?.state_label, '排队（等旧分支合并）', 'direct buildWorkspaceOverview must forward getPendingLegacyConvs');

  // End-to-end via plugin apply() + panel /workspace/overview vs /session/intents
  const sessions = new Map([[sid, {
    id: sid,
    header: { cwd: repo, updatedAt: Date.now() },
    log: [userEvent('把项目总览的旧分支标签透传过去')],
  }]]);
  const harness = createPanelHarness({
    config: { stateDir, workspaces: [repo], worktree: { repos: [repo], root: wtRoot, perJob: true } },
    dshHome,
    sessions,
  });

  // Trigger findPendingLegacyConvs cache population via rejected explicit-intent write dispatch
  await assert.rejects(
    () => harness.tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      intent_id: 'I1',
      task: '尝试在旧分支未合回时派目的写入单',
      acceptance: ['拦截并缓存旧分支待合并'],
    }, { agent: { id: sid, session: sessions.get(sid) } }),
    /旧分支/,
  );

  const dockRes = await harness.panelGet(`/session/intents?session_id=${encodeURIComponent(sid)}`);
  assert.equal(dockRes.statusCode, 200);
  assert.equal(dockRes.data.intents[0]?.state_label, '排队（等旧分支合并）');

  const overviewRes = await harness.panelGet('/workspace/overview');
  assert.equal(overviewRes.statusCode, 200);
  const panelConv = overviewRes.data.projects.flatMap((p) => p.conversations).find((c) => c.session_id === sid);
  assert.ok(panelConv, 'conversation must appear in panel /workspace/overview');
  assert.equal(
    panelConv.intents[0]?.state_label,
    '排队（等旧分支合并）',
    'panel /workspace/overview must match dock state_label via getCachedPendingLegacyConvs',
  );
  // Keep git reference used cleanly
  assert.ok(git('rev-parse', 'HEAD').trim());
});

test('review-257 S5b: pendingLegacyConvCache expires via TTL and refreshes immediately on codex_worktree(status)', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-s5b-');
  const dshHome = path.join(dir, 'dsh');
  const stateDir = path.join(dir, 'state');
  const wtRoot = path.join(dir, 'wts');
  const repo = path.join(dir, 'repo');
  mkdirSync(path.join(dshHome, 'storages', 'session_projcache', 'sessions'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const git = initGitRepo(repo);

  const sid = 'session-259s5b02-2222';
  const opened = await openWorktree({ repo, root: wtRoot, owner: sid });
  writeFileSync(path.join(opened.path, 'src', 'a.txt'), 'manual-commit-b\n');
  execFileSync('git', ['add', '-A'], { cwd: opened.path, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'manual conv commit b'], { cwd: opened.path, windowsHide: true });

  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sid}::${repo}`]: { status: 'open', repo, ...opened, at: new Date().toISOString() },
  }, null, 2));

  const intentStore = createIntentStore(stateDir);
  const purposeStore = createPurposeStore(stateDir);
  purposeStore.set(sid, { purpose: '测试旧分支缓存刷新与过期', cwd: repo });
  intentStore.open(sid, {
    utterance: { u: 'u1', text: '测试旧分支手动合并后状态刷新', at: new Date().toISOString() },
    quote: '测试旧分支手动合并后状态刷新',
    tag: '旧分支状态刷新',
  });
  writeFileSync(path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sid}.json`), JSON.stringify({
    id: sid,
    header: { cwd: repo, updatedAt: Date.now() },
    status: 'idle',
  }));
  const sessions = new Map([[sid, {
    id: sid,
    header: { cwd: repo, updatedAt: Date.now() },
    log: [userEvent('测试旧分支手动合并后状态刷新')],
  }]]);
  const exec = { agent: { id: sid, session: sessions.get(sid) } };

  // Part A: Fresh instance after simulated hot-reload (empty memory cache):
  //   codex_worktree(action="status") populates pendingLegacyConvCache (pending: true) immediately!
  const instA = createPanelHarness({
    config: { stateDir, workspaces: [repo], worktree: { repos: [repo], root: wtRoot, perJob: true } },
    dshHome,
    sessions,
  });
  const beforeStatus = await instA.tools.get('codex_intent').execute({ action: 'list' }, exec);
  assert.equal(beforeStatus.intents[0]?.state_label, '排队', 'fresh instance starts with empty memory cache');

  await instA.tools.get('codex_worktree').execute({ action: 'status' }, exec);
  const afterStatusAhead = await instA.tools.get('codex_intent').execute({ action: 'list' }, exec);
  assert.equal(
    afterStatusAhead.intents[0]?.state_label,
    '排队（等旧分支合并）',
    'codex_worktree(status) must populate pendingLegacyConvCache when conv branch is ahead',
  );

  // Part B: User manually merges conv branch into main outside DSH (without calling codex_worktree merge).
  //   Calling codex_worktree(action="status") immediately refreshes cache to pending: false!
  git('merge', '--ff-only', opened.branch);
  await instA.tools.get('codex_worktree').execute({ action: 'status' }, exec);
  const afterStatusMerged = await instA.tools.get('codex_intent').execute({ action: 'list' }, exec);
  assert.equal(
    afterStatusMerged.intents[0]?.state_label,
    '排队',
    'codex_worktree(status) must clear stale pending:true cache after external manual git merge',
  );

  // Part C: TTL expiry — add another manual commit on conv branch, cache pending:true with short TTL (40ms),
  //   manually merge, wait 70ms without calling codex_worktree(status), and confirm stale cache expires!
  writeFileSync(path.join(opened.path, 'src', 'a.txt'), 'manual-commit-c\n');
  execFileSync('git', ['add', '-A'], { cwd: opened.path, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'manual conv commit c'], { cwd: opened.path, windowsHide: true });

  const instTtl = createPanelHarness({
    config: {
      stateDir,
      workspaces: [repo],
      worktree: { repos: [repo], root: wtRoot, perJob: true },
      pendingLegacyConvCacheTtlMs: 300,
    },
    dshHome,
    sessions,
  });
  await assert.rejects(
    () => instTtl.tools.get('codex_run').execute({
      write: true,
      cwd: repo,
      intent_id: 'I1',
      task: '触发短 TTL 缓存写入',
      acceptance: ['缓存生效'],
    }, exec),
    /旧分支/,
  );
  const cachedBeforeTtl = await instTtl.tools.get('codex_intent').execute({ action: 'list' }, exec);
  assert.equal(cachedBeforeTtl.intents[0]?.state_label, '排队（等旧分支合并）');

  git('merge', '--ff-only', opened.branch);
  await new Promise((r) => setTimeout(r, 380));
  const afterTtl = await instTtl.tools.get('codex_intent').execute({ action: 'list' }, exec);
  assert.equal(
    afterTtl.intents[0]?.state_label,
    '排队',
    'pendingLegacyConvCache entry must expire after TTL so stale pending:true does not stick forever',
  );
});

test('item 2: purpose tag quality — rejects pure filler/interjection tags, keeps verbatim rule, and documents quote/tag rules', async (t) => {
  // 1) Low-cost plugin-side tag validation rejects obvious pure filler/acknowledgment/punctuation-only tags
  const fillerCases = [
    ['好的', '好的，我们开始吧'],
    ['好的！', '好的！'],
    ['继续', '继续'],
    ['继续吧', '继续吧，别停'],
    ['ok', 'ok, let us proceed'],
    ['continue', 'continue please'],
    ['搞定', '全部都搞定'],
    ['全部搞定', '把该搞定的问题全部搞定'],
    ['全部解决', '帮我全部解决'],
    ['...', '...'],
  ];
  for (const [badTag, quote] of fillerCases) {
    assert.throws(
      () => validateIntentTag(badTag, quote),
      /空泛确认词|语气词|标点或符号/,
      `filler/punctuation tag "${badTag}" must be rejected`,
    );
  }
  // Omitted tag when quote itself is pure filler is also rejected
  assert.throws(
    () => validateIntentTag(undefined, '好的。'),
    /空泛确认词|语气词/,
    'auto-derived tag from pure filler quote must also be rejected',
  );

  // 2) Verbatim ordered-subsequence rule is strictly preserved & good action+object tags pass
  assert.equal(validateIntentTag('测试渗透能力', '端到端测试一下它的渗透能力如何'), '测试渗透能力');
  assert.equal(validateIntentTag('做可视化面板', '给目前这个匿名网络系统可以做一个可视化的面板'), '做可视化面板');
  assert.throws(
    () => validateIntentTag('修复导出报错', '顺便把导出报错也修掉'),
    /子序列/,
    'verbatim subsequence rule must remain unchanged',
  );

  // 3) End-to-end codex_intent(open) rejects filler tag and accepts action+object tag, and schema/docs contain guidance
  const dir = makeTempDir(t, 'dcc-259-tag-');
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const sid = 'session-259tag01-3333';
  const sessions = new Map([[sid, {
    id: sid,
    header: { cwd: dir, updatedAt: Date.now() },
    log: [
      userEvent('端到端测试一下它的渗透能力如何，全部都搞定'),
      userEvent('好的，继续'),
    ],
  }]]);
  const harness = createPanelHarness({ config: { stateDir, workspaces: [dir] }, sessions });
  const exec = { agent: { id: sid, session: sessions.get(sid) } };

  await assert.rejects(
    () => harness.tools.get('codex_intent').execute({ action: 'open', quote: '继续', tag: '继续' }, exec),
    /空泛确认词|语气词/,
  );
  await assert.rejects(
    () => harness.tools.get('codex_intent').execute({ action: 'open', source_utterance: 'u1', quote: '全部都搞定', tag: '搞定' }, exec),
    /空泛确认词|语气词/,
  );
  const ok = await harness.tools.get('codex_intent').execute({
    action: 'open',
    source_utterance: 'u1',
    quote: '端到端测试一下它的渗透能力如何',
    tag: '测试渗透能力',
  }, exec);
  assert.equal(ok.intent.id, 'I1');
  assert.equal(ok.intent.tag, '测试渗透能力');

  const intentTool = harness.tools.get('codex_intent');
  assert.match(intentTool.parameters.properties.quote.description, /要做什么\+对什么/);
  assert.match(intentTool.parameters.properties.tag.description, /覆盖动作和对象/);

  const plannerIntentsDoc = readFileSync(new URL('./docs/planner-intents.md', import.meta.url), 'utf8');
  assert.match(plannerIntentsDoc, /要做什么\+对什么/);
  assert.match(plannerIntentsDoc, /覆盖动作和对象/);
});

function createDirtySlotHarness({ repo, wtRoot, stateDir, sessionId, log }) {
  const tools = new Map();
  const stateJobs = new Map();
  let seq = 0;
  const run = async (_cfg, argv, options = {}) => {
    const cmd = argv[0];
    if (cmd === 'start') {
      const payload = JSON.parse(options.stdin);
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : '';
      const job_id = `20261208-00150${++seq}-ds000${seq}`;
      const record = {
        job_id,
        status: 'running',
        execution_status: 'running',
        verification_status: 'unreviewed',
        thread_id: `th-${job_id}`,
        cwd,
        sandbox: 'workspace-write',
        log_dir: `/runner/jobs/${job_id}`,
        context: payload.context,
        prompt: payload.prompt,
        started_at: Date.now() / 1000 + seq,
      };
      stateJobs.set(job_id, record);
      return { job_id, status: 'running', thread_id: record.thread_id };
    }
    if (cmd === 'status') {
      const rec = stateJobs.get(argv[1]);
      return rec ? structuredClone(rec) : { status: 'failed', error_kind: 'unknown_job', job_id: argv[1] };
    }
    if (cmd === 'list') {
      return { jobs: [...stateJobs.values()].map((r) => structuredClone(r)), total: stateJobs.size, eof: true };
    }
    if (cmd === 'review') {
      const id = argv[1];
      const body = JSON.parse(options.stdin || '{}');
      const rec = stateJobs.get(id);
      if (!rec) return { status: 'failed', error_kind: 'unknown_job', job_id: id };
      rec.verification_status = body.status || 'verified';
      rec.review_status = rec.verification_status;
      return { ...structuredClone(rec), appended: true };
    }
    return { status: 'ok' };
  };

  const sessionObj = { id: sessionId, header: { id: sessionId, cwd: repo }, log };
  const agentObj = { id: sessionId, status: 'idle', session: sessionObj };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard: () => () => {},
    },
    on: () => () => {},
    onDispose: () => {},
    inject: () => () => {},
    plugin: () => {},
    get: (name) => {
      if (name === 'sessions') return new Map([[sessionId, sessionObj]]);
      if (name === 'agents') return { get: (id) => (id === sessionId ? agentObj : undefined), list: () => [agentObj] };
      if (name === 'sessionQuery') return { readSession: async () => ({ events: log }) };
      return undefined;
    },
  };

  apply(ctx, {
    stateDir,
    workspaces: [repo],
    worktree: { repos: [repo], root: wtRoot, perJob: true },
    closeoutGuard: false,
    broadScopeGuard: false,
    autoVerify: 'off',
    taskBriefGuard: 'off',
  }, run);

  const exec = { agent: agentObj };
  const readJobWorktrees = () => JSON.parse(readFileSync(path.join(stateDir, 'job-worktrees.json'), 'utf8'));
  const readMergeHealth = () => JSON.parse(readFileSync(path.join(stateDir, 'merge-health.json'), 'utf8'));
  return { tools, stateJobs, exec, readJobWorktrees, readMergeHealth };
}

function initDirtyScenarioRepo(dir) {
  const git = initGitRepo(dir);
  mkdirSync(path.join(dir, 'runtime'), { recursive: true });
  for (let i = 1; i <= 12; i++) {
    const name = `f${String(i).padStart(2, '0')}.txt`;
    writeFileSync(path.join(dir, 'runtime', name), `tracked-${i}\n`);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'seed 12 tracked runtime files');
  return git;
}

function create15DirtyEntries(slotPath) {
  for (let i = 1; i <= 12; i++) {
    rmSync(path.join(slotPath, 'runtime', `f${String(i).padStart(2, '0')}.txt`), { force: true });
  }
  mkdirSync(path.join(slotPath, 'deliverables'), { recursive: true });
  writeFileSync(path.join(slotPath, 'deliverables', 'd1.txt'), 'deliverable-1-keep\n');
  writeFileSync(path.join(slotPath, 'deliverables', 'd2.txt'), 'deliverable-2-keep\n');
  writeFileSync(path.join(slotPath, 'deliverables', 'd3.txt'), 'deliverable-3-keep\n');
}

test('item 4 (1/3): retained:dirty failure returns planner receipt (idempotent on codex_status), records real count in merge-health, and preserves all untracked deliverables', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-item4-1-');
  const repo = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'wts');
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  initDirtyScenarioRepo(repo);

  const sid = 'session-259i4a01-aaaa';
  const h = createDirtySlotHarness({
    repo,
    wtRoot,
    stateDir,
    sessionId: sid,
    log: [userEvent('完成演练并保存正式交付物')],
  });

  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: '完成演练并保存正式交付物',
    tag: '演练保存交付物',
  }, h.exec);

  const run1 = await h.tools.get('codex_run').execute({
    write: true,
    intent_id: 'I1',
    cwd: repo,
    task: '运行演练并生成三份正式交付物报告',
    acceptance: ['三份交付物生成且目录干净'],
  }, h.exec);
  const j1 = h.stateJobs.get(run1.job_id);
  const slot1Path = j1.context.routing.worktree_path;
  create15DirtyEntries(slot1Path);

  // Simulate model_refused failure without commit (12 deleted tracked + 3 untracked = 15 dirty)
  j1.status = 'failed';
  j1.execution_status = 'failed';
  j1.error_kind = 'model_refused';
  j1.report_status = 'missing';
  j1.error = 'model refused due to content filter';

  const st1 = await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);
  assert.ok(typeof st1.next === 'string' && st1.next.includes(slot1Path), 'first settlement receipt must include retained slot path');
  assert.match(st1.next, /15/, 'receipt must report real dirty count 15');
  assert.match(st1.next, /runtime\/f01\.txt/, 'receipt must include sample dirty filenames');
  assert.match(st1.next, /I1/, 'receipt must identify blocked intent I1');
  assert.match(st1.next, /codex_run\(write: true/, 'receipt must guide in-place codex_run slot reuse');
  assert.match(st1.next, /保留有价值产物/, 'receipt must instruct keeping valuable deliverables and restoring accidental deletions');

  // Idempotent re-query via codex_status must return the same guidance
  const st2 = await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);
  assert.ok(typeof st2.next === 'string' && st2.next.includes(slot1Path), 'idempotent codex_status re-query must keep retained slot guidance');
  assert.match(st2.next, /codex_run\(write: true/);

  // merge-health.json must store real count=15 and "等 15 个" (not truncated 10)
  const mh = h.readMergeHealth();
  const slotHealth = Object.values(mh.entries ?? {}).find((e) => e.slot_id === '_j/1');
  assert.ok(slotHealth, 'merge-health must record retained _j/1');
  assert.equal(slotHealth.count, 15, 'merge-health count must use retained_detail.count (15), not truncated files.length (10)');
  assert.match(slotHealth.message, /等 15 个/, 'merge-health message must show 等 15 个');

  // computeIntentState for uncontinuable model_refused failure must suggest in-place reuse, not codex_continue
  const stateNoMergeIssue = computeIntentState({ id: 'I1', lifecycle: 'active' }, { jobs: [j1], mergeIssues: [] });
  assert.equal(stateNoMergeIssue.state, 'blocked');
  assert.match(stateNoMergeIssue.reason, /不可续接|原地复用/);
  assert.doesNotMatch(stateNoMergeIssue.reason, /codex_continue/);

  // Hard invariant: conductor never deletes/resets/cleans any file in the retained slot
  assert.equal(readFileSync(path.join(slot1Path, 'deliverables', 'd1.txt'), 'utf8'), 'deliverable-1-keep\n');
  assert.equal(readFileSync(path.join(slot1Path, 'deliverables', 'd2.txt'), 'utf8'), 'deliverable-2-keep\n');
  assert.equal(readFileSync(path.join(slot1Path, 'deliverables', 'd3.txt'), 'utf8'), 'deliverable-3-keep\n');
});

test('item 4 (2/3): in-place reuse of retained:dirty slot sets supersedes_job_id, stays blocked until verified, then unblocks both gates and merges deliverables to main', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-item4-2-');
  const repo = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'wts');
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const git = initDirtyScenarioRepo(repo);

  const sid = 'session-259i4b02-bbbb';
  const h = createDirtySlotHarness({
    repo,
    wtRoot,
    stateDir,
    sessionId: sid,
    log: [userEvent('完成演练并保存正式交付物')],
  });

  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: '完成演练并保存正式交付物',
    tag: '演练保存交付物',
  }, h.exec);

  const run1 = await h.tools.get('codex_run').execute({
    write: true,
    intent_id: 'I1',
    cwd: repo,
    task: '运行演练并生成三份正式交付物报告',
    acceptance: ['三份交付物生成且目录干净'],
  }, h.exec);
  const j1 = h.stateJobs.get(run1.job_id);
  const slot1Path = j1.context.routing.worktree_path;
  create15DirtyEntries(slot1Path);

  j1.status = 'failed';
  j1.execution_status = 'failed';
  j1.error_kind = 'model_refused';
  j1.report_status = 'missing';
  await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);

  const listedBlocked = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listedBlocked.intents[0].state, 'blocked');

  // Merge is blocked before cleanup and guides in-place slot reuse
  const blockedMerge = await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  const blockedNote = JSON.stringify(blockedMerge);
  assert.match(blockedNote, /_j\/1|retained:dirty/);
  assert.doesNotMatch(blockedNote, /codex_continue/);

  // Dispatch in-place reuse job J2 targeting slot1Path with intent_id='I1'
  const run2 = await h.tools.get('codex_run').execute({
    write: true,
    intent_id: 'I1',
    cwd: slot1Path,
    task: '原地复用保留槽位恢复误删的 runtime 文件并保留提交三份正式交付物',
    acceptance: ['保留交付物并恢复误删文件'],
  }, h.exec);
  const j2 = h.stateJobs.get(run2.job_id);
  assert.equal(j2.context.routing.worktree_path, slot1Path, 'J2 must reuse _j/1 in place');
  assert.equal(j2.context.routing.supersedes_job_id, j1.job_id, 'in-place reuse must record routing.supersedes_job_id');

  // While J2 is running (or if J2 fails), J1 is NOT superseded yet
  assert.equal(findUnsupersededFailedWriteJobs([j1, j2]).length, 1, 'running superseding job must NOT clear failed write gate');
  assert.equal(
    findUnsupersededFailedWriteJobs([j1, { ...j2, status: 'failed', execution_status: 'failed' }]).length,
    1,
    'failed superseding job must NOT clear failed write gate',
  );

  // Inside _j/1, restore the 12 deleted tracked files and commit the 3 valuable deliverables
  execFileSync('git', ['checkout', '--', 'runtime'], { cwd: slot1Path, windowsHide: true });
  execFileSync('git', ['add', '-A'], { cwd: slot1Path, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'keep 3 deliverables and restore runtime'], { cwd: slot1Path, windowsHide: true });
  const j2Sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot1Path, encoding: 'utf8', windowsHide: true }).trim();

  j2.status = 'completed';
  j2.execution_status = 'completed';
  j2.verification_status = 'unreviewed';
  j2.worktree_commit = j2Sha;
  j2.structured = {
    summary: '已保留三份交付物并恢复 12 个误删文件',
    criteria: [{ criterion: '保留交付物并恢复误删文件', status: 'met', evidence: 'git status clean' }],
    files_changed: ['deliverables/d1.txt', 'deliverables/d2.txt', 'deliverables/d3.txt'],
    blockers: [],
    unresolved: [],
    deviations: [],
  };
  await h.tools.get('codex_status').execute({ job_id: j2.job_id, wait_seconds: 0 }, h.exec);

  // _j/1 is now idle and cleared from merge-health, BUT J2 is still unreviewed -> MUST NOT supersede J1 yet!
  const slotAfterJ2 = Object.values(h.readJobWorktrees().slots).find((s) => s.slot_id === '_j/1');
  assert.equal(slotAfterJ2.status, 'idle', '_j/1 must recycle to idle after clean merge into intent branch');
  const mhAfterJ2 = h.readMergeHealth();
  assert.equal(Object.values(mhAfterJ2.entries ?? {}).some((e) => e.slot_id === '_j/1'), false, 'merge-health entry for _j/1 must be cleared');
  assert.equal(
    findUnsupersededFailedWriteJobs([j1, j2]).length,
    1,
    'unreviewed completed superseding job must NOT supersede failed write job J1',
  );

  // Trigger mergeIntentGate while J2 is unreviewed: gate 4 must fire for uncontinuable J1 WITHOUT suggesting codex_continue!
  const unverifiedMerge = await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  const unverifiedNote = JSON.stringify(unverifiedMerge);
  assert.match(unverifiedNote, /不可续接/);
  assert.match(unverifiedNote, /原地复用/);
  assert.doesNotMatch(unverifiedNote, /codex_continue/);

  // Verify J2 via codex_review -> now J1 IS superseded, both gates clear, and I1 merges into main!
  await h.tools.get('codex_review').execute({
    job_id: j2.job_id,
    status: 'verified',
    criteria: [{ index: 1, status: 'met', evidence: '交付物与恢复文件均已核验' }],
  }, h.exec);
  assert.deepEqual(findUnsupersededFailedWriteJobs([j1, h.stateJobs.get(j2.job_id)]), []);

  // Ensure merged to main (codex_review auto-merges or codex_worktree(merge) completes it)
  if (!existsSync(path.join(repo, 'deliverables', 'd1.txt'))) {
    await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  }
  assert.equal(readFileSync(path.join(repo, 'deliverables', 'd1.txt'), 'utf8'), 'deliverable-1-keep\n');
  assert.equal(readFileSync(path.join(repo, 'deliverables', 'd2.txt'), 'utf8'), 'deliverable-2-keep\n');
  assert.equal(readFileSync(path.join(repo, 'deliverables', 'd3.txt'), 'utf8'), 'deliverable-3-keep\n');
  assert.equal(readFileSync(path.join(repo, 'runtime', 'f01.txt'), 'utf8'), 'tracked-1\n');
  const listedDone = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listedDone.intents[0].state, 'done', 'I1 must reach done after verified in-place reuse merges to main');
  assert.ok(git('rev-parse', 'main').trim());
});

test('item 4 (3/3): dispatching a separate passing job in another slot (_j/2) must NOT unblock retained _j/1 or supersede J1', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-item4-3-');
  const repo = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'wts');
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const git = initDirtyScenarioRepo(repo);
  const initialMainHead = git('rev-parse', 'main').trim();

  const sid = 'session-259i4c03-cccc';
  const h = createDirtySlotHarness({
    repo,
    wtRoot,
    stateDir,
    sessionId: sid,
    log: [userEvent('完成演练并保存正式交付物')],
  });

  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: '完成演练并保存正式交付物',
    tag: '演练保存交付物',
  }, h.exec);

  const run1 = await h.tools.get('codex_run').execute({
    write: true,
    intent_id: 'I1',
    cwd: repo,
    task: '运行演练并生成三份正式交付物报告',
    acceptance: ['三份交付物生成且目录干净'],
  }, h.exec);
  const j1 = h.stateJobs.get(run1.job_id);
  const slot1Path = j1.context.routing.worktree_path;
  create15DirtyEntries(slot1Path);

  j1.status = 'failed';
  j1.execution_status = 'failed';
  j1.error_kind = 'model_refused';
  j1.report_status = 'missing';
  await h.tools.get('codex_status').execute({ job_id: j1.job_id, wait_seconds: 0 }, h.exec);

  // Dispatch J2 WITHOUT reusing slot1Path -> allocates a different slot _j/2
  const run2 = await h.tools.get('codex_run').execute({
    write: true,
    intent_id: 'I1',
    cwd: repo,
    task: '在另一个独立槽位另做一份无关改动并提交',
    acceptance: ['改动提交'],
  }, h.exec);
  const j2 = h.stateJobs.get(run2.job_id);
  const slot2Path = j2.context.routing.worktree_path;
  assert.notEqual(slot2Path, slot1Path, 'J2 must be dispatched to a separate slot (_j/2)');
  assert.equal(j2.context.routing.supersedes_job_id, undefined, 'separate slot dispatch must NOT set supersedes_job_id');

  writeFileSync(path.join(slot2Path, 'src', 'other.txt'), 'from-j2\n');
  execFileSync('git', ['add', '-A'], { cwd: slot2Path, windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'separate slot commit'], { cwd: slot2Path, windowsHide: true });
  const j2Sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: slot2Path, encoding: 'utf8', windowsHide: true }).trim();

  j2.status = 'completed';
  j2.execution_status = 'completed';
  j2.worktree_commit = j2Sha;
  j2.structured = {
    summary: '在 _j/2 完成其他改动',
    criteria: [{ criterion: '改动提交', status: 'met', evidence: 'ok' }],
    files_changed: ['src/other.txt'],
    blockers: [],
    unresolved: [],
    deviations: [],
  };
  await h.tools.get('codex_status').execute({ job_id: j2.job_id, wait_seconds: 0 }, h.exec);
  await h.tools.get('codex_review').execute({
    job_id: j2.job_id,
    status: 'verified',
    criteria: [{ index: 1, status: 'met', evidence: '已核验' }],
  }, h.exec);

  // _j/1 must remain retained:dirty with all 3 untracked deliverables intact
  const slot1After = Object.values(h.readJobWorktrees().slots).find((s) => s.slot_id === '_j/1');
  assert.equal(slot1After.status, 'retained');
  assert.equal(slot1After.retained_reason, 'dirty');
  assert.equal(readFileSync(path.join(slot1Path, 'deliverables', 'd1.txt'), 'utf8'), 'deliverable-1-keep\n');
  assert.equal(readFileSync(path.join(slot1Path, 'deliverables', 'd2.txt'), 'utf8'), 'deliverable-2-keep\n');
  assert.equal(readFileSync(path.join(slot1Path, 'deliverables', 'd3.txt'), 'utf8'), 'deliverable-3-keep\n');

  // J1 must remain unsuperseded, I1 must remain blocked, merge-health must retain real count=15, and main must NOT advance
  assert.equal(findUnsupersededFailedWriteJobs([j1, h.stateJobs.get(j2.job_id)]).length, 1);
  const mhStill = h.readMergeHealth();
  const slot1Health = Object.values(mhStill.entries ?? {}).find((e) => e.slot_id === '_j/1');
  assert.equal(slot1Health?.count, 15, 'retained _j/1 must keep real dirty count=15 in merge-health');
  const listed = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
  assert.equal(listed.intents[0].state, 'blocked');
  const blockedRes = await h.tools.get('codex_worktree').execute({ action: 'merge' }, h.exec);
  assert.match(JSON.stringify(blockedRes), /codex_run\(write: true/, 'blocked merge after separate slot job must still guide in-place reuse of _j/1');
  assert.equal(git('rev-parse', 'main').trim(), initialMainHead, 'I1 must NOT merge to main while _j/1 is retained:dirty');
});

test('item 5a: auto-resolve exhaustion delivered in codex_review receipt skips duplicate queued wakeup, while undelivered background exhaustion still notifies once', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-item5a-');
  const repo = path.join(dir, 'repo');
  const wtRoot = path.join(dir, 'wts');
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const git = initGitRepo(repo);
  const head = git('rev-parse', 'HEAD').trim();

  const sid = 'session-259i5a01-5555';
  const opened = await openWorktree({ repo, root: wtRoot, owner: sid });
  const convBranch = opened.branch;
  const i2Branch = `intent/${convBranch.replace(/^conv\//, '')}/I2`;
  const i3Branch = `intent/${convBranch.replace(/^conv\//, '')}/I3`;
  git('branch', i2Branch, head);
  git('branch', i3Branch, head);

  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sid}::${repo}`]: { status: 'open', repo, ...opened, at: new Date().toISOString() },
  }, null, 2));

  const intentStore = createIntentStore(stateDir);
  intentStore.open(sid, { utterance: { u: 'u1', text: '把模块一做完', at: new Date().toISOString() }, quote: '把模块一做完', tag: '模块一做完' });
  intentStore.open(sid, { utterance: { u: 'u2', text: '把配置改成B', at: new Date().toISOString() }, quote: '把配置改成B', tag: '配置改成B' });
  intentStore.open(sid, { utterance: { u: 'u3', text: '把配置改成C', at: new Date().toISOString() }, quote: '把配置改成C', tag: '配置改成C' });

  const arStore = createAutoResolveStore(stateDir);
  const ar2JobId = '20261208-003809-ar2rev';
  const ar3JobId = '20261208-003900-ar3bg0';
  const ck2 = 'intent_to_main::src/a.txt';
  const ck3 = 'intent_to_main::src/a.txt';
  // Seed attempt 1 & attempt 2 for I2 (to be exhausted via codex_review needs_changes)
  arStore.beginAttempt({
    sessionId: sid, repo, convBranch, intentId: 'I2', intentBranch: i2Branch,
    kind: 'intent_to_main', files: ['src/a.txt'], targetBranch: 'main', jobId: '20261208-003500-ar1rev', conflictKey: ck2,
  });
  arStore.markAttemptFailed({ repo, convBranch, intentId: 'I2', conflictKey: ck2, jobId: '20261208-003500-ar1rev', failureReason: '第1次未通过' });
  arStore.beginAttempt({
    sessionId: sid, repo, convBranch, intentId: 'I2', intentBranch: i2Branch,
    kind: 'intent_to_main', files: ['src/a.txt'], targetBranch: 'main', jobId: ar2JobId, conflictKey: ck2,
  });

  // Seed attempt 1 & attempt 2 for I3 (to be exhausted via background reconcileJobSlots without a tool receipt)
  const slotBg = await acquireJobWorktree({
    repo, root: wtRoot, convBranch, baseCommit: head, jobBranch: 'job/259i5a01/ar3bg',
    existingSlots: [], ownerStateDir: stateDir, deferSync: true,
  });
  arStore.beginAttempt({
    sessionId: sid, repo, convBranch, intentId: 'I3', intentBranch: i3Branch,
    kind: 'intent_to_main', files: ['src/a.txt'], targetBranch: 'main', jobId: '20261208-003510-ar1bg0', conflictKey: ck3,
  });
  arStore.markAttemptFailed({ repo, convBranch, intentId: 'I3', conflictKey: ck3, jobId: '20261208-003510-ar1bg0', failureReason: '背景第1次失败' });
  arStore.beginAttempt({
    sessionId: sid, repo, convBranch, intentId: 'I3', intentBranch: i3Branch,
    kind: 'intent_to_main', files: ['src/a.txt'], targetBranch: 'main', jobId: ar3JobId, conflictKey: ck3,
  });
  const bgOwnerToken = 'j-bgar3001';
  writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify({
    slots: {
      [`${pathKey(resolveRealPath(repo))}::${slotBg.slot_id}`]: {
        slot_id: slotBg.slot_id,
        path: slotBg.path,
        repo,
        status: 'in_use',
        owner: bgOwnerToken,
        session_owner: sid,
        intent_id: 'I3',
        intent_branch: i3Branch,
        conv_branch: convBranch,
        conv_path: opened.path,
        job_id: ar3JobId,
        worktree_job_id: bgOwnerToken,
        branch: slotBg.branch,
        base: slotBg.base,
        auto_resolve: true,
        auto_resolve_kind: 'intent_to_main',
        updated_at: new Date().toISOString(),
      },
    },
  }, null, 2));

  const notifications = [];
  const tools = new Map();
  const stateJobs = new Map([
    [ar2JobId, {
      job_id: ar2JobId,
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'unreviewed',
      cwd: opened.path,
      sandbox: 'workspace-write',
      scope: ['src/a.txt'],
      context: {
        owner: sid,
        write: true,
        task: '自动解冲突第2次',
        acceptance: ['通过测试'],
        routing: {
          intent_id: 'I2',
          worktree_repo: repo,
          worktree_conv_branch: convBranch,
          worktree_intent_branch: i2Branch,
          auto_resolve: true,
          auto_resolve_kind: 'intent_to_main',
          auto_resolve_attempt: 2,
          auto_resolve_conflict_key: ck2,
          auto_resolve_target_branch: 'main',
        },
      },
      structured: {
        summary: '尝试解冲突',
        criteria: [{ criterion: '通过测试', status: 'not_met', evidence: '仍失败' }],
        files_changed: ['src/a.txt'],
        blockers: [],
        unresolved: [],
        deviations: [],
      },
    }],
    [ar3JobId, {
      job_id: ar3JobId,
      status: 'failed',
      execution_status: 'failed',
      error: '执行端异常退出',
      cwd: slotBg.path,
      sandbox: 'workspace-write',
      scope: ['src/a.txt'],
      context: {
        owner: sid,
        write: true,
        task: '后台自动解冲突第2次',
        acceptance: ['通过测试'],
        routing: {
          intent_id: 'I3',
          worktree_repo: repo,
          worktree_conv_branch: convBranch,
          worktree_intent_branch: i3Branch,
          worktree_job_id: bgOwnerToken,
          auto_resolve: true,
          auto_resolve_kind: 'intent_to_main',
          auto_resolve_attempt: 2,
          auto_resolve_conflict_key: ck3,
          auto_resolve_target_branch: 'main',
        },
      },
    }],
  ]);

  const run = async (_cfg, argv, options = {}) => {
    if (argv[0] === 'status') return structuredClone(stateJobs.get(argv[1]) ?? { status: 'failed', error_kind: 'unknown_job', job_id: argv[1] });
    if (argv[0] === 'list') return { jobs: [...stateJobs.values()].map((r) => structuredClone(r)), total: stateJobs.size, eof: true };
    if (argv[0] === 'review') {
      const rec = stateJobs.get(argv[1]);
      const body = JSON.parse(options.stdin || '{}');
      rec.verification_status = body.status || 'needs_changes';
      rec.review_status = rec.verification_status;
      return { ...structuredClone(rec), appended: true };
    }
    return { status: 'ok' };
  };

  const sessionObj = { id: sid, header: { id: sid, cwd: repo }, log: [] };
  const agentObj = {
    id: sid,
    status: 'running',
    session: sessionObj,
    followup: async (msg) => { notifications.push(msg); },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard: () => () => {},
    },
    on: () => () => {},
    onDispose: () => {},
    inject: () => () => {},
    plugin: () => {},
    get: (name) => {
      if (name === 'sessions') return new Map([[sid, sessionObj]]);
      if (name === 'agents') return { get: (id) => (id === sid ? agentObj : undefined), list: () => [agentObj] };
      if (name === 'sessionController') {
        return {
          resolveAgent: async (id) => (id === sid ? { agent: agentObj } : { error: { code: 'session/not-found' } }),
        };
      }
      if (name === 'sessionQuery') {
        return { readSession: async () => ({ events: [] }) };
      }
      return undefined;
    },
  };

  apply(ctx, {
    stateDir,
    workspaces: [repo],
    worktree: { repos: [repo], root: wtRoot, perJob: true },
    closeoutGuard: false,
    broadScopeGuard: false,
    autoVerify: 'off',
    taskBriefGuard: 'off',
  }, run);
  const exec = { agent: agentObj };

  // Part A: codex_review(needs_changes) exhausts I2 and returns exhaustedLine in rev.next -> MUST NOT queue duplicate wakeup!
  const rev = await tools.get('codex_review').execute({
    job_id: ar2JobId,
    status: 'needs_changes',
    criteria: [{ index: 1, status: 'not_met', evidence: '互斥测试失败' }],
    notes: '互斥测试无法同时满足',
  }, exec);
  assert.match(rev.next, /连续失败 2 次/, 'exhausted message must be returned in codex_review receipt');
  assert.equal(notifications.length, 0, 'exhaustion already delivered via codex_review receipt must NOT queue a duplicate [codex-conductor] message');
  const rec2After = arStore.getConflict(repo, convBranch, 'I2', ck2);
  assert.equal(rec2After?.status, 'exhausted');
  assert.ok(rec2After?.notified_at, 'notified_at must still be marked so subsequent background checks do not re-notify');

  // Part B: Undelivered background exhaustion (reconcileJobSlots triggered inside codex_worktree(status)) MUST still notify once!
  await tools.get('codex_worktree').execute({ action: 'status' }, exec);
  assert.equal(notifications.length, 1, 'undelivered background exhaustion must still queue [codex-conductor] notification once');
  const noticeText = notifications[0]?.content?.[0]?.text ?? '';
  assert.match(noticeText, /^\[codex-conductor\]/);
  assert.match(noticeText, /I3/);
});

test('item 5b: inherited verbatim entries preserve source session so cross-session u1 appends are distinguishable while legacy data remains readable', async (t) => {
  const dir = makeTempDir(t, 'dcc-259-item5b-');
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const store = createIntentStore(stateDir);

  const sessA = 'session-5bb8e93a-9678-42f7-b8e6-5c56d79fa92f';
  const sessB = 'session-c3a48240-108e-4b16-8fac-6752dd3e012a';
  const aliases = { predecessors: (id) => (id === sessB ? [sessA] : []) };

  // 1) Open I1 in sessA with u1
  store.open(sessA, {
    utterance: { u: 'u1', text: '准备在 a.txt 末尾加一行 part1', at: '2026-12-07T16:23:41.000Z' },
    quote: '准备在 a.txt 末尾加一行 part1',
    tag: 'a.txt加part1',
  });

  // 2) Handover inherit sessA -> sessB
  const inherited = store.inherit(sessA, sessB, { aliases, mode: 'handover' });
  assert.equal(inherited.intents.length, 1);
  assert.equal(inherited.intents[0].verbatim[0].u, 'u1');
  assert.equal(inherited.intents[0].verbatim[0].session, sessA, 'inherited verbatim entry must record originating session');

  // 3) Append in sessB with sessB's own u1
  const appended = store.append(sessB, {
    intent_id: 'I1',
    utterance: { u: 'u1', text: '目的 1 再加一点 part2', at: '2026-12-07T16:26:29.000Z' },
    quote: '目的 1 再加一点 part2',
  }, { aliases });
  assert.equal(appended.verbatim.length, 2);
  assert.equal(appended.verbatim[0].u, 'u1');
  assert.equal(appended.verbatim[0].session, sessA);
  assert.equal(appended.verbatim[1].u, 'u1');
  assert.equal(appended.verbatim[1].session, sessB, 'appended cross-session verbatim entry must record new session');
  assert.notEqual(appended.verbatim[0].session, appended.verbatim[1].session);

  // 4) buildSessionIntents & formatInheritedIntentsSection preserve and display distinguishable cross-session refs
  const snap = await buildSessionIntents({ sessionId: sessB, stateDirectory: stateDir, intentStore: store, aliases });
  assert.equal(snap.intents[0].verbatim[0].session, sessA);
  assert.equal(snap.intents[0].verbatim[1].session, sessB);
  const formatted = formatInheritedIntentsSection(snap.intents).join('\n');
  assert.match(formatted, /5bb8e93a#u1/);
  assert.match(formatted, /c3a48240#u1/);

  // 5) Legacy session-intents.json data without `session` field remains readable & appending adds new session cleanly
  const legacyDir = makeTempDir(t, 'dcc-259-item5b-legacy-');
  const legacySid = 'session-legacy02-2222';
  const legacyFrom = 'session-legacy01-1111';
  writeFileSync(path.join(legacyDir, 'session-intents.json'), JSON.stringify({
    [legacySid]: {
      intents: [{
        id: 'I1',
        tag: '旧数据兼容',
        verbatim: [{ u: 'u1', quote: '旧版本写下的原话', at: '2026-12-06T10:00:00.000Z' }],
        depends_on: [],
        lifecycle: 'active',
        created_at: '2026-12-06T10:00:00.000Z',
        updated_at: '2026-12-06T10:00:00.000Z',
      }],
      job_links: {},
      inherited_from: legacyFrom,
      max_intent_num: 1,
    },
  }));
  const legacyStore = createIntentStore(legacyDir);
  const legacyRead = legacyStore.resolve(legacySid);
  assert.equal(legacyRead.intents[0].verbatim[0].u, 'u1');
  assert.equal(legacyRead.intents[0].verbatim[0].session, undefined);
  const legacyAppended = legacyStore.append(legacySid, {
    intent_id: 'I1',
    utterance: { u: 'u1', text: '升级后追加的原话', at: '2026-12-07T16:30:00.000Z' },
    quote: '升级后追加的原话',
  });
  assert.equal(legacyAppended.verbatim.length, 2);
  assert.equal(legacyAppended.verbatim[0].quote, '旧版本写下的原话');
  assert.equal(legacyAppended.verbatim[1].session, legacySid);
});
