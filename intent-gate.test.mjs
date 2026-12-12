import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { apply } from './index.mjs';
import { openWorktree, ensureIntentBranch, acquireJobWorktree } from './worktree.mjs';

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
  workspaces = null,
  stateDir,
  sessionId = 'session-ig01',
  log = [],
  worktree = undefined,
  directSessions = null,
  onStart = null,
  launchGemini = null,
  geminiAction = null,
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
      const parentIdx = argv.indexOf('--parent-job') >= 0 ? argv.indexOf('--parent-job') : argv.indexOf('--parent');
      const parentFilter = parentIdx >= 0 ? argv[parentIdx + 1] : null;
      const contIdx = argv.indexOf('--continuation-of');
      const contFilter = contIdx >= 0 ? argv[contIdx + 1] : null;
      const list = [...jobsById.values()].filter((j) =>
        (!statusFilter || (j.execution_status ?? j.status) === statusFilter) &&
        (!parentFilter || j.parent_job_id === parentFilter || j.context?.continuation?.parent_job_id === parentFilter) &&
        (!contFilter || j.context?.continuation?.parent_job_id === contFilter));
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
  const defaultGeminiLaunch = (_command, argv, options) => {
    geminiLaunched = true;
    const child = new EventEmitter();
    Object.assign(child, {
      argv,
      env: options?.env,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() { setImmediate(() => this.emit('close', null)); return true; },
    });
    child.stdin.resume();
    child.stdin.on('finish', () => setImmediate(() => {
      if (typeof geminiAction === 'function') {
        geminiAction({ child, cwd: options?.cwd ?? workDir });
        return;
      }
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 1);
    }));
    return child;
  };

  apply(ctx, {
    stateDir,
    workspaces: workspaces ?? [workDir],
    closeoutGuard: false,
    broadScopeGuard: false,
    autoVerify: 'off',
    taskBriefGuard: 'off',
    ...(worktree ? { worktree } : {}),
    gemini: { command: 'C:\\Users\\fixture\\AppData\\Local\\agy\\bin\\agy.exe', timeoutSeconds: 5, idleTimeoutSeconds: 5 },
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
      geminiAction: ({ child, cwd }) => {
        const out = path.join(cwd, 'direct-out.md');
        writeFileSync(out, '直接模式写入的正文。\n');
        child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: out } } } }) + '\n');
        child.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '已写入' } }) + '\n');
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      },
    });
    const res = await h.tools.get('codex_run').execute({
      task: '直接修改脚本参数并运行确认结果',
      acceptance: ['参数更新完成'],
      write: true,
      cwd: workDir,
    }, h.exec);
    assert.ok(res.job_id);
    // Complete the Codex writer so gemini_write directory write lock does not reject before launch
    const runningDirectJob = h.jobsById.get(res.job_id);
    runningDirectJob.status = 'completed';
    runningDirectJob.execution_status = 'completed';

    const gem = await h.tools.get('gemini_write').execute({
      prompt: '根据素材写一段简短说明，不要编造事实。',
      sources: ['src.md'],
      output: 'direct-out.md',
      cwd: workDir,
      background: false,
    }, h.exec);
    assert.equal(h.wasGeminiLaunched(), true, 'direct mode gemini_write must bypass intent gate and launch Gemini');
    assert.equal(gem.status, 'completed');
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

  // Case C: after Case B's slot settles and conv/<tag> merges into main (ahead === 0, no blocking legacy slot) -> gate BLOCKS again
  const allowedJob = h.jobsById.get(allowed.job_id);
  allowedJob.status = 'completed';
  allowedJob.execution_status = 'completed';
  await h.tools.get('codex_status').execute({ job_id: allowed.job_id, wait_seconds: 0 }, h.exec);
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

  // 4) PLANNER_WORKFLOW front-loads the 2 short intent rules (with legacy conv clause from M4)
  const prompt = h.getSystemPrompt();
  const wfStart = prompt.indexOf('## 并行派单与核验');
  assert.ok(wfStart >= 0, 'PLANNER_WORKFLOW heading must exist');
  const wfTop = prompt.slice(wfStart, wfStart + 320);
  assert.match(wfTop, /派写入单前，本对话还没有目的就先调用 codex_intent\(action="open"\) 引用用户原话；旧分支还有未合并改动时，先把旧单结案合并，再开新目的。/);
  assert.match(wfTop, /用户提出新需求或新一批目标时开新目的，不复用已完成的旧目的/);

  // 5) M4: missing-intent reminder is suppressed for 0-utterance, directMode, and legacy conv bypass,
  //    but shown when a completed non-git write job lacks intent_id in a normal human session (e.g. codex_continue on legacy job).
  const completedStart = ({ id, payload }) => ({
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
  });

  // 5a: 0 human utterances -> NO missing-intent reminder
  const hNoHuman = createHarness({
    workDir: path.join(root, 'work-nohuman'),
    stateDir: path.join(root, 'state-nohuman'),
    sessionId: 'session-ig-rem-nh',
    log: [],
    onStart: completedStart,
  });
  const unlinkedNoHuman = await hNoHuman.tools.get('codex_run').execute({
    task: '无原话自动写单任务执行与落盘检查',
    acceptance: ['执行成功'],
    write: true,
    cwd: path.join(root, 'work-nohuman'),
  }, hNoHuman.exec);
  assert.doesNotMatch(unlinkedNoHuman.next, /本次写入单未绑定目的/, '0-utterance session must not emit missingIntent reminder');

  // 5b: directMode -> NO missing-intent reminder
  const hDirect = createHarness({
    workDir: path.join(root, 'work-direct'),
    stateDir: path.join(root, 'state-direct'),
    sessionId: 'session-ig-rem-direct',
    log: [userEvent('直接改好这个文件')],
    directSessions: ['session-ig-rem-direct'],
    onStart: completedStart,
  });
  const unlinkedDirect = await hDirect.tools.get('codex_run').execute({
    task: 'direct 模式下的写单执行与落盘检查',
    acceptance: ['执行成功'],
    write: true,
    cwd: path.join(root, 'work-direct'),
  }, hDirect.exec);
  assert.doesNotMatch(unlinkedDirect.next, /本次写入单未绑定目的/, 'directMode session must not emit missingIntent reminder');

  // 5c: legacy conv ahead bypass -> NO missing-intent reminder
  const convRemRepo = path.join(root, 'repo-conv-rem');
  const convRemState = path.join(root, 'state-conv-rem');
  const convRemWtRoot = path.join(root, 'wts-conv-rem');
  mkdirSync(path.join(convRemRepo, 'src'), { recursive: true });
  mkdirSync(convRemState, { recursive: true });
  writeFileSync(path.join(convRemRepo, 'src', 'a.txt'), 'base\n');
  git(convRemRepo, 'init', '-q', '-b', 'main');
  git(convRemRepo, 'config', 'core.autocrlf', 'false');
  commitAll(convRemRepo, 'init');
  const openedRemWt = await openWorktree({ repo: convRemRepo, root: convRemWtRoot, owner: 'session-ig-rem-conv' });
  writeFileSync(path.join(openedRemWt.path, 'src', 'a.txt'), 'conv-ahead\n');
  commitAll(openedRemWt.path, 'conv ahead commit');
  writeFileSync(path.join(convRemState, 'session-worktrees.json'), JSON.stringify({
    [`session-ig-rem-conv::${convRemRepo}`]: { status: 'open', repo: convRemRepo, ...openedRemWt, at: new Date().toISOString() },
  }));
  const hConvRem = createHarness({
    workDir: convRemRepo,
    stateDir: convRemState,
    sessionId: 'session-ig-rem-conv',
    log: [userEvent('接着旧分支修改代码')],
    worktree: { repos: [convRemRepo], root: convRemWtRoot, perJob: true },
    onStart: completedStart,
  });
  const unlinkedConv = await hConvRem.tools.get('codex_run').execute({
    task: '旧分支未完放行的写单任务执行与校验',
    acceptance: ['执行成功'],
    write: true,
    cwd: convRemRepo,
  }, hConvRem.exec);
  assert.doesNotMatch(unlinkedConv.next, /本次写入单未绑定目的/, 'legacy conv bypass must not emit missingIntent reminder');

  // 5d: normal human non-git session completing write job without intent_id (e.g. codex_continue on legacy job) -> DOES emit reminder
  const hContRem = createHarness({
    workDir: path.join(root, 'work-cont-rem'),
    stateDir: path.join(root, 'state-cont-rem'),
    sessionId: 'session-ig-rem-cont',
    log: [userEvent('继续把非 git 脚本改完')],
    onStart: completedStart,
  });
  hContRem.jobsById.set('20261207-040009-legacy9', {
    job_id: '20261207-040009-legacy9',
    status: 'completed',
    execution_status: 'completed',
    verification_status: 'needs_changes',
    cwd: path.join(root, 'work-cont-rem'),
    log_dir: path.join(root, 'logs-cont-rem'),
    thread_id: 'th-legacy9',
    sandbox: 'workspace-write',
    context: { owner: 'session-ig-rem-cont', write: true, task: '修改非 git 脚本', acceptance: ['执行成功'] },
    structured: {
      summary: '待补齐',
      criteria: [{ criterion: '执行成功', status: 'not_met', evidence: '缺一行' }],
      files_changed: ['a.mjs'],
      blockers: [{ id: 'b1', kind: 'implementation', message: '缺实现', question: '', resolution: '补齐实现' }],
      unresolved: [],
      deviations: [],
    },
  });
  const contUnlinked = await hContRem.tools.get('codex_continue').execute({
    job_id: '20261207-040009-legacy9',
    resolution: '补齐缺失实现并验证通过',
  }, hContRem.exec);
  assert.match(contUnlinked.next, /本次写入单未绑定目的/, 'normal human non-git write job without intent_id must emit reminder');
});

