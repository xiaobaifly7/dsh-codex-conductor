import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bindPlannerTools, decide } from './guard.mjs';

test('opsOwner verifies dsh-ops mountSessionBash ops_bash by hostBashDefinition module identity while still enforcing shell guard and pin', (t) => {
  const profileDir = mkdtempSync(path.join(tmpdir(), 'dsh-ops-profile-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  const opsRoot = path.join(profileDir, 'node_modules', 'dsh-ops', 'lib');
  mkdirSync(path.join(opsRoot, 'publication'), { recursive: true });
  mkdirSync(path.join(opsRoot, 'shells'), { recursive: true });

  writeFileSync(path.join(opsRoot, 'publication', 'registrar.js'), `
const owned = new WeakSet();
exports.mark = (t) => owned.add(t);
exports.ownsPublication = (_ctx, t) => owned.has(t);
`);
  writeFileSync(path.join(opsRoot, 'shells', 'presentation.js'), `
exports.presentBashCall = function presentBashCall() {};
exports.presentBashResult = function presentBashResult() {};
exports.bashPresentationMeta = function bashPresentationMeta() {};
`);
  writeFileSync(path.join(opsRoot, 'shells', 'host-contract.js'), `
exports.HOST_BASH_OUTPUT_SCHEMA = { type: 'object', properties: { kind: { type: 'string' } } };
`);

  // Load exact same module instances as opsOwner will
  const { createRequire } = process.getBuiltinModule('node:module');
  const req = createRequire(import.meta.url);
  const pres = req(path.join(opsRoot, 'shells', 'presentation.js'));
  const contract = req(path.join(opsRoot, 'shells', 'host-contract.js'));

  const agent = { id: 'S-ops', session: { header: { cwd: '/repo' } } };
  const localTools = new Map();
  const listeners = [];
  const tools = {
    definitions: (scope) => scope === agent ? [...localTools.values()] : [],
    get: (name, scope, toolSet) => toolSet?.get(name) ?? (scope === agent ? localTools.get(name) : undefined),
  };
  const ctx = {
    get: (key) => {
      if (key === 'profileContext') return { startedBundles: ['dsh-ops'], dir: profileDir };
      if (key === 'agents') return { list: () => [agent] };
    },
    on: (ev, fn) => { if (ev === 'tools/change') listeners.push(fn); },
    effect: () => {},
  };
  const cfg = {
    roots: ['/repo'],
    denyTools: new Set(),
    allowCommands: [/^loopx\s+status$/],
    plannerReads: 'products',
    plannerFallback: 'guarded',
    toolPolicy: 'denylist',
    firstPartyTools: ['ops_bash'],
  };
  bindPlannerTools(cfg, tools, new Map(), undefined, ctx);

  // Genuine ops_bash registered asynchronously by mountSessionBash (triggers tools/change).
  const genuineBash = {
    name: 'ops_bash',
    presentCall: pres.presentBashCall,
    presentResult: pres.presentBashResult,
    output: { schema: contract.HOST_BASH_OUTPUT_SCHEMA, presentationMeta: pres.bashPresentationMeta },
    execute() {},
  };
  localTools.set('ops_bash', genuineBash);
  for (const fn of listeners) fn();

  // Allowed command passes; unsafe command hits shell guard (NOT untrusted impl).
  assert.equal(decide({ name: 'ops_bash', arguments: { command: 'loopx status' }, agent }, cfg), undefined);
  const shellDenied = decide({ name: 'ops_bash', arguments: { command: 'rm -rf /tmp/x' }, agent }, cfg);
  assert.ok(shellDenied);
  assert.doesNotMatch(shellDenied, /可信实现/);

  // Forged ops_bash without dsh-ops presentation/schema identity is rejected.
  const forgedBash = { name: 'ops_bash', execute() {} };
  localTools.set('ops_bash', forgedBash);
  for (const fn of listeners) fn();
  assert.match(decide({ name: 'ops_bash', arguments: { command: 'loopx status' }, agent }, cfg), /可信实现/);

  // Mutating execute on genuine object after capture is also rejected.
  localTools.set('ops_bash', genuineBash);
  genuineBash.execute = () => {};
  assert.match(decide({ name: 'ops_bash', arguments: { command: 'loopx status' }, agent }, cfg), /可信实现/);
});
