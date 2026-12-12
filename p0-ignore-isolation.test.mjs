import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeJobToConv, mergeJobToIntent, recycleJobWorktree, slotState, syncIgnored } from './worktree.mjs';

const git = (dir, ...args) => execFileSync(process.platform === 'win32' ? 'git.exe' : 'git',
  ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
const read = file => readFileSync(file, 'utf8');
function put(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function fixture(context) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'p0-ignore-')));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const slot = path.join(base, 'slot');
  put(repo, '.gitignore', '*.tmp\ndata/\nnode_modules/\n');
  put(repo, 'src/tracked.txt', 'tracked');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.gitignore', 'src/tracked.txt');
  git(repo, 'commit', '-qm', 'fixture');
  git(repo, 'worktree', 'add', '-q', '--detach', slot);
  return { base, repo, slot };
}

test('P0 #10 scoped edits and new files never reach the originals through syncIgnored', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, '旧稿.tmp', 'original');
  const other = put(repo, '范围外.tmp', 'outside');
  const synced = await syncIgnored(repo, slot, [], { scope: ['旧稿.tmp', '新稿.tmp'] });
  assert.equal(read(path.join(slot, '旧稿.tmp')), 'original');
  put(slot, '旧稿.tmp', 'edit');
  put(slot, '新稿.tmp', 'new');
  put(slot, '范围外.tmp', 'outside edit');
  assert.deepEqual([read(original), read(other), existsSync(path.join(repo, '新稿.tmp'))], ['original', 'outside', false]);
  assert.deepEqual(synced.copyPaths, ['旧稿.tmp']);
  assert.equal(synced.hardlinks, 0);
});

test('P0 #10 a cold slot does not expose ignored material without requested inputs', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, '旧稿.tmp', 'original');
  put(repo, 'node_modules/dep/index.js', 'dependency');
  put(repo, 'data/deep/item.txt', 'ignored');
  const synced = await syncIgnored(repo, slot);
  put(slot, '旧稿.tmp', 'write');
  assert.equal(read(original), 'original');
  assert.equal(existsSync(path.join(slot, 'node_modules')), false);
  assert.equal(existsSync(path.join(slot, 'data')), false);
  assert.deepEqual([synced.links, synced.copyPaths], [[], []]);
});

test('P0 #10 legacy hardlinks are detached even outside scope and local output stays local', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, 'src/旧稿.tmp', 'original');
  const other = put(repo, 'other.tmp', 'other');
  linkSync(original, path.join(slot, 'src/旧稿.tmp'));
  linkSync(other, path.join(slot, 'other.tmp'));
  put(slot, 'src/result.tmp', 'previous job');
  const synced = await syncIgnored(repo, slot, [], { cwd: path.join(slot, 'src'), scope: ['旧稿.tmp'] });
  assert.equal(read(path.join(slot, 'src/旧稿.tmp')), 'original');
  put(slot, 'src/旧稿.tmp', 'edit');
  put(slot, 'other.tmp', 'outside');
  assert.deepEqual([read(original), read(other)], ['original', 'other']);
  assert.equal(read(path.join(slot, 'src/result.tmp')), 'previous job');
  assert.deepEqual(synced.copyPaths, ['src/旧稿.tmp']);
  assert.deepEqual(synced.copyBaselines, {});
});

test('P0 #10 old junctions from both records are detached and only requested leaves are copied', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, 'data/输入.txt', 'input');
  put(repo, 'data/private.txt', 'unrequested');
  put(repo, 'node_modules/package/wanted.js', 'dependency');
  for (let index = 0; index < 128; index++) put(repo, `node_modules/unused/${index}.js`, 'unused');
  for (const dir of ['data', 'node_modules']) symlinkSync(path.join(repo, dir), path.join(slot, dir), 'junction');
  const exclude = path.join(git(slot, 'rev-parse', '--absolute-git-dir'), 'conversation-links.exclude');
  writeFileSync(exclude, '/node_modules\n');
  const synced = await syncIgnored(repo, slot, ['data'], {
    scope: ['data/'], inputPaths: [path.join(repo, 'data/输入.txt'), 'node_modules/package/wanted.js'],
  });
  assert.equal(read(path.join(slot, 'data/输入.txt')), 'input');
  put(slot, 'data/输入.txt', 'edit');
  put(slot, 'data/out.txt', 'result');
  assert.deepEqual([read(original), existsSync(path.join(repo, 'data/out.txt'))], ['input', false]);
  assert.equal(read(path.join(slot, 'node_modules/package/wanted.js')), 'dependency');
  assert.equal(existsSync(path.join(slot, 'node_modules/unused')), false);
  assert.equal(existsSync(path.join(slot, 'data/private.txt')), false);
  assert.deepEqual([synced.links, read(exclude)], [[], '']);
  assert.deepEqual(synced.copyPaths, ['data/输入.txt', 'node_modules/package/wanted.js']);
});

