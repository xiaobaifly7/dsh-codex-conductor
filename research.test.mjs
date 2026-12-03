import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as researchMod from './research.mjs';

// e2e5（11-30）规划端任务书原句。
const E2E5_ENGINE_HEAD = '【引擎命令】powershell.exe -NoProfile -File "D:/AI-Workspace/ops/collectors/last30days/run.ps1" "Monero / XMR" --days 30 ' +
  '--search youtube,hackernews,web,x --output "D:/AI-Workspace/ops/collectors/last30days/data/monero-30d-20261130/engine.json"\n';
test('research task rules recognise last30days engine runs and social follow-ups from one constant list', () => {
  const { researchEngineTask, researchSocialTask, RESEARCH_TASK_RULES } = researchMod;
  assert.ok(Array.isArray(RESEARCH_TASK_RULES.engine) && Array.isArray(RESEARCH_TASK_RULES.social));
  for (const task of [E2E5_ENGINE_HEAD, 'collectors\\last30days\\run.ps1 "topic" --days 30', 'last30days/run.ps1 "Monero / XMR" --plan p.json']) {
    assert.equal(researchEngineTask(task), true, task);
    assert.equal(researchSocialTask(task), false, task);
  }
  // 引擎单写了用 OpenCLI 读已知线程，仍按引擎单识别。
  assert.equal(researchSocialTask(`${E2E5_ENGINE_HEAD}需要时用 OpenCLI twitter thread 读取已知线程。`), false);
  for (const task of ['用 D:/x/scripts/reddit_capture.js 补采 r/Monero', '跑 x_capture.js 取回复', 'OpenCLI `twitter thread` 取回复树',
    'python mychrome_client.py --config a.toml']) assert.equal(researchSocialTask(task), true, task);
  // 只读、修改或说明 run.ps1 的维护单、综述单不是引擎单（PR #147 审查）。
  for (const task of ['总结 last30days 的输出', '修 run.ps1 的语法', '读 reddit 的帖子', undefined,
    '修 collectors/last30days/run.ps1：给 Node 子进程设 HTTPS_PROXY。不要运行 refresh-x-cookies.py，只改脚本。',
    '读 collectors/last30days/data/m/engine.json（run.ps1 产出）写综述', '用 last30days 的 run.ps1 包装器说明写进 README']) {
    assert.equal(researchEngineTask(task), false, String(task));
  }
});

