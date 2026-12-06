import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.mjs';
import { openWorktree } from './worktree.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'conductor-intent-gate-test-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

const commitAll = (dir, message) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD').trim();
};

function userEvent(text, { time = Date.now(), source = { kind: 'user', principal: { kind: 'owner' } } } = {}) {
  return {
    type: 'user/message',
    time,
    data: {
      role: 'user',
      source,
      content: [{ type: 'text', text }],
    },
  };
}

function createHarness({
  workDir,
  stateDir,
  sessionId = 'session-ig01',
  log = [],
  worktree = undefined,
  directSessions = null,
  onStart = null,
  launchGemini = null,
} = {}) {
  mkdirSync(workDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  if (Array.isArray(directSessions)) {
    writeFileSync(path.join(stateDir, 'direct-sessions.json'), JSON.stringify({ sessions: directSessions }));
  }

  const tools = new Map();
  const dispatched = [];
  const jobsById = new Map();
  let jobSeq = 0;
  let systemPromptSection = null;

  const runner = async (_cfg, argv, opts = {}) => {
    const cmd = argv[0];
    if (cmd === 'start') {
      const payload = JSON.parse(opts.stdin || '{}');
      const cwdIdx = argv.indexOf('--cwd');
      const startedCwd = cwdIdx >= 0 ? argv[cwdIdx + 1] : (payload.cwd ?? workDir);
      const id = `20261207-05000${++jobSeq}-ig000${jobSeq}`;
      dispatched.push({ id, cwd: startedCwd, payload, context: payload.context });
      const custom = typeof onStart === 'function' ? await onStart({ id, payload }) : null;
      const job = {
        job_id: id,
        status: custom?.status ?? 'running',
        execution_status: custom?.execution_status ?? custom?.status ?? 'running',
        verification_status: custom?.verification_status ?? 'unreviewed',
        cwd: startedCwd,
        thread_id: `th-${id}`,
        context: payload.context,
        ...(custom?.extra ?? {}),
      };
      jobsById.set(id, job);
      return custom?.startReturn ?? { status: 'started', job_id: id, thread_id: `th-${id}` };
    }
    if (cmd === 'list') {
      const statusIdx = argv.indexOf('--status');
      const statusFilter = statusIdx >= 0 ? argv[statusIdx + 1] : null;
      const list = [...jobsById.values()].filter((j) => !statusFilter || (j.execution_status ?? j.status) === statusFilter);
      return { status: 'completed', jobs: list, total: list.length, eof: true };
    }
    if (cmd === 'status') {
      const id = argv[1];
      return jobsById.get(id) ?? { status: 'failed', error_kind: 'unknown_job', job_id: id };
    }
    if (cmd === 'review') {
      const id = argv[1];
      const reviewPayload = JSON.parse(opts.stdin || '{}');
      const job = jobsById.get(id);
      if (!job) return { status: 'failed', error_kind: 'unknown_job', job_id: id };
      job.verification_status = reviewPayload.status || 'verified';
      job.review_status = job.verification_status;
      return { ...job, appended: true };
    }
    return { status: 'completed', jobs: [] };
  };

  const sessionObj = { header: { id: sessionId, cwd: workDir }, log };
  const agentObj = { id: sessionId, session: sessionObj };
  const ctx = {
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard: () => () => {},
    },
    on: () => () => {},
    effect: () => () => {},
    inject: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    get: (name) => {
      if (name === 'sessions') return new Map([[sessionId, sessionObj]]);
      if (name === 'agents') return { list: () => [agentObj], get: (id) => (id === sessionId ? agentObj : undefined) };
      if (name === 'systemPrompt') return { section: (def) => { systemPromptSection = def; return () => {}; } };
      return undefined;
    },
  };

  let geminiLaunched = false;
  const defaultGeminiLaunch = () => {
    geminiLaunched = true;
    throw new Error('mock_gemini_reached');
  };

  apply(ctx, {
    stateDir,
    workspaces: [workDir],
    closeoutGuard: false,
    autoVerify: 'off',
    taskBriefGuard: 'off',
    ...(worktree ? { worktree } : {}),
    gemini: { command: 'C:\\Users\\fixture\\AppData\\Local\\agy\\bin\\agy.exe' },
  }, runner, launchGemini ?? defaultGeminiLaunch);

  const exec = { agent: agentObj };
  return {
    tools,
    dispatched,
    jobsById,
    exec,
    wasGeminiLaunched: () => geminiLaunched,
    getSystemPrompt: () => systemPromptSection?.text?.({ scope: { id: sessionId } }) ?? '',
  };
}

