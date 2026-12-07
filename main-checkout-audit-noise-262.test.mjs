import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { apply } from './index.mjs';
import { buildSessionIntents, createIntentStore } from './intent.mjs';
import { buildWorkspaceOverview, createMergeHealthStore, createPurposeStore } from './purpose.mjs';
import * as worktree from './worktree.mjs';

const clientSource = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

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

function sha256Text(s) {
  return createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

function createHarness({ config, sessionId, workDir, log = [] }) {
  const tools = new Map();
  const dispatched = [];
  const jobs = new Map();
  let seq = 0;

  const sessions = new Map([[sessionId, { id: sessionId, cwd: workDir, log }]]);
  const run = async (_cfg, argv, options = {}) => {
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : '';
      const job_id = `A262-${++seq}`;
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
      return { job_id, status: record.status };
    }
    if (argv[0] === 'status') {
      return jobs.get(argv[1]) ?? { status: 'failed', job_id: argv[1] };
    }
    if (argv[0] === 'list') {
      return { jobs: [...jobs.values()], total: jobs.size };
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
    systemPrompt: { section: () => () => {} },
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
  return { tools, dispatched, jobs, exec };
}

function finishJob(jobs, jobId, criterion = '任务完成') {
  const rec = jobs.get(jobId);
  rec.status = 'completed';
  rec.execution_status = 'completed';
  rec.finished_at = Date.now() / 1000;
  rec.report = {
    summary: 'ok',
    criteria: [{ criterion, status: 'met', evidence: 'ok' }],
    files_changed: [],
    blockers: [],
    unresolved: [],
    deviations: [],
  };
}

function loadClientExports() {
  let definition;
  const react = {
    Component: class { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: (initial) => [initial, () => {}],
    useRef: (current) => ({ current }),
    useEffect: () => {},
  };
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: (value) => { definition = value; } } },
    AbortController,
    setTimeout: () => 1,
    clearTimeout: () => {},
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  return definition.factory((name) => (name === 'react' ? react : { Button: 'button', Input: 'input', Checkbox: 'checkbox' }));
}

function flattenNodes(node) {
  if (node == null || node === false || typeof node !== 'object') return [];
  return [node, ...(Array.isArray(node.children) ? node.children.flatMap(flattenNodes) : [])];
}

function collectText(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (typeof node !== 'object') return '';
  return (Array.isArray(node.children) ? node.children : []).map(collectText).join('');
}

test('audit-262 (1): pre-existing dirty file content-only change across consecutive jobs produces no receipt warning, no warning entry, and merges into one info record per repo+file', async (t) => {
  const root = makeTempDir(t, 'audit262-weak-');
  const repoA = path.join(root, 'opsec');
  const repoB = path.join(root, 'pentest');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA, { 'src/a.txt': 'a-init\n' });
  initGitRepo(repoB, { '626-work/logs/artex-stderr.log': '[boot]\n' });

  // Pre-existing tracked dirty log file in repoB (simulating artex-stderr.log)
  const logFile = path.join(repoB, '626-work', 'logs', 'artex-stderr.log');
  let logText = '[boot]\n[tick 0]\n';
  writeFileSync(logFile, logText);

  const sessionId = 'session-26200001';
  const h = createHarness({
    sessionId,
    workDir: repoA,
    log: [userEvent('修改 opsec 代码')],
    config: {
      stateDir,
      workspaces: [root],
      worktree: { repos: [repoA, repoB], root: wtRoot, perJob: true },
    },
  });
  await h.tools.get('codex_intent').execute({ action: 'open', quote: '修改 opsec 代码', tag: '改代码' }, h.exec);

  const jobIds = [];
  let firstUpdatedAt = null;
  let lastHash = null;

  // Run 3 consecutive write jobs; during each job, artex-stderr.log appends a new line (still ` M`, only content hash changes)
  for (let i = 1; i <= 3; i++) {
    const started = await h.tools.get('codex_run').execute({
      task: `第 ${i} 次更新 src/a.txt`,
      acceptance: [`第 ${i} 次完成`],
      write: true,
      intent_id: 'I1',
      cwd: repoA,
      scope: ['src/a.txt'],
    }, h.exec);
    jobIds.push(started.job_id);

    logText += `[tick ${i}] C2 snapshot updated\n`;
    writeFileSync(logFile, logText);
    lastHash = sha256Text(logText);

    finishJob(h.jobs, started.job_id, `第 ${i} 次完成`);
    const statusRes = await h.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, h.exec);

    assert.equal(statusRes.main_checkout_touched, undefined,
      `job #${i} weak dirty-file content change must NOT set main_checkout_touched`);
    assert.doesNotMatch(statusRes.next ?? '', /本单期间这些主检出文件发生了变化/,
      `job #${i} weak dirty-file content change must NOT append planner receipt warning`);

    const mhEntries = Object.values(createMergeHealthStore(stateDir).all());
    const warningEntries = mhEntries.filter(e => e.source === 'main_checkout_audit' && e.status === 'warning');
    const infoEntries = mhEntries.filter(e => e.source === 'main_checkout_audit' && e.status === 'info');
    assert.equal(warningEntries.length, 0, `job #${i} must NOT write any warning entry to merge-health.json`);
    assert.equal(infoEntries.length, 1, `consecutive jobs must merge into a single info entry per repo+file (job #${i})`);
    assert.equal(infoEntries[0].occurrences, i, `info entry occurrences must increment to ${i}`);
    assert.equal(infoEntries[0].job_id, started.job_id);
    if (i === 1) firstUpdatedAt = infoEntries[0].updatedAt;
    else assert.ok(Date.parse(infoEntries[0].updatedAt) >= Date.parse(firstUpdatedAt));
  }

  // Idempotent re-query of job #3 must NOT bump occurrences again
  const requery = await h.tools.get('codex_status').execute({ job_id: jobIds[2], wait_seconds: 0 }, h.exec);
  assert.equal(requery.main_checkout_touched, undefined);
  const mergeHealthStore = createMergeHealthStore(stateDir);
  const infoEntries = Object.values(mergeHealthStore.all()).filter(e => e.source === 'main_checkout_audit' && e.status === 'info');
  assert.equal(infoEntries.length, 1);
  assert.equal(infoEntries[0].occurrences, 3, 'idempotent codex_status re-query must not double-count occurrences');
  assert.equal(infoEntries[0].after_hash, lastHash);
  assert.equal(infoEntries[0].file, '626-work/logs/artex-stderr.log');
  assert.equal(readFileSync(logFile, 'utf8'), logText, 'plugin must never touch or alter main checkout files');

  // Intent dock: no warning, non-blocking
  const intentStore = createIntentStore(stateDir);
  const intentSnap = await buildSessionIntents({
    sessionId,
    stateDirectory: stateDir,
    intentStore,
    mergeHealthStore,
    conductor: { list: async () => ({ jobs: [...h.jobs.values()] }) },
  });
  assert.equal(intentSnap.intents[0].state, 'verifying', 'weak info record must never block intent');
  assert.equal(intentSnap.intents[0].warnings, undefined, 'intent dock must NOT show warning for weak info');
  assert.equal(intentSnap.warnings, undefined, 'session dock warnings must NOT include weak info');

  // Workspace overview: status stays ok, excluded from attention, no warning on intent, visible in overview details (merge_health.issues)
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
  assert.equal(conv.merge_health.status, 'ok', 'weak-only info must keep conv.merge_health.status as ok');
  assert.equal(conv.merge_health.reason, null);
  assert.equal(overview.attention.some(a => a.session_id === sessionId), false,
    'weak-only info must NOT put session into overview attention');
  assert.equal(conv.intents[0].warnings, undefined);
  assert.equal(conv.merge_health.issues.length, 1, 'weak info record must be visible in overview details (merge_health.issues)');
  assert.equal(conv.merge_health.issues[0].status, 'info');
  assert.equal(conv.merge_health.issues[0].occurrences, 3);
});

