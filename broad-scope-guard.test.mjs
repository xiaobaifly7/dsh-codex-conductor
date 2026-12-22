import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const localAppData = mkdtempSync(path.join(tmpdir(), 'conductor-broad-scope-'));
after(() => {
  assert.equal(path.dirname(localAppData), path.resolve(tmpdir()));
  rmSync(localAppData, { recursive: true, force: true });
});

const { apply } = await import('./index.mjs');
const { writeLockRoots } = await import('./job-scope.mjs');
const acceptance = ['完成本单修改并留下可核验证据', '确认未改动范围外文件'];

function makeExec(id = 'session-031423ee', cwd = '/mnt/e/obsidian/study') {
  return { agent: { id, session: { header: { cwd }, log: [] } } };
}

function makeHarness({ config = {}, running = true, initialJobs = [], stateDir } = {}) {
  const tools = {};
  const calls = [];
  const starts = [];
  const startedJobs = new Map();
  let seq = 0;

  for (const job of initialJobs) {
    startedJobs.set(job.job_id, structuredClone(job));
  }

  const run = async (_cfg, argv, options = {}) => {
    calls.push({ argv, ...options });
    if (argv[0] === 'start') {
      const payload = JSON.parse(options.stdin);
      const jobId = `JOB-${++seq}`;
      const scopes = [];
      const writableRoots = [];
      for (let i = 0; i < argv.length - 1; i++) {
        if (argv[i] === '--scope') scopes.push(argv[i + 1]);
        if (argv[i] === '--writable-root') writableRoots.push(argv[i + 1]);
      }
      const cwd = argv.includes('--cwd') ? argv[argv.indexOf('--cwd') + 1] : '/mnt/e/obsidian/study';
      const sandbox = argv.includes('--sandbox') ? argv[argv.indexOf('--sandbox') + 1] : 'read-only';
      const record = {
        job_id: jobId,
        status: running ? 'running' : 'completed',
        execution_status: running ? 'running' : 'completed',
        phase: running ? 'codex_running' : 'done',
        engine: argv.includes('--engine') ? argv[argv.indexOf('--engine') + 1] : 'codex',
        cwd,
        sandbox,
        log_dir: `/runner/jobs/${jobId}`,
        context: payload.context,
        scope: scopes,
        scope_paths: scopes,
        task_options: writableRoots.length ? { writable_roots: writableRoots } : {},
      };
      starts.push({ jobId, argv, payload, record });
      startedJobs.set(jobId, record);
      return structuredClone(record);
    }
    if (argv[0] === 'list') {
      let jobs = [...startedJobs.values()];
      if (argv.includes('--status')) {
        const wanted = argv[argv.indexOf('--status') + 1];
        jobs = jobs.filter(j => (j.execution_status ?? j.status) === wanted);
      }
      if (argv.includes('--owner')) {
        const allowed = new Set([argv[argv.indexOf('--owner') + 1]]);
        for (let i = 0; i < argv.length - 1; i++) {
          if (argv[i] === '--also-owner') allowed.add(argv[i + 1]);
        }
        jobs = jobs.filter(j => allowed.has(j.context?.owner));
      }
      return { jobs: jobs.map(j => structuredClone(j)), total: jobs.length };
    }
    if (argv[0] === 'status') {
      const rec = startedJobs.get(argv[1]);
      return rec ? structuredClone(rec) : { error_kind: 'unknown_job', error: `unknown job ${argv[1]}` };
    }
    if (argv[0] === 'repeat-guard') return { status: 'completed', blocks: [], standing: [] };
    if (argv[0] === 'products') return { status: 'completed', paths: [] };
    if (argv[0] === 'summary') return { groups: [], usage_total: {} };
    throw new Error(`Unexpected runner call: ${argv.join(' ')}`);
  };

  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;
  try {
    apply(
      {
        tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
        logger: { warn() {}, info() {} },
        on() {},
        get() { return undefined; },
      },
      {
        workspaces: ['/mnt/e/obsidian/study', 'E:/obsidian/study'],
        allowHostAccess: true,
        defaultHostAccess: true,
        autoVerify: 'off',
        closeoutGuard: false,
        waitSeconds: 0,
        ...(stateDir ? { stateDir } : {}),
        ...config,
      },
      run,
    );
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
  }

  return { tools, calls, starts, startedJobs };
}