test('M1 regression: per-job retained slot cwd (_j/n) with relative scope and blocking legacy slot (even when conv ahead==0) bypasses 0-intent gate', async () => {
  const root = path.join(tmp, 'm1-slot-cwd');
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const wtRoot = path.join(root, 'wts');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(repo, 'src', 'a.txt'), 'base\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  commitAll(repo, 'init');

  const sessionId = 'session-m1010203';
  const openedWt = await openWorktree({ repo, root: wtRoot, owner: sessionId });
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sessionId}::${repo}`]: { status: 'open', repo, ...openedWt, at: new Date().toISOString() },
  }));
  // Acquire a real per-job slot _j/1 on conv branch (conv ahead is STILL 0!), leave a real untracked file so reconcile keeps it merge_blocked
  const acq = await acquireJobWorktree({
    repo,
    root: wtRoot,
    convBranch: openedWt.branch,
    jobBranch: 'job/m1010203/s1',
    existingSlots: [],
  });
  writeFileSync(path.join(acq.path, 'dirty-blocker.tmp'), 'dirty\n');
  writeFileSync(path.join(stateDir, 'job-worktrees.json'), JSON.stringify({
    version: 1,
    slots: {
      [acq.slot_id]: {
        slot_id: acq.slot_id,
        path: acq.path,
        repo,
        status: 'merge_blocked',
        owner: 'j-m1legacy',
        input_isolation_version: 1,
        session_owner: sessionId,
        intent_id: null,
        intent_branch: null,
        conv_branch: openedWt.branch,
        conv_path: openedWt.path,
        job_id: '20261207-050000-m1slot1',
        branch: acq.branch,
        base: acq.base,
        verify_job_ids: [],
        links: [],
      },
    },
  }));
  assert.equal(Number(git(repo, 'rev-list', '--count', `main..${openedWt.branch}`).trim()), 0, 'sanity: conv ahead is 0');

  const h = createHarness({
    workDir: repo,
    stateDir,
    sessionId,
    log: [userEvent('清理保留槽位并完成 src/a.txt 修改')],
    worktree: { repos: [repo], root: wtRoot, perJob: true },
  });

  // Counterexample M1: cwd points to _j/1, scope is relative ['src/a.txt'], conv ahead == 0, 0 intents, human utterance exists!
  // Must NOT be blocked by 0-intent gate (otherwise opening I1 would be rejected by acquirePerJobSlot -> deadlock!).
  const res = await h.tools.get('codex_run').execute({
    task: '清理保留槽位脏文件并完成 src/a.txt 改动',
    acceptance: ['槽位清理并提交成功'],
    write: true,
    cwd: acq.path,
    scope: ['src/a.txt'],
  }, h.exec);
  assert.ok(res.job_id, 'must allow reusing legacy blocking slot _j/1 without hitting 0-intent gate');
  assert.equal(h.dispatched[0].context.routing?.intent_id, undefined);
});

test('M2 regression: multi-repo session unions all matched repos/worktrees instead of mutually excluding ahead repo B when scope hits repo A worktree', async () => {
  const root = path.join(tmp, 'm2-multirepo');
  const repoA = path.join(root, 'repoA');
  const repoB = path.join(root, 'repoB');
  const stateDir = path.join(root, 'state');
  const wtRoot = path.join(root, 'wts');
  for (const r of [repoA, repoB]) {
    mkdirSync(path.join(r, 'src'), { recursive: true });
    writeFileSync(path.join(r, 'src', 'file.txt'), 'init\n');
    git(r, 'init', '-q', '-b', 'main');
    git(r, 'config', 'core.autocrlf', 'false');
    commitAll(r, 'init');
  }
  mkdirSync(stateDir, { recursive: true });

  const sessionId = 'session-m2010203';
  const wtA = await openWorktree({ repo: repoA, root: wtRoot, owner: sessionId });
  const wtB = await openWorktree({ repo: repoB, root: wtRoot, owner: sessionId });
  // Repo A conv is NOT ahead (0); Repo B conv IS ahead (1)
  writeFileSync(path.join(wtB.path, 'src', 'file.txt'), 'b-conv-ahead\n');
  commitAll(wtB.path, 'repoB legacy commit');
  assert.equal(Number(git(repoA, 'rev-list', '--count', `main..${wtA.branch}`).trim()), 0);
  assert.equal(Number(git(repoB, 'rev-list', '--count', `main..${wtB.branch}`).trim()), 1);

  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sessionId}::${repoA}`]: { status: 'open', repo: repoA, ...wtA, at: new Date().toISOString() },
    [`${sessionId}::${repoB}`]: { status: 'open', repo: repoB, ...wtB, at: new Date().toISOString() },
  }));

  const h = createHarness({
    workDir: repoB,
    workspaces: [repoA, repoB, wtRoot],
    stateDir,
    sessionId,
    log: [userEvent('同步修改 repoB 和 repoA 里的配置')],
    worktree: { repos: [repoA, repoB], root: wtRoot, perJob: true },
  });

  // Counterexample M2: cwd is repoB (ahead==1), scope points to wtA.path (ahead==0).
  // Must check union of repoA and repoB, detect repoB's ahead conv, and allow!
  const res = await h.tools.get('codex_run').execute({
    task: '在 repoB 中更新配置并核对 repoA 路径引用',
    acceptance: ['配置更新完成'],
    write: true,
    cwd: repoB,
    scope: [path.join(wtA.path, 'src', 'file.txt'), path.join(repoB, 'src', 'file.txt')],
  }, h.exec);
  assert.ok(res.job_id, 'must detect repoB ahead conv even when scope also references repoA worktree');
  assert.equal(h.dispatched[0].context.routing?.intent_id, undefined);
});