test('research final answers need the three headings at line start and the raw source states', () => {
  const { missingResearchHeadings, missingSourceStates, engineOutputPath } = researchMod;
  // e2e5 seq 235：三个词只在一句话里提到，不是小标题。
  const e2e5 = '**一句话结论**：……\n\n文件里分四节：总览、来源原话（带原链接）、已核实事实（每条数字标明来自哪个文件）、个人看法（明确标注是推断）。X 整条线取数失败。';
  assert.deepEqual(missingResearchHeadings(e2e5), ['来源原话', '已核实事实', '个人看法']);
  assert.deepEqual(missingResearchHeadings(''), ['来源原话', '已核实事实', '个人看法']);
  for (const good of ['## 一、来源原话\n…\n**已核实事实**\n…\n3. 个人看法（推断）', '### 来源原话\n### 已核实事实\n### 个人看法',
    '【来源原话】\n> 【已核实事实】\n个人看法：本节是推断', '- **来源原话**\n- **已核实事实**\n- **个人看法**',
    '**一、来源原话**\n**二、已核实事实**\n**三、个人看法**', '1. 来源原话\n2. 已核实事实\n3. 个人看法', '# 来源原话\n###### 已核实事实\n* 个人看法',
    '## Source quotes\n## Verified facts\n## Personal view', '**Source quotes**\n- Verified facts\n1. Opinion']) {
    assert.deepEqual(missingResearchHeadings(good), [], good);
  }
  const status = { x: { state: 'unreachable' }, youtube: { state: 'partial' }, hackernews: { state: 'ok' }, grounding: { state: 'ok' } };
  assert.deepEqual(missingSourceStates(e2e5, status), ['x=unreachable', 'youtube=partial', 'hackernews=ok', 'grounding=ok']);
  assert.deepEqual(missingSourceStates('x：unreachable；youtube：partial（429）；hackernews、网页：ok', status), []);
  assert.deepEqual(missingSourceStates('x lookup ok', { x: { state: 'ok' } }), []);
  assert.deepEqual(missingSourceStates('x tokens', { x: { state: 'ok' } }), ['x=ok']);
  assert.deepEqual(missingSourceStates('', undefined), []);
  // 状态值要和来源名写在同一行、相距 40 字以内（e2e7 第 5 条）：三个标题加“一切 ok，部分 partial”不算照抄。
  const answers = JSON.parse(readFileSync(new URL('./fixtures/research-final-answers.json', import.meta.url), 'utf8'));
  assert.deepEqual(missingSourceStates(answers.e2e7_seq167, answers.source_status), []);
  assert.deepEqual(missingSourceStates(answers.e2e6_summary_lines, answers.source_status), []);
  const vague = '## 来源原话\n…\n## 已核实事实\n一切 ok，部分 partial。\n## 个人看法\n…';
  assert.deepEqual(missingResearchHeadings(vague), []);
  assert.deepEqual(missingSourceStates(vague, answers.source_status), ['grounding=ok', 'hackernews=ok', 'x=ok', 'youtube=partial']);
  assert.deepEqual(missingSourceStates('x\n: ok', { x: { state: 'ok' } }), ['x=ok'], 'different lines');
  assert.deepEqual(missingSourceStates(`x ${'。'.repeat(41)} ok`, { x: { state: 'ok' } }), ['x=ok'], 'over 40 chars apart');
  assert.deepEqual(missingSourceStates(`ok ${'。'.repeat(38)} X`, { x: { state: 'ok' } }), []);
  assert.deepEqual(missingSourceStates('xbox ok', { x: { state: 'ok' } }), ['x=ok'], 'x inside a word');
  assert.deepEqual(missingSourceStates('推特：unreachable；YouTube partial；HN ok；Hacker News 也是 ok；网页搜索 ok；Reddit：partial',
    { x: { state: 'unreachable' }, youtube: { state: 'partial' }, hackernews: { state: 'ok' }, grounding: { state: 'ok' }, reddit: { state: 'partial' } }), []);
  assert.equal(engineOutputPath(E2E5_ENGINE_HEAD), 'D:/AI-Workspace/ops/collectors/last30days/data/monero-30d-20261130/engine.json');
  assert.equal(engineOutputPath('run.ps1 --output data/e.json', 'D:/ops/'), 'D:/ops/data/e.json');
  assert.equal(engineOutputPath('run.ps1 --output ~/e.json', 'D:/ops'), '~/e.json');
  assert.equal(engineOutputPath('run.ps1 --emit json'), undefined);
});

