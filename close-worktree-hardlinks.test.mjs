import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { apply } from './index.mjs';
import {
  acquireJobWorktree, closeWorktree, gitRun, mergeWorktree, openWorktree, rawFs, rawFsp, recycleJobWorktree, worktreeStatus,
} from './worktree.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-close-wt-hardlink-')));
const extPath = (p) => {
  if (process.platform !== 'win32') return p;
  const abs = path.resolve(p);
  return abs.startsWith('\\\\?\\') ? abs : `\\\\?\\${abs}`;
};

// Track any Windows extended-path files (e.g. trailing dot) so cleanup always succeeds even if a test fails.
const cleanupExtendedFiles = [];
after(() => {
  for (const fp of cleanupExtendedFiles) {
    try { rawFs.unlinkSync(extPath(fp)); } catch {}
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
});

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', windowsHide: true });
const commitAll = (dir, message) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); };

function makeRepo(name) {
  const root = path.join(tmp, name, 'repo');
  mkdirSync(path.join(root, '50-vm-template', 'opsec-mcp'), { recursive: true });
  mkdirSync(path.join(root, 'vm'), { recursive: true });
  writeFileSync(path.join(root, '.gitignore'), 'vm\n*.bak*\n*.bin\n');
  writeFileSync(path.join(root, '10-before.txt'), 'before\n');
  writeFileSync(path.join(root, '50-vm-template', 'opsec-mcp', 'server.js'), 'console.log("ok");\n');
  writeFileSync(path.join(root, 'z-after.txt'), 'after\n');
  writeFileSync(path.join(root, 'vm', 'disk.vhdx'), 'shared-junction-data\n');
  writeFileSync(path.join(root, '50-vm-template', 'opsec-mcp', 'blob.bin'), 'ignored-bin\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  commitAll(root, 'base');
  return root;
}

function addLegacyLinks(root, conv) {
  const blob = path.join('50-vm-template', 'opsec-mcp', 'blob.bin');
  rawFs.linkSync(path.join(root, blob), path.join(conv.path, blob));
  rawFs.symlinkSync(path.join(root, 'vm'), path.join(conv.path, 'vm'), 'junction');
  conv.links.push('vm');
}

test('closeWorktree pre-unlinks ignored hardlinks (incl. Windows trailing-dot filenames) before git worktree remove', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows trailing-dot filename reproduction only applies on win32');
    return;
  }
  const root = makeRepo('win-trailing-dot');
  const dotRel = path.join('50-vm-template', 'opsec-mcp', 'server.js.bak-20261025.');
  const repoDot = path.join(root, dotRel);
  writeFileSync(extPath(repoDot), 'trailing-dot-backup\n');
  cleanupExtendedFiles.push(repoDot);

  const conv = await openWorktree({ repo: root, owner: 'session-6d3da873-0000', maxUntracked: 10 });
  const wtDot = path.join(conv.path, dotRel);
  cleanupExtendedFiles.push(wtDot);
  rawFs.linkSync(extPath(repoDot), extPath(wtDot));

  assert.equal(existsSync(extPath(wtDot)), true, 'trailing-dot ignored file should be hardlinked into conv worktree');
  assert.equal(
    rawFs.lstatSync(wtDot, { bigint: true }).ino,
    rawFs.lstatSync(repoDot, { bigint: true }).ino,
    'trailing-dot file in worktree must be a hardlink to main repo',
  );

  const closed = await closeWorktree({ repo: root, ...conv });
  assert.equal(closed.status, 'closed', `closeWorktree must succeed on Windows trailing-dot hardlinks, got: ${JSON.stringify(closed)}`);
  assert.equal(closed.branch_deleted, true, 'conv branch must be deleted after clean close');
  assert.equal(existsSync(conv.path), false, 'worktree directory must be fully removed');
  assert.equal(readFileSync(extPath(repoDot), 'utf8'), 'trailing-dot-backup\n', 'main repo trailing-dot file must stay intact');
  assert.equal(readFileSync(path.join(root, 'vm', 'disk.vhdx'), 'utf8'), 'shared-junction-data\n', 'main repo junction target must stay intact');
});

