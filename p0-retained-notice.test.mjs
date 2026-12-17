import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { nextStep } from './index.mjs';
import { retainedFilesChanged, slotBlockerMessage } from './worktree.mjs';

const source = readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');
const samples = Array.from({ length: 50 }, (_, index) => `outside-${index}.txt`);

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}

function fixture(merged) {
  const slot = { slot_id: 'S1', job_id: 'J1', status: 'in_use', repo: tmpdir(), path: tmpdir(),
    branch: 'job/test', conv_branch: 'conv/test' };
  const settle = vm.runInNewContext([
    section('  const retainedDetailFrom =', '  const slotMergeDeletionOpts ='),
    section('  async function settleJobWorktree(', '  async function '),
    'settleJobWorktree',
  ].join('\n'), {
    jobWorktreesFile: 'fixture', settlingJobWorktrees: new Map(), isStartOutcomeUnknown: () => false, disposed: false,
    findSlotByJob: () => slot, repoJobSlots: () => [slot], withRepoLock: (_repo, run) => run(),
    resolveSlotIntentTarget: () => ({}), isAutoResolveJob: () => false, retainedFilesChanged,
    saveJobSlot: row => Object.assign(slot, row), mergeSlotToTarget: async () => merged,
    reconcileJobSlots: async () => {}, retryBlockedConversationMerges: async () => {}, retryBlockedIntentMerges: async () => {},
    recycleSlotWorktree: () => assert.fail('a delivery gap must retain the original job slot'),
    directPermitHoldsSlot: () => false,
  });
  return { slot, receipt: fields => settle({ job_id: 'J1', status: 'completed', ...fields }, {}, { deliveredInReceipt: true }) };
}

test('45244b delivery gap retains the failed slot and repeats the missing path', async () => {
  const { slot, receipt } = fixture();
  const fields = { status: 'failed', error_kind: 'delivery_gap', needs_manual_review: true,
    worktree_commit_error: '交付缺口，未交付 report.md' };
  const first = await receipt(fields);
  assert.equal(slot.status, 'retained');
  assert.equal(slot.retained_reason, 'commit_error');
  assert.equal(first.skipAutoVerify, true);
  assert.match(first.line, /交付缺口.*report\.md/);
  assert.match((await receipt(fields)).line, /交付缺口.*report\.md/);
});

test('#17 repeated slot blocker keeps reason and total without the recovery instructions', () => {
  const slot = { slot_id: 'S1', status: 'retained', retained_reason: 'dirty', path: tmpdir(),
    retained_detail: { count: 1354, files: samples } };
  const options = { owner: 'owner', repo: tmpdir(), intentId: 'I1', intentBranch: 'intent/test',
    baseBranch: 'main', recent: new Map(), delivered: true };
  assert.match(slotBlockerMessage([slot], options), /codex_run/);
  const repeat = slotBlockerMessage([slot], options);
  assert.match(repeat, /S1.*dirty.*1354 个文件/);
  assert.doesNotMatch(repeat, /outside-|codex_run/);
});

test('#17 dirty reconciliation cannot replace out-of-scope evidence with all changes', () => {
  const dirty = { reason: 'dirty', files: ['inside.txt', ...samples.slice(0, 9)], count: 1355 };
  for (const reason of ['unexpected_changes', 'unexpected_deletions']) {
    const slot = { retained_reason: reason, retained_detail: { count: 1354, files: samples } };
    assert.equal(retainedFilesChanged(slot, dirty), false);
  }
});

test('#17 runner samples and total survive settlement and a second receipt', async () => {
  const { slot, receipt } = fixture();
  const fields = { needs_manual_review: true, manual_review_reason: 'unexpected_changes',
    unexpected_changes: samples, unexpected_changes_total: 1354,
    worktree_commit_error: `unexpected_changes: ${samples.slice(0, 10).join(', ')}` };
  const first = await receipt(fields);
  assert.equal(slot.status, 'retained');
  assert.equal(slot.retained_reason, 'unexpected_changes');
  assert.equal(slot.retained_detail.count, 1354);
  assert.deepEqual([...slot.retained_detail.files], samples);
  assert.deepEqual([...slot.conflict_files], samples);
  assert.match(first.line, /unexpected_changes.*1354/);
  const repeat = await receipt(fields);
  assert.equal(repeat.skipAutoVerify, true);
  assert.match(repeat.line, /unexpected_changes.*1354/);
  assert.doesNotMatch(repeat.line, /outside-|提交已安全保留/);
});

test('#17 manual review guidance keeps totals without echoing long runner lists', () => {
  const value = { job_id: 'J1', status: 'completed', needs_manual_review: true,
    manual_review_reason: 'unexpected_changes', unexpected_changes: samples, unexpected_changes_total: 1354,
    worktree_commit_error: `unexpected_changes: ${samples.slice(0, 10).join(', ')}` };
  const line = nextStep(value);
  assert.match(line, /unexpected_changes.*1354/);
  assert.doesNotMatch(line, /outside-9\.txt/);
  const deletions = nextStep({ job_id: 'J2', status: 'completed', unexpected_deletions: samples });
  assert.match(deletions, /删除.*50/);
  assert.doesNotMatch(deletions, /outside-49\.txt/);
});

test('#17 legacy unexpected deletions keep their reason and count on replay', async () => {
  const { slot, receipt } = fixture();
  const fields = { worktree_commit_error: 'unexpected_deletions', unexpected_deletions: samples };
  await receipt(fields);
  assert.equal(slot.retained_reason, 'unexpected_deletions');
  assert.equal(slot.retained_detail.count, 50);
  const repeat = await receipt(fields);
  assert.match(repeat?.line ?? '', /unexpected_deletions.*50/);
  assert.doesNotMatch(repeat.line, /outside-/);
});

test('#14 blocked job without a reported commit never claims a reused commit', async () => {
  const { slot, receipt } = fixture({ status: 'blocked', reason: 'job_dirty', files: samples.slice(0, 10), count: 1354 });
  slot.commit = 'a'.repeat(40);
  const first = await receipt();
  assert.doesNotMatch(first.line, /提交已.*保留/);
  assert.match(first.line, /job_dirty.*1354.*工作区/);
  const repeat = await receipt();
  assert.match(repeat.line, /job_dirty.*1354/);
  assert.doesNotMatch(repeat.line, /outside-|提交已.*保留/);
});

test('#17 repeated merge block drops the list and refreshes it if the count changes', async () => {
  const merged = { status: 'blocked', reason: 'unexpected_changes', files: samples, count: 1354 };
  const { receipt } = fixture(merged);
  const fields = { worktree_commit: 'b'.repeat(40) };
  const first = await receipt(fields);
  assert.match(first.line, /outside-0\.txt/);
  assert.match(first.line, /提交已.*保留/);
  const repeat = await receipt(fields);
  assert.match(repeat.line, /unexpected_changes.*1354/);
  assert.doesNotMatch(repeat.line, /outside-/);
  merged.count = 1353;
  const changed = await receipt(fields);
  assert.match(changed.line, /1353/);
  assert.match(changed.line, /outside-0\.txt/);
});
