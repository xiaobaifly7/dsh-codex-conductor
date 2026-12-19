import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { roundChain, chainRoot } from './closeout.mjs';
import { writeSlotOwnerMarker } from './worktree.mjs';

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', windowsHide: true });

function makeReviewHarness(t, { jobs, nowStart = 1_800_000_000_000 } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-confirm-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, 'dsh-codex-conductor');
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, 'accept-open-evidence-since.json'), JSON.stringify({ since: 0 }));
  writeFileSync(path.join(state, 'closeout-evidence-since.json'), JSON.stringify({ since: 0 }));

  let now = nowStart;
  t.mock.method(Date, 'now', () => now);

  const byId = new Map(jobs.map(j => [j.job_id, structuredClone(j)]));
  const tools = {};
  const run = async (_cfg, argv, opts) => {
    if (argv[0] === 'status') return structuredClone(byId.get(argv[1]));
    if (argv[0] === 'list') return { jobs: [...byId.values()].map(j => structuredClone(j)), total: byId.size, complete: true };
    if (argv[0] === 'review') {
      const id = argv[1];
      const review = JSON.parse(opts.stdin);
      const cur = byId.get(id);
      const next = {
        ...cur,
        verification_status: review.status,
        verification: { ...review, time: Date.now() / 1000 },
      };
      byId.set(id, next);
      return structuredClone(next);
    }
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };

  const prev = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  let dispose;
  try {
    const ctx = {
      tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
      on() {},
      get() {},
      effect(fn) { dispose = fn; },
    };
    apply(ctx, {
      workspaces: ['/work'],
      plannerAnswers: false,
      acceptOpenEvidence: 'strict',
      verifyPaused: true,
      autoVerify: 'off',
      waitSeconds: 0,
    }, run);
  } finally {
    if (prev === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prev;
  }
  t.after(() => dispose?.());

  const agent = { id: 'S1', session: { header: { cwd: '/work' }, log: [] } };
  const reply = (text, source = { kind: 'user' }) => {
    agent.session.log.push({
      type: 'user/message',
      seq: agent.session.log.length + 1,
      time: ++now,
      data: { id: `msg-${now}`, source, content: [{ type: 'text', text }] },
    });
  };
  const reviewAccepted = (job_id) => {
    const job = byId.get(job_id);
    return tools.codex_review.execute({
      job_id,
      status: 'accepted_deviations',
      criteria: job.context.acceptance.map((_, i) => ({
        index: i + 1,
        status: 'not_met',
        evidence: 'missing_baseline 未启动',
        accepted: '用户确认接受未满足',
      })),
    }, { agent });
  };
  return { tools, agent, reply, reviewAccepted, byId, tick: () => { now += 10; } };
}

function makeMissingBaselineJobs() {
  const base = {
    status: 'failed',
    execution_status: 'failed',
    report_status: 'missing',
    review_status: 'needs_attention',
    verification_status: 'unreviewed',
    error_kind: 'missing_baseline',
    criteria_counts: { met: 0, not_met: 0, blocked: 0 },
    structured: null,
    started_at: 1_799_999_900,
    finished_at: 1_799_999_910,
  };
  return [
    {
      ...base,
      job_id: '20261217-044228-c3b297',
      context: { owner: 'S1', task: '【槽位收尾 · _j/10】提交遗留证据', acceptance: ['git status 为 0 行', '写收尾报告'], must_verify: [1] },
    },
    {
      ...base,
      job_id: '20261217-044234-be1d94',
      started_at: 1_799_999_905,
      finished_at: 1_799_999_915,
      context: { owner: 'S1', task: '【槽位收尾 · _j/51】提交遗留证据', acceptance: ['git status 为 0 行', '写收尾报告'], must_verify: [1] },
    },
    {
      ...base,
      job_id: '20261213-090000-oldold',
      started_at: 1_799_999_800,
      finished_at: 1_799_999_810,
      context: { owner: 'S1', task: '【历史旧单】无关任务', acceptance: ['旧验收 1', '旧验收 2'], must_verify: [1] },
    },
  ];
}

