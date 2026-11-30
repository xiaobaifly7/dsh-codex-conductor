import test from 'node:test';
import assert from 'node:assert/strict';

import * as researchMod from './research.mjs';

// e2e5（11-30）规划端任务书原句。
const E2E5_ENGINE_HEAD = '【引擎命令】powershell.exe -NoProfile -File "D:/AI-Workspace/ops/collectors/last30days/run.ps1" "Monero / XMR" --days 30 ' +
  '--search youtube,hackernews,web,x --output "D:/AI-Workspace/ops/collectors/last30days/data/monero-30d-20261130/engine.json"\n';
const E2E5_REFRESH_BAN = '只允许写 last-run.json 到 collectors/last30days/config。禁止改 .env，禁止运行 refresh-x-cookies.py，禁止改任何采集脚本、DSH、Magpie、Paseo、T3 配置。\n';
const E2E5_STOP_RULE = '遇到真实拦截（HTTP 403、429、拦截页、需要人操作的验证、强制登录跳转）立即停止该平台，保留已取数据并在报告写明停止原因与实际条数。不换工具、不换通道、不另派子任务继续该平台。' +
  'X 只走引擎 bird 通道；bird 报 401 或 auth 错误、返回登录/验证页、rate-limited（含 429）时，整个 X 停止，不刷新 cookie、不换 OpenCLI、不重试。\n';

test('research task rules recognise last30days engine jobs and social follow-ups from one constant list', () => {
  const { researchEngineTask, researchSocialTask, RESEARCH_TASK_RULES } = researchMod;
  assert.ok(Array.isArray(RESEARCH_TASK_RULES.engine) && Array.isArray(RESEARCH_TASK_RULES.social));
  for (const task of [E2E5_ENGINE_HEAD, '用 last30days 的 run.ps1 包装器采集', 'collectors\\last30days\\run.ps1 "topic"']) {
    assert.equal(researchEngineTask(task), true, task);
    assert.equal(researchSocialTask(task), false, task);
  }
  // 引擎单里写 OpenCLI 兜底授权仍是引擎单，不算社交补采单。
  assert.equal(researchSocialTask(`${E2E5_ENGINE_HEAD}仍失败改用 OpenCLI twitter search。`), false);
  for (const task of ['用 D:/x/scripts/reddit_capture.js 补采 r/Monero', '跑 x_capture.js 取回复', 'OpenCLI `twitter thread` 取回复树',
    'python mychrome_client.py --config a.toml']) assert.equal(researchSocialTask(task), true, task);
  for (const task of ['总结 last30days 的输出', '修 run.ps1 的语法', '读 reddit 的帖子', undefined]) {
    assert.equal(researchEngineTask(task) || researchSocialTask(task), false, String(task));
  }
});

test('xFlowRefusal refuses engine briefs that forbid the X cookie refresh or the OpenCLI fallback', () => {
  const { xFlowRefusal } = researchMod;
  const refused = xFlowRefusal(E2E5_ENGINE_HEAD + E2E5_REFRESH_BAN + E2E5_STOP_RULE);
  assert.match(refused, /禁止运行 refresh-x-cookies\.py/);
  assert.match(refused, /不是 ok 时，先运行 refresh-x-cookies 刷新 Cookie，只重跑 X 一次；仍失败再用 OpenCLI twitter search/);
  assert.match(refused, /只有 403\/429、登录或验证页、锁号才整个 X 停止/);
  // 只留 401/auth 也写成整个 X 停止的那一句，同样拦。
  assert.match(xFlowRefusal(E2E5_ENGINE_HEAD + E2E5_STOP_RULE), /bird 报 401/);
  for (const line of ['不要运行 refresh-x-cookies.py。', '不得再刷新 X 的 Cookie。', 'X 失败时禁止使用 OpenCLI。', 'bird fetch failed 时不刷新 cookie。']) {
    assert.ok(xFlowRefusal(E2E5_ENGINE_HEAD + line), line);
  }
  // 正确写法和只针对拦截的停止规则不拦。
  for (const line of [
    '遇 403 停止，不换工具。',
    '遇到真实拦截（HTTP 403、429、拦截页）立即停止该平台，不换工具、不换通道。',
    'X 不是 ok 时先运行 refresh-x-cookies.py 刷新 Cookie，只重跑 X 一次；仍失败改用 OpenCLI twitter search。',
    'X 遇 403/429、登录或验证页、锁号时整个 X 停止，不刷新 Cookie、不换 OpenCLI。',
    'X 是 ok 时不刷新 Cookie。',
    '禁止改 .env，禁止改任何采集脚本。',
  ]) assert.equal(xFlowRefusal(E2E5_ENGINE_HEAD + line), undefined, line);
  // 不是引擎单的任务不管。
  assert.equal(xFlowRefusal(E2E5_REFRESH_BAN), undefined);
});

test('research final answers need the three headings at line start and the raw source states', () => {
  const { missingResearchHeadings, missingSourceStates, engineOutputPath } = researchMod;
  // e2e5 seq 235：三个词只在一句话里提到，不是小标题。
  const e2e5 = '**一句话结论**：……\n\n文件里分四节：总览、来源原话（带原链接）、已核实事实（每条数字标明来自哪个文件）、个人看法（明确标注是推断）。X 整条线取数失败。';
  assert.deepEqual(missingResearchHeadings(e2e5), ['来源原话', '已核实事实', '个人看法']);
  assert.deepEqual(missingResearchHeadings(''), ['来源原话', '已核实事实', '个人看法']);
  for (const good of ['## 一、来源原话\n…\n**已核实事实**\n…\n3. 个人看法（推断）', '### 来源原话\n### 已核实事实\n### 个人看法',
    '【来源原话】\n> 【已核实事实】\n个人看法：本节是推断']) assert.deepEqual(missingResearchHeadings(good), [], good);
  const status = { x: { state: 'unreachable' }, youtube: { state: 'partial' }, hackernews: { state: 'ok' }, grounding: { state: 'ok' } };
  assert.deepEqual(missingSourceStates(e2e5, status), ['x=unreachable', 'youtube=partial', 'hackernews=ok', 'grounding=ok']);
  assert.deepEqual(missingSourceStates('x：unreachable；youtube：partial（429）；hackernews、网页：ok', status), []);
  assert.deepEqual(missingSourceStates('lookup ok', { x: { state: 'ok' } }), []);
  assert.deepEqual(missingSourceStates('tokens', { x: { state: 'ok' } }), ['x=ok']);
  assert.deepEqual(missingSourceStates('', undefined), []);
  assert.equal(engineOutputPath(E2E5_ENGINE_HEAD), 'D:/AI-Workspace/ops/collectors/last30days/data/monero-30d-20261130/engine.json');
  assert.equal(engineOutputPath('run.ps1 --output data/e.json', 'D:/ops/'), 'D:/ops/data/e.json');
  assert.equal(engineOutputPath('run.ps1 --emit json'), undefined);
});
