import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'conductor-prompts-'));
const previous = process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA = root;
after(() => {
  if (previous === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = previous;
  rmSync(root, { recursive: true, force: true });
});

const plannerPromptFile = path.join(root, 'planner.md');
writeFileSync(plannerPromptFile, '常规规则\n<!-- conductor:writing -->专用写作规则<!-- /conductor:writing -->');
const tools = {}, sections = {};
let request;
apply({
  tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
  on() {},
  get: name => name === 'systemPrompt' ? { section(part) { sections[part.name] = part; } } : undefined,
}, { plannerPromptFile, autoVerify: 'off', closeoutGuard: false, continueFreshAboveTokens: 0 },
async (_config, argv, options) => {
  if (argv[0] === 'list') return { jobs: [], total: 0 };
  if (argv[0] === 'status') return {
    job_id: 'PARENT', status: 'completed', thread_id: 'THREAD', cwd: '/work', sandbox: 'workspace-write',
    log_dir: '/runner/jobs/PARENT',
    context: { owner: 'S1', task: '检查 CSV 解析。' + '原任务背景。'.repeat(200) + '禁止将客户样本落盘，证据目录也不例外。不得联网。',
      acceptance: ['核对改动范围'], write: true },
    structured: { summary: '有待归属的改动', files_changed: [], deviations: [], unresolved: [], blockers: [],
      criteria: [{ criterion: '核对改动范围', status: 'not_met', evidence: '快照存在差异' }] },
  };
  assert.equal(argv[0], 'start');
  request = { argv, ...JSON.parse(options.stdin) };
  return { job_id: 'CHILD', status: 'completed' };
});

async function recheck(resolution) {
  request = undefined;
  const result = await tools.codex_continue.execute({ job_id: 'PARENT', resolution, wait_seconds: 0 },
    { agent: { id: 'S1', session: { header: { cwd: '/work' }, log: [] } } });
  assert.ok(request);
  return { ...request, reason: result.continuation_thread?.reason };
}

for (const [name, resolution] of [
  ['补测试', '只重算快照，再补单元测试。'],
  ['调整逻辑', '仅核对改动归属，然后调整 CSV 解析逻辑。'],
  ['追加分析', '只复核快照和改动归属，重算差异，不得写入文件。另分析失败根因。'],
  ['前置交付', '根据样例整理报告，只复核快照和改动归属，重算差异，不得写入文件。'],
]) test(`N4 混合返工保留完整任务 ${name}`, async () => {
  const { reason, argv, prompt } = await recheck(resolution);
  assert.notEqual(reason, 'mechanical_recheck');
  assert.ok(argv.includes('--resume'));
  assert.ok(prompt.includes('原任务背景') && prompt.includes(resolution));
});

for (const resolution of [
  '只重算快照并核对并发归属，不得修改文件。',
  '仅核对归属，不改文件。',
]) test(`N4 短提示继承禁落盘和联网限制 ${resolution}`, async () => {
  const { reason, argv, prompt, context } = await recheck(resolution);
  assert.equal(reason, 'mechanical_recheck');
  assert.ok(!argv.includes('--resume'));
  assert.ok(context.task.includes('原任务背景') && !prompt.includes('原任务背景'));
  assert.ok(prompt.includes('禁止将客户样本落盘，证据目录也不例外'));
  assert.ok(prompt.includes('不得联网'));
});

function render(...messages) {
  const log = messages.map(text => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }));
  return sections['codex-conductor:planner'].text({ scope: { session: { log } } });
}

for (const [name, ...messages] of [
  ['交付报告', '修复 CSV 解析错误，再写一份交付报告'],
  ['客户邮件', '修复排版错误并写一封客户邮件'],
  ['其他交付', '修复代码并整理发布清单'],
  ['历史写作', '写一封客户邮件', '继续修改代码'],
  ['用途不明', '修复排版错误'],
]) test(`T3 保留写作段 ${name}`, () => {
  assert.ok(render(...messages).includes('专用写作规则'));
});

test('T3 纯代码任务只跳过写作段', () => {
  const prompt = render('修复代码并运行单元测试');
  assert.ok(prompt.includes('常规规则') && !prompt.includes('专用写作规则'));
});
