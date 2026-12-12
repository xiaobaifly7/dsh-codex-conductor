import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply, readCloseoutStats, withReport } from './index.mjs';

const format = '保留旧 CSV 格式。';
const separator = '分隔符使用逗号。';
const blocker = (id, question) => ({ id, kind: 'task_conflict', message: question, question, resolution: '' });
const message = (text, time) => ({ type: 'user/message', time,
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } });

async function fixture(context, blockers, reply, ownerDecisions = 'owner') {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-owner-274-'));
  context.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const task = '修改导出程序并确保旧数据可读';
  const acceptance = ['旧数据可读'];
  const source = withReport({ job_id: 'PARENT', cwd: stateDir, status: 'completed', finished_at: 10,
    sandbox: 'workspace-write', scope: ['export.js'], scope_paths: [path.join(stateDir, 'export.js')],
    context: { owner: 'S1', task, acceptance, write: true, routing: { intent_id: 'I1' } },
    structured: { summary: '等待确认', files_changed: [], deviations: [], unresolved: [], blockers,
      criteria: [{ criterion: acceptance[0], status: 'blocked', evidence: '等待确认' }] } });
  const tools = {};
  const starts = [];
  apply({ tools: { register(tool) { tools[tool.name] = tool; }, guard() {} }, on() {}, get() {}, logger: { warn() {} } },
    { stateDir, ownerDecisions, plannerAnswers: false, closeoutGuard: false, autoVerify: 'off' },
    async (_config, argv, options) => {
      if (argv[0] === 'status' && argv[1] === source.job_id) return source;
      if (argv[0] === 'list') {
        const jobs = argv.includes('--scope-conflicts') ? [source] : [];
        return { jobs, total: jobs.length };
      }
      if (argv[0] === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
      if (argv[0] === 'start') {
        starts.push(JSON.parse(options.stdin).context);
        return { job_id: 'CHILD', status: 'completed' };
      }
      throw new Error(`Unexpected runner operation ${argv[0]}`);
    });
  const log = [message(task, 1000)];
  const exec = { agent: { id: 'S1', session: { header: { cwd: stateDir }, log } } };
  const { intent } = await tools.codex_intent.execute({ action: 'open', quote: task, tag: '修改导出程序' }, exec);
  if (reply) log.push(message(reply, 11000));
  const ledger = path.join(stateDir, 'owner-decisions.json');
  return { starts, stateDir, ledger,
    write: scope => tools.codex_run.execute({ task, acceptance, intent_id: intent.id, write: true, scope, wait_seconds: 0 }, exec),
    submit: (answers, resolution) => tools.codex_continue.execute({ job_id: source.job_id, answers, resolution, wait_seconds: 0 }, exec) };
}

for (const [name, reply, scope, allowed] of [
  ['no reply', '', ['export.js', 'step.ps1'], false],
  ['progress question', '进度如何？', ['export.js', 'step.ps1'], false],
  ['explicit refusal', '不要改 step.ps1。', ['export.js', 'step.ps1'], false],
  ['pending path alone', '', ['step.ps1'], false],
  ['different path approved', '同意新增 other.ps1。', ['export.js', 'step.ps1'], false],
  ['same basename elsewhere', '同意新增 other/step.ps1。', ['export.js', 'step.ps1'], false],
  ['read permission only', '可以查看 step.ps1。', ['export.js', 'step.ps1'], false],
  ['approval for a separate clause', '同意修改 other.ps1，step.ps1 只读。', ['export.js', 'step.ps1'], false],
  ['partial approval', '同意新增 step.ps1。', ['export.js', 'step.ps1', 'extra.ps1'], false],
  ['explicit approval', '同意新增 step.ps1。', ['export.js', 'step.ps1'], true],
  ['direct approval', '允许写入step.ps1。', ['step.ps1'], true],
  ['unrelated write', '进度如何？', ['other.ps1'], true],
]) {
  test(`#6 scope authorization: ${name}`, async context => {
    const { write, starts } = await fixture(context, [blocker('scope', '是否允许新增 step.ps1？')], reply);
    if (allowed) assert.equal((await write(scope)).job_id, 'CHILD');
    else await assert.rejects(write(scope), /PARENT.*范围冲突/);
    assert.equal(starts.length, allowed ? 1 : 0);
  });
}

const questions = [blocker('format', '是否保留旧 CSV 格式？'), blocker('separator', '使用哪个分隔符？')];
const ownerAnswer = { id: 'format', answer: format };
const plannerAnswer = { id: 'separator', answer: separator };
for (const [name, answers, resolution] of [
  ['owner answer and planner resolution', [ownerAnswer], separator],
  ['planner answer and owner resolution', [plannerAnswer], format],
  ['separate answers', [ownerAnswer, plannerAnswer], ''],
]) {
  test(`#7 planner attribution: ${name}`, async context => {
    const { submit, starts, ledger, stateDir } = await fixture(context, questions, format, 'planner');
    assert.equal((await submit(answers, resolution)).job_id, 'CHILD');
    assert.equal(starts.length, 1);
    const { continuation } = starts[0];
    assert.equal(continuation.decided_by, 'planner');
    assert.deepEqual(continuation.resolves, ['separator']);
    assert.equal(continuation.decision_basis, 'standing_authorization');
    assert.ok(Number.isFinite(continuation.decided_at));
    assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')).decisions, [
      { session: 'S1', job_id: 'CHILD', parent_job_id: 'PARENT', blocker_ids: ['separator'], at: continuation.decided_at },
    ]);
    assert.equal(readCloseoutStats(stateDir).sessions.S1.owner_decisions_by_planner, 1);
  });
}

for (const [name, answers, resolution] of [
  ['mixed resolution', [ownerAnswer], separator],
  ['mixed answers', [ownerAnswer, plannerAnswer], ''],
  ['repeated quote', [ownerAnswer, { id: 'separator', answer: format }], ''],
]) {
  test(`#7 owner authorization: ${name}`, async context => {
    const { submit, starts, ledger } = await fixture(context, questions, format);
    const result = await submit(answers, resolution);
    assert.equal(result.continuation_ready, false);
    assert.ok(result.remaining_questions.some(question => question.id === 'separator'));
    assert.equal(starts.length, 0);
    assert.equal(existsSync(ledger), false);
  });
}

test('#7 owner authorization: both answers given by owner', async context => {
  const { submit, starts, ledger } = await fixture(context, questions, `${format}\n${separator}`);
  assert.equal((await submit([ownerAnswer, plannerAnswer], '')).job_id, 'CHILD');
  assert.equal(starts[0].continuation.decided_by, undefined);
  assert.equal(existsSync(ledger), false);
});

test('#7 planner attribution: two owner sentences stay out of the ledger', async context => {
  const { submit, starts, ledger } = await fixture(context, questions, format + separator, 'planner');
  assert.equal((await submit([ownerAnswer, plannerAnswer], '')).job_id, 'CHILD');
  assert.equal(starts[0].continuation.decided_by, undefined);
  assert.equal(existsSync(ledger), false);
});