test('e2e: two reportless missing_baseline jobs close together on "两单的第 1、2 条未满足，我接受" without affecting older jobs', async (t) => {
  const { reply, reviewAccepted, tick } = makeReviewHarness(t, { jobs: makeMissingBaselineJobs() });
  // 规划端同轮依次尝试结案两单，均因缺用户确认被拒，焦点池自动记录这两单。
  await assert.rejects(reviewAccepted('20261217-044228-c3b297'), /接受它未满足需要依据/);
  tick();
  await assert.rejects(reviewAccepted('20261217-044234-be1d94'), /接受它未满足需要依据/);
  tick();

  reply('两单的第 1、2 条未满足，我接受');
  const r1 = await reviewAccepted('20261217-044228-c3b297');
  assert.equal(r1.verification_status, 'accepted_deviations');
  // 第一单结案后候选集缩小，但同批冻结快照仍让第二单顺利结案。
  const r2 = await reviewAccepted('20261217-044234-be1d94');
  assert.equal(r2.verification_status, 'accepted_deviations');
  // 焦点池外的历史旧单绝不会被“两单”误确认。
  await assert.rejects(reviewAccepted('20261213-090000-oldold'), /接受它未满足需要依据/);
});

test('e2e: two reportless missing_baseline jobs close together when user omits middle dot "·"', async (t) => {
  const { reply, reviewAccepted, tick } = makeReviewHarness(t, { jobs: makeMissingBaselineJobs() });
  await assert.rejects(reviewAccepted('20261217-044228-c3b297'), /接受它未满足需要依据/);
  tick();
  await assert.rejects(reviewAccepted('20261217-044234-be1d94'), /接受它未满足需要依据/);
  tick();

  reply('槽位收尾 _j/51 第 1 条接受未满足\n槽位收尾 _j/51 第 2 条接受未满足\n槽位收尾 _j/10 第 1 条接受未满足\n槽位收尾 _j/10 第 2 条接受未满足');
  const r1 = await reviewAccepted('20261217-044234-be1d94');
  assert.equal(r1.verification_status, 'accepted_deviations');
  const r2 = await reviewAccepted('20261217-044228-c3b297');
  assert.equal(r2.verification_status, 'accepted_deviations');
});