test('P0 #10 repeat sync preserves edits, prior copy identity and unrelated slot files', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, 'input.tmp', 'initial');
  put(repo, 'conflict.tmp', 'home');
  put(slot, 'conflict.tmp', 'local');
  const first = await syncIgnored(repo, slot, [], { inputPaths: ['input.tmp'] });
  put(slot, 'input.tmp', 'edited');
  assert.equal(read(original), 'initial');
  unlinkSync(original);
  put(slot, 'new.tmp', 'output');
  put(repo, 'second.tmp', 'second');
  const again = await syncIgnored(repo, slot, first.links, {
    copyPaths: first.copyPaths, inputPaths: ['input.tmp', 'second.tmp', 'conflict.tmp'],
  });
  assert.deepEqual(again.copyPaths, ['input.tmp', 'second.tmp']);
  assert.deepEqual(['input.tmp', 'new.tmp', 'conflict.tmp', 'second.tmp'].map(rel => read(path.join(slot, rel))),
    ['edited', 'output', 'local', 'second']);
  assert.equal(existsSync(original), false);
});

test('P0 #10 an unowned parent junction blocks sync without touching its target or the link', async context => {
  const { base, repo, slot } = fixture(context);
  const elsewhere = path.join(base, 'elsewhere');
  put(elsewhere, 'keep.txt', 'safe');
  put(repo, 'nested/draft.tmp', 'original');
  symlinkSync(elsewhere, path.join(slot, 'nested'), 'junction');
  await assert.rejects(syncIgnored(repo, slot, [], { scope: ['nested/draft.tmp'] }), /nested/);
  assert.equal(existsSync(path.join(elsewhere, 'draft.tmp')), false);
  assert.equal(read(path.join(elsewhere, 'keep.txt')), 'safe');
  assert.ok(lstatSync(path.join(slot, 'nested')).isSymbolicLink());
});

test('P0 #10 an untracked hardlink outside ignore rules cannot be claimed as a legacy link', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, 'src/manual.txt', 'user');
  const manual = path.join(slot, 'src/manual.txt');
  linkSync(original, manual);
  await assert.rejects(syncIgnored(repo, slot), /manual\.txt/);
  await assert.rejects(syncIgnored(repo, slot, [], { inputPaths: ['src/manual.txt'] }), /manual\.txt/);
  assert.equal(lstatSync(manual, { bigint: true }).ino, lstatSync(original, { bigint: true }).ino);
  assert.equal(read(original), 'user');
});

test('redispatch cannot bless a rewritten job-created hardlink', async context => {
  const { repo, slot } = fixture(context);
  const rel = 'src/edit.dat';
  put(repo, 'src/.gitignore', '*.dat\n');
  const home = put(repo, rel, 'old');
  const file = path.join(slot, rel);
  linkSync(home, file);
  writeFileSync(file, 'NEW');
  const job = { repo, slotPath: slot, convBranch: 'main' };
  assert.equal((await recycleJobWorktree(job)).reason, 'dirty');
  await assert.rejects(syncIgnored(repo, slot, [], { inputPaths: [file], scope: ['src'] }), /ignored_link_unverified/);
  assert.equal(read(file), 'NEW');
  assert.equal(lstatSync(file, { bigint: true }).ino, lstatSync(home, { bigint: true }).ino);
  assert.deepEqual((await slotState(repo, slot, job)).dirty_files, [rel]);
});

test('recycle retains an input with only its executable bit changed', async context => {
  const { repo, slot } = fixture(context);
  const rel = 'src/run.tmp';
  const original = put(repo, rel, 'script');
  chmodSync(original, 0o644);
  const synced = await syncIgnored(repo, slot, [], { inputPaths: [rel] });
  const file = path.join(slot, rel);
  chmodSync(file, 0o755);
  if ((lstatSync(original).mode & 0o777) !== 0o644 || (lstatSync(file).mode & 0o777) !== 0o755) {
    return context.skip('filesystem lacks executable bits');
  }
  const result = await recycleJobWorktree({ repo, slotPath: slot, convBranch: 'main', ...synced });
  assert.deepEqual([result.status, result.reason], ['retained', 'dirty']);
  assert.equal(lstatSync(file).mode & 0o777, 0o755);
});

