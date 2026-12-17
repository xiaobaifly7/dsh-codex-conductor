import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createAutoResolveStore, canonicalIntentId, AUTO_RESOLVE_MAX_ATTEMPTS, AUTO_RESOLVE_INTENT_MAX_ATTEMPTS } from './intent.mjs';
import { lastSuccessor } from './handover.mjs';
import { sendSessionMessage } from './resume.mjs';

const repo = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(repo, 'index.mjs'), 'utf8');
const tmp = fs.mkdtempSync(path.join(tmpdir(), 'conductor-a2-268-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const section = (start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `Missing source boundaries: ${start} / ${end}`);
  return source.slice(from, to);
};
const state = label => fs.mkdtempSync(path.join(tmp, `${label}-`));
const aliases = { successor: () => undefined, predecessors: () => [] };
const entry = { repo: path.join(tmp, 'repo'), branch: 'conv-A', base_branch: 'main', path: path.join(tmp, 'worktree'), status: 'open' };
const input = { owner: 'A', entry, cid: 'I1', intentId: 'I1', intentBranch: 'conv-A-I1', targetBranch: 'main', files: ['file.js'], conflictKey: 'conflict-1' };

function autoContext(overrides = {}) {
  const context = vm.createContext({
    cfg: { ownerDecisions: 'owner' },
    mergeAcceptance: '核验通过',
    intentStore: { resolve: () => ({ intents: [{ id: 'I1', tag: 'test' }] }) },
    autoResolveStore: createAutoResolveStore(state('store')),
    mergeHealthStore: { recordIntentMerge() {} }, aliases, lastSuccessor,
    sanitizeAutoResolveConflictFiles: x => x, autoResolveConflictKey: () => input.conflictKey,
    AUTO_RESOLVE_MAX_ATTEMPTS, AUTO_RESOLVE_INTENT_MAX_ATTEMPTS,
    ctx: { get: name => name === 'agents' ? new Map([['A', { id: 'A' }]]) : undefined,
      logger: { warn() {} } }, automaticJobAllowed: () => true,
    gitRun: async () => ({ code: 0, stdout: 'abc123' }), resolveConflictingCounterpartIntents: async () => [],
    buildAutoResolvePrompt: () => ({ task: 'resolve conflict', acceptance: ['both changes retained'], quotes: [], ownQuotes: [], counterpartQuoteGroups: [], conflictingJobGroups: [] }),
    checkAutoResolveM2: () => [], unknownState: () => false, errorText: e => e.message ?? String(e),
    dispatch: async () => { throw new Error('Unexpected dispatch'); },
    isDeliveredToConflictOwner: () => false,
    ...overrides,
  });
  vm.runInContext(section('  const isExecutionOwner =', '  // 直接执行模式'), context);
  return context;
}
const loadAttempt = context => vm.runInContext(section('  async function _attemptAutoResolveConflictUnlocked(', '  async function attemptAutoResolveConflict('), context);

function loadNotify(directory, overrides = {}) {
  const names = source.match(/import fs, \{([^}]+)\} from 'node:fs'/)[1].split(',').map(s => s.trim());
  const context = vm.createContext({
    ...Object.fromEntries(names.map(name => [name, fs[name]])), fs, path, randomUUID,
    aliases, lastSuccessor, stateDirectory: directory,
    ctx: { get: () => undefined, logger: { warn() {} } }, errorText: e => e.message,
    ...overrides,
  });
  return vm.runInContext(`(${section('  async function notifyPlannerAutoResolveBlocked(', '  const isDeliveredToConflictOwner =')})`, context);
}