test('e2e: reconcile removes ghost merge_blocked slot with gone dir & gone branch, while preserving gone dir with unmerged branch', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-ghost-slot-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = path.join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const baseHead = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'branch', 'intent/sess1/I1');
  git(repo, 'branch', 'conv/sess1');
  // 创建一条含未并回提交的分支给 _j/28，验证 fail-closed 保护。
  git(repo, 'checkout', '-q', '-b', 'job/sess1/unmerged28');
  writeFileSync(path.join(repo, 'unmerged.txt'), 'keep me\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'unmerged work');
  git(repo, 'checkout', '-q', 'main');

  const stateDir = path.join(root, 'state', 'dsh-codex-conductor');
  mkdirSync(stateDir, { recursive: true });
  const gone27 = path.join(root, 'wts', '_j', '27');
  const gone28 = path.join(root, 'wts', '_j', '28');
  mkdirSync(path.dirname(gone27), { recursive: true });
  writeSlotOwnerMarker(gone27, stateDir);
  writeSlotOwnerMarker(gone28, stateDir);

  const registryPath = path.join(stateDir, 'job-worktrees.json');
  const makeSlot = (slot_id, slotPath, job_id, branch) => ({
    slot_id,
    path: slotPath,
    repo,
    status: 'merge_blocked',
    owner: `j-${slot_id.slice(3)}`,
    session_owner: 'session-sess1',
    intent_id: 'I1',
    intent_branch: 'intent/sess1/I1',
    conv_branch: 'conv/sess1',
    conv_path: path.join(root, 'wts', 'sess1'),
    job_id,
    branch,
    base: baseHead,
    commit: null,
    worktree_head: baseHead,
    verify_job_ids: [],
    links: [],
    retained_reason: 'job_dirty',
    merge_status: 'blocked',
    updated_at: '2026-12-14T00:00:00.000Z',
    input_isolation_version: 1,
  });
  writeFileSync(registryPath, JSON.stringify({
    slots: {
      [`${repo.toLowerCase()}::_j/27`]: makeSlot('_j/27', gone27, '20261213-072053-d582d6', 'job/sess1/gone27'),
      [`${repo.toLowerCase()}::_j/28`]: makeSlot('_j/28', gone28, '20261213-082558-26731d', 'job/sess1/unmerged28'),
    },
  }, null, 2));

  const tools = {};
  const jobs = {
    '20261213-072053-d582d6': { job_id: '20261213-072053-d582d6', status: 'completed', execution_status: 'completed', context: { owner: 'session-sess1' } },
    '20261213-082558-26731d': { job_id: '20261213-082558-26731d', status: 'completed', execution_status: 'completed', context: { owner: 'session-sess1' } },
  };
  const run = async (_cfg, argv) => {
    if (argv[0] === 'status') return structuredClone(jobs[argv[1]]);
    if (argv[0] === 'list') return { jobs: [], total: 0, complete: true };
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };

  let dispose;
  apply({
    tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
    on() {},
    get() {},
    effect(fn) { dispose = fn; },
    logger: { info() {}, warn() {}, error() {} },
  }, {
    workspaces: [repo],
    stateDir,
    worktree: { enabled: true, perJob: true, repos: [repo], root: path.join(root, 'wts') },
    autoVerify: 'off',
    waitSeconds: 0,
  }, run);
  t.after(() => dispose?.());

  // 触发一次只读 codex_worktree status 或等待启动对账完成。
  await tools.codex_worktree.execute({ action: 'status' }, { agent: { id: 'session-sess1', session: { header: { cwd: repo }, log: [] } } });
  const deadline = Date.now() + 5000;
  let afterSlots;
  while (Date.now() < deadline) {
    afterSlots = Object.values(JSON.parse(readFileSync(registryPath, 'utf8')).slots);
    if (!afterSlots.some(s => s.slot_id === '_j/27') &&
        afterSlots.some(s => s.slot_id === '_j/28' && s.status === 'retained')) break;
    await new Promise(r => setTimeout(r, 80));
  }
  assert.equal(afterSlots.some(s => s.slot_id === '_j/27'), false, 'ghost merge_blocked slot with gone dir & gone branch must be cleaned');
  const kept28 = afterSlots.find(s => s.slot_id === '_j/28');
  assert.ok(kept28, 'slot with unmerged branch must NOT be deleted');
  assert.equal(kept28.status, 'retained');
  assert.equal(kept28.retained_reason, 'broken_slot_unmerged_branch');
});

test('roundChain and chainRoot link Gemini continuations by conversation_id when thread_id is absent', () => {
  const j1 = { job_id: '20261217-213902-653082', conversation_id: 'b8baa65d-e2bb-44ab-9fd0-7f50cb25e391', started_at: 100, finished_at: 110, execution_status: 'completed' };
  const j2 = { job_id: '20261217-214500-c4b20d', conversation_id: 'b8baa65d-e2bb-44ab-9fd0-7f50cb25e391', started_at: 200, finished_at: 210, execution_status: 'completed' };
  const rows = [j1, j2];
  assert.equal(roundChain(j1, rows).latest.job_id, j2.job_id);
  assert.equal(chainRoot(j2, rows).job_id, j1.job_id);
});

