import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildWorkspaceOverview,
  countUnmergedCommits,
  createMergeHealthStore,
  createPurposeStore,
  extractWaitingState,
  normalizePurpose,
  stripHandoverPrefix,
} from './purpose.mjs';
import { createAliases, handOver } from './handover.mjs';
import { createIntentStore } from './intent.mjs';
import { createPanelApi, PANEL_PATH, registerPanel } from './panel.mjs';
import { apply } from './index.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test('audit271: unknown ahead count retains merge issue', async (context) => {
  const stateDirectory = makeTempDir('conductor-count-');
  context.after(() => rmSync(stateDirectory, { recursive: true, force: true }));
  writeFileSync(path.join(stateDirectory, 'session-worktrees.json'), JSON.stringify({
    'session-check::repo': { status: 'open', repo: stateDirectory, branch: 'conv/missing', base_branch: 'main',
      last_merge: { status: 'blocked', reason: 'checkout_dirty_overlap' } },
  }));
  const overview = await buildWorkspaceOverview({ stateDirectory, dshHome: stateDirectory });
  const row = overview.projects[0].conversations[0];
  assert.deepEqual([row.unmerged_commits, row.merge_health.status], [null, 'blocked']);
});

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'app.txt'), 'v1\n');
  execFileSync('git', ['add', 'app.txt'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('overview counts the snapshot once against main across intent, conv and active slot tips', async context => {
  const repo = makeTempDir('conductor-count-');
  context.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  const commands = [];
  const timestamp = Math.floor(Date.now() / 1000);
  let mark = 0;
  const advance = (branch, from, count) => {
    let tip = from;
    for (let step = 0; step < count; step++) {
      commands.push(`commit refs/heads/${branch}`, `mark :${++mark}`, `committer Test <test@example.com> ${timestamp + mark} +0000`,
        `data ${String(mark).length}`, String(mark), `from ${tip}`, '');
      tip = `:${mark}`;
    }
    if (!count) commands.push(`reset refs/heads/${branch}`, `from ${tip}`, '');
    return tip;
  };
  const start = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const main = advance('main', start, 76);
  const worktrees = {};
  const slots = {};
  for (const owner of ['alpha', 'betaOld', 'gammaOld', 'delta']) {
    const branch = `conv/${owner}`;
    advance(branch, owner === 'alpha' ? start : main, 0);
    worktrees[`${owner}::repo`] = { repo, status: 'open', branch, base_branch: 'main' };
  }
  const slot = (owner, from, count, status = 'retained') => {
    const branch = `job/${owner}/${Object.keys(slots).length}`;
    if (from) advance(branch, from, count);
    slots[branch] = { repo, status, conv_branch: `conv/${owner}`, branch: from ? branch : null };
  };
  advance('intent/alpha/I1', main, 0);
  for (const count of [0, 0, 0, 1, 2, 2, 1, 1]) slot('alpha', main, count, count ? 'merge_blocked' : 'retained');
  const fifth = advance('intent/betaOld/I2', main, 5);
  advance('intent/betaOld/I2', fifth, 21);
  const third = advance('intent/betaOld/I3', main, 30);
  slot('betaOld', third, 1);
  slot('betaOld', fifth, 0);
  slot('betaOld', third, 0);
  slot('betaOld', null, 0);
  advance('intent/gammaOld/I5', main, 2);
  advance('intent/delta/I5', main, 0);
  slot('delta', main, 1, 'idle');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: commands.join('\n') + '\n' });
  writeFileSync(path.join(repo, 'handover.json'), JSON.stringify({ links: {
    beta: { from: 'middle' }, middle: { from: 'betaOld' }, gamma: { from: 'gammaOld' },
  } }));
  writeFileSync(path.join(repo, 'session-purposes.json'), JSON.stringify({ beta: { purpose: 'beta' }, gamma: { purpose: 'gamma' } }));
  writeFileSync(path.join(repo, 'session-worktrees.json'), JSON.stringify(worktrees));
  writeFileSync(path.join(repo, 'job-worktrees.json'), JSON.stringify({ slots }));
  const overview = await buildWorkspaceOverview({ stateDirectory: repo, dshHome: repo });
  const counts = Object.fromEntries(overview.projects[0].conversations.map(row => [row.session_id, row.unmerged_commits]));
  assert.deepEqual(counts, { alpha: 7, beta: 57, gamma: 2, delta: 0 });
  assert.equal((await countUnmergedCommits(repo, ['beta', 'middle', 'betaOld'])).count, 57);
  assert.equal(Object.values(counts).reduce((total, count) => total + count, 0), 66);
});