test('same session two broad-root write jobs: second is rejected with conflicting job_id, directory, options, and anti-bypass reminder', async () => {
  const h = makeHarness();
  const exec = makeExec('session-031423ee', '/mnt/e/obsidian/study');

  // Reproduces the exact Obsidian incident: Windows scope vs WSL cwd.
  const first = await h.tools.codex_run.execute({
    task: '修复笔记库 B01 批次损坏链接并备份改前文件',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: [
      'E:/obsidian/study/',
      'E:/obsidian/study/_归档与备份/修复-改前备份-20261207-B01/',
      'D:/software/DeepSeekHarness-ASA/data/temp/obsidian_fix_apply_20261207/',
    ],
  }, exec);
  assert.equal(first.job_id, 'JOB-1');
  assert.equal(h.starts.length, 1);

  await assert.rejects(
    h.tools.codex_run.execute({
      task: '修复笔记库 B02 批次损坏链接并备份改前文件',
      acceptance,
      write: true,
      cwd: '/mnt/e/obsidian/study',
      scope: [
        'E:/obsidian/study/',
        'E:/obsidian/study/_归档与备份/修复-改前备份-20261207-B02/',
        'D:/software/DeepSeekHarness-ASA/data/temp/obsidian_fix_apply_20261207/',
      ],
    }, exec),
    (err) => {
      assert.match(err.message, /JOB-1/);
      assert.match(err.message, /e:\/obsidian\/study/);
      assert.match(err.message, /scope 写细到本单实际改动的文件或独占子目录/);
      assert.match(err.message, /备份目录和临时目录也要按单分开/);
      assert.match(err.message, /等 JOB-1 结束后再派/);
      assert.match(err.message, /不要用换路径写法绕过/);
      return true;
    },
  );
  assert.equal(h.starts.length, 1, 'rejected job must not start');

  // Ancestor directory (parent of cwd) is also a broad root and must be rejected.
  await assert.rejects(
    h.tools.codex_run.execute({
      task: '以父目录作为 scope 修复笔记库 B03 批次内容',
      acceptance,
      write: true,
      cwd: '/mnt/e/obsidian/study',
      scope: ['E:/obsidian/'],
    }, exec),
    /JOB-1[\s\S]*不要用换路径写法绕过/,
  );
  assert.equal(h.starts.length, 1);
});

test('same session lock_wait writer and aliases handover chain writer both block a new broad-root write job', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'conductor-broad-alias-'));
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, 'handover.json'),
      JSON.stringify({ links: { 'session-successor': { from: 'session-predecessor' } } }),
      'utf8',
    );
    const h = makeHarness({
      stateDir,
      initialJobs: [{
        job_id: 'PRED-WAIT-1',
        status: 'running',
        execution_status: 'running',
        phase: 'lock_wait',
        cwd: 'E:\\obsidian\\study',
        sandbox: 'danger-full-access',
        scope: ['E:/obsidian/study/notes/chapter1.md'],
        scope_paths: ['E:/obsidian/study/notes/chapter1.md'],
        context: { owner: 'session-predecessor', write: true },
      }],
    });

    await assert.rejects(
      h.tools.codex_run.execute({
        task: '交接后以根目录 scope 修改整个笔记库目录',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['/mnt/e/obsidian/study'],
      }, makeExec('session-successor', '/mnt/e/obsidian/study')),
      /e:\/obsidian\/study[\s\S]*PRED-WAIT-1[\s\S]*不要用换路径写法绕过/,
    );
    assert.equal(h.starts.length, 0);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('same session two write jobs narrowed to disjoint subdirectories both pass', async () => {
  const h = makeHarness();
  const exec = makeExec('session-narrow', '/mnt/e/obsidian/study');

  const r1 = await h.tools.codex_run.execute({
    task: '修复 notes/b01 子目录里的双链并写入独占备份目录',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/notes/b01/', 'E:/obsidian/study/_归档与备份/b01/'],
  }, exec);
  const r2 = await h.tools.codex_run.execute({
    task: '修复 notes/b02 子目录里的双链并写入独占备份目录',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/notes/b02/', 'E:/obsidian/study/_归档与备份/b02/'],
  }, exec);

  assert.equal(r1.job_id, 'JOB-1');
  assert.equal(r2.job_id, 'JOB-2');
  assert.equal(h.starts.length, 2);
});

