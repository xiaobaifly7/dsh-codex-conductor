import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { apply } from './index.mjs';
import { buildSessionIntents, createIntentStore } from './intent.mjs';
import { buildWorkspaceOverview, createMergeHealthStore, createPurposeStore } from './purpose.mjs';
import {
  PERSIST_SCAN_INTERVAL_MS,
  createPersistIntoWorktreeScanner,
  deriveManagedWorktreeRoots,
  findPersistIntoWorktreeHits,
  formatPersistIntoWorktreeMessage,
  listWindowsScheduledTasks,
} from './worktree.mjs';

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }));
  return dir;
}

function initGitRepo(dir, files = { 'src/a.txt': 'init\n' }) {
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

function createHarness({ config, sessionId, workDir, log = [], deps = {} }) {
  const tools = new Map();
  const jobs = new Map();
  const warnings = [];
  const effects = [];
  let promptProvider = null;
  let seq = 0;

  const sessions = new Map([[sessionId, { id: sessionId, cwd: workDir, log }]]);
  const run = async (_cfg, argv, options = {}) => {
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const cwdIdx = argv.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : '';
      const job_id = `P266-${++seq}`;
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
      jobs.set(job_id, record);
      return { job_id, status: record.status };
    }
    if (argv[0] === 'status') {
      return jobs.get(argv[1]) ?? { status: 'failed', job_id: argv[1] };
    }
    if (argv[0] === 'list') {
      return { jobs: [...jobs.values()], total: jobs.size };
    }
    if (argv[0] === 'review') {
      const jobId = argv[1];
      const payload = JSON.parse(options.stdin);
      const rec = jobs.get(jobId);
      if (rec) {
        rec.verification_status = payload.status;
        rec.review = payload;
      }
      return rec ?? { job_id: jobId, verification_status: payload.status };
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
    ...services,
    get: (name) => services[name],
    on: () => () => {},
    effect: (fn) => {
      const cleanup = fn?.();
      if (typeof cleanup === 'function') effects.push(cleanup);
      return cleanup;
    },
    logger: {
      info: () => {},
      warn: (msg) => warnings.push(String(msg)),
      error: (msg) => warnings.push(String(msg)),
    },
  };

  apply(ctx, config, run, undefined, deps);
  const exec = { agent: { id: sessionId, session: sessions.get(sessionId) } };
  const dispose = () => {
    for (const fn of effects) {
      try { fn(); } catch {}
    }
  };
  const getSystemPrompt = () => (typeof promptProvider === 'function' ? promptProvider({ scope: { id: sessionId } }) : '');
  return { tools, jobs, warnings, exec, dispose, getSystemPrompt };
}

test('matches conversation worktree path, _j slot path, Chinese paths with case/slash variations, and ignores normal tasks', () => {
  const roots = deriveManagedWorktreeRoots({
    repos: ['F:\\渗透', 'E:\\Projects\\opsec'],
    sessionWorktrees: {
      'session-a1b2c3d4::f:/渗透': {
        status: 'open',
        repo: 'F:\\渗透',
        path: 'F:\\conversation-worktrees\\渗透\\a1b2c3d4',
      },
      'session-shared01::e:/projects/opsec': {
        status: 'shared',
        repo: 'E:\\Projects\\opsec',
        path: 'E:\\Projects\\opsec', // defensive: shared path == repo must NOT become temp root
      },
    },
    jobSlots: [
      {
        slot_id: '_j/1',
        repo: 'E:\\Projects\\opsec',
        path: 'E:\\Projects\\conversation-worktrees\\opsec\\_j\\1',
        session_owner: 'session-slotowner',
      },
    ],
  });

  const tasks = [
    // 1. Conversation worktree hit (Chinese path, Arguments)
    {
      TaskName: 'AsaConfigDrift',
      TaskPath: '\\',
      Execute: 'powershell.exe',
      Arguments: '-NoProfile -File "F:\\conversation-worktrees\\渗透\\a1b2c3d4\\scripts\\AsaConfigDrift.ps1" -Out C:\\logs\\drift.json',
      WorkingDirectory: '',
    },
    // 2. Per-job _j slot hit (Execute / Arguments)
    {
      TaskName: 'Heal-PortProxy-3425',
      TaskPath: '\\',
      Execute: 'C:\\Windows\\System32\\wscript.exe',
      Arguments: '//B //Nologo "E:\\Projects\\conversation-worktrees\\opsec\\_j\\1\\heal.vbs"',
      WorkingDirectory: '',
    },
    // 3. Chinese path + uppercase/lowercase + forward slashes in WorkingDirectory (cleaned-up worktree under derived root)
    {
      TaskName: 'OpSec-PanelAutoRefresh',
      TaskPath: '\\Ops\\',
      Execute: 'pwsh.exe',
      Arguments: '-File refresh.ps1',
      WorkingDirectory: 'f:/CONVERSATION-WORKTREES/渗透/deadbeef/',
    },
    // 4. Case + slash difference in Execute pointing to unowned _j/2 slot under derived _j root
    {
      TaskName: 'SlotExecCaseSlash',
      TaskPath: '\\',
      Execute: '"e:/projects/CONVERSATION-WORKTREES/OPSEC/_J/2/bin/agent.exe"',
      Arguments: '',
      WorkingDirectory: '',
    },
    // 5. Normal tasks that MUST NOT match: main repo, sibling prefix dir, unrelated path
    {
      TaskName: 'MainRepoTask',
      TaskPath: '\\',
      Execute: 'powershell.exe',
      Arguments: '-File "F:\\渗透\\scripts\\AsaConfigDrift.ps1"',
      WorkingDirectory: 'F:\\渗透',
    },
    {
      TaskName: 'MainOpsecTask',
      TaskPath: '\\',
      Execute: 'pwsh.exe',
      Arguments: '-File "E:\\Projects\\opsec\\scripts\\heal.ps1"',
      WorkingDirectory: 'E:\\Projects\\opsec',
    },
    {
      TaskName: 'SiblingPrefixTask',
      TaskPath: '\\',
      Execute: 'pwsh.exe',
      Arguments: '-File "E:\\Projects\\conversation-worktrees\\opsec-backup\\heal.ps1"',
      WorkingDirectory: '',
    },
    {
      TaskName: 'SystemTask',
      TaskPath: '\\Microsoft\\Windows\\',
      Execute: 'C:\\Windows\\System32\\sc.exe',
      Arguments: 'start w32time',
      WorkingDirectory: 'C:\\Windows\\System32',
    },
  ];

  const hits = findPersistIntoWorktreeHits(tasks, roots);
  assert.equal(hits.length, 4, 'only the 4 temp-worktree tasks should match');

  const byName = new Map(hits.map((h) => [h.taskName, h]));

  const asa = byName.get('AsaConfigDrift');
  assert.ok(asa);
  assert.equal(asa.sessionId, 'session-a1b2c3d4');
  assert.equal(asa.matchedPath, 'F:\\conversation-worktrees\\渗透\\a1b2c3d4\\scripts\\AsaConfigDrift.ps1');
  assert.equal(asa.matchedField, 'Arguments');
  assert.equal(
    asa.message,
    formatPersistIntoWorktreeMessage('AsaConfigDrift', 'F:\\conversation-worktrees\\渗透\\a1b2c3d4\\scripts\\AsaConfigDrift.ps1'),
  );
  assert.equal(
    asa.message,
    '计划任务 AsaConfigDrift 的命令指向临时工作区 F:\\conversation-worktrees\\渗透\\a1b2c3d4\\scripts\\AsaConfigDrift.ps1。工作区合并清理或复用后它会失效，或把文件写回工作区挡住合并。请把脚本改成主仓库路径、输出放到仓库外。',
  );

  const heal = byName.get('Heal-PortProxy-3425');
  assert.ok(heal);
  assert.equal(heal.sessionId, 'session-slotowner');
  assert.equal(heal.slotId, '_j/1');
  assert.equal(heal.matchedPath, 'E:\\Projects\\conversation-worktrees\\opsec\\_j\\1\\heal.vbs');

  const panel = byName.get('Ops\\OpSec-PanelAutoRefresh');
  assert.ok(panel);
  assert.equal(panel.sessionId, null);
  assert.equal(panel.matchedField, 'WorkingDirectory');
  assert.equal(panel.matchedPath, 'f:/CONVERSATION-WORKTREES/渗透/deadbeef/');

  const execHit = byName.get('SlotExecCaseSlash');
  assert.ok(execHit);
  assert.equal(execHit.matchedField, 'Execute');
  assert.equal(execHit.matchedPath, 'e:/projects/CONVERSATION-WORKTREES/OPSEC/_J/2/bin/agent.exe');
});

test('scanner skips on non-win32, enforces 10-min throttle, clears fixed tasks, and expires entries after 24h', async (t) => {
  const stateDir = makeTempDir(t, 'persist-scan-');
  const mh = createMergeHealthStore(stateDir);
  const roots = deriveManagedWorktreeRoots({ repos: ['D:\\工作区\\渗透测试'] });

  // 1. Non-win32 MUST NOT call listTasks
  let nonWinCalls = 0;
  const nonWinScanner = createPersistIntoWorktreeScanner({
    platform: 'linux',
    listTasks: async () => { nonWinCalls += 1; return []; },
    getRoots: () => roots,
    mergeHealthStore: mh,
  });
  const nonWinRes = await nonWinScanner.scan();
  assert.equal(nonWinRes.skipped, true);
  assert.equal(nonWinRes.reason, 'non_win32');
  assert.equal(nonWinCalls, 0);

  // 2. Win32 with controllable clock & task list
  let nowMs = 1_700_000_000_000;
  let calls = 0;
  let currentTasks = [
    {
      TaskName: 'AsaConfigDrift',
      TaskPath: '\\',
      Execute: 'powershell.exe',
      Arguments: '-File "d:/工作区/conversation-worktrees/渗透测试/11223344/run.ps1"',
      WorkingDirectory: '',
    },
  ];
  const scanner = createPersistIntoWorktreeScanner({
    platform: 'win32',
    listTasks: async () => { calls += 1; return currentTasks; },
    getRoots: () => roots,
    mergeHealthStore: mh,
    throttleMs: PERSIST_SCAN_INTERVAL_MS,
    now: () => nowMs,
  });

  // First scan runs and writes merge-health warning
  const r1 = await scanner.scan();
  assert.equal(r1.ok, true);
  assert.equal(r1.skipped, false);
  assert.equal(calls, 1);
  let entries = mh.all(nowMs);
  assert.ok(entries['persist_into_worktree::AsaConfigDrift']);
  assert.equal(entries['persist_into_worktree::AsaConfigDrift'].status, 'warning');
  assert.equal(entries['persist_into_worktree::AsaConfigDrift'].reason, 'persist_into_worktree');

  // Within 10 minutes -> throttled (no listTasks call)
  nowMs += PERSIST_SCAN_INTERVAL_MS - 1;
  const r2 = await scanner.scan();
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, 'throttled');
  assert.equal(calls, 1);

  // After 10 minutes and task fixed -> runs and clears entry from merge-health
  nowMs += 1;
  currentTasks = [
    {
      TaskName: 'AsaConfigDrift',
      TaskPath: '\\',
      Execute: 'powershell.exe',
      Arguments: '-File "D:\\工作区\\渗透测试\\run.ps1"',
      WorkingDirectory: '',
    },
  ];
  const r3 = await scanner.scan();
  assert.equal(r3.ok, true);
  assert.equal(r3.hits.length, 0);
  assert.equal(calls, 2);
  entries = mh.all(nowMs);
  assert.equal(entries['persist_into_worktree::AsaConfigDrift'], undefined, 'fixed task must be auto-cleared');

  // Re-introduce hit and verify 24h TTL expiration
  nowMs += PERSIST_SCAN_INTERVAL_MS;
  currentTasks = [
    {
      TaskName: 'ExpireMe',
      TaskPath: '\\',
      Execute: 'pwsh.exe',
      Arguments: '-File "D:\\工作区\\conversation-worktrees\\渗透测试\\_j\\1\\x.ps1"',
      WorkingDirectory: '',
    },
  ];
  await scanner.scan();
  assert.ok(mh.all(nowMs)['persist_into_worktree::ExpireMe']);
  assert.ok(mh.all(nowMs + 24 * 60 * 60 * 1000)['persist_into_worktree::ExpireMe'], 'still alive at exactly 24h');
  assert.equal(mh.all(nowMs + 24 * 60 * 60 * 1000 + 1)['persist_into_worktree::ExpireMe'], undefined, 'pruned after 24h');
});