test('overview unions old and new conv refs in one repository and reports missing refs as unknown', async context => {
  const repo = makeTempDir('conductor-count-');
  context.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('switch', '-c', 'conv/old');
  git('commit', '--allow-empty', '-m', 'shared');
  git('branch', 'intent/old/I1');
  git('branch', 'conv/new');
  git('commit', '--allow-empty', '-m', 'old only');
  git('branch', 'job/old/1');
  writeFileSync(path.join(repo, 'handover.json'), JSON.stringify({ links: { new: { from: 'old' } } }));
  const entry = { repo, status: 'open', base_branch: 'main' };
  writeFileSync(path.join(repo, 'session-worktrees.json'), JSON.stringify({
    'old::repo': { ...entry, branch: 'conv/old' }, 'new::repo': { ...entry, branch: 'conv/new' },
  }));
  const count = async branch => {
    writeFileSync(path.join(repo, 'job-worktrees.json'), JSON.stringify({ slots: {
      one: { repo, status: 'retained', conv_branch: 'conv/old', branch },
    } }));
    const result = await buildWorkspaceOverview({ stateDirectory: repo, dshHome: repo });
    return result.projects[0].conversations[0].unmerged_commits;
  };
  assert.equal(await count('job/old/1'), 2);
  assert.deepEqual(await countUnmergedCommits(repo, ['new', 'old']), { count: 2, branches: ['conv/old', 'conv/new'] });
  assert.equal(await count('job/old/missing'), null);
});

test('P2 overview reads each disk projection and shared state once per request, keeping owners separate', async context => {
  const root = makeTempDir('conductor-reads-');
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const intentStore = createIntentStore(root);
  const sessions = ['tip', 'other', 'third'];
  for (const id of sessions) {
    intentStore.open(id, { utterance: { u: 1, text: 'fixture' } });
    writeProjcache(root, id, { unused: { val: 'x'.repeat(65536) } });
  }
  writeProjcache(root, 'prior', { title: { val: 'prior title' } });
  const save = (name, value) => writeFileSync(path.join(root, name), JSON.stringify(value));
  save('handover.json', { links: { tip: { from: 'prior' } } });
  save('session-worktrees.json', { 'prior::repo': { repo: root, branch: 'conv/prior' } });
  save('job-worktrees.json', { slots: {} });
  save('merge-health.json', { entries: { issue: { sessionId: 'other', intent_id: 'I1', status: 'conflict' } } });
  save('intent-autoresolve.json', { entries: { resolving: {
    conv_branch: 'conv/prior', repo: root, intent_id: 'I1', conflicts: { one: { status: 'resolving' } },
  } } });
  const tracked = ['session-worktrees.json', 'job-worktrees.json', 'merge-health.json', 'intent-autoresolve.json',
    'prior.json', 'tip.json', 'other.json', 'third.json'];
  const reads = new Map();
  const originalRead = fs.readFileSync;
  const counter = context.mock.method(fs, 'readFileSync', (file, ...args) => {
    const name = path.basename(file);
    if (tracked.includes(name)) reads.set(name, (reads.get(name) ?? 0) + 1);
    return originalRead(file, ...args);
  });
  syncBuiltinESMExports();
  context.after(() => { counter.mock.restore(); syncBuiltinESMExports(); });
  const overview = async mergeHealthStore => {
    reads.clear();
    const result = await buildWorkspaceOverview({
      stateDirectory: root, dshHome: root, intentStore, mergeHealthStore,
      conductor: { list: async () => ({ jobs: [], eof: true }) },
    });
    assert.deepEqual(Object.fromEntries(reads), Object.fromEntries(tracked.map(name => [name, 1])));
    return Object.fromEntries(result.projects.flatMap(project => project.conversations.map(row => [row.session_id, row])));
  };
  const first = await overview(createMergeHealthStore(root));
  assert.equal(first.tip.purpose, 'prior title');
  assert.match(first.tip.intents[0].state_label, /自动解冲突/);
  assert.equal(first.other.intents[0].state, 'blocked');
  assert.equal(first.third.intents[0].state, 'queued');
  save('intent-autoresolve.json', { entries: {} });
  save('handover.json', { links: { tip: { from: 'prior' }, other: { from: 'prior' } } });
  writeProjcache(root, 'third', { userQuestions: { val: { questions: { active: [{ header: 'fixture' }] } } } });
  const second = await overview(null);
  assert.equal(second.tip.intents[0].state, 'queued');
  assert.equal(second.other.purpose, 'prior title');
  assert.equal(second.other.intents[0].state, 'blocked');
  assert.equal(second.third.intents[0].state, 'waiting_user');
});