test('M3 regression: existing intent(s) + pending legacy conv — omit intent_id uses legacy conv (1 or 2 intents, no deadlock), explicit intent_id rejected if intent branch absent, allowed if branch exists', async () => {
  const root = path.join(tmp, 'm3-existing-intents-conv');
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const wtRoot = path.join(root, 'wts');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(repo, 'src', 'app.txt'), 'v1\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  commitAll(repo, 'init');

  const sessionId = 'session-m3010203';
  const openedWt = await openWorktree({ repo, root: wtRoot, owner: sessionId });
  writeFileSync(path.join(openedWt.path, 'src', 'app.txt'), 'v2-conv-unmerged\n');
  commitAll(openedWt.path, 'unmerged conv commit');
  writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
    [`${sessionId}::${repo}`]: { status: 'open', repo, ...openedWt, at: new Date().toISOString() },
  }));

  const h = createHarness({
    workDir: repo,
    stateDir,
    sessionId,
    log: [userEvent('先把旧分支收尾，顺便做目的甲和目的乙')],
    worktree: { repos: [repo], root: wtRoot, perJob: true },
  });
  const intentTool = h.tools.get('codex_intent');
  const runTool = h.tools.get('codex_run');

  // Open I1 (sole active intent) while conv/<tag> has unmerged commits
  await intentTool.execute({ action: 'open', quote: '做目的甲', tag: '目的甲' }, h.exec);

  // Case 1a (omit intent_id with 1 intent): must return undefined and stay on legacy conv path (NOT auto-attach I1!)
  const legacyRun1 = await runTool.execute({
    task: '修复旧分支上意外删除的跟踪文件以解除合并阻塞',
    acceptance: ['旧分支恢复正常'],
    write: true,
    cwd: repo,
  }, h.exec);
  assert.ok(legacyRun1.job_id);
  assert.equal(h.dispatched[0].context.routing?.intent_id, undefined, 'must NOT auto-attach I1 while conv is pending');
  assert.equal(h.dispatched[0].context.routing?.worktree_intent_branch, undefined, 'must stay on legacy conv branch');

  // Case 2 (explicit intent_id='I1' when intent/<conv>/I1 does NOT exist yet): MUST reject with exact M3 copy
  let explicitErr = '';
  await assert.rejects(
    () => runTool.execute({
      task: '尝试在旧分支未合并时强行从主线起目的分支 I1',
      acceptance: ['不应启动'],
      write: true,
      cwd: repo,
      intent_id: 'I1',
    }, h.exec),
    (err) => {
      explicitErr = err.message;
      return true;
    },
  );
  assert.ok(explicitErr.includes(`本对话旧分支 ${openedWt.branch} 还有未合并改动`), `unexpected error: ${explicitErr}`);
  assert.match(explicitErr, /目的分支从主线起会看不到它们/);
  assert.match(explicitErr, /codex_review、codex_continue 不受影响/);
  assert.match(explicitErr, /不带 intent_id 继续在旧分支上做/);

  // Open I2 (now >=2 working intents) -> Case 1b (omit intent_id with >=2 intents): STILL allowed on legacy conv path (no deadlock!)
  await intentTool.execute({ action: 'open', quote: '目的乙', tag: '目的乙' }, h.exec);
  const legacyRun2 = await runTool.execute({
    task: '有两个目的时仍不带 intent_id 修复旧分支上的阻塞问题',
    acceptance: ['修复完成'],
    write: true,
    cwd: repo,
  }, h.exec);
  assert.ok(legacyRun2.job_id);
  assert.equal(h.dispatched[1].context.routing?.intent_id, undefined, 'must allow omitting intent_id even with >=2 intents while conv is pending');

  // Case 3 (explicit intent_id='I1' when intent/<conv>/I1 ALREADY exists): MUST be allowed
  await ensureIntentBranch({ repo, convBranch: openedWt.branch, intentId: 'I1', baseBranch: 'main' });
  const existingIntentRun = await runTool.execute({
    task: '在已存在的目的分支 I1 上继续推进改动',
    acceptance: ['改动提交'],
    write: true,
    cwd: repo,
    intent_id: 'I1',
  }, h.exec);
  assert.ok(existingIntentRun.job_id);
  assert.equal(h.dispatched[2].context.routing?.intent_id, 'I1');
  assert.equal(h.dispatched[2].context.routing?.worktree_intent_branch, `intent/${openedWt.branch.replace(/^conv\//, '')}/I1`);
});