test('scanner handles timeout and errors silently with one log line without throwing, blocking, or wiping existing entries', async (t) => {
  const stateDir = makeTempDir(t, 'persist-err-');
  const mh = createMergeHealthStore(stateDir);
  const roots = deriveManagedWorktreeRoots({ repos: ['G:\\repo'] });
  const logs = [];
  let nowMs = 1_700_000_000_000;

  // Seed an existing valid warning first
  mh.syncPersistIntoWorktree([{
    taskName: 'KeepAliveTask',
    matchedPath: 'G:\\conversation-worktrees\\repo\\_j\\1\\a.ps1',
    matchedField: 'Arguments',
    repo: 'G:\\repo',
    sessionId: null,
  }], { nowMs });
  assert.ok(mh.all(nowMs)['persist_into_worktree::KeepAliveTask']);

  // 1. Error case
  const errScanner = createPersistIntoWorktreeScanner({
    platform: 'win32',
    listTasks: async () => { throw new Error('access denied'); },
    getRoots: () => roots,
    mergeHealthStore: mh,
    throttleMs: 100,
    now: () => nowMs,
    logger: { warn: (m) => logs.push(String(m)) },
  });
  const errRes = await errScanner.scan();
  assert.equal(errRes.ok, false);
  assert.equal(errRes.reason, 'error');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /access denied/);
  assert.ok(mh.all(nowMs)['persist_into_worktree::KeepAliveTask'], 'existing entry must not be wiped on listing error');

  // 2. Timeout case (hanging listTasks must abort within timeoutMs and not block)
  let signalAborted = false;
  const timeoutScanner = createPersistIntoWorktreeScanner({
    platform: 'win32',
    listTasks: ({ signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        signalAborted = true;
        reject(new Error('aborted'));
      });
    }),
    getRoots: () => roots,
    mergeHealthStore: mh,
    timeoutMs: 60,
    throttleMs: 100,
    now: () => nowMs,
    logger: { warn: (m) => logs.push(String(m)) },
  });
  // 扫描器的超时计时器是 unref 的（不拖住宿主退出）；测试里没有别的句柄时 Linux 会先清空事件循环，这里撑住到扫描结束。
  const keepAlive = setInterval(() => {}, 1_000);
  const started = Date.now();
  const toRes = await timeoutScanner.scan().finally(() => clearInterval(keepAlive));
  const elapsed = Date.now() - started;
  assert.equal(toRes.ok, false);
  assert.equal(toRes.reason, 'error');
  assert.equal(signalAborted, true);
  assert.ok(elapsed < 2000, `timeout should not block (elapsed=${elapsed}ms)`);
  assert.equal(logs.length, 2);
  assert.match(logs[1], /timeout/i);
  assert.ok(mh.all(nowMs)['persist_into_worktree::KeepAliveTask'], 'existing entry must not be wiped on timeout');
});

