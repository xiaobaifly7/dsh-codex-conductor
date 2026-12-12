import test from 'node:test';

test('Q5 and T3 optional prompt sections retain defaults and keep mandatory instructions', async () => {
  const { promptText } = await import('./index.mjs');
  const source = '授权范围\n<!-- conductor:verify -->核验细则<!-- /conductor:verify -->\n<!-- conductor:writing -->写作细则<!-- /conductor:writing -->\n<!--hidden-->\n不可扩大范围';
  assert.match(promptText(source), /核验细则[\s\S]*写作细则/);
  assert.doesNotMatch(promptText(source, { verification: false }), /核验细则|hidden/);
  assert.match(promptText(source, { verification: true }), /核验细则/);
  assert.doesNotMatch(promptText(source, { writing: false }), /写作细则/);
  assert.match(promptText(source, { writing: true }), /授权范围[\s\S]*写作细则[\s\S]*不可扩大范围/);
  assert.match(promptText('<!-- conductor:verify -->不完整标记仍保留规则', { verification: false }), /仍保留规则/);
});
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProductReads, plannerReadTargets, readPath, readOnlyCommand, shellReadTargets, wslPath } from './guard.mjs';
import { apply as applyPlugin, nextStep } from './index.mjs';

const apply = (ctx, config, ...rest) => applyPlugin(ctx, { autoVerify: 'off', ...config }, ...rest);
const tick = () => new Promise(resolve => setImmediate(resolve));
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const call = (name, args = {}, owner = 'S1', cwd = '/repo') => ({ name, arguments: args, agent: { id: owner, session: { header: { cwd } } } });

async function executionDenial(guard, execute, exec) {
  const reason = guard(exec);
  assert.ok(reason === undefined || typeof reason === 'string', 'host guards must return synchronously');
  if (reason !== undefined) return reason;
  const result = await execute(exec, async () => ({ isError: false, value: {}, content: [] }));
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  return result.isError ? result.error.message : undefined;
}

test('codex_run guides the planner to dispatch authorized, independently verifiable work', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'conductor-planner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tools = {};
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  try {
    apply({ tools: { register: tool => { tools[tool.name] = tool; }, guard() {} }, on() {} }, { allowHostAccess: true });
  } finally { if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous; }
  const { description, parameters: { properties } } = tools.codex_run;
  assert.match(description, /一单一个可独立验收的结果，超过 8 条按共同前置拆单；彼此独立、各自可验收的工作可以拆成多单并行/);
  assert.match(description, /主机访问写单只锁声明的 scope，scope 互不重叠的写单可同时跑/);
  assert.match(description, /同一步用 wait_seconds: 0 派齐已就绪、写入不重叠的独立任务/);
  assert.match(description, /核验期间可派只读其产物、写入不与之重叠的下一单（最多叠 2 层未验收），仍须通过收尾护栏/);
  assert.match(description, /改变同一真机、虚拟机、服务状态的任务须串行/);
  assert.match(description, /待收尾事项会挡住新开 codex_run，含只读单；可核验或续接/);
  assert.match(tools.codex_status.description, /本批还有别的单在跑时，把它们放进 job_ids 一起等，哪单先结束先返回哪单.*先验收已收到的报告，再用 codex_status（wait_seconds: 3600，job_id 与 job_ids 用 runner 任务号）等任意一单完成/);
  assert.match(tools.codex_status.parameters.properties.wait_seconds.description, /在本轮等待，超时续等仍在跑的任务/);
  assert.match(description, /派单前核对授权。要交文件或启动会落盘的程序就用 write=true/);
  assert.match(description, /scope 列全写入路径，沙箱模式下把 cwd 外的可写目录列入 writable_roots/);
  assert.match(description, /真机、网络和宿主能力列入前置条件，需主机访问时按配置和授权设置 host_access/);
  assert.match(properties.scope.description, /覆盖获准的启动必写路径.*必需写入超出授权时，先澄清再派单/);
  assert.match(properties.writable_roots.description, /cwd 以外需要写入的已有目录.*需要 write=true/);
  assert.match(properties.acceptance.description, /结果、正常观测入口和预期值，只要求本轮可取得的证据/);
  assert.match(properties.acceptance.description, /哈希、校验和、逐文件枚举、纳秒时间戳、过程进度文件及全程零写入或零外发的证明，仅在涉及数据完整性、身份真实性、备份恢复或安全边界时要求，并写明用途/);
});