test('intent gate blocks 0-intent write dispatches (codex_run, codex_run_batch, gemini_write) when human utterances exist, attaching recent 3 verbatim excerpts', async () => {
  const root = path.join(tmp, 'gate-blocks');
  const workDir = path.join(root, 'work');
  const stateDir = path.join(root, 'state');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(path.join(workDir, 'src.md'), '# source\n');

  const u2Long = '请把登录模块的会话超时检查和退出清理逻辑全部重构一遍，同时补充边界单元测试，确保在断网重连场景下不会遗留脏状态或重复扣费记录。';
  const expectedU2Excerpt = Array.from(u2Long).slice(0, 60).join('');
  assert.equal(Array.from(expectedU2Excerpt).length, 60);

  const log = [
    userEvent('第一条很早之前的背景说明，不应出现在最近三条里', { time: 1000 }),
    userEvent('[conductor 维护通知] 自动消息不应计入人类原话', { time: 1500, source: { kind: 'user', via: 'codex-conductor' } }),
    userEvent(u2Long, { time: 2000 }),
    userEvent('把超时时间改成 30 秒，别忘了补日志', { time: 3000 }),
    userEvent('系统注入消息不应计入', { time: 3500, source: { kind: 'system' } }),
    userEvent('全部搞定', { time: 4000 }),
  ];

  const h = createHarness({ workDir, stateDir, sessionId: 'session-ig-block', log });
  const runTool = h.tools.get('codex_run');
  const batchTool = h.tools.get('codex_run_batch');
  const geminiTool = h.tools.get('gemini_write');
  const intentTool = h.tools.get('codex_intent');

  // 1) codex_run write=true rejected with required copy & recent 3 verbatim excerpts
  let caughtErr;
  await assert.rejects(
    () => runTool.execute({
      task: '重构登录超时检查并补单测',
      acceptance: ['单测全部通过'],
      write: true,
      cwd: workDir,
    }, h.exec),
    (err) => {
      caughtErr = err.message;
      return true;
    },
  );
  assert.match(caughtErr, /本对话还没有目的/);
  assert.match(caughtErr, /codex_intent\(action="open"\)/);
  assert.match(caughtErr, /source_utterance/);
  assert.match(caughtErr, /quote/);
  assert.match(caughtErr, /intent_id/);
  assert.ok(caughtErr.includes('u2') && caughtErr.includes(expectedU2Excerpt), 'must include u2 verbatim 60-char excerpt');
  assert.ok(!caughtErr.includes(u2Long), 'u2 excerpt must be truncated to 60 chars');
  assert.ok(caughtErr.includes('u3') && caughtErr.includes('把超时时间改成 30 秒，别忘了补日志'), 'must include u3 verbatim');
  assert.ok(caughtErr.includes('u4') && caughtErr.includes('全部搞定'), 'must include u4 verbatim');
  assert.ok(!caughtErr.includes('u1：') && !caughtErr.includes('第一条很早之前'), 'must only attach recent 3 human utterances');
  assert.ok(!caughtErr.includes('维护通知') && !caughtErr.includes('系统注入消息'), 'must ignore non-human messages');
  assert.equal(h.dispatched.length, 0);

  // 2) codex_run_batch write item rejected by gate
  const batchRes = await batchTool.execute({
    jobs: [{
      task: '修改登录清理逻辑',
      acceptance: ['逻辑正确'],
      write: true,
      cwd: workDir,
    }],
  }, h.exec);
  assert.equal(batchRes.succeeded, 0);
  assert.equal(batchRes.failed, 1);
  assert.match(batchRes.results[0].error, /本对话还没有目的/);
  assert.match(batchRes.results[0].error, /codex_intent\(action="open"\)/);

  // 3) gemini_write rejected by gate
  await assert.rejects(
    () => geminiTool.execute({
      prompt: '写一份重构说明',
      sources: ['src.md'],
      output: 'out.md',
      cwd: workDir,
      background: false,
    }, h.exec),
    (err) => err.message.includes('本对话还没有目的') && err.message.includes('codex_intent(action="open")'),
  );

  // 4) After opening I1 referencing u2, write dispatch passes and attaches I1
  const opened = await intentTool.execute({
    action: 'open',
    source_utterance: 'u2',
    quote: '登录模块的会话超时检查和退出清理逻辑全部重构一遍',
    tag: '超时和清理重构',
  }, h.exec);
  assert.equal(opened.intent.id, 'I1');

  const ok = await runTool.execute({
    task: '重构登录超时检查并补单测',
    acceptance: ['单测全部通过'],
    write: true,
    cwd: workDir,
  }, h.exec);
  assert.ok(ok.job_id);
  assert.equal(h.dispatched[0].context.routing.intent_id, 'I1');
});

