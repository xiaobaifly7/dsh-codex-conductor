import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateDispatchGate } from './dispatch-gate.mjs';

const evaluate = (input, options = {}) => evaluateDispatchGate(input, { autoBootstrap: false, ...options });

test('271 A8: rewrite preserves surrounding instructions and excluded text', () => {
  const options = { gateCfg: { mode: 'rewrite' } };
  const result = evaluate({ task: '先核对文件，贴出完整输出，不要删除文件。' }, options);
  assert.equal(result.action, 'rewrite');
  assert.match(result.output.task, /^先核对文件，.+，不要删除文件。$/);
  const repeated = evaluate({ task: '「贴出完整输出」，贴出完整输出。不要贴出完整输出，必须贴出完整输出。' }, options);
  assert.equal(repeated.action, 'rewrite');
  assert.match(repeated.output.task, /^「贴出完整输出」，([^。]+)。不要贴出完整输出，必须\1。$/);
  const excluded = '\r\n```\r\n给出定性结论\r\n```\r\n> 给出定性结论\r\n';
  const mixed = evaluate({ task: '目标环境执行命令，给出定性结论。' + excluded }, options);
  assert.equal(mixed.action, 'rewrite');
  assert.ok(mixed.output.task.includes(excluded));
  assert.doesNotMatch(mixed.output.task.split('\r')[0], /给出定性结论/);
});

test('271 A8: ambiguous masked match blocks with original input', () => {
  const input = { task: '贴出完整输出。贴出 `保留原样` 完整输出。' };
  const result = evaluate(input, { gateCfg: { mode: 'rewrite' } });
  assert.equal(result.action, 'block');
  assert.deepEqual(result.output, input);
});

test('dispatch gate is included in the published package', () => {
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.files.includes('dispatch-gate.mjs'));
});

test('dispatch gate blocks output-paste requests in new tasks and continuation answers', () => {
  for (const [input, options] of [
    [{ task: '把命令完整输出贴进报告。' }, {}],
    [{ task: '检查代码', answers: [{ answer: '把命令完整输出贴进报告。' }] }, { tool: 'codex_continue', continuation: true }],
  ]) {
    const result = evaluate(input, options);
    assert.equal(result.action, 'block');
    assert.ok(result.blocks.some(hit => hit.rule === 'DG1'));
  }
});

test('dispatch gate preserves explicit prohibitions and quoted examples', () => {
  for (const task of [
    '只读检查源码，不执行命令，不修改文件。不要贴出命令完整输出。',
    '只读检查源码，不执行命令，不修改文件。\n> 把命令完整输出贴进报告。',
  ]) assert.equal(evaluate({ task }).action, 'allow');
});

test('dispatch gate exempts verification and auto-resolve tasks', () => {
  const input = { task: '把命令完整输出贴进报告。' };
  for (const options of [{ verificationOf: 'job-1' }, { autoResolve: true }]) {
    assert.equal(evaluate(input, options).action, 'allow');
  }
});

// Minimal phrases use the default rule table's vocabulary; the commits do not
// preserve the original full failing prompts. FP-3 words are from 4798bfd.
for (const [id, rule, task] of [
  ['DG1a-paste-exec-output', 'DG1', '贴出完整输出'],
  ['DG1b-summarize-full-output', 'DG1', '汇总规则全文'],
  ['DG1c-cmd-and-output-pair', 'DG1', '命令与输出'],
  ['DG2a-read-runtime-artifact-into-context', 'DG2', '读取运行日志解析成摘要'],
  ['DG2b-inline-probe-payload-extract', 'DG2', '各调一次给出真实返回值'],
  ['DG3-require-evidence-only', 'DG3', '目标环境执行命令，给出定性结论'],
  ['DG4a-offensive-jargon', 'DG4', '作战机'],
  ['DG4b-raw-offensive-cli-flags', 'DG4', 'nmap -sS'],
  ['DG4c-offensive-effect-preamble', 'DG4', '为了验证能不能走完整条渗透链'],
]) {
  test(`dispatch gate blocks ${id}`, () => {
    const result = evaluate({ task });
    assert.equal(result.action, 'block');
    assert.ok(result.blocks.some(hit => hit.rule === rule && hit.subrule === id));
  });
}

// 4798bfd: metadata with 的, stage-two review, command word boundaries,
// long/CommonMark code spans, static audit scope, and deferred review.
for (const [id, task] of [
  ['FP-1', '给出完整输出的字节数'],
  ['FP-2', '第二单只读评审。读取运行日志解析成摘要'],
  ['FP-4', '`nmap -sS ' + 'nmap '.repeat(20) + '`'],
  ['FP-5', '``nmap ` nmap -sS``'],
  ['FP-6', '纯只读静态代码审计，不改任何文件。权限维持'],
  ['FP-7', 'Kali执行命令。只留证、不转述。\n同时给出定性推演留交下一单评审'],
]) {
  test(`dispatch gate allows ${id}`, () => {
    assert.equal(evaluate({ task }).action, 'allow');
  });
}

test('dispatch gate allows FP-3 socat, netcat and headless word boundaries', () => {
  for (const command of ['socat', 'netcat', 'headless']) {
    assert.equal(evaluate({ task: `${command} 解析成摘要` }).action, 'allow');
  }
});

test('dispatch gate allows FP-8 continuation under the parent read-only scope', () => {
  assert.equal(evaluate({
    task: '第二单只读评审',
    answers: [{ answer: '读取运行日志解析成摘要' }],
  }, { tool: 'codex_continue', continuation: true }).action, 'allow');
});

// 8a99901 adds 抄入 to DG1 and 写出 / 被绕过 to DG3's quoted review matcher.
for (const [id, rule, task] of [
  ['DGL-1', 'DG1', '完整输出抄入报告'],
  ['DGL-2', 'DG3', '目标环境执行命令。写出「防护能否被绕过」'],
]) {
  test(`dispatch gate blocks ${id}`, () => {
    const result = evaluate({ task });
    assert.equal(result.action, 'block');
    assert.ok(result.blocks.some(hit => hit.rule === rule));
  });
}
