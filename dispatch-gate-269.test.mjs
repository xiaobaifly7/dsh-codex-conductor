import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateDispatchGate } from './dispatch-gate.mjs';

const evaluate = (input, options = {}) => evaluateDispatchGate(input, { autoBootstrap: false, ...options });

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