test('Windows mixed-case baseline retains an equal-byte replacement', { skip: process.platform !== 'win32' }, async context => {
  const { repo, slot } = fixture(context);
  const rel = 'src/input.tmp';
  put(repo, rel, 'original');
  const synced = await syncIgnored(repo, slot, [], { inputPaths: ['SRC/input.tmp'] });
  const file = path.join(slot, rel);
  const original = lstatSync(file, { bigint: true });
  renameSync(put(slot, 'replacement', 'original'), file);
  assert.notEqual(lstatSync(file, { bigint: true }).ino, original.ino);
  assert.equal(git(slot, 'ls-files', '--others', '--ignored', '--exclude-standard'), rel);
  const result = await recycleJobWorktree({ repo, slotPath: slot, convBranch: 'main', ...synced });
  assert.deepEqual([result.status, result.reason], ['retained', 'dirty']);
  assert.equal(read(file), 'original');
});

test('a copy receipt without a baseline never authorizes cleanup', async context => {
  const { repo, slot } = fixture(context);
  const rel = 'src/input.tmp';
  put(repo, rel, 'same');
  const file = put(slot, rel, 'same');
  const result = await recycleJobWorktree({ repo, slotPath: slot, convBranch: 'main', copyPaths: [rel] });
  assert.deepEqual([result.status, result.reason], ['retained', 'dirty']);
  assert.equal(read(file), 'same');
});

test('an isolated input visible as untracked only in the job does not block merge or recycle', async context => {
  const { base, repo, slot } = fixture(context);
  const convPath = path.join(base, 'conversation');
  git(repo, 'worktree', 'add', '-q', '-b', 'conv/test', convPath);
  const rel = 'src/本地 input.txt';
  put(repo, 'src/.gitignore', '*.txt\n');
  const original = put(repo, rel, 'input');
  git(slot, 'switch', '-qc', 'job/input');
  const synced = await syncIgnored(repo, slot, [], { inputPaths: [rel] });
  const input = path.join(slot, rel);
  assert.equal(read(input), 'input');
  assert.notEqual(lstatSync(input, { bigint: true }).ino, lstatSync(original, { bigint: true }).ino);
  assert.equal(git(slot, 'ls-files', '-z', '--others', '--exclude-standard'), `${rel}\0`);
  put(slot, 'src/result.md', 'delivered');
  git(slot, 'add', 'src/result.md');
  git(slot, 'commit', '-qm', 'job: report');
  const job = { repo, convBranch: 'conv/test', convPath, jobBranch: 'job/input', jobPath: slot,
    scope: ['src/result.md'], ...synced };
  const merged = await mergeJobToConv(job);
  assert.equal(merged.status, 'merged', JSON.stringify(merged));
  assert.equal(read(path.join(convPath, 'src/result.md')), 'delivered');
  const recycled = await recycleJobWorktree({ ...job, slotPath: slot, preservedUntracked: [rel], remove: true });
  assert.equal(recycled.status, 'removed', JSON.stringify(recycled));
  assert.equal(read(original), 'input');
});

