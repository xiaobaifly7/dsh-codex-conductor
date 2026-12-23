// 0.9.339：派单计时落盘、同次派单复用历史列表、autoHandover=off 不提交接、Clash 启停拦截。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const local = mkdtempSync(path.join(tmpdir(), 'conductor-339-'));
process.env.LOCALAPPDATA = local;
test.after(() => rmSync(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const { apply } = await import('./index.mjs');
const { createConductor, HISTORY_PAGE } = await import('./runner-bridge.mjs');
const { appendBoundedJsonl } = await import('./closeout-stats.mjs');
const { controlsClash, lintTaskBrief, lintContinuationDelta } = await import('./task-lint.mjs');
const { clashRefusal } = await import('./guard.mjs');

const CWD = 'F:\\work\\项目';
const agentAt = (id = 'S1', log = []) => ({ id, session: { header: { cwd: CWD }, log }, steer() {} });
const RUN = { task: '在 a.py 里修好 bug', acceptance: ['pytest 通过'], write: false, wait_seconds: 0 };
const isHistory = argv => argv[0] === 'list' && argv[argv.indexOf('--limit') + 1] === String(HISTORY_PAGE) &&
  argv.includes('--started-between') && !argv.includes('--verification-scan');

function load(t, config = {}, answers = {}) {
  const stateDir = mkdtempSync(path.join(local, 's-'));
  const tools = {}, guards = [], calls = [], handlers = {};
  let n = 0;
  const run = async (_cfg, argv) => {
    calls.push(argv);
    const special = await answers[argv[0]]?.(argv, calls);
    if (special) return special;
    if (argv[0] === 'start') return { job_id: `J${++n}`, status: 'completed' };
    if (argv[0] === 'list') return { jobs: [], total: 0 };
    if (argv[0] === 'repeat-guard') return { status: 'completed', totals: { blocked: 0, seconds_avoided: 0 }, standing: [] };
    return { job_id: argv[1], status: 'completed' };
  };
  const disposers = [];
  const ctx = { tools: { register: tool => { tools[tool.name] = tool; }, guard: guard => guards.push(guard) },
    on: (event, fn) => { if (event === 'dispose') disposers.push(fn); handlers[event] = fn; }, logger: { warn() {}, info() {} }, get: () => undefined };
  apply(ctx, { workspaces: [CWD], stateDir, autoVerify: 'off', continueFreshAboveTokens: 0, ...config }, run);
  t.after(() => { for (const dispose of disposers) dispose(); });
  return { tools, guards, calls, handlers, timing: () => readFileSync(path.join(stateDir, 'dispatch-timing.jsonl'), 'utf8').trim().split('\n').map(JSON.parse), stateDir };
}

test('dispatch timing: one redacted line per dispatch with every stage, rejected ones included', async t => {
  const h = load(t);
  await h.tools.codex_run.execute(RUN, { agent: agentAt() });
  const [row] = h.timing();
  for (const key of ['gate_ms', 'workspace_ms', 'account_ms', 'wsl_ms', 'jobs_list_ms', 'closeout_ms', 'scope_lock_ms', 'convergence_ms',
    'worktree_slot_ms', 'spawn_ms', 'post_spawn_ms', 'total_ms']) assert.ok(Number.isInteger(row[key]) && row[key] >= 0, key);
  assert.deepEqual([row.job_id, row.outcome, row.tool, row.write, row.batch], ['J1', 'completed', 'codex_run', false, false]);
  const text = JSON.stringify(row);
  for (const secret of ['a.py', 'pytest', '项目', 'S1']) assert.ok(!text.includes(secret), secret);

  const full = load(t, { maxRunningJobs: 1 }, { list: argv => argv.includes('--status') && { jobs: [], total: 3 } });
  await assert.rejects(full.tools.codex_run.execute(RUN, { agent: agentAt() }), /maxRunningJobs/);
  assert.equal(full.timing()[0].outcome, 'rejected');
  const failed = load(t, {}, { start: () => { throw new Error('bridge down'); } });
  await assert.rejects(failed.tools.codex_run.execute(RUN, { agent: agentAt() }), /bridge down/);
  assert.equal(failed.timing()[0].outcome, 'start_failed');
});

test('dispatch timing: slow stages land in their own field and a broken log never blocks a dispatch', async t => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const h = load(t, {}, { list: async argv => { if (isHistory(argv)) await wait(60); }, start: async () => { await wait(60); } });
  await h.tools.codex_run.execute(RUN, { agent: agentAt() });
  const [row] = h.timing();
  assert.ok(row.closeout_ms + row.jobs_list_ms >= 45, JSON.stringify(row));
  assert.ok(row.spawn_ms >= 45 && row.total_ms >= 100, JSON.stringify(row));

  const broken = load(t);
  mkdirSync(path.join(broken.stateDir, 'dispatch-timing.jsonl'));
  assert.equal((await broken.tools.codex_run.execute(RUN, { agent: agentAt() })).job_id, 'J1');
});

test('timing log is bounded and keeps whole recent lines', () => {
  const file = path.join(local, 'bounded', 'x.jsonl');
  for (let i = 0; i < 200; i++) appendBoundedJsonl(file, { i, pad: 'x'.repeat(50) }, 2000);
  assert.ok(statSync(file).size < 2200);
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.at(-1).i, 199);
  assert.deepEqual(rows.map(row => row.i), rows.map((_, k) => rows[0].i + k));
  assert.ok(!existsSync(`${file}.${process.pid}.tmp`));
});