test('audit-262 (2a): clean-to-dirty, new untracked, dirty-to-clean, and status-code change (M->D) still report as strong signals while excluding co-occurring weak dirty-log noise', async (t) => {
  const root = makeTempDir(t, 'audit262-strong-files-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA, { 'src/a.txt': 'a-init\n' });
  const gitB = initGitRepo(repoB, {
    'tracked-clean.txt': 'clean\n',
    'tracked-to-revert.txt': 'orig\n',
    'tracked-to-delete.txt': 'orig-del\n',
    'logs/noisy.log': 'boot\n',
  });

  // Pre-existing dirty files before jobs start
  writeFileSync(path.join(repoB, 'tracked-to-revert.txt'), 'orig\ndirty\n');
  writeFileSync(path.join(repoB, 'tracked-to-delete.txt'), 'orig-del\ndirty\n');
  let noisyText = 'boot\nline0\n';
  writeFileSync(path.join(repoB, 'logs', 'noisy.log'), noisyText);

  const sessionId = 'session-26200002';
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

  const scenarios = [
    {
      name: 'clean tracked file modified (null -> M)',
      mutate: () => writeFileSync(path.join(repoB, 'tracked-clean.txt'), 'clean\nmutated\n'),
      expectPath: 'tracked-clean.txt',
      expectChange: 'added_dirty',
    },
    {
      name: 'new untracked file added (null -> ??)',
      mutate: () => writeFileSync(path.join(repoB, 'brand-new.txt'), 'untracked\n'),
      expectPath: 'brand-new.txt',
      expectChange: 'added_dirty',
    },
    {
      name: 'dirty file reverted to clean (M -> null)',
      mutate: () => gitB('checkout', '--', 'tracked-to-revert.txt'),
      expectPath: 'tracked-to-revert.txt',
      expectChange: 'cleared_dirty',
    },
    {
      name: 'dirty file status changed (M -> D via unlink)',
      mutate: () => unlinkSync(path.join(repoB, 'tracked-to-delete.txt')),
      expectPath: 'tracked-to-delete.txt',
      expectChange: 'status_changed',
    },
  ];

  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    const started = await h.tools.get('codex_run').execute({
      task: `强信号场景 ${i + 1}: ${sc.name}`,
      acceptance: [`场景 ${i + 1} 完成`],
      write: true,
      intent_id: 'I1',
      cwd: repoA,
      scope: ['src/a.txt'],
    }, h.exec);

    // Trigger both the strong signal AND a co-occurring weak already-dirty log append in the same repo
    sc.mutate();
    noisyText += `tick-${i + 1}\n`;
    writeFileSync(path.join(repoB, 'logs', 'noisy.log'), noisyText);

    finishJob(h.jobs, started.job_id, `场景 ${i + 1} 完成`);
    const res = await h.tools.get('codex_status').execute({ job_id: started.job_id, wait_seconds: 0 }, h.exec);

    assert.ok(Array.isArray(res.main_checkout_touched) && res.main_checkout_touched.length === 1,
      `${sc.name}: must report main_checkout_touched`);
    const item = res.main_checkout_touched[0];
    assert.equal(item.signal, 'strong', `${sc.name}: touched entry must be tagged signal='strong'`);
    const hit = item.files.find(f => f.path === sc.expectPath);
    assert.ok(hit, `${sc.name}: expected ${sc.expectPath} in strong main_checkout_touched`);
    assert.equal(hit.change, sc.expectChange, `${sc.name}: expected change=${sc.expectChange}`);
    assert.equal(hit.signal, 'strong', `${sc.name}: expected file signal='strong'`);
    assert.equal(item.files.some(f => f.path === 'logs/noisy.log'), false,
      `${sc.name}: co-occurring weak dirty log must NOT pollute strong main_checkout_touched`);
    assert.match(res.next ?? '', /本单期间这些主检出文件发生了变化/);

    const mh = Object.values(createMergeHealthStore(stateDir).all());
    assert.ok(mh.some(e => e.job_id === started.job_id && e.status === 'warning' && e.reason === 'main_checkout_touched'),
      `${sc.name}: must record warning entry in merge-health.json`);
  }

  // Co-occurring weak noisy.log across all 4 jobs was merged into 1 single info entry with occurrences=4
  const infoEntries = Object.values(createMergeHealthStore(stateDir).all())
    .filter(e => e.source === 'main_checkout_audit' && e.status === 'info');
  assert.equal(infoEntries.length, 1);
  assert.equal(infoEntries[0].file, 'logs/noisy.log');
  assert.equal(infoEntries[0].occurrences, scenarios.length);
});