test('closeWorktree aborts before unlinking junctions or .git when ignored hardlink pre-unlink fails', async () => {
  const root = makeRepo('preunlink-abort');
  const conv = await openWorktree({ repo: root, owner: 'session-ab000001-0000', maxUntracked: 10 });
  addLegacyLinks(root, conv);
  const wtBin = path.join(conv.path, '50-vm-template', 'opsec-mcp', 'blob.bin');
  assert.equal(existsSync(wtBin), true);

  const failingFsp = {
    ...rawFsp,
    async unlink(p) {
      if (path.resolve(p) === path.resolve(wtBin)) {
        const err = new Error(`EPERM: operation not permitted, unlink '${p}'`);
        err.code = 'EPERM';
        throw err;
      }
      return rawFsp.unlink(p);
    },
  };

  const res = await closeWorktree(
    { repo: root, ...conv },
    { _rawFs: rawFs, _rawFsp: failingFsp, _logger: { warn() {} } },
  );
  assert.equal(res.status, 'error', `expected error when pre-unlink fails, got: ${JSON.stringify(res)}`);
  assert.equal(existsSync(path.join(conv.path, '.git')), true, '.git must remain intact when pre-unlink aborts');
  assert.equal(lstatSync(path.join(conv.path, 'vm')).isSymbolicLink(), true, 'junction must remain intact when pre-unlink aborts');
  const st = await worktreeStatus({ repo: root, ...conv });
  assert.deepEqual(st, { exists: true, dirty: 0, ahead: 0, merging: false }, 'worktree must stay healthy after pre-unlink abort');
});

test('closeWorktree recovers safely if git worktree remove fails midway leaving .git gone, and refuses if unique file remains', async () => {
  // Sub-case A: half-deleted worktree with only verified tracked/hardlinked residue -> cleans up & closes
  const root1 = makeRepo('half-removed-clean');
  const conv1 = await openWorktree({ repo: root1, owner: 'session-c1ea0001-0000', maxUntracked: 10 });
  const halfFailGitRun = async (dir, args, opts) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      // Simulate git worktree remove deleting .git, .git/worktrees/<entry>, and early files, then failing with Directory not empty
      rmSync(path.join(conv1.path, '.git'), { force: true });
      rmSync(path.join(conv1.path, '10-before.txt'), { force: true });
      rmSync(path.join(root1, '.git', 'worktrees'), { recursive: true, force: true });
      return { code: 255, stdout: '', stderr: `error: failed to delete '${conv1.path}': Directory not empty` };
    }
    return gitRun(dir, args, opts);
  };
  const res1 = await closeWorktree(
    { repo: root1, ...conv1 },
    { _gitRun: halfFailGitRun, _rawFs: rawFs, _rawFsp: rawFsp, _logger: { warn() {} } },
  );
  assert.equal(res1.status, 'closed', `verified half-removed worktree should recover and close, got: ${JSON.stringify(res1)}`);
  assert.equal(res1.branch_deleted, true);
  assert.equal(existsSync(conv1.path), false);
  assert.equal(readFileSync(path.join(root1, 'z-after.txt'), 'utf8'), 'after\n');

  // Sub-case B: half-deleted worktree with a unique unverified file -> MUST NOT delete unique file, returns error
  const root2 = makeRepo('half-removed-unique');
  const conv2 = await openWorktree({ repo: root2, owner: 'session-c1ea0002-0000', maxUntracked: 10 });
  const uniqueFile = path.join(conv2.path, 'unique-unsaved.txt');
  const halfFailWithUnique = async (dir, args, opts) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      rmSync(path.join(conv2.path, '.git'), { force: true });
      rmSync(path.join(root2, '.git', 'worktrees'), { recursive: true, force: true });
      writeFileSync(uniqueFile, 'must-not-be-deleted\n');
      return { code: 255, stdout: '', stderr: `error: failed to delete '${conv2.path}': Directory not empty` };
    }
    return gitRun(dir, args, opts);
  };
  const res2 = await closeWorktree(
    { repo: root2, ...conv2 },
    { _gitRun: halfFailWithUnique, _rawFs: rawFs, _rawFsp: rawFsp, _logger: { warn() {} } },
  );
  assert.equal(res2.status, 'error', `unique file in half-removed worktree must refuse cleanup, got: ${JSON.stringify(res2)}`);
  assert.equal(existsSync(uniqueFile), true, 'unique unverified file must NEVER be deleted');
  assert.equal(readFileSync(uniqueFile, 'utf8'), 'must-not-be-deleted\n');
});