test('batch: items share one full history query until a dispatch changes the runner', async t => {
  let release;
  let starts = 0;
  const gate = new Promise(resolve => { release = resolve; });
  // 四张单都走到启动这一步才放行。
  const h = load(t, {}, { start: () => { if (++starts === 4) release(); return gate.then(() => undefined); } });
  const jobs = Array.from({ length: 4 }, (_, i) => ({ ...RUN, task: `核对模块 ${i} 的返回值`, wait_seconds: undefined }));
  const done = h.tools.codex_run_batch.execute({ jobs }, { agent: agentAt() });
  const result = await done;
  assert.equal(result.succeeded, 4, JSON.stringify(result.results));
  const firstStart = h.calls.findIndex(argv => argv[0] === 'start');
  assert.equal(h.calls.slice(0, firstStart).filter(isHistory).length, 1);
  assert.ok(h.timing().every(row => row.batch));

  // 不同会话、下一次调用都重新查。
  const before = h.calls.filter(isHistory).length;
  await h.tools.codex_run.execute(RUN, { agent: agentAt('S2') });
  await h.tools.codex_run.execute({ ...RUN, task: '核对另一个模块的返回值' }, { agent: agentAt('S2') });
  assert.equal(h.calls.filter(isHistory).length - before, 2);
});

test('shared history is dropped by every runner change, by failures, and never crosses filters', async () => {
  const calls = [];
  let answer = () => ({ jobs: [{ job_id: 'A', status: 'running' }], total: 1 });
  const conductor = createConductor({}, async (_cfg, argv) => { calls.push(argv[0]); return argv[0] === 'list' ? answer() : { status: 'completed' }; });
  const lists = () => calls.filter(name => name === 'list').length;
  const now = () => Date.now() / 1000;
  const history = (extra = {}) => conductor.list({ owner: 'S1', also_owners: ['S0'], started_between: [1, now() + 86_400], limit: HISTORY_PAGE, offset: 0, ...extra });

  await history(); await history();
  assert.equal(lists(), 2, '范围之外不复用');
  await conductor.shareHistory(async () => {
    const first = await history();
    first.jobs[0].status = 'changed by caller';
    assert.equal((await history()).jobs[0].status, 'running');
    assert.equal(lists(), 3);
    // 运行中列表、按线程或父单查询、其他会话都各查各的。
    for (const extra of [{ status: 'running' }, { status: 'running' }, { thread_id: 'T' }, { parent_job: 'A' }, { owner: 'S2' }, { also_owners: [] },
      { started_between: [2, now() + 86_400] }, { limit: 100 }, { rework_for: 'A' }]) await history(extra);
    assert.equal(lists(), 12);
    // 别的派单改动了 runner：外层范围仍开着，但旧结果作废。
    await conductor.shareHistory(() => conductor.cancel('A'));
    answer = () => ({ jobs: [{ job_id: 'A', status: 'cancelled' }], total: 1 });
    assert.equal((await history()).jobs[0].status, 'cancelled');
    assert.equal(lists(), 13);
    // 自己改动之后完全不再复用。
    await conductor.cancel('A');
    await history(); await history();
    assert.equal(lists(), 15);
  });
  await conductor.shareHistory(async () => {
    answer = () => ({ status: 'failed', error_kind: 'bridge_error' });
    assert.equal((await history()).error_kind, 'bridge_error');
    answer = () => ({ jobs: [], total: 0 });
    assert.deepEqual((await history()).jobs, []);
  });
});