test('readSourceStatus reads only bounded local-drive files and skips everything else', () => {
  const { readSourceStatus } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-read-'));
  try {
    const file = path.join(dir, 'engine.json');
    writeFileSync(file, JSON.stringify({ source_status: { x: { state: 'unreachable' } } }));
    const local = /^[A-Za-z]:[\\/]/.test(file);
    assert.deepEqual(readSourceStatus(file), local ? { x: { state: 'unreachable' } } : undefined);
    assert.equal(readSourceStatus(file, 10), undefined, 'over the size cap');
    writeFileSync(path.join(dir, 'bad.json'), '{bad');
    for (const skipped of [path.join(dir, 'bad.json'), path.join(dir, 'missing.json'), dir, '\\\\server\\share\\engine.json',
      '//server/share/engine.json', '/home/u/engine.json', '~/engine.json', undefined]) {
      assert.equal(readSourceStatus(skipped), undefined, String(skipped));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('built-in web_fetch to walled sites is refused before any request, other hosts pass', () => {
  const { blockedFetchRefusal, RESEARCH_TASK_RULES } = researchMod;
  assert.deepEqual(RESEARCH_TASK_RULES.blockedFetchTools, ['web_fetch']);
  // Trocador 会话 session-648a9598 第 47 轮 seq 3680、3681、3709、3715 原样参数（日志里 arguments 是 JSON 字符串），四次都卡约 10 秒后 fetch failed。
  for (const args of [
    '{"url":"https://www.reddit.com/r/Monero/comments/yja2t5/trocadorapp_launches_affiliate_system_with_api/.json"}',
    '{"url":"https://old.reddit.com/r/Monero/comments/yja2t5/trocadorapp_launches_affiliate_system_with_api/"}',
    '{"url":"https://www.reddit.com/r/Monero/comments/yja2t5/"}',
    '{"url":"https://r.jina.ai/https://www.reddit.com/r/Monero/comments/yja2t5/"}',
  ]) assert.match(blockedFetchRefusal('web_fetch', args), /不走代理.*research-routing.*派 Reddit 单.*last30days 引擎单/, args);
  for (const url of ['https://redd.it/yja2t5', 'https://www.x.com/monero', 'https://x.com/i/status/1', 'https://mobile.twitter.com/a',
    'https://m.youtube.com/watch?v=1', 'https://youtu.be/abc', 'https://YouTube.com/@x', 'https://r.jina.ai/x.com/monero',
    'https://r.jina.ai/http://old.reddit.com/r/Monero']) {
    assert.ok(blockedFetchRefusal('web_fetch', { url }), url);
  }
  const x = blockedFetchRefusal('web_fetch', { url: 'https://x.com/i/status/1' });
  assert.match(x, /派 last30days 引擎单。.*403\/429、验证页或登录跳转时停止所有 X 通道/);
  assert.match(x, /纯 bird HTTP 401 或 Cookie 失效时，任务允许且原任务与每日共享预算都足够时，只从主 Chrome 读取现有 Cookie 一次，再只重跑 X 一次/);
  assert.match(x, /禁止刷新、预算不足或恢复失败时，只停止 bird 检索，X 覆盖记为 partial，已知链接用 FxTwitter 读取。OpenCLI 仅用于读取已知线程/);
  // 经 tool_call 包一层的同样拦；直接执行模式的提示改为自己按技能做。
  assert.ok(blockedFetchRefusal('tool_call', { name: 'web_fetch', arguments: { url: 'https://www.reddit.com/r/Monero/' } }));
  const direct = blockedFetchRefusal('web_fetch', { url: 'https://www.reddit.com/r/Monero/' }, true);
  assert.match(direct, /playwright-mychrome.*reddit_capture.*PowerShell 跑 last30days 的 run\.ps1/);
  assert.doesNotMatch(direct, /派单/);
  // seq 3708 的 trocador.app 当时直连 200，照常放行；相似域名、非抓取工具、解析不了的参数和 URL 都放行。
  for (const url of ['https://trocador.app/en/docs/', 'https://github.com/monero-project/monero', 'https://notreddit.com/r/a',
    'https://x.company.com/a', 'https://r.jina.ai/https://trocador.app/en/docs/', 'not a url', 'https://r.jina.ai/']) {
    assert.equal(blockedFetchRefusal('web_fetch', { url }), undefined, url);
  }
  assert.equal(blockedFetchRefusal('web_search', { url: 'https://www.reddit.com/' }), undefined);
  assert.ok(blockedFetchRefusal('web_fetch', { url: 'https://reddit.com./r/a' }), 'trailing-dot host');
  assert.equal(blockedFetchRefusal('web_fetch', '{bad json'), undefined);
  assert.equal(blockedFetchRefusal('web_fetch', {}), undefined);
  assert.equal(blockedFetchRefusal('tool_call', { name: 'web_fetch' }), undefined);
});

test('researchOutputDirs: engine runs use the --output folder, other briefs their scope and required writes', () => {
  const { researchOutputDirs } = researchMod;
  assert.deepEqual(researchOutputDirs({ task: E2E5_ENGINE_HEAD, scope: ['D:/AI-Workspace/ops/collectors/last30days/config'] }),
    ['D:\\AI-Workspace\\ops\\collectors\\last30days\\data\\monero-30d-20261130']);
  // e2e9 seq 86 的 Reddit 单；e2e8 seq 221 的综述单（scope 是报告文件、required_writes 是相对路径）。
  assert.deepEqual(researchOutputDirs({ task: 'reddit_capture.js', cwd: 'D:/AI-Workspace/ops/tech-frontier-research',
    scope: ['D:/AI-Workspace/ops/tech-frontier-research/data/zed-reddit-20261201-a'],
    required_writes: ['D:/AI-Workspace/ops/tech-frontier-research/data/zed-reddit-20261201-a/stats.md'] }),
  ['D:\\AI-Workspace\\ops\\tech-frontier-research\\data\\zed-reddit-20261201-a']);
  assert.deepEqual(researchOutputDirs({ task: '写报告', cwd: 'D:/Docs/e2e8-plan', scope: ['D:/Docs/e2e8-plan/report.md'], required_writes: ['report.md'] }),
    ['D:\\Docs\\e2e8-plan']);
  // 只认本机盘符：UNC、WSL、~ 开头和没有盘符 cwd 的相对路径都丢掉。
  assert.deepEqual(researchOutputDirs({ task: 'x', scope: ['\\\\server\\share\\out', '//server/share/out', '/home/u/out', '~/out', 'rel'] }), []);
  assert.deepEqual(researchOutputDirs({ task: 'x', cwd: '/mnt/d/w', scope: ['rel'] }), []);
  assert.deepEqual(researchOutputDirs(undefined), []);
  // 采集单之后派的其他单只取 required_writes，不取 scope（改代码的单 scope 常是整个仓库，0.9.225 审查建议 4）。
  assert.deepEqual(researchOutputDirs({ task: '修 a.py', scope: ['C:/Users/u/Documents/GitHub/repo'] }, undefined, true), []);
  assert.deepEqual(researchOutputDirs({ task: '写报告', cwd: 'D:/Docs/e2e8-plan', scope: ['D:/Docs'], required_writes: ['report.md'] }, undefined, true),
    ['D:\\Docs\\e2e8-plan']);
});

test('source quotes must appear verbatim in this session\'s research products', () => {
  const { sourceQuotes, unverifiedQuotes, normalizeQuote } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-quotes-'));
  try {
    const local = /^[A-Za-z]:[\\/]/.test(dir);
    const source = 'in some ways zed\'s diff is better\n\n      thus i haven\'t launched vscode for months.';
    mkdirSync(path.join(dir, 'raw'));
    // Reddit raw 是 JSON 里再套一层 JSON 字符串；还有不读的 .yml 和超过上限的文件。
    writeFileSync(path.join(dir, 'raw', 'post.json'), JSON.stringify({ text: JSON.stringify({ body: 'Jason from the Longbridge team is basically periodically publishing &quot;stable&quot; snapshots' }) }));
    writeFileSync(path.join(dir, 'quotes.md'), `> ${source}\n> I don’t use worktrees, and seeing “main” next to every repo\n> Unfortunately , the extension api of zed is limited`);
    writeFileSync(path.join(dir, 'page.yml'), 'only in a yml page snapshot here');
    const answer = (...quotes) => `## 一、结论\n“这段不在来源原话一节，不查不查不查”\n## 二、来源原话\n${quotes.join('\n')}\n> —— u/DinTaiFung，[原帖](https://www.reddit.com/r/x)\n## 三、已核实事实\n“已核实事实里的引号也不查不查不查”\n## 四、个人看法\n…`;
    // 逐字一致（空白、换行、全角半角引号、HTML 实体、markdown 转义、套两层的 JSON 转义不算改写）的通过；省略号两边分开查。
    const verbatim = answer(`> in some ways zed's diff is better thus i haven't launched vscode for months.`,
      '> I don\'t use worktrees, and seeing \\"main\\" next to every repo', '“Unfortunately, the extension api of zed is limited”',
      '「Jason from the Longbridge team is basically periodically publishing "stable" snapshots」',
      '> Jason from the Longbridge team ... periodically publishing &quot;stable&quot; snapshots');
    assert.deepEqual(unverifiedQuotes(verbatim, [dir]), []);
    // 补了句号、替换了名字的退回；不在来源原话一节的引号、署名行、不足 12 个字符的引号都不查。
    const changed = answer('> in some ways zed\'s diff is better. thus i haven\'t launched vscode for months.',
      '> [longbridge] is basically periodically publishing "stable" snapshots', '他说「太短了不查」', '> only in a yml page snapshot here');
    assert.deepEqual(unverifiedQuotes(changed, [dir]), local ? ['in some ways zed\'s diff is better. thus i haven\'t launched vscode for months.',
      '[longbridge] is basically periodically publishing "stable" snapshots', 'only in a yml page snapshot here'] : []);
    // 同一目录换大小写写两遍、或连同子目录一起给出，照常读一遍。
    assert.deepEqual(unverifiedQuotes(changed, [dir, dir.toUpperCase(), path.join(dir, 'raw')]), unverifiedQuotes(changed, [dir]));
    assert.deepEqual(sourceQuotes('## 来源原话\n「不足十二个字的引号」\n> 短句也不查'), []);
    assert.deepEqual(sourceQuotes('## 来源原话\r\n> "Yet another exchange is delisting XMR..."\r\n## 已核实事实\r\n> 这一行不在原话一节里'), ['Yet another exchange is delisting XMR']);
    assert.equal(normalizeQuote('a&#x27;b &amp;\n\n c \\*d\\*'), "a'b & c *d*");
    // 产物目录为空、读不到、超了上限或一个都定不了时跳过，不退回。
    const empty = path.join(dir, 'empty');
    mkdirSync(empty);
    for (const dirs of [[empty], [path.join(dir, 'missing')], [], undefined, ['\\\\server\\share\\out']]) assert.deepEqual(unverifiedQuotes(changed, dirs), [], String(dirs));
    const { quoteMaxFiles } = researchMod.RESEARCH_TASK_RULES;
    researchMod.RESEARCH_TASK_RULES.quoteMaxFiles = 1;
    try { assert.deepEqual(unverifiedQuotes(changed, [dir]), []); } finally { researchMod.RESEARCH_TASK_RULES.quoteMaxFiles = quoteMaxFiles; }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 0.9.225 审查报告的触发输入：产物里是这句原文，答复逐字照抄，只是截断或排版不同，都要通过。
const REVIEW_SOURCE = 'I tried it for a week and honestly it broke my whole workflow, so I went back.';
test('quotes cut with [...] or (...) are checked piece by piece (0.9.225 review must-fix 1)', () => {
  const { unverifiedQuotes, sourceQuotes } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quote-cut-'));
  try {
    writeFileSync(path.join(dir, 'quotes.md'), `> ${REVIEW_SOURCE}`);
    const local = /^[A-Za-z]:[\\/]/.test(dir);
    for (const cut of ['[...]', '(...)', '[…]', '（…）']) {
      const answer = `## 来源原话\n「I tried it for a week ${cut} it broke my whole workflow」\n## 已核实事实\n## 个人看法`;
      assert.deepEqual(sourceQuotes(answer), ['I tried it for a week', 'it broke my whole workflow'], cut);
      assert.deepEqual(unverifiedQuotes(answer, [dir]), [], cut);
    }
    // 截断后的片段被改了照样退回。
    const changed = '## 来源原话\n「I tried it for a week [...] it broke my entire workflow」\n## 已核实事实';
    assert.deepEqual(unverifiedQuotes(changed, [dir]), local ? ['it broke my entire workflow'] : []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('> lines drop emphasis, list numbers, same-line attribution and label lines before matching (0.9.225 review must-fix 2)', () => {
  const { unverifiedQuotes, sourceQuotes } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quote-block-'));
  try {
    writeFileSync(path.join(dir, 'quotes.md'), `> ${REVIEW_SOURCE}\n> Just run printf("hello world\\n") and it works fine for me\n`);
    const local = /^[A-Za-z]:[\\/]/.test(dir);
    const lines = [
      `> *${REVIEW_SOURCE}*`,
      '> I tried it for a week and **honestly it broke my whole workflow**, so I went back.',
      `> "${REVIEW_SOURCE}" — u/foo`,
      `> "${REVIEW_SOURCE}"（u/foo，2026-11-20）`,
      '> **u/DinTaiFung**（r/ZedEditor，2026-11-20）：',
      `> ${REVIEW_SOURCE}`,
      '> 1. I tried it for a week …',
      `> - ${REVIEW_SOURCE} – @foo`,
      '> 译：我试了一周，老实说它把我的整个工作流都搞坏了，所以我换回去了。',
      '> Translation: I tried it for one week and it broke everything.',
      // .md 原文里的反斜杠 n 按原文比（审查建议 2）。
      '> Just run printf("hello world\\n") and it works fine for me',
    ];
    const answer = `## 二、来源原话\n${lines.join('\n')}\n## 三、已核实事实\n…`;
    for (const q of sourceQuotes(answer)) assert.doesNotMatch(q, /u\/|DinTaiFung|译|Translation|^\d|^-|\*/, q);
    assert.deepEqual(unverifiedQuotes(answer, [dir]), []);
    // 加了句号的照样退回。
    const changed = '## 来源原话\n> **I tried it for a week. and honestly it broke my whole workflow, so I went back.** — u/foo\n## 已核实事实';
    assert.deepEqual(unverifiedQuotes(changed, [dir]), local ? ['I tried it for a week. and honestly it broke my whole workflow, so I went back.'] : []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quote sources: size caps skip files with a log line, results are cached by mtime and size, links are not followed (0.9.225 review suggestions 1, 4)', () => {
  const { unverifiedQuotes, readQuoteSources, RESEARCH_TASK_RULES: rules } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quote-cap-'));
  const saved = { quoteFileBytes: rules.quoteFileBytes, quoteMaxBytes: rules.quoteMaxBytes };
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    const answer = (q) => `## 来源原话\n> ${q}\n## 已核实事实`;
    writeFileSync(path.join(dir, 'a.md'), `> ${REVIEW_SOURCE}`);
    writeFileSync(path.join(dir, 'b.md'), 'x'.repeat(200));
    // 单个文件超过上限：跳过并记日志；原话在读到的文件里能找到时照常判定。
    rules.quoteFileBytes = 100;
    const logs = [];
    assert.deepEqual(unverifiedQuotes(answer(REVIEW_SOURCE), [dir], (line) => logs.push(line)), []);
    assert.ok(logs.some(line => line.includes('b.md') && line.includes('单个文件超过 100 字节')), logs.join('\n'));
    // 有文件没读、又有原话找不到：不退回，记一行原因。
    logs.length = 0;
    assert.deepEqual(unverifiedQuotes(answer('I tried it for two weeks and it was fine.'), [dir], (line) => logs.push(line)), []);
    assert.ok(logs.some(line => /这次不退回/.test(line)), logs.join('\n'));
    // 合计读入上限同样按文件跳过。
    rules.quoteFileBytes = saved.quoteFileBytes;
    rules.quoteMaxBytes = 150;
    assert.ok(readQuoteSources([dir]).skipped.some(s => s.why.includes('本次合计读入超过 150 字节')));
    rules.quoteMaxBytes = saved.quoteMaxBytes;
    // 没读到产物：整项跳过并记原因。
    logs.length = 0;
    assert.deepEqual(unverifiedQuotes(answer('I tried it for two weeks and it was fine.'), [path.join(dir, 'missing')], (line) => logs.push(line)), []);
    assert.match(logs.join('\n'), /来源原话核对跳过：产物目录读不到/);
    // 文件没变就用缓存：内容改了但 mtime 和大小不变时结果不变；mtime 一变就重读。
    const file = path.join(dir, 'a.md');
    const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);
    utimesSync(file, mtime, mtime);
    assert.equal(unverifiedQuotes(answer(REVIEW_SOURCE), [dir]).length, 0);
    writeFileSync(file, `> ${REVIEW_SOURCE.replace('week', 'wEEk')}`);
    utimesSync(file, mtime, mtime);
    assert.equal(unverifiedQuotes(answer(REVIEW_SOURCE), [dir]).length, 0, 'served from the cache');
    utimesSync(file, mtime, new Date(mtime.getTime() + 5000));
    assert.equal(unverifiedQuotes(answer(REVIEW_SOURCE), [dir]).length, 1, 're-read after the mtime changed');
    // 产物目录本身是 junction：不跟进。
    const link = path.join(dir, 'link');
    try { symlinkSync(path.join(dir), link, 'junction'); } catch { return; }
    logs.length = 0;
    assert.deepEqual(unverifiedQuotes(answer(REVIEW_SOURCE), [link], (line) => logs.push(line)), []);
    assert.match(logs.join('\n'), /junction 或符号链接/);
  } finally {
    Object.assign(rules, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e9 replay: the two quotes the planner rewrote in chat are caught, the other 19 pass', () => {
  const { sourceQuotes, unverifiedQuotes } = researchMod;
  const F = JSON.parse(readFileSync(new URL('./fixtures/e2e9-quotes.json', import.meta.url), 'utf8'));
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-e2e9-'));
  try {
    writeFileSync(path.join(dir, 'quotes.md'), F.quotes_md);
    assert.equal(sourceQuotes(F.answer_seq122).length, 21);
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    assert.deepEqual(unverifiedQuotes(F.answer_seq122, [dir]), [
      'zed\'s built-in diff is now on par with vscode\'s since several months ago. in some ways zed\'s diff is better. thus i haven\'t launched vscode for months. zed is fantastic.',
      'If you want to use "stable" GPUI with a nice suite of components, [longbridge] is basically periodically publishing a snapshot of upstream GPUI because the Zed team isn\'t doing it themselves',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quote check reads only files changed or created since the first research dispatch, so a wide scope no longer skips silently (e2e10 must-fix 1, review suggestion 1)', () => {
  const { unverifiedQuotes, readQuoteSources, RESEARCH_TASK_RULES: rules } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quote-since-'));
  const saved = rules.quoteMaxBytes;
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    // data 根目录：别的会话早先留下的文件，和本轮的产物。
    mkdirSync(path.join(dir, 'old-run'));
    mkdirSync(path.join(dir, 'this-run'));
    const kept = path.join(dir, 'old-run', 'kept.md');
    const copied = 'An older post someone copied into this run with its original timestamps intact.';
    writeFileSync(kept, `> ${copied}`);
    writeFileSync(path.join(dir, 'old-run', 'raw.json'), JSON.stringify({ body: `${REVIEW_SOURCE} ${'x'.repeat(400)}` }));
    // 文件时间戳按时钟节拍记：两批文件之间隔开 200ms，since 落在中间。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    const since = Date.now() - 50;
    writeFileSync(path.join(dir, 'this-run', 'quotes.md'), '> GitHub\'s Stephen Toub says the Copilot runtime now runs as Rust.');
    rules.quoteMaxBytes = 300;
    const answer = (q) => `## 来源原话\n> ${q}\n## 已核实事实`;
    const changed = answer('GitHub\'s [engineer] says the Copilot runtime now runs as Rust.');
    // 不按时间过滤（0.9.225）：旧文件把合计读满，又有原话找不到，于是不退回。
    assert.deepEqual(unverifiedQuotes(changed, [dir]), []);
    // 只读本轮的文件：旧文件不读也不算“没读”，改了人名的原话退回。
    const logs = [];
    assert.deepEqual(unverifiedQuotes(changed, [dir], (line) => logs.push(line), { since }), ['GitHub\'s [engineer] says the Copilot runtime now runs as Rust.']);
    assert.deepEqual(logs, []);
    assert.deepEqual(readQuoteSources([dir], { since }).skipped, []);
    // 旧文件里的原话不算本轮来源；runner 回报的单个文件照读。
    assert.deepEqual(unverifiedQuotes(answer(REVIEW_SOURCE), [dir], undefined, { since }), [REVIEW_SOURCE]);
    const report = path.join(dir, 'report.md');
    writeFileSync(report, `> ${REVIEW_SOURCE}`);
    assert.deepEqual(unverifiedQuotes(answer(REVIEW_SOURCE), [path.join(dir, 'this-run')], undefined, { since, files: [report] }), []);
    // Copy-Item、copy2、解压进来的文件保留旧 mtime，但创建时间是本轮的：照读（审查建议 1）。
    const copy = path.join(dir, 'this-run', 'kept-copy.md');
    copyFileSync(kept, copy);
    const past = new Date(Date.now() - 86_400_000);
    utimesSync(copy, past, past);
    assert.deepEqual(unverifiedQuotes(answer(copied), [path.join(dir, 'this-run')], undefined, { since }), []);
  } finally {
    rules.quoteMaxBytes = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('“” counts as a quote only on > lines; subtitle segments are joined before matching (e2e10 suggestion 1)', () => {
  const { sourceQuotes, unverifiedQuotes } = researchMod;
  // e2e10 seq 261 第 26、228 行：中文说明里用“”写的译名和日期不是原话；> 行里的“”照查。
  const answer = '## 一、来源原话\n（出现在“Anthropic IPO”帖下）\n（注意：正文自己写明“2026-05-24 发、2026-11-08 更新”，属于跨窗口材料）\n' +
    '> 他说“Bun starts a server in 7 ms with Deno winding down”\n「Bun starts a server in 7 ms flat」\n## 二、已核实事实';
  assert.deepEqual(sourceQuotes(answer), ['Bun starts a server in 7 ms with Deno winding down', 'Bun starts a server in 7 ms flat']);
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-quote-subtitle-'));
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    writeFileSync(path.join(dir, 'youtube-transcript-TvsF67C2F54.json'), JSON.stringify({ id: 'TvsF67C2F54', segments: [
      { text: 'and the result is that it actually did uh', start: 61.2, duration: 2.1 },
      { text: "have JavaScript's memory like the memory usage", start: 63.3, duration: 2.4 },
      { text: 'uh it uses about 4x less memory.', start: 65.7, duration: 1.9 }] }));
    // 评论数组没有时间字段，不拼接：跨两条评论的“原话”照样退回。
    writeFileSync(path.join(dir, 'youtube-comments.json'), JSON.stringify({ comments: [{ text: 'I use Bun in prod for two years' }, { text: 'and never looked back at node' }] }));
    const quote = (q) => `## 来源原话\n> ${q}\n## 已核实事实`;
    assert.deepEqual(unverifiedQuotes(quote("and the result is that it actually did uh have JavaScript's memory like the memory usage uh it uses about 4x less memory."), [dir]), []);
    assert.deepEqual(unverifiedQuotes(quote('I use Bun in prod for two years and never looked back at node'), [dir]), ['I use Bun in prod for two years and never looked back at node']);
    assert.deepEqual(unverifiedQuotes(quote("the result is that it actually did have JavaScript's memory"), [dir]), ["the result is that it actually did have JavaScript's memory"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('accepted summary reports and their byte-identical copies are readable; other copies, raw files and old files are not (e2e11 must-fix 1)', () => {
  const { acceptedReports } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-accepted-reports-'));
  try {
    const old = path.join(dir, 'old.md');
    writeFileSync(old, '# 报告');
    const since = Date.now() + 200;
    while (Date.now() < since + 50) { /* 让后面的文件晚于 since */ }
    const report = path.join(dir, 'review', '报告.md');
    const copy = path.join(dir, 'session', '报告.md');
    const edited = path.join(dir, 'session', '改过.md');
    const raw = path.join(dir, 'raw', 'index.md');
    for (const f of [report, copy, edited, raw]) mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(report, '# 报告\n> dead man walking');
    writeFileSync(copy, '# 报告\n> dead man walking');
    writeFileSync(edited, '# 报告\n> dead man walking!');
    writeFileSync(raw, '# 原始数据');
    const local = /^[A-Za-z]:[\\/]/.test(dir);
    const job = { reports: [report], copies: [copy, edited, raw, old, path.join(dir, 'missing.md')] };
    assert.deepEqual(acceptedReports(job, since), local ? [report, copy] : []);
    // 报告本身早于 since（别的会话写的）：报告和副本都不放开。
    assert.deepEqual(acceptedReports({ reports: [old], copies: [copy] }, since), []);
    assert.deepEqual(acceptedReports({}, since), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
