import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { validateRun } from './dispatch-validation.mjs';
import { apply } from './index.mjs';

const baseArgs = () => ({
  task: '检查远端服务器环境并写入完整部署报告',
  acceptance: ['报告落盘且关键检查有证据记录'],
  write: true,
});

test('validateRun rejects quoted, whitespace-padded, control-char, and relative cwd values', () => {
  for (const bad of [
    '"F:\\\\渗透"',
    '"F:\\渗透"',
    "'F:\\渗透'",
    '`/mnt/f/渗透`',
    'F:\\渗透\\bad"dir',
    ' F:\\渗透',
    'F:\\渗透 ',
    'F:\\渗透\nnext',
    'F:\\渗透\0null',
  ]) {
    assert.throws(
      () => validateRun({ ...baseArgs(), cwd: bad }),
      /cwd 不能包含首尾空白、引号或控制字符/,
      `expected quote/control rejection for ${JSON.stringify(bad)}`,
    );
  }

  for (const rel of ['.', './sub', 'data', 'ubuntu-fofa-deploy-20261222', '..\\parent']) {
    assert.throws(
      () => validateRun({ ...baseArgs(), cwd: rel }),
      /cwd 必须是完整绝对路径，不能为相对路径/,
      `expected relative rejection for ${JSON.stringify(rel)}`,
    );
  }

  for (const good of [
    undefined,
    'F:\\渗透',
    'F:/渗透',
    'C:\\Users\\apple\\project',
    '/mnt/f/渗透',
    '/work/project',
    '\\\\wsl.localhost\\Ubuntu-24.04\\home\\xiaobai',
    '//server/share/project',
  ]) {
    assert.doesNotThrow(() => validateRun({ ...baseArgs(), ...(good === undefined ? {} : { cwd: good }) }),
      `expected valid cwd ${JSON.stringify(good)}`);
  }
});

test('codex_run rejects quoted or relative cwd before invoking runner start', async (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-cwd-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const tools = new Map();
  let startCalls = 0;
  const ctx = {
    tools: { register: (d) => { tools.set(d.name, d); return () => tools.delete(d.name); }, guard: () => () => {} },
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => d?.(); },
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: () => undefined,
  };
  apply(ctx, { stateDir, workspaces: ['*'] }, async (_cfg, argv) => {
    if (argv[0] === 'start') startCalls += 1;
    return { total: 0, next_offset: null, jobs: [] };
  });

  await assert.rejects(
    tools.get('codex_run').execute({ ...baseArgs(), cwd: '"F:\\\\渗透"' }, { agent: { id: 'session-cwd', session: { header: { cwd: 'F:\\渗透' } } } }),
    /cwd 不能包含首尾空白、引号或控制字符/,
  );
  await assert.rejects(
    tools.get('codex_run').execute({ ...baseArgs(), cwd: 'ubuntu-fofa-deploy-20261222' }, { agent: { id: 'session-cwd', session: { header: { cwd: 'F:\\渗透' } } } }),
    /cwd 必须是完整绝对路径/,
  );
  assert.equal(startCalls, 0, 'malformed cwd must be rejected before starting any runner job');
});