test('listWindowsScheduledTasks parses array, single object, empty output, Chinese UTF-8, errors, and skips non-win32', async () => {
  let called = 0;
  const nonWin = await listWindowsScheduledTasks({
    platform: 'darwin',
    execFileFn: () => { called += 1; },
  });
  assert.deepEqual(nonWin, []);
  assert.equal(called, 0);

  // Single JSON object (PowerShell ConvertTo-Json returns object when count === 1)
  const single = await listWindowsScheduledTasks({
    platform: 'win32',
    execFileFn: (_cmd, _args, _opts, cb) => {
      cb(null, JSON.stringify({
        TaskName: 'AsaConfigDrift',
        TaskPath: '\\',
        Execute: 'powershell.exe',
        Arguments: '-File "F:\\conversation-worktrees\\渗透\\abc\\drift.ps1"',
        WorkingDirectory: '',
      }), '');
    },
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].TaskName, 'AsaConfigDrift');
  assert.match(single[0].Arguments, /渗透/);

  // Empty stdout -> []
  const empty = await listWindowsScheduledTasks({
    platform: 'win32',
    execFileFn: (_cmd, _args, _opts, cb) => cb(null, '   \r\n', ''),
  });
  assert.deepEqual(empty, []);

  // Process error -> rejects
  await assert.rejects(
    () => listWindowsScheduledTasks({
      platform: 'win32',
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error('spawn ENOENT'), '', 'not found'),
    }),
    /not found|ENOENT/,
  );
});