test('worktreeStatus, mergeWorktree, and codex_worktree(action=close) handle an already-broken (.git missing) conversation worktree', async () => {
  const root = makeRepo('already-broken');
  const conv = await openWorktree({ repo: root, owner: 'session-b0001111-0000', maxUntracked: 10 });
  // Simulate state left after an aborted git worktree remove: junctions & .git & metadata gone, tracked residue left
  rmSync(path.join(conv.path, 'vm'), { recursive: true, force: true });
  rmSync(path.join(conv.path, '.git'), { force: true });
  rmSync(path.join(root, '.git', 'worktrees'), { recursive: true, force: true });

  // 1. worktreeStatus must report broken rather than healthy dirty=0
  const st = await worktreeStatus({ repo: root, ...conv });
  assert.equal(st.exists, true);
  assert.equal(st.broken, true, `worktreeStatus must flag missing .git as broken, got: ${JSON.stringify(st)}`);
  assert.equal(st.reason, 'missing_dot_git');

  // 2. mergeWorktree must surface missing_dot_git with ahead=0
  const mr = await mergeWorktree({ repo: root, ...conv });
  assert.equal(mr.status, 'error');
  assert.equal(mr.reason, 'missing_dot_git');
  assert.equal(mr.ahead, 0);

  // 3. codex_worktree(action="close") via plugin tool must recover and mark registry closed
  const stateDir = path.join(tmp, 'already-broken-state');
  mkdirSync(stateDir, { recursive: true });
  const key = `session-b0001111-0000::${root.replace(/\\/g, '/').toLowerCase()}`;
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [key]: { status: 'open', repo: root, ...conv },
  }, null, 2));

  const tools = new Map();
  const sessionId = 'session-b0001111-0000';
  const sessionObj = { id: sessionId, cwd: root, log: [] };
  const services = {
    tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name); }, guard: () => () => {} },
    systemPrompt: { section: () => () => {} },
    settings: { register: () => () => {} },
    connection: { requestRejection: () => undefined },
    sessions: { get: (id) => (id === sessionId ? sessionObj : undefined), list: () => [sessionObj] },
    agents: { get: (id) => (id === sessionId ? { id, status: 'idle', session: sessionObj } : undefined), list: () => [{ id: sessionId, status: 'idle', session: sessionObj }] },
    sessionQuery: { readSession: async () => ({ events: [] }), listSessions: async () => [{ header: { id: sessionId, cwd: root, createdAt: Date.now() } }] },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: services.tools,
    get: (name) => services[name],
    inject: () => {},
    on: () => () => {},
    effect: () => {},
  };
  const runStub = async (_cfg, argv) => (argv[0] === 'list' ? { jobs: [], total: 0 } : { status: 'ok' });
  apply(ctx, {
    stateDir,
    workspaces: [root],
    worktree: { repos: [root], perJob: false },
    autoVerify: 'off',
    closeoutGuard: false,
    taskBriefGuard: 'off',
    dispatchConsistency: false,
    convergenceGuard: false,
    waitSeconds: 0,
  }, runStub);

  const wtTool = tools.get('codex_worktree');
  assert.ok(wtTool, 'codex_worktree tool must be registered');
  const closeOut = await wtTool.execute({ action: 'close', repo: root }, { agent: { id: sessionId, cwd: root, session: sessionObj } });
  const item = closeOut.worktrees?.[0];
  assert.equal(item?.action, 'close', `retry close on already-broken ahead=0 worktree must reach close, got: ${JSON.stringify(closeOut)}`);
  assert.equal(item?.status, 'closed', `already-broken ahead=0 worktree must close cleanly, got: ${JSON.stringify(closeOut)}`);
  assert.equal(existsSync(conv.path), false);
  const saved = JSON.parse(readFileSync(path.join(stateDir, 'session-worktrees.json'), 'utf8'));
  assert.equal(saved[key].status, 'closed', 'registry must be updated to closed');

  // 4. Negative case: already-broken (.git missing) worktree with unmerged commits (ahead > 0) MUST NOT close
  const rootAhead = makeRepo('already-broken-ahead');
  const convAhead = await openWorktree({ repo: rootAhead, owner: 'session-b0002222-0000', maxUntracked: 10 });
  writeFileSync(path.join(convAhead.path, 'unmerged.txt'), 'unmerged-commit\n');
  commitAll(convAhead.path, 'unmerged conv commit');
  rmSync(path.join(convAhead.path, 'vm'), { recursive: true, force: true });
  rmSync(path.join(convAhead.path, '.git'), { force: true });
  rmSync(path.join(rootAhead, '.git', 'worktrees'), { recursive: true, force: true });

  const blocked = await closeWorktree({ repo: rootAhead, ...convAhead }, { _logger: { warn() {} } });
  assert.equal(blocked.status, 'blocked', `broken worktree with ahead>0 must stay blocked, got: ${JSON.stringify(blocked)}`);
  assert.equal(blocked.reason, 'not_merged');
  assert.equal(blocked.ahead, 1);
  assert.equal(existsSync(convAhead.path), true, 'broken worktree dir with unmerged commits must NOT be deleted');
  const branchStillThere = git(rootAhead, 'branch', '--list', convAhead.branch).trim();
  assert.ok(branchStillThere.includes(convAhead.branch), 'unmerged conv branch must NOT be deleted');
});