test('intent gate allows exempt paths: read-only, 0 human utterances, direct mode, codex_continue, codex_verify, and auto-resolve', async () => {
  // 1) Read-only dispatch allowed even with 0 intents & human utterances
  {
    const root = path.join(tmp, 'exempt-readonly');
    const h = createHarness({
      workDir: path.join(root, 'work'),
      stateDir: path.join(root, 'state'),
      sessionId: 'session-ig-ro',
      log: [userEvent('先帮我只读查一下配置')],
    });
    const res = await h.tools.get('codex_run').execute({
      task: '只读检查项目配置文件并列出所有关键项',
      acceptance: ['列出配置项'],
      write: false,
      cwd: path.join(root, 'work'),
    }, h.exec);
    assert.ok(res.job_id);
    assert.equal(h.dispatched[0].context.routing?.intent_id, undefined);
  }

  // 2) 0 human utterances (only machine/via messages) allowed for write=true
  {
    const root = path.join(tmp, 'exempt-no-human');
    const h = createHarness({
      workDir: path.join(root, 'work'),
      stateDir: path.join(root, 'state'),
      sessionId: 'session-ig-nohuman',
      log: [
        userEvent('[conductor 维护通知] 夜间自动推进', { source: { kind: 'user', via: 'codex-conductor' } }),
        userEvent('继续。', { source: { kind: 'user', rpcId: 'handover-1' } }),
        userEvent('后台系统消息', { source: { kind: 'system' } }),
      ],
    });
    const res = await h.tools.get('codex_run').execute({
      task: '自动维护修复脚本并检查执行状态',
      acceptance: ['修复完成'],
      write: true,
      cwd: path.join(root, 'work'),
    }, h.exec);
    assert.ok(res.job_id);
  }

  // 3) direct mode session allowed for write=true and gemini_write
  {
    const root = path.join(tmp, 'exempt-direct');
    const workDir = path.join(root, 'work');
    mkdirSync(workDir, { recursive: true });
    writeFileSync(path.join(workDir, 'src.md'), '# src\n');
    const h = createHarness({
      workDir,
      stateDir: path.join(root, 'state'),
      sessionId: 'session-ig-direct',
      log: [userEvent('直接帮我改好这个脚本')],
      directSessions: ['session-ig-direct'],
    });
    const res = await h.tools.get('codex_run').execute({
      task: '直接修改脚本参数并运行确认结果',
      acceptance: ['参数更新完成'],
      write: true,
      cwd: workDir,
    }, h.exec);
    assert.ok(res.job_id);

    const gem = await h.tools.get('gemini_write').execute({
      prompt: '写一段简短说明',
      sources: ['src.md'],
      output: 'direct-out.md',
      cwd: workDir,
      background: false,
    }, h.exec);
    assert.ok(gem && typeof gem === 'object', 'direct mode gemini_write must bypass intent gate without throwing');
    assert.ok(!String(gem.error ?? '').includes('本对话还没有目的'));
  }

  // 4) codex_continue and codex_verify inherit parent intent_id (and do not hit 0-intent gate)
  {
    const root = path.join(tmp, 'exempt-continue-verify');
    const workDir = path.join(root, 'work');
    const h = createHarness({
      workDir,
      stateDir: path.join(root, 'state'),
      sessionId: 'session-ig-cv',
      log: [userEvent('修复导出脚本')],
    });
    const parentId = '20261207-040001-legacy1';
    h.jobsById.set(parentId, {
      job_id: parentId,
      status: 'completed',
      execution_status: 'completed',
      verification_status: 'needs_changes',
      cwd: workDir,
      log_dir: path.join(root, 'logs'),
      thread_id: 'th-legacy1',
      sandbox: 'workspace-write',
      context: {
        owner: 'session-ig-cv',
        write: true,
        task: '修复导出脚本',
        acceptance: ['脚本成功输出 CSV'],
      },
      report: {
        summary: '完成初版',
        criteria: [{ criterion: '脚本成功输出 CSV', status: 'not_met', evidence: '缺字段' }],
        files_changed: ['export.mjs'],
        blockers: [{ id: 'b1', kind: 'implementation', description: '缺列', question: '' }],
        unresolved: [],
        deviations: [],
      },
    });

    const cont = await h.tools.get('codex_continue').execute({
      job_id: parentId,
      resolution: '补齐缺失的导出列后重新运行校验',
    }, h.exec);
    assert.ok(cont.job_id, 'codex_continue must not be blocked by 0-intent gate');

    const ver = await h.tools.get('codex_verify').execute({
      job_id: parentId,
    }, h.exec);
    assert.ok(ver.job_id, 'codex_verify must not be blocked by 0-intent gate');
  }

  // 5) auto-resolve conflict dispatch (carries intent_id & bypasses resolveDispatchIntentId) is never blocked
  {
    const root = path.join(tmp, 'exempt-autoresolve');
    const repo = path.join(root, 'repo');
    const stateDir = path.join(root, 'state');
    const wtRoot = path.join(root, 'wts');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'conflict.txt'), 'base-line\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'core.autocrlf', 'false');
    commitAll(repo, 'init');

    const h = createHarness({
      workDir: repo,
      stateDir,
      sessionId: 'session-ig-ar01',
      log: [userEvent('修改冲突文件完成功能')],
      worktree: { repos: [repo], root: wtRoot, perJob: true },
    });

    const opened = await h.tools.get('codex_intent').execute({
      action: 'open',
      quote: '修改冲突文件完成功能',
      tag: '改冲突文件',
    }, h.exec);
    assert.equal(opened.intent.id, 'I1');

    // Dispatch a write job for I1 so conv worktree and intent/ig-ar01/I1 are created
    const run1 = await h.tools.get('codex_run').execute({
      task: '更新 src/conflict.txt 内容',
      acceptance: ['文件已更新'],
      write: true,
      cwd: repo,
      scope: [path.join(repo, 'src', 'conflict.txt')],
      intent_id: 'I1',
    }, h.exec);
    assert.ok(run1.job_id);
    const slotPath = h.dispatched[0].cwd;
    const intentBranch = h.dispatched[0].context.routing.worktree_intent_branch;
    assert.ok(intentBranch && intentBranch.endsWith('/I1'));

    // Commit on job branch & settle via codex_status so conductor merges job -> intentBranch, records intent-commits.json, and recycles slot
    writeFileSync(path.join(slotPath, 'src', 'conflict.txt'), 'intent-line\n');
    const jobSha = commitAll(slotPath, `job ${run1.job_id}`);
    const j1 = h.jobsById.get(run1.job_id);
    j1.status = 'completed';
    j1.execution_status = 'completed';
    j1.worktree_commit = jobSha;
    j1.report = {
      summary: '已更新 conflict.txt',
      criteria: [{ criterion: '文件已更新', status: 'met', evidence: '已修改' }],
      files_changed: ['src/conflict.txt'],
      blockers: [],
      unresolved: [],
      deviations: [],
    };
    await h.tools.get('codex_status').execute({ job_id: run1.job_id, wait_seconds: 0 }, h.exec);
    // Advance main with conflicting line
    writeFileSync(path.join(repo, 'src', 'conflict.txt'), 'main-conflicting-line\n');
    commitAll(repo, 'main conflicting change');

    const beforeCount = h.dispatched.length;
    await h.tools.get('codex_review').execute({
      job_id: run1.job_id,
      status: 'verified',
      criteria: [{ index: 1, status: 'met', evidence: '核对完成' }],
      notes: '通过',
    }, h.exec);

    assert.equal(h.dispatched.length, beforeCount + 1, 'auto-resolve write job must be dispatched without gate blocking');
    assert.equal(h.dispatched[beforeCount].context.routing.auto_resolve, true);
    assert.equal(h.dispatched[beforeCount].context.routing.intent_id, 'I1');
  }
});