test('e2e: bare "第二条接受" closes the sole current-turn Gemini continuation without prior codex_review rejection, while old stale jobs stay protected', async (t) => {
  const t0 = 1_800_000_000;
  const makeJob = (job_id, overrides) => ({
    job_id,
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
    criteria_counts: { met: 1, blocked: 1 },
    context: { owner: 'S1', task: 'deadrefine 已整体回滚到 comfynarrow 状态', acceptance: ['复跑结果一致', '健康检查通过'] },
    structured: {
      summary: 'ok',
      files_changed: [],
      deviations: [],
      unresolved: [],
      blockers: [],
      criteria: [
        { criterion: '复跑结果一致', status: 'met', evidence: 'ok' },
        { criterion: '健康检查通过', status: 'blocked', evidence: '其他任务遗留 ssh 进程' },
      ],
    },
    ...overrides,
  });
  const oldStale = makeJob('20261209-120000-old001', {
    started_at: t0 - 800_000,
    finished_at: t0 - 799_000,
    context: { owner: 'S1', task: '八天前的旧任务', acceptance: ['旧验收 1', '旧验收 2'] },
  });
  const prevRound = makeJob('20261217-213902-653082', {
    conversation_id: 'conv-gemini-1',
    started_at: t0 + 100,
    finished_at: t0 + 200,
  });
  const latestRound = makeJob('20261217-214500-c4b20d', {
    conversation_id: 'conv-gemini-1',
    // 模拟 status 不带 parent_job_id 的真实行为，仅靠 conversation_id 归并续接链。
    started_at: t0 + 300,
    finished_at: t0 + 400,
  });

  const h = makeReviewHarness(t, { jobs: [oldStale, prevRound, latestRound], nowStart: t0 * 1000 });
  // 上一条真人消息在 t0（早于本轮两单结束，晚于 8 天前旧单）
  h.reply('那就全部搞定');
  // 模拟时间推进到本轮最新单结束之后，规划端直接发文字问用户（没有先调 codex_review 碰壁！）
  while (Date.now() <= (t0 + 500) * 1000) h.tick();
  h.reply('第二条接受');

  // 1) 历史旧单绝不能被“第二条接受”误结案
  await assert.rejects(h.tools.codex_review.execute({
    job_id: oldStale.job_id,
    status: 'accepted_deviations',
    criteria: [
      { index: 1, status: 'met', evidence: 'ok' },
      { index: 2, status: 'blocked', evidence: 'old', accepted: '用户接受' },
    ],
  }, { agent: h.agent }), /接受它未满足需要依据/);

  // 2) 本轮唯一新单（且前序续接轮已通过 conversation_id 合并）直接一次通过结案！
  const res = await h.tools.codex_review.execute({
    job_id: latestRound.job_id,
    status: 'accepted_deviations',
    criteria: [
      { index: 1, status: 'met', evidence: '复跑结果一致' },
      { index: 2, status: 'blocked', evidence: '无关 ssh 进程', accepted: '用户确认接受' },
    ],
  }, { agent: h.agent });
  assert.equal(res.verification_status, 'accepted_deviations');
});