test('Review225 #1: preUnlinkIgnoredHardlinks aborts instead of deleting a unique/replaced ignored file created after keepIgnored', async () => {
  const root = makeRepo('r225-non-hardlink-ignored');
  const conv = await openWorktree({ repo: root, owner: 'session-r2250001-0000', maxUntracked: 10 });
  addLegacyLinks(root, conv);
  const freshUnique = path.join(conv.path, '50-vm-template', 'opsec-mcp', 'late-unique.bin');
  const replacedBin = path.join(conv.path, '50-vm-template', 'opsec-mcp', 'blob.bin');

  // Inject a unique ignored file AND atomically replace an existing ignored hardlink right when preUnlink runs ls-files
  let injected = false;
  const raceGitRun = async (dir, args, opts) => {
    if (!injected && args[0] === 'ls-files' && args.includes('--ignored') && !args.includes('--directory')) {
      injected = true;
      writeFileSync(freshUnique, 'must-not-be-lost-unique\n');
      rmSync(replacedBin, { force: true });
      writeFileSync(replacedBin, 'must-not-be-lost-replaced\n');
    }
    return gitRun(dir, args, opts);
  };

  const res = await closeWorktree(
    { repo: root, ...conv },
    { _gitRun: raceGitRun, _rawFs: rawFs, _rawFsp: rawFsp, _logger: { warn() {} } },
  );
  assert.equal(injected, true, 'race hook must have injected unique ignored files');
  assert.equal(res.status, 'error', `closeWorktree must abort when non-hardlink ignored file appears after keepIgnored, got: ${JSON.stringify(res)}`);
  assert.equal(existsSync(freshUnique), true, 'late unique ignored file MUST NOT be deleted');
  assert.equal(readFileSync(freshUnique, 'utf8'), 'must-not-be-lost-unique\n');
  assert.equal(existsSync(replacedBin), true, 'atomically replaced ignored file MUST NOT be deleted');
  assert.equal(readFileSync(replacedBin, 'utf8'), 'must-not-be-lost-replaced\n');
  assert.equal(existsSync(path.join(conv.path, '.git')), true, '.git must stay intact on pre-unlink abort');
  assert.equal(lstatSync(path.join(conv.path, 'vm')).isSymbolicLink(), true, 'junction must stay intact on pre-unlink abort');
});