test('same session narrow overlapping write jobs (neither broad) still pass into runner write lock queue', async () => {
  const h = makeHarness();
  const exec = makeExec('session-narrow-overlap', '/mnt/e/obsidian/study');

  const r1 = await h.tools.codex_run.execute({
    task: '修改 notes/shared.md 第一节内容并核对格式',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['notes/shared.md'],
  }, exec);
  const r2 = await h.tools.codex_run.execute({
    task: '修改 notes/shared.md 第二节内容并核对格式',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['notes/shared.md'],
  }, exec);

  assert.equal(r1.job_id, 'JOB-1');
  assert.equal(r2.job_id, 'JOB-2');
  assert.equal(h.starts.length, 2);
});

test('codex_run_batch rejects whole batch when two items use broad root (or one broad overlaps narrow), and allows disjoint narrowed items', async () => {
  const h = makeHarness();
  const exec = makeExec('session-batch', '/mnt/e/obsidian/study');

  // Two broad-root items -> entire batch rejected, zero jobs started.
  await assert.rejects(
    h.tools.codex_run_batch.execute({
      jobs: [
        {
          task: '批量修复 B01 笔记库损坏链接与归档备份',
          acceptance,
          write: true,
          cwd: '/mnt/e/obsidian/study',
          scope: ['E:/obsidian/study/'],
        },
        {
          task: '批量修复 B02 笔记库损坏链接与归档备份',
          acceptance,
          write: true,
          cwd: '/mnt/e/obsidian/study',
          scope: ['/mnt/e/obsidian/study'],
        },
      ],
    }, exec),
    (err) => {
      assert.match(err.message, /第 0 项与第 1 项/);
      assert.match(err.message, /e:\/obsidian\/study/);
      assert.match(err.message, /不要用换路径写法绕过/);
      return true;
    },
  );
  assert.equal(h.starts.length, 0, 'whole batch must be rejected without starting item 0');

  // One broad item + one overlapping narrow item -> also whole batch rejected.
  await assert.rejects(
    h.tools.codex_run_batch.execute({
      jobs: [
        {
          task: '批量修复 B01 独占子目录 notes/b01',
          acceptance,
          write: true,
          cwd: '/mnt/e/obsidian/study',
          scope: ['notes/b01/'],
        },
        {
          task: '批量修复 B02 但误将 scope 写成根目录',
          acceptance,
          write: true,
          cwd: '/mnt/e/obsidian/study',
          scope: ['E:/obsidian/study/'],
        },
      ],
    }, exec),
    /第 0 项与第 1 项[\s\S]*e:\/obsidian\/study/,
  );
  assert.equal(h.starts.length, 0);

  // Two narrowed disjoint items -> entire batch passes.
  const ok = await h.tools.codex_run_batch.execute({
    jobs: [
      {
        task: '批量修复 B01 独占子目录 notes/b01 内容',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['notes/b01/', '_归档与备份/b01/'],
      },
      {
        task: '批量修复 B02 独占子目录 notes/b02 内容',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['notes/b02/', '_归档与备份/b02/'],
      },
    ],
  }, exec);
  assert.equal(ok.succeeded, 2);
  assert.equal(ok.failed, 0);
  assert.equal(h.starts.length, 2);
});

test('different sessions with broad-root write jobs both pass', async () => {
  const h = makeHarness();

  const r1 = await h.tools.codex_run.execute({
    task: '会话 A 以根目录 scope 执行笔记库全量整理',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/'],
  }, makeExec('session-A', '/mnt/e/obsidian/study'));

  const r2 = await h.tools.codex_run.execute({
    task: '会话 B 以根目录 scope 执行笔记库全量整理',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/'],
  }, makeExec('session-B', '/mnt/e/obsidian/study'));

  assert.equal(r1.job_id, 'JOB-1');
  assert.equal(r2.job_id, 'JOB-2');
  assert.equal(h.starts.length, 2);
});

test('single broad-root write job with no overlapping running writer passes', async () => {
  const h = makeHarness({
    initialJobs: [{
      job_id: 'OTHER-DIR-1',
      status: 'running',
      execution_status: 'running',
      cwd: '/mnt/d/other-repo',
      sandbox: 'danger-full-access',
      scope: ['D:/other-repo/'],
      scope_paths: ['D:/other-repo/'],
      context: { owner: 'session-single', write: true },
    }],
  });

  const res = await h.tools.codex_run.execute({
    task: '单张根目录写单整理整个笔记库目录结构',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/'],
  }, makeExec('session-single', '/mnt/e/obsidian/study'));

  assert.equal(res.job_id, 'JOB-1');
  assert.equal(h.starts.length, 1);
});

