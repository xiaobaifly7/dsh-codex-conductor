import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as researchMod from './research.mjs';

// e2e5（11-30）规划端任务书原句。
const E2E5_ENGINE_HEAD = '【引擎命令】powershell.exe -NoProfile -File "D:/AI-Workspace/ops/collectors/last30days/run.ps1" "Monero / XMR" --days 30 ' +
  '--search youtube,hackernews,web,x --output "D:/AI-Workspace/ops/collectors/last30days/data/monero-30d-20261130/engine.json"\n';
const E2E5_REFRESH_BAN = '只允许写 last-run.json 到 collectors/last30days/config。禁止改 .env，禁止运行 refresh-x-cookies.py，禁止改任何采集脚本、DSH、Magpie、Paseo、T3 配置。\n';
const E2E5_STOP_RULE = '遇到真实拦截（HTTP 403、429、拦截页、需要人操作的验证、强制登录跳转）立即停止该平台，保留已取数据并在报告写明停止原因与实际条数。不换工具、不换通道、不另派子任务继续该平台。' +
  'X 只走引擎 bird 通道；bird 报 401 或 auth 错误、返回登录/验证页、rate-limited（含 429）时，整个 X 停止，不刷新 cookie、不换 OpenCLI、不重试。\n';
// e2e6（11-30 session-5134e1cf）的原始任务书与现网 X 采集流程说明原句。
const E2E6 = JSON.parse(readFileSync(new URL('./fixtures/e2e6-research.json', import.meta.url), 'utf8'));
const E2E6_SEQ49_TASK = E2E6.seq49_task;
const X_FLOW_DOC_SENTENCES = E2E6.x_flow_doc_sentences;

test('research task rules recognise last30days engine runs and social follow-ups from one constant list', () => {
  const { researchEngineTask, researchSocialTask, RESEARCH_TASK_RULES } = researchMod;
  assert.ok(Array.isArray(RESEARCH_TASK_RULES.engine) && Array.isArray(RESEARCH_TASK_RULES.social));
  for (const task of [E2E5_ENGINE_HEAD, 'collectors\\last30days\\run.ps1 "topic" --days 30', 'last30days/run.ps1 "Monero / XMR" --plan p.json']) {
    assert.equal(researchEngineTask(task), true, task);
    assert.equal(researchSocialTask(task), false, task);
  }
  // 引擎单里写 OpenCLI 兜底授权仍是引擎单，不算社交补采单。
  assert.equal(researchSocialTask(`${E2E5_ENGINE_HEAD}仍失败改用 OpenCLI twitter search。`), false);
  for (const task of ['用 D:/x/scripts/reddit_capture.js 补采 r/Monero', '跑 x_capture.js 取回复', 'OpenCLI `twitter thread` 取回复树',
    'python mychrome_client.py --config a.toml']) assert.equal(researchSocialTask(task), true, task);
  // 只读、修改或说明 run.ps1 的维护单、综述单不是引擎单（PR #147 审查）。
  for (const task of ['总结 last30days 的输出', '修 run.ps1 的语法', '读 reddit 的帖子', undefined,
    '修 collectors/last30days/run.ps1：给 Node 子进程设 HTTPS_PROXY。不要运行 refresh-x-cookies.py，只改脚本。',
    '读 collectors/last30days/data/m/engine.json（run.ps1 产出）写综述', '用 last30days 的 run.ps1 包装器说明写进 README']) {
    assert.equal(researchEngineTask(task), false, String(task));
  }
});

test('xFlowRefusal refuses only unconditional bans on the X cookie refresh or OpenCLI fallback', () => {
  const { xFlowRefusal } = researchMod;
  const refused = xFlowRefusal(E2E5_ENGINE_HEAD + E2E5_REFRESH_BAN + E2E5_STOP_RULE);
  assert.match(refused, /禁止运行 refresh-x-cookies\.py/);
  assert.match(refused, /网络或代理错误先看 stderr 的 \[run\.ps1\] proxy:，env 或 wininet 时只重跑 X 一次、不刷新 Cookie/);
  assert.match(refused, /先运行 refresh-x-cookies 刷新 Cookie，只重跑 X 一次；仍失败（或代理为 none）再用 OpenCLI twitter search/);
  assert.match(refused, /只刷新一次、遇拦截停止、不用 OpenCLI 做写操作这些约束照常保留/);
  // e2e5 seq 43 的两句：无条件禁止，和把 401/auth 也写成整个 X 停止。
  assert.match(xFlowRefusal(E2E5_ENGINE_HEAD + E2E5_STOP_RULE), /bird 报 401/);
  for (const line of ['不要运行 refresh-x-cookies.py。', '禁止运行 `refresh-x-cookies.py`。', '不得再刷新 X 的 Cookie。', 'X 失败时禁止使用 OpenCLI。',
    'bird 失败就整个 X 停止，不刷新、不换 OpenCLI。', 'bird 报错或 403 时停止，不换 OpenCLI。', 'fetch failed 时整个 X 停止，不换 OpenCLI。',
    'bird 报 401 或 fetch failed 时不刷新 Cookie。',
    // PR #148 审查：放行词要指向对的主语。X 不可用不是 OpenCLI 不可用；单独的“代理”、泛指的超时、时间预算都不是网络条件；
    // 网络条件只豁免不刷新 Cookie，不豁免不换 OpenCLI、不兜底；用引号强调的禁止照常算。
    'X 不可用时不换 OpenCLI，直接交付。', 'X 失败不换 OpenCLI（profile 已知）。', 'X 报错时不刷新 Cookie，检查代理后直接交付。',
    '总超时 40 分钟，X 失败不刷新 Cookie。', 'fetch failed 时不刷新 Cookie，直接交付不兜底。', 'fetch failed 时不换 OpenCLI。',
    '超时时不刷新 Cookie，不换 OpenCLI。', 'X 失败时“不刷新 Cookie、不换 OpenCLI”。',
    // PR #148 第二轮：单写“不兜底”在讲 X 的句子里仍是禁止换 OpenCLI。
    'X 失败不兜底。', 'bird 失败时不兜底，直接交付。',
    // PR #148 复核：只认“被/遇到/出现/触发拦截”和“拦截页”，否定说法不算停止条件；泛指的 X 报错、X 失败是可恢复失败。
    'X 报错或被拦截时都不刷新 Cookie、不换 OpenCLI。', 'X 失败或拦截时不刷新 Cookie，不换 OpenCLI。', 'X 失败（含被拦截）一律不兜底。',
    'X 未拦截也不刷新 Cookie。', '没有拦截迹象时也不换 OpenCLI。']) {
    assert.ok(xFlowRefusal(E2E5_ENGINE_HEAD + line), line);
  }
  // e2e6 seq 49 原句（被 0.9.221 误拒，seq 50）：网络或代理错误先查代理、不刷新 Cookie，和 X 采集流程第 2 条一致。整份原任务书也要放行。
  assert.equal(xFlowRefusal(E2E6_SEQ49_TASK), undefined);
  for (const line of [
    '- 连接类错误（fetch failed / ECONNRESET / ETIMEDOUT / ENOTFOUND / socket hang up / source_status.x 为 unreachable）：不刷新 Cookie，先看 stderr 里的 [run.ps1] proxy: 是 env / wininet / none。',
    '网络错误不刷新 Cookie，先查代理。',
    'bird fetch failed 时不刷新 cookie，先看 [run.ps1] proxy: 的取值。',
    'ETIMEDOUT 或连不上时不要刷新 Cookie，是 env 或 wininet 就只重跑 X 一次。',
    'ETIMEDOUT 时不运行 refresh-x-cookies.py。',
    'OpenCLI daemon 未运行时不调用 OpenCLI，回复改用 x_capture.js。',
  ]) assert.equal(xFlowRefusal(E2E5_ENGINE_HEAD + line), undefined, line);
  // e2e7（12-01 session-68f9a377）被 0.9.223 误拒的整行原文：条件写在同一行的前一句（seq 55 拒 task-54 第 40 行，seq 60 拒 task-59 第 41 行）。
  // task-54 第 43 行在第 40 行放行后也会被拒（“命中任一种”指同一行前一句的 403/429）。条件按整行看，禁止仍按句找。
  for (const line of [
    '1) 网络或代理错误：errors_by_source.x 或 stderr 的 [Bird] 行是 fetch failed、ECONNRESET、ETIMEDOUT、ENOTFOUND、socket hang up 这类不带 HTTP 状态码的连接错误（source_status.x 常为 unreachable）。这不是 Cookie 问题，不运行 refresh-x-cookies.py。先看 run.ps1 在 stderr 写的 [run.ps1] proxy: env / wininet / none。是 env 或 wininet 就只重跑 X 一次，不刷新；是 none 就不重跑 bird，报告里写明 bird 未带代理。',
    '4) 停止情形只有三种：403/429（含 source_status.x 为 rate-limited，或 errors_by_source、命令输出里出现 403/429）、登录或验证页（含 bird 报 likely Twitter anti-bot interstitial）、账号锁定。命中任一种，整个 X 平台停止：不刷新 Cookie、不换工具绕过、不重试，保留已取数据并写明停止原因。',
    '第 1 级，网络或代理错误。特征是 errors_by_source.x 或 stderr 的 [Bird] 行出现 fetch failed、ECONNRESET、ETIMEDOUT、ENOTFOUND、socket hang up 这类不带 HTTP 状态码的连接错误，source_status.x 常为 unreachable。先看 run.ps1 在 stderr 写的 [run.ps1] proxy: env / wininet / none。为 env 或 wininet 时只重跑 X 一次，不刷新 Cookie；为 none 时按第 3 级用 OpenCLI twitter search 补检索（OpenCLI 走浏览器自身代理），报告里写明 bird 未带代理。',
  ]) assert.equal(xFlowRefusal(E2E5_ENGINE_HEAD + line), undefined, line);
  // 现网说明“bird 失败”整行把网络错误（不运行 refresh-x-cookies.py）和 401 两类写在同一行：别的句子里的 401 不连累这一句。
  const docLines = JSON.parse(readFileSync(new URL('./fixtures/x-flow-doc-lines.json', import.meta.url), 'utf8'));
  for (const key of ['live_20261201', 'round12']) assert.equal(xFlowRefusal(E2E5_ENGINE_HEAD + docLines[key]), undefined, key);
  // 单独成行的禁止没有条件可借，照拦；条件不跨行、不跨列表项借用；同一行的网络条件只豁免不刷新 Cookie，不豁免不换 OpenCLI；
  // 同一行写了可恢复失败（401、bird 失败）时，同行的停止条件也不豁免。
  for (const text of ['不刷新 Cookie，不换 OpenCLI。', '这不是 Cookie 问题，不运行 refresh-x-cookies.py。',
    '为 env 或 wininet 时只重跑 X 一次，不刷新 Cookie。', 'fetch failed 时先看 [run.ps1] proxy:。\n不刷新 Cookie。',
    '4) 遇 403 时整个 X 停止。\n5) 不刷新 Cookie，不换 OpenCLI。', 'fetch failed 时先查代理。不换 OpenCLI。',
    'bird 报 401 或 403 时整个 X 停止。不刷新 Cookie。', '遇 403 停止。X 失败也不兜底。',
    // PR #149 核对：ok、正常、成功这类只修饰本句的限定不按行借用。
    'X：bird 采集成功即可。不要刷新 Cookie，不要换 OpenCLI。', 'X 返回 ok 就写报告。不刷新 Cookie，不换 OpenCLI。',
    '先看结果是否正常。不运行 refresh-x-cookies。',
    // 0.9.224 审查：同一行别的句子（别的平台、在后面、讲别的事）里的条件不豁免本句的无条件禁止。
    '遇到真实拦截（HTTP 403、429、拦截页）立即停止该平台。X 只走 bird，不刷新 Cookie，不换 OpenCLI。',
    '不刷新 Cookie，不换 OpenCLI。YouTube 遇到 429 就停止。', 'Reddit 遇到登录页就停。X 不刷新 Cookie，不换 OpenCLI。',
    'YouTube 撞 429 就停。X 不运行 refresh-x-cookies.py。', '时间窗口锁定为 30 天。X 不刷新 Cookie，不换 OpenCLI。',
    // 0.9.224 第二轮审查：句中的“就、这、此外、采集时”不算承接前一句。
    'YouTube 撞 429 就停。X 就只用 bird，不刷新 Cookie。', 'Reddit 遇到登录页就停。此外 X 不刷新 Cookie，不换 OpenCLI。',
    '遇到 403/429 立即停止该平台。X 采集时不刷新 Cookie，不换 OpenCLI。',
    'YouTube 撞 429 就停。X 这边只用 bird，不刷新 Cookie，不换 OpenCLI。',
    'YouTube 撞 429 就停。X 不运行 refresh-x-cookies.py，这是硬性约束。']) {
    assert.ok(xFlowRefusal(E2E5_ENGINE_HEAD + text), text);
  }
  // 现网 research-routing SKILL.md「X 采集流程」与 LOCAL-USAGE.md 里所有带“不刷新/不换工具/不转 OpenCLI”的句子（2026-11-30 原文）。
  for (const line of X_FLOW_DOC_SENTENCES) assert.equal(xFlowRefusal(E2E5_ENGINE_HEAD + line), undefined, line);
  // 带停止条件、只刷新一次的限制、禁写和凭据保护都是合规写法（PR #147 审查与 pr147-probe.mjs）。
  for (const line of [
    '遇 403 停止，不换工具。',
    '遇到真实拦截（HTTP 403、429、拦截页）立即停止该平台，不换工具、不换通道。',
    'X 不是 ok 时先运行 refresh-x-cookies.py 刷新 Cookie，只重跑 X 一次；仍失败改用 OpenCLI twitter search。',
    'X 遇 403/429、登录或验证页、锁号时整个 X 停止，不刷新 Cookie、不换 OpenCLI。',
    'X 是 ok 时不刷新 Cookie。',
    '禁止改 .env，禁止改任何采集脚本。',
    'X 返回 no-results 时不刷新 Cookie，直接记 0 条。',
    'Cookie 刷新只做一次，刷新后仍失败就不要再刷新 cookie，改用 OpenCLI twitter search。',
    'X 报 rate-limited 时整个 X 停止，不刷新 Cookie、不换 OpenCLI。',
    '账号锁定时整个 X 停止，不刷新 Cookie、不换 OpenCLI。',
    'bird 报 likely Twitter anti-bot interstitial 时整个 X 停止，不刷新 cookie、不换 OpenCLI。',
    '不要用 OpenCLI 发帖、点赞或评论。',
    '只读：禁止用 OpenCLI 做任何写操作（post、like、reply）。',
    '禁止把 refresh-x-cookies 的输出或 Cookie 值贴进报告。',
    '不要在 403 后刷新 Cookie。',
    '禁止换工具绕过拦截。',
    'X 遇 403 时停止，不要再刷新 cookie 或改用 OpenCLI 绕过。',
    '遇到验证页失败时停止，不换 OpenCLI。',
    // PR #148 第二轮审查：讲别的平台的“不兜底”、带“被拦截”的停止句，以及现网说明 research-routing SKILL.md 第 99 行 / LOCAL-USAGE.md 第 121 行原句。
    'Reddit 被拦截就停，不兜底。',
    'YouTube 字幕失败不兜底，交付写明缺口。',
    'grounding 失败不兜底。',
    'X 被拦截就整个停止，不兜底。',
    '结果不是正好一个（不唯一或核对不出）就不调用 OpenCLI，回复改用 `x_capture.js`，交付写明；不运行 `profile use`（agy 的 USERPROFILE 不同，对它无效）。',
  ]) assert.equal(xFlowRefusal(E2E5_ENGINE_HEAD + line), undefined, line);
  // 不是引擎单的任务（包括修 run.ps1 的维护单）不管。
  assert.equal(xFlowRefusal(E2E5_REFRESH_BAN), undefined);
  assert.equal(xFlowRefusal('修 collectors/last30days/run.ps1：给 Node 子进程设 HTTPS_PROXY。不要运行 refresh-x-cookies.py，只改脚本。'), undefined);
});