test('products blocks file/search readers including MCP aliases and every mixed target', async () => {
  const scope = createProductReads({ plannerReadAllow: [] }, async owner => ({ status: 'completed', owner, paths: [] }));
  scope.add('S1', ['/repo/product.md']);
  for (const [name, args] of [
    ['read', { file_path: '/repo/product.md' }], ['ops_read_files', { paths: ['/repo/product.md'] }],
    ['mcp__context__ops_read_files', { files: [{ path: '/repo/product.md' }] }],
    ['mcp__fs__read_file', { path: '/repo/product.md' }], ['read_image', { file_path: '/repo/product.md' }],
    ['wsl-read', { path: '/repo/product.md' }], ['wsl-grep', { path: '/repo/product.md', pattern: 'fact' }],
    ['ops_grep', { path: '/repo/product.md', pattern: 'fact' }], ['grep', { path: '/repo/product.md', pattern: 'fact' }],
    ['mcp__serena__find_symbol', { relative_path: '/repo/product.md', include_body: true }],
    ['mcp__serena__get_symbols_overview', { relative_path: '/repo/product.md' }],
    ...['ops_inspect_local_file', 'ops_read_pdf', 'ops_read_docx', 'ops_read_table', 'ops_diff'].map(name => [name, { path: '/repo/product.md' }]),
  ]) {
    assert.equal(await scope.check(call(name, args), '/repo'), undefined, name);
    const denied = await scope.check(call(name, { ...args, paths: ['/repo/product.md', '/repo/raw.js'] }), '/repo');
    assert.match(denied, /codex_run.*codex_verify/, name);
    for (const text of ['已拒绝', '原料', '不要换命令、语言或工具入口重试']) assert.ok(denied.includes(text), `${name}: ${text}`);
  }
  assert.match(await scope.check(call('read', { file_path: '/repo/product.md' }, 'S2'), '/repo'), /原料/);
  assert.match(await scope.check(call('ops_grep', { pattern: 'fact' }), '/repo'), /原料/);
  assert.match(await scope.check(call('ops_read_files', {}), '/repo'), /原料/);
  assert.match(await scope.check(call('mcp__serena__find_referencing_symbols', { relative_path: '/repo/product.md' }), '/repo'), /原料/);
  assert.equal(await scope.check(call('ops_read_files', { files: [{ path: 'product.md' }] }), '/different-live-directory'), undefined);
  assert.match(await scope.check(call('ops_read_files', { files: [{ path: 'product.md' }], cwd: '/repo' }, 'S1', '/other'), '/repo'), /原料/);
  assert.match(await scope.check(call('ops_grep', { path: 'product.md', outputMode: 'count' }, 'S1', '/other'), '/repo'), /原料/);
  assert.deepEqual(plannerReadTargets(call('ops_glob', { pattern: '**/*.js' })), []);
});

test('products covers shell content commands, redirection, options and uncertain paths', async () => {
  const scope = createProductReads({ plannerReadAllow: [] }, async owner => ({ status: 'completed', owner, paths: [] }));
  scope.add('S1', ['/repo/product']);
  const commands = [
    'cat FILE', 'head -n 4 FILE', 'tail -20 FILE', 'wc -l FILE', "sed -n '1,5p' FILE", "awk '{print $1}' FILE",
    "grep 'fact' FILE", "egrep 'fact' FILE", "fgrep 'fact' FILE", "rg 'fact' FILE", 'nl FILE', 'cut -f 1 FILE',
    'strings FILE', 'hexdump -C FILE', 'od -c FILE', 'dd if=FILE count=1', 'diff FILE /repo/product', 'cmp FILE /repo/product',
    'sha256sum FILE', 'sha1sum FILE', 'md5sum FILE', 'sort FILE', 'uniq FILE', 'paste FILE', 'column FILE',
    "jq '.x' FILE", 'file FILE', 'readelf -h FILE', 'objdump -h FILE', 'nm FILE', 'gzip -t FILE',
    'iconv -f UTF-8 -t UTF-8 FILE', 'base64 -d FILE', 'ssh-keygen -l -f FILE', 'cat < FILE',
  ];
  for (const template of commands) {
    const raw = template.replaceAll('FILE', '/repo/raw');
    assert.match(await scope.check(call('wsl', { command: raw }), '/repo'), /原料/, raw);
    const product = template.replaceAll('FILE', '/repo/product');
    assert.equal(await scope.check(call('wsl', { command: product }), '/repo'), undefined, product);
  }
  for (const command of [
    'cat $FILE', 'FILE=/repo/product; cat "$FILE"', 'cat /repo/*', 'cat /repo/{product,raw}', 'cat $(echo /repo/product)',
    'ls $(cat /repo/raw)', 'cat /repo/product | grep -f /repo/raw', 'cat /repo/product < /repo/raw',
    'grep -f/repo/raw /repo/product', 'diff --from-file=/repo/raw /repo/product', 'hexdump -f /repo/raw /repo/product',
    'grep -nf /repo/raw /repo/product', 'jq -f/repo/raw /repo/product', 'rg --files --ignore-file /repo/raw',
    'grep -ieX /repo/raw', 'grep -veX /repo/raw', 'rg -ieX /repo/raw < /repo/product',
    'grep --fil /repo/raw /repo/product', 'file --files-fr /repo/product',
    `jq -L/repo -n 'import "raw" as $data; $data'`, `jq -n 'include "raw"; .'`,
    'grep -R fact /repo/product', 'rg --follow fact /repo/product', 'rg -nL fact /repo/product',
    'git -C status show HEAD:raw', 'diff -r /repo/product /repo/product',
    'wc --files0-from=/repo/raw', 'sort --files0-from=/repo/raw', 'file -f /repo/raw', 'sha256sum -c /repo/product',
    'find /repo -exec cat {} \\;', 'ls /repo | xargs cat', 'npm test', 'node --check /repo/product',
    'git show HEAD:raw', 'git diff -- /repo/raw', 'cd /repo; cat product',
  ]) assert.match(await scope.check(call('ops_bash', { command }), '/repo'), /原料/, command);
  assert.equal(await scope.check(call('bash', { command: 'cat /repo/product | grep fact | head -5' }), '/repo'), undefined);
  assert.equal(await scope.check(call('bash', { command: 'cat product', workdir: '/repo' }), '/other'), undefined);
  assert.match(await scope.check(call('bash', { command: 'cat product', workdir: '../other' }), '/repo'), /原料/);
  assert.equal(await scope.check(call('bash', { command: "echo 'literal text' | tr a-z A-Z" }), '/repo'), undefined);
});

