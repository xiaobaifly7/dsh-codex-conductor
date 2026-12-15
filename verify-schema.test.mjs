import assert from 'node:assert/strict';
import test from 'node:test';
import { composePrompt, verificationTask } from './task-prompts.mjs';

test('verification task grades each not_met and calibrates all four examples', () => {
  const task = verificationTask({ job_id: 'original', context: { task: '核对报告', acceptance: ['核对数字'] } });
  assert.match(task, /每条 not_met.*severity/);
  assert.match(task, /substantive.*事实.*数字.*结论.*没有依据/);
  assert.match(task, /minor.*格式.*版式.*字段.*措辞.*展示/);
  assert.match(task, /多出三列.*minor/);
  assert.match(task, /470.*224.*substantive/);
  assert.match(task, /测试全过.*4 处缺口.*substantive/);
  assert.match(task, /引用位置写错.*逐字一致.*minor/);
  assert.match(task, /拿不准.*substantive/);
  assert.doesNotMatch(composePrompt('核对报告', ['核对数字']), /severity/);
});