test('research final answers need the three headings at line start and the raw source states', () => {
  const { missingResearchHeadings, missingSourceStates, engineOutputPath } = researchMod;
  // e2e5 seq 235：三个词只在一句话里提到，不是小标题。
  const e2e5 = '**一句话结论**：……\n\n文件里分四节：总览、来源原话（带原链接）、已核实事实（每条数字标明来自哪个文件）、个人看法（明确标注是推断）。X 整条线取数失败。';
  assert.deepEqual(missingResearchHeadings(e2e5), ['来源原话', '已核实事实', '个人看法']);
  assert.deepEqual(missingResearchHeadings(''), ['来源原话', '已核实事实', '个人看法']);
  for (const good of ['## 一、来源原话\n…\n**已核实事实**\n…\n3. 个人看法（推断）', '### 来源原话\n### 已核实事实\n### 个人看法',
    '【来源原话】\n【已核实事实】\n【个人看法】', '**来源原话**\n**已核实事实**\n**个人看法**',
    '**一、来源原话**\n**二、已核实事实**\n**三、个人看法**', '1. 来源原话\n2. 已核实事实\n3. 个人看法', '# 来源原话\n###### 已核实事实\n**个人看法**',
    '## Source quotes\n## Verified facts\n## Personal view', '**Source quotes**\n**Verified facts**\n1. Opinion']) {
    assert.deepEqual(missingResearchHeadings(good), [], good);
  }
  // > 开头行、列表项、表格行与无标题标记正文行均不算小标题（0.9.228 review6 统一口径）。
  assert.deepEqual(missingResearchHeadings('【来源原话】\n> 【已核实事实】\n个人看法：本节是推断'), ['已核实事实', '个人看法']);
  assert.deepEqual(missingResearchHeadings('- 来源原话\n- **已核实事实**\n* 个人看法'), ['来源原话', '已核实事实', '个人看法']);
  assert.deepEqual(missingResearchHeadings('| 来源原话 | 已核实事实 | 个人看法 |'), ['来源原话', '已核实事实', '个人看法']);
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

test('final answer links and platform IDs must appear in this session\'s research products (e2e12 must-fix 1)', () => {
  const { answerLinks, unverifiedLinks, normalizeUrl, RESEARCH_TASK_RULES: rules } = researchMod;
  assert.equal(typeof answerLinks, 'function');
  assert.equal(typeof unverifiedLinks, 'function');
  assert.equal(typeof normalizeUrl, 'function');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-links-'));
  const saved = { quoteFileBytes: rules.quoteFileBytes, quoteMaxBytes: rules.quoteMaxBytes };
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    // 采集产物：包含真实 YouTube ID（含带 - 和 _ 的）、X status ID（用 twitter.com 写法存）、Reddit 帖 ID、HN item ID、普通网页链接。
    writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({
      youtube: [
        { id: '-k9B7KA50aU', url: 'https://www.youtube.com/watch?v=-k9B7KA50aU' },
        { id: 'zDw_DxM5GlI', url: 'https://youtu.be/zDw_DxM5GlI' },
      ],
      x: [{ id: '2126716566196621637', url: 'https://twitter.com/Yafet_Tim/status/2126716566196621637' }],
      hn: [{ id: 50543134, url: 'https://news.ycombinator.com/item?id=50543134' }],
      grounding: [
        { url: 'https://www.infoworld.com/article/4081234/htmx-4-html-first.html/' },
        { url: 'https://example.com/posts/htmx?page=2&utm_source=hn#top' },
      ],
    }));
    writeFileSync(path.join(dir, 'reddit.md'), 'Post https://www.reddit.com/r/htmx/comments/1y9b15n/comment/19tg5981bo1ok/\n[Bun v1.4.5](bun.com/blog/bun-v1.4.5)\nhttp://zed.dev/agent-metrics');

    // 1. 产物里有该链接时全部通过（含 watch?v=、youtu.be/、/shorts/、Reddit、HN、普通 URL）；裸写 ID 不再由 answerLinks 提取。
    const valid = [
      '## 一、来源原话',
      '- YouTube: https://www.youtube.com/watch?v=-k9B7KA50aU&t=42s',
      '- Shorts: https://www.youtube.com/shorts/zDw_DxM5GlI?si=abc123',
      '- Short link: https://youtu.be/-k9B7KA50aU?si=xyz',
      '- Reddit: [19tg5981bo1ok](<https://old.reddit.com/r/htmx/comments/1y9b15n/comment/19tg5981bo1ok/?utm_source=share>)',
      '- HN: https://news.ycombinator.com/item?id=50543134',
      '- X: https://x.com/Yafet_Tim/status/2126716566196621637',
      '- 网页：https://www.infoworld.com/article/4081234/htmx-4-html-first.html',
      '## 二、已核实事实',
      '## 三、个人看法',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(valid, [dir]), []);

    // 2. 编造的 YouTube 完整链接要被查出；正文里裸写“视频 -mQdbA58Ysk”不再提取（原话小节由格式校验拦截）。
    const fakeYt = [
      '## 一、来源原话',
      '- https://www.youtube.com/watch?v=-mQdbA58Ysk',
      '- https://www.youtube.com/watch?v=FakeId12345',
      '- https://youtu.be/FakeShort99',
      '- https://www.youtube.com/shorts/FakeClip888',
      '## 二、已核实事实',
      '## 三、个人看法',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(fakeYt, [dir]), ['-mQdbA58Ysk', 'FakeId12345', 'FakeShort99', 'FakeClip888']);
    assert.deepEqual(answerLinks('**5. YouTube · BugBytes · 2026-11-09 · 视频 -mQdbA58Ysk**'), []);

    // 3. 带 utm_*、si、s、t 参数、末尾 / 和 # 片段的同一条普通链接能通过；产物里无协议头的 markdown 链接与 http/https 互换也能通过；路径不同、少非跟踪参数或编造的 URL 查出。
    const tracked = [
      'https://www.infoworld.com/article/4081234/htmx-4-html-first.html/?utm_source=twitter&utm_medium=social&si=aaa&s=20&t=99#section-2',
      'https://example.com/posts/htmx/?si=zzz&page=2&t=12&utm_campaign=x#comments',
      'https://bun.com/blog/bun-v1.4.5?utm_source=x',
      'https://zed.dev/agent-metrics/',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(tracked, [dir]), []);
    assert.equal(normalizeUrl('https://example.com/a/?utm_source=x&si=1&s=2&t=3&k=v#frag'), 'https://example.com/a?k=v');
    assert.deepEqual(unverifiedLinks('见 https://www.infoworld.com/article/9999999/fake.html?utm_source=x 与 https://example.com/posts/htmx', [dir]),
      ['https://infoworld.com/article/9999999/fake.html', 'https://example.com/posts/htmx']);

    // 4. x.com 和 twitter.com 写法不同但 ID 相同，能通过；不同 ID 或截断 ID 查出。
    const crossDomainX = [
      'https://x.com/i/status/2126716566196621637?s=20&t=xyz',
      'https://mobile.twitter.com/Yafet_Tim/status/2126716566196621637',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(crossDomainX, [dir]), []);
    assert.deepEqual(unverifiedLinks('https://x.com/Yafet_Tim/status/212671656619662163', [dir]), ['212671656619662163']);

    // 5. 报告路径、本机路径、DSH 内部链接都不检查。
    const localAndInternal = [
      '- [htmx-30d-community-report.md](<D:/AI-Workspace/ops/tech-frontier-research/data/htmx-30d-synthesis-20261201/htmx-30d-community-report.md>)',
      '- [source-stats.md](source-stats.md)',
      '- C:\\Users\\apple\\report.md 和 file:///D:/AI-Workspace/report.md',
      '- \\\\wsl.localhost\\Ubuntu-24.04\\home\\u\\report.md',
      '- http://127.0.0.1:50957/sessions/session-1234',
      '- http://localhost:3426/v1/health',
      '- http://[::1]:50957/panel',
      '- dsh://session/abc123',
    ].join('\n');
    assert.deepEqual(answerLinks(localAndInternal), []);
    assert.deepEqual(unverifiedLinks(localAndInternal, [dir]), []);

    // 6. 产物没读全（有文件超过大小上限被跳过）时，有找不到的链接也不退回，并记日志；产物里找得到的照常返回 []。
    writeFileSync(path.join(dir, 'big.txt'), 'a'.repeat(2000));
    rules.quoteFileBytes = 1000;
    const logs = [];
    assert.deepEqual(unverifiedLinks('https://www.youtube.com/watch?v=-mQdbA58Ysk', [dir], (line) => logs.push(line)), []);
    assert.ok(logs.some(line => line.includes('big.txt') && line.includes('单个文件超过 1000 字节')), logs.join('\n'));
    assert.ok(logs.some(line => /这次不退回/.test(line)), logs.join('\n'));
    // 7. 复用原话缓存：mtime 和大小不变时直接命中缓存，mtime 变化后重读。
    rules.quoteFileBytes = saved.quoteFileBytes;
    const ytFile = path.join(dir, 'yt.md');
    writeFileSync(ytFile, 'https://www.youtube.com/watch?v=CacheHit123');
    const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);
    utimesSync(ytFile, mtime, mtime);
    assert.deepEqual(unverifiedLinks('https://youtu.be/CacheHit123', [dir]), []);
    writeFileSync(ytFile, 'https://www.youtube.com/watch?v=OtherVid456');
    utimesSync(ytFile, mtime, mtime);
    assert.deepEqual(unverifiedLinks('https://youtu.be/CacheHit123', [dir]), [], 'served from the shared quoteCache');
    utimesSync(ytFile, mtime, new Date(mtime.getTime() + 5000));
    assert.deepEqual(unverifiedLinks('https://youtu.be/CacheHit123', [dir]), ['CacheHit123'], 're-read after mtime changed');
  } finally {
    Object.assign(rules, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('link check round-1 review: FP-1..FP-5 pass without false bounces and FN-1..FN-3 catch fabricated IDs/links', () => {
  const { answerLinks, unverifiedLinks } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-review228-'));
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({
      youtube: [
        { id: '-k9B7KA50aU', title: 'HTMX 4 Deep Dive', url: 'https://www.youtube.com/watch?v=-k9B7KA50aU' },
        { id: 'zDw_DxM5GlI', title: 'HTMX Tips', url: 'https://youtu.be/zDw_DxM5GlI' },
        { id: 'abc123456__', title: 'Double Underscore Ending', url: 'https://www.youtube.com/watch?v=abc123456__&feature=share' },
      ],
      x: [
        { id: '2126716566196621637', author_url: 'https://twitter.com/Yafet_Tim', url: 'https://twitter.com/Yafet_Tim/status/2126716566196621637' },
      ],
      hn: [
        { id: 50543134, date: '2026-12-01', url: 'https://news.ycombinator.com/item?id=50543134' },
      ],
      grounding: [
        { url: 'https://www.infoworld.com/article/4081234/htmx-4-html-first.html/' },
        { url: 'https://www.htmx.org/essays/locality-of-behaviour/' },
        { url: 'https://en.wikipedia.org/wiki/HTMX_(library)' },
        { url: 'https://zenn.dev/foo/articles/bar' },
        { url: 'https://blog.example.com/post?ref=hackernews' },
      ],
    }));
    // FP-1a 的技术词放进产物；日期（Nov-09-2026、20261201、20261130）和文件名/域名（v1_20261109.mp4、cloudflare1.com）不放进产物。
    writeFileSync(path.join(dir, 'reddit.md'), [
      'Subreddit: https://www.reddit.com/r/htmx/',
      'Post: https://www.reddit.com/r/htmx/comments/1y9b15n/htmx_4_discussion/',
      'Reddit Fancy-Pants escaped YT link: https://youtu.be/Esc\\_YtId123',
      'Reddit escaped hyphen link: https://example.com/htmx\\-4',
      'Markdown bare URL with title: [Bun v1.4.5](bun.com/blog/bun-v1.4.5 "Bun release")',
      'Notes: DeepSeek-V3, WebAssembly, TailwindCSS, ReactNative, GPT-4o-mini on 2026-11-09.',
    ].join('\n'));

    // FP-1a：技术词在产物里通过；日期 Nov-09-2026 不在产物里也不被当成 YouTube ID。
    const fp1a = '该视频 DeepSeek-V3 实测与视频 WebAssembly 对比，YouTube（TailwindCSS 社区讨论），YouTube (Nov-09-2026)，视频 ReactNative 评测，视频 GPT-4o-mini 对比。';
    assert.equal(answerLinks(fp1a).some(x => x.id === 'Nov-09-2026'), false, 'Nov-09-2026 excluded as date');
    assert.deepEqual(unverifiedLinks(fp1a, [dir]), [], 'FP-1a');

    // FP-1b：跨换行不匹配。
    const fp1b = '### YouTube\nDeepSeek-V3 讨论较少，无新增视频。\n\n### HN\n20261201 汇总见报告。';
    assert.deepEqual(answerLinks(fp1b), [], 'FP-1b extracted');
    assert.deepEqual(unverifiedLinks(fp1b, [dir]), [], 'FP-1b');

    // FP-1c：URL 遮挡后不跨链接抓后面的词。
    const fp1c = 'YouTube https://www.youtube.com/watch?v=-k9B7KA50aU (WebAssembly)';
    assert.deepEqual(answerLinks(fp1c), [{ kind: 'youtube', id: '-k9B7KA50aU' }], 'FP-1c extracted');
    assert.deepEqual(unverifiedLinks(fp1c, [dir]), [], 'FP-1c');

    // FP-1d：后接 .字母或数字 的文件名/域名不抓。
    const fp1d = '本地录屏见视频 v1_20261109.mp4，说明见 YouTube: cloudflare1.com';
    assert.deepEqual(answerLinks(fp1d), [], 'FP-1d extracted');
    assert.deepEqual(unverifiedLinks(fp1d, [dir]), [], 'FP-1d');

    // FP-2a：HN 排除 8 位 YYYYMMDD 日期与超出 12 字/泛 id。
    const fp2a = 'Hacker News 评论（20261201）汇总；HN 帖子 20261130 讨论；HN（20261201）统计；HN 讨论提到 GitHub issue id 12345678。';
    assert.deepEqual(answerLinks(fp2a), [], 'FP-2a extracted');
    assert.deepEqual(unverifiedLinks(fp2a, [dir]), [], 'FP-2a');

    // FP-2b：HN 不跨 masked URL 抓括号内数字。
    const fp2b = 'Hacker News 评论 https://news.ycombinator.com/item?id=50543134 (20261201)';
    assert.deepEqual(answerLinks(fp2b), [{ kind: 'hn', id: '50543134' }], 'FP-2b extracted');
    assert.deepEqual(unverifiedLinks(fp2b, [dir]), [], 'FP-2b');

    // FP-3a：非 ASCII 排版符号紧跟 URL 时正确截断。
    const fp3a = [
      'https://www.infoworld.com/article/4081234/htmx-4-html-first.html——详见原文',
      'https://www.youtube.com/watch?v=-k9B7KA50aU—BugBytes',
      'https://news.ycombinator.com/item?id=50543134—sgt',
      'https://www.infoworld.com/article/4081234/htmx-4-html-first.html…',
      'https://www.infoworld.com/article/4081234/htmx-4-html-first.html·2026-11-09',
      'https://www.infoworld.com/article/4081234/htmx-4-html-first.html→核心结论',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(fp3a, [dir]), [], 'FP-3a');

    // FP-3b：[text](url)(note) 从左往右按括号深度截断。
    const fp3b = [
      '[InfoWorld](https://www.infoworld.com/article/4081234/htmx-4-html-first.html)(2026-11-09)',
      '[BugBytes](https://www.youtube.com/watch?v=-k9B7KA50aU)(2026-11-09)',
      '[InfoWorld](https://www.infoworld.com/article/4081234/htmx-4-html-first.html)(注)',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(fp3b, [dir]), [], 'FP-3b');

    // FP-3c：日文假名紧跟 URL 时截断。
    assert.deepEqual(unverifiedLinks('参考 https://zenn.dev/foo/articles/barの解説', [dir]), [], 'FP-3c');

    // FP-4a：产物侧 markdown 反斜杠转义（\_、\-）去掉后再比对。
    assert.deepEqual(unverifiedLinks('https://youtu.be/Esc_YtId123 和 https://example.com/htmx-4', [dir]), [], 'FP-4a');

    // FP-4b：结尾为 __ 的 11 位 YouTube ID 不被误截。
    assert.deepEqual(unverifiedLinks('https://youtu.be/abc123456__', [dir]), [], 'FP-4b');

    // FP-5a：x.com 与 twitter.com 非 status 主页链接互换通过。
    assert.deepEqual(unverifiedLinks('作者主页：https://x.com/Yafet_Tim', [dir]), [], 'FP-5a');

    // FP-5b：redd.it 短链归为 reddit 类；reddit.com 与 www./old. 变体通过。
    assert.deepEqual(unverifiedLinks('短链 https://redd.it/1y9b15n 与子版块 https://reddit.com/r/htmx 与 https://old.reddit.com/r/htmx', [dir]), [], 'FP-5b');

    // FP-5c：www. 差异、ref 跟踪参数、%28/%29 路径解码、带 title 的无协议头 markdown 链接。
    const fp5c = [
      'https://htmx.org/essays/locality-of-behaviour/',
      'https://blog.example.com/post',
      '[HTMX](https://en.wikipedia.org/wiki/HTMX_%28library%29)',
      'https://bun.com/blog/bun-v1.4.5',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(fp5c, [dir]), [], 'FP-5c');

    // 裸写 ID 已彻底删除：各种裸写写法不再被 answerLinks 误抓（彻底消除技术词误杀；原话小节由固定格式要求拦住不写完整 URL 的情况）。
    for (const line of [
      '**视频**：-mQdbA58Ysk',
      '视频 **-mQdbA58Ysk**',
      '视频（ID: -mQdbA58Ysk）',
      'video_id: -mQdbA58Ysk',
      '**推文**：9999999999999999991',
      'tweet_id: 9999999999999999991',
      'Hacker News · **评论** 99999991',
      '### Hacker News\n- sgt · 评论 99999992',
    ]) assert.deepEqual(answerLinks(line), [], `bare ID not extracted: ${line}`);

    // 完整 URL 的编造链接依然全部查出（含相邻括号/逗号分隔）。
    assert.deepEqual(
      unverifiedLinks('(https://www.htmx.org/essays/locality-of-behaviour/)(https://fake.example.com/invented)', [dir]),
      ['https://fake.example.com/invented'],
      'adjacent URLs separated by )( both scanned',
    );
    assert.deepEqual(
      unverifiedLinks('https://www.htmx.org/essays/locality-of-behaviour/(2026年11月)', [dir]),
      [],
      'unmatched ( before non-ASCII note stripped cleanly',
    );

    // 第 2 轮审查决定：答复侧不再提取无协议头的 markdown 链接（避免误抓图片、带点目录和代码表达式）。
    for (const sample of [
      '[假博客](fake-blog.dev/post/999)',
      '![趋势](trend.png)',
      '`handlers[name](event.target)`',
      '[报告](htmx.research/report.md)',
    ]) {
      assert.deepEqual(answerLinks(sample), [], `no bare md link extraction: ${sample}`);
      assert.deepEqual(unverifiedLinks(sample, [dir]), [], `no false bounce: ${sample}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('link check round-2 review: non-ASCII URL keys match both ways, HN section/keywords stay tight, and lstatSync errors skip', () => {
  const { answerLinks, unverifiedLinks, normalizeUrl, readQuoteSources } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-review228-r2-'));
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;

    // 1. 非 ASCII URL 双向一致：decodeURI 后若含非 ASCII 字符，从首个非 ASCII 处截断并丢弃查询串。
    const encDir = path.join(dir, 'encoded');
    const decDir = path.join(dir, 'decoded');
    mkdirSync(encDir);
    mkdirSync(decDir);
    writeFileSync(path.join(encDir, 'engine.json'), JSON.stringify({
      grounding: [
        { url: 'https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD?action=view' },
        { url: 'https://en.wikipedia.org/wiki/Schr%C3%B6dinger' },
      ],
    }));
    writeFileSync(path.join(decDir, 'report.md'), [
      '参考：[人工智能](https://zh.wikipedia.org/wiki/人工智能)',
      '物理：[Schrödinger](https://en.wikipedia.org/wiki/Schrödinger)',
    ].join('\n'));
    assert.equal(normalizeUrl('https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD?a=1'), 'https://zh.wikipedia.org/wiki');
    assert.equal(normalizeUrl('https://en.wikipedia.org/wiki/Schr%C3%B6dinger'), 'https://en.wikipedia.org/wiki/Schr');
    // 产物百分号编码 -> 答复写解码后的中文 / 重音
    assert.deepEqual(unverifiedLinks('[人工智能](https://zh.wikipedia.org/wiki/人工智能)', [encDir]), [], 'encoded zh -> decoded zh');
    assert.deepEqual(unverifiedLinks('[Schrödinger](https://en.wikipedia.org/wiki/Schrödinger)', [encDir]), [], 'encoded ö -> decoded ö');
    // 产物中文 / 重音原文 -> 答复写百分号编码
    assert.deepEqual(unverifiedLinks('https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD?action=edit', [decDir]), [], 'decoded zh -> encoded zh');
    assert.deepEqual(unverifiedLinks('https://en.wikipedia.org/wiki/Schr%C3%B6dinger', [decDir]), [], 'decoded ö -> encoded ö');

    // 2. HN 小节与英文关键词收紧：混合平台小标题不触发、纯加粗行重置、comment/story/item 加词边界。
    const hnDir = path.join(dir, 'hn');
    mkdirSync(hnDir);
    writeFileSync(path.join(hnDir, 'engine.json'), JSON.stringify({
      hn: [{ id: 50543134, url: 'https://news.ycombinator.com/item?id=50543134' }],
    }));
    const mixedHeading = [
      '## 来源原话（Reddit / X / HN / YouTube）',
      '- 某篇帖子 1200000 次浏览，引发社区讨论。',
      '- 高赞评论 1500000 次展示。',
      '### 推特与 HN 汇总',
      '- 某条帖子 2345678 次转发。',
      '### 油管和 Hacker News',
      '- 某条评论 3456789 次播放。',
    ].join('\n');
    assert.deepEqual(answerLinks(mixedHeading), [], 'mixed-platform headings do not enable HN section');
    assert.deepEqual(unverifiedLinks(mixedHeading, [hnDir]), [], 'R2-FP-5a');

    const boldReset = [
      '### Hacker News',
      '- 帖子 50543134 讨论了 HTMX 4。',
      '',
      '**已核实事实**',
      '- 官方统计该帖子 1200000 次阅读。',
      '',
      '### HN',
      '- 帖子 50543134 讨论了 HTMX 4。',
      '**个人看法**：',
      '- 某篇评论 2345678 次曝光。',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(boldReset, [hnDir]), [], 'R2-FP-5b bold line resets HN section');

    const wordBoundary = [
      '### Hacker News',
      '- The project history 1000000 lines of code was discussed.',
      '- backstory 1234567 and workitem 7654321.',
      '- Hacker News history 1000000.',
    ].join('\n');
    assert.deepEqual(answerLinks(wordBoundary), [], 'history/backstory/workitem do not match story/item');
    assert.deepEqual(unverifiedLinks(wordBoundary, [hnDir]), [], 'R2-FP-5c word boundary');

    // 3. readQuoteSources 对 lstatSync 非 ENOENT 错误记入 skipped（ENOENT 不记）。
    const missingDir = path.join(dir, 'does-not-exist');
    assert.deepEqual(readQuoteSources([hnDir, missingDir]).skipped, [], 'ENOENT on root dir not in skipped');
    const badPath = path.join(dir, 'bad\u0000dir');
    const res = readQuoteSources([hnDir, badPath]);
    assert.equal(res.keys.length, 1);
    assert.ok(res.skipped.some(s => s.file.includes('bad\u0000dir') && s.why.includes('目录读取失败')), JSON.stringify(res.skipped));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quote-link pairing catches e2e8 cross-wired real IDs, e2e12 fabricated URLs, format errors, and honors report-first / multi-record / subtitles / cache', () => {
  const { unverifiedQuoteLinks, unverifiedLinks, RESEARCH_TASK_RULES: rules } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-pairing-'));
  const saved = { quoteFileBytes: rules.quoteFileBytes };
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    assert.equal(typeof unverifiedQuoteLinks, 'function', 'unverifiedQuoteLinks exported');

    const rawDir = path.join(dir, 'raw');
    const reportDir = path.join(dir, 'report');
    mkdirSync(rawDir);
    mkdirSync(reportDir);
    writeFileSync(path.join(rawDir, 'engine.json'), JSON.stringify({
      items_by_source: {
        youtube: [
          {
            url: 'https://www.youtube.com/watch?v=4fj9CynHK64',
            title: 'How we got GPUI into the browser',
            body: 'we actually had an agent just kind of one shot a decently good web GPU back end',
            metadata: {
              transcript_highlights: ['But they decided that even though Z itself is GPL licensed, they were going to make GPU, this separate MIT licensed thing'],
            },
          },
          {
            url: 'https://www.youtube.com/watch?v=D4w2RdU7kxc',
            title: 'Zed Deep Dive Tutorial',
            body: 'Welcome to the Zed full tutorial with fast editing and local AI agent.',
          },
          {
            url: 'https://www.youtube.com/watch?v=-k9B7KA50aU',
            title: 'HTMX 4 hx-download Extension',
            body: 'This is a really nice extension for HTMX 4 when it comes to actually downloading content, downloading files and PDFs and so on.',
          },
        ],
        x: [
          {
            url: 'https://x.com/alice/status/2126810374037287055',
            body: 'Shared quote that appears across two genuine records in this session.',
          },
          {
            url: 'https://x.com/bob/status/2126833503988068394',
            body: 'Shared quote that appears across two genuine records in this session.',
          },
        ],
      },
    }));
    // 已验收综述报告按固定格式写：包含一条正确链接的 e2e8 原话，和一条只在报告里出现的原话。
    const reportPath = path.join(reportDir, 'summary-report.md');
    writeFileSync(reportPath, [
      '# 综述报告',
      '',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=4fj9CynHK64',
      '',
      '> Only in the summary report: Cloudflare acquired Deno in an all-cash transaction.',
      '来源：https://blog.cloudflare.com/deno-acquisition',
    ].join('\n'));

    // 1a. e2e8 错配（固定格式块写法）：查出出自 4fj9CynHK64 而答复配了 D4w2RdU7kxc。
    const e2e8Wrong = [
      '## 来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实',
      'ok',
      '## 个人看法',
      'ok',
    ].join('\n');
    const e2e8Issues = unverifiedQuoteLinks(e2e8Wrong, [rawDir, reportDir], () => {}, { reports: [reportPath] });
    assert.equal(e2e8Issues.length, 1);
    assert.equal(e2e8Issues[0].kind, 'mismatch');
    assert.equal(e2e8Issues[0].index, 1);
    assert.equal(e2e8Issues[0].expected, 'https://www.youtube.com/watch?v=4fj9CynHK64');
    assert.equal(e2e8Issues[0].actual, 'https://www.youtube.com/watch?v=D4w2RdU7kxc');
    assert.equal(
      e2e8Issues[0].message,
      '第 1 条原话「we actually had an agent just …」出自 https://www.youtube.com/watch?v=4fj9CynHK64，答复里配的是 https://www.youtube.com/watch?v=D4w2RdU7kxc，请改成报告里这条原话的原链接。',
    );
    // 配对了 4fj9CynHK64（或短链 youtu.be/4fj9CynHK64）就通过。
    const e2e8Right = e2e8Wrong.replace('D4w2RdU7kxc', '4fj9CynHK64');
    assert.deepEqual(unverifiedQuoteLinks(e2e8Right, [rawDir, reportDir], () => {}, { reports: [reportPath] }), []);
    // 嵌套在 metadata.transcript_highlights 里的原话（不在报告里）转到采集器 engine.json，归属到 4fj9CynHK64。
    const e2e8HighlightWrong = [
      '## 来源原话',
      '> But they decided that even though Z itself is GPL licensed, they were going to make GPU, this separate MIT licensed thing',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实',
    ].join('\n');
    const hlIssues = unverifiedQuoteLinks(e2e8HighlightWrong, [rawDir, reportDir], () => {}, { reports: [reportPath] });
    assert.equal(hlIssues.length, 1);
    assert.equal(hlIssues[0].expected, 'https://www.youtube.com/watch?v=4fj9CynHK64');

    // 2. e2e12 编造的链接：完整假 URL 报 mismatch + unverifiedLinks；只写裸 ID 报 format_error。
    const e2e12Wrong = [
      '## 来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content, downloading files and PDFs and so on.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-mQdbA58Ysk',
      '## 已核实事实',
    ].join('\n');
    const e2e12Issues = unverifiedQuoteLinks(e2e12Wrong, [rawDir]);
    assert.equal(e2e12Issues.length, 1);
    assert.equal(e2e12Issues[0].kind, 'mismatch');
    assert.equal(e2e12Issues[0].expected, 'https://www.youtube.com/watch?v=-k9B7KA50aU');
    assert.equal(e2e12Issues[0].actual, 'https://www.youtube.com/watch?v=-mQdbA58Ysk');
    assert.deepEqual(unverifiedLinks(e2e12Wrong, [rawDir]), ['-mQdbA58Ysk']);

    // 3. 原话没附出处行 -> format_error。
    const noSource = [
      '## 来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content, downloading files and PDFs and so on.',
      '## 已核实事实',
    ].join('\n');
    const noSourceIssues = unverifiedQuoteLinks(noSource, [rawDir]);
    assert.equal(noSourceIssues.length, 1);
    assert.equal(noSourceIssues[0].kind, 'format_error');
    assert.equal(noSourceIssues[0].index, 1);

    // 4. 原话只在综述报告里找得到时，用报告里的记录。
    const reportOnlyRight = [
      '## 来源原话',
      '> Only in the summary report: Cloudflare acquired Deno in an all-cash transaction.',
      '— Cloudflare · https://blog.cloudflare.com/deno-acquisition?utm_source=hn',
      '## 已核实事实',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(reportOnlyRight, [rawDir, reportDir], () => {}, { reports: [reportPath] }), []);
    const reportOnlyWrong = [
      '## 来源原话',
      '> Only in the summary report: Cloudflare acquired Deno in an all-cash transaction.',
      '— Cloudflare · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实',
    ].join('\n');
    const repWrongIssues = unverifiedQuoteLinks(reportOnlyWrong, [rawDir, reportDir], () => {}, { reports: [reportPath] });
    assert.equal(repWrongIssues.length, 1);
    assert.equal(repWrongIssues[0].kind, 'mismatch');
    assert.equal(repWrongIssues[0].expected, 'https://blog.cloudflare.com/deno-acquisition');

    // 5. 一条原话出现在多条记录里，配其中任何一条的链接都通过。
    for (const url of [
      'https://x.com/alice/status/2126810374037287055',
      'https://twitter.com/bob/status/2126833503988068394',
    ]) {
      const multi = `## 来源原话\n> Shared quote that appears across two genuine records in this session.\n— Author · ${url}\n## 已核实事实`;
      assert.deepEqual(unverifiedQuoteLinks(multi, [rawDir]), [], `multi-record match passes for ${url}`);
    }

    // 6. 字幕原话跨段（裸数组字幕文件），配该视频 ID 通过，配错视频 ID 退回。
    const subDir = path.join(dir, 'subtitles');
    mkdirSync(subDir);
    writeFileSync(path.join(subDir, 'youtube-transcript-TvsF67C2F54.json'), JSON.stringify([
      { start: 1.0, text: 'So instead, what if we just make JavaScript faster' },
      { start: 4.2, text: 'so we do not have to rewrite it in Rust at all' },
    ]));
    const subRight = [
      '## 来源原话',
      '> So instead, what if we just make JavaScript faster so we do not have to rewrite it in Rust at all',
      '— Jarred · https://youtu.be/TvsF67C2F54',
      '## 已核实事实',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(subRight, [subDir, rawDir]), [], 'cross-segment subtitle paired with video ID passes');
    const subWrong = subRight.replace('TvsF67C2F54', 'D4w2RdU7kxc');
    const subIssues = unverifiedQuoteLinks(subWrong, [subDir, rawDir]);
    assert.equal(subIssues.length, 1);
    assert.equal(subIssues[0].kind, 'mismatch');
    assert.equal(subIssues[0].expected, 'https://www.youtube.com/watch?v=TvsF67C2F54');

    // 7. 格式正确的改写原话找不到时不重复报错配（由 unverifiedQuotes 负责）；产物有文件超限跳过时不退回。
    const missingQuote = '## 来源原话\n> This rewritten quote is nowhere in any product file.\n— Author · https://www.youtube.com/watch?v=4fj9CynHK64\n## 已核实事实';
    assert.deepEqual(unverifiedQuoteLinks(missingQuote, [rawDir]), [], 'missing quote handled by unverifiedQuotes, not duplicated');
    writeFileSync(path.join(rawDir, 'huge.md'), 'x'.repeat(3000));
    rules.quoteFileBytes = 2500;
    const skipLogs = [];
    assert.deepEqual(unverifiedQuoteLinks(e2e8Wrong, [rawDir, reportDir], (l) => skipLogs.push(l), { reports: [reportPath] }), []);
    assert.ok(skipLogs.some(l => l.includes('跳过')), JSON.stringify(skipLogs));

    // 8. 未知格式文件（非报告 .md / .txt）不做配对错配判定，只走 URL 存在核对。
    rules.quoteFileBytes = saved.quoteFileBytes;
    const unknownDir = path.join(dir, 'unknown');
    mkdirSync(unknownDir);
    writeFileSync(path.join(unknownDir, 'digest.md'), [
      '- **条目一**（[postA](https://www.reddit.com/r/Monero/comments/1y6303k/kucoin_delisting/)）：',
      '  > "Yet another exchange is delisting XMR today in November."',
      '- **条目二**（[postB](https://www.reddit.com/r/Monero/comments/1xyli5w/eigenwallet_ccs/)）：',
      '  > "We are the maintainers of Eigenwallet, formerly UnstoppableSwap."',
    ].join('\n'));
    const unknownAns = '## 来源原话\n> We are the maintainers of Eigenwallet, formerly UnstoppableSwap.\n— u/foo · https://www.reddit.com/r/Monero/comments/1y6303k/kucoin_delisting/\n## 已核实事实';
    assert.deepEqual(unverifiedQuoteLinks(unknownAns, [unknownDir]), [], 'unknown-format non-report md does not trigger pairing mismatch');
    assert.deepEqual(unverifiedLinks(unknownAns.replace('1y6303k', 'fakepost9'), [unknownDir]), ['fakepost9']);

    // 9. JSON 解析结果复用 quoteCache：mtime 与大小不变时直接命中缓存、不重新解析。
    const cacheDir = path.join(dir, 'json-cache');
    mkdirSync(cacheDir);
    const cacheFile = path.join(cacheDir, 'items.json');
    const recA = JSON.stringify({ items: [{ url: 'https://youtu.be/CacheVid001', text: 'Cached quote line from video one.' }] });
    const recB = JSON.stringify({ items: [{ url: 'https://youtu.be/CacheVid002', text: 'Cached quote line from video one.' }] });
    assert.equal(recA.length, recB.length);
    writeFileSync(cacheFile, recA);
    const t0 = new Date(Math.floor(Date.now() / 1000) * 1000 - 60000);
    utimesSync(cacheFile, t0, t0);
    const cacheAns = '## 来源原话\n> Cached quote line from video one.\n— Author · https://youtu.be/CacheVid001\n## 已核实事实';
    assert.deepEqual(unverifiedQuoteLinks(cacheAns, [cacheDir]), []);
    writeFileSync(cacheFile, recB);
    utimesSync(cacheFile, t0, t0);
    assert.deepEqual(unverifiedQuoteLinks(cacheAns, [cacheDir]), [], 'parsed JSON records served from quoteCache');
    utimesSync(cacheFile, t0, new Date(t0.getTime() + 5000));
    const afterChange = unverifiedQuoteLinks(cacheAns, [cacheDir]);
    assert.equal(afterChange.length, 1, 're-parsed after mtime changed');
    assert.equal(afterChange[0].expected, 'https://youtu.be/CacheVid002');
  } finally {
    Object.assign(rules, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bare IDs are no longer extracted outside URLs; bare IDs inside source quotes fail fixed-format check', () => {
  const { answerLinks, unverifiedLinks, unverifiedQuoteLinks } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-no-bare-id-'));
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({
      items_by_source: {
        youtube: [{ url: 'https://www.youtube.com/watch?v=-k9B7KA50aU', body: 'This is a really nice extension for HTMX 4 downloads.' }],
      },
    }));
    const prose = [
      'YouTube 视频 DeepSeek-R1、WebAssembly、TailwindCSS、HuggingFace、ReactNative、GPT-4o-mini 对比。',
      '视频 -mQdbA58Ysk、推文 9999999999999999991、HN 评论 99999991。',
    ].join('\n');
    assert.deepEqual(answerLinks(prose), []);
    assert.deepEqual(unverifiedLinks(prose, [dir]), []);
    const bareInQuotes = [
      '## 来源原话',
      '> This is a really nice extension for HTMX 4 downloads.',
      '— BugBytes · 2026-11-09 · 视频 -mQdbA58Ysk',
      '## 已核实事实', 'ok',
    ].join('\n');
    const issues = unverifiedQuoteLinks(bareInQuotes, [dir]);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].kind, 'format_error');
    assert.match(issues[0].reason, /完整的 http\(s\) 链接/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fixed-format quote pairing: e2e8 mismatch, e2e12 fabrication, format errors, report priority, comment-to-post, subtitles, 750KB big array, and error isolation', () => {
  const {
    parseFormattedQuotes,
    unverifiedQuoteLinks,
    unverifiedLinks,
    answerLinks,
    readQuoteSources,
    QUOTE_FORMAT_TEMPLATE,
  } = researchMod;
  assert.equal(typeof parseFormattedQuotes, 'function', 'parseFormattedQuotes exported');
  assert.equal(typeof QUOTE_FORMAT_TEMPLATE, 'string', 'QUOTE_FORMAT_TEMPLATE exported');
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-fixed-format-'));
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    const rawDir = path.join(dir, 'raw');
    const reportDir = path.join(dir, 'report');
    const subDir = path.join(rawDir, 'transcripts');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(reportDir, { recursive: true });

    // 1. 构造已知采集器产物：last30days engine.json、Arctic Shift Reddit JSON、HN Algolia JSON、X bird & FxTwitter JSON、YouTube 字幕 JSON、reddit_capture JSON，以及未知格式 .md 与 750 KB 大数组 JSON。
    writeFileSync(path.join(rawDir, 'engine.json'), JSON.stringify({
      items_by_source: {
        youtube: [
          {
            item_id: '4fj9CynHK64',
            url: 'https://www.youtube.com/watch?v=4fj9CynHK64',
            title: 'How we got GPUI into the browser',
            description: 'Official Zed engineering talk explaining WebGPU browser rendering architecture in detail.',
            body: 'we actually had an agent just kind of one shot a decently good web GPU back end',
            metadata: {
              transcript_highlights: [
                'But they decided that even though Z itself is GPL licensed, they were going to make GPU, this separate MIT licensed thing',
              ],
            },
            transcript: {
              language: 'en',
              segments: [
                { text: 'Nested transcript first segment about GPUI', start: 1, duration: 2 },
                { text: 'continuing smoothly into the second segment.', start: 3, duration: 2 },
              ],
            },
          },
          {
            item_id: 'D4w2RdU7kxc',
            url: 'https://www.youtube.com/watch?v=D4w2RdU7kxc',
            title: 'Zed Deep Dive Tutorial',
            body: 'Welcome to the Zed full tutorial with fast editing and local AI agent.',
          },
          {
            item_id: '-k9B7KA50aU',
            url: 'https://www.youtube.com/watch?v=-k9B7KA50aU',
            title: 'HTMX 4 hx-download Extension',
            metadata: {
              transcript_highlights: [
                'This is a really nice extension for HTMX 4 when it comes to actually downloading content, downloading files and PDFs and so on.',
              ],
            },
          },
        ],
        reddit: [
          {
            item_id: '1y9308g',
            url: 'https://www.reddit.com/r/rust/comments/1y9308g/why_gpui_matters/',
            title: 'Why GPUI matters',
            metadata: {
              top_comments: [
                {
                  author: 'alice',
                  permalink: '/r/rust/comments/1y9308g/why_gpui_matters/m1top01/',
                  body: 'We actually switched our entire editor workflow to Zed after reading https://zed.dev/blog/gpui last month.',
                },
              ],
            },
          },
        ],
        hackernews: [
          {
            item_id: '50669058',
            url: 'https://theconversation.com/ai-regulation-example',
            title: 'What AI regulation could learn from hazardous industries',
            metadata: {
              hn_url: 'https://news.ycombinator.com/item?id=50669058',
              top_comments: [
                {
                  author: 'elmer2',
                  url: 'https://news.ycombinator.com/item?id=50669465',
                  excerpt: 'Regulations will not matter in a few years once open weights catch up.',
                },
              ],
            },
          },
        ],
      },
    }));

    // Arctic Shift Reddit JSON（评论带 link_id 指回主帖，无 permalink）
    writeFileSync(path.join(rawDir, 'arctic-reddit.json'), JSON.stringify({
      data: [
        {
          id: 'm1def45',
          subreddit: 'rust',
          link_id: 't3_1y9308g',
          parent_id: 't1_m1abc23',
          author: 'bob',
          body: 'In practice the GPU rendering latency is under two milliseconds on integrated graphics.',
        },
      ],
    }));

    // HN Algolia tree JSON（children 无 story_id，沿父级继承）
    writeFileSync(path.join(rawDir, 'hn-tree.json'), JSON.stringify({
      id: 50543100,
      type: 'story',
      title: 'Show HN: GPUI in browser',
      hn_url: 'https://news.ycombinator.com/item?id=50543100',
      children: [
        {
          id: 50543134,
          type: 'comment',
          parent_id: 50543100,
          author: 'pg',
          text: 'This actually works remarkably well for large monorepo codebases.<p>Zero indexing lag.',
        },
      ],
    }));

    // X bird JSON & FxTwitter JSON
    writeFileSync(path.join(rawDir, 'bird-x.json'), JSON.stringify({
      tweets: [
        {
          id: '2126810374037287055',
          permanent_url: 'https://x.com/alice/status/2126810374037287055',
          author: { username: 'alice' },
          text: 'Just read https://zed.dev/blog/gpui and their WebGPU backend architecture is genuinely impressive.',
        },
        {
          id: '2126858017501270138',
          permanent_url: 'https://x.com/bob/status/2126858017501270138',
          author: { username: 'bob' },
          conversationId: '2126810374037287055',
          inReplyToStatusId: '2126810374037287055',
          text: 'Replying from bird thread: memory footprint stayed well under 200 MB all week.',
        },
      ],
    }));
    writeFileSync(path.join(rawDir, 'fxtwitter.json'), JSON.stringify({
      code: 200,
      message: 'OK',
      tweet: {
        id: '2127476171415736562',
        url: 'https://x.com/zeddotdev/status/2127476171415736562',
        author: { screen_name: 'zeddotdev' },
        text: 'FxTwitter verbatim quote: Zed is not our only application going forward.',
      },
    }));

    // YouTube 独立字幕 JSON（子目录裸数组，文件名带语言后缀）
    writeFileSync(path.join(subDir, 'TvsF67C2F54.en.json'), JSON.stringify([
      { text: 'So instead, what if we just make JavaScript faster', start: 1.0, duration: 3.1 },
      { text: 'so we do not have to rewrite it in Rust at all', start: 4.1, duration: 3.0 },
    ]));

    // reddit_capture 原始输出 JSON
    writeFileSync(path.join(rawDir, 'reddit-capture.json'), JSON.stringify({
      url: 'https://www.reddit.com/r/htmx/comments/1y9b15n/menus_dialogs/',
      responses: [
        {
          endpoint: '/r/htmx/comments/1y9b15n/menus_dialogs/',
          status: 200,
          posts: [
            {
              attributes: {
                id: 't3_1y9b15n',
                'post-title': 'Menus, dialogs and tabs with no JavaScript, for htmx pages',
                permalink: '/r/htmx/comments/1y9b15n/menus_dialogs/',
              },
              body: 'Plain HTML can do most of this on its own now without a JS framework.',
            },
          ],
          comments: [
            {
              attributes: {
                thingid: 't1_19tg5981bo1ok',
                postid: 't3_1y9b15n',
                permalink: '/r/htmx/comments/1y9b15n/comment/19tg5981bo1ok/',
              },
              body: 'I like doing as much as possible in HTML and CSS, and then using Stimulus.js to add richness.',
            },
          ],
        },
      ],
    }));

    // 未知格式文件（不触发配对错配，只要求链接存在）
    writeFileSync(path.join(rawDir, 'notes.md'), [
      '# 临时笔记',
      'Some arbitrary note text from an unstructured scratchpad file for testing unknown format.',
      'https://example.com/unstructured-note-a',
      'https://example.com/unstructured-note-b',
    ].join('\n'));

    // 750 KB 超大数组 JSON（15 万元素，不能栈溢出）
    const bigJson = JSON.stringify({
      url: 'https://www.youtube.com/watch?v=4fj9CynHK64',
      body: 'Big array file filler body text for stack overflow guard.',
      tokens: Array.from({ length: 150000 }, () => 'ab'),
    });
    assert.ok(Buffer.byteLength(bigJson, 'utf8') > 700_000);
    writeFileSync(path.join(rawDir, 'big-array.json'), bigJson);

    // 已验收综述报告（按固定格式写，故意把某条原话指向报告里的链接以验证“报告优先”）
    const reportPath = path.join(reportDir, 'summary-report.md');
    writeFileSync(reportPath, [
      '# 综述报告',
      '',
      '## 一、来源原话',
      '> Report-priority verbatim quote that exists in both report and raw products.',
      '— VerifiedAuthor · 2026-11-28 · https://example.com/verified-report-link',
      '',
      '「Only-in-report inline quote for testing single-line report parsing.」— InlineAuthor · 2026-11-29 · https://example.com/report-inline-link',
    ].join('\n'));
    writeFileSync(path.join(rawDir, 'report-priority-raw.json'), JSON.stringify({
      tweets: [
        {
          id: '2129999999999999999',
          permanent_url: 'https://x.com/other/status/2129999999999999999',
          text: 'Report-priority verbatim quote that exists in both report and raw products.',
        },
      ],
    }));

    // --- 校验 1: e2e8 错配（两种固定写法都能查出） ---
    const e2e8Block = [
      '## 来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '（译：我们让代理一次性写出了一个不错的 WebGPU 后端）',
      '## 已核实事实', 'ok', '## 个人看法', 'ok',
    ].join('\n');
    const e2e8Issues = unverifiedQuoteLinks(e2e8Block, [rawDir]);
    assert.equal(e2e8Issues.length, 1);
    assert.equal(e2e8Issues[0].kind, 'mismatch');
    assert.equal(e2e8Issues[0].index, 1);
    assert.equal(e2e8Issues[0].expected, 'https://www.youtube.com/watch?v=4fj9CynHK64');
    assert.equal(e2e8Issues[0].actual, 'https://www.youtube.com/watch?v=D4w2RdU7kxc');
    assert.deepEqual(unverifiedQuoteLinks(e2e8Block.replace('D4w2RdU7kxc', '4fj9CynHK64'), [rawDir]), []);

    // 单行写法同样能查出 e2e8 错配，改对后通过。
    const e2e8Inline = [
      '## 来源原话',
      '「we actually had an agent just kind of one shot a decently good web GPU back end」— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实', 'ok',
    ].join('\n');
    assert.equal(unverifiedQuoteLinks(e2e8Inline, [rawDir])[0]?.kind, 'mismatch');
    assert.deepEqual(unverifiedQuoteLinks(e2e8Inline.replace('D4w2RdU7kxc', '4fj9CynHK64'), [rawDir]), []);

    // --- 校验 2: e2e12 编造（写完整假链接 -> 错配 + 链接不存在；只写裸 ID -> 格式不符；正文裸 ID 不再误抓技术词） ---
    const e2e12FullFake = [
      '## 来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content, downloading files and PDFs and so on.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-mQdbA58Ysk',
      '## 已核实事实',
      'YouTube 视频 DeepSeek-R1 实测显示，该视频（WebAssembly）和视频 HuggingFace 对比表现较好。',
      '## 个人看法', 'ok',
    ].join('\n');
    const e2e12Issues = unverifiedQuoteLinks(e2e12FullFake, [rawDir]);
    assert.equal(e2e12Issues.length, 1);
    assert.equal(e2e12Issues[0].kind, 'mismatch');
    assert.equal(e2e12Issues[0].expected, 'https://www.youtube.com/watch?v=-k9B7KA50aU');
    assert.deepEqual(unverifiedLinks(e2e12FullFake, [rawDir]), ['-mQdbA58Ysk']);
    assert.deepEqual(answerLinks('YouTube 视频 DeepSeek-R1 和视频 -mQdbA58Ysk，推文 9999999999999999991，HN 评论 99999991'), []);

    // --- 校验 3: 格式不符（缺出处行、空行隔开、出处行无完整 URL、译文写进 >、译文写进「」） ---
    const badFormat = [
      '## 来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=4fj9CynHK64',
      '',
      '> Welcome to the Zed full tutorial with fast editing and local AI agent.',
      '— Zed · 2026-11-24 · 视频 D4w2RdU7kxc',
      '',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content, downloading files and PDFs and so on.',
      '> 译：这是 HTMX 4 的一个很好用的下载扩展。',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '',
      '「Welcome to the Zed full tutorial with fast editing（译：欢迎观看教程）」— Zed · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '',
      '- [Zed](https://www.youtube.com/watch?v=D4w2RdU7kxc)：「we actually had an agent just kind of one shot a decently good web GPU back end」',
      '## 已核实事实', 'ok',
    ].join('\n');
    const fmtIssues = unverifiedQuoteLinks(badFormat, [rawDir]);
    assert.equal(fmtIssues.length, 5, JSON.stringify(fmtIssues));
    assert.deepEqual(fmtIssues.map(x => [x.kind, x.index]), [
      ['format_error', 1],
      ['format_error', 2],
      ['format_error', 3],
      ['format_error', 4],
      ['format_error', 5],
    ]);
    assert.match(fmtIssues[0].reason, /空行|出处行/);
    assert.match(fmtIssues[1].reason, /链接|URL/);
    assert.match(fmtIssues[2].reason, /译文/);
    assert.match(fmtIssues[3].reason, /译文/);

    // 全文核对（verify228f 返工新口径）：小节外（已核实事实）的 > 块仍须附出处行并做配对核对；仅正文里不含出处分隔符的裸「…」不判格式不符。
    const outsideSection = [
      '## 来源原话',
      '> Welcome to the Zed full tutorial with fast editing and local AI agent.',
      '— Zed · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实',
      '> Welcome to the Zed full tutorial with fast editing and local AI agent.',
      '正文里提到「we actually had an agent just kind of one shot a decently good web GPU back end」不做出处配对。',
      '## 个人看法', 'ok',
    ].join('\n');
    const outsideIssues = unverifiedQuoteLinks(outsideSection, [rawDir]);
    assert.equal(outsideIssues.length, 1, JSON.stringify(outsideIssues));
    assert.equal(outsideIssues[0].kind, 'format_error');
    assert.equal(outsideIssues[0].index, 2);

    // --- 校验 4: 报告优先 ---
    const reportWin = [
      '## 来源原话',
      '> Report-priority verbatim quote that exists in both report and raw products.',
      '— VerifiedAuthor · 2026-11-28 · https://example.com/verified-report-link',
      '「Only-in-report inline quote for testing single-line report parsing.」— InlineAuthor · 2026-11-29 · https://example.com/report-inline-link',
      '## 已核实事实', 'ok',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(reportWin, [rawDir, reportDir], () => {}, { reports: [reportPath] }), []);
    const reportMismatch = [
      '## 来源原话',
      '> Report-priority verbatim quote that exists in both report and raw products.',
      '— Other · 2026-11-28 · https://x.com/other/status/2129999999999999999',
      '## 已核实事实', 'ok',
    ].join('\n');
    const repIssues = unverifiedQuoteLinks(reportMismatch, [rawDir, reportDir], () => {}, { reports: [reportPath] });
    assert.equal(repIssues.length, 1);
    assert.equal(repIssues[0].kind, 'mismatch');
    assert.equal(repIssues[0].expected, 'https://example.com/verified-report-link');

    // --- 校验 5: 引用评论时附本条链接或主帖链接均通过（6 类采集器全覆盖） ---
    const commentToPost = [
      '## 来源原话',
      // engine.json Reddit top_comments（正文含外部 URL，附主帖 URL 仍通过）
      '> We actually switched our entire editor workflow to Zed',
      '— u/alice · 2026-11-28 · https://www.reddit.com/r/rust/comments/1y9308g/why_gpui_matters/',
      // engine.json HN top_comments（附主帖 HN URL 通过）
      '> Regulations will not matter in a few years once open weights catch up.',
      'Source: elmer2 · https://news.ycombinator.com/item?id=50669058',
      // Arctic Shift Reddit comment（link_id -> 主帖 URL）
      '> In practice the GPU rendering latency is under two milliseconds on integrated graphics.',
      '来源：u/bob · https://www.reddit.com/r/rust/comments/1y9308g/why_gpui_matters/',
      // HN Algolia tree comment（无 story_id，沿父级继承主帖 URL，且跨 <p> 标签）
      '> This actually works remarkably well for large monorepo codebases.',
      '> Zero indexing lag.',
      '-- pg · https://news.ycombinator.com/item?id=50543100',
      // X bird 推文（正文含外部 URL）+ 回复附根帖 URL
      '> their WebGPU backend architecture is genuinely impressive.',
      '—— @alice · https://x.com/alice/status/2126810374037287055',
      '> Replying from bird thread: memory footprint stayed well under 200 MB all week.',
      '— @bob · https://x.com/alice/status/2126810374037287055',
      // FxTwitter
      '> FxTwitter verbatim quote: Zed is not our only application going forward.',
      '— @zeddotdev · https://x.com/zeddotdev/status/2127476171415736562',
      // reddit_capture 评论附主帖 URL
      '> I like doing as much as possible in HTML and CSS, and then using Stimulus.js to add richness.',
      '— CuriousCapsicum · https://www.reddit.com/r/htmx/comments/1y9b15n/menus_dialogs/',
      // 未知格式文件 notes.md：不做错配判定
      '> Some arbitrary note text from an unstructured scratchpad file for testing unknown format.',
      '— Note · https://example.com/unstructured-note-b',
      '## 已核实事实', 'ok',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(commentToPost, [rawDir]), []);

    // --- 校验 6: 字幕跨段（子目录裸数组 + 嵌套 transcript.segments + 同对象 description 不丢失） ---
    const subOk = [
      '## 来源原话',
      '> So instead, what if we just make JavaScript faster so we do not have to rewrite it in Rust at all',
      '— Jarred · https://youtu.be/TvsF67C2F54',
      '> Nested transcript first segment about GPUI continuing smoothly into the second segment.',
      '— Zed · https://www.youtube.com/watch?v=4fj9CynHK64',
      '> Official Zed engineering talk explaining WebGPU browser rendering architecture in detail.',
      '— Zed · https://www.youtube.com/watch?v=4fj9CynHK64',
      '## 已核实事实', 'ok',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(subOk, [rawDir]), []);
    const subWrong = subOk.replace('youtu.be/TvsF67C2F54', 'youtu.be/D4w2RdU7kxc');
    const subIssues = unverifiedQuoteLinks(subWrong, [rawDir]);
    assert.equal(subIssues.length, 1);
    assert.equal(subIssues[0].kind, 'mismatch');
    assert.equal(subIssues[0].expected, 'https://www.youtube.com/watch?v=TvsF67C2F54');

    // --- 校验 7: 配对内部异常只跳过配对并记日志，不抛出 ---
    const poisonSources = readQuoteSources([rawDir]);
    Object.defineProperty(poisonSources, 'files', { get() { throw new Error('simulated pairing crash'); } });
    const errLogs = [];
    assert.deepEqual(unverifiedQuoteLinks(e2e8Block, [rawDir], (l) => errLogs.push(l), { sources: poisonSources }), []);
    assert.ok(errLogs.some(l => /配对核对异常.*simulated pairing crash/.test(l)), JSON.stringify(errLogs));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fixed-format review4: FP-1..FP-7, FN-1..FN-6, HN multi-para HTML, new extractors, Reddit comment IDs, and 12 non-space char threshold', () => {
  const {
    parseFormattedQuotes,
    sourceQuotes,
    unverifiedQuotes,
    unverifiedLinks,
    unverifiedQuoteLinks,
  } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-r4-'));
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    const rawDir = path.join(dir, 'raw');
    const repDir = path.join(dir, 'rep');
    mkdirSync(rawDir, { recursive: true });
    mkdirSync(repDir, { recursive: true });

    // 基础采集产物（覆盖 engine.json、HN 多段 HTML、Reddit 评论父链、X supplement/GraphQL、YouTube collection/yt-dlp、HN stories-selected）
    writeFileSync(path.join(rawDir, 'engine.json'), JSON.stringify({
      items_by_source: {
        youtube: [
          {
            item_id: '4fj9CynHK64',
            url: 'https://www.youtube.com/watch?v=4fj9CynHK64',
            title: 'How we got GPUI into the browser',
            body: 'we actually had an agent just kind of one shot a decently good web GPU back end',
          },
          {
            item_id: 'D4w2RdU7kxc',
            url: 'https://www.youtube.com/watch?v=D4w2RdU7kxc',
            title: 'Zed Deep Dive',
            body: 'Another unrelated Zed video about fast editing and git integration.',
          },
          {
            item_id: '-k9B7KA50aU',
            url: 'https://www.youtube.com/watch?v=-k9B7KA50aU',
            title: 'HTMX 4 hx-download',
            body: 'This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
          },
        ],
        x: [
          {
            item_id: '2126907519528567024',
            url: 'https://x.com/akai_inu/status/2126907519528567024',
            author: 'akai_inu',
            body: '『htmx』というより「HTML中心」の設計思想がいいと思います。',
          },
          {
            item_id: '2126810374037287055',
            url: 'https://x.com/TheReyckoAgain/status/2126810374037287055',
            author: 'TheReyckoAgain',
            body: 'Opinionated frameworks are hard to maintain in large teams. My view on editors changed completely after trying Zed.',
          },
        ],
      },
    }));

    // HN 多段 HTML 评论（含 <p> / <i> / <a> / HTML 实体）+ 同会话另一条真实 HN 帖
    writeFileSync(path.join(rawDir, 'hn-tree-50413769.json'), JSON.stringify({
      story_id: '50413769',
      hn_url: 'https://news.ycombinator.com/item?id=50413769',
      nodes: [
        {
          id: '50416830',
          type: 'comment',
          author: 'LoganDark',
          text: 'More than users, too. SMS 2FA encourages services to omit <i>higher security</i> checks because it&#x27;s easy to steal a phone.<p>A service I use recently introduced mandatory two-step verification at <a href="https:&#x2F;&#x2F;example.org&#x2F;2fa" rel="nofollow">https:&#x2F;&#x2F;example.org&#x2F;2fa</a> and now you can bypass it.',
        },
        {
          id: '50415319',
          type: 'comment',
          author: 'zdragnar',
          text: 'From their documentation:<p>&gt; It does not provide security guarantees in the presence of malicious code.',
        },
        {
          id: '50620391',
          type: 'comment',
          author: 'giancarlostoro',
          text: 'Finally, I have wanted to use it but felt awkward that it was inside the editors repo.',
        },
      ],
    }));
    writeFileSync(path.join(rawDir, 'hn-tree-50497196.json'), JSON.stringify({
      story_id: '50497196',
      hn_url: 'https://news.ycombinator.com/item?id=50497196',
      nodes: [
        { id: '50497196', type: 'story', title: 'Another unrelated HN story about Deno runtime benchmarks' },
      ],
    }));

    // Reddit 评论父链（主帖 1y9b15n -> 父评 c1parent01 -> 子评 c2child002；以及同帖另一条无关兄弟评 c3sibling3）
    writeFileSync(path.join(rawDir, 'merged-1y9b15n.json'), JSON.stringify({
      platform: 'Reddit',
      root_id: 't3_1y9b15n',
      records: [
        {
          platform: 'Reddit',
          id: 'c1parent01',
          fullname: 't1_c1parent01',
          parent_id: 't3_1y9b15n',
          url: 'https://www.reddit.com/r/htmx/comments/1y9b15n/comment/c1parent01/',
          text: 'Parent comment discussing server rendered HTML and progressive enhancement.',
        },
        {
          platform: 'Reddit',
          id: 'c2child002',
          fullname: 't1_c2child002',
          parent_id: 't1_c1parent01',
          url: 'https://www.reddit.com/r/htmx/comments/1y9b15n/comment/c2child002/',
          text: 'I like doing as much as possible in HTML and CSS, and then using Stimulus.js to add richness.',
        },
        {
          platform: 'Reddit',
          id: 'c3sibling3',
          fullname: 't1_c3sibling3',
          parent_id: 't3_1y9b15n',
          url: 'https://www.reddit.com/r/htmx/comments/1y9b15n/comment/c3sibling3/',
          text: 'Completely separate sibling comment discussing Alpine.js tradeoffs in Django.',
        },
      ],
    }));

    // 短于 12 非空字符（"Zed is fast!" = 12 含空 / 10 非空）+ 他人长推包含该短句
    writeFileSync(path.join(rawDir, 'x-short.json'), JSON.stringify({
      ok: true,
      data: [
        { id: '2126833503988068394', author: '_watzon', url: 'https://x.com/_watzon/status/2126833503988068394', text: 'Zed is fast!' },
        { id: '2126999999999999999', author: 'other', url: 'https://x.com/other/status/2126999999999999999', text: 'I think Zed is fast! Very fast indeed in daily Rust work.' },
      ],
    }));

    // --- FP-1: 规范兼容的无括号译文行（译文：/翻译：/中文大意：/Translation:）含「」不误退 ---
    const fp1 = [
      '## 来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '译文：他评价这个「面向 HTMX 4 的文件下载扩展功能」在实践中非常顺手。',
      '翻译：另一个「不带括号的中文翻译注释说明」也不应被当成原话。',
      '中文大意：总结「无需括号包裹的中文大意补充说明」同样直接跳过。',
      'Translation: Notes on 「an unparenthesized English translation line」 are skipped too.',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(fp1).length, 1, 'FP-1 parses only the blockquote');
    assert.deepEqual(unverifiedQuotes(fp1, [rawDir]), [], 'FP-1 unverifiedQuotes');
    assert.deepEqual(unverifiedQuoteLinks(fp1, [rawDir]), [], 'FP-1 unverifiedQuoteLinks');

    // --- FP-2: 单行写法原话内部套「」与『』正常解析并通过；同行两条独立单行仍判格式不符 ---
    const fp2 = [
      '## 来源原话',
      '「『htmx』というより「HTML中心」の設計思想がいいと思います。」— @akai_inu · 2026-11-29 · https://x.com/akai_inu/status/2126907519528567024',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    const fp2Parsed = parseFormattedQuotes(fp2);
    assert.equal(fp2Parsed.length, 1, 'FP-2 parsed 1');
    assert.equal(fp2Parsed[0].formatError, null, 'FP-2 no formatError');
    assert.deepEqual(unverifiedQuotes(fp2, [rawDir]), [], 'FP-2 unverifiedQuotes');
    assert.deepEqual(unverifiedQuoteLinks(fp2, [rawDir]), [], 'FP-2 unverifiedQuoteLinks');
    const twoInlineSameLine = [
      '## 来源原话',
      '「we actually had an agent just kind of one shot a decently good web GPU back end」— https://www.youtube.com/watch?v=4fj9CynHK64 「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 已核实事实', '略',
    ].join('\n');
    assert.equal(unverifiedQuoteLinks(twoInlineSameLine, [rawDir])[0]?.kind, 'format_error', 'two single-line quotes on one line still rejected');

    // --- FP-3: 单行写法各种列表与编号前缀（- 、* 、1. 、1、无空格、1．、1）、(1)、（1））均通过 ---
    const fp3 = [
      '## 来源原话',
      '- 「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '* 「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '1. 「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '1、「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '2．「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '3）「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '(1) 「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '（2）「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(fp3).length, 8, 'FP-3 parses all 8 prefix variants');
    assert.deepEqual(unverifiedQuoteLinks(fp3, [rawDir]), [], 'FP-3 all pass');

    // --- FN-1: > Opinion... / > My view... 不截断「来源原话」小节，后续错配与格式错误全检出 ---
    const fn1 = [
      '## 来源原话',
      '> Opinionated frameworks are hard to maintain in large teams.',
      '— @TheReyckoAgain · 2026-11-28 · https://x.com/TheReyckoAgain/status/2126810374037287055',
      '',
      '> My view on editors changed completely after trying Zed.',
      '— @TheReyckoAgain · 2026-11-28 · https://x.com/TheReyckoAgain/status/2126810374037287055',
      '',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    const fn1Issues = unverifiedQuoteLinks(fn1, [rawDir]);
    assert.equal(parseFormattedQuotes(fn1).length, 4, 'FN-1 parses all 4 quotes');
    assert.equal(fn1Issues.filter(x => x.kind === 'mismatch').length, 1, 'FN-1 catches mismatch');
    assert.equal(fn1Issues.filter(x => x.kind === 'format_error').length, 1, 'FN-1 catches missing attr');

    // --- FN-2: 开头目录 `- 来源原话 / - 已核实事实` 与编号目录不干扰定位正文小节 ---
    const fn2 = [
      '本答复按以下结构组织：',
      '- 来源原话（核心原声）',
      '- 已核实事实（时间线与数据）',
      '- 个人看法',
      '',
      '## 一、来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 二、已核实事实', '略', '## 三、个人看法', '略',
    ].join('\n');
    const fn2Issues = unverifiedQuoteLinks(fn2, [rawDir]);
    assert.equal(fn2Issues.length, 1, 'FN-2 locates body section and catches mismatch');
    assert.equal(fn2Issues[0].kind, 'mismatch');
    assert.equal(fn2Issues[0].expected, 'https://www.youtube.com/watch?v=4fj9CynHK64');

    const fn2NumberedToc = [
      '目录：',
      '1. 来源原话',
      '2. 已核实事实',
      '3. 个人看法',
      '',
      '## 一、来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 二、已核实事实', '略',
    ].join('\n');
    assert.equal(unverifiedQuoteLinks(fn2NumberedToc, [rawDir])[0]?.kind, 'mismatch', 'FN-2 numbered TOC also locates body section');

    // --- FP-4: **来源原话** 遇 **采集覆盖与说明** 不结束小节，其下 >=12 非空字裸「…」按小节内「」规则报 format_error，且不扩进 sourceQuotes；## 一、来源原话 内 **YouTube 平台** 亦不提前结束 ---
    const fp4 = [
      '**来源原话**',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '',
      '**采集覆盖与说明**',
      '本轮重点核对了「官方文档与社区高赞评论的交叉印证」情况。',
      '',
      '**已核实事实**', '略',
      '**个人看法**', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(fp4).length, 2, 'FP-4 keeps bold quotes section open past **采集覆盖与说明** and flags bare >=12-char 「…」');
    assert.deepEqual(unverifiedQuotes(fp4, [rawDir]), [], 'FP-4 unverifiedQuotes stays empty (format_error only)');
    const fp4Issues = unverifiedQuoteLinks(fp4, [rawDir]);
    assert.equal(fp4Issues.length, 1, 'FP-4 reports 1 format_error for bare 「…」 inside section');
    assert.equal(fp4Issues[0].kind, 'format_error');
    assert.equal(fp4Issues[0].index, 2);

    const atxWithBoldSub = [
      '## 一、来源原话',
      '**YouTube 平台**',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 二、已核实事实', '略',
    ].join('\n');
    assert.equal(unverifiedQuoteLinks(atxWithBoldSub, [rawDir])[0]?.kind, 'mismatch', 'bold label inside ## section does not end ## section');

    // --- FP-5: 出处行含作者主页链接 + 原帖链接（多链接）：任一链接对上即配对通过；全部对不上仍报错配；每个链接仍各自走全文链接核对 ---
    const fp5 = [
      '## 来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— [Zed Industries](https://www.youtube.com/@ZedIndustries) · 2026-11-24 · https://www.youtube.com/watch?v=4fj9CynHK64',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(fp5, [rawDir]), [], 'FP-5 multi-link attribution passes pairing when any link matches');
    assert.deepEqual(unverifiedLinks(fp5, [rawDir]), ['https://youtube.com/@ZedIndustries'], 'FP-5 author profile link still checked independently by unverifiedLinks');
    const fp5Wrong = fp5.replace('4fj9CynHK64', 'D4w2RdU7kxc');
    const fp5WrongIssues = unverifiedQuoteLinks(fp5Wrong, [rawDir]);
    assert.equal(fp5WrongIssues.length, 1, 'FP-5 mismatches when none of the links match');
    assert.equal(fp5WrongIssues[0].kind, 'mismatch');
    assert.equal(fp5WrongIssues[0].expected, 'https://www.youtube.com/watch?v=4fj9CynHK64');
    // 当作者主页链接也存在于产物中且配对正确时，两项核对均完全通过
    const fp5Dir = path.join(dir, 'fp5-with-profile');
    mkdirSync(fp5Dir, { recursive: true });
    writeFileSync(path.join(fp5Dir, 'engine.json'), JSON.stringify({
      items_by_source: {
        youtube: [{
          item_id: '4fj9CynHK64',
          channel_url: 'https://www.youtube.com/@ZedIndustries',
          url: 'https://www.youtube.com/watch?v=4fj9CynHK64',
          body: 'we actually had an agent just kind of one shot a decently good web GPU back end',
        }],
      },
    }));
    assert.deepEqual(unverifiedQuoteLinks(fp5, [fp5Dir]), [], 'FP-5 passes pairing with channel_url present');
    assert.deepEqual(unverifiedLinks(fp5, [fp5Dir]), [], 'FP-5 passes full link check when channel_url is in products');

    // --- FN-3: HN 多段 HTML 评论（<p>/<i>/<a>/HTML实体）多段 > 配错仍被检出，配对通过 ---
    const hnMultiWrong = [
      '## 来源原话',
      "> More than users, too. SMS 2FA encourages services to omit higher security checks because it's easy to steal a phone.",
      '>',
      '> A service I use recently introduced mandatory two-step verification at https://example.org/2fa and now you can bypass it.',
      '— LoganDark · 2026-11-08 · https://news.ycombinator.com/item?id=50497196',
      '## 已核实事实', '略',
    ].join('\n');
    assert.deepEqual(unverifiedQuotes(hnMultiWrong, [rawDir]), [], 'HN HTML quote text verified');
    const hnMultiIssues = unverifiedQuoteLinks(hnMultiWrong, [rawDir]);
    assert.equal(hnMultiIssues.length, 1, 'FN-3 catches HN multi-para mismatch');
    assert.equal(hnMultiIssues[0].kind, 'mismatch');
    assert.equal(hnMultiIssues[0].expected, 'https://news.ycombinator.com/item?id=50416830');
    const hnMultiRight = hnMultiWrong.replace('50497196', '50413769');
    assert.deepEqual(unverifiedQuoteLinks(hnMultiRight, [rawDir]), [], 'HN multi-para with parent story link passes');
    const hnNestedGtWrong = [
      '## 来源原话',
      '> From their documentation:',
      '>',
      '> > It does not provide security guarantees in the presence of malicious code.',
      '— zdragnar · 2026-11-08 · https://news.ycombinator.com/item?id=50497196',
      '## 已核实事实', '略',
    ].join('\n');
    assert.equal(unverifiedQuoteLinks(hnNestedGtWrong, [rawDir])[0]?.expected, 'https://news.ycombinator.com/item?id=50415319', 'HN <p>&gt; nested blockquote mismatch caught');

    // --- FP-6: 已验收报告附评论链接、答复附主帖链接（及反向）均通过；无关链接仍报错配 ---
    const repComment = path.join(repDir, 'rep-comment.md');
    writeFileSync(repComment, [
      '## 来源原话',
      '> Finally, I have wanted to use it but felt awkward that it was inside the editors repo.',
      '— giancarlostoro · 2026-11-23 · https://news.ycombinator.com/item?id=50620391',
    ].join('\n'));
    const ansStory = [
      '## 来源原话',
      '> Finally, I have wanted to use it but felt awkward that it was inside the editors repo.',
      '— giancarlostoro · 2026-11-23 · https://news.ycombinator.com/item?id=50619103',
      '## 已核实事实', '略',
    ].join('\n');
    // 注意 50620391 在 hn-tree-50413769.json 中父帖是 50413769
    const ansRealStory = ansStory.replace('50619103', '50413769');
    assert.deepEqual(unverifiedQuoteLinks(ansRealStory, [rawDir], () => {}, { reports: [repComment] }), [], 'FP-6 report=comment answer=parent passes');
    // 反向：报告附主帖链接，答复附评论链接
    const repStory = path.join(repDir, 'rep-story.md');
    writeFileSync(repStory, [
      '## 来源原话',
      '> Finally, I have wanted to use it but felt awkward that it was inside the editors repo.',
      '— giancarlostoro · 2026-11-23 · https://news.ycombinator.com/item?id=50413769',
    ].join('\n'));
    const ansComment = ansStory.replace('50619103', '50620391');
    assert.deepEqual(unverifiedQuoteLinks(ansComment, [rawDir], () => {}, { reports: [repStory] }), [], 'FP-6 reverse report=parent answer=comment passes');
    // 错配另一条无关主帖仍被拦
    const ansWrongStory = ansStory.replace('50619103', '50497196');
    assert.equal(unverifiedQuoteLinks(ansWrongStory, [rawDir], () => {}, { reports: [repComment] })[0]?.kind, 'mismatch', 'FP-6 unrelated story still mismatches');

    // --- FN-4: > **「原文」** / > “原文” 去外层加粗和引号后参与配对，错配被拦 ---
    const fn4 = [
      '## 来源原话',
      '> **「we actually had an agent just kind of one shot a decently good web GPU back end」**',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '',
      '> **“This is a really nice extension for HTMX 4 when it comes to actually downloading content.”**',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实', '略',
    ].join('\n');
    const fn4Issues = unverifiedQuoteLinks(fn4, [rawDir]);
    assert.equal(fn4Issues.length, 2, 'FN-4 catches both bold-wrapped quoted blockquotes');
    assert.equal(fn4Issues[0].expected, 'https://www.youtube.com/watch?v=4fj9CynHK64');
    assert.equal(fn4Issues[1].expected, 'https://www.youtube.com/watch?v=-k9B7KA50aU');

    // --- FN-5: 列表前缀块引用 1. > ... / - > ... 必须核对且不合并相邻项 ---
    const fn5 = [
      '## 来源原话',
      '1. > we actually had an agent just kind of one shot a decently good web GPU back end',
      '   — Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '- > This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '2. > Completely fabricated blockquote inside a numbered list item that is nowhere in products.',
      '   — Ghost · 2026-11-24 · https://www.youtube.com/watch?v=4fj9CynHK64',
      '## 已核实事实', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(fn5).length, 3, 'FN-5 parses all 3 list-prefixed blockquotes');
    const fn5Q = unverifiedQuotes(fn5, [rawDir]);
    assert.equal(fn5Q.length, 1, 'FN-5 unverifiedQuotes catches fabricated quote');
    const fn5Issues = unverifiedQuoteLinks(fn5, [rawDir]);
    assert.equal(fn5Issues.filter(x => x.kind === 'mismatch').length, 1, 'FN-5 catches mismatch on item 1');
    assert.equal(fn5Issues.filter(x => x.kind === 'format_error').length, 1, 'FN-5 catches missing attr on item 2');

    // --- R2: Reddit 评论 ID 核对（本条 cid、父链祖先 cid、主帖 URL 通过；编造 cid 与兄弟 cid 被拦） ---
    const redditBase = (url) => [
      '## 来源原话',
      '> I like doing as much as possible in HTML and CSS, and then using Stimulus.js to add richness.',
      `— CuriousCapsicum · 2026-12-01 · ${url}`,
      '## 已核实事实', '略',
    ].join('\n');
    // 本条评论链接 -> 通过
    assert.deepEqual(unverifiedQuoteLinks(redditBase('https://www.reddit.com/r/htmx/comments/1y9b15n/comment/c2child002/'), [rawDir]), []);
    assert.deepEqual(unverifiedLinks(redditBase('https://www.reddit.com/r/htmx/comments/1y9b15n/comment/c2child002/'), [rawDir]), []);
    // 父链祖先评论链接 -> 通过
    assert.deepEqual(unverifiedQuoteLinks(redditBase('https://www.reddit.com/r/htmx/comments/1y9b15n/comment/c1parent01/'), [rawDir]), []);
    // 主帖链接（无 commentId）-> 通过（规范第 6 条）
    assert.deepEqual(unverifiedQuoteLinks(redditBase('https://www.reddit.com/r/htmx/comments/1y9b15n/htmx_thread/'), [rawDir]), []);
    // 编造评论 ID -> 配对和全文链接都拦住
    const redditFake = redditBase('https://www.reddit.com/r/htmx/comments/1y9b15n/comment/FAKE999999999/');
    assert.equal(unverifiedLinks(redditFake, [rawDir]).length, 1, 'fabricated Reddit cid caught by unverifiedLinks');
    assert.equal(unverifiedQuoteLinks(redditFake, [rawDir])[0]?.kind, 'mismatch', 'fabricated Reddit cid caught by unverifiedQuoteLinks');
    // 同帖无关兄弟评论 ID -> 配对判错配
    const redditSibling = redditBase('https://www.reddit.com/r/htmx/comments/1y9b15n/comment/c3sibling3/');
    assert.equal(unverifiedQuoteLinks(redditSibling, [rawDir])[0]?.kind, 'mismatch', 'unrelated sibling Reddit cid caught as mismatch');

    // --- R4: 12 字符下限统一去空白口径（FP-7 无误报）+ 短原话完整链接仍走全文链接核对 ---
    const fp7 = [
      '## 来源原话',
      '> Zed is fast!',
      '— @_watzon · 2026-11-29 · https://x.com/_watzon/status/2126833503988068394',
      '## 已核实事实', '略',
    ].join('\n');
    assert.deepEqual(sourceQuotes(fp7), [], '10 non-space chars skipped by sourceQuotes');
    assert.deepEqual(parseFormattedQuotes(fp7), [], '10 non-space chars skipped by parseFormattedQuotes');
    assert.deepEqual(unverifiedQuoteLinks(fp7, [rawDir]), [], 'FP-7 no false mismatch');
    const shortWithFakeUrl = [
      '## 来源原话',
      '> Zed is fast',
      '— Zed · 2026-11-24 · https://www.youtube.com/watch?v=-mQdbA58Ysk',
      '## 已核实事实', '略',
    ].join('\n');
    assert.deepEqual(unverifiedLinks(shortWithFakeUrl, [rawDir]), ['-mQdbA58Ysk'], 'short quote URL still verified by unverifiedLinks');

    // --- R1: 新采集器提取器（x-reply-trees-supplement / GraphQL quoted / youtube-collection / yt-dlp jsonl / hn stories-selected / MCP CRLF） ---
    const extDir = path.join(dir, 'ext');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(path.join(extDir, 'x-reply-trees-supplement.json'), JSON.stringify({
      threads: [
        {
          tweet_id: '2125679364209549759',
          author: 'undefinedKi',
          url: 'https://x.com/undefinedKi/status/2125679364209549759',
          root_text: 'Python is slowly dying and teams are moving hot services to Rust.',
          replies: [
            {
              id: '2126250582235349229',
              author: 'theabhimanyu',
              in_reply_to: '2125679364209549759',
              url: 'https://x.com/theabhimanyu/status/2126250582235349229',
              text: '@undefinedKi The death of Python is inevitable. People will use what they like :)',
            },
          ],
        },
        {
          tweet_id: '2126687972250828988',
          author: 'otheruser',
          url: 'https://x.com/otheruser/status/2126687972250828988',
          root_text: 'Unrelated X thread discussing browser benchmarks and compilers.',
          replies: [],
        },
      ],
    }));
    writeFileSync(path.join(extDir, 'x-graphql-quoted.json'), JSON.stringify({
      responses: [{
        body: {
          data: {
            threaded_conversation_with_injections_v2: {
              instructions: [{
                entries: [{
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          rest_id: '2127000000000000001',
                          legacy: { full_text: 'Main tweet quoting an important engineering insight below.' },
                          quoted_status_result: {
                            result: {
                              rest_id: '2127000000000000002',
                              legacy: { full_text: 'Quoted status verbatim text about zero-copy parsing in Rust.' },
                            },
                          },
                        },
                      },
                    },
                  },
                }],
              }],
            },
          },
        },
      }],
    }));
    writeFileSync(path.join(extDir, 'youtube-collection.json'), JSON.stringify({
      verified_in_window_videos: [
        { video_id: 'TvsF67C2F54', url: 'https://www.youtube.com/watch?v=TvsF67C2F54', title: 'How to Ship Millions of Lines of Agent-Written Code', description: 'Jarred Sumner explains Bun ahead-of-time compilation strategy.' },
        { video_id: 'zDw_DxM5GlI', url: 'https://www.youtube.com/watch?v=zDw_DxM5GlI', title: 'Another Runtime Comparison Video' },
      ],
      transcripts: {
        TvsF67C2F54: {
          video_id: 'TvsF67C2F54',
          url: 'https://www.youtube.com/watch?v=TvsF67C2F54',
          segments: [
            { text: 'So instead, what if we just make JavaScript faster', start: 10, duration: 2 },
            { text: 'with an ahead of time compiler inside Bun.', start: 12, duration: 3 },
          ],
        },
      },
      comments: {
        TvsF67C2F54: {
          video_id: 'TvsF67C2F54',
          url: 'https://www.youtube.com/watch?v=TvsF67C2F54',
          comments: [
            { id: 'UgyZ1', url: 'https://www.youtube.com/watch?v=TvsF67C2F54&lc=UgyZ1', text: 'What the hell are you doing is still my favorite debugging prompt.' },
          ],
        },
      },
    }));
    writeFileSync(path.join(extDir, 'youtube-video-frhijIVeiXM.raw.jsonl'), `${JSON.stringify({
      id: 'frhijIVeiXM',
      webpage_url: 'https://www.youtube.com/watch?v=frhijIVeiXM',
      channel_id: 'UC123',
      title: 'Rust vs Go: Can Bun Beat Microsoft TypeScript Compiler',
      description: 'Deep dive into Rust rewrites from yt-dlp raw jsonl output.',
    })}\n`);
    writeFileSync(path.join(extDir, 'stories-selected.json'), JSON.stringify({
      platform: 'Hacker News',
      records: [
        {
          platform: 'Hacker News',
          id: '50413769',
          hn_url: 'https://news.ycombinator.com/item?id=50413769',
          external_url: 'https://goldstein.lol/posts/deno-security/',
          title: "I'm not a fan of Deno's security model (2024)",
        },
      ],
    }));
    writeFileSync(path.join(extDir, 'mcp-crlf.json'), JSON.stringify({
      result: {
        content: [{
          text: '### Result\r\n' + JSON.stringify({
            url: 'https://www.reddit.com/r/rust/comments/1y9999a/crlf_post/',
            responses: [{
              comments: [{
                attributes: { thingid: 't1_crlf001', postid: 't3_1y9999a', permalink: '/r/rust/comments/1y9999a/comment/crlf001/' },
                body: 'MCP response wrapped with Windows CRLF line endings should still extract cleanly.',
              }],
            }],
          }) + '\r\n### Ran Playwright code\r\n...',
        }],
      },
    }));

    const extWrong = [
      '## 来源原话',
      '> @undefinedKi The death of Python is inevitable. People will use what they like :)',
      '— @theabhimanyu · https://x.com/otheruser/status/2126687972250828988',
      '> Quoted status verbatim text about zero-copy parsing in Rust.',
      '— @other · https://x.com/otheruser/status/2126687972250828988',
      '> So instead, what if we just make JavaScript faster with an ahead of time compiler inside Bun.',
      '— Channel · https://www.youtube.com/watch?v=zDw_DxM5GlI',
      '> What the hell are you doing is still my favorite debugging prompt.',
      '— Commenter · https://www.youtube.com/watch?v=zDw_DxM5GlI',
      '> Deep dive into Rust rewrites from yt-dlp raw jsonl output.',
      '— Channel · https://www.youtube.com/watch?v=zDw_DxM5GlI',
      "> I'm not a fan of Deno's security model (2024)",
      '— HN · https://www.youtube.com/watch?v=zDw_DxM5GlI',
      '> MCP response wrapped with Windows CRLF line endings should still extract cleanly.',
      '— Reddit · https://www.youtube.com/watch?v=zDw_DxM5GlI',
      '## 已核实事实', '略',
    ].join('\n');
    const extIssues = unverifiedQuoteLinks(extWrong, [extDir]);
    assert.equal(extIssues.length, 7, `all 7 new extractor sources catch mismatches: ${JSON.stringify(extIssues)}`);
    assert.equal(extIssues[0].expected, 'https://x.com/theabhimanyu/status/2126250582235349229');
    assert.equal(extIssues[1].expected, 'https://x.com/i/status/2127000000000000002');
    assert.equal(extIssues[2].expected, 'https://www.youtube.com/watch?v=TvsF67C2F54');
    assert.equal(extIssues[3].expected, 'https://www.youtube.com/watch?v=TvsF67C2F54&lc=UgyZ1');
    assert.equal(extIssues[4].expected, 'https://www.youtube.com/watch?v=frhijIVeiXM');
    assert.equal(extIssues[5].expected, 'https://news.ycombinator.com/item?id=50413769');
    assert.equal(extIssues[6].expected, 'https://www.reddit.com/r/rust/comments/1y9999a/comment/crlf001/');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fixed-format review5 & verify228d: unified matchResearchHeading, multi-link FP-5, bold attr/translation, unmatched 」—, Reddit slug/t1_ URLs, and deep/hidden readQuoteSources', () => {
  const {
    matchResearchHeading,
    missingResearchHeadings,
    sourceQuotes,
    parseFormattedQuotes,
    readQuoteSources,
    unverifiedQuotes,
    unverifiedLinks,
    unverifiedQuoteLinks,
  } = researchMod;
  assert.equal(typeof matchResearchHeading, 'function', 'matchResearchHeading must be exported');

  // --- 1. matchResearchHeading 剥装饰后整行全等规则（三处共用同一口径） ---
  assert.equal(matchResearchHeading('## **来源原话**'), 'quotes', 'R5-HEAD-1a');
  assert.equal(matchResearchHeading('1. **来源原话**'), 'quotes', 'R5-HEAD-1b');
  assert.equal(matchResearchHeading('**来源原话**（摘自报告）'), 'quotes', 'R5-HEAD-7');
  assert.equal(matchResearchHeading('（一）来源原话：'), 'quotes');
  assert.equal(matchResearchHeading('1. **已核实事实**'), 'facts', 'R5-HEAD-2');
  assert.equal(matchResearchHeading('## Source quotes (verbatim)'), 'quotes');
  assert.equal(matchResearchHeading('### Quotes from sources:'), 'quotes');
  assert.equal(matchResearchHeading('[Verified facts]'), 'facts');
  assert.equal(matchResearchHeading('【个人看法】（推断）：'), 'opinion');
  assert.ok(!matchResearchHeading('**YouTube**'), 'R5-HEAD-3a bold subheading is not a section heading');
  assert.ok(!matchResearchHeading('**以下为 Zed 视频原话：**'), 'R5-HEAD-3b bold lead-in is not a section heading');
  assert.ok(!matchResearchHeading('### Opinion on Zed'), 'R5-HEAD-5 non-exact ATX heading is not opinion');
  assert.ok(!matchResearchHeading('> Opinion is split on whether Zed is ready.'), 'R5-HEAD-8 blockquote is never a heading');
  assert.ok(!matchResearchHeading('> 【已核实事实】'), 'blockquote with bracketed heading is never a heading');
  assert.ok(!matchResearchHeading('1. > 来源原话'), 'list-prefixed blockquote is never a heading');
  assert.ok(!matchResearchHeading('个人看法：本节是推断'), 'heading followed by body prose is not a heading');
  assert.ok(!matchResearchHeading('[来源原话](https://example.com)'), 'markdown link is not a heading');

  // R5-HEAD-8：> Opinion... 不得通过 missingResearchHeadings
  const head8 = [
    '## 来源原话',
    '> Opinion is split on whether Zed is ready for daily use.',
    '— @u · https://x.com/u/status/1',
    '## 已核实事实',
    '略',
  ].join('\n');
  assert.deepEqual(missingResearchHeadings(head8), ['个人看法'], 'R5-HEAD-8 blockquote Opinion must not satisfy missingResearchHeadings');

  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-r5-'));
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    const rawDir = path.join(dir, 'raw');
    const repDir = path.join(dir, 'rep');
    mkdirSync(rawDir, { recursive: true });
    mkdirSync(repDir, { recursive: true });

    writeFileSync(path.join(rawDir, 'engine.json'), JSON.stringify({
      items_by_source: {
        youtube: [
          {
            item_id: '4fj9CynHK64',
            url: 'https://www.youtube.com/watch?v=4fj9CynHK64',
            body: 'we actually had an agent just kind of one shot a decently good web GPU back end',
          },
          {
            item_id: 'D4w2RdU7kxc',
            url: 'https://www.youtube.com/watch?v=D4w2RdU7kxc',
            body: 'Another unrelated Zed video about fast editing.',
          },
          {
            item_id: '-k9B7KA50aU',
            url: 'https://www.youtube.com/watch?v=-k9B7KA50aU',
            body: 'This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
          },
        ],
        x: [
          {
            item_id: '2126907519528567024',
            url: 'https://x.com/akai_inu/status/2126907519528567024',
            body: 'First part」— and the rest of this tweet is very important to verify',
          },
          {
            item_id: '2126999999999999999',
            url: 'https://x.com/other/status/2126999999999999999',
            body: 'Some completely different X post for mismatch testing.',
          },
        ],
      },
    }));
    writeFileSync(path.join(rawDir, 'merged-1y9b15n.json'), JSON.stringify({
      platform: 'Reddit',
      root_id: 't3_1y9b15n',
      records: [
        {
          platform: 'Reddit',
          id: '19tg1pe3njjpf',
          fullname: 't1_19tg1pe3njjpf',
          parent_id: 't3_1y9b15n',
          url: 'https://www.reddit.com/r/htmx/comments/1y9b15n/comment/19tg1pe3njjpf/',
          text: 'HTMX 4 makes menus and dialogs much simpler without pulling in a framework.',
        },
      ],
    }));

    // R5-HEAD-1a / 1b / 7：## **来源原话**、1. **来源原话**、**来源原话**（摘自报告）均正确定位小节并检出错配
    for (const [label, heading] of [
      ['R5-HEAD-1a', '## **来源原话**'],
      ['R5-HEAD-1b', '1. **来源原话**'],
      ['R5-HEAD-7', '**来源原话**（摘自报告）'],
    ]) {
      const ans = [
        heading,
        '> we actually had an agent just kind of one shot a decently good web GPU back end',
        '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
        '## 已核实事实', '略', '## 个人看法', '略',
      ].join('\n');
      assert.deepEqual(missingResearchHeadings(ans), [], `${label} missingResearchHeadings`);
      assert.equal(unverifiedQuoteLinks(ans, [rawDir])[0]?.kind, 'mismatch', `${label} catches mismatch`);
    }

    // R5-HEAD-2：1. **已核实事实** 正确结束来源原话小节，其后正文里的「…」不误判
    const head2 = [
      '## 来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '',
      '1. **已核实事实**',
      '本轮综合了「官方文档和核心开发者公开说明」中的时间线与数据。',
      '2. **个人看法**', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(head2).length, 1, 'R5-HEAD-2 ends quotes at 1. **已核实事实**');
    assert.deepEqual(unverifiedQuotes(head2, [rawDir]), [], 'R5-HEAD-2 unverifiedQuotes');
    assert.deepEqual(unverifiedQuoteLinks(head2, [rawDir]), [], 'R5-HEAD-2 unverifiedQuoteLinks');

    // R5-HEAD-3a / 3b / 5：小节内的 **YouTube**、**以下为 Zed 视频原话：**、### Opinion on Zed 均不提前结束小节
    for (const [label, startHeading, subHeading, endHeading] of [
      ['R5-HEAD-3a', '**来源原话**', '**YouTube**', '**已核实事实**'],
      ['R5-HEAD-3b', '一、来源原话', '**以下为 Zed 视频原话：**', '二、已核实事实'],
      ['R5-HEAD-5', '## 来源原话', '### Opinion on Zed', '## 已核实事实'],
    ]) {
      const ans = [
        startHeading,
        subHeading,
        '> we actually had an agent just kind of one shot a decently good web GPU back end',
        '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
        endHeading, '略', '## 个人看法', '略',
      ].join('\n');
      assert.equal(unverifiedQuoteLinks(ans, [rawDir])[0]?.kind, 'mismatch', `${label} does not end quotes section early`);
    }

    // R5-HEAD-4：目录项带短「综述报告」且正文另有 ## 一、来源原话 -> 多段 quotes 小节全部检查，正文错配被检出
    const head4 = [
      '目录：',
      '1. 来源原话',
      '说明：摘自「综述报告」',
      '2. 已核实事实',
      '3. 个人看法',
      '',
      '## 一、来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 二、已核实事实', '略',
    ].join('\n');
    assert.equal(unverifiedQuoteLinks(head4, [rawDir])[0]?.kind, 'mismatch', 'R5-HEAD-4 checks every quotes section including body');

    // R5-INLINE-4：剥掉加粗/斜体后识别译文行（（**译**：……））和出处行（**来源**：、**Source:**）
    const boldTransAndAttr = [
      '## 来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '**来源**：BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '（**译**：他评价这个「面向 HTMX 4 的文件下载扩展功能」在实践中非常顺手。）',
      '',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '**Source:** Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=4fj9CynHK64',
      '（*译文*：他们用「代理一次性写出 WebGPU 后端」的方式完成了原型。）',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(boldTransAndAttr).length, 2, 'R5-INLINE-4 parses both bold-attr blockquotes and skips bold/italic translations');
    assert.deepEqual(unverifiedQuotes(boldTransAndAttr, [rawDir]), [], 'R5-INLINE-4 unverifiedQuotes');
    assert.deepEqual(unverifiedQuoteLinks(boldTransAndAttr, [rawDir]), [], 'R5-INLINE-4 unverifiedQuoteLinks');

    // 多链接报告 + 答复配对（报告保留出处行内所有链接，答复照抄任一均通过；无关链接仍报错配）
    const repMulti = path.join(repDir, 'rep-multi.md');
    writeFileSync(repMulti, [
      '## 来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— [Zed Industries](https://www.youtube.com/@ZedIndustries) · 2026-11-24 · https://www.youtube.com/watch?v=4fj9CynHK64',
    ].join('\n'));
    const ansMultiGood = [
      '## 来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— [Zed Industries](https://www.youtube.com/@ZedIndustries) · 2026-11-24 · https://www.youtube.com/watch?v=4fj9CynHK64',
      '## 已核实事实', '略',
    ].join('\n');
    const ansMultiBadVid = [
      '## 来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实', '略',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(ansMultiGood, [rawDir], () => {}, { reports: [repMulti] }), [], 'multi-link report+answer match passes');
    assert.equal(unverifiedQuoteLinks(ansMultiBadVid, [rawDir], () => {}, { reports: [repMulti] })[0]?.kind, 'mismatch', 'unrelated video URL still mismatches');

    // R5-INLINE-2：单行写法原话内部出现不成对的 」 紧跟 —，以最后一个「」+出处分隔符」为准
    const inline2Wrong = [
      '## 来源原话',
      '「First part」— and the rest of this tweet is very important to verify」— @akai_inu · 2026-12-01 · https://x.com/other/status/2126999999999999999',
      '## 已核实事实', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(inline2Wrong).length, 1, 'R5-INLINE-2 parses full quote');
    assert.deepEqual(unverifiedQuotes(inline2Wrong, [rawDir]), [], 'R5-INLINE-2 verbatim quote verified');
    const inline2Issues = unverifiedQuoteLinks(inline2Wrong, [rawDir]);
    assert.equal(inline2Issues.length, 1, 'R5-INLINE-2 catches mismatch');
    assert.equal(inline2Issues[0].kind, 'mismatch');
    assert.equal(inline2Issues[0].expected, 'https://x.com/akai_inu/status/2126907519528567024');
    const inline2Right = inline2Wrong.replace('other/status/2126999999999999999', 'akai_inu/status/2126907519528567024');
    assert.deepEqual(unverifiedQuoteLinks(inline2Right, [rawDir]), [], 'R5-INLINE-2 right link passes');

    // R5-RED-2c / R5-RED-2d：Reddit 非标准 URL（带 slug 的 /comment/<cid>/ 与带 t1_ 前缀的 /comment/t1_<cid>/）
    const redditQ = (url) => [
      '## 来源原话',
      '> HTMX 4 makes menus and dialogs much simpler without pulling in a framework.',
      `— u/test · 2026-12-01 · ${url}`,
      '## 已核实事实', '略',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(redditQ('https://www.reddit.com/r/htmx/comments/1y9b15n/menus_dialogs/comment/19tg1pe3njjpf/'), [rawDir]), [], 'R5-RED-2c slug before /comment/<cid>/ passes');
    assert.deepEqual(unverifiedQuoteLinks(redditQ('https://www.reddit.com/r/htmx/comments/1y9b15n/comment/t1_19tg1pe3njjpf/'), [rawDir]), [], 'R5-RED-2d real t1_<cid> passes');
    const redFakeT1 = redditQ('https://www.reddit.com/r/htmx/comments/1y9b15n/comment/t1_FAKE999999/');
    assert.equal(unverifiedLinks(redFakeT1, [rawDir]).length, 1, 'R5-RED-2d fabricated t1_<cid> caught by unverifiedLinks');
    assert.equal(unverifiedQuoteLinks(redFakeT1, [rawDir])[0]?.kind, 'mismatch', 'R5-RED-2d fabricated t1_<cid> caught by unverifiedQuoteLinks');

    // R5-IDX-3：readQuoteSources 显式 files 位于 dirs 下深度 > 4 或 .work 隐藏目录时不得被前缀过滤丢弃
    const deepDir = path.join(rawDir, 'a', 'b', 'c', 'd', 'e');
    const hiddenDir = path.join(rawDir, '.work');
    mkdirSync(deepDir, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });
    const deepFile = path.join(deepDir, 'deep.md');
    const hiddenFile = path.join(hiddenDir, 'hidden.md');
    writeFileSync(deepFile, 'Deeply nested quote at depth five that must still be read via explicit files.');
    writeFileSync(hiddenFile, 'Hidden work directory quote that must still be read via explicit files.');
    const srcDeep = readQuoteSources([rawDir], { files: [deepFile, hiddenFile] });
    assert.ok(srcDeep.files.some(f => f.file.toLowerCase() === deepFile.toLowerCase()), 'R5-IDX-3 depth-5 explicit file read');
    assert.ok(srcDeep.files.some(f => f.file.toLowerCase() === hiddenFile.toLowerCase()), 'R5-IDX-3 hidden .work explicit file read');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fixed-format review6: structural headings with subtitles, section end on any same/higher heading, same-line multi-quote handling, full report multilink retention, and dedupeQuoteDirs', async (t) => {
  const {
    matchResearchHeading,
    missingResearchHeadings,
    parseFormattedQuotes,
    dedupeQuoteDirs,
    isWalkedByDirs,
    readQuoteSources,
    unverifiedQuotes,
    unverifiedLinks,
    unverifiedQuoteLinks,
  } = researchMod;

  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-research-r6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
  const rawDir = path.join(dir, 'raw');
  const repDir = path.join(dir, 'rep');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(repDir, { recursive: true });

  writeFileSync(path.join(rawDir, 'engine.json'), JSON.stringify({
    items_by_source: {
      youtube: [
        {
          item_id: '4fj9CynHK64',
          url: 'https://www.youtube.com/watch?v=4fj9CynHK64',
          title: 'Zed AI',
          body: 'we actually had an agent just kind of one shot a decently good web GPU back end',
        },
        {
          item_id: 'D4w2RdU7kxc',
          url: 'https://www.youtube.com/watch?v=D4w2RdU7kxc',
          title: 'Other Zed video',
          body: 'completely unrelated video content about something else entirely here',
        },
        {
          item_id: '-k9B7KA50aU',
          url: 'https://www.youtube.com/watch?v=-k9B7KA50aU',
          title: 'HTMX 4',
          body: 'This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
        },
      ],
      web: [
        {
          url: 'https://dev.to/guang/zed-review',
          title: 'Zed Review',
          snippet: 'Zed promised to be the fastest code editor ever built and in 2026 it largely delivers on that.',
        },
      ],
    },
  }));

  await t.test('R6-HEAD-1a..1e & R6-HEAD-3: structural headings with subtitles, reject list/table/prose', () => {
    assert.equal(matchResearchHeading('## 来源原话（5 条）'), 'quotes');
    assert.equal(matchResearchHeading('## 来源原话（共 5 条）：'), 'quotes');
    assert.equal(matchResearchHeading('## 来源原话与链接'), 'quotes', 'R6-HEAD-1b');
    assert.equal(matchResearchHeading('## 一、来源原话：YouTube 与 Reddit'), 'quotes', 'R6-HEAD-1a');
    assert.equal(matchResearchHeading('## 二、已核实事实：近 30 天社区动态'), 'facts', 'R6-HEAD-1e');
    assert.equal(matchResearchHeading('## 三、个人看法：我的判断与建议'), 'opinion', 'R6-HEAD-1c');
    assert.equal(matchResearchHeading('## 三、个人看法与建议'), 'opinion');
    assert.equal(matchResearchHeading('## 一、来源原话 — 按平台整理'), 'quotes');
    assert.equal(matchResearchHeading('## Source quotes (5 items)'), 'quotes');
    assert.equal(matchResearchHeading('## Source quotes: YouTube & Reddit'), 'quotes');
    assert.equal(matchResearchHeading('## Verified facts & timeline'), 'facts');
    assert.equal(matchResearchHeading('## Personal opinion: Zed vs VS Code'), 'opinion');
    assert.equal(matchResearchHeading('## 来源原话（按平台（YouTube / Reddit））'), 'quotes');
    assert.equal(matchResearchHeading('***来源原话***'), 'quotes');
    assert.ok(!matchResearchHeading('- 来源原话'), 'bullet list TOC is never a heading');
    assert.ok(!matchResearchHeading('- **来源原话**'), 'bold bullet list item is never a heading');
    assert.ok(!matchResearchHeading('* 个人看法'), 'asterisk list item is never a heading');
    assert.ok(!matchResearchHeading('- Opinion:'), 'R6-HEAD-3 bullet Opinion is never a heading');
    assert.ok(!matchResearchHeading('| 来源原话 | 说明 |'), 'table row is never a heading');
    assert.ok(!matchResearchHeading('来源原话：见下文'), 'unmarked prose starting with keyword is not a heading');
    assert.ok(!matchResearchHeading('个人看法：本节是推断'), 'unmarked prose is not a heading');
    assert.ok(!matchResearchHeading('## 本节摘录来源原话'), 'keyword not at start is not a research heading');
    assert.ok(!matchResearchHeading('### Opinion on Zed'), 'English Opinion on ... is not opinion heading');
    assert.deepEqual(
      missingResearchHeadings('目录：\n- 来源原话\n- 已核实事实\n- 个人看法\n正文没有真正的标题。'),
      ['来源原话', '已核实事实', '个人看法'],
      'bullet TOC alone cannot fool missingResearchHeadings',
    );

    const head1a = [
      '## 一、来源原话：YouTube 与 Reddit',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 二、已核实事实', '略', '## 三、个人看法', '略',
    ].join('\n');
    assert.deepEqual(missingResearchHeadings(head1a), [], 'R6-HEAD-1a missingResearchHeadings');
    assert.deepEqual(unverifiedQuoteLinks(head1a, [rawDir]), [], 'R6-HEAD-1a passes');

    const head1b = [
      '## 来源原话与链接',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.deepEqual(missingResearchHeadings(head1b), [], 'R6-HEAD-1b missingResearchHeadings');
    assert.deepEqual(unverifiedQuoteLinks(head1b, [rawDir]), [], 'R6-HEAD-1b passes');

    const head1c = [
      '## 一、来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 二、已核实事实', '略', '## 三、个人看法：判断与建议', '略',
    ].join('\n');
    assert.deepEqual(missingResearchHeadings(head1c), [], 'R6-HEAD-1c missingResearchHeadings');

    const head1d = [
      '目录：',
      '- 来源原话',
      '- 已核实事实',
      '- 个人看法',
      '',
      '## 一、来源原话：YouTube 与 Reddit',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '',
      '> Completely fabricated quote that does not exist anywhere in products.',
      '',
      '## 二、已核实事实', '略', '## 三、个人看法', '略',
    ].join('\n');
    assert.deepEqual(missingResearchHeadings(head1d), [], 'R6-HEAD-1d real headings recognized');
    assert.equal(unverifiedQuotes(head1d, [rawDir]).length, 1, 'R6-HEAD-1d catches fabricated quote');
    const head1dIssues = unverifiedQuoteLinks(head1d, [rawDir]);
    assert.equal(head1dIssues.filter(x => x.kind === 'mismatch').length, 1, 'R6-HEAD-1d catches mismatch');
    assert.equal(head1dIssues.filter(x => x.kind === 'format_error').length, 1, 'R6-HEAD-1d catches missing attr');

    const head1e = [
      '## 一、来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '',
      '## 二、已核实事实：关键时间线',
      '本轮汇总确认了「社区对客户端状态管理方案的主流共识」这一事实。',
      '',
      '## 三、个人看法', '略',
    ].join('\n');
    assert.deepEqual(missingResearchHeadings(head1e), [], 'R6-HEAD-1e missingResearchHeadings');
    assert.deepEqual(unverifiedQuotes(head1e, [rawDir]), [], 'R6-HEAD-1e does not swallow facts prose');
    assert.deepEqual(unverifiedQuoteLinks(head1e, [rawDir]), [], 'R6-HEAD-1e passes');

    const head3 = [
      '## 一、来源原话',
      '- Opinion:',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— Zed Industries · 2026-11-24 · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '',
      '> Fabricated quote after bullet Opinion label should be caught.',
      '## 二、已核实事实', '略', '## 三、个人看法', '略',
    ].join('\n');
    assert.equal(unverifiedQuotes(head3, [rawDir]).length, 1, 'R6-HEAD-3 catches fabricated quote after - Opinion:');
    assert.equal(unverifiedQuoteLinks(head3, [rawDir]).filter(x => x.kind === 'mismatch').length, 1, 'R6-HEAD-3 catches mismatch after - Opinion:');
  });

  await t.test('R6-HEAD-2a (FP-4) & R6-HEAD-2b: quotes section ends on any same/higher heading', () => {
    const head2a = [
      '**来源原话**',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '',
      '**采集覆盖与说明**',
      '本轮重点核对了「官方文档与社区高赞评论的交叉印证」情况。',
      '',
      '**已核实事实**', '略', '**个人看法**', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(head2a).length, 2, 'R6-HEAD-2a (FP-4) keeps bold quotes section open past **采集覆盖与说明** and flags bare >=12-char 「…」');
    assert.deepEqual(unverifiedQuotes(head2a, [rawDir]), [], 'R6-HEAD-2a unverifiedQuotes stays empty');
    const head2aIssues = unverifiedQuoteLinks(head2a, [rawDir]);
    assert.equal(head2aIssues.length, 1, 'R6-HEAD-2a reports 1 format_error');
    assert.equal(head2aIssues[0].kind, 'format_error');
    assert.equal(head2aIssues[0].index, 2);

    const head2b = [
      '## 一、已核实事实', '略',
      '## 二、个人看法', '略',
      '## 三、来源原话',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '',
      '## 四、采集情况与缺口',
      '本轮重点核对了「官方文档与社区高赞评论的交叉印证」情况。',
    ].join('\n');
    assert.equal(parseFormattedQuotes(head2b).length, 1, 'R6-HEAD-2b ends at ## 四、采集情况与缺口');
    assert.deepEqual(unverifiedQuotes(head2b, [rawDir]), [], 'R6-HEAD-2b unverifiedQuotes');
    assert.deepEqual(unverifiedQuoteLinks(head2b, [rawDir]), [], 'R6-HEAD-2b unverifiedQuoteLinks');
  });

  await t.test('R6-INLINE-1a/1b/2a/2b: same-line multi-quote checks extraInline first, pairs/verifies 2nd quote, restores format_error', () => {
    const inline1a = [
      '## 来源原话',
      '「Short」— A · https://www.youtube.com/watch?v=4fj9CynHK64；「we actually had an agent just kind of one shot a decently good web GPU back end」— Zed · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    const inline1aIssues = unverifiedQuoteLinks(inline1a, [rawDir]);
    assert.ok(inline1aIssues.some(x => x.kind === 'format_error'), 'R6-INLINE-1a reports format_error');
    assert.ok(inline1aIssues.some(x => x.kind === 'mismatch' && x.expected === 'https://www.youtube.com/watch?v=4fj9CynHK64'), 'R6-INLINE-1a pairs second quote and catches mismatch');

    const inline1b = [
      '## 来源原话',
      '「Short」— A · https://www.youtube.com/watch?v=4fj9CynHK64；「This is a 100 percent fabricated quote that never existed in any file」— Fake · https://www.youtube.com/watch?v=D4w2RdU7kxc',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.equal(unverifiedQuotes(inline1b, [rawDir]).length, 1, 'R6-INLINE-1b catches fabricated second quote in sourceQuotes');
    assert.ok(unverifiedQuoteLinks(inline1b, [rawDir]).some(x => x.kind === 'format_error'), 'R6-INLINE-1b reports format_error');

    const inline2a = [
      '## 来源原话',
      '「we actually had an agent just kind of one shot a decently good web GPU back end」— Zed · 视频 4fj9CynHK64；「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.deepEqual(unverifiedQuotes(inline2a, [rawDir]), [], 'R6-INLINE-2a splits both quotes cleanly without dirty merge');
    assert.ok(unverifiedQuoteLinks(inline2a, [rawDir]).some(x => x.kind === 'format_error'), 'R6-INLINE-2a reports format_error when first quote lacks https://');

    const inline2b = [
      '## 来源原话',
      '「we actually had an agent just kind of one shot a decently good web GPU back end」和「This is a really nice extension for HTMX 4 when it comes to actually downloading content.」— BugBytes · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.deepEqual(unverifiedQuotes(inline2b, [rawDir]), [], 'R6-INLINE-2b extracts both quotes cleanly');
    assert.ok(unverifiedQuoteLinks(inline2b, [rawDir]).some(x => x.kind === 'format_error'), 'R6-INLINE-2b reports format_error for shared attribution');
  });

  await t.test('R6-MULTILINK-2 & R6-MULTILINK-1: getReportQuotes keeps all links including kind:url, fabricated links still caught', () => {
    const webRep = path.join(repDir, 'web-plus-hn-report.md');
    writeFileSync(webRep, [
      '## 来源原话',
      '> Zed promised to be the fastest code editor ever built and in 2026 it largely delivers on that.',
      '— dev.to · https://dev.to/guang/zed-review（HN 讨论见 https://news.ycombinator.com/item?id=50619103）',
    ].join('\n'));
    const ansWeb = [
      '## 来源原话',
      '> Zed promised to be the fastest code editor ever built and in 2026 it largely delivers on that.',
      '— dev.to · https://dev.to/guang/zed-review',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    const ansHn = ansWeb.replace('https://dev.to/guang/zed-review', 'https://news.ycombinator.com/item?id=50619103');
    const ansWrong = ansWeb.replace('https://dev.to/guang/zed-review', 'https://www.youtube.com/watch?v=D4w2RdU7kxc');
    assert.deepEqual(unverifiedQuoteLinks(ansWeb, [rawDir], () => {}, { reports: [webRep] }), [], 'R6-MULTILINK-2 web URL in report passes');
    assert.deepEqual(unverifiedQuoteLinks(ansHn, [rawDir], () => {}, { reports: [webRep] }), [], 'R6-MULTILINK-2 HN URL in report passes');
    assert.equal(unverifiedQuoteLinks(ansWrong, [rawDir], () => {}, { reports: [webRep] })[0]?.kind, 'mismatch', 'R6-MULTILINK-2 unrelated URL mismatches');

    const multiFake = [
      '## 来源原话',
      '> we actually had an agent just kind of one shot a decently good web GPU back end',
      '— [FakeYT](https://www.youtube.com/watch?v=-mQdbA58Ysk) · [FakeWeb](https://fake.example.com/nope) · https://www.youtube.com/watch?v=4fj9CynHK64',
      '## 已核实事实', '略', '## 个人看法', '略',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(multiFake, [rawDir]), [], 'R6-MULTILINK-1 pairing passes when one link matches');
    assert.deepEqual(unverifiedLinks(multiFake, [rawDir]), ['-mQdbA58Ysk', 'https://fake.example.com/nope'], 'R6-MULTILINK-1 fabricated links still caught by unverifiedLinks');
  });

  await t.test('R6-INDEX-1a: dedupeQuoteDirs keeps deep and hidden subdirs aligned with readQuoteSources', () => {
    assert.equal(typeof dedupeQuoteDirs, 'function', 'dedupeQuoteDirs must be exported');
    const parentData = path.join(dir, 'parent-data');
    const deepSub = path.join(parentData, 'a', 'b', 'c', 'd');
    const depth5Dir = path.join(deepSub, 'e');
    const hiddenSub = path.join(parentData, '.work');
    mkdirSync(depth5Dir, { recursive: true });
    mkdirSync(hiddenSub, { recursive: true });
    const deepFile = path.join(depth5Dir, 'deep-summary.md');
    const hiddenFile = path.join(hiddenSub, 'hidden-summary.md');
    writeFileSync(path.join(parentData, 'shallow.txt'), 'placeholder');
    writeFileSync(deepFile, 'Deep child dir quote that must not vanish when parent dir is also in dirs.');
    writeFileSync(hiddenFile, 'Hidden child dir quote that must not vanish when parent dir is also in dirs.');
    const mixedDirs = [parentData, deepSub, hiddenSub];
    const deduped = dedupeQuoteDirs(mixedDirs);
    assert.equal(isWalkedByDirs(deepFile, deduped), true, 'R6-INDEX-1a deepFile walked via deduped dirs');
    assert.equal(isWalkedByDirs(hiddenFile, deduped), true, 'R6-INDEX-1a hiddenFile walked via deduped dirs');
    const srcMixed = readQuoteSources(mixedDirs, { files: [] });
    assert.equal(srcMixed.skipped.length, 0, 'R6-INDEX-1a zero skipped');
    assert.ok(srcMixed.files.some(f => f.file.toLowerCase() === deepFile.toLowerCase()), 'R6-INDEX-1a deepFile read by readQuoteSources');
    assert.ok(srcMixed.files.some(f => f.file.toLowerCase() === hiddenFile.toLowerCase()), 'R6-INDEX-1a hiddenFile read by readQuoteSources');
  });
});

const QUOTE_REGRESSIONS_FIXTURE = new URL('./test/fixtures/quote-regressions.json', import.meta.url);
const QUOTE_REGRESSIONS_SHA256 = 'b6bcb6553b89723a026789141fa0e434a5c79cdd44826908fd87890a0e3086ea';

test('frozen historical quote regressions guard: SHA-256 matches pinned fixture', () => {
  const raw = readFileSync(QUOTE_REGRESSIONS_FIXTURE);
  const actual = createHash('sha256').update(raw).digest('hex');
  assert.equal(actual, QUOTE_REGRESSIONS_SHA256, 'test/fixtures/quote-regressions.json was modified; frozen historical regressions must not be altered');
});

test('frozen historical quote regressions (review228r3..r6, verify228e, verify228f): full-text checking, tightened headings, section boundaries, and narrowed format errors', async (t) => {
  const {
    matchResearchHeading,
    missingResearchHeadings,
    parseFormattedQuotes,
    readQuoteSources,
    unverifiedQuotes,
    unverifiedLinks,
    unverifiedQuoteLinks,
  } = researchMod;
  const fixture = JSON.parse(readFileSync(QUOTE_REGRESSIONS_FIXTURE, 'utf8'));

  await t.test('headingCases: matchResearchHeading matches every frozen historical heading expectation', () => {
    for (const c of fixture.headingCases) {
      const actual = matchResearchHeading(c.line) ?? null;
      assert.equal(actual, c.expected, `${c.id} (${c.source}): ${JSON.stringify(c.line)}`);
    }
  });

  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-frozen-regressions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (!/^[A-Za-z]:[\\/]/.test(dir)) return;

  const rawDir = path.join(dir, 'raw');
  const repDir = path.join(dir, 'reports');
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(repDir, { recursive: true });
  for (const [name, content] of Object.entries(fixture.products)) {
    writeFileSync(path.join(rawDir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  const reportPaths = {};
  for (const [name, content] of Object.entries(fixture.reports)) {
    const full = path.join(repDir, name);
    writeFileSync(full, content);
    reportPaths[name] = full;
  }
  const baseSources = readQuoteSources([rawDir]);

  for (const c of fixture.answerCases) {
    await t.test(`${c.id} (${c.source})`, () => {
      const reports = (c.reports ?? []).map(r => reportPaths[r]);
      const sources = reports.length ? readQuoteSources([rawDir], { files: reports }) : baseSources;
      const opts = reports.length ? { sources, reports, files: reports } : { sources };
      const exp = c.expect;
      if (exp.missingHeadings !== undefined) {
        assert.deepEqual(missingResearchHeadings(c.answer), exp.missingHeadings, `${c.id} missingResearchHeadings`);
      }
      if (exp.parsed !== undefined) {
        assert.equal(parseFormattedQuotes(c.answer).length, exp.parsed, `${c.id} parseFormattedQuotes.length`);
      }
      const uql = unverifiedQuoteLinks(c.answer, [rawDir], () => {}, opts);
      if (exp.formatErrors !== undefined) {
        assert.equal(uql.filter(x => x.kind === 'format_error').length, exp.formatErrors, `${c.id} format_error count: ${JSON.stringify(uql)}`);
      }
      if (exp.mismatches !== undefined) {
        assert.equal(uql.filter(x => x.kind === 'mismatch').length, exp.mismatches, `${c.id} mismatch count: ${JSON.stringify(uql)}`);
      }
      if (exp.unverifiedQuotes !== undefined) {
        const uq = unverifiedQuotes(c.answer, [rawDir], () => {}, opts);
        assert.equal(uq.length, exp.unverifiedQuotes, `${c.id} unverifiedQuotes count: ${JSON.stringify(uq)}`);
      }
      if (exp.unverifiedLinks !== undefined) {
        const ul = unverifiedLinks(c.answer, [rawDir], () => {}, opts);
        assert.equal(ul.length, exp.unverifiedLinks, `${c.id} unverifiedLinks count: ${JSON.stringify(ul)}`);
      }
    });
  }
});

test('in-section bare corner quotes >=12 non-space chars report format_error regardless of links, while <12 chars and out-of-section bare quotes pass', () => {
  const {
    parseFormattedQuotes,
    sourceQuotes,
    unverifiedQuotes,
    unverifiedQuoteLinks,
  } = researchMod;
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-section-corner-rule-'));
  try {
    if (!/^[A-Za-z]:[\\/]/.test(dir)) return;
    writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({
      items_by_source: {
        youtube: [
          {
            item_id: '-k9B7KA50aU',
            url: 'https://www.youtube.com/watch?v=-k9B7KA50aU',
            title: 'HTMX 4',
            body: 'This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
          },
        ],
      },
    }));

    // 1. e2e11 句式：「来源原话」小节内不含 http 链接的中文转述「…」均报 format_error，且不扩进 sourceQuotes
    const e2e11Like = [
      '## 一、来源原话',
      '这 30 天的主线很清楚：Cloudflare 用现金收购了 Deno，围绕这件事分成两种声音——有人说「Node 兼容动手太晚，所以输了」，也有人认为「权限模型方向没错，只是没跑成市场」。',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 二、已核实事实', '略', '## 三、个人看法', '略',
    ].join('\n');
    const e2e11Issues = unverifiedQuoteLinks(e2e11Like, [dir]);
    assert.equal(e2e11Issues.filter(x => x.kind === 'format_error').length, 2, `e2e11-like bare corner quotes must report 2 format_errors: ${JSON.stringify(e2e11Issues)}`);
    assert.deepEqual(unverifiedQuotes(e2e11Like, [dir]), [], 'e2e11-like bare corner quotes do not extend sourceQuotes');

    // 2. e2e7 句式：「来源原话」小节内“有人统计「…」”无链接亦报 format_error，且不扩进 sourceQuotes
    const e2e7Like = [
      '## 一、来源原话',
      '有人统计「全世界只剩 3 家交易所还有 Monero」，这帖 330 分，是本次 Reddit 样本里得分最高的：',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 二、已核实事实', '略', '## 三、个人看法', '略',
    ].join('\n');
    const e2e7Issues = unverifiedQuoteLinks(e2e7Like, [dir]);
    assert.equal(e2e7Issues.filter(x => x.kind === 'format_error').length, 1, `e2e7-like bare corner quote must report 1 format_error: ${JSON.stringify(e2e7Issues)}`);
    assert.deepEqual(unverifiedQuotes(e2e7Like, [dir]), [], 'e2e7-like bare corner quote does not extend sourceQuotes');

    // 3. 不到 12 个非空字符的「」（例如「搜索词」）不报错
    const shortCorner = [
      '## 一、来源原话',
      '本轮以「搜索词」与「短标签词」汇总以下讨论：',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 二、已核实事实',
      '正文里提到「这是一个在小节外超过十二个字的普通中文术语短语」和“小节外中文双引号也不核对”。',
      '## 三、个人看法', '略',
    ].join('\n');
    assert.equal(parseFormattedQuotes(shortCorner).length, 1, 'short <12-char 「」 in section and bare 「」/“” outside section are ignored');
    assert.deepEqual(unverifiedQuoteLinks(shortCorner, [dir]), [], 'short 「」 and outside-section bare 「」/“” produce zero issues');

    // 4. 小节内非 > 行的 “…”：无 http 不报错，有 http 报 format_error 且不扩进 sourceQuotes
    const doubleQuoteNoHttp = [
      '## 一、来源原话',
      '说明：正文写明“2026-05-24 发、2026-11-08 更新的跨窗口材料”，仅供参考。',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 二、已核实事实', '略', '## 三、个人看法', '略',
    ].join('\n');
    assert.deepEqual(unverifiedQuoteLinks(doubleQuoteNoHttp, [dir]), [], 'non-> “…” without http in section does not report format_error');

    const doubleQuoteWithHttp = [
      '## 一、来源原话',
      '- [BugBytes](https://www.youtube.com/watch?v=-k9B7KA50aU)：“完全非逐字但超过十二个字符的双引号内容”',
      '> This is a really nice extension for HTMX 4 when it comes to actually downloading content.',
      '— BugBytes · 2026-11-09 · https://www.youtube.com/watch?v=-k9B7KA50aU',
      '## 二、已核实事实', '略', '## 三、个人看法', '略',
    ].join('\n');
    const dqIssues = unverifiedQuoteLinks(doubleQuoteWithHttp, [dir]);
    assert.equal(dqIssues.filter(x => x.kind === 'format_error').length, 1, 'non-> “…” with http in section reports format_error');
    assert.deepEqual(sourceQuotes(doubleQuoteWithHttp), ['This is a really nice extension for HTMX 4 when it comes to actually downloading content.'], 'non-> “…” with http does not enter sourceQuotes');
    assert.deepEqual(unverifiedQuotes(doubleQuoteWithHttp, [dir]), [], 'non-> “…” with http does not trigger unverifiedQuotes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