test('products blocks indirect file inputs and Git content flags; open stays unchanged', async () => {
  const scope = createProductReads({}, async owner => ({ status: 'completed', owner, paths: [] }));
  scope.add('S1', ['/repo/product']);
  for (const command of [
    'git status -v', 'git -C /repo status -vv', 'git status --verbose', 'git status --verb',
    'git ls-files --eol', 'git ls-files --eo',
    'date -uf /repo/raw', 'date --fil=/repo/raw', 'rg --files -nf /repo/raw',
    `awk 'BEGIN { ARGV[1]="/repo/raw"; ARGC=2 } { print }' /repo/product`,
    `awk 'BEGIN { ARGV[ARGC++]="/repo/raw" } 1' /repo/product`,
  ]) {
    assert.equal(readOnlyCommand(command, []), true, command);
    assert.match(await scope.check(call('wsl', { command }), '/repo'), /原料/, command);
  }
});

test('directory discovery remains unrestricted and wc still reads content', async () => {
  const scope = createProductReads({ plannerReadAllow: [] }, async owner => ({ status: 'completed', owner, paths: [] }));
  for (const command of ['ls -la /other', 'ls /other/*', "find /other -name '*.js' -type f", 'stat /other/raw',
    'du -s /other', 'rg --files /other', 'git status --short', 'pwd']) {
    assert.equal(await scope.check(call('wsl', { command }), '/repo'), undefined, command);
  }
  for (const tool of ['glob', 'ops_glob', 'mcp__fs__list_directory']) assert.equal(await scope.check(call(tool, { path: '/other' }), '/repo'), undefined);
  assert.match(await scope.check(call('wsl', { command: 'wc -l /other/raw' }), '/repo'), /原料/);
});

test('allowlist files/directories and the prompt reuse path normalization and resolve local links', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'planner-paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowed = path.join(root, 'allowed');
  mkdirSync(allowed);
  const file = path.join(root, 'file.md'), prompt = path.join(root, 'prompt.md'), raw = path.join(root, 'raw.md');
  for (const p of [file, prompt, raw, path.join(allowed, 'nested.md')]) writeFileSync(p, 'text');
  const scope = createProductReads({ plannerReadAllow: [allowed, file] }, async owner => ({ status: 'completed', owner, paths: [] }), { plannerFile: prompt });
  for (const p of [file, prompt, path.join(allowed, 'nested.md')]) assert.equal(await scope.check(call('read', { file_path: p }, 'S1', root), root), undefined);
  assert.match(await scope.check(call('read', { file_path: raw }, 'S1', root), root), /原料/);
  assert.match(await scope.check(call('read', { file_path: `${file}/child` }, 'S1', root), root), /原料/);
  assert.equal(readPath('C:\\Work\\OUT.md'), readPath('/mnt/c/work/OUT.md'));
  const link = path.join(root, 'link');
  symlinkSync(allowed, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await scope.check(call('read', { file_path: path.join(link, 'nested.md') }, 'S1', root), root), undefined);
  const productScope = createProductReads({ plannerReadAllow: [] }, async owner => ({ status: 'completed', owner, paths: [] }));
  productScope.add('S1', [wslPath(allowed)]);
  assert.match(await productScope.check(call('ops_grep', { path: allowed, pattern: 'text' }, 'S1', root), root), /原料/);
  productScope.add('S1', [path.join(link, 'nested.md')]);
  rmSync(link);
  symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(await productScope.check(call('read', { file_path: path.join(link, 'raw.md') }, 'S1', root), root), /原料/);
  assert.ok(shellReadTargets(`cat ${quote(file)}`, root).includes(readPath(file)));
});