test('integration: write-job closeout triggers throttled scan, codex_status notifies planner once per task, and rules are synced', async (t) => {
  const root = makeTempDir(t, 'persist-e2e-');
  const repo = path.join(root, '渗透项目');
  const stateDir = path.join(root, 'state');
  initGitRepo(repo);

  const sessionId = 'session-12345678';
  const wtRoot = path.join(root, 'wt-root');
  let nowMs = Date.now();
  let scanCalls = 0;
  let fakeTasks = [];
  let scanDone;
  let scanDonePromise = new Promise((r) => { scanDone = r; });

  const h = createHarness({
    sessionId,
    workDir: repo,
    log: [userEvent('帮我配置一个定时任务并改一下 src/a.txt')],
    config: {
      stateDir,
      workspaces: [root],
      worktree: { repos: [repo], root: wtRoot, perJob: false },
      autoVerify: { mode: 'off' },
    },
    deps: {
      persistScanPlatform: 'win32',
      persistScanThrottleMs: PERSIST_SCAN_INTERVAL_MS,
      persistScanNow: () => nowMs,
      listScheduledTasks: async () => {
        scanCalls += 1;
        const out = fakeTasks;
        scanDone?.();
        return out;
      },
    },
  });
  t.after(() => h.dispose());

  // Verify rules synced in docs/planner-intents.md, PLANNER_WORKFLOW, and executor-agents.md
  const intentsDoc = readFileSync(new URL('./docs/planner-intents.md', import.meta.url), 'utf8');
  const executorDoc = readFileSync(new URL('./executor-agents.md', import.meta.url), 'utf8');
  const sysPrompt = h.getSystemPrompt();
  for (const [label, text] of [
    ['docs/planner-intents.md', intentsDoc],
    ['PLANNER_WORKFLOW', sysPrompt],
    ['executor-agents.md', executorDoc],
  ]) {
    assert.match(text, /计划任务/, `${label} must mention scheduled tasks`);
    assert.match(text, /主仓库路径/, `${label} must require main repo path`);
    assert.match(text, /仓库外/, `${label} must require outputs/logs/state outside repo`);
    assert.match(text, /不得使用当前临时工作区或槽位/, `${label} must forbid current worktree or slot paths`);
  }

  // Open an intent and dispatch a write job so conversation worktree is created
  await h.tools.get('codex_intent').execute({
    action: 'open',
    quote: '帮我配置一个定时任务并改一下 src/a.txt',
    tag: '配置定时任务改a',
  }, h.exec);

  const runRes = await h.tools.get('codex_run').execute({
    task: '修改 src/a.txt',
    cwd: repo,
    write: true,
    scope: ['src/a.txt'],
    acceptance: ['src/a.txt 已更新'],
    wait_seconds: 0,
  }, h.exec);
  const jobId = runRes.job_id;
  const job = h.jobs.get(jobId);
  assert.ok(job?.cwd && job.cwd !== repo, 'write job should run inside conversation worktree');

  // Simulate scheduled task pointing into this conversation's worktree
  const scriptInWt = path.join(job.cwd, 'scripts', 'AsaConfigDrift.ps1');
  fakeTasks = [
    {
      TaskName: 'AsaConfigDrift',
      TaskPath: '\\',
      Execute: 'powershell.exe',
      Arguments: `-NoProfile -File "${scriptInWt}"`,
      WorkingDirectory: '',
    },
  ];

  // Mark job completed and close it via codex_review -> triggers async persist scan!
  job.status = 'completed';
  job.execution_status = 'completed';
  job.structured = {
    summary: '已更新 src/a.txt',
    criteria: [{ criterion: 'src/a.txt 已更新', status: 'met', evidence: '已修改' }],
    files_changed: ['src/a.txt'],
  };

  await h.tools.get('codex_review').execute({
    job_id: jobId,
    status: 'verified',
    criteria: [{ index: 1, status: 'met', evidence: '已核对 src/a.txt' }],
  }, h.exec);

  await scanDonePromise;
  // Wait a tick for merge-health persistence to complete
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(scanCalls, 1, 'write-job closeout should trigger scheduled task scan');

  const mhPath = path.join(stateDir, 'merge-health.json');
  const mhData = JSON.parse(readFileSync(mhPath, 'utf8'));
  const warnEntry = mhData.entries?.['persist_into_worktree::AsaConfigDrift'];
  assert.ok(warnEntry, 'merge-health.json must contain persist_into_worktree::AsaConfigDrift');
  assert.equal(warnEntry.status, 'warning');
  assert.equal(warnEntry.sessionId, sessionId);
  assert.equal(warnEntry.message, formatPersistIntoWorktreeMessage('AsaConfigDrift', scriptInWt));

  // Overview & session intents expose the warning without blocking
  const mhStore = createMergeHealthStore(stateDir);
  const overview = await buildWorkspaceOverview({
    stateDirectory: stateDir,
    purposeStore: createPurposeStore(stateDir),
    intentStore: createIntentStore(stateDir),
    mergeHealthStore: mhStore,
  });
  const convOverview = overview.projects.flatMap((p) => p.conversations).find((c) => c.session_id === sessionId);
  assert.ok(convOverview, 'session should appear in workspace overview');
  assert.equal(convOverview.merge_health.status, 'warning');
  assert.ok(convOverview.merge_health.issues.some((i) => i.reason === 'persist_into_worktree'));

  const intentsSnap = await buildSessionIntents({
    sessionId,
    stateDirectory: stateDir,
    intentStore: createIntentStore(stateDir),
    mergeHealthStore: mhStore,
  });
  assert.ok(intentsSnap.warnings?.some((w) => w.reason === 'persist_into_worktree'), 'session warnings should include persist_into_worktree');

  // Next codex_status in this session delivers the warning ONCE
  const status1 = await h.tools.get('codex_status').execute({ job_id: jobId, wait_seconds: 0 }, h.exec);
  const status1Text = JSON.stringify(status1);
  assert.match(status1Text, /计划任务 AsaConfigDrift 的命令指向临时工作区/, 'first codex_status must notify planner');

  // Second codex_status MUST NOT repeat the same task warning
  const status2 = await h.tools.get('codex_status').execute({ job_id: jobId, wait_seconds: 0 }, h.exec);
  const status2Text = JSON.stringify(status2);
  assert.doesNotMatch(status2Text, /计划任务 AsaConfigDrift 的命令指向临时工作区/, 'second codex_status must not repeat same task');

  // Closing a second write job within 10 minutes must be throttled
  const runRes2 = await h.tools.get('codex_run').execute({
    task: '再改一下 src/a.txt',
    cwd: repo,
    write: true,
    intent_id: 'I1',
    scope: ['src/a.txt'],
    acceptance: ['src/a.txt 再次更新'],
    wait_seconds: 0,
  }, h.exec);
  const job2 = h.jobs.get(runRes2.job_id);
  job2.status = 'completed';
  job2.execution_status = 'completed';
  job2.structured = {
    summary: '再次更新',
    criteria: [{ criterion: 'src/a.txt 再次更新', status: 'met', evidence: 'ok' }],
    files_changed: ['src/a.txt'],
  };
  await h.tools.get('codex_review').execute({
    job_id: runRes2.job_id,
    status: 'verified',
    criteria: [{ index: 1, status: 'met', evidence: '已核对' }],
  }, h.exec);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(scanCalls, 1, 'second closeout within 10 minutes must be throttled');

  // Advance clock by 10 minutes, fix the task, close a third write job -> scan runs and clears merge-health
  nowMs += PERSIST_SCAN_INTERVAL_MS;
  fakeTasks = [
    {
      TaskName: 'AsaConfigDrift',
      TaskPath: '\\',
      Execute: 'powershell.exe',
      Arguments: `-NoProfile -File "${path.join(repo, 'scripts', 'AsaConfigDrift.ps1')}"`,
      WorkingDirectory: '',
    },
  ];
  scanDonePromise = new Promise((r) => { scanDone = r; });
  const runRes3 = await h.tools.get('codex_run').execute({
    task: '第三次改 src/a.txt',
    cwd: repo,
    write: true,
    intent_id: 'I1',
    scope: ['src/a.txt'],
    acceptance: ['src/a.txt 第三次更新'],
    wait_seconds: 0,
  }, h.exec);
  const job3 = h.jobs.get(runRes3.job_id);
  job3.status = 'completed';
  job3.execution_status = 'completed';
  job3.structured = {
    summary: '第三次更新',
    criteria: [{ criterion: 'src/a.txt 第三次更新', status: 'met', evidence: 'ok' }],
    files_changed: ['src/a.txt'],
  };
  await h.tools.get('codex_review').execute({
    job_id: runRes3.job_id,
    status: 'verified',
    criteria: [{ index: 1, status: 'met', evidence: '已核对' }],
  }, h.exec);
  await scanDonePromise;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(scanCalls, 2, 'closeout after 10 minutes should trigger new scan');

  const mhAfterFix = JSON.parse(readFileSync(mhPath, 'utf8'));
  assert.equal(mhAfterFix.entries?.['persist_into_worktree::AsaConfigDrift'], undefined, 'warning must be cleared after task is fixed');

  // Non-win32 integration: write-job closeout must never call listScheduledTasks
  let nonWinListCalls = 0;
  const nonWinStateDir = path.join(root, 'state-nonwin');
  const hNonWin = createHarness({
    sessionId: 'session-nonwin01',
    workDir: repo,
    log: [userEvent('非 win32 改一下 src/a.txt')],
    config: {
      stateDir: nonWinStateDir,
      workspaces: [root],
      worktree: { repos: [repo], root: wtRoot, perJob: false },
      autoVerify: { mode: 'off' },
    },
    deps: {
      persistScanPlatform: 'linux',
      listScheduledTasks: async () => {
        nonWinListCalls += 1;
        return [];
      },
    },
  });
  t.after(() => hNonWin.dispose());
  await hNonWin.tools.get('codex_intent').execute({
    action: 'open',
    quote: '非 win32 改一下 src/a.txt',
    tag: '改 src/a.txt',
  }, hNonWin.exec);
  const nwRun = await hNonWin.tools.get('codex_run').execute({
    task: '非 win32 修改 src/a.txt',
    cwd: repo,
    write: true,
    scope: ['src/a.txt'],
    acceptance: ['src/a.txt 已更新'],
    wait_seconds: 0,
  }, hNonWin.exec);
  const nwJob = hNonWin.jobs.get(nwRun.job_id);
  nwJob.status = 'completed';
  nwJob.execution_status = 'completed';
  nwJob.structured = {
    summary: 'done',
    criteria: [{ criterion: 'src/a.txt 已更新', status: 'met', evidence: 'ok' }],
    files_changed: ['src/a.txt'],
  };
  await hNonWin.tools.get('codex_review').execute({
    job_id: nwRun.job_id,
    status: 'verified',
    criteria: [{ index: 1, status: 'met', evidence: 'ok' }],
  }, hNonWin.exec);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nonWinListCalls, 0, 'non-win32 must never run scheduled task scan');
});
