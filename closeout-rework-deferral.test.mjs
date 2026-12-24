import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { realPathKey } from './worktree.mjs';
import { pendingCloseout, closeoutDeferral, speculativeBase, SPECULATIVE_DEPTH, prepareReview, downstreamAdvice } from './closeout.mjs';

const localAppData = mkdtempSync(path.join(tmpdir(), 'conductor-closeout-rework-test-'));
after(() => {
  assert.equal(path.dirname(localAppData), path.resolve(tmpdir()));
  rmSync(localAppData, { recursive: true, force: true });
});

const { apply } = await import('./index.mjs');
const SESSION = 'closeout-rework-session';
const CWD = '/work/original';
const exec = { agent: { id: SESSION, session: { header: { cwd: CWD }, log: [{ type: 'tool/call', data: { name: 'codex_run' } }] } } };
const acceptance = ['完成目标任务并核对结果'];

function cleanReport(overrides = {}) {
  return {
    summary: '已完成',
    criteria: acceptance.map((criterion) => ({ criterion, status: 'met', evidence: '已核对' })),
    files_changed: [],
    deviations: [],
    unresolved: [],
    blockers: [],
    ...overrides,
  };
}

function makeHarness({ config = {}, sessionJobs = [], runningJobs = [], statuses = {}, agent } = {}) {
  const tools = {};
  const handlers = {};
  const connectionHooks = {};
  const browserPeer = { principal: { kind: 'owner' } };
  const steps = [];
  const starts = [];
  let seq = 0;

  const run = async (_cfg, argv, options = {}) => {
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const jobId = `NEXT-${++seq}`;
      const record = {
        job_id: jobId,
        status: 'running',
        execution_status: 'running',
        cwd: payload.cwd ?? CWD,
        sandbox: argv.includes('--sandbox') ? argv[argv.indexOf('--sandbox') + 1] : 'workspace-write',
        log_dir: `/runner/jobs/${jobId}`,
        context: payload.context,
        scope: payload.scope ?? [],
        scope_paths: (payload.scope ?? []).map((p) => path.posix.resolve(payload.cwd ?? CWD, p)),
        files_changed: [],
      };
      starts.push({ jobId, argv, payload, record });
      return structuredClone(record);
    }
    if (argv[0] === 'status') {
      const id = argv[1];
      if (statuses[id]) return structuredClone(statuses[id]);
      return { error_kind: 'unknown_job', error: `unknown job ${id}` };
    }
    if (argv[0] === 'list') {
      if (argv.includes('--started-between')) {
        return { jobs: structuredClone(sessionJobs), total: sessionJobs.length };
      }
      if (argv.includes('--status')) {
        return { jobs: structuredClone(runningJobs), total: runningJobs.length };
      }
      return { jobs: [], total: 0 };
    }
    if (argv[0] === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    if (argv[0] === 'products') return { status: 'completed', owner: SESSION, paths: [] };
    if (argv[0] === 'summary') return { groups: [], usage_total: {} };
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };

  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  try {
    apply({
      tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
      logger: { warn() {}, info() {} },
      on(event, fn) {
        handlers[event] = fn;
        if (event === 'agent/pre-step') steps.push(fn);
      },
      inject(services, setup) {
        if (services.includes('connection')) setup({
          get: () => ({ browserPeer, admit: req => ({ peer: req.peer }) }),
          on(event, fn) { connectionHooks[event] = fn; },
        });
      },
      get(key) { if (key === 'agents' && agent) return { get: id => id === agent.id ? agent : undefined }; },
    }, {
      workspaces: ['/work'],
      allowHostAccess: true,
      defaultHostAccess: true,
      closeoutGuard: true,
      autoVerify: 'off',
      waitSeconds: 0,
      model: 'test-model',
      effort: 'high',
      ...config,
    }, run);
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
  }

  const preStep = (agent, messages) => steps.reduceRight((next, fn) =>
    () => fn({ agent, messages, step: 1 }, next), async () => ({ kind: 'enter', messages }))();
  return { tools, handlers, starts, preStep, connectionHooks, browserPeer };
}

function makeReworkFixtures() {
  const now = Math.floor(Date.now() / 1000) + 120;
  const orig = {
    job_id: 'ORIG-1',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_attention',
    verification_status: 'needs_changes',
    verification: { status: 'needs_changes', time: now + 20 },
    started_at: now,
    finished_at: now + 10,
    thread_id: 'T-ORIG-1',
    parent_job_id: null,
    cwd: CWD,
    sandbox: 'danger-full-access',
    scope: ['docs'],
    scope_paths: [`${CWD}/docs`],
    files_changed: [{ path: 'docs/guide.md', change: 'modified' }],
    context: { owner: SESSION, task: '更新文档', acceptance, write: true },
    structured: cleanReport({ files_changed: ['docs/guide.md'] }),
  };
  const rework = (overrides = {}, contextOverrides = {}) => ({
    job_id: 'REWORK-2',
    status: 'running',
    execution_status: 'running',
    report_status: 'pending',
    review_status: 'pending',
    verification_status: 'unreviewed',
    started_at: now + 30,
    finished_at: null,
    thread_id: 'T-REWORK-2',
    parent_job_id: 'ORIG-1',
    cwd: CWD,
    sandbox: 'danger-full-access',
    scope: ['docs'],
    scope_paths: [`${CWD}/docs`],
    files_changed: [],
    context: { owner: SESSION, task: '按审查意见返工文档', acceptance, write: true, ...contextOverrides },
    ...overrides,
  });
  const verify = (jobId, of, execution_status = 'running', extra = {}) => ({
    job_id: jobId,
    status: execution_status,
    execution_status,
    report_status: execution_status === 'running' ? 'pending' : 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    started_at: now + 60,
    finished_at: execution_status === 'running' ? null : now + 90,
    cwd: CWD,
    sandbox: 'read-only',
    scope_paths: [],
    context: { owner: SESSION, write: false, verification_of: of },
    ...extra,
  });
  return { now, orig, rework, verify };
}