test('e2e: two independent current-turn jobs plus stale history still require disambiguation on bare reply, but hint only current-turn jobs and accept "这两单都接受"', async (t) => {
  const t0 = 1_800_000_000;
  const makeJob = (job_id, task, finished_at) => ({
    job_id,
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    verification_status: 'unreviewed',
    review_status: 'needs_attention',
    criteria_counts: { met: 1, blocked: 1 },
    started_at: finished_at - 10,
    finished_at,
    context: { owner: 'S1', task, acceptance: ['验收 1', '验收 2'] },
    structured: {
      summary: 'ok',
      files_changed: [],
      deviations: [],
      unresolved: [],
      blockers: [],
      criteria: [
        { criterion: '验收 1', status: 'met', evidence: 'ok' },
        { criterion: '验收 2', status: 'blocked', evidence: 'blocked' },
      ],
    },
  });
  const oldStale = makeJob('20261209-120000-old002', '历史陈年旧任务', t0 - 500_000);
  const jobA = makeJob('20261217-214000-aaaaa1', '任务甲', t0 + 100);
  const jobB = makeJob('20261217-214500-bbbbb2', '任务乙', t0 + 200);

  const h = makeReviewHarness(t, { jobs: [oldStale, jobA, jobB], nowStart: t0 * 1000 });
  h.reply('开始本轮两件事');
  while (Date.now() <= (t0 + 300) * 1000) h.tick();
  h.reply('第二条接受');

  const tryReview = (job_id) => h.tools.codex_review.execute({
    job_id,
    status: 'accepted_deviations',
    criteria: [
      { index: 1, status: 'met', evidence: 'ok' },
      { index: 2, status: 'blocked', evidence: 'blocked', accepted: '接受' },
    ],
  }, { agent: h.agent });

  // 裸“第二条接受”在本轮有 2 单时仍拒绝，但只提示“待确认的任务有 2 个”，不会拿旧任务报 3 个！
  await assert.rejects(tryReview(jobA.job_id), (err) => {
    assert.match(err.message, /待确认的任务有 2 个/);
    assert.doesNotMatch(err.message, /历史陈年旧任务/);
    return true;
  });

  // 回“这两单的第 2 条都接受”直接通过本轮 2 单，绝不波及历史陈年旧任务！
  h.reply('这两单的第 2 条都接受');
  assert.equal((await tryReview(jobA.job_id)).verification_status, 'accepted_deviations');
  assert.equal((await tryReview(jobB.job_id)).verification_status, 'accepted_deviations');
  await assert.rejects(tryReview(oldStale.job_id), /接受它未满足需要依据/);
});