test('products allows only the current DSH session artifact directory', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'planner-records-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const owner of ['S1', 'S2']) {
    mkdirSync(path.join(root, owner));
    writeFileSync(path.join(root, owner, 'progress.md'), 'session work record');
  }
  writeFileSync(path.join(root, 'raw.js'), 'raw source');
  let guard;
  let execute;
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  try {
    apply({ tools: { register() {}, guard(value) { guard = value; } },
      on(name, handler) { if (name === 'tools/execute') execute = handler; },
      get(key) { return key === 'sessionPersistence' ? {
        locate(header) { return { kind: 'jsonl', path: path.join(root, header.id, 'events.v4.jsonl') }; },
      } : undefined; } }, { workspaces: [root], plannerReads: 'products' },
    async (_cfg, args) => ({ status: 'completed', owner: args[2], paths: [] }));
  } finally { if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous; }
  const read = (owner, file) => {
    const exec = call('read', { file_path: file }, owner, root);
    exec.agent.session.header.id = owner;
    return executionDenial(guard, execute, exec);
  };
  for (const owner of ['S1', 'S2']) {
    assert.equal(await read(owner, path.join(root, owner, 'progress.md')), undefined);
    assert.match(await read(owner, path.join(root, owner === 'S1' ? 'S2' : 'S1', 'progress.md')), /原料/);
    assert.match(await read(owner, path.join(root, 'raw.js')), /原料/);
  }
});

test('product refresh is session-scoped, coalesced, throttled, fail-closed and bounded', async () => {
  let time = 0;
  const calls = [];
  let finishRefresh;
  let result = () => new Promise(resolve => { finishRefresh = resolve; });
  const scope = createProductReads({ plannerReadAllow: [] }, async owner => { calls.push(owner); return result(owner); }, { now: () => time });
  const read = (file, owner = 'S1') => scope.check(call('read', { file_path: file }, owner), '/repo');
  let settled = false;
  const first = read('/repo/product').then(value => { settled = true; return value; });
  const concurrent = read('/repo/product');
  const raw = read('/repo/raw');
  await tick();
  assert.deepEqual(calls, ['S1']);
  assert.equal(settled, false, 'the first read must wait for product recovery');
  finishRefresh({ status: 'completed', owner: 'S1', paths: ['/repo/product'] });
  assert.equal(await first, undefined);
  assert.equal(await concurrent, undefined);
  assert.match(await raw, /原料/);
  assert.equal(await read('/repo/product'), undefined);
  for (let i = 0; i < 30; i++) assert.match(await read(`/repo/raw${i}`), /原料/);
  time = 24_999;
  assert.match(await read('/repo/raw'), /原料/);
  assert.deepEqual(calls, ['S1']);
  time = 25_000;
  result = () => { throw new Error('runner unavailable'); };
  const failed = await read('/repo/raw');
  assert.match(failed, /产物登记恢复失败.*已拒绝/);
  assert.doesNotMatch(failed, /暂时无法确认/);
  assert.equal(await read('/repo/raw'), failed);
  assert.deepEqual(calls, ['S1', 'S1']);
  assert.equal(await read('/repo/product'), undefined);
  result = owner => ({ status: 'completed', owner, paths: [] });
  assert.match(await read('/repo/product', 'S2'), /原料/);
  assert.deepEqual(calls, ['S1', 'S1', 'S2']);
  time += 25_000;
  result = () => ({ status: 'completed', owner: 'S2', paths: ['/repo/other-session'] });
  const wrongOwner = await read('/repo/other-session');
  assert.match(wrongOwner, /产物登记恢复失败.*已拒绝/);
  assert.doesNotMatch(wrongOwner, /暂时无法确认/);
  assert.equal(await read('/repo/other-session'), wrongOwner);
  result = owner => ({ status: 'completed', owner, paths: [] });
  scope.add('cap', Array.from({ length: 10_001 }, (_, i) => `/repo/file${i}`));
  assert.match(await read('/repo/file0', 'cap'), /原料/);
  assert.equal(await read('/repo/file10000', 'cap'), undefined);
});