function ownerCloseout({ historical = false, guarded = false } = {}) {
  const stateDir = mkdtempSync(path.join(localAppData, 'defer-'));
  writeFileSync(path.join(stateDir, 'closeout-since.json'), '{"since":100}');
  if (guarded) writeFileSync(path.join(stateDir, 'refusal-permits-since.json'), '{"since":100}');
  const { orig } = makeReworkFixtures();
  const jobs = ['J1', 'J2'].map((job_id, i) => ({
    ...orig, job_id, thread_id: job_id, started_at: 120 + i, finished_at: 125 + i,
    verification: { status: 'needs_changes', time: 128 + i },
    files_changed: [], context: { ...orig.context, task: `旧任务${i + 1}` },
    structured: cleanReport({
      criteria: [{ criterion: acceptance[0], status: 'blocked', evidence: '待选择' }],
      blockers: [{ id: 'q', kind: 'user_input', message: '待选择', question: '继续吗？', resolution: '' }],
    }),
  }));
  const current = structuredClone(exec);
  const log = current.agent.session.log;
  const addReply = (text, source = { kind: 'user', principal: { kind: 'owner' } }) => {
    const id = `m${log.length}`;
    log.push({ type: 'user/message', time: Date.now() + log.length, data: { id, role: 'user', source, content: [{ type: 'text', text }] } });
    return id;
  };
  if (historical) {
    const refusal = { tool: 'codex_run', session: SESSION, unreviewed: [], needs_changes: ['J1'], at: '2026-12-15T19:20:07.056Z' };
    const later = { ...refusal, needs_changes: ['J2'], at: '2026-12-15T19:50:00.000Z' };
    writeFileSync(path.join(stateDir, 'closeout-refusals.jsonl'), [refusal, later].map(row => JSON.stringify(row)).join('\n') + '\n');
    addReply('先不管旧账', { kind: 'user', rpcId: '00000000-0000-4000-8000-000000000001', clientTimeZone: 'Asia/Shanghai' });
    log.at(-1).time = Date.parse('2026-12-15T19:37:34.317Z');
    addReply('继续新任务');
  }
  const load = () => makeHarness({ agent: guarded ? current.agent : undefined,
    config: { stateDir, plannerAnswers: true, ownerDecisions: 'planner', ...(guarded && { plannerFallback: 'guarded' }) },
    sessionJobs: jobs, statuses: Object.fromEntries(jobs.map(job => [job.job_id, job])) });
  const h = load();
  const submit = async (text, { peer = h.browserPeer, body = text, whileQueued } = {}) => {
    const request = { requestId: randomUUID(), sessionId: SESSION, mode: 'queue', content: [{ type: 'text', text: body }] };
    const payload = JSON.stringify({ method: 'session/prompt', payload: { args: { request } } });
    const req = Object.assign(Readable.from([Buffer.from(payload)]), { peer, method: 'POST', url: '/api/session/prompt' });
    const message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: request.requestId, clientTimeZone: 'Asia/Shanghai' } };
    await h.connectionHooks['connection/request'](req, {}, async () => {
      let received = '';
      for await (const chunk of req) received += chunk;
      assert.equal(received, payload);
      log.push({ type: 'agent/inbox/spliced', data: { inserted: [message] } });
      h.connectionHooks['agent/inbox/inserted']({ agent: current.agent, message });
    });
    await whileQueued?.();
    log.push({ type: 'user/message', time: Date.now() + log.length, data: structuredClone(message) });
    return message.id;
  };
  const run = (plugin = h) => plugin.tools.codex_run.execute({ task: '检查另一个模块的配置', cwd: CWD, write: false, acceptance, wait_seconds: 0 }, current);
  const status = async (id, plugin = h) => plugin.tools.codex_status.execute({ job_id: id }, current);
  const goal = (plugin = h) => plugin.handlers['tools/execute']({ ...current, name: 'update_goal', arguments: { action: 'complete' } },
    () => assert.fail('deferred jobs still block completion'));
  const review = args => h.tools.codex_review.execute(args, current);
  return { stateDir, jobs, run, status, goal, addReply, submit, load, agent: current.agent, review, hooks: h.connectionHooks };
}

function refusedCloseout() {
  const fixture = ownerCloseout({ guarded: true });
  const [job, other] = fixture.jobs;
  other.verification_status = 'verified';
  Object.assign(job, { status: 'failed', execution_status: 'failed', report_status: 'missing', files_changed_total: 0,
    engine: 'gemini', error_kind: 'model_refused', direct_refusal_eligible: true });
  delete job.structured;
  job.context.acceptance = ['交付文档', '核对内容', '校对格式', '检查链接'];
  job.verification.criteria = job.context.acceptance.map((_, i) => ({ index: i + 1, status: 'blocked', evidence: '未交付' }));
  return fixture;
}

function assertRefusedOptions(message) {
  assert.match(message, /ask_user_question.*放弃结案 \/ 暂缓.*\[owner_only\]/);
  assert.doesNotMatch(message, /返工/);
  assert.match(message, /J1 .*model_refused.*不可.*codex_continue.*重构任务书.*另派新单/);
  assert.match(message, /本人.*确认.*codex_review.*accepted_deviations/);
  assert.match(message, /直接回复.*先不管旧账/);
}

test('stopped refusal stays blocked after an authenticated rework reply and keeps the revoked permit', async () => {
  const { run, submit, status, stateDir, agent, review } = refusedCloseout();
  const file = path.join(stateDir, 'refusal-permits.json');
  const revoked = [{ job_id: 'J1', owner: SESSION, revoked: 'stopped' }];
  writeFileSync(file, JSON.stringify(revoked));
  agent.session.log.push({ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
  await assert.rejects(run(), error => {
    assertRefusedOptions(error.message);
    assert.match(error.message, /J1 .*未能转交 DeepSeek.*原会话已停止/);
    return true;
  });
  await submit('返工');
  await assert.rejects(review({ job_id: 'J1', status: 'accepted_deviations', criteria: [] }), /原会话用户本人确认/);
  await assert.rejects(run(), error => {
    assertRefusedOptions(error.message);
    assert.match(error.message, /原会话已停止|原临时许可已撤销/);
    return true;
  });
  assert.equal((await status('J1')).verification_status, 'needs_changes');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), revoked);
});