test('e2e: completed needs_changes parent with failed reportless child closes via user confirmation while superseded rounds and running tails stay guarded (0.9.310)', async (t) => {
  const t0 = 1_800_000_000;
  const makeWhonix = (job_id, overrides = {}) => ({
    job_id,
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    verification_status: 'needs_changes',
    review_status: 'needs_attention',
    criteria_counts: { met: 2, blocked: 3 },
    started_at: t0 + 100,
    finished_at: t0 + 200,
    context: {
      owner: 'S1',
      task: '【背景】Whonix 工作站客机（Hyper-V 虚拟机 Whonix-Workstation-CLI）已经开了增强会话。实测拖拽缩放与双向剪贴板。',
      acceptance: ['定位成因', 'apt 校验通过', '回移补丁并构建', '实测缩放与剪贴板', '附回滚方案'],
    },
    structured: {
      summary: '首轮部分受阻',
      files_changed: [],
      deviations: [],
      unresolved: [],
      blockers: [],
      criteria: [
        { criterion: '定位成因', status: 'met', evidence: 'ok' },
        { criterion: 'apt 校验通过', status: 'blocked', evidence: 'console occupied' },
        { criterion: '回移补丁并构建', status: 'blocked', evidence: 'console occupied' },
        { criterion: '实测缩放与剪贴板', status: 'blocked', evidence: 'console occupied' },
        { criterion: '附回滚方案', status: 'met', evidence: 'ok' },
      ],
    },
    ...overrides,
  });

  // 场景 1：真实踩坑（782002f8）：A(completed, needs_changes) -> B(failed, transient, report_status: missing)
  // 用户回 “确认接受 Whonix 缩放任务 第 2、3、4 条未满足”，应直接放行 A 的 accepted_deviations。
  const parent = makeWhonix('20261219-015010-27fe43');
  const failedChild = {
    job_id: '20261219-023312-d6932f',
    parent_job_id: parent.job_id,
    status: 'failed',
    execution_status: 'failed',
    report_status: 'missing',
    verification_status: 'needs_changes',
    review_status: 'needs_attention',
    error_kind: 'transient',
    started_at: t0 + 300,
    finished_at: t0 + 400,
    context: { ...parent.context },
    structured: null,
  };
  const unrelated = makeWhonix('20261219-025901-62db31', {
    started_at: t0 + 50,
    finished_at: t0 + 80,
    verification_status: 'unreviewed',
    context: {
      owner: 'S1',
      task: '【背景】重装境外 Windows 2022 操作台并执行加固与反向隧道部署。',
      acceptance: ['安装完成', '隧道在线'],
    },
    structured: {
      summary: 'part',
      files_changed: [],
      deviations: [],
      unresolved: [],
      blockers: [],
      criteria: [
        { criterion: '安装完成', status: 'met', evidence: 'ok' },
        { criterion: '隧道在线', status: 'blocked', evidence: 'blocked' },
      ],
    },
  });

  const h1 = makeReviewHarness(t, { jobs: [unrelated, parent, failedChild], nowStart: t0 * 1000 });
  while (Date.now() <= (t0 + 500) * 1000) h1.tick();
  h1.reply('确认接受 Whonix 缩放任务 第 2、3、4 条未满足');

  const reviewArgs = (job_id) => ({
    job_id,
    status: 'accepted_deviations',
    criteria: [
      { index: 1, status: 'met', evidence: 'ok' },
      { index: 2, status: 'blocked', evidence: 'occupied', accepted: '用户确认接受' },
      { index: 3, status: 'blocked', evidence: 'occupied', accepted: '用户确认接受' },
      { index: 4, status: 'blocked', evidence: 'occupied', accepted: '用户确认接受' },
      { index: 5, status: 'met', evidence: 'ok' },
    ],
  });
  const res = await h1.tools.codex_review.execute(reviewArgs(parent.job_id), { agent: h1.agent });
  assert.equal(res.verification_status, 'accepted_deviations');

  // 场景 2：安全边界——已被后续 completed 轮次取代的前序轮次（A -> B(completed) -> C(failed)）绝不能放行 A，只能放行最新 completed 轮 B。
  const roundA = makeWhonix('20261219-010000-aaaa01', { started_at: t0 + 10, finished_at: t0 + 20 });
  const roundB = makeWhonix('20261219-015010-bbbb02', { parent_job_id: roundA.job_id, started_at: t0 + 100, finished_at: t0 + 200 });
  const roundC = { ...failedChild, job_id: '20261219-023312-cccc03', parent_job_id: roundB.job_id };
  const h2 = makeReviewHarness(t, { jobs: [roundA, roundB, roundC], nowStart: t0 * 1000 });
  while (Date.now() <= (t0 + 500) * 1000) h2.tick();
  h2.reply('确认接受 Whonix 缩放任务 第 2、3、4 条未满足');
  await assert.rejects(h2.tools.codex_review.execute(reviewArgs(roundA.job_id), { agent: h2.agent }), /尚未收到作业结束后的用户确认|接受它未满足需要依据/);
  assert.equal((await h2.tools.codex_review.execute(reviewArgs(roundB.job_id), { agent: h2.agent })).verification_status, 'accepted_deviations');

  // 场景 3：安全边界——返工链上已有新轮次 running（A -> B(failed) -> C(running)）时，不能提前按失败尾轮放行 A。
  const runningChild = {
    job_id: '20261219-135136-b1cd59',
    parent_job_id: parent.job_id,
    status: 'running',
    execution_status: 'running',
    report_status: 'missing',
    verification_status: 'unreviewed',
    started_at: t0 + 450,
    context: { ...parent.context },
  };
  const h3 = makeReviewHarness(t, { jobs: [parent, failedChild, runningChild], nowStart: t0 * 1000 });
  while (Date.now() <= (t0 + 500) * 1000) h3.tick();
  h3.reply('确认接受 Whonix 缩放任务 第 2、3、4 条未满足');
  await assert.rejects(h3.tools.codex_review.execute(reviewArgs(parent.job_id), { agent: h3.agent }), /尚未收到作业结束后的用户确认|接受它未满足需要依据/);
});
