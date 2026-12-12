import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeWorktree, recycleJobWorktree, skipIgnoredPath, syncIgnored } from './worktree.mjs';

function fixture(context) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'conductor-recycle-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const slotPath = path.join(root, 'slot');
  const jobBranch = 'job/recycle';
  mkdirSync(repo);
  const git = (args, input) => execFileSync(process.platform === 'win32' ? 'git.exe' : 'git',
    ['-C', repo, ...args], { input, encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['fast-import', '--quiet'], [
    'commit refs/heads/main', 'committer Test <test@example.org> 1700000000 +0000', 'data 4', 'base',
    'M 100644 inline .gitignore', 'data 14', 'ignored/', '*.bin',
    'M 100644 inline tracked.txt', 'data 4', 'base', '', 'done', '',
  ].join('\n'));
  git(['read-tree', '--reset', '-u', 'HEAD']);
  git(['worktree', 'add', '-q', '-b', jobBranch, slotPath, 'main']);
  const cwd = path.join(slotPath, 'src');
  mkdirSync(cwd);
  const write = (rel, value, base = slotPath) => {
    const file = path.join(base, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, value);
    return file;
  };
  const recycle = options => recycleJobWorktree({
    repo, slotPath, jobBranch, convPath: repo, convBranch: 'main', cwd, scope: ['ignored'], deliveryPaths: [],
    ...options,
  });
  const close = options => closeWorktree({ repo, path: slotPath, branch: jobBranch, base_branch: 'main', ...options });
  return { repo, slotPath, cwd, write, recycle, close, head: git(['rev-parse', 'HEAD']) };
}

test('ignored paths match the original keep and cleanup decisions at exact directory boundaries', () => {
  const linked = new Set(['a/b', 'Case', 'x\\y', 'file.bin']);
  const paths = [
    '', '/', '/a/b', '//child', 'a', 'a/b', 'a/b/', 'a/b/c/deep.bin', 'a/bc', 'a/bc/d', 'a/b\\c', 'a\\b/c',
    'Case', 'Case/file', 'case/file', 'x\\y/z', 'x/y/z', 'x\\y\\z', 'file.bin', 'file.bin.old',
    'moved', 'moved/child', 'moved-sibling/file', 'nested/dir', 'nested/dir/file',
  ];
  for (const added of [[], ['moved', 'nested/dir'], [''], ['/']]) {
    const skip = new Set([...linked, ...added]);
    const oldSkip = rel => linked.has(rel) || [...skip].some(dir => rel.startsWith(`${dir}/`));
    assert.deepEqual(paths.filter(rel => skipIgnoredPath(rel, linked, skip)), paths.filter(oldSkip));
    assert.deepEqual(paths.filter(rel => !skipIgnoredPath(rel, linked, skip)), paths.filter(rel => !oldSkip(rel)));
  }
});

test('ignored file checks yield before a large slot finishes and retain unowned files', async context => {
  const { write, recycle } = fixture(context);
  const files = Array.from({ length: 125 }, (_, index) => write(`src/ignored/entry-${index}.bin`, 'local'));
  let inspected = 0;
  let atCallback;
  const result = await recycle({
    _lstatSync(file, options) {
      const stat = lstatSync(file, options);
      if (++inspected === 1) setImmediate(() => { atCallback = inspected; });
      return stat;
    },
  });
  assert.deepEqual([result.status, result.reason, result.count], ['retained', 'ignored_clash', files.length]);
  assert.ok(atCallback > 0 && atCallback < files.length, `yielded after ${atCallback} of ${files.length}`);
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), 'local');
});

test('an ignored delivery replaced while the scan yields stays in the slot', async context => {
  const { repo, write, recycle } = fixture(context);
  const rel = 'src/ignored/first.bin';
  const first = write(rel, 'report');
  for (let index = 0; index < 110; index++) write(`src/ignored/other-${index}.bin`, 'local');
  const result = await recycle({
    deliveryPaths: [rel],
    _lstatSync(file, options) {
      const stat = lstatSync(file, options);
      if (file === first) setImmediate(() => writeFileSync(first, 'unrelated work'));
      return stat;
    },
  });
  assert.deepEqual([result.status, result.reason], ['retained', 'ignored_clash']);
  assert.equal(existsSync(path.join(repo, rel)), false);
  assert.equal(readFileSync(first, 'utf8'), 'unrelated work');
});