test('expired refusal shows the permit expiry and only actionable owner options', async () => {
  const { jobs, run } = refusedCloseout();
  jobs[0].refusal_permit = { job_id: 'J1', owner: SESSION, session: SESSION, issued_ms: Date.now() - 5 * 3600_000 };
  await assert.rejects(run(), error => {
    assertRefusedOptions(error.message);
    assert.match(error.message, /J1 .*临时许可已到期/);
    return true;
  });
});

test('mixed owner closeout restricts rework to the job with an unanswered owner question', async () => {
  const { jobs, run } = refusedCloseout();
  jobs[0].direct_refusal_eligible = false;
  jobs[1].verification_status = 'needs_changes';
  await assert.rejects(run(), error => {
    assert.match(error.message, /ask_user_question.*仅.*普通任务.*返工/);
    const refused = error.message.split('\n').find(line => line.startsWith('- J1 '));
    assert.match(refused, /model_refused.*不可.*codex_continue.*放弃结案 \/ 暂缓.*重构任务书/);
    assert.match(refused, /不满足直接交付资格/);
    assert.doesNotMatch(refused, /返工/);
    assert.match(error.message, /- J2 .*待.*用户.*放弃结案 \/ 返工 \/ 暂缓/);
    return true;
  });
});

test('regular closeout excludes refusals from both productless guidance and needs_changes rework', async () => {
  const { jobs, run } = refusedCloseout();
  jobs[1].verification_status = 'needs_changes';
  jobs[1].files_changed = [{ path: 'docs/guide.md', change: 'modified' }];
  for (const count of [0, 1]) {
    jobs[0].files_changed_total = count;
    await assert.rejects(run(), error => {
      assert.match(error.message, /J1.*model_refused.*不可.*codex_continue/);
      assert.doesNotMatch(error.message, /任务 J1：.*提交 answers|最新轮次：[^；]*J1/);
      assert.match(error.message, /最新轮次：J2；用 codex_continue/);
      return true;
    });
  }
});

test('review rejects unresolved questions on a partial refusal without recommending continuation', async () => {
  const { jobs, addReply, review, status, load } = ownerCloseout();
  const [job] = jobs;
  Object.assign(job, { status: 'failed', execution_status: 'failed', error_kind: 'model_refused', refusal_scope: 'partial' });
  addReply('确认接受 J1 原拒答。接受第1条未满足');
  const args = { job_id: 'J1', status: 'accepted_deviations',
    criteria: [{ index: 1, status: 'blocked', evidence: '未交付', accepted: '用户已确认' }] };
  await assert.rejects(review(args), error => {
    assert.match(error.message, /model_refused.*不可调用 codex_continue.*阻塞 q/);
    assert.doesNotMatch(error.message, /提交 answers/);
    return true;
  });
  const source = { ...job, evidenceLevel: 'independent', openLevel: 'relaxed', verifyPaused: true,
    context: { ...job.context, must_verify: [1] } };
  for (const mark of ['blocked', 'met']) {
    const { problems } = prepareReview({ ...args, criteria: [{ ...args.criteria[0], status: mark }] }, source);
    assert.match(problems.join('\n'), /没有独立依据|需要依据/);
    assert.doesNotMatch(problems.join('\n'), /codex_continue|返工/);
  }
  jobs[1].context.verification_of = 'J1';
  jobs[1].structured = cleanReport();
  const receipt = await status('J2', load());
  assert.match(receipt.next, /待决定的阻塞：q。.*model_refused/);
  assert.doesNotMatch(receipt.next, /对原单用 codex_continue/);
});

test('downstream advice keeps dependencies visible when the latest rework round refused', () => {
  const advice = downstreamAdvice('J1', [{ job_id: 'B' }], [], { reworkId: 'J2', refused: true });
  assert.match(advice, /B（已结束）.*J2.*model_refused.*不可调用 codex_continue.*upstream:J1/);
  assert.doesNotMatch(advice, /先用 codex_continue/);
});

test('owner closeout includes failed jobs with missing reports and marks deferred refusals before goal delivery checks', async () => {
  const { run, submit, jobs, goal, status } = ownerCloseout();
  for (const [i, job] of jobs.entries()) {
    Object.assign(job, { status: 'failed', execution_status: 'failed', report_status: 'missing',
      error_kind: i ? 'idle_timeout' : 'model_refused', files_changed_total: i ? 44 : 0 });
    delete job.structured;
    job.verification.criteria = [{ index: 1, status: 'blocked', evidence: '未交付' }];
  }
  await assert.rejects(run(), error => {
    assertRefusedOptions(error.message);
    return true;
  });
  await submit('暂缓，先不做，也别让它们管到');
  assert.equal((await run()).job_id, 'NEXT-1');
  // J2 是没有待用户回答问题的失败单，已转交 DeepSeek（这里 Codex 单转交不成、按偏差结案），只有拒答单 J1 留给用户暂缓。
  const message = (await goal()).error.message;
  assert.match(message, /已暂缓：J1。/);
  assert.doesNotMatch(message, /请先返工/);
  assert.equal((await status('J1')).verification_status, 'needs_changes');
});

test('owner closeout freezes the refusal when the authenticated reply enters the queue', async () => {
  const { jobs, run, submit, status } = ownerCloseout();
  jobs[1].verification_status = 'verified';
  await assert.rejects(run(), /J1/);
  await submit('这些旧任务先不管', { whileQueued: async () => {
    jobs[1].verification_status = 'needs_changes';
    await assert.rejects(run(), /J2/);
  } });
  await assert.rejects(run(), /J2/);
  assert.match((await status('J1')).next, /已暂缓/);
  assert.doesNotMatch((await status('J2')).next, /已暂缓/);
});

test('owner closeout never reinterprets an ambiguous title after one job closes', async () => {
  const { jobs, run, submit, status } = ownerCloseout();
  for (const job of jobs) job.context.task = '整理报告';
  await assert.rejects(run(), /J1/);
  await submit('暂缓「整理报告」');
  await status('J1');
  const refusal = await run().catch(error => error.message);
  jobs[0].verification_status = 'verified';
  await assert.rejects(run(), /J2/);
  assert.match(refusal, /重新指明.*任务编号/);
  assert.doesNotMatch((await status('J2')).next, /已暂缓/);
  await submit('暂缓 J2');
  assert.equal((await run()).job_id, 'NEXT-1');
});