test('P2 live projection supplies both overview and intent questions without a second lookup', async context => {
  const root = makeTempDir('conductor-live-');
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const intentStore = createIntentStore(root);
  intentStore.open('live', { utterance: { u: 1, text: 'fixture' } });
  let reads = 0;
  const services = {
    sessionQuery: { listSessions: async () => [{ header: { id: 'live' } }] },
    sessionProjectionCache: { cachedSnapshot() {
      reads++;
      return { values: { userQuestions: { active: [{ header: 'fixture' }] } } };
    } },
  };
  const result = await buildWorkspaceOverview({ stateDirectory: root, dshHome: root, intentStore,
    ctx: { get: name => services[name] }, conductor: { list: async () => ({ jobs: [], eof: true }) } });
  const row = result.projects[0].conversations[0];
  assert.deepEqual([reads, row.status, row.intents[0].state], [1, 'waiting', 'waiting_user']);
  const active = [{ questions: [{ header: 'from disk' }] }];
  writeProjcache(root, 'live', { userQuestions: { val: { questions: { active } } } });
  services.sessionProjectionCache.cachedSnapshot = () => ({ values: { title: 'live title', userQuestions: {} } });
  const fallback = await buildWorkspaceOverview({ stateDirectory: root, dshHome: root, intentStore,
    ctx: { get: name => services[name] }, conductor: { list: async () => ({ jobs: [], eof: true }) } });
  const mixed = fallback.projects[0].conversations[0];
  assert.deepEqual([mixed.title, mixed.waiting_reason, mixed.intents[0].state], ['live title', 'from disk', 'waiting_user']);
});

test('R3 overview distinguishes interrupted running queries from confirmed zero and follows remaining pages', async context => {
  const root = makeTempDir('conductor-running-');
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeProjcache(root, 'owner', { goal: { val: { current: { goal: { phase: 'complete' } } } } });
  const rowFor = async list => {
    const result = await buildWorkspaceOverview({ stateDirectory: root, dshHome: root, conductor: { list } });
    return result.projects[0].conversations[0];
  };
  const failed = await rowFor(async () => { throw new Error('offline'); });
  assert.deepEqual([failed.status, failed.status_label, failed.running_jobs], ['unknown', '待确认', null]);
  const empty = await rowFor(async () => ({ jobs: [], eof: true }));
  assert.deepEqual([empty.status, empty.running_jobs, empty.runner_complete], ['done', 0, true]);
  const offline = await buildWorkspaceOverview({ stateDirectory: root, dshHome: root });
  const local = offline.projects[0].conversations[0];
  assert.deepEqual([local.running_jobs, local.runner_complete], [null, null]);
  const paged = await rowFor(async ({ offset }) => ({
    jobs: [{ job_id: `job-${offset}`, context: { owner: offset ? 'owner' : 'other' }, status: 'running' }],
    eof: offset === 1, next_offset: offset + 1,
  }));
  assert.deepEqual([paged.status, paged.running_jobs], ['running', 1]);
});

test('R3 overview retries incomplete bulk history per owner and preserves confirmed states', async context => {
  const root = makeTempDir('conductor-partial-');
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const intentStore = createIntentStore(root);
  for (const id of ['first', 'second']) intentStore.open(id, { utterance: { u: 1, text: 'fixture' } });
  const result = await buildWorkspaceOverview({
    stateDirectory: root, dshHome: root, intentStore,
    conductor: { async list({ status, owner, also_owners }) {
      if (!status && (also_owners || owner === 'second')) return { jobs: [], eof: false };
      return { jobs: [], eof: true };
    } },
  });
  const rows = Object.fromEntries(result.projects[0].conversations.map(row => [row.session_id, row]));
  assert.equal(rows.first.intents[0].state, 'queued');
  assert.equal(rows.second.intents[0].state_label, '待确认');
  assert.equal(rows.second.runner_complete, false);
});