test('#11 collapsed ignored directory keeps out-of-scope siblings', async context => {
  const { repo, write, recycle } = fixture(context);
  const outside = write('src/ignored/other.bin', 'other');
  write('src/ignored/mine.bin', 'mine');
  const result = await recycle({
    scope: ['ignored/mine.bin'], writableRoots: [repo],
    deliveryPaths: ['src/ignored/mine.bin', 'src/ignored/other.bin'], remove: true,
  });
  assert.equal(existsSync(path.join(repo, 'src/ignored/other.bin')), false);
  assert.equal(readFileSync(outside, 'utf8'), 'other');
  assert.equal(result.status, 'retained');
  assert.equal(readFileSync(path.join(repo, 'src/ignored/mine.bin'), 'utf8'), 'mine');
});

test('#11 and #14 authorized ignored output survives an unrelated prior untracked file', async context => {
  const { repo, write, recycle, head } = fixture(context);
  const previous = write('src/previous.txt', 'owner');
  write('src/ignored/mine.bin', 'mine');
  const result = await recycle({
    deliveryPaths: ['src/ignored/mine.bin'], preservedUntracked: ['src/previous.txt'], expectedCommit: head,
  });
  assert.deepEqual([result.status, result.reason], ['retained', 'dirty']);
  assert.equal(readFileSync(previous, 'utf8'), 'owner');
  assert.equal(readFileSync(path.join(repo, 'src/ignored/mine.bin'), 'utf8'), 'mine');
});

test('#11 scope alone cannot claim an ignored file', async context => {
  const { repo, write, recycle } = fixture(context);
  const original = write('src/ignored/previous.bin', 'previous');
  const result = await recycle({ deliveryPaths: ['src/ignored'] });
  assert.equal(existsSync(path.join(repo, 'src/ignored/previous.bin')), false);
  assert.equal(readFileSync(original, 'utf8'), 'previous');
  assert.equal(result.status, 'retained');
});

test('#11 legacy calls without delivery evidence retain ignored files', async context => {
  const { repo, slotPath, write } = fixture(context);
  const original = write('src/ignored/previous.bin', 'previous');
  const result = await recycleJobWorktree({
    repo, slotPath, convPath: repo, convBranch: 'main', jobBranch: 'job/recycle', remove: true,
  });
  assert.equal(existsSync(path.join(repo, 'src/ignored/previous.bin')), false);
  assert.equal(readFileSync(original, 'utf8'), 'previous');
  assert.deepEqual([result.status, result.reason], ['retained', 'ignored_clash']);
});

test('#11 scope does not expand through a live junction', async context => {
  const { repo, cwd, write, recycle } = fixture(context);
  const original = write('src/ignored/other.bin', 'other');
  const alias = path.join(repo, 'alias');
  symlinkSync(path.join(cwd, 'ignored'), alias, 'junction');
  const result = await recycle({ scope: [alias], deliveryPaths: ['src/ignored/other.bin'] });
  assert.equal(existsSync(path.join(repo, 'src/ignored/other.bin')), false);
  assert.equal(readFileSync(original, 'utf8'), 'other');
  assert.equal(result.status, 'retained');
});

test('#11 ignored delivery refuses a junction in the destination', async context => {
  const { repo, slotPath, write, recycle } = fixture(context);
  const original = write('src/ignored/report.bin', 'report');
  const other = path.join(path.dirname(slotPath), 'other');
  mkdirSync(other);
  symlinkSync(other, path.join(repo, 'src'), 'junction');
  const result = await recycle({ deliveryPaths: ['src/ignored/report.bin'] });
  assert.equal(existsSync(path.join(other, 'ignored/report.bin')), false);
  assert.equal(readFileSync(original, 'utf8'), 'report');
  assert.equal(result.status, 'retained');
});

test('#11 unchanged copy permits confirmed ignored delivery', async context => {
  const { repo, slotPath, write, recycle } = fixture(context);
  const copy = 'src/ignored/input.bin';
  const output = 'src/ignored/report.bin';
  const home = write(copy, 'original', repo);
  const synced = await syncIgnored(repo, slotPath, [], { inputPaths: [copy] });
  write(output, 'report');
  const result = await recycle({ ...synced, deliveryPaths: [output], remove: true });
  assert.equal(result.status, 'removed');
  assert.equal(result.moved_back, 1);
  assert.equal(readFileSync(home, 'utf8'), 'original');
  assert.equal(readFileSync(path.join(repo, output), 'utf8'), 'report');
});