test('owner closeout suppresses only the deferred job notices on automatic and human turns', async () => {
  const { run, agent, submit, load, stateDir } = ownerCloseout();
  await assert.rejects(run(), /J1/);
  await submit('暂缓 J1');
  await assert.rejects(run(), /J2/);
  const notice = id => ({ id, source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: `background job bg-${id} completed` }] });
  for (const id of ['J1', 'J2']) {
    agent.session.log.push({ type: 'job/registered', data: { jobId: `bg-${id}`, label: `Codex ${id}`, owner: SESSION, kind: 'codex' } });
  }
  writeFileSync(path.join(stateDir, 'held-notices.json'), JSON.stringify({ [SESSION]: [notice('J1')] }));
  assert.ok(globalThis[Symbol.for('dsh-codex-conductor.stores')].delete(realPathKey(stateDir)));
  const { preStep } = load();
  assert.equal((await preStep(agent, [notice('J1')])).kind, 'reject');
  assert.deepEqual(JSON.parse(readFileSync(path.join(stateDir, 'held-notices.json'), 'utf8')), {});
  const user = { id: 'human', source: { kind: 'user' }, content: [{ type: 'text', text: '继续工作' }] };
  const step = await preStep(agent, [notice('J1'), notice('J2'), user]);
  assert.deepEqual(step.messages.map(m => m.id), ['J2', 'human']);
});

test('owner closeout asks once for abandonment, rework or deferral and lists every productless job', async () => {
  const { run } = ownerCloseout();
  await assert.rejects(run(), error => {
    assert.match(error.message, /ask_user_question.*放弃结案 \/ 返工 \/ 暂缓/);
    for (const phrase of ['J1', 'J2', '放弃结案', '返工', '暂缓', '不要换入口']) assert.ok(error.message.includes(phrase), phrase);
    assert.doesNotMatch(error.message, /codex_review \{/);
    return true;
  });
});

test('owner closeout rejects fabricated source fields without native prompt evidence', async () => {
  const rpcId = '00000000-0000-4000-8000-000000000001';
  const principal = { kind: 'owner' };
  const admitted = [];
  for (const source of [
    { kind: 'user', rpcId, clientTimeZone: 'Asia/Shanghai' },
    { kind: 'user', rpcId: 'plugin-auto-resume-123', principal },
    { kind: 'user', rpcId, principal },
    { kind: 'user', principal },
  ]) {
    const { run, addReply, agent, stateDir } = ownerCloseout();
    await assert.rejects(run(), /J1/);
    addReply('暂缓 J1、J2', source);
    const log = agent.session.log;
    const event = log.pop();
    log.push({ type: 'agent/inbox/spliced', data: { inserted: [event.data] } }, event);
    const dispatched = await run().then(() => true, error => {
      assert.match(error.message, /J1.*J2/s);
      return false;
    });
    if (dispatched || existsSync(path.join(stateDir, 'deferred-closeouts.json'))) admitted.push(source);
  }
  assert.deepEqual(admitted, []);
});

test('owner closeout accepts only a real user deferral and keeps the goal open across reloads', async () => {
  const { run, status, goal, addReply, submit, stateDir, load } = ownerCloseout();
  await assert.rejects(run(), /J1/);
  for (const source of [
    { kind: 'user-question-reply' }, { kind: 'user', via: 'codex-conductor' },
    { kind: 'user', principal: { kind: 'share-viewer' } }, { kind: 'user', rpcId: 'auto-resume' },
  ]) {
    addReply('先不管旧账', source);
    await assert.rejects(run(), /J1/);
  }
  await submit('暂缓 J1、J2', { peer: { principal: { kind: 'owner' } } });
  await submit('暂缓 J1、J2', { body: '继续下一步' });
  await submit('如果暂缓 J1 可以吗？');
  await assert.rejects(run(), /J1/);
  const messageId = await submit('这些旧任务先不管');
  assert.equal((await run()).job_id, 'NEXT-1');
  const saved = JSON.parse(readFileSync(path.join(stateDir, 'deferred-closeouts.json'), 'utf8'));
  assert.ok(saved.some(entry => entry.message_id === messageId && entry.browser_prompt_id && Number.isFinite(entry.at)));
  assert.ok(globalThis[Symbol.for('dsh-codex-conductor.stores')].delete(realPathKey(stateDir)));
  const reloaded = load();
  const value = await status('J1', reloaded);
  assert.match(value.next, /已暂缓/);
  assert.equal(value.verification_status, 'needs_changes');
  assert.match((await goal(reloaded)).error.message, /已暂缓.*J1.*J2/);
});

// 模拟手机网关：登记只在已配对设备的 prompt 处理期间存在。logged 用来改动最终写进会话的那份消息。
function phoneGateway(t, { agent, hooks }) {
  const key = Symbol.for('whaleness.phone-request-sources.v1');
  const admissions = new Map();
  globalThis[key] = { admissions };
  t.after(() => { delete globalThis[key]; });
  return ({ admitted = true, session = SESSION, source = {}, logged = () => {} } = {}) => {
    const requestId = `phone-${randomUUID()}`;
    const message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '这些旧任务先不管' }],
      source: { kind: 'user', rpcId: requestId, clientTimeZone: 'Asia/Shanghai', ...source } };
    if (admitted) admissions.set(JSON.stringify([session, requestId]),
      { refs: 1, source: { gatewayId: 'gateway', deviceId: 'paired', requestId, receivedAt: 1 } });
    hooks['agent/inbox/inserted']({ agent, message });
    admissions.clear();
    const data = structuredClone(message);
    logged(data);
    agent.session.log.push({ type: 'user/message', time: Date.now() + agent.session.log.length, data });
    return message;
  };
}

