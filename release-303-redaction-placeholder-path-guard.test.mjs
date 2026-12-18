import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { validateRun } from './dispatch-validation.mjs';
import { apply } from './index.mjs';

const baseArgs = () => ({
  task: '整理本地浏览器配置并写入完整核查报告',
  acceptance: ['报告落盘并通过脚本校验'],
  write: true,
});

test('0.9.303: validateRun rejects unexpanded redaction placeholders in cwd, scope, writable_roots, and required_writes', () => {
  assert.throws(
    () => validateRun({ ...baseArgs(), scope: ['{{SECRET_ct2x4l2g}}'] }),
    /scope 含有未还原的脱敏占位符（\{\{SECRET_ct2x4l2g\}\}）/,
  );
  assert.throws(
    () => validateRun({ ...baseArgs(), scope: ['tools/{{ACCOUNT_ab12cd34}}/report.md'] }),
    /scope 含有未还原的脱敏占位符（\{\{ACCOUNT_ab12cd34\}\}）/,
  );
  assert.throws(
    () => validateRun({ ...baseArgs(), cwd: 'F:/渗透/{{TOKEN_9f8e7d6c}}' }),
    /cwd 含有未还原的脱敏占位符（\{\{TOKEN_9f8e7d6c\}\}）/,
  );
  assert.throws(
    () => validateRun({ ...baseArgs(), writable_roots: ['{{PASSWORD_1234abcd}}'] }),
    /writable_roots 含有未还原的脱敏占位符（\{\{PASSWORD_1234abcd\}\}）/,
  );
  assert.throws(
    () => validateRun({ ...baseArgs(), required_writes: ['docs/{{API_KEY_deadbeef}}.md'] }),
    /required_writes 含有未还原的脱敏占位符（\{\{API_KEY_deadbeef\}\}）/,
  );

  // Ordinary template paths and placeholders inside task prose remain allowed
  assert.doesNotThrow(() => validateRun({
    ...baseArgs(),
    task: '口令见 {{SECRET_ct2x4l2g}}，将结果写入报告文件',
    scope: ['templates/{{name}}.html', 'docs/{{slug}}/index.md'],
    required_writes: ['templates/{{name}}.html'],
  }));
});

test('0.9.303: codex_run fails fast on redacted scope without starting a runner job', async (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-303-'));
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
  apply(ctx, { stateDir, workspaces: [stateDir] }, async (_cfg, argv) => {
    if (argv[0] === 'start') startCalls += 1;
    return { total: 0, next_offset: null, jobs: [] };
  });

  await assert.rejects(
    tools.get('codex_run').execute({
      ...baseArgs(),
      cwd: stateDir,
      scope: ['{{SECRET_ct2x4l2g}}'],
    }, { agent: { id: 'session-303' } }),
    /scope 含有未还原的脱敏占位符（\{\{SECRET_ct2x4l2g\}\}）/,
  );
  assert.equal(startCalls, 0, 'redacted scope must be rejected before starting any runner job');
});