test('Review225 #2: closeWorktree and recycleJobWorktree do not skip files when a registered link path became a real directory', async () => {
  // Sub-case A: closeWorktree with registered link `vm` replaced by a real dir containing a unique ignored file (and trailing-dot hardlink on win32)
  const root1 = makeRepo('r225-stale-link-realdir-conv');
  const dotInVmRepo = path.join(root1, 'vm', 'nested.bak-1.');
  if (process.platform === 'win32') {
    writeFileSync(extPath(dotInVmRepo), 'vm-trailing-dot\n');
    cleanupExtendedFiles.push(dotInVmRepo);
  }
  const conv1 = await openWorktree({ repo: root1, owner: 'session-r2250002-0000', maxUntracked: 10 });
  conv1.links = ['vm'];
  mkdirSync(path.join(conv1.path, 'vm'), { recursive: true });
  writeFileSync(path.join(conv1.path, 'vm', 'unique-in-realdir.txt'), 'unique-from-conv-realdir\n');
  if (process.platform === 'win32') {
    const dotInVmWt = path.join(conv1.path, 'vm', 'nested.bak-1.');
    cleanupExtendedFiles.push(dotInVmWt);
    rawFs.linkSync(extPath(dotInVmRepo), extPath(dotInVmWt));
  }

  const closed1 = await closeWorktree({ repo: root1, ...conv1 }, { _logger: { warn() {} } });
  assert.equal(closed1.status, 'closed', `closeWorktree should handle realdir at former link path cleanly, got: ${JSON.stringify(closed1)}`);
  assert.equal(existsSync(path.join(root1, 'vm', 'unique-in-realdir.txt')), true, 'unique ignored file inside former-link realdir MUST be moved back to main repo, not deleted');
  assert.equal(readFileSync(path.join(root1, 'vm', 'unique-in-realdir.txt'), 'utf8'), 'unique-from-conv-realdir\n');
  assert.equal(existsSync(conv1.path), false, 'conv worktree dir must be fully removed');

  // Sub-case B: recycleJobWorktree(remove=true) with registered link `vm` replaced by a real dir containing a unique ignored file
  const root2 = makeRepo('r225-stale-link-realdir-slot');
  const conv2 = await openWorktree({ repo: root2, owner: 'session-r2250003-0000', maxUntracked: 10 });
  const slot2 = await acquireJobWorktree({
    repo: root2, convBranch: conv2.branch, jobBranch: 'job/r2250003/j1', existingSlots: [],
  });
  mkdirSync(path.join(slot2.path, 'vm'), { recursive: true });
  writeFileSync(path.join(slot2.path, 'vm', 'slot-unique.txt'), 'unique-from-slot-realdir\n');

  const rem2 = await recycleJobWorktree({
    repo: root2, slotPath: slot2.path, convPath: conv2.path, convBranch: conv2.branch, jobBranch: slot2.branch,
    cwd: slot2.path, scope: ['vm'], deliveryPaths: ['vm/slot-unique.txt'],
    links: ['vm'], remove: true, _logger: { warn() {} },
  });
  assert.equal(rem2.status, 'removed', `recycleJobWorktree should move back unique file from former-link realdir and remove cleanly, got: ${JSON.stringify(rem2)}`);
  assert.equal(existsSync(path.join(root2, 'vm', 'slot-unique.txt')), true, 'unique ignored file inside former-link realdir in slot MUST be moved back to main repo');
  assert.equal(readFileSync(path.join(root2, 'vm', 'slot-unique.txt'), 'utf8'), 'unique-from-slot-realdir\n');
});