test('a deferral sent from a paired phone counts and survives a reload', async t => {
  const fixture = ownerCloseout();
  const send = phoneGateway(t, fixture);
  const { run, status, load, stateDir } = fixture;
  await assert.rejects(run(), /J1.*J2/s);
  const { id, source } = send();
  assert.equal((await run()).job_id, 'NEXT-1');
  const saved = JSON.parse(readFileSync(path.join(stateDir, 'deferred-closeouts.json'), 'utf8'));
  assert.deepEqual(saved.map(entry => [entry.message_id, entry.phone_request_id, entry.browser_prompt_id]), [[id, source.rpcId, undefined]]);
  assert.ok(globalThis[Symbol.for('dsh-codex-conductor.stores')].delete(realPathKey(stateDir)));
  assert.match((await status('J1', load())).next, /已暂缓/);
});

for (const [name, options] of Object.entries({
  'a night auto-answer without an admission': { admitted: false, source: { rpcId: undefined, via: 'bark-ring-night' } },
  'a night auto-answer queued while the phone prompt is in flight': { source: { rpcId: undefined, via: 'bark-ring-night' } },
  'a night auto-answer reusing the phone request ID': { source: { via: 'bark-ring-night' } },
  'a plugin message posing as the user': { source: { rpcId: undefined } },
  'a plugin message reusing the phone request ID': { source: { via: 'codex-conductor' } },
  'a plugin source': { source: { kind: 'plugin:other' } },
  'a model answer to its own question': { source: { kind: 'user-question-reply', callId: 'c1' } },
  'a background job notice': { source: { kind: 'tool-jobs', form: 'notice' } },
  'a phone-like request ID without an admission': { admitted: false },
  'an admission for another session': { session: 'another-session' },
  'a different message in the log': { logged: data => { data.id = randomUUID(); } },
  'a different request ID in the log': { logged: data => { data.source.rpcId = 'other'; } },
  'text changed after admission': { logged: data => { data.content[0].text = '暂缓 J1、J2'; } },
})) test(`phone deferral rejects ${name}`, async t => {
  const fixture = ownerCloseout();
  const send = phoneGateway(t, fixture);
  await assert.rejects(fixture.run(), /J1.*J2/s);
  send(options);
  await assert.rejects(fixture.run(), /J1.*J2/s);
  assert.equal(existsSync(path.join(fixture.stateDir, 'deferred-closeouts.json')), false);
});

test('owner closeout requires a new authenticated prompt for unproven history and uses the last refusal', async () => {
  const { run, status, submit, stateDir } = ownerCloseout({ historical: true });
  writeFileSync(path.join(stateDir, 'deferred-closeouts.json'), JSON.stringify([
    { session: SESSION, message_id: 'm1', at: Date.now(), job_ids: ['J1'] },
  ]));
  assert.doesNotMatch((await status('J1')).next, /已暂缓/);
  await submit('这些旧任务先不管');
  await assert.rejects(run(), error => {
    assert.match(error.message, /J1/);
    assert.doesNotMatch(error.message, /J2/);
    return true;
  });
  assert.match((await status('J2')).next, /已暂缓/);
  await submit('暂缓 J1');
  assert.equal((await run()).job_id, 'NEXT-1');
});

test('owner closeout accepts a uniquely named subset, leaving other tasks blocking dispatch', async () => {
  const { run, submit, jobs, load, agent } = ownerCloseout();
  await assert.rejects(run(), /J1/);
  await submit('旧任务1先不管');
  await assert.rejects(run(), error => {
    assert.match(error.message, /J2/);
    assert.doesNotMatch(error.message, /J1/);
    return true;
  });
  await assert.rejects(load().tools.codex_review.execute({}, { agent }), error => {
    assert.match(error.message, /^缺少 job_id 参数。.*原样重发.*J2/);
    assert.doesNotMatch(error.message, /J1/);
    return true;
  });
  jobs[0].verification.time = Date.now() / 1000 + 60;
  await assert.rejects(run(), /J1/);
});

// =============================================================================
// 改法 1 放行测试（2 个）：改前在 origin/main 上应失败，改后应通过
// =============================================================================

test('[allow 1a] rework running: codex_run allows non-overlapping new work while a needs_changes rework round is running', async () => {
  const { now, orig, rework } = makeReworkFixtures();
  const r2Write = rework();

  // Unit check: closeoutDeferral returns rework_running deferral.
  const pending = pendingCloseout([orig, r2Write], now - 10, now);
  assert.deepEqual(pending, { unreviewed: [], needsChanges: ['REWORK-2'] });
  assert.deepEqual(closeoutDeferral([orig, r2Write], pending), { job_id: 'REWORK-2', via: 'rework_running' });

  // Integration 1: write rework in docs/ running -> disjoint write in src/ is allowed.
  const h1 = makeHarness({
    sessionJobs: [orig, r2Write],
    runningJobs: [r2Write],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Write },
  });
  const res1 = await h1.tools.codex_run.execute(
    { task: '在 src 目录下实现完全独立的模块并核对结果', acceptance, write: true, cwd: CWD, scope: ['src'], wait_seconds: 0 },
    exec,
  );
  assert.equal(res1.job_id, 'NEXT-1');
  assert.deepEqual(res1.closeout_deferred, { job_id: 'REWORK-2', via: 'rework_running' });
  assert.equal(h1.starts.length, 1);

  // Integration 2: read-only rework with empty scope running -> unrelated write in same cwd is allowed.
  const r2ReadOnly = rework({
    job_id: 'REWORK-RO',
    sandbox: 'read-only',
    scope: [],
    scope_paths: [],
  }, { write: false });
  const h2 = makeHarness({
    sessionJobs: [orig, r2ReadOnly],
    runningJobs: [r2ReadOnly],
    statuses: { 'ORIG-1': orig, 'REWORK-RO': r2ReadOnly },
  });
  const res2 = await h2.tools.codex_run.execute(
    { task: '在 src 目录下修复完全独立的缺陷并核对结果', acceptance, write: true, cwd: CWD, scope: ['src'], wait_seconds: 0 },
    exec,
  );
  assert.equal(res2.job_id, 'NEXT-1');
  assert.deepEqual(res2.closeout_deferred, { job_id: 'REWORK-RO', via: 'rework_running' });
  assert.equal(h2.starts.length, 1);

  // Integration 3: workspace-write rework with disjoint scope -> closeout allows, existing write-lock queue warning remains active.
  const r2Sandbox = rework({ sandbox: 'workspace-write' });
  const h3 = makeHarness({
    config: { allowHostAccess: false, defaultHostAccess: false },
    sessionJobs: [orig, r2Sandbox],
    runningJobs: [r2Sandbox],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Sandbox },
  });
  const res3 = await h3.tools.codex_run.execute(
    { task: '在 src 目录下实现完全独立的模块（沙箱模式）', acceptance, write: true, cwd: CWD, scope: ['src'], wait_seconds: 0 },
    exec,
  );
  assert.equal(res3.job_id, 'NEXT-1');
  assert.match(res3.next, /写锁让这一单排在它们后面串行执行/);
});