for (const ownerDecisions of ['owner', 'planner']) {
test(`F8: ${ownerDecisions} inline invalid-report settlement releases locks and exhausts retries`, { timeout: 3000 }, async () => {
  const slot = { ...entry, slot_id: 'slot-1', owner: 'token-1', status: 'in_use', conv_branch: entry.branch, intent_id: 'I1', intent_branch: input.intentBranch };
  let dispatches = 0;
  let notices = 0;
  const context = autoContext({
    disposed: false, cfg: { worktree: { perJob: true }, ownerDecisions }, canonicalIntentId, realPathKey: x => x,
    isAutoResolveJob: () => true, openWorktrees: () => [{ entry }], sameRealPath: (a, b) => a === b,
    withinReal: () => false, intentBranchName: () => input.intentBranch,
    jobWorktreesFile: 'fixture-registry', settlingJobWorktrees: new Map(), isStartOutcomeUnknown: () => false,
    findSlotByOwner: () => slot, findSlotByJob: () => slot, repoJobSlots: () => [slot],
    withRepoLock: async (_repo, cb) => cb(), resolveSlotIntentTarget: () => ({ intentId: 'I1', intentBranch: input.intentBranch }),
    hasValidAutoResolveReport: () => false, recycleSlotWorktree: async () => ({ status: 'idle' }),
    saveJobSlot: value => Object.assign(slot, value), IDLE_SLOT_RESET_FIELDS: { owner: null, job_id: null },
    notifyPlannerAutoResolveExhausted: async () => { notices++; return { delivered: true }; },
    detectAutoResolveContradiction: () => null, directPermitHoldsSlot: () => false,
  });
  vm.runInContext(section('  const inFlightAutoResolves =', '  const NON_WORKING_INTENT_STATES ='), context);
  vm.runInContext(section('  async function _attemptAutoResolveConflictUnlocked(', '  function computeSupersededAutoResolveMap('), context);
  vm.runInContext(section('  const mayDeliver =', '  const slotMergeDeletionOpts ='), context);
  vm.runInContext(section('  async function settleJobWorktree(', '  async function '), context);
  context.dispatch = async (_args, exec, _a, _b, _c, _d, routing, hooks) => {
    const id = `child-${++dispatches}`;
    Object.assign(slot, { job_id: id, owner: 'token-1', status: 'in_use' });
    const child = { job_id: id, status: 'completed', report_status: 'invalid', context: { owner: 'A', routing: {
      ...routing, worktree_repo: entry.repo, worktree_conv_branch: entry.branch, worktree_job_id: 'token-1',
    } } };
    hooks.onStarted(child);
    await context.settleJobWorktree(child, exec, { fromReconcile: true, deliveredInReceipt: true });
    return child;
  };
  let timer;
  const result = await Promise.race([
    context.attemptAutoResolveConflict({ ...input, ...(ownerDecisions === 'planner' ? { plannerDecision: { decision: 'keep both', reason: 'preserve requirements' } } : {}) }),
    new Promise(resolve => { timer = setTimeout(() => resolve('deadlocked'), 500); }),
  ]);
  clearTimeout(timer);
  assert.notEqual(result, 'deadlocked', 'dispatch must not await its own failure transition');
  // Deferred retry callbacks must finish, not merely unblock the first dispatch.
  for (let i = 0; i < 100 && !notices; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(dispatches, AUTO_RESOLVE_MAX_ATTEMPTS);
  assert.equal(notices, 1);
  assert.equal(context.autoResolveStore.getConflict(entry.repo, entry.branch, 'I1', input.conflictKey).status, 'exhausted');
  assert.equal(vm.runInContext('inFlightAutoResolves.size', context), 0);
  assert.equal(context.settlingJobWorktrees.size, 0);
  assert.equal(slot.status, 'idle');
});

}

test('F8: independent failure callbacks stay serialized and ignore superseded jobs', async () => {
  const context = autoContext({
    disposed: false, canonicalIntentId, realPathKey: x => x, isAutoResolveJob: () => true,
    openWorktrees: () => [{ entry }], sameRealPath: (a, b) => a === b, intentBranchName: () => input.intentBranch,
    detectAutoResolveContradiction: () => null, directPermitHoldsSlot: () => false,
  });
  vm.runInContext(section('  const inFlightAutoResolves =', '  const NON_WORKING_INTENT_STATES ='), context);
  vm.runInContext(section('  async function onAutoResolveJobFailed(', '  function computeSupersededAutoResolveMap('), context);
  context.autoResolveStore.beginAttempt({ ...recordInput, jobId: 'old-job' });
  let release;
  context.gate = new Promise(resolve => { release = resolve; });
  vm.runInContext('inFlightAutoResolves.set(`${realPathKey(entry.repo)}::${entry.branch}::I1`, gate)', Object.assign(context, { entry }));
  let retries = 0;
  context._attemptAutoResolveConflictUnlocked = async () => {
    retries++;
    context.autoResolveStore.beginAttempt({ ...recordInput, jobId: 'new-job' });
    return { status: 'dispatched' };
  };
  const child = { job_id: 'old-job', context: { routing: { intent_id: 'I1', auto_resolve_conflict_key: input.conflictKey, worktree_repo: entry.repo } } };
  const first = context.onAutoResolveJobFailed('A', child);
  const second = context.onAutoResolveJobFailed('A', child);
  await Promise.resolve();
  assert.equal(retries, 0);
  vm.runInContext('inFlightAutoResolves.clear()', context);
  release();
  await Promise.all([first, second]);
  assert.equal(retries, 1);
  assert.equal(conflictRecord(context).active_job_id, 'new-job');
});

test('F1: notification fallback queues a request without orphaned temporary files', async () => {
  const directory = state('notify');
  const result = await loadNotify(directory)({ owner: 'A', message: 'waiting for user' });
  assert.equal(result.delivered, true);
  assert.equal(result.via, 'send-request');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'send-request.json'), 'utf8')),
    { sessionId: 'A', message: 'waiting for user', whenRunning: 'queue' });
  assert.deepEqual(fs.readdirSync(directory), ['send-request.json']);
});