test('read-only jobs always pass even alongside broad-root write jobs', async () => {
  const h = makeHarness();
  const exec = makeExec('session-ro', '/mnt/e/obsidian/study');

  // Read-only job running first does not block a broad-root write job.
  const ro1 = await h.tools.codex_run.execute({
    task: '只读扫描整个笔记库目录并统计断链数量',
    acceptance,
    write: false,
    cwd: '/mnt/e/obsidian/study',
  }, exec);
  assert.equal(ro1.job_id, 'JOB-1');

  const w1 = await h.tools.codex_run.execute({
    task: '只读任务存在时单张根目录写单整理笔记库',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/'],
  }, exec);
  assert.equal(w1.job_id, 'JOB-2');

  // Another read-only job while broad-root write job is running also passes.
  const ro2 = await h.tools.codex_run.execute({
    task: '写单运行时执行独立只读调查并汇总结果',
    acceptance,
    write: false,
    cwd: '/mnt/e/obsidian/study',
  }, exec);
  assert.equal(ro2.job_id, 'JOB-3');
  assert.equal(h.starts.length, 3);
});

test('broadScopeGuard: false disables both single-dispatch and batch broad-scope rejections', async () => {
  const h = makeHarness({ config: { broadScopeGuard: false } });
  const exec = makeExec('session-off', '/mnt/e/obsidian/study');

  const marker = JSON.parse(readFileSync(path.join(localAppData, 'dsh-codex-conductor', 'loaded.json'), 'utf8'));
  assert.equal(marker.broadScopeGuard, false);

  // Two sequential broad-root writes in same session both pass when disabled.
  const r1 = await h.tools.codex_run.execute({
    task: '关闭开关后派发第 1 张根目录写单执行任务',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/'],
  }, exec);
  const r2 = await h.tools.codex_run.execute({
    task: '关闭开关后派发第 2 张根目录写单执行任务',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/'],
  }, exec);
  assert.equal(r1.job_id, 'JOB-1');
  assert.equal(r2.job_id, 'JOB-2');

  // Batch with two broad-root writes also passes when disabled.
  const batch = await h.tools.codex_run_batch.execute({
    jobs: [
      {
        task: '关闭开关后批量派发第 1 张根目录写单任务',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['E:/obsidian/study/'],
      },
      {
        task: '关闭开关后批量派发第 2 张根目录写单任务',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['/mnt/e/obsidian/study'],
      },
    ],
  }, exec);
  assert.equal(batch.succeeded, 2);
  assert.equal(batch.failed, 0);
  assert.equal(h.starts.length, 4);
});

test('workspace-write resolves Windows cwd and scope together and keeps external locks', () => {
  for (const cwd of ['F:\\work\\项目', 'F:/work/项目', '/mnt/f/work/项目']) {
    const roots = writeLockRoots(cwd, 'workspace-write', ['data', '/mnt/f/work/项目外'], ['E:/exports']);
    assert.deepEqual(roots, ['f:/work/项目', 'e:/exports', 'f:/work/项目外'], cwd);
  }
});

test('workspace-write batch rejects declared parent and child even when both lock the same cwd', async () => {
  const h = makeHarness({ config: { defaultHostAccess: false } });
  const exec = makeExec('session-batch-sandbox', 'E:\\obsidian\\study');
  const jobs = ['notes', 'notes/sub'].map(dir => ({
    task: '修改目录 ' + dir + ' 下的文案并核对格式', acceptance, write: true, scope: [dir],
  }));
  await assert.rejects(h.tools.codex_run_batch.execute({ jobs }, exec), /父子目录写锁冲突.*study\/notes 包含 .*study\/notes\/sub/);
  assert.equal(h.starts.length, 0);
});