test('[allow 1b] rework completed + first verification running: codex_run allows non-overlapping new work during clean rework first verification', async () => {
  const { now, orig, rework, verify } = makeReworkFixtures();
  const r2Clean = rework({
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    finished_at: now + 50,
    files_changed: [{ path: 'docs/guide.md', change: 'modified' }],
    structured: cleanReport({ files_changed: ['docs/guide.md'] }),
  });
  const vr2 = verify('VERIFY-R2', 'REWORK-2', 'running');

  // Unit check: clean rework is in needsChanges (not unreviewed), yet closeoutDeferral allows while first verification runs.
  const pending = pendingCloseout([orig, r2Clean, vr2], now - 10, now);
  assert.deepEqual(pending, { unreviewed: [], needsChanges: ['REWORK-2'] });
  assert.deepEqual(closeoutDeferral([orig, r2Clean, vr2], pending), { job_id: 'REWORK-2', via: 'running' });

  // Integration: disjoint write in src/ is allowed while VR2 is running.
  const h = makeHarness({
    sessionJobs: [orig, r2Clean, vr2],
    runningJobs: [vr2],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Clean, 'VERIFY-R2': vr2 },
  });
  const res = await h.tools.codex_run.execute(
    { task: '在 src 目录下实现完全独立的模块并核对结果', acceptance, write: true, cwd: CWD, scope: ['src'], wait_seconds: 0 },
    exec,
  );
  assert.equal(res.job_id, 'NEXT-1');
  assert.deepEqual(res.closeout_deferred, { job_id: 'REWORK-2', via: 'running' });
  assert.equal(h.starts.length, 1);
});

// =============================================================================
// 改法 1 反例测试（6 个必须保留的拦截）：改前改后都应通过
// =============================================================================

test('[block 1.1] rework not started: needs_changes without codex_continue remains blocked', async () => {
  const { now, orig, verify } = makeReworkFixtures();
  const pending = pendingCloseout([orig], now - 10, now);
  assert.deepEqual(pending, { unreviewed: [], needsChanges: ['ORIG-1'] });
  assert.equal(closeoutDeferral([orig], pending), null);
  assert.equal(closeoutDeferral([orig], pending, 'ORIG-1'), null);
  // Even if someone started a verification on the un-reworked needs_changes job itself, it must not defer.
  assert.equal(closeoutDeferral([orig, verify('V-ORIG', 'ORIG-1', 'running')], pending), null);

  const h = makeHarness({
    sessionJobs: [orig],
    statuses: { 'ORIG-1': orig },
  });
  await assert.rejects(
    h.tools.codex_run.execute(
      { task: '在 src 目录下实现完全无关的新模块并补充单元测试', acceptance, write: true, cwd: CWD, scope: ['src'], wait_seconds: 0 },
      exec,
    ),
    /needs_changes 尚未结案，最新轮次：ORIG-1/,
  );
  assert.equal(h.starts.length, 0);
});

test('[block 1.2] rework completed with no running verification: remains blocked', async () => {
  const { now, orig, rework } = makeReworkFixtures();
  const r2Clean = rework({
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    finished_at: now + 50,
    structured: cleanReport(),
  });

  const pending = pendingCloseout([orig, r2Clean], now - 10, now);
  assert.deepEqual(pending, { unreviewed: [], needsChanges: ['REWORK-2'] });
  assert.equal(closeoutDeferral([orig, r2Clean], pending), null);

  const h = makeHarness({
    sessionJobs: [orig, r2Clean],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Clean },
  });
  await assert.rejects(
    h.tools.codex_run.execute(
      { task: '在 src 目录下实现完全无关的新模块并补充单元测试', acceptance, write: true, cwd: CWD, scope: ['src'], wait_seconds: 0 },
      exec,
    ),
    /needs_changes 尚未结案，最新轮次：REWORK-2/,
  );
  assert.equal(h.starts.length, 0);
});

test('[block 1.3] first verification ended without codex_review: remains blocked (even if a second verification runs)', async () => {
  const { now, orig, rework, verify } = makeReworkFixtures();
  const r2Clean = rework({
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    finished_at: now + 50,
    structured: cleanReport(),
  });

  for (const status of ['completed', 'failed', 'cancelled']) {
    const vDone = verify('V-DONE', 'REWORK-2', status);
    const vSecond = verify('V-SECOND', 'REWORK-2', 'running', { started_at: now + 100 });
    const pending = pendingCloseout([orig, r2Clean, vDone], now - 10, now);
    assert.equal(closeoutDeferral([orig, r2Clean, vDone], pending), null, status);
    assert.equal(closeoutDeferral([orig, r2Clean, vDone, vSecond], pending), null, `${status}+second`);
  }

  const vDone = verify('V-DONE', 'REWORK-2', 'completed');
  const h = makeHarness({
    sessionJobs: [orig, r2Clean, vDone],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Clean, 'V-DONE': vDone },
  });
  await assert.rejects(
    h.tools.codex_run.execute(
      { task: '在 src 目录下实现完全无关的新模块并补充单元测试', acceptance, write: true, cwd: CWD, scope: ['src'], wait_seconds: 0 },
      exec,
    ),
    /needs_changes 尚未结案，最新轮次：REWORK-2/,
  );
  assert.equal(h.starts.length, 0);
});