test('audit-262 (2b): stash count change and unexplained (non-plugin) HEAD change still report as strong signals', async (t) => {
  const root = makeTempDir(t, 'audit262-strong-git-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const wtRoot = path.join(root, 'wts');
  const stateDir = path.join(root, 'state');
  initGitRepo(repoA, { 'src/a.txt': 'a-init\n' });
  const gitB = initGitRepo(repoB, { 'src/b.txt': 'b-init\n', 'logs/dirty.log': 'init\n' });

  // Pre-existing dirty file so we can verify weak noise stays excluded from strong alert
  let dirtyLog = 'init\ndirty\n';
  writeFileSync(path.join(repoB, 'logs', 'dirty.log'), dirtyLog);

  const sessionId = 'session-26200003';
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

  // Case 1: stash count change (0 -> 1)
  const jStash = await h.tools.get('codex_run').execute({
    task: '验证 stash 变化仍按强信号报',
    acceptance: ['stash 测试完成'],
    write: true,
    intent_id: 'I1',
    cwd: repoA,
    scope: ['src/a.txt'],
  }, h.exec);
  writeFileSync(path.join(repoB, 'stash-only.txt'), 'temp\n');
  gitB('stash', 'push', '-u', '-m', 'ext-stash', '--', 'stash-only.txt');
  dirtyLog += 'append-1\n';
  writeFileSync(path.join(repoB, 'logs', 'dirty.log'), dirtyLog);

  finishJob(h.jobs, jStash.job_id, 'stash 测试完成');
  const stashRes = await h.tools.get('codex_status').execute({ job_id: jStash.job_id, wait_seconds: 0 }, h.exec);
  assert.ok(stashRes.main_checkout_touched?.length === 1);
  assert.equal(stashRes.main_checkout_touched[0].signal, 'strong');
  assert.equal(stashRes.main_checkout_touched[0].stash_changed, true);
  assert.equal(stashRes.main_checkout_touched[0].stash_before, 0);
  assert.equal(stashRes.main_checkout_touched[0].stash_after, 1);
  assert.equal(stashRes.main_checkout_touched[0].files.length, 0, 'weak dirty.log append must not appear in strong files');
  assert.match(stashRes.next ?? '', /stash 0→1/);

  // Case 2: non-plugin HEAD change (external commit in repoB main checkout)
  const jHead = await h.tools.get('codex_run').execute({
    task: '验证非插件合并的 HEAD 变化仍按强信号报',
    acceptance: ['HEAD 测试完成'],
    write: true,
    intent_id: 'I1',
    cwd: repoA,
    scope: ['src/a.txt'],
  }, h.exec);
  writeFileSync(path.join(repoB, 'src', 'b.txt'), 'b-external-commit\n');
  gitB('add', 'src/b.txt');
  gitB('commit', '-q', '-m', 'external direct commit');
  dirtyLog += 'append-2\n';
  writeFileSync(path.join(repoB, 'logs', 'dirty.log'), dirtyLog);

  finishJob(h.jobs, jHead.job_id, 'HEAD 测试完成');
  const headRes = await h.tools.get('codex_status').execute({ job_id: jHead.job_id, wait_seconds: 0 }, h.exec);
  assert.ok(headRes.main_checkout_touched?.length === 1);
  assert.equal(headRes.main_checkout_touched[0].signal, 'strong');
  assert.equal(headRes.main_checkout_touched[0].head_changed, true);
  assert.notEqual(headRes.main_checkout_touched[0].head_before, headRes.main_checkout_touched[0].head_after);
  assert.equal(headRes.main_checkout_touched[0].files.length, 0, 'weak dirty.log append must not appear in strong files');
  assert.match(headRes.next ?? '', /HEAD /);
  assert.match(headRes.next ?? '', /不要再动主检出，请告诉用户/);
});

test('audit-262 (3): merge-health info entries enforce 24h TTL and <=50 cap without evicting strong warnings, and overview UI renders info in details without warning icon', async (t) => {
  const mhDir = makeTempDir(t, 'audit262-cap-');
  const mhStore = createMergeHealthStore(mhDir);
  assert.equal(typeof mhStore.recordMainCheckoutInfo, 'function',
    'mergeHealthStore must expose recordMainCheckoutInfo');

  // Pre-seed an expired (>24h) info entry
  const expiredTs = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  writeFileSync(path.join(mhDir, 'merge-health.json'), JSON.stringify({
    version: 1,
    entries: {
      'main_touch_info::d:/old::logs/expired.log': {
        key: 'main_touch_info::d:/old::logs/expired.log',
        source: 'main_checkout_audit',
        signal: 'weak',
        repo: 'D:/old',
        status: 'info',
        reason: 'main_checkout_dirty_content_changed',
        file: 'logs/expired.log',
        files: ['logs/expired.log'],
        count: 5,
        occurrences: 5,
        job_id: 'EXPIRED-INFO',
        updatedAt: expiredTs,
      },
    },
  }));

  // Record 20 strong warnings and 40 distinct weak info files -> total must stay <= 50 and all 20 warnings survive
  for (let i = 0; i < 20; i++) {
    mhStore.recordMainCheckoutTouched('session-cap', `WARN-${i}`, 'I1', [{
      repo: 'D:/repo-x',
      head_changed: false,
      stash_changed: false,
      files: [{ path: `w${i}.txt`, change: 'added_dirty', signal: 'strong', before_hash: null, after_hash: `wh${i}` }],
    }]);
  }
  for (let i = 0; i < 40; i++) {
    mhStore.recordMainCheckoutInfo('session-cap', `INFO-${i}`, 'I1', [{
      repo: 'D:/repo-x',
      files: [{ path: `logs/f${i}.log`, change: 'modified', signal: 'weak', before_hash: `b${i}`, after_hash: `a${i}`, before_status: ' M', after_status: ' M' }],
    }]);
  }

  const allEntries = Object.values(mhStore.all());
  const auditEntries = allEntries.filter(e => e.source === 'main_checkout_audit');
  assert.ok(auditEntries.length <= 50, `main_checkout_audit entries must be capped at <= 50, got ${auditEntries.length}`);
  assert.equal(allEntries.some(e => e.job_id === 'EXPIRED-INFO'), false, 'expired (>24h) info entry must be pruned');
  const warningsKept = auditEntries.filter(e => e.status === 'warning');
  assert.equal(warningsKept.length, 20, 'weak info entries must not evict stronger warning entries under cap');

  // Verify client.js ProjectOverviewContent renders weak info in overview details WITHOUT warning icon
  const clientExports = loadClientExports();
  const tree = clientExports.ProjectOverviewContent({
    embedded: true,
    data: {
      generated_at: new Date().toISOString(),
      projects: [{
        project: 'D:/repo-x',
        name: 'repo-x',
        is_git: true,
        summary: { conversations: 1, intents: 1, ready_to_merge: 0, blocked: 0, waiting_user: 0 },
        conversations: [{
          session_id: 'session-cap',
          purpose: '测试弱信号总览',
          status: 'idle',
          updated_at: Date.now(),
          merge_health: {
            status: 'ok',
            reason: null,
            message: null,
            files: [],
            issues: [{
              source: 'main_checkout_audit',
              repo: 'D:/repo-x',
              status: 'info',
              reason: 'main_checkout_dirty_content_changed',
              message: '主检出已有脏文件内容更新（logs/artex.log）（累计 4 次）',
              files: ['logs/artex.log'],
              occurrences: 4,
              updatedAt: new Date().toISOString(),
            }],
          },
          intents: [{ id: 'I1', tag: '改代码', state: 'verifying', state_label: '核验中', updated_at: new Date().toISOString() }],
        }],
      }],
    },
  });
  const allNodes = flattenNodes(tree);
  assert.equal(allNodes.some(n => n.props?.['data-dcc-ov-main-checkout-warn']), false,
    'overview card must NOT render main-checkout warning banner for weak info');
  assert.equal(allNodes.some(n => n.props?.['data-dcc-ov-intent-warning']), false,
    'overview card must NOT render intent warning icon for weak info');
  assert.equal(collectText(tree).includes('⚠'), false,
    'overview card with only weak info must NOT display warning icon ⚠');
  const infoDetail = allNodes.find(n => n.props?.['data-dcc-ov-main-checkout-info']);
  assert.ok(infoDetail, 'overview details must expose weak info record via data-dcc-ov-main-checkout-info');
  assert.match(collectText(infoDetail), /logs\/artex\.log/);
});