test('M5 regression: non-git gemini_write updates intent state across queued -> running -> blocked -> done', async () => {
  const root = path.join(tmp, 'm5-gemini-intent-state');
  const workDir = path.join(root, 'notes');
  const stateDir = path.join(root, 'state');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(path.join(workDir, 'src.md'), '素材事实：本节介绍非 git 目录的写作状态流转。\n');

  let pendingChild = null;
  let mode = 'hold_then_fail';
  let releaseLaunch = null;
  let startedSignal = null;
  let startedPromise = new Promise((r) => { startedSignal = r; });

  const h = createHarness({
    workDir,
    stateDir,
    sessionId: 'session-m5-notes',
    log: [userEvent('帮我把第一章教程写完并保存，再写第二章')],
    geminiAction: ({ child, cwd }) => {
      pendingChild = { child, cwd };
      startedSignal?.();
      if (mode === 'hold_then_fail') {
        releaseLaunch = () => {
          child.stderr.write('simulated write failure\n');
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 1);
        };
      } else if (mode === 'hold_then_succeed') {
        releaseLaunch = () => {
          const out = path.join(cwd, 'ch1.md');
          writeFileSync(out, '# 第一章\n\n非 git 目录写作完成。\n');
          child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: out } } } }) + '\n');
          child.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '已写入' } }) + '\n');
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
        };
      }
    },
  });

  const intentTool = h.tools.get('codex_intent');
  const geminiTool = h.tools.get('gemini_write');

  // 1) open -> queued
  const opened = await intentTool.execute({ action: 'open', quote: '把第一章教程写完并保存', tag: '第一章写完' }, h.exec);
  assert.equal(opened.intent.id, 'I1');
  const list0 = await intentTool.execute({ action: 'list' }, h.exec);
  assert.equal(list0.intents[0].state, 'queued');

  // 2) gemini_write running -> intent state is 'running' (执行中)
  try {
    const failRunPromise = geminiTool.execute({
      prompt: '根据素材写出第一章正文，不要编造事实。',
      sources: ['src.md'],
      output: 'ch1.md',
      cwd: workDir,
      background: false,
      intent_id: 'I1',
    }, h.exec);
    await startedPromise;
    const listRunning = await intentTool.execute({ action: 'list' }, h.exec);
    assert.equal(listRunning.intents[0].state, 'running', 'in-flight gemini_write must put intent in running state');
    assert.equal(listRunning.intents[0].state_label, '执行中');

    // 3) gemini_write fails -> intent state becomes 'blocked' (受阻)
    releaseLaunch();
    releaseLaunch = null;
    const failResult = await failRunPromise;
    assert.equal(failResult.status, 'failed');
    const listBlocked = await intentTool.execute({ action: 'list' }, h.exec);
    assert.equal(listBlocked.intents[0].state, 'blocked', 'failed gemini_write must put intent in blocked state');

    // 4) Retry gemini_write and succeed -> running -> done (完成)
    mode = 'hold_then_succeed';
    startedPromise = new Promise((r) => { startedSignal = r; });
    const okRunPromise = geminiTool.execute({
      prompt: '根据素材重新写出第一章正文，不要编造事实。',
      sources: ['src.md'],
      output: 'ch1.md',
      cwd: workDir,
      background: false,
      intent_id: 'I1',
    }, h.exec);
    await startedPromise;
    const listRetryRunning = await intentTool.execute({ action: 'list' }, h.exec);
    assert.equal(listRetryRunning.intents[0].state, 'running', 'retrying gemini_write must show running');
    releaseLaunch();
    releaseLaunch = null;
    const okResult = await okRunPromise;
    assert.equal(okResult.status, 'completed');
    assert.ok(pendingChild);
  } finally {
    releaseLaunch?.();
  }

  const listDone = await intentTool.execute({ action: 'list' }, h.exec);
  assert.equal(listDone.intents[0].state, 'done', 'completed non-git gemini_write must transition intent to done');
  assert.equal(listDone.intents[0].state_label, '完成');
  assert.equal(listDone.intents[0].job_counts.done, 1);

  // 5) Because I1 is now 'done', a subsequent write without intent_id must be rejected (prompting to open I2)
  await assert.rejects(
    () => geminiTool.execute({
      prompt: '根据素材写出第二章正文，不要编造事实。',
      sources: ['src.md'],
      output: 'ch2.md',
      cwd: workDir,
      background: false,
    }, h.exec),
    /用户提的新需求请先调用 codex_intent\(action="open"\) 新开目的/,
  );
});