test('apply updates products on completion while open mode keeps its guard and guidance', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'planner-apply-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mount = '/repo';
  const create = mode => {
    const tools = {}, guards = [], calls = [];
    let execute;
    const previous = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = root;
    try {
      apply({ tools: { register: tool => tools[tool.name] = tool, guard: guard => guards.push(guard) },
        on(name, handler) { if (name === 'tools/execute') execute = handler; } },
        { workspaces: [mount], plannerReads: mode }, async (_cfg, argv) => {
          calls.push(argv);
          if (argv[0] === 'list') return { jobs: [], total: 0 };
          if (argv[0] === 'start') return { job_id: 'J1', status: 'completed', cwd: mount,
            files_changed: [{ path: 'product.md', change: 'added' }], write_paths: ['extra.md'], log_dir: '/jobs/J1' };
          if (argv[0] === 'products') return { status: 'completed', owner: argv[2], paths: [] };
          throw new Error(`Unexpected ${argv[0]}`);
        });
    } finally { if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous; }
    return { tools, guard: guards[0], calls, check: exec => executionDenial(guards[0], execute, exec) };
  };
  const h = create('products');
  await h.tools.codex_run.execute({ task: 'Write the requested product.', acceptance: ['Product exists'], write: true }, call('codex_run'));
  for (const file of ['/repo/product.md', '/repo/extra.md', '/jobs/J1/last_message.txt']) assert.equal(h.guard(call('read', { file_path: file })), undefined);
  assert.match(await h.check(call('read', { file_path: '/repo/raw.js' })), /原料/);
  assert.match(await h.check(call('read', { file_path: '/repo/product.md' }, 'S2')), /原料/);
  assert.equal(h.guard(call('read', { file_path: '/repo/raw.js' }, 'S1', '/outside')), undefined);
  assert.match(h.guard(call('write', { path: '/repo/product.md' })), /已拒绝/);
  const open = create('open');
  assert.equal(open.guard(call('read', { file_path: '/repo/raw.js' })), undefined);
  assert.equal(open.guard(call('wsl', { command: 'cat /repo/raw.js' })), undefined);
  assert.deepEqual(open.calls, []);
  const job = { job_id: 'J', status: 'completed' };
  assert.equal(nextStep(job), nextStep(job, undefined, undefined, { plannerReads: 'open' }));
  assert.doesNotMatch(nextStep(job), /codex_verify/);
  assert.match(nextStep(job, undefined, undefined, { plannerReads: 'products' }), /机械核对.*codex_verify/);
});

test('products keeps runner reports and history within the session and caches artifact ownership', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'planner-ownership-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const make = mode => {
    const tools = {}, calls = [];
    const previous = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = root;
    try {
      apply({ tools: { register: tool => tools[tool.name] = tool, guard() {} }, on() {} },
        { workspaces: ['/repo'], plannerReads: mode }, async (_cfg, args) => {
          calls.push(args);
          if (args[0] === 'status') return { job_id: args[1], status: 'completed', cwd: '/repo',
            context: { owner: args[1] === 'own' ? 'S1' : 'S2' } };
          if (args[0] === 'output') return { text: 'report', eof: true };
          if (args[0] === 'list') return { jobs: [], total: 0 };
          if (args[0] === 'summary') return { groups: [], total: 0 };
          throw new Error(`Unexpected ${args[0]}`);
        });
    } finally { if (previous === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previous; }
    return { tools, calls };
  };
  const exec = call('codex_output');
  const h = make('products');
  for (const tool of ['codex_output', 'codex_status', 'codex_cancel']) {
    await assert.rejects(h.tools[tool].execute({ job_id: 'foreign' }, exec), /无法确认任务属于本会话|任务不属于本会话/);
  }
  await h.tools.codex_output.execute({ job_id: 'own' }, exec);
  await h.tools.codex_output.execute({ job_id: 'own', offset: 1 }, exec);
  assert.equal(h.calls.filter(args => args[0] === 'status' && args[1] === 'own').length, 1);
  assert.equal(h.calls.filter(args => args[0] === 'output').length, 2);
  for (const tool of ['codex_jobs', 'codex_summary']) {
    await assert.rejects(h.tools[tool].execute({ session_id: 'S2' }, exec), /只能读取本会话/);
    await h.tools[tool].execute({}, exec);
    assert.ok(h.calls.at(-1).includes('--owner'));
    assert.equal(h.calls.at(-1)[h.calls.at(-1).indexOf('--owner') + 1], 'S1');
    assert.equal(h.calls.at(-1).includes('--job-id'), false);
  }
  const open = make('open');
  assert.equal((await open.tools.codex_output.execute({ job_id: 'foreign' }, exec)).text, 'report');
  assert.equal(open.calls.length, 1);
  assert.equal((await open.tools.codex_status.execute({ job_id: 'foreign' }, exec)).context.owner, 'S2');
  await open.tools.codex_jobs.execute({ session_id: 'S2' }, exec);
  assert.ok(open.calls.at(-1).includes('S2'));
});