test('workspace-write without worktree: explicit broad scope is rejected while explicit narrowed scopes pass', async () => {
  const h = makeHarness({ config: { allowHostAccess: false, defaultHostAccess: false } });
  const exec = makeExec('session-sandbox', '/mnt/e/obsidian/study');

  // Narrowed disjoint scopes in workspace-write both pass (runner serializes them on cwd lock).
  const s1 = await h.tools.codex_run.execute({
    task: '沙箱模式下仅修改 notes/a 子目录并核对输出',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['notes/a'],
  }, exec);
  const s2 = await h.tools.codex_run.execute({
    task: '沙箱模式下仅修改 notes/b 子目录并核对输出',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['notes/b'],
  }, exec);
  assert.equal(s1.job_id, 'JOB-1');
  assert.equal(s2.job_id, 'JOB-2');

  // Explicit broad scope (cwd root or omitted scope) in workspace-write is rejected.
  await assert.rejects(
    h.tools.codex_run.execute({
      task: '沙箱模式下把 scope 写成整个工作目录根目录',
      acceptance,
      write: true,
      cwd: '/mnt/e/obsidian/study',
      scope: ['E:/obsidian/study/'],
    }, exec),
    /e:\/obsidian\/study[\s\S]*JOB-1[\s\S]*不要用换路径写法绕过/,
  );
  assert.equal(h.starts.length, 2);
});

test('same session strict parent/child directory overlap is rejected in codex_run and codex_run_batch, while sibling subdirs pass', async () => {
  const h = makeHarness();
  const exec = makeExec('session-parent-child', '/mnt/e/obsidian/study');

  // 1. Running job locks parent dir tools/remediation-20261222/ -> child dir tools/remediation-20261222/local-win/ must be rejected.
  const first = await h.tools.codex_run.execute({
    task: '在 tools/remediation-20261222/ 下执行远端修复并留证',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/tools/remediation-20261222/'],
  }, exec);
  assert.equal(first.job_id, 'JOB-1');

  await assert.rejects(
    h.tools.codex_run.execute({
      task: '在 tools/remediation-20261222/local-win/ 下执行本机修复并留证',
      acceptance,
      write: true,
      cwd: '/mnt/e/obsidian/study',
      scope: ['E:/obsidian/study/tools/remediation-20261222/local-win/'],
    }, exec),
    (err) => {
      assert.match(err.message, /JOB-1/);
      assert.match(err.message, /父子目录写锁冲突/);
      assert.match(err.message, /平级子目录/);
      return true;
    },
  );
  assert.equal(h.starts.length, 1);

  // 2. Batch with parent/child subdirs -> whole batch rejected.
  const h2 = makeHarness();
  await assert.rejects(
    h2.tools.codex_run_batch.execute({
      jobs: [
        {
          task: '批量第 1 单写父目录 tools/remediation-20261222/',
          acceptance,
          write: true,
          cwd: '/mnt/e/obsidian/study',
          scope: ['tools/remediation-20261222/'],
        },
        {
          task: '批量第 2 单写子目录 tools/remediation-20261222/local-win/',
          acceptance,
          write: true,
          cwd: '/mnt/e/obsidian/study',
          scope: ['tools/remediation-20261222/local-win/'],
        },
      ],
    }, exec),
    /第 0 项与第 1 项存在父子目录写锁冲突/,
  );
  assert.equal(h2.starts.length, 0);

  // 3. Batch with sibling subdirs -> passes in parallel.
  const ok = await h2.tools.codex_run_batch.execute({
    jobs: [
      {
        task: '批量第 1 单写平级目录 tools/remediation-20261222/remote-ubuntu/',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['tools/remediation-20261222/remote-ubuntu/'],
      },
      {
        task: '批量第 2 单写平级目录 tools/remediation-20261222/local-win/',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['tools/remediation-20261222/local-win/'],
      },
    ],
  }, exec);
  assert.equal(ok.succeeded, 2);
  assert.equal(h2.starts.length, 2);
});