test('edge cases: codex_run_batch mixed read/write, repo subdirectory cwd, git failure fail-open, and non-main base branch', async () => {
  // 1) codex_run_batch mixed read (write=false) and write (write=true) with 0 intents & human utterances
  {
    const root = path.join(tmp, 'edge-batch-mixed');
    const workDir = path.join(root, 'work');
    const h = createHarness({
      workDir,
      stateDir: path.join(root, 'state'),
      sessionId: 'session-edge-batch',
      log: [userEvent('先调研再修改模块代码')],
    });
    const res = await h.tools.get('codex_run_batch').execute({
      jobs: [
        { task: '只读检查项目目录和配置文件内容', acceptance: ['列出配置项'], write: false, cwd: workDir },
        { task: '修改项目核心模块代码并补充单测', acceptance: ['单测通过'], write: true, cwd: workDir },
      ],
    }, h.exec);
    assert.equal(res.succeeded, 1, 'read-only item in mixed batch must succeed');
    assert.equal(res.failed, 1, 'write item in mixed batch must be rejected by 0-intent gate');
    assert.ok(res.results[0].job_id);
    assert.match(res.results[1].error, /本对话还没有目的/);
  }

  // 2) cwd is a repo subdirectory + non-main base branch (develop)
  {
    const root = path.join(tmp, 'edge-subdir-nonmain');
    const repo = path.join(root, 'repo');
    const subDir = path.join(repo, 'packages', 'sub');
    const stateDir = path.join(root, 'state');
    const wtRoot = path.join(root, 'wts');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(subDir, 'index.js'), 'export const v = 1;\n');
    git(repo, 'init', '-q', '-b', 'develop');
    git(repo, 'config', 'core.autocrlf', 'false');
    commitAll(repo, 'init on develop');

    const sessionId = 'session-ed010203';
    const openedWt = await openWorktree({ repo, root: wtRoot, owner: sessionId });
    assert.equal(openedWt.base_branch, 'develop');
    writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
      [`${sessionId}::${repo}`]: { status: 'open', repo, ...openedWt, at: new Date().toISOString() },
    }));
    const h = createHarness({
      workDir: subDir,
      workspaces: [repo],
      stateDir,
      sessionId,
      log: [userEvent('修改子目录里的模块代码')],
      worktree: { repos: [repo], root: wtRoot, perJob: true },
    });

    // ahead === 0 on develop -> blocks even when cwd is a subdirectory of repo
    await assert.rejects(
      () => h.tools.get('codex_run').execute({
        task: '在子目录更新模块版本号并运行校验',
        acceptance: ['校验通过'],
        write: true,
        cwd: subDir,
      }, h.exec),
      /本对话还没有目的/,
    );

    // ahead === 1 on develop -> allows when cwd is a subdirectory of repo
    writeFileSync(path.join(openedWt.path, 'packages', 'sub', 'index.js'), 'export const v = 2;\n');
    commitAll(openedWt.path, 'conv commit ahead of develop');
    const ok = await h.tools.get('codex_run').execute({
      task: '在子目录继续修改基于 develop 的旧分支代码',
      acceptance: ['校验通过'],
      write: true,
      cwd: subDir,
    }, h.exec);
    assert.ok(ok.job_id);
  }

  // 3) git command failure (non-git dir recorded as entry.repo) -> fail-open (allows)
  {
    const root = path.join(tmp, 'edge-git-failopen');
    const fakeRepo = path.join(root, 'not-a-git-repo');
    const stateDir = path.join(root, 'state');
    mkdirSync(fakeRepo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const sessionId = 'session-ed990011';
    writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
      [`${sessionId}::${fakeRepo}`]: {
        status: 'open',
        repo: fakeRepo,
        path: fakeRepo,
        branch: 'conv/ed990011',
        base_branch: 'main',
        at: new Date().toISOString(),
      },
    }));
    const h = createHarness({
      workDir: fakeRepo,
      stateDir,
      sessionId,
      log: [userEvent('改一下这个目录里的文件')],
    });
    const ok = await h.tools.get('codex_run').execute({
      task: '在 git 状态不可读的目录里保守放行写单',
      acceptance: ['派单放行'],
      write: true,
      cwd: fakeRepo,
    }, h.exec);
    assert.ok(ok.job_id, 'git failure on open worktree entry must fail-open');
  }
});