// Delivery integrity regressions, scoped to keep the existing fixtures independent.
{
  const { default: test } = await import('node:test');
  const { default: assert } = await import('node:assert/strict');
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { default: path } = await import('node:path');
  const { apply } = await import('./index.mjs');

  function fixture(t, config = {}, run = async () => ({ jobs: [], total: 0 }), services = {}, initialize = () => {}) {
    const root = mkdtempSync(path.join(tmpdir(), 'planner-integrity-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const tools = {}, hooks = {}, sections = [];
    const previous = process.env.LOCALAPPDATA;
    initialize(path.join(root, 'dsh-codex-conductor'));
    process.env.LOCALAPPDATA = root;
    try {
      apply({ tools: { register(tool) { tools[tool.name] = tool; }, guard() {} },
        on(name, fn) { (hooks[name] ??= []).push(fn); },
        get(name) { return name === 'systemPrompt' ? { section(s) { sections.push(s); } } : services[name]; } },
      { autoVerify: 'off', closeoutGuard: false, plannerPromptFile: path.join(root, 'absent.md'),
        reportSchema: '/fixtures/report.v2.schema.json', ...config }, run);
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
    }
    return { tools, hooks, sections, state: path.join(root, 'dsh-codex-conductor') };
  }

  test('P5 pre-step does not enumerate host jobs without held notices', async context => {
    let reads = 0;
    const { hooks } = fixture(context, {}, undefined, { jobs: { list() { reads++; return []; } } });
    await preStep(hooks, { agent: { id: 'none', session: { log: [] } }, messages: [] });
    assert.equal(reads, 0);
  });

  test('T3 planner keeps writing rules for mixed work and drops them for code-only requests', context => {
    const root = mkdtempSync(path.join(tmpdir(), 'planner-sections-'));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const plannerPromptFile = path.join(root, 'planner.md');
    writeFileSync(plannerPromptFile, '常规规则\n<!-- conductor:writing -->专用写作规则<!-- /conductor:writing -->');
    const { sections } = fixture(context, { plannerPromptFile });
    const prompt = sections.find(section => section.name === 'codex-conductor:planner');
    const render = (...messages) => prompt.text({ scope: { session: { log: messages.map(text =>
      ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })) } } });
    assert.match(render('继续'), /专用写作规则/);
    assert.match(render('写教程', '继续修改代码'), /专用写作规则/);
    assert.match(render('重构代码并撰写 README'), /专用写作规则/);
    assert.match(render('给 README 写部署说明'), /专用写作规则/);
    assert.doesNotMatch(render('修复代码并运行单元测试'), /专用写作规则/);
    assert.match(render('修复代码并运行单元测试'), /常规规则/);
  });

  test('planner workflow permits evidence-backed direct review and retains mandatory verification', t => {
    const { sections } = fixture(t);
    const text = sections.find(s => s.name === 'codex-conductor:planner').text({});
    assert.match(text, /按复核规则确需核验时/);
    assert.match(text, /must_verify/);
    assert.match(text, /安全.*数据完整性/);
    assert.match(text, /证据充分.*直接.*codex_review/);
  });

  async function preStep(hooks, step) {
    let next = async () => ({ kind: 'enter', messages: step.messages });
    for (const hook of [...hooks['agent/pre-step']].reverse()) { const after = next; next = () => hook(step, after); }
    return next();
  }

  for (const failure of [false, true]) test(`retired notification is consumed only after durable hold: write failure=${failure}`, async t => {
    const message = { id: 'notice-original', role: 'user', source: { kind: 'tool-jobs', form: 'notice' },
      content: [{ type: 'text', text: 'background job BG1 completed' }] };
    const agent = { id: 'old', session: { header: { cwd: '/work' }, log: [] } };
    const { hooks, state } = fixture(t, {}, undefined, { jobs: { list: () => [{ id: 'BG1', kind: 'codex', label: 'Codex J1' }] } }, state => {
      mkdirSync(state, { recursive: true });
      writeFileSync(path.join(state, 'handover.json'), JSON.stringify({ links: { next: { from: 'old' } } }));
      if (failure) mkdirSync(path.join(state, 'held-notices.json'));
    });
    const result = await preStep(hooks, { agent, messages: [message] });
    if (failure) {
      assert.equal(result.kind, 'enter');
      assert.deepEqual(result.messages, [message]);
      const human = { id: 'next-human', source: { kind: 'user' }, content: [] };
      const successor = { id: 'next', session: { header: { cwd: '/work' }, log: [] } };
      const later = await preStep(hooks, { agent: successor, messages: [human] });
      assert.deepEqual(later.messages, [human], 'a failed hold must not replay the original notice in the successor');
    } else {
      assert.equal(result.kind, 'reject');
      assert.deepEqual(JSON.parse(readFileSync(path.join(state, 'held-notices.json'), 'utf8')), { next: [{ ...message, held_owner: 'old' }] });
      await preStep(hooks, { agent, messages: [message] });
      assert.equal(JSON.parse(readFileSync(path.join(state, 'held-notices.json'), 'utf8')).next.length, 1);
    }
  });

  test('review execution reports field destinations first and never sends invalid evidence to the runner', async t => {
    const source = { job_id: 'J1', status: 'completed', execution_status: 'completed', report_status: 'valid',
      context: { owner: 'S1', acceptance: ['运行测试'] },
      structured: { criteria: [{ criterion: '运行测试', status: 'not_met', evidence: '失败' }],
        deviations: [], unresolved: [], blockers: [] } };
    const { tools } = fixture(t, {}, async (_cfg, [command]) => {
      if (command === 'status') return source;
      if (command === 'list') return { jobs: [], total: 0 };
      throw new Error(`Invalid review reached runner: ${command}`);
    });
    const args = { job_id: 'J1', status: 'needs_changes', must_verify_note: '附加依据',
      criteria: [{ index: 1, status: 'not_met', evidence: '测试仍失败' }] };
    await assert.rejects(tools.codex_review.execute(args, { agent: { id: 'S1', session: { log: [] } } }), error => {
      assert.match(error.message, /^codex_review: 还错的字段及修改位置：[\s\S]*must_verify_note 不存在，依据写进 criteria\[i\].evidence/);
      return true;
    });
    const schema = tools.codex_review.parameters;
    assert.equal(schema.additionalProperties, false);
    for (const key of ['criteria', 'report_rows', 'accepted_deviations', 'blockers']) assert.equal(schema.properties[key].items.additionalProperties, false);
  });

  for (const [label, config, expected, forbidden] of [
    ['locked Codex', { lockEngine: true, defaultEngine: 'codex', gemini: { command: 'C:\\tools\\agy.exe' } }, /锁定.*Codex/, /默认换另一引擎/],
    ['same engine', { crossEngineVerify: false, gemini: { command: 'C:\\tools\\agy.exe' } }, /默认沿用原任务引擎/, /默认换另一引擎/],
    ['fixed verifier', { lockEngine: true, defaultEngine: 'gemini', verifyEngine: 'codex', gemini: { command: 'C:\\tools\\agy.exe' } }, /核验.*固定.*Codex/, /codex_verify 都由它执行/],
    ['cross engine', { gemini: { command: 'C:\\tools\\agy.exe' } }, /默认换另一引擎/, /默认沿用原任务引擎/],
  ]) test(`verification description follows effective configuration: ${label}`, t => {
    const { tools } = fixture(t, config);
    assert.match(tools.codex_verify.description, expected);
    assert.doesNotMatch(tools.codex_verify.description, forbidden);
    assert.match(tools.codex_verify.parameters.properties.engine.description, expected);
  });

  test('identical-outcome refusal records job and category and appears in runtime statistics', async t => {
    const acceptance = ['核对原始结果'];
    const task = '核对离线结果并记录差异。';
    const jobs = ['first', 'second'].map((job_id, i) => ({ job_id, status: 'completed', execution_status: 'completed',
      cwd: '/work', sandbox: 'workspace-write', scope: ['docs'], started_at: i + 1, finished_at: i + 1.5,
      verification_status: 'unreviewed', report_status: 'valid', review_status: 'needs_attention', files_changed: [],
      context: { owner: 'S1', task, acceptance, write: true, ...(i ? { continuation: { parent_job_id: 'first' } } : {}) },
      structured: { summary: '条件缺失', criteria: [{ criterion: acceptance[0], status: 'blocked', evidence: '前置未满足' }],
        files_changed: [], deviations: [], unresolved: [], blockers: [{ id: 'missing', kind: 'implementation',
          message: '前置未满足', question: '', resolution: '' }] } }));
    const run = async (_cfg, [command, id]) => {
      if (command === 'status') return structuredClone(jobs.find(j => j.job_id === id));
      if (command === 'list') return { jobs: [...jobs].reverse(), total: 2 };
      if (command === 'summary') return { groups: [] };
      if (command === 'repeat-guard') return { status: 'completed' };
      throw new Error(`Unexpected runner call ${command}`);
    };
    const { tools, hooks, state } = fixture(t, {}, run);
    const agent = { id: 'S1', session: { header: { cwd: '/work' }, log: [] } };
    await assert.rejects(tools.codex_run.execute({ task, acceptance, write: true, scope: ['docs'] }, { agent }), /连续两轮/);
    const file = path.join(state, 'predispatch-events.jsonl');
    assert.ok(existsSync(file), 'the rejected attempt must create a statistics event');
    const events = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    const event = events.find(row => row.category === 'convergence_blocked');
    assert.ok(event);
    assert.equal(event.job_id, 'second');
    assert.ok(Number.isFinite(Date.parse(event.at)));
    const exec = { name: 'codex_runtime', arguments: {}, agent };
    let next = async () => ({ value: {}, content: [] });
    for (const hook of [...hooks['tools/execute']].reverse()) { const after = next; next = () => hook(exec, after); }
    const result = await next();
    assert.equal(result.value.closeout_stats.total.convergence_blocked, 1);
    assert.match(result.content.map(c => c.text ?? '').join('\n'), /连续相同结论拦截.*1/);
  });

  const reworkNotice = { id: 'review-notice', role: 'user', source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: 'background job BG-review completed' }] };
  const reworkAgent = id => ({ id, status: 'idle', session: { header: { cwd: '/work' }, log: [] } });
  const reworkJob = { id: 'BG-review', owner: 'A', kind: 'codex', label: 'Codex J-review', startedAt: 1 };
  const reworkLinks = (state, links) => { mkdirSync(state, { recursive: true });
    writeFileSync(path.join(state, 'handover.json'), JSON.stringify({ links })); };

  test('rework archived successor persists notices without submitting to its inbox', async t => {
    const target = reworkAgent('B');
    const submitted = [];
    target.followup = message => submitted.push(message);
    target.inject = target.followup;
    const { hooks, state } = fixture(t, {}, undefined, {
      jobs: { list: () => [reworkJob] }, agents: { get: id => id === 'B' ? target : undefined },
      workspaceRegistry: { archivedSessionIds: ['B'] },
    }, state => reworkLinks(state, { B: { from: 'A' } }));
    assert.equal((await preStep(hooks, { agent: reworkAgent('A'), messages: [reworkNotice] })).kind, 'reject');
    assert.equal(submitted.length, 0);
    const held = JSON.parse(readFileSync(path.join(state, 'held-notices.json'), 'utf8'));
    assert.equal(held.B[0].id, reworkNotice.id);
  });

  for (const change of ['revert', 'continue']) test(`rework held notices follow current ownership after ${change}`, async t => {
    const { hooks, state } = fixture(t, {}, undefined, { jobs: { list: () => [reworkJob] } },
      state => reworkLinks(state, { B: { from: 'A' } }));
    await preStep(hooks, { agent: reworkAgent('A'), messages: [reworkNotice] });
    reworkLinks(state, change === 'revert' ? {} : { B: { from: 'A' }, C: { from: 'B' } });
    const human = { id: 'human-review', source: { kind: 'user' }, content: [] };
    const former = await preStep(hooks, { agent: reworkAgent('B'), messages: [human] });
    assert.equal(former.messages.some(message => message.id === reworkNotice.id), false);
    const current = await preStep(hooks, { agent: reworkAgent(change === 'revert' ? 'A' : 'C'), messages: [human] });
    assert.deepEqual(current.messages.map(message => message.id), [human.id, reworkNotice.id]);
    assert.equal(current.messages[1].held_owner, undefined, 'routing metadata must not reach the host');
  });

  test('rework mixed retired step stores each original notice ID only once globally', async t => {
    const { hooks, state } = fixture(t, {}, undefined, { jobs: { list: () => [reworkJob] } },
      state => reworkLinks(state, { B: { from: 'A' } }));
    const old = reworkAgent('A');
    old.session.log.push({ type: 'turn/end', time: 1000, data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
    const other = { id: 'other-plugin', source: { kind: 'plugin:other' }, content: [] };
    await preStep(hooks, { agent: old, messages: [reworkNotice, other] });
    const held = Object.values(JSON.parse(readFileSync(path.join(state, 'held-notices.json'), 'utf8'))).flat();
    assert.equal(held.filter(message => message.id === reworkNotice.id).length, 1);
  });

  test('rework successor status query reuses a predecessor background monitor', async t => {
    const entries = [{ ...reworkJob, status: 'running' }];
    let starts = 0;
    const jobs = { list: owner => owner ? entries.filter(job => job.owner === owner) : entries,
      wait: async () => ({ status: 'running' }),
      start: () => { starts++; return 'duplicate'; } };
    const { tools } = fixture(t, {}, async (_cfg, [command]) => {
      if (command === 'status') return { job_id: 'J-review', status: 'running', context: { owner: 'A' } };
      if (command === 'list') return { jobs: [], total: 0 };
      throw new Error(command);
    }, { jobs }, state => reworkLinks(state, { B: { from: 'A' } }));
    const result = await tools.codex_status.execute({ job_id: 'J-review', wait_seconds: 0 }, { agent: reworkAgent('B') });
    assert.equal(starts, 0);
    assert.equal(result.background_job_id, reworkJob.id);
  });

  test('rework unreadable links leave unrelated dispatch and current jobs available with warning', async t => {
    const { hooks, tools } = fixture(t, {}, undefined, {}, state => {
      mkdirSync(state, { recursive: true }); writeFileSync(path.join(state, 'handover.json'), '{');
    });
    const agent = reworkAgent('new-session');
    const exec = { name: 'codex_run', arguments: {}, agent };
    let next = async () => ({ value: 'available', content: [] });
    for (const hook of [...hooks['tools/execute']].reverse()) { const after = next; next = () => hook(exec, after); }
    assert.equal((await next()).value, 'available');
    const result = await tools.codex_jobs.execute({ session_id: 'current' }, { agent });
    assert.match(JSON.stringify(result), /交接状态文件不可读/);
  });

  test('rework running change retry refusal records a convergence statistic', async t => {
    const task = '核对当前交付物并记录检查结果。', acceptance = ['检查结果'];
    const source = { job_id: 'retry-running', status: 'running', execution_status: 'running',
      cwd: '/work', sandbox: 'workspace-write', scope: ['docs'],
      context: { owner: 'A', task, acceptance, write: true, routing: { convergence_override: true } } };
    const { tools, state } = fixture(t, {}, async (_cfg, [command]) => {
      if (command === 'list') return { jobs: [source], total: 1 };
      if (command === 'status') return structuredClone(source);
      throw new Error(command);
    });
    await assert.rejects(tools.codex_run.execute({ task, acceptance, write: true, scope: ['docs'],
      rerun_after_change: '环境已变化' }, { agent: reworkAgent('A') }), /变化重试.*尚在运行/);
    const events = readFileSync(path.join(state, 'predispatch-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(events.find(event => event.category === 'convergence_blocked')?.job_id, source.job_id);
  });
}