function writeProjcache(dshHome, sessionId, rows, identity = {}) {
  const dir = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sessionId}.json`), JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: Date.now(), cwd: '', ...identity },
      rows,
    },
  }));
}

test('purpose store validates 18-char limit, persists structure, and inherits across handover', () => {
  const dir = makeTempDir('conductor-purpose-');
  try {
    const store = createPurposeStore(dir);
    assert.equal(normalizePurpose('  修登录超时问题  '), '修登录超时问题');
    assert.equal(normalizePurpose('一二三四五六七八九十一二三四五六七八'), '一二三四五六七八九十一二三四五六七八');
    assert.throws(() => normalizePurpose(''), /不能为空/);
    assert.throws(() => normalizePurpose('一二三四五六七八九十一二三四五六七八九'), /超过 18 个字上限/);

    const saved = store.set('session-a1', {
      purpose: '修复登录超时问题',
      project: 'F:\\demo-repo',
      parentId: 'session-root',
    });
    assert.equal(saved.purpose, '修复登录超时问题');
    assert.equal(saved.project, 'F:/demo-repo');
    assert.equal(saved.parentId, 'session-root');
    assert.ok(saved.updatedAt);

    const disk = JSON.parse(readFileSync(path.join(dir, 'session-purposes.json'), 'utf8'));
    assert.equal(disk['session-a1'].purpose, '修复登录超时问题');
    assert.equal(disk['session-a1'].project, 'F:/demo-repo');
    assert.equal(disk['session-a1'].parentId, 'session-root');

    const aliases = createAliases(dir);
    aliases.link('session-a1', 'session-a2', { origin: 'test' });
    const inherited = store.inherit('session-a1', 'session-a2', { aliases });
    assert.equal(inherited.purpose, '修复登录超时问题');
    assert.equal(inherited.project, 'F:/demo-repo');
    assert.equal(inherited.parentId, 'session-root');
    assert.equal(store.get('session-a2')?.purpose, '修复登录超时问题');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stripHandoverPrefix removes stacked handover prefixes cleanly', () => {
  assert.equal(stripHandoverPrefix('[交接←9e8fa95d] Kali 虚拟机只读分析'), 'Kali 虚拟机只读分析');
  assert.equal(stripHandoverPrefix('[已交接→559f9a4a] [交接←d104e7fe] 破甲能力评估'), '破甲能力评估');
  assert.equal(stripHandoverPrefix('普通标题'), '普通标题');
});

test('extractWaitingState identifies active userQuestions even during openTurn and blocked goals', () => {
  const asking = extractWaitingState({
    turnBoundary: { val: { openTurnStartSeq: 120 } },
    userQuestions: { val: { questions: { active: [{ callId: 'c1', state: 'open', questions: [{ id: 'q1', header: '确认部署方案', question: '是否发布？' }] }], settled: [] } } },
    goal: { val: { current: { goal: { phase: 'active', objective: '发布新版' } } } },
  }, { liveRunning: true, runningJobs: 0 });
  assert.equal(asking.waiting, true);
  assert.equal(asking.reason, '确认部署方案');

  const blocked = extractWaitingState({
    turnBoundary: { val: { openTurnStartSeq: null } },
    userQuestions: { val: { questions: { active: [], settled: [] } } },
    goal: { val: { current: { goal: { phase: 'blocked', blockedReason: { code: 'model-reported', message: '需要你确认范围' } } } } },
  }, { liveRunning: false, runningJobs: 0 });
  assert.equal(blocked.waiting, true);
  assert.equal(blocked.reason, '需要你确认范围');

  const running = extractWaitingState({
    turnBoundary: { val: { openTurnStartSeq: 120 } },
    userQuestions: { val: { questions: { active: [], settled: [] } } },
    goal: { val: { current: { goal: { phase: 'active', objective: '跑任务' } } } },
  }, { liveRunning: true, runningJobs: 2 });
  assert.equal(running.waiting, false);
  assert.equal(running.turnRunning, true);
});

test('buildWorkspaceOverview groups by project, folds handover chains, resolves purpose priority, statuses, unmerged commits and merge_health', async () => {
  const root = makeTempDir('conductor-overview-');
  try {
    const stateDir = path.join(root, 'state');
    const dshHome = path.join(root, 'home');
    const gitRepo = path.join(root, 'repo-alpha');
    const plainDir = path.join(root, 'notes-plain');
    initGitRepo(gitRepo);
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const purposeStore = createPurposeStore(stateDir);
    const mergeHealthStore = createMergeHealthStore(stateDir);
    const aliases = createAliases(stateDir);

    // Chain: s-old -> s-new (purpose set on s-old, inherited/resolved on s-new; has open worktree + blocked merge_health)
    aliases.link('session-old1', 'session-new1', { origin: 'test' });
    purposeStore.set('session-old1', { purpose: '重构鉴权中间件', project: gitRepo, parentId: null });
    // Derived child conversation under session-new1 (purpose from Goal objective)
    purposeStore.set('session-child1', { purpose: '补全鉴权单元测试', project: gitRepo, parentId: 'session-new1' });

    // Persist worktree & job slot
    writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
      [`session-old1::${gitRepo.toLowerCase().replace(/\\/g, '/')}`]: {
        status: 'open',
        repo: gitRepo,
        path: path.join(root, 'wt', 'old1'),
        branch: 'conv/old1',
        base_branch: 'main',
      },
    }));
    writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify({
      slots: {
        [`${gitRepo.toLowerCase().replace(/\\/g, '/')}::_j/1`]: {
          slot_id: '_j/1',
          repo: gitRepo,
          path: path.join(root, 'wt', '_j', '1'),
          status: 'retained',
          retained_reason: 'ignored_clash',
          conv_branch: 'conv/old1',
          session_owner: 'session-old1',
          branch: 'job/old1/1',
          conflict_files: [],
          updated_at: new Date().toISOString(),
        },
      },
    }));
    mergeHealthStore.recordConversationMerge('session-new1', {
      repo: gitRepo, branch: 'conv/old1', base_branch: 'main',
    }, { status: 'blocked', reason: 'checkout_dirty_overlap', files: ['src/auth.js'], count: 1 }, '原目录脏改动重叠');

    const now = Date.now();
    // session-old1 (handed over to session-new1, should fold)
    writeProjcache(dshHome, 'session-old1', {
      title: { val: '[已交接→new1] 旧标题' },
      workingDirectory: { val: gitRepo },
      turnBoundary: { val: { openTurnStartSeq: null } },
      userQuestions: { val: { questions: { active: [], settled: [] } } },
      sessionListMetadata: { val: { blank: false, lastPromptAt: now - 60_000 } },
    }, { cwd: gitRepo });

    // session-new1 (active running with 2 jobs + blocked merge_health)
    writeProjcache(dshHome, 'session-new1', {
      title: { val: '[交接←old1] 旧标题' },
      workingDirectory: { val: gitRepo },
      turnBoundary: { val: { openTurnStartSeq: 42 } },
      userQuestions: { val: { questions: { active: [], settled: [] } } },
      goal: { val: { current: { goal: { phase: 'active', objective: '应该被 codex_purpose 覆盖的目标' } } } },
      sessionListMetadata: { val: { blank: false, lastPromptAt: now - 10_000 } },
    }, { cwd: gitRepo });

    // session-child1 (waiting on user question)
    writeProjcache(dshHome, 'session-child1', {
      title: { val: '子对话标题' },
      workingDirectory: { val: gitRepo },
      turnBoundary: { val: { openTurnStartSeq: 12 } },
      userQuestions: { val: { questions: { active: [{ callId: 'c1', state: 'open', questions: [{ id: 'q1', header: '选择测试范围' }] }], settled: [] } } },
      sessionListMetadata: { val: { blank: false, lastPromptAt: now - 5_000 } },
    }, { cwd: gitRepo });

    // session-goal-only (purpose from Goal objective, Goal complete -> done)
    writeProjcache(dshHome, 'session-goal1', {
      title: { val: '[交接←deadbeef] 杂乱标题' },
      workingDirectory: { val: plainDir },
      turnBoundary: { val: { openTurnStartSeq: null } },
      userQuestions: { val: { questions: { active: [], settled: [] } } },
      goal: { val: { current: { goal: { phase: 'complete', objective: '整理笔记清单\n更多细节' } } } },
      sessionListMetadata: { val: { blank: false, lastPromptAt: now - 30_000 } },
    }, { cwd: plainDir });

    // session-title-only (purpose from stripped title, idle)
    writeProjcache(dshHome, 'session-title1', {
      title: { val: '[交接←abcd1234] 清理历史草稿' },
      workingDirectory: { val: plainDir },
      turnBoundary: { val: { openTurnStartSeq: null } },
      userQuestions: { val: { questions: { active: [], settled: [] } } },
      sessionListMetadata: { val: { blank: false, lastPromptAt: now - 40_000 } },
    }, { cwd: plainDir });

    const conductor = {
      list: async () => ({
        total: 2,
        eof: true,
        jobs: [
          { job_id: 'j1', status: 'running', context: { owner: 'session-old1' } },
          { job_id: 'j2', status: 'running', context: { owner: 'session-new1' } },
        ],
      }),
    };

    const revCountFn = async (_repo, base, branches) => {
      assert.equal(base, 'main');
      assert.deepEqual(branches, ['conv/old1', 'job/old1/1']);
      return 4;
    };

    const overview = await buildWorkspaceOverview({
      stateDirectory: stateDir,
      purposeStore,
      mergeHealthStore,
      aliases,
      conductor,
      dshHome,
      revCountFn,
    });

    assert.equal(overview.projects.length, 2);
    const gitGroup = overview.projects.find((p) => p.is_git);
    const plainGroup = overview.projects.find((p) => !p.is_git);
    assert.ok(gitGroup && plainGroup);

    // Handover chain folded: session-old1 is NOT a separate row
    const ids = gitGroup.conversations.map((c) => c.session_id);
    assert.deepEqual(ids.sort(), ['session-child1', 'session-new1']);

    const new1 = gitGroup.conversations.find((c) => c.session_id === 'session-new1');
    assert.equal(new1.purpose, '重构鉴权中间件');
    assert.equal(new1.purpose_source, 'codex_purpose');
    assert.equal(new1.status, 'running');
    assert.equal(new1.running_jobs, 2);
    assert.equal(new1.unmerged_commits, 4); // 3 conv + 1 job slot
    assert.equal(new1.merge_health.status, 'blocked');
    assert.equal(new1.merge_health.reason, 'checkout_dirty_overlap');
    assert.deepEqual(new1.merge_health.files, ['src/auth.js']);
    assert.equal(new1.merge_health.issues.length, 2); // blocked conv merge + retained slot
    assert.deepEqual(new1.predecessors, ['session-old1']);

    const child1 = gitGroup.conversations.find((c) => c.session_id === 'session-child1');
    assert.equal(child1.status, 'waiting');
    assert.equal(child1.waiting_reason, '选择测试范围');
    assert.equal(child1.parentId, 'session-new1');

    const goal1 = plainGroup.conversations.find((c) => c.session_id === 'session-goal1');
    assert.equal(goal1.purpose, '整理笔记清单');
    assert.equal(goal1.purpose_source, 'goal');
    assert.equal(goal1.status, 'done');

    const title1 = plainGroup.conversations.find((c) => c.session_id === 'session-title1');
    assert.equal(title1.purpose, '清理历史草稿');
    assert.equal(title1.purpose_source, 'title');
    assert.equal(title1.status, 'idle');

    // Attention list includes waiting child1 + blocked new1
    assert.equal(overview.attention.length, 2);
    assert.ok(overview.attention.some((a) => a.session_id === 'session-child1' && a.attention_kind === 'waiting'));
    assert.ok(overview.attention.some((a) => a.session_id === 'session-new1' && a.attention_kind === 'merge_health'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('panel API exposes GET /workspace/overview and validates days query param', async () => {
  let received = null;
  const api = createPanelApi({
    cfg: {},
    conductor: { list: async () => ({ total: 0, jobs: [] }) },
    runtime: { execute: async () => ({}) },
    overview: async ({ days }) => {
      received = days;
      return { generated_at: '2026-12-06T00:00:00.000Z', attention: [], projects: [] };
    },
  });

  const res = await api('GET', `${PANEL_PATH}/workspace/overview`, { days: '7' });
  assert.equal(received, 7);
  assert.deepEqual(res.projects, []);

  await assert.rejects(() => api('GET', `${PANEL_PATH}/workspace/overview`, { days: '0' }), /天数范围/);
  await assert.rejects(() => api('POST', `${PANEL_PATH}/workspace/overview`, {}, {}), (e) => e.status === 405);

  // Verify registerPanel applies same-origin connection.requestRejection to /workspace/overview
  let handler;
  let rejection = 403;
  registerPanel({
    ctx: {
      inject: (_deps, fn) => fn({
        get: (name) => name === 'webServer'
          ? { register: (entry) => { handler = entry.handler; return () => {}; } }
          : name === 'connection'
            ? { requestRejection: () => rejection }
            : undefined,
      }),
    },
    cfg: {},
    conductor: { list: async () => ({ total: 0, jobs: [] }) },
    runtime: { execute: async () => ({}) },
    overview: async () => ({ generated_at: '2026-12-06T00:00:00.000Z', attention: [], projects: [] }),
  });
  const callHttp = async () => {
    let statusCode = 0, body = '';
    const res = { statusCode: 0, setHeader() {}, end(s) { statusCode = this.statusCode; body = s; } };
    await handler({ method: 'GET', url: `${PANEL_PATH}/workspace/overview`, headers: {} }, res);
    return { statusCode, json: JSON.parse(body) };
  };
  assert.equal((await callHttp()).statusCode, 403);
  rejection = undefined;
  const okRes = await callHttp();
  assert.equal(okRes.statusCode, 200);
  assert.deepEqual(okRes.json.projects, []);
});

test('handOver inherits predecessor purpose into successor session and renames cleanly', async () => {
  const dir = makeTempDir('conductor-handover-purpose-');
  try {
    const aliases = createAliases(dir);
    const purposeStore = createPurposeStore(dir);
    purposeStore.set('session-from1', { purpose: '排查网关超时', project: 'F:/gateway', parentId: 'session-root' });

    const renamed = [];
    const agentsMap = new Map();
    const makeAgent = (id, title) => ({
      id,
      status: 'idle',
      session: {
        header: { id, cwd: 'F:/gateway' },
        log: [{ type: 'session/title', data: { title } }],
      },
    });
    agentsMap.set('session-from1', makeAgent('session-from1', '排查网关超时'));

    const controller = {
      resolveAgent: async (id) => ({ agent: agentsMap.get(id) }),
      create: async () => {
        const to = 'session-to1';
        agentsMap.set(to, makeAgent(to, ''));
        return { sessionId: to };
      },
      rename: async ({ sessionId, title }) => { renamed.push({ sessionId, title }); },
      prompt: async () => ({}),
    };
    const ctx = {
      get: (name) => ({
        sessionController: controller,
        agents: agentsMap,
        goals: { get: () => null },
        sessionQuery: { readSession: async () => ({ header: {}, events: [] }) },
      })[name],
    };

    const res = await handOver(ctx, {
      aliases,
      purposeStore,
      directory: dir,
      sessionJobs: async () => [],
      pendingOf: () => ({ unverified: [], needsChanges: [], unreviewed: [], running: [] }),
      since: 0,
      deliverWaitMs: 50,
    }, { from: 'session-from1', origin: 'test', requestedAt: new Date().toISOString() });

    assert.equal(res.status, 'handed_over');
    assert.equal(res.steps.purpose, 'inherited');
    assert.equal(purposeStore.get('session-to1')?.purpose, '排查网关超时');
    assert.equal(purposeStore.get('session-to1')?.project, 'F:/gateway');
    assert.equal(purposeStore.get('session-to1')?.parentId, 'session-root');
    assert.ok(renamed.some((r) => r.sessionId === 'session-to1' && r.title === '排查网关超时'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('codex_purpose tool records purpose + renames DSH title, and merge_health persists blocked merge and clears after recovery', async () => {
  const root = makeTempDir('conductor-e2e-purpose-');
  try {
    const stateDir = path.join(root, 'state');
    const repo = path.join(root, 'repo');
    const wtRoot = path.join(root, 'wts');
    initGitRepo(repo);

    // Create a real conversation worktree with 1 commit modifying app.txt
    const wtPath = path.join(wtRoot, 'repo', 'conv1');
    mkdirSync(path.dirname(wtPath), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'conv/conv1', wtPath, 'main'], { cwd: repo, stdio: 'ignore' });
    writeFileSync(path.join(wtPath, 'app.txt'), 'v2 from worktree\n');
    execFileSync('git', ['add', 'app.txt'], { cwd: wtPath, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'worktree change'], { cwd: wtPath, stdio: 'ignore' });
    const worktreeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtPath, encoding: 'utf8' }).trim();

    mkdirSync(stateDir, { recursive: true });
    const wtKey = `session-conv1::${repo.toLowerCase().replace(/\\/g, '/')}`;
    writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
      [wtKey]: {
        status: 'open',
        repo,
        path: wtPath,
        branch: 'conv/conv1',
        base_branch: 'main',
        links: [],
      },
    }));

    // Dirty the same file in main checkout to force checkout_dirty_overlap
    writeFileSync(path.join(repo, 'app.txt'), 'local dirty edit\n');

    const tools = new Map();
    const renamed = [];
    const intervals = [];
    const ctx = {
      tools: {
        register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
        guard: () => () => {},
      },
      on: () => () => {},
      effect: (fn) => { const d = fn(); return () => d?.(); },
      inject: () => () => {},
      logger: { info: () => {}, warn: () => {} },
      get: (name) => {
        if (name === 'sessionController') return { rename: async (req) => { renamed.push(req); } };
        if (name === 'sessions') return new Map([['session-conv1', { header: { id: 'session-conv1', cwd: repo } }]]);
        return undefined;
      },
    };

    const origSetInterval = globalThis.setInterval;
    globalThis.setInterval = (fn, ms) => {
      intervals.push({ fn, ms });
      return { unref: () => {} };
    };
    const origClearInterval = globalThis.clearInterval;
    globalThis.clearInterval = () => {};

    try {
      apply(ctx, {
        stateDir,
        workspaces: [repo],
        worktree: { repos: [repo], root: wtRoot, perJob: false },
      }, async () => ({ total: 1, next_offset: null, jobs: [{
        job_id: 'purpose-1', status: 'completed', cwd: wtPath, scope: ['app.txt'],
        verification_status: 'verified', worktree_commit: worktreeCommit,
        context: { owner: 'session-conv1', write: true, worktree_repo: repo, worktree_path: wtPath, worktree_branch: 'conv/conv1' },
      }] }));
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }

    // 1. Test codex_purpose tool
    const purposeTool = tools.get('codex_purpose');
    assert.ok(purposeTool, 'codex_purpose should be registered');
    const pRes = await purposeTool.execute({ purpose: '改造合并健康监控' }, {
      agent: { id: 'session-conv1', session: { header: { id: 'session-conv1', cwd: repo } } },
    });
    assert.equal(pRes.status, 'ok');
    assert.equal(pRes.purpose, '改造合并健康监控');
    assert.equal(pRes.renamed, true);
    assert.equal(renamed.length, 1);
    assert.deepEqual(renamed[0], { sessionId: 'session-conv1', title: '改造合并健康监控' });

    const savedPurposes = JSON.parse(readFileSync(path.join(stateDir, 'session-purposes.json'), 'utf8'));
    assert.equal(savedPurposes['session-conv1'].purpose, '改造合并健康监控');

    // 2. Trigger codex_worktree merge while original repo is dirty -> blocked & persisted to merge-health.json
    const wtTool = tools.get('codex_worktree');
    assert.ok(wtTool, 'codex_worktree should be registered');
    const blockedRes = await wtTool.execute({ action: 'merge' }, { agent: { id: 'session-conv1' } });
    assert.equal(blockedRes.worktrees[0].status, 'blocked');
    assert.equal(blockedRes.worktrees[0].reason, 'checkout_dirty_overlap');

    const healthAfterBlock = JSON.parse(readFileSync(path.join(stateDir, 'merge-health.json'), 'utf8'));
    const blockedEntries = Object.values(healthAfterBlock.entries);
    assert.equal(blockedEntries.length, 1);
    assert.equal(blockedEntries[0].status, 'blocked');
    assert.equal(blockedEntries[0].reason, 'checkout_dirty_overlap');
    assert.deepEqual(blockedEntries[0].files, ['app.txt']);

    // 3. Clean original repo and run the periodic reconcile timer -> auto-merges and clears merge-health.json
    execFileSync('git', ['checkout', '--', 'app.txt'], { cwd: repo, stdio: 'ignore' });
    const reconcileTimer = intervals.find((t) => t.ms >= 60_000);
    assert.ok(reconcileTimer, 'periodic reconcile timer should be registered');
    reconcileTimer.fn();

    // Full-suite Git contention can exceed four seconds; still require the real merge to finish.
    let cleared = false;
    for (let i = 0; i < 300; i++) {
      const h = JSON.parse(readFileSync(path.join(stateDir, 'merge-health.json'), 'utf8'));
      if (Object.keys(h.entries).length === 0) { cleared = true; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(cleared, true, 'merge-health.json should be cleared after auto-recovery merge');
    assert.equal(readFileSync(path.join(repo, 'app.txt'), 'utf8').trim(), 'v2 from worktree');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
