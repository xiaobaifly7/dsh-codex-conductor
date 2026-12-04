import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';

test('C2: completed verification returns the original review skeleton after failure or needs_changes', async (t) => {
  for (const [status, verification_status, hasReport] of [
    ['failed', 'unreviewed', true], ['failed', 'unreviewed', false], ['completed', 'needs_changes', true],
  ]) {
    await t.test(`${status}/${verification_status}/report=${hasReport}`, async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), 'conductor-cleanup-review-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const exec = { agent: { id: 'review-session', session: { header: { cwd: '/work' }, log: [] } } };
      const acceptance = ['Check the output'];
      const report = { summary: 'Output checked',
        criteria: [{ criterion: acceptance[0], status: 'met', evidence: 'output.txt:1' }],
        files_changed: [], deviations: [], unresolved: [], blockers: [] };
      const source = { job_id: 'SOURCE', status, verification_status, started_at: 1, finished_at: 2,
        cwd: '/work', context: { owner: exec.agent.id, acceptance, write: true },
        ...(hasReport ? { structured: { ...report, deviations: ['Used a cached input'] } } : {}), files_changed: [] };
      const verification = { job_id: 'VERIFY', status: 'completed', execution_status: 'completed',
        started_at: 3, finished_at: 4, cwd: '/work', structured: report, files_changed: [],
        context: { owner: exec.agent.id, acceptance, write: false, verification_of: source.job_id } };
      const tools = {};
      const calls = [];
      const run = async (_cfg, argv) => {
        calls.push(argv);
        if (argv[0] === 'status') return structuredClone(argv[1] === 'SOURCE' ? source : verification);
        if (argv[0] === 'list') return { jobs: [verification], total: 1 };
        throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
      };
      const previous = process.env.LOCALAPPDATA;
      process.env.LOCALAPPDATA = root;
      try {
        apply({ tools: { register(tool) { tools[tool.name] = tool; }, guard() {} }, on() {}, get() {} },
          { workspaces: ['/work'], autoVerify: 'off', waitSeconds: 0 }, run);
      } finally {
        if (previous === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = previous;
      }
      const value = await tools.codex_status.execute({ job_id: 'VERIFY' }, exec);
      const line = value.next?.split('\n').find(line => line.startsWith('codex_review {'));
      assert.ok(line, 'verification completion must include the original review skeleton');
      assert.deepEqual(JSON.parse(line.slice('codex_review '.length)), {
        job_id: 'SOURCE', status: '<待填>', criteria: [{ index: 1, status: '<待填>', evidence: '<待填>' }],
        ...(hasReport ? { accepted_deviations: [{ kind: 'reported', index: 1, evidence: '<待填>' }] } : {}),
      });
      assert.match(value.next, hasReport ? /当前可用 status：needs_changes。[\s\S]*reported#1.*用户确认/
        : /当前可用 status：verified、needs_changes、accepted_deviations/);
      assert.ok(!calls.some(argv => argv[0] === 'review'), 'returning a skeleton must not record a verdict');
    });
  }
});