test('#11 changed copy never replaces its original', async context => {
  const { repo, write, recycle } = fixture(context);
  const copy = 'src/ignored/input.bin';
  const home = write(copy, 'old', repo);
  const incoming = write(copy, 'new');
  const result = await recycle({ copyPaths: [copy], deliveryPaths: [copy], remove: true });
  assert.deepEqual([result.status, result.reason], ['retained', 'dirty']);
  assert.equal(readFileSync(home, 'utf8'), 'old');
  assert.equal(readFileSync(incoming, 'utf8'), 'new');
});

test('#11 session close with an empty delivery list keeps unclaimed files', async context => {
  const { repo, write, close } = fixture(context);
  const original = write('src/ignored/other.bin', 'other');
  const result = await close({ delivery_paths: [] });
  assert.equal(existsSync(path.join(repo, 'src/ignored/other.bin')), false);
  assert.equal(readFileSync(original, 'utf8'), 'other');
  assert.deepEqual([result.status, result.reason], ['blocked', 'ignored_clash']);
});

test('#11 session close delivers authorized output beside an unchanged copy', async context => {
  const { repo, slotPath, write, close } = fixture(context);
  const copy = 'src/ignored/input.bin';
  const output = 'src/ignored/result.bin';
  const home = write(copy, 'original', repo);
  const synced = await syncIgnored(repo, slotPath, [], { inputPaths: [copy] });
  write(output, 'report');
  const result = await close({ delivery_paths: [output], copy_paths: synced.copyPaths, copy_baselines: synced.copyBaselines });
  assert.deepEqual([result.status, result.moved_back], ['closed', 1]);
  assert.equal(readFileSync(home, 'utf8'), 'original');
  assert.equal(readFileSync(path.join(repo, output), 'utf8'), 'report');
});

test('#12 discard preserves pre-existing untracked files even if reported', async context => {
  const { write, recycle, head } = fixture(context);
  const prior = 'src/previous.txt';
  const original = write(prior, 'original');
  const result = await recycle({
    discardAutoResolve: true, expectedCommit: head, scope: ['.'], deliveryPaths: [prior], preservedUntracked: [prior],
  });
  assert.equal(existsSync(original), true);
  assert.equal(readFileSync(original, 'utf8'), 'original');
  assert.deepEqual([result.status, result.reason], ['retained', 'dirty']);
  assert.ok(result.files.includes(prior));
});

test('#12 discard retains unknown untracked files beyond the status preview', async context => {
  const { write, recycle } = fixture(context);
  const deliveryPaths = Array.from({ length: 10 }, (_, index) => `src/file-${index}.txt`);
  for (const rel of deliveryPaths) write(rel, 'output');
  const unknown = write('src/unknown.txt', 'other');
  const result = await recycle({ discardAutoResolve: true, scope: ['.'], deliveryPaths, remove: true });
  assert.equal(existsSync(unknown), true);
  assert.equal(readFileSync(unknown, 'utf8'), 'other');
  assert.deepEqual([result.status, result.reason], ['retained', 'dirty']);
  assert.ok(result.files.includes('src/unknown.txt'));
});

test('#12 stale expectedCommit blocks discard before any change', async context => {
  const { write, recycle, slotPath } = fixture(context);
  const tracked = write('tracked.txt', 'pending');
  const output = write('src/owned.txt', 'mine');
  const result = await recycle({
    discardAutoResolve: true, cwd: slotPath, scope: ['.'], expectedCommit: '0'.repeat(40),
    deliveryPaths: ['src/owned.txt'],
  });
  assert.equal(readFileSync(tracked, 'utf8'), 'pending');
  assert.equal(readFileSync(output, 'utf8'), 'mine');
  assert.deepEqual([result.status, result.reason], ['retained', 'commit_mismatch']);
});

test('#12 discard leaves existing edits and unconfirmed files intact', async context => {
  const { write, recycle, head, slotPath } = fixture(context);
  const tracked = write('tracked.txt', 'pending');
  const other = write('src/other.txt', 'other');
  const result = await recycle({ discardAutoResolve: true, cwd: slotPath, scope: ['.'], expectedCommit: head });
  assert.equal(readFileSync(tracked, 'utf8'), 'pending');
  assert.equal(readFileSync(other, 'utf8'), 'other');
  assert.deepEqual([result.status, result.reason], ['retained', 'dirty']);
});

test('#12 discard removes confirmed untracked output on the expected commit', async context => {
  const { write, recycle, head } = fixture(context);
  const output = write('src/owned.txt', 'mine');
  const result = await recycle({
    discardAutoResolve: true, scope: ['.'], deliveryPaths: ['src/owned.txt'], preservedUntracked: [], expectedCommit: head,
  });
  assert.equal(result.status, 'idle');
  assert.equal(existsSync(output), false);
});