test('same session bare shared system/temp roots (/tmp, /etc/systemd/system) are rejected when overlapping, while dedicated subdirs pass', async () => {
  const h = makeHarness();
  const exec = makeExec('session-shared-tmp', '/mnt/e/obsidian/study');

  // Single job declaring bare /tmp passes.
  const first = await h.tools.codex_run.execute({
    task: '第 1 单验证 stage7 并将临时输出放到 /tmp',
    acceptance,
    write: true,
    cwd: '/mnt/e/obsidian/study',
    scope: ['E:/obsidian/study/tools/job-a/', '/tmp'],
  }, exec);
  assert.equal(first.job_id, 'JOB-1');

  // Second concurrent job in same session also declaring bare /tmp is rejected before dispatch.
  await assert.rejects(
    h.tools.codex_run.execute({
      task: '第 2 单验证指纹并将临时输出也放到裸 /tmp',
      acceptance,
      write: true,
      cwd: '/mnt/e/obsidian/study',
      scope: ['E:/obsidian/study/tools/job-b/', '/tmp'],
    }, exec),
    /\/tmp[\s\S]*JOB-1/,
  );
  assert.equal(h.starts.length, 1);

  // Batch using dedicated /tmp subdirectories passes cleanly in parallel.
  const h2 = makeHarness();
  const ok = await h2.tools.codex_run_batch.execute({
    jobs: [
      {
        task: '批量第 1 单使用独占临时子目录 /tmp/job-a',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['tools/job-a/', '/tmp/job-a'],
      },
      {
        task: '批量第 2 单使用独占临时子目录 /tmp/job-b',
        acceptance,
        write: true,
        cwd: '/mnt/e/obsidian/study',
        scope: ['tools/job-b/', '/tmp/job-b'],
      },
    ],
  }, exec);
  assert.equal(ok.succeeded, 2);
  assert.equal(h2.starts.length, 2);
});

// runner 回报的 scope_paths 不带主机，scope 保留原样。
function runningHostJob(id, scope) {
  return { job_id: id, status: 'running', execution_status: 'running', phase: 'codex_running', cwd: '/mnt/e/obsidian/study',
    sandbox: 'danger-full-access', context: { owner: 'session-hosts', task: '更新远端配置', write: true },
    scope: [scope], scope_paths: [scope.replace(/^[a-z]+:(?=\/)/, '')], task_options: {} };
}
const hostJob = scope => ({ task: `更新远端服务配置 ${scope}`, acceptance, write: true, cwd: '/mnt/e/obsidian/study', scope: [scope] });

test('scope hosts: different hosts do not conflict in batch or single dispatch', async () => {
  const exec = makeExec('session-hosts');
  for (const [a, b] of [['kali:/opt/app', 'vps:/opt/app/conf'], ['kali:/etc', 'vps:/etc/x.conf'], ['kali:/tmp', 'vps:/tmp']]) {
    const batch = makeHarness();
    const ok = await batch.tools.codex_run_batch.execute({ jobs: [hostJob(a), hostJob(b)] }, exec);
    assert.equal(ok.succeeded, 2, `${a} ${b}`);
    assert.equal(ok.queued?.length ?? 0, 0, `${a} ${b}`);
    const single = makeHarness({ initialJobs: [runningHostJob('JOB-HELD', a)] });
    const started = await single.tools.codex_run.execute(hostJob(b), exec);
    assert.equal(started.job_id, 'JOB-1', `${a} ${b}`);
    assert.doesNotMatch(String(started.next ?? ''), /写锁让这一单排在它们后面/, `${a} ${b}`);
  }
});

test('scope hosts: the same host or an unnamed host is still refused', async () => {
  const exec = makeExec('session-hosts');
  for (const [a, b] of [['kali:/opt/app', 'kali:/opt/app/conf'], ['kali:/opt/app', '/opt/app/conf'], ['/opt/app', 'vps:/opt/app/conf'],
    ['kali:/etc', 'root@KALI:/etc/x.conf'], ['kali:/tmp', '/tmp']]) {
    const batch = makeHarness();
    await assert.rejects(batch.tools.codex_run_batch.execute({ jobs: [hostJob(a), hostJob(b)] }, exec), /写锁冲突/, `${a} ${b}`);
    const single = makeHarness({ initialJobs: [runningHostJob('JOB-HELD', a)] });
    await assert.rejects(single.tools.codex_run.execute(hostJob(b), exec), /JOB-HELD/, `${a} ${b}`);
  }
  // 完全同名不算父子目录：照旧派出，提示排在后面。
  for (const b of ['kali:/opt/app', '/opt/app']) {
    const h = makeHarness({ initialJobs: [runningHostJob('JOB-HELD', 'kali:/opt/app')] });
    const started = await h.tools.codex_run.execute(hostJob(b), exec);
    assert.match(String(started.next ?? ''), /写锁让这一单排在它们后面/, b);
  }
});