test('review-255 #5 coverage: non-matching conv (-2) via handover chain, inherited intent, non-git codex_run open->done, and gemini_write reuse_draft', async () => {
  // 1) Non-matching conv branch name (-2 suffix) inherited via handover-aliases.json
  {
    const root = path.join(tmp, 'r255-conv-suffix2-handover');
    const repo = path.join(root, 'repo');
    const stateDir = path.join(root, 'state');
    const wtRoot = path.join(root, 'wts');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(repo, 'src', 'a.txt'), 'init\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'core.autocrlf', 'false');
    commitAll(repo, 'init');

    const oldSid = 'session-cc112233-old';
    const newSid = 'session-dd445566-new';
    // Pre-create conv/cc112233 so openWorktree produces a -2 suffix branch (conv/cc112233-2)
    git(repo, 'branch', 'conv/cc112233');
    const openedWt = await openWorktree({ repo, root: wtRoot, owner: oldSid });
    assert.match(openedWt.branch, /-2$/, 'branch name must have -2 suffix');
    writeFileSync(path.join(stateDir, 'session-worktrees.json'), JSON.stringify({
      [`${oldSid}::${repo}`]: { status: 'open', repo, ...openedWt, at: new Date().toISOString() },
    }));
    writeFileSync(path.join(stateDir, 'handover.json'), JSON.stringify({
      links: { [newSid]: { from: oldSid, at: new Date().toISOString() } },
    }));

    const h = createHarness({
      workDir: repo,
      stateDir,
      sessionId: newSid,
      log: [userEvent('把模块逻辑改一下')],
      worktree: { repos: [repo], root: wtRoot, perJob: true },
    });

    // ahead === 0 on conv/cc112233-2 -> blocked
    await assert.rejects(
      () => h.tools.get('codex_run').execute({
        task: '修改模块逻辑并跑通单测',
        acceptance: ['单测通过'],
        write: true,
        cwd: repo,
      }, h.exec),
      /本对话还没有目的/,
    );

    // ahead === 1 on conv/cc112233-2 -> bypassed via handover alias chain
    writeFileSync(path.join(openedWt.path, 'src', 'a.txt'), 'ahead-on-suffix2\n');
    commitAll(openedWt.path, 'commit on -2 conv branch');
    const ok = await h.tools.get('codex_run').execute({
      task: '继续推进后缀 -2 的旧对话分支改动',
      acceptance: ['改动落盘'],
      write: true,
      cwd: repo,
    }, h.exec);
    assert.ok(ok.job_id, 'ahead conv/*-2 branch via handover chain must bypass 0-intent gate');
  }

  // 2) Handover child session inheriting active intent auto-attaches I1 without hitting 0-intent gate
  {
    const root = path.join(tmp, 'r255-handover-inherited-intent');
    const workDir = path.join(root, 'work');
    const stateDir = path.join(root, 'state');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const oldSid = 'session-inh01-old';
    const newSid = 'session-inh02-new';
    writeFileSync(path.join(stateDir, 'handover.json'), JSON.stringify({
      links: { [newSid]: { from: oldSid, at: new Date().toISOString() } },
    }));
    writeFileSync(path.join(stateDir, 'session-intents.json'), JSON.stringify({
      [newSid]: {
        intents: [{
          id: 'I1',
          tag: '优化脚本性能',
          verbatim: [{ u: 'u1', quote: '把导出脚本性能再优化一下', at: new Date().toISOString() }],
          depends_on: [],
          lifecycle: 'active',
          inherited_from: oldSid,
          inherited_state: { state: 'queued', state_label: '排队' },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }],
        job_links: {},
        max_intent_num: 1,
      },
    }));

    const h = createHarness({
      workDir,
      stateDir,
      sessionId: newSid,
      log: [userEvent('按原计划继续把导出脚本改完')],
    });
    const res = await h.tools.get('codex_run').execute({
      task: '继续优化导出脚本性能并补充基准',
      acceptance: ['性能达标'],
      write: true,
      cwd: workDir,
    }, h.exec);
    assert.ok(res.job_id);
    assert.equal(h.dispatched[0].context.routing?.intent_id, 'I1', 'handover child with 1 inherited working intent must auto-attach I1');
  }

  // 3) Non-git directory completes full codex_intent(open) -> codex_run(write=true) -> codex_review(verified) -> done lifecycle
  {
    const root = path.join(tmp, 'r255-nongit-codex-lifecycle');
    const workDir = path.join(root, 'notes');
    const stateDir = path.join(root, 'state');
    const h = createHarness({
      workDir,
      stateDir,
      sessionId: 'session-nongit-codex',
      log: [userEvent('整理项目架构说明文档并补目录')],
    });
    const opened = await h.tools.get('codex_intent').execute({
      action: 'open',
      quote: '整理项目架构说明文档并补目录',
      tag: '整理架构文档',
    }, h.exec);
    assert.equal(opened.intent.id, 'I1');

    const queued = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    assert.equal(queued.intents[0].state, 'queued');

    const runRes = await h.tools.get('codex_run').execute({
      task: '整理项目架构说明文档并补充章节目录',
      acceptance: ['目录完整'],
      write: true,
      cwd: workDir,
      intent_id: 'I1',
    }, h.exec);
    const running = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    assert.equal(running.intents[0].state, 'running');

    const job = h.jobsById.get(runRes.job_id);
    job.status = 'completed';
    job.execution_status = 'completed';
    job.structured = {
      summary: '已完成目录整理',
      criteria: [{ criterion: '目录完整', status: 'met', evidence: '已补齐目录' }],
      files_changed: ['README.md'],
      blockers: [],
      unresolved: [],
      deviations: [],
    };
    await h.tools.get('codex_review').execute({
      job_id: runRes.job_id,
      status: 'verified',
      criteria: [{ index: 1, status: 'met', evidence: '已核对目录和文档内容完整' }],
    }, h.exec);

    const done = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    assert.equal(done.intents[0].state, 'done', 'non-git codex_run + codex_review(verified) must reach done');

    // Subsequent write without intent_id must be rejected because I1 is already done
    await assert.rejects(
      () => h.tools.get('codex_run').execute({
        task: '再新增一份部署排查指南文档',
        acceptance: ['指南完整'],
        write: true,
        cwd: workDir,
      }, h.exec),
      /用户提的新需求请先调用 codex_intent\(action="open"\) 新开目的/,
    );
  }

  // 4) gemini_write with reuse_draft respects 0-intent gate and adopts saved draft cleanly once intent is opened
  {
    const root = path.join(tmp, 'r255-gemini-reuse-draft');
    const workDir = path.join(root, 'notes');
    const stateDir = path.join(root, 'state');
    const draftsDir = path.join(stateDir, 'gemini-drafts');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(draftsDir, { recursive: true });
    writeFileSync(path.join(workDir, 'src.md'), '# 素材\n');
    const draftFile = path.join(draftsDir, 'saved-ch1.md');
    writeFileSync(draftFile, '# 已保存草稿\n这是复用的正文内容。\n');

    const h = createHarness({
      workDir,
      stateDir,
      sessionId: 'session-gem-reuse',
      log: [userEvent('采用已有草稿生成第一章正文')],
    });

    await assert.rejects(
      () => h.tools.get('gemini_write').execute({
        prompt: '采用已有草稿输出第一章，不要编造事实。',
        sources: ['src.md'],
        output: 'chapter1.md',
        reuse_draft: draftFile,
        cwd: workDir,
        background: false,
      }, h.exec),
      /本对话还没有目的/,
    );
    assert.equal(h.wasGeminiLaunched(), false, 'blocked reuse_draft gemini_write must not launch Gemini');

    await h.tools.get('codex_intent').execute({
      action: 'open',
      quote: '采用已有草稿生成第一章正文',
      tag: '生成第一章正文',
    }, h.exec);
    const res = await h.tools.get('gemini_write').execute({
      prompt: '采用已有草稿输出第一章，不要编造事实。',
      sources: ['src.md'],
      output: 'chapter1.md',
      reuse_draft: draftFile,
      intent_id: 'I1',
      cwd: workDir,
      background: false,
    }, h.exec);
    assert.equal(h.wasGeminiLaunched(), false, 'reuse_draft must adopt saved draft without re-launching Gemini');
    assert.equal(res.status, 'completed');
    assert.match(readFileSync(path.join(workDir, 'chapter1.md'), 'utf8'), /这是复用的正文内容/);
    const listed = await h.tools.get('codex_intent').execute({ action: 'list' }, h.exec);
    assert.equal(listed.intents[0].state, 'done', 'completed reuse_draft gemini_write must transition intent to done');
  }
});