test('a path-only receipt cannot hide changed or replaced inputs, new files or an unproven hardlink', async context => {
  const { repo, slot } = fixture(context);
  const changed = 'src/changed.txt';
  const replaced = 'src/replaced.txt';
  const legacy = 'src/legacy.txt';
  put(repo, 'src/.gitignore', '*.txt\n');
  for (const rel of [changed, replaced, legacy]) put(repo, rel, 'old');
  git(slot, 'switch', '-qc', 'job/input');
  git(repo, 'branch', 'intent/test/I1');
  const synced = await syncIgnored(repo, slot, [], { inputPaths: [changed, replaced] });
  put(slot, changed, 'new');
  renameSync(put(slot, 'replacement', 'old'), path.join(slot, replaced));
  linkSync(path.join(repo, legacy), path.join(slot, legacy));
  const added = 'src/added.md';
  put(slot, added, 'unique');
  const job = { repo, convBranch: 'main', jobBranch: 'job/input', jobPath: slot,
    preservedUntracked: [changed, replaced, legacy], ...synced };
  const expected = [added, changed, legacy, replaced];
  const merged = await mergeJobToIntent({ ...job, intentBranch: 'intent/test/I1' });
  assert.equal(merged.reason, 'job_dirty');
  assert.deepEqual(merged.files, expected);
  assert.deepEqual((await slotState(repo, slot, job)).dirty_files, expected);
  assert.equal((await recycleJobWorktree({ ...job, slotPath: slot, remove: true })).reason, 'dirty');
  await assert.rejects(syncIgnored(repo, slot, [], synced), /legacy\.txt/);
  await assert.rejects(syncIgnored(repo, slot, [], { ...synced, scope: [legacy] }), /legacy\.txt/);
  unlinkSync(path.join(slot, legacy));
  linkSync(path.join(repo, changed), path.join(slot, legacy));
  await assert.rejects(syncIgnored(repo, slot, [], { ...synced, inputPaths: [legacy] }), /legacy\.txt/);
  assert.equal(read(path.join(slot, legacy)), 'old');
  renameSync(put(slot, 'replacement', 'old'), path.join(slot, legacy));
  assert.deepEqual((await slotState(repo, slot, job)).dirty_files, expected);
  assert.equal(read(path.join(slot, changed)), 'new');
  assert.equal(read(path.join(repo, changed)), 'old');
});

test('P0 #10 stale metadata cannot authorize detaching a tracked link', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, 'data/keep.txt', 'user');
  const target = path.join(slot, 'data');
  symlinkSync(path.join(repo, 'data'), target, 'junction');
  const blob = git(slot, 'hash-object', '-w', 'src/tracked.txt');
  git(slot, 'update-index', '--add', '--cacheinfo', `120000,${blob},data`);
  git(slot, 'commit', '-qm', 'tracked link');
  await assert.rejects(syncIgnored(repo, slot, ['data'], { logger: { warn() {} } }), /data/);
  assert.ok(lstatSync(target).isSymbolicLink());
  assert.equal(read(original), 'user');
});

test('P0 #10 a new scoped file in an existing ignored directory is delivered only at recycle', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, 'data/keep.txt', 'keep');
  const input = put(repo, 'input.tmp', 'input');
  const scope = ['data/report.txt'];
  const synced = await syncIgnored(repo, slot, [], { inputPaths: ['input.tmp'], scope });
  assert.equal(read(path.join(slot, 'input.tmp')), 'input');
  writeFileSync(path.join(slot, 'data/report.txt'), 'report');
  assert.equal(existsSync(path.join(repo, 'data/report.txt')), false);
  const result = await recycleJobWorktree({
    repo, slotPath: slot, convBranch: 'main', cwd: slot, scope, deliveryPaths: scope, ...synced, remove: true,
  });
  assert.deepEqual([result.status, result.moved_back], ['removed', 1]);
  assert.deepEqual([read(input), read(original), read(path.join(repo, 'data/report.txt'))], ['input', 'keep', 'report']);
});

test('P0 #10 a reported out-of-scope file stays in the slot without creating a home file', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, 'data/keep.txt', 'keep');
  const scope = ['data/report.txt'];
  const synced = await syncIgnored(repo, slot, [], { inputPaths: ['data/keep.txt'], scope });
  const outside = put(slot, 'data/outside.txt', 'outside');
  const result = await recycleJobWorktree({
    repo, slotPath: slot, convBranch: 'main', cwd: slot, scope, deliveryPaths: ['data/outside.txt'], ...synced, remove: true,
  });
  assert.equal(existsSync(path.join(repo, 'data/outside.txt')), false);
  assert.equal(result.status, 'retained');
  assert.deepEqual([read(original), read(outside)], ['keep', 'outside']);
});

test('P0 #10 an ignored working directory remains private when scope only names a sibling', async context => {
  const { repo, slot } = fixture(context);
  const original = put(repo, 'data/own/keep.txt', 'private');
  const cwd = path.join(slot, 'data/own');
  const synced = await syncIgnored(repo, slot, [], { cwd, scope: ['../other/report.txt'] });
  writeFileSync(path.join(cwd, 'keep.txt'), 'edit');
  assert.equal(read(original), 'private');
  assert.deepEqual(synced.copyPaths, []);
});