test('conv-ahead safety (item 2): gate blocks when conv does not exist or ahead==0, allows when conv is ahead of main, and blocks again after conv merges', async () => {
  const root = path.join(tmp, 'conv-ahead');
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const wtRoot = path.join(root, 'wts');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(repo, 'src', 'app.txt'), 'v1\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  commitAll(repo, 'initial');

  const sessionId = 'session-ca010203';
  const openedWt = await openWorktree({ repo, root: wtRoot, owner: sessionId });
  const wtKey = `${sessionId}::${repo}`;
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [wtKey]: { status: 'open', repo, ...openedWt, at: new Date().toISOString() },
  }));

  const h = createHarness({
    workDir: repo,
    stateDir,
    sessionId,
    log: [userEvent('重构导出模块并补齐边界测试')],
    worktree: { repos: [repo], root: wtRoot, perJob: true },
  });
  const runTool = h.tools.get('codex_run');

  // Case A: conv branch exists but ahead === 0 -> gate BLOCKS
  await assert.rejects(
    () => runTool.execute({
      task: '补充导出模块参数校验并运行回归测试',
      acceptance: ['校验通过'],
      write: true,
      cwd: repo,
    }, h.exec),
    (err) => err.message.includes('本对话还没有目的'),
    'must block when conv/<tag> has 0 commits ahead of main',
  );

  // Case B: conv branch is ahead of main (unmerged commit on conv/<tag>) -> gate ALLOWS
  writeFileSync(path.join(openedWt.path, 'src', 'app.txt'), 'v2-from-conv\n');
  const convSha = commitAll(openedWt.path, 'legacy conv commit');
  assert.equal(Number(git(repo, 'rev-list', '--count', `main..${openedWt.branch}`).trim()), 1);

  const allowed = await runTool.execute({
    task: '接着 conv 分支继续改导出模块',
    acceptance: ['改动生效'],
    write: true,
    cwd: repo,
  }, h.exec);
  assert.ok(allowed.job_id, 'must allow legacy conv write when conv/<tag> is ahead of main');
  assert.equal(h.dispatched[0].context.routing?.intent_id, undefined);

  // Case C: after conv/<tag> merges into main (ahead === 0 again) -> gate BLOCKS again
  git(repo, 'merge', '--ff-only', convSha);
  assert.equal(Number(git(repo, 'rev-list', '--count', `main..${openedWt.branch}`).trim()), 0);

  await assert.rejects(
    () => runTool.execute({
      task: '合并回主线后再派新写入单做进一步调整',
      acceptance: ['改动生效'],
      write: true,
      cwd: repo,
    }, h.exec),
    (err) => err.message.includes('本对话还没有目的'),
    'must block again once conv/<tag> is merged back to main',
  );

  // Case D: conv branch does not exist -> gate BLOCKS
  git(repo, 'worktree', 'remove', '--force', openedWt.path);
  git(repo, 'branch', '-D', openedWt.branch);
  await assert.rejects(
    () => runTool.execute({
      task: '删除对话分支后再派新写入单验证门禁',
      acceptance: ['改动生效'],
      write: true,
      cwd: repo,
    }, h.exec),
    (err) => err.message.includes('本对话还没有目的'),
    'must block when conv/<tag> branch does not exist',
  );
});