test('F1: fallback write failure returns unavailable and cleans temporary files', async () => {
  const directory = state('notify-fail');
  const failingFs = { ...fs, renameSync() { throw new Error('rename denied'); } };
  const notify = loadNotify(directory, { fs: failingFs, renameSync: failingFs.renameSync });
  const result = await notify({ owner: 'A', message: 'waiting for user' });
  assert.equal(result.delivered, false);
  assert.equal(result.via, 'unavailable');
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('F1: every bare fs Sync call in packaged mjs sources has a named fs import', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  const names = Object.keys(fs).filter(name => name.endsWith('Sync') && typeof fs[name] === 'function');
  const calls = new RegExp(`(?<![\\w.$])(${names.join('|')})\\s*\\(`, 'g');
  const violations = [];
  for (const file of manifest.files.filter(file => file.endsWith('.mjs'))) {
    const text = fs.readFileSync(path.join(repo, file), 'utf8');
    const imports = new Set([...text.matchAll(/import\s+(?:[\w$]+\s*,\s*)?\{([^}]+)\}\s+from\s+['"](?:node:)?fs['"]/g)]
      .flatMap(match => match[1].split(',').map(specifier => specifier.trim().split(/\s+as\s+/).at(-1))));
    for (const match of text.matchAll(calls)) {
      if (!imports.has(match[1])) violations.push(`${file}:${text.slice(0, match.index).split('\n').length}: ${match[1]}`);
    }
  }
  assert.deepEqual(violations, [], 'Add the matching named node:fs import, use fs.method(), or give a raw-fs wrapper its own non-fs name.');
});

function notificationContext(directory, ownerDecisions = 'owner') {
  const context = autoContext({
    cfg: { ownerDecisions },
    notifyPlannerAutoResolveBlocked: loadNotify(directory),
    hasQuoteSnapshotChanged: () => false,
    contradictionReasonFor: () => 'auto_resolve_contradictory_intents',
    contradictionLabelFor: () => 'contradictory intents',
  });
  loadAttempt(context);
  vm.runInContext(section('  async function recordAutoResolveContradiction(', '  async function notifyPlannerAutoResolveBlocked('), context);
  vm.runInContext(section('  async function notifyPlannerAutoResolveExhausted(', '  async function _attemptAutoResolveConflictUnlocked('), context);
  return context;
}
const recordInput = { ...input, sessionId: 'A', repo: entry.repo, convBranch: entry.branch, failureReason: 'failed', cleanFiles: input.files };
const conflictRecord = context => context.autoResolveStore.getConflict(entry.repo, entry.branch, 'I1', input.conflictKey);

test('271 S2: exhausted notice stays pending after user stop', async () => {
  const directory = state('stopped');
  const context = notificationContext(directory);
  context.autoResolveStore.markExhausted(recordInput);
  context.automaticJobAllowed = () => false;
  await context._attemptAutoResolveConflictUnlocked(input);
  context.automaticJobAllowed = () => true;
  context.notifyPlannerAutoResolveBlocked = loadNotify(directory, {
    ctx: { get: () => ({ resolveAgent() {} }) },
    sendSessionMessage: async () => { context.automaticJobAllowed = () => false; return { status: 'busy' }; },
  });
  await context._attemptAutoResolveConflictUnlocked(input);
  assert.equal(conflictRecord(context).notified_at, null);
  assert.equal(fs.existsSync(path.join(directory, 'send-request.json')), false);
});

test('271: stop while loading the recipient cancels direct and queued notices', async () => {
  const directory = state('stopped-direct');
  const context = notificationContext(directory);
  let sent = false;
  const agent = { id: 'A', followup() { sent = true; } };
  const services = {
    agents: new Map([['A', agent]]),
    sessionController: { resolveAgent: async () => ({ agent }) },
    sessionQuery: { readSession: async () => { context.automaticJobAllowed = () => false; return { events: [] }; } },
  };
  context.notifyPlannerAutoResolveBlocked = loadNotify(directory, { ctx: { get: key => services[key] }, sendSessionMessage });
  context.autoResolveStore.markExhausted(recordInput);
  await context._attemptAutoResolveConflictUnlocked(input);
  assert.equal(sent, false);
  assert.equal(conflictRecord(context).notified_at, null);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('271: user stop suppresses a contradiction notice', async () => {
  const directory = state('stopped-contradiction');
  const context = notificationContext(directory);
  context.automaticJobAllowed = () => false;
  await context.recordAutoResolveContradiction(recordInput);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('271: auto-resolve keeps the stop guard through dispatch', async () => {
  const context = notificationContext(state('dispatch-stop'));
  context.dispatchingAutoResolveJobs = new Set();
  const prevAttemptJob = { started_at: 123 };
  let source;
  context.dispatch = async (...args) => {
    source = args.at(-1).automaticSource;
    throw Object.assign(new Error('stopped'), { code: 'USER_STOPPED' });
  };
  const result = await context._attemptAutoResolveConflictUnlocked({ ...input, prevAttemptJob });
  assert.equal(source, prevAttemptJob);
  assert.equal(result.status, 'user_stopped');
});

test('F2: exhausted notice retries after a busy channel without redispatch', async () => {
  const directory = state('exhausted');
  const pending = path.join(directory, 'send-request.json');
  fs.writeFileSync(pending, '{"sessionId":"OTHER","message":"pending"}');
  const context = notificationContext(directory);
  context.autoResolveStore.markExhausted(recordInput);
  const result = await context._attemptAutoResolveConflictUnlocked(input);
  assert.equal(result.status, 'exhausted');
  assert.equal(conflictRecord(context).notified_at, null, 'unsent notice must remain retryable');
  assert.equal(JSON.parse(fs.readFileSync(pending)).sessionId, 'OTHER');
  fs.unlinkSync(pending);
  await context._attemptAutoResolveConflictUnlocked(input);
  assert.ok(conflictRecord(context).notified_at);
  assert.equal(JSON.parse(fs.readFileSync(pending)).sessionId, 'A');
  fs.unlinkSync(pending);
  await context._attemptAutoResolveConflictUnlocked(input);
  assert.equal(fs.existsSync(pending), false, 'successful notice must not be queued twice');
});

for (const ownerDecisions of ['owner', 'planner']) {
test(`F2: ${ownerDecisions} contradictory notice retries with unchanged quotes without redispatch`, async () => {
  const directory = state('contradictory');
  const pending = path.join(directory, 'send-request.json');
  fs.writeFileSync(pending, '{"sessionId":"OTHER","message":"pending"}');
  const context = notificationContext(directory, ownerDecisions);
  context.autoResolveStore.markContradictory(recordInput);
  await context.recordAutoResolveContradiction(recordInput);
  assert.equal(conflictRecord(context).notified_at, null, 'unsent contradiction notice must remain retryable');
  fs.unlinkSync(pending);
  const result = await context._attemptAutoResolveConflictUnlocked(input);
  assert.equal(result.status, 'contradictory_intents');
  assert.ok(conflictRecord(context).notified_at);
  assert.equal(JSON.parse(fs.readFileSync(pending)).sessionId, 'A');
  fs.unlinkSync(pending);
  await context._attemptAutoResolveConflictUnlocked(input);
  assert.equal(fs.existsSync(pending), false);
});

}

test('F7: thrown cancellation aborts its waiter so later completion stays visible', async () => {
  let waitSignal;
  let complete;
  let consumed = false;
  const bg = { id: 'bg-1', owner: 'A', jobs: { wait: (_id, _ms, _owner, signal) => {
    waitSignal = signal;
    return new Promise(resolve => { complete = () => {
      consumed = !signal.aborted;
      resolve({ status: 'completed' });
    }; });
  } } };
  const cancelSource = section("    name: 'codex_cancel',", '  async function historySelection(');
  const start = cancelSource.indexOf('    async execute(');
  const jobIdError = vm.runInNewContext(`${section('const validJobId =', 'export function apply(')}\njobIdError`);
  const execute = vm.runInNewContext(`({${cancelSource.slice(start, cancelSource.lastIndexOf('  });'))}}).execute`, {
    jobIdError, ensureOwnJob: async () => {}, liveBackground: () => bg, restrictedReads: () => false,
    AbortController, CANCEL_SETTLE_MS: 30_000,
    conductor: { cancel: async () => { throw new Error('bridge disconnected'); } },
  });
  await assert.rejects(execute({ job_id: 'job-1' }, { agent: { id: 'A' } }), /bridge disconnected/);
  assert.equal(waitSignal.aborted, true, 'throwing cancel must abort the pre-registered wait');
  complete();
  await Promise.resolve();
  assert.equal(consumed, false);
});