test('[block 1.4] write scope overlap or write lock conflict with rework job remains blocked', async () => {
  const { now, orig, rework, verify } = makeReworkFixtures();

  // Case A: overlapping scope against running write rework (docs/sub.md vs docs).
  const r2Running = rework();
  const hA = makeHarness({
    sessionJobs: [orig, r2Running],
    runningJobs: [r2Running],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Running },
  });
  await assert.rejects(
    hA.tools.codex_run.execute(
      { task: '修改 docs/sub.md 子文件并核对格式无误', acceptance, write: true, cwd: CWD, scope: ['docs/sub.md'], wait_seconds: 0 },
      exec,
    ),
    /未启动新任务|未派出这一单/,
  );
  assert.equal(hA.starts.length, 0);

  // Case B: overlapping writable_roots against running write rework.
  const r2Writable = rework({ task_options: { writable_roots: ['shared'] } });
  const hB = makeHarness({
    sessionJobs: [orig, r2Writable],
    runningJobs: [r2Writable],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Writable },
  });
  await assert.rejects(
    hB.tools.codex_run.execute(
      { task: '在 shared 目录下写入输出文件 shared/out.txt', acceptance, write: true, cwd: CWD, scope: ['shared/out.txt'], wait_seconds: 0 },
      exec,
    ),
    /未启动新任务|未派出这一单/,
  );
  assert.equal(hB.starts.length, 0);

  // Case C: unscoped running write rework (whole-dir write lock) blocks any write in same cwd.
  const r2Unscoped = rework({ scope: [], scope_paths: [] });
  const hC = makeHarness({
    sessionJobs: [orig, r2Unscoped],
    runningJobs: [r2Unscoped],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Unscoped },
  });
  await assert.rejects(
    hC.tools.codex_run.execute(
      { task: '在 src 目录下创建并写入独立源码文件 src/a.js', acceptance, write: true, cwd: CWD, scope: ['src/a.js'], wait_seconds: 0 },
      exec,
    ),
    /未启动新任务|未派出这一单/,
  );
  assert.equal(hC.starts.length, 0);

  // Case D: overlapping scope against completed clean rework whose verification is running.
  const r2Verifying = rework({
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    finished_at: now + 50,
    structured: cleanReport(),
  });
  const vr2 = verify('VERIFY-R2', 'REWORK-2', 'running');
  const hD = makeHarness({
    sessionJobs: [orig, r2Verifying, vr2],
    runningJobs: [vr2],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Verifying, 'VERIFY-R2': vr2 },
  });
  await assert.rejects(
    hD.tools.codex_run.execute(
      { task: '修改 docs/sub.md 子文件并核对格式无误', acceptance, write: true, cwd: CWD, scope: ['docs/sub.md'], wait_seconds: 0 },
      exec,
    ),
    /未启动新任务|未派出这一单/,
  );
  assert.equal(hD.starts.length, 0);
});

test('[block 1.5] SPECULATIVE_DEPTH limit remains enforced across rework chain', async () => {
  const { now, orig, rework, verify } = makeReworkFixtures();
  const r2 = rework({
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    finished_at: now + 50,
    scope: ['a'],
    scope_paths: [`${CWD}/a`],
    structured: cleanReport(),
  });
  const vr2 = verify('V-R2', 'REWORK-2', 'running');
  const b = {
    job_id: 'B-L2',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_attention',
    verification_status: 'unreviewed',
    started_at: now + 65,
    finished_at: now + 70,
    cwd: CWD,
    sandbox: 'danger-full-access',
    scope: ['b'],
    scope_paths: [`${CWD}/b`],
    files_changed: [],
    context: { owner: SESSION, task: '第二层', acceptance, write: true, speculative_on: ['REWORK-2'] },
    structured: cleanReport(),
  };
  const vb = verify('V-B', 'B-L2', 'running');
  const c = {
    job_id: 'C-L3',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_attention',
    verification_status: 'unreviewed',
    started_at: now + 75,
    finished_at: now + 80,
    cwd: CWD,
    sandbox: 'danger-full-access',
    scope: ['c'],
    scope_paths: [`${CWD}/c`],
    files_changed: [],
    context: { owner: SESSION, task: '第三层', acceptance, write: true, speculative_on: ['REWORK-2', 'B-L2'] },
    structured: cleanReport(),
  };
  const vc = verify('V-C', 'C-L3', 'running');

  const jobs = [orig, r2, vr2, b, vb, c, vc];
  const base = speculativeBase(jobs, { buildsOn: ['C-L3'], since: now - 10 });
  assert.equal(base.depth, 3);
  assert.ok(base.depth > SPECULATIVE_DEPTH);

  const h = makeHarness({
    sessionJobs: jobs,
    runningJobs: [vr2, vb, vc],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2, 'V-R2': vr2, 'B-L2': b, 'V-B': vb, 'C-L3': c, 'V-C': vc },
  });
  await assert.rejects(
    h.tools.codex_run.execute(
      { task: '基于 C-L3 的输出在 d 目录下实现第四层依赖任务', acceptance, write: true, cwd: CWD, scope: ['d'], builds_on: ['C-L3'], wait_seconds: 0 },
      exec,
    ),
    /超过 2 层，未启动|未收尾/,
  );
  assert.equal(h.starts.length, 0);
});