test('Review225 #3: worktreeStatus/mergeWorktree/closeWorktree fail-closed on rev-list error, use full refs/heads against same-name tag, and guard sameRefName', async () => {
  // Sub-case A: missing base_branch / rev-list failure must mark broken and refuse close
  const rootA = makeRepo('r225-revlist-fail');
  const convA = await openWorktree({ repo: rootA, owner: 'session-r2250004-0000', maxUntracked: 10 });
  writeFileSync(path.join(convA.path, 'unmerged-a.txt'), 'keep-me\n');
  commitAll(convA.path, 'unmerged commit A');
  const entryMissingBase = { repo: rootA, ...convA, base_branch: 'deleted-base-branch' };

  const stA = await worktreeStatus(entryMissingBase);
  assert.equal(stA.broken, true, `missing base branch must mark worktreeStatus broken, got: ${JSON.stringify(stA)}`);
  assert.equal(stA.ahead, -1, `rev-list failure must report ahead=-1 (not 0), got: ${JSON.stringify(stA)}`);
  const closeA = await closeWorktree(entryMissingBase, { _logger: { warn() {} } });
  assert.equal(closeA.status, 'error', `closeWorktree must refuse when rev-list fails, got: ${JSON.stringify(closeA)}`);
  assert.equal(existsSync(convA.path), true, 'worktree with unmerged commit must NOT be deleted when rev-list fails');

  // Sub-case B: same-name tag `main` pointing at conv branch tip must NOT fool ahead calculation into 0
  const rootB = makeRepo('r225-tag-shadow');
  const convB = await openWorktree({ repo: rootB, owner: 'session-r2250005-0000', maxUntracked: 10 });
  writeFileSync(path.join(convB.path, 'unmerged-b.txt'), 'important-unmerged\n');
  commitAll(convB.path, 'unmerged commit B');
  // Create a tag literally named `main` pointing at the conv branch tip!
  git(rootB, 'tag', 'main', `refs/heads/${convB.branch}`);

  const stB = await worktreeStatus({ repo: rootB, ...convB });
  assert.equal(stB.ahead, 1, `same-name tag main must NOT mask unmerged commit (expected ahead=1), got: ${JSON.stringify(stB)}`);
  const closeB = await closeWorktree({ repo: rootB, ...convB }, { _logger: { warn() {} } });
  assert.equal(closeB.status, 'blocked', `closeWorktree must block with not_merged despite shadowing tag, got: ${JSON.stringify(closeB)}`);
  assert.equal(closeB.reason, 'not_merged');
  assert.equal(existsSync(convB.path), true, 'unmerged worktree must NOT be deleted when a tag shadows base_branch');

  // Also verify mergeWorktree missing-.git path uses refs/heads/... and reports ahead=1 despite shadowing tag
  rmSync(path.join(convB.path, '.git'), { force: true });
  const mrB = await mergeWorktree({ repo: rootB, ...convB });
  assert.equal(mrB.status, 'error');
  assert.equal(mrB.reason, 'missing_dot_git');
  assert.equal(mrB.ahead, 1, `mergeWorktree missing_dot_git must compute ahead=1 via refs/heads, got: ${JSON.stringify(mrB)}`);

  // Sub-case C: sameRefName(branch, base_branch) guardrail on broken .git-less close
  const rootC = makeRepo('r225-same-ref-guard');
  const convC = await openWorktree({ repo: rootC, owner: 'session-r2250006-0000', maxUntracked: 10 });
  rmSync(path.join(convC.path, '.git'), { force: true });
  const closeSame = await closeWorktree(
    { repo: rootC, ...convC, branch: 'main', base_branch: 'main' },
    { _logger: { warn() {} } },
  );
  assert.equal(closeSame.status, 'error', `sameRefName(branch, base_branch) must refuse broken close, got: ${JSON.stringify(closeSame)}`);
  assert.equal(closeSame.reason, 'invalid_branch');
  assert.equal(existsSync(convC.path), true, 'directory must stay untouched when branch === base_branch');
});