test('three error messages, tool intent_id descriptions, PLANNER_WORKFLOW front-loading, and missing-intent reminder', async () => {
  const root = path.join(tmp, 'copy-and-prompt');
  const workDir = path.join(root, 'work');
  const stateDir = path.join(root, 'state');
  const h = createHarness({
    workDir,
    stateDir,
    sessionId: 'session-ig-copy',
    log: [userEvent('先把导出脚本跑通，之后再把登录校验也补上')],
    onStart: ({ id, payload }) => ({
      status: 'completed',
      execution_status: 'completed',
      startReturn: {
        status: 'completed',
        job_id: id,
        thread_id: `th-${id}`,
        cwd: payload.cwd ?? workDir,
        context: payload.context,
        report: {
          summary: '完成',
          criteria: [{ criterion: '执行成功', status: 'met', evidence: 'ok' }],
          files_changed: [],
          blockers: [],
          unresolved: [],
          deviations: [],
        },
      },
    }),
  });

  const runTool = h.tools.get('codex_run');
  const batchTool = h.tools.get('codex_run_batch');
  const geminiTool = h.tools.get('gemini_write');
  const intentTool = h.tools.get('codex_intent');

  // 1) Error copy: nonexistent intent_id when 0 active intents guides open first
  await assert.rejects(
    () => runTool.execute({
      task: '导出脚本测试',
      acceptance: ['执行成功'],
      write: true,
      cwd: workDir,
      intent_id: 'I1',
    }, h.exec),
    (err) =>
      err.message.includes('目的 I1 不存在') &&
      err.message.includes('codex_intent(action="open")') &&
      err.message.includes('再传返回的 intent_id'),
  );

  // 2) Error copy: sole intent done -> new demand opens new intent, reuse only if user explicitly says supplement
  await intentTool.execute({ action: 'open', quote: '先把导出脚本跑通', tag: '导出脚本跑通' }, h.exec);
  const r1 = await runTool.execute({
    task: '跑通导出脚本并核对输出结果文件',
    acceptance: ['执行成功'],
    write: true,
    cwd: workDir,
  }, h.exec);
  const j1 = h.jobsById.get(r1.job_id);
  j1.status = 'completed';
  j1.execution_status = 'completed';
  j1.verification_status = 'verified';
  j1.merged_to_main = true;

  let doneSingleErr = '';
  await assert.rejects(
    () => runTool.execute({
      task: '改登录校验',
      acceptance: ['执行成功'],
      write: true,
      cwd: workDir,
    }, h.exec),
    (err) => {
      doneSingleErr = err.message;
      return true;
    },
  );
  assert.match(doneSingleErr, /用户提的新需求请先调用 codex_intent\(action="open"\) 新开目的/);
  assert.match(doneSingleErr, /只有用户原话明确说是目的 1 的补充时，才显式传 intent_id="I1"/);
  assert.ok(!doneSingleErr.includes('若确属该目的的后续补充'), 'must not frame I1 reuse as default escape hatch');

  // Also check multiple intents all done/ready_to_merge
  await intentTool.execute({ action: 'open', quote: '把登录校验也补上', tag: '登录校验补上' }, h.exec);
  const r2 = await runTool.execute({
    task: '补充登录校验逻辑并验证用例通过',
    acceptance: ['执行成功'],
    write: true,
    cwd: workDir,
    intent_id: 'I2',
  }, h.exec);
  const j2 = h.jobsById.get(r2.job_id);
  j2.status = 'completed';
  j2.execution_status = 'completed';
  j2.verification_status = 'verified';
  j2.merged_to_main = true;

  let doneMultiErr = '';
  await assert.rejects(
    () => runTool.execute({
      task: '再做第三个需求',
      acceptance: ['执行成功'],
      write: true,
      cwd: workDir,
    }, h.exec),
    (err) => {
      doneMultiErr = err.message;
      return true;
    },
  );
  assert.match(doneMultiErr, /用户提的新需求请先调用 codex_intent\(action="open"\) 新开目的/);
  assert.match(doneMultiErr, /只有用户原话明确说是某个目的 N 的补充时，才显式传 intent_id="I<N>"/);

  // 3) Parameter descriptions no longer say "只有 2 个以上才必填" / "2 个及以上活跃目的时"
  for (const [name, tool] of [['codex_run', runTool], ['codex_run_batch', batchTool], ['gemini_write', geminiTool]]) {
    const desc = tool.parameters.properties.intent_id.description;
    assert.ok(!desc.includes('2 个及以上活跃目的'), `${name} intent_id description must not say >=2 active intents only`);
    assert.ok(desc.includes('codex_intent(action="open")'), `${name} intent_id description should mention codex_intent(action="open")`);
  }

  // 4) PLANNER_WORKFLOW front-loads the 2 short intent rules at the top
  const prompt = h.getSystemPrompt();
  const wfStart = prompt.indexOf('## 并行派单与核验');
  assert.ok(wfStart >= 0, 'PLANNER_WORKFLOW heading must exist');
  const wfTop = prompt.slice(wfStart, wfStart + 260);
  assert.match(wfTop, /派写入单前，本对话还没有目的就先调用 codex_intent\(action="open"\) 引用用户原话/);
  assert.match(wfTop, /用户提出新需求或新一批目标时开新目的，不复用已完成的旧目的/);

  // 5) Missing-intent reminder appears on completed write job without intent_id
  const hNoHuman = createHarness({
    workDir: path.join(root, 'work2'),
    stateDir: path.join(root, 'state2'),
    sessionId: 'session-ig-rem',
    log: [],
    onStart: ({ id, payload }) => ({
      status: 'completed',
      execution_status: 'completed',
      startReturn: {
        status: 'completed',
        job_id: id,
        thread_id: `th-${id}`,
        cwd: payload.cwd,
        context: payload.context,
        report: {
          summary: '完成',
          criteria: [{ criterion: '执行成功', status: 'met', evidence: 'ok' }],
          files_changed: [],
          blockers: [],
          unresolved: [],
          deviations: [],
        },
      },
    }),
  });
  const unlinked = await hNoHuman.tools.get('codex_run').execute({
    task: '无原话自动写单任务执行与落盘检查',
    acceptance: ['执行成功'],
    write: true,
    cwd: path.join(root, 'work2'),
  }, hNoHuman.exec);
  assert.match(unlinked.next, /codex_intent\(action="open"\)/, 'completed write job without intent_id must include reminder');
});
