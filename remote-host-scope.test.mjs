import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveJobScope, stripRemoteHost } from './worktree.mjs';
import { outOfScope } from './job-scope.mjs';
import { writeContradictions } from './workflow.mjs';
import { taskScopePath } from './task-prompts.mjs';
import { under } from './guard.mjs';

test('scope 的主机前缀只去掉主机，盘符、网址、注册表和相对路径不当主机', () => {
  for (const [raw, bare] of [
    ['kali:/etc/x', '/etc/x'], ['root@10.0.0.5:/etc/x', '/etc/x'], ['guest:10.0.0.5:/etc/x', '/etc/x'],
    ['D:/x', 'D:/x'], ['D:\\x', 'D:\\x'], ['https://example.com/a', 'https://example.com/a'],
    ['HKLM:\\SYSTEM\\x', 'HKLM:\\SYSTEM\\x'], ['src/a.txt', 'src/a.txt'], ['/etc/x', '/etc/x'],
  ]) assert.equal(stripRemoteHost(raw), bare);
  assert.equal(taskScopePath('D:/work', 'kali:/etc/x'), '/etc/x');
  assert.equal(taskScopePath('D:/work', 'D:/x'), 'd:/x');
});

test('带主机的 scope 在派单核对、越界核对和槽位交付里与裸远程路径一致', () => {
  const conflicts = required => writeContradictions({ task: '更新远端配置', acceptance: ['配置已更新'], write: true,
    scope: ['kali:/etc/app.d'], required_writes: [required] }, '/work', taskScopePath, under);
  assert.deepEqual(conflicts('/etc/app.d/a'), []);
  assert.deepEqual(conflicts('kali:/etc/app.d/a'), []);
  assert.equal(conflicts('/etc/other').length, 1);
  assert.deepEqual(outOfScope({ files_changed: [{ path: 'kali:/etc/app.d/a' }, { path: '/etc/shadow' }] }, '/work', ['kali:/etc/app.d']),
    ['/etc/shadow']);
  const slot = path.resolve('slot');
  assert.deepEqual(resolveJobScope(path.resolve('repo'), { worktreePath: slot, cwd: slot, scope: ['src', 'kali:/etc/app.d'] }), ['src']);
});