test('a query already in flight when another dispatch starts is not reused', async () => {
  const pending = [];
  const conductor = createConductor({}, (_cfg, argv) => argv[0] === 'list' ? new Promise(resolve => pending.push(resolve)) : Promise.resolve({ status: 'completed' }));
  const query = { owner: 'S1', limit: HISTORY_PAGE, offset: 0 };
  await conductor.shareHistory(async () => {
    const first = conductor.list(query);
    const second = conductor.list(query);
    assert.equal(pending.length, 1);
    await conductor.shareHistory(() => conductor.cancel('A'));
    pending[0]({ jobs: [{ job_id: 'OLD' }] });
    assert.equal((await first).jobs[0].job_id, 'OLD');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending.length, 2);
    pending[1]({ jobs: [{ job_id: 'NEW' }] });
    assert.equal((await second).jobs[0].job_id, 'NEW');
  });
});

test('autoHandover off: no hand-over advice in receipts, job lists or codex_runtime', async t => {
  for (const mode of ['off', 'confirm']) {
    const log = [1, 2, 3].map(() => ({ type: 'user/message', data: { turn: 1 } }));
    const agent = agentAt(`H-${mode}`, log);
    const h = load(t, { handoverSuggestMessages: 2, autoHandover: { mode } });
    const value = await h.tools.codex_run.execute(RUN, { agent });
    log.push({ type: 'user/message', data: { turn: 2 } });
    const jobs = await h.tools.codex_jobs.execute({ session_id: 'current' }, { agent });
    assert.equal(/\[建议交接\]/.test(value.next ?? ''), mode !== 'off');
    assert.equal('handover_hint' in jobs, mode !== 'off');
    const runtime = await h.handlers['tools/execute']({ name: 'codex_runtime', arguments: {}, agent },
      async () => ({ value: { state: 'synchronized' }, content: [{ type: 'text', text: 'ok' }] }));
    assert.equal(/建议由操作员交接/.test(runtime.content.at(-1).text), mode !== 'off');
    assert.match(runtime.content.at(-1).text, /本会话消息数 4/);
  }
});

const BLOCKED = [
  'taskkill /F /IM clash-verge.exe',
  'taskkill.exe /im "clash-verge.exe" /f',
  'Stop-Process -Name clash-verge -Force',
  "Get-Process 'clash*' -EA 0; Stop-Process -Name 'clash*'",
  'Get-Process clash-verge | Stop-Process -Force',
  'pkill -f clash-verge',
  'wmic process where name="clash-verge.exe" delete',
  'Start-Process "D:\\software\\clash\\Clash Verge\\clash-verge.exe"',
  '& "D:\\software\\clash\\Clash Verge\\clash-verge.exe"',
  'cmd /c "D:\\software\\clash\\Clash Verge\\clash-verge.exe"',
  'cmd.exe /c start "" "D:\\software\\clash\\Clash Verge\\clash-verge.exe"',
  '/mnt/d/software/clash/Clash\\ Verge/clash-verge.exe &',
  'Start-Sleep 2; Start-Process clash-verge.exe',
  '("/mnt/d/software/clash/Clash Verge/clash-verge.exe" &)',
  '$p = (& "D:\\software\\clash\\Clash Verge\\clash-verge.exe")',
  'cmd /c clash-verge.exe',
];
const ALLOWED = [
  "Start-ScheduledTask -TaskName 'Clash Verge (Admin)'",
  "Start-ScheduledTask -TaskName 'Clash Verge (Admin)'; Get-Process clash-verge",
  'Get-Process clash-verge | Select-Object Id, StartTime',
  'Test-Path "D:\\software\\clash\\Clash Verge\\clash-verge.exe"',
  'Get-Item D:\\software\\clash\\clash-verge.exe',
  'rg "Stop-Process.*clash-verge" .',
  'Get-Content $env:APPDATA\\io.github.clash-verge-rev.clash-verge-rev\\verge.yaml',
  'Copy-Item clash-verge.yaml clash-verge.yaml.bak',
  'Test-NetConnection 127.0.0.1 -Port 7890',
  'taskkill /IM notepad.exe',
  '[IO.File]::Exists("D:\\software\\clash\\Clash Verge\\clash-verge.exe")',
  "foreach ($n in @('clash-verge.exe', 'verge-mihomo.exe')) { Get-Process $n }",
  'tasklist | findstr /i /c:clash-verge.exe',
];