test('[block 1.6] staleDownstream and active rework still block update_goal(complete)', async () => {
  const { now, orig, rework, verify } = makeReworkFixtures();

  // Part A: active running rework blocks goal completion (update_goal never defers).
  const r2Running = rework();
  const hRunning = makeHarness({
    sessionJobs: [orig, r2Running],
    runningJobs: [r2Running],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Running },
  });
  const goalRunning = await hRunning.handlers['tools/execute'](
    { name: 'update_goal', arguments: { action: 'complete' }, agent: exec.agent },
    async () => ({ value: 'done' }),
  );
  assert.match(goalRunning.error.message, /会话目标暂不能标记完成.*REWORK-2/);

  // Part B: after rework is verified, downstream B (verified before rework finished) still blocks goal completion via staleDownstream.
  const r2Verified = rework({
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'verified',
    verification: { status: 'verified', time: now + 70 },
    finished_at: now + 60,
    structured: cleanReport(),
  });
  const downstreamB = {
    job_id: 'DOWN-B',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'verified',
    verification: { status: 'verified', time: now + 35 },
    started_at: now + 15,
    finished_at: now + 25,
    cwd: CWD,
    context: { owner: SESSION, task: '下游汇总', acceptance, write: true, speculative_on: ['ORIG-1'] },
    structured: cleanReport(),
  };
  const vB = verify('V-B', 'DOWN-B', 'completed', { started_at: now + 28, finished_at: now + 32 });
  const hStale = makeHarness({
    sessionJobs: [orig, r2Verified, downstreamB, vB],
    statuses: { 'ORIG-1': orig, 'REWORK-2': r2Verified, 'DOWN-B': downstreamB, 'V-B': vB },
  });
  const goalStale = await hStale.handlers['tools/execute'](
    { name: 'update_goal', arguments: { action: 'complete' }, agent: exec.agent },
    async () => ({ value: 'done' }),
  );
  assert.match(goalStale.error.message, /会话目标暂不能标记完成.*上游返工过.*DOWN-B（上游 ORIG-1）/);
});

// =============================================================================
// 改法 2 放行测试 & 反例测试
// =============================================================================

test('[allow 2] read-only job with empty scope and no changed files does not lock whole cwd during verification', async () => {
  const now = Math.floor(Date.now() / 1000) + 120;
  const roSource = {
    job_id: 'RO-CLEAN',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    started_at: now,
    finished_at: now + 10,
    cwd: CWD,
    sandbox: 'read-only',
    scope: [],
    scope_paths: [],
    files_changed: [],
    write_paths: [],
    context: { owner: SESSION, task: '只读摸底排查', acceptance, write: false },
    structured: cleanReport({ files_changed: [] }),
  };
  const roVerify = {
    job_id: 'V-RO-CLEAN',
    status: 'running',
    execution_status: 'running',
    started_at: now + 15,
    finished_at: null,
    cwd: CWD,
    sandbox: 'read-only',
    scope_paths: [],
    context: { owner: SESSION, write: false, verification_of: 'RO-CLEAN' },
  };

  const h = makeHarness({
    sessionJobs: [roSource, roVerify],
    runningJobs: [roVerify],
    statuses: { 'RO-CLEAN': roSource, 'V-RO-CLEAN': roVerify },
  });
  const res = await h.tools.codex_run.execute(
    { task: '在同目录写不相关的新文件', acceptance, write: true, cwd: CWD, scope: ['src/unrelated.js'], wait_seconds: 0 },
    exec,
  );
  assert.equal(res.job_id, 'NEXT-1');
  assert.equal(h.starts.length, 1);
});

test('[block 2] read-only job with empty scope that actually modified files still strictly locks whole cwd during verification', async () => {
  const now = Math.floor(Date.now() / 1000) + 120;

  // Case A: runner files_changed reports a modified file on a write=false job.
  const roDirtyRunner = {
    job_id: 'RO-DIRTY-1',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    started_at: now,
    finished_at: now + 10,
    cwd: CWD,
    sandbox: 'danger-full-access',
    scope: [],
    scope_paths: [],
    files_changed: [{ path: 'src/touched.js', change: 'modified' }],
    write_paths: [],
    context: { owner: SESSION, task: '只读排查但违规改了文件', acceptance, write: false },
    structured: cleanReport({ files_changed: [] }),
  };
  const vDirty1 = {
    job_id: 'V-DIRTY-1',
    status: 'running',
    execution_status: 'running',
    started_at: now + 15,
    finished_at: null,
    cwd: CWD,
    sandbox: 'read-only',
    scope_paths: [],
    context: { owner: SESSION, write: false, verification_of: 'RO-DIRTY-1' },
  };
  const h1 = makeHarness({
    sessionJobs: [roDirtyRunner, vDirty1],
    runningJobs: [vDirty1],
    statuses: { 'RO-DIRTY-1': roDirtyRunner, 'V-DIRTY-1': vDirty1 },
  });
  await assert.rejects(
    h1.tools.codex_run.execute(
      { task: '在 other 目录下写入与排查无关的子路径文件', acceptance, write: true, cwd: CWD, scope: ['other/unrelated.js'], wait_seconds: 0 },
      exec,
    ),
    /未声明 scope.*监控整个任务目录.*不要仅换子路径重试/,
  );
  assert.equal(h1.starts.length, 0);

  // Case B: structured report files_changed is non-empty on a write=false job.
  const roDirtyReport = {
    job_id: 'RO-DIRTY-2',
    status: 'completed',
    execution_status: 'completed',
    report_status: 'valid',
    review_status: 'needs_verification',
    verification_status: 'unreviewed',
    started_at: now,
    finished_at: now + 10,
    cwd: CWD,
    sandbox: 'danger-full-access',
    scope: [],
    scope_paths: [],
    files_changed: [],
    write_paths: [],
    context: { owner: SESSION, task: '只读排查但报告自报改了文件', acceptance, write: false },
    structured: cleanReport({ files_changed: ['src/touched.js'] }),
  };
  const vDirty2 = {
    job_id: 'V-DIRTY-2',
    status: 'running',
    execution_status: 'running',
    started_at: now + 15,
    finished_at: null,
    cwd: CWD,
    sandbox: 'read-only',
    scope_paths: [],
    context: { owner: SESSION, write: false, verification_of: 'RO-DIRTY-2' },
  };
  const h2 = makeHarness({
    sessionJobs: [roDirtyReport, vDirty2],
    runningJobs: [vDirty2],
    statuses: { 'RO-DIRTY-2': roDirtyReport, 'V-DIRTY-2': vDirty2 },
  });
  await assert.rejects(
    h2.tools.codex_run.execute(
      { task: '在 other 目录下写入与排查无关的子路径文件', acceptance, write: true, cwd: CWD, scope: ['other/unrelated.js'], wait_seconds: 0 },
      exec,
    ),
    /未声明 scope.*监控整个任务目录.*不要仅换子路径重试/,
  );
  assert.equal(h2.starts.length, 0);
});