test('Review225 #4: broken worktreeStatus reports dirty=-1, codex_worktree(status) hides dirty=0, and per-job gate blocks broken conv_wt', async () => {
  const root = makeRepo('r225-broken-dirty-gate');
  const conv = await openWorktree({ repo: root, owner: 'session-r2250007-0000', maxUntracked: 10 });
  rmSync(path.join(conv.path, '.git'), { force: true });

  // 1. worktreeStatus must report dirty: -1 (not 0)
  const st = await worktreeStatus({ repo: root, ...conv });
  assert.equal(st.broken, true);
  assert.equal(st.reason, 'missing_dot_git');
  assert.equal(st.dirty, -1, `broken worktreeStatus must report dirty=-1 (not 0), got: ${JSON.stringify(st)}`);

  // 2. codex_worktree(action="status") must NOT report dirty: 0, AND codex_run per-job transition gate must NOT allocate a _j/1 slot
  const stateDir = path.join(tmp, 'r225-broken-gate-state');
  mkdirSync(stateDir, { recursive: true });
  const sessionId = 'session-r2250007-0000';
  const key = `${sessionId}::${root.replace(/\\/g, '/').toLowerCase()}`;
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [key]: { status: 'open', repo: root, ...conv },
  }, null, 2));

  const tools = new Map();
  const dispatchedCwds = [];
  const sessionObj = { id: sessionId, cwd: root, log: [] };
  const services = {
    tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name); }, guard: () => () => {} },
    systemPrompt: { section: () => () => {} },
    settings: { register: () => () => {} },
    connection: { requestRejection: () => undefined },
    sessions: { get: (id) => (id === sessionId ? sessionObj : undefined), list: () => [sessionObj] },
    agents: { get: (id) => (id === sessionId ? { id, status: 'idle', session: sessionObj } : undefined), list: () => [{ id: sessionId, status: 'idle', session: sessionObj }] },
    sessionQuery: { readSession: async () => ({ events: [] }), listSessions: async () => [{ header: { id: sessionId, cwd: root, createdAt: Date.now() } }] },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: services.tools,
    get: (name) => services[name],
    inject: () => {},
    on: () => () => {},
    effect: () => {},
  };
  const runStub = async (_cfg, argv, opts) => {
    if (argv[0] === 'list') return { jobs: [], total: 0 };
    if (argv[0] === 'start') {
      const idx = argv.indexOf('--cwd');
      dispatchedCwds.push(idx >= 0 ? argv[idx + 1] : '');
      return { job_id: 'R225-1', status: 'running', execution_status: 'running' };
    }
    return { status: 'ok' };
  };
  apply(ctx, {
    stateDir,
    workspaces: [root],
    worktree: { repos: [root], perJob: true },
    autoVerify: 'off',
    closeoutGuard: false,
    taskBriefGuard: 'off',
    dispatchConsistency: false,
    convergenceGuard: false,
    waitSeconds: 0,
  }, runStub);

  const wtTool = tools.get('codex_worktree');
  const statusOut = await wtTool.execute({ action: 'status', repo: root }, { agent: { id: sessionId, cwd: root, session: sessionObj } });
  const statusItem = statusOut.worktrees?.[0];
  assert.equal(statusItem?.broken, true, `codex_worktree(status) must surface broken=true, got: ${JSON.stringify(statusOut)}`);
  assert.equal(statusItem?.dirty, -1, `codex_worktree(status) must report dirty=-1 (not 0), got: ${JSON.stringify(statusOut)}`);

  const runTool = tools.get('codex_run');
  await runTool.execute({
    task: 'Modify 10-before.txt safely',
    cwd: root,
    write: true,
    scope: ['10-before.txt'],
    acceptance: ['10-before.txt updated'],
  }, { agent: { id: sessionId, cwd: root, session: sessionObj } });

  const jobWtFile = path.join(stateDir, 'job-worktrees.json');
  const slots = existsSync(jobWtFile) ? Object.values(JSON.parse(readFileSync(jobWtFile, 'utf8')).slots ?? {}) : [];
  assert.equal(dispatchedCwds.length, 1, `codex_run must reach dispatch (not fail early), got dispatchedCwds=${JSON.stringify(dispatchedCwds)}`);
  assert.equal(slots.length, 0, `per-job gate must NOT allocate a _j slot when conv_wt is broken, got slots: ${JSON.stringify(slots)} dispatchedCwds: ${JSON.stringify(dispatchedCwds)}`);
});