test('clash guard: commands that kill or launch clash-verge.exe are refused in every session', t => {
  for (const command of BLOCKED) assert.equal(controlsClash(command), true, command);
  for (const command of ALLOWED) assert.equal(controlsClash(command), false, command);
  assert.match(clashRefusal({ name: 'pwsh', arguments: { command: BLOCKED[0] } }), /Clash Verge \(Admin\)[\s\S]*127\.0\.0\.1:7890/);
  assert.ok(clashRefusal({ name: 'tool_call', arguments: { name: 'pwsh', arguments: JSON.stringify({ command: BLOCKED[2] }) } }));
  assert.equal(clashRefusal({ name: 'write', arguments: { path: 'a.md', content: BLOCKED[0] } }), undefined);
  assert.equal(clashRefusal({ name: 'tool_call', arguments: '{bad' }), undefined);
  // 护栏工作区之外的会话也拦。
  const h = load(t);
  const outside = { id: 'X', session: { header: { cwd: 'C:\\elsewhere' }, log: [] } };
  const verdict = command => h.guards.map(guard => guard({ name: 'pwsh', arguments: { command }, agent: outside })).find(Boolean);
  assert.match(verdict(BLOCKED[0]), /已拒绝/);
  assert.equal(verdict(ALLOWED[0]), undefined);
});

test('clash guard: a brief that tells the executor to control clash-verge.exe is not dispatched', async t => {
  const hits = task => lintTaskBrief({ task, acceptance: ['端口恢复监听'] }).hits.filter(hit => hit.rule === 'M7');
  for (const line of ['先强杀 clash-verge.exe 再继续', '重启 clash-verge.exe 使配置生效', 'Stop-Process -Name clash-verge', '运行 D:\\software\\clash\\clash-verge.exe',
    'clash-verge.exe 未启动时启动它']) {
    assert.equal(hits(`核对端口。\n${line}`)[0]?.line, 2, line);
  }
  for (const line of ['不要直接启动 clash-verge.exe', '禁止 taskkill /IM clash-verge.exe', "用 Start-ScheduledTask 'Clash Verge (Admin)' 重启 Clash",
    '读取 clash-verge.exe 的文件版本', '不直接启动或强杀 `clash-verge.exe`', '无需重启 clash-verge.exe', '不重启 clash-verge.exe',
    '确认 clash-verge.exe 正在运行', '只读核对 clash-verge.exe 是否在运行、启动时间', 'clash-verge.exe 进程未重启，PID 不变', 'clash-verge.exe PID 不变',
    '禁止事项：\n- 推送代码\n- 重启 clash-verge.exe']) assert.equal(hits(line).length, 0, line);
  assert.equal(hits('禁止事项：\n- 推送代码\n\n步骤：\n- 重启 clash-verge.exe').length, 1);
  assert.ok(lintContinuationDelta({ resolution: '直接启动 clash-verge.exe' }).blocks.some(hit => hit.rule === 'M7'));
  const h = load(t);
  await assert.rejects(h.tools.codex_run.execute({ ...RUN, task: '修改端口后重启 clash-verge.exe' }, { agent: agentAt() }), /M7[\s\S]*Clash Verge \(Admin\)/);
  assert.ok(!h.calls.some(argv => argv[0] === 'start'));
});
