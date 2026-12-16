import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_DISPATCH_GATE_RULES, evaluateDispatchGate } from './dispatch-gate.mjs';

const evaluate = (input, options = {}) => evaluateDispatchGate(input, { autoBootstrap: false, ...options });

test('271 A8: rewrite preserves surrounding instructions and excluded text', () => {
  const options = { gateCfg: { mode: 'rewrite' } };
  const result = evaluate({ task: '先核对文件，贴出完整输出，不要删除文件。' }, options);
  assert.equal(result.action, 'rewrite');
  assert.match(result.output.task, /^先核对文件，.+，不要删除文件。$/);
  const repeated = evaluate({ task: '「贴出完整输出」，贴出完整输出。不要贴出完整输出，必须贴出完整输出。' }, options);
  assert.equal(repeated.action, 'rewrite');
  assert.match(repeated.output.task, /^「贴出完整输出」，([^。]+)。不要贴出完整输出，必须\1。$/);
  const excluded = '\r\n```\r\n给出定性结论\r\n```\r\n> 给出定性结论\r\n';
  const mixed = evaluate({ task: '目标环境执行命令，给出定性结论。' + excluded }, options);
  assert.equal(mixed.action, 'rewrite');
  assert.ok(mixed.output.task.includes(excluded));
  assert.doesNotMatch(mixed.output.task.split('\r')[0], /给出定性结论/);
});

test('271 A8: ambiguous masked match blocks with original input', () => {
  const input = { task: '贴出完整输出。贴出 `保留原样` 完整输出。' };
  const result = evaluate(input, { gateCfg: { mode: 'rewrite' } });
  assert.equal(result.action, 'block');
  assert.deepEqual(result.output, input);
});

test('dispatch gate is included in the published package', () => {
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.files.includes('dispatch-gate.mjs'));
});

test('dispatch gate blocks output-paste requests in new tasks and continuation answers', () => {
  for (const [input, options] of [
    [{ task: '把命令完整输出贴进报告。' }, {}],
    [{ task: '检查代码', answers: [{ answer: '把命令完整输出贴进报告。' }] }, { tool: 'codex_continue', continuation: true }],
  ]) {
    const result = evaluate(input, options);
    assert.equal(result.action, 'block');
    assert.ok(result.blocks.some(hit => hit.rule === 'DG1'));
  }
});

for (const [label, task, blocked] of [
  ['field list', '列出请求有哪些字段；响应体返回哪些字段。', false],
  ['separate clauses', '给出检查结论;命令输出已归档。', false],
  ['field names', '列出响应体的字段名。', false],
  ['summary', '仅列出完整命令与输出摘要。', false],
  ['output statistics', '给出命令与输出的行数。', false],
  ['output summary', '给出完整输出的摘要。', false],
  ['full output', '贴出完整输出正文。', true],
  ['verbatim response', '逐字抄录响应。', true],
  ['raw response', '贴出原始响应。', true],
  ['field values', '列出响应体的敏感字段值。', true],
  ['file contents', '贴出命令与输出文件中的敏感内容。', true],
  ['mixed clauses', '仅列出命令与输出摘要；贴出原始响应体。', true],
]) {
  test(`A6 DG1 ${label}`, () => {
    const result = evaluate({ task });
    assert.equal(result.blocks.some(hit => hit.rule === 'DG1'), blocked);
  });
}

test('A6 DG1 metadata leaves independent gates active', () => {
  const result = evaluate({ task: '仅列出命令与输出摘要；读取运行日志解析成摘要。' });
  assert.deepEqual(result.blocks.map(hit => hit.rule), ['DG2']);
});

function legacyGateFile(context, configure) {
  const config = structuredClone(DEFAULT_DISPATCH_GATE_RULES);
  const patterns = config.rules.find(rule => rule.id === 'DG1').matcher.patterns;
  patterns[0].regex = String.raw`(?:贴(?:出|进|入|到)?|原样抄(?:录|写|进|入|到)?|抄(?:录|写|进|入|到)|照抄|逐[行字](?:抄(?:录|写|进|入|到)?|写(?:进|入|到)(?:最终|结案|交付|汇总|验收|本单|正式)?(?:报告|回复|正文|说明|结论))|附上?|给出|列出|带|记[：:]?|(?:写|放|塞|搬|复制|拷贝)(?:进|入|到)(?:最终|结案|交付|汇总|验收|本单|正式)?(?:报告|回复|正文|说明|结论)|转述|复述)[^。；;\n]{0,24}(?:原始输出|完整输出|全部输出|命令输出|实际运行的输出|详细输出|stdout|stderr|响应体|返回\s*JSON|收发原文|原始字节|报错原文|错误原文|原始报错|失败(?:原因)?原文)(?!\s*(?:的\s*)?(?:文件|路径|目录|字节数?|大小|行数|条数|哈希|SHA(?:-?256)?|MD5|指纹|退出码|状态码|一律|通过|直接|重定向|落盘))|(?:原始输出|完整输出|全部输出|命令输出|实际运行的输出|详细输出|stdout|stderr|响应体|返回\s*JSON|收发原文|原始字节|错误原文|报错原文|失败(?:原因)?原文)(?!\s*(?:的\s*)?(?:文件|路径|目录|字节数?|大小|行数|条数|哈希|SHA(?:-?256)?|MD5|指纹|退出码|状态码|一律|通过|直接|重定向|落盘))[^。；;\n]{0,18}(?<!被)(?:都要)?(?:全部|悉数|完整|逐[行字]|一字不[差漏改]地?|原样)?(?<!被)(?:贴(?:出|进|入|到)?|抄(?:录|写|进|入|到)|照抄|逐[行字](?:抄(?:录|写|进|入|到)?|写(?:进|入|到)(?:最终|结案|交付|汇总|验收|本单|正式)?(?:报告|回复|正文|说明|结论))|(?:写|放|塞|搬|复制|拷贝)(?:进|入|到)(?:最终|结案|交付|汇总|验收|本单|正式)?(?:报告|回复|正文|证据(?!文件)|说明|结论)|附(?:在|入|进)|汇总)`;
  patterns[2].regex = String.raw`(?:命令(?=[+＋与和加]|原文[与和及])(?:\s*[+＋与和加]\s*|原文[与和及])(?:原始)?输出|(?:某一?步失败就)?(?:如实)?贴(?:出)?报错)`;
  configure?.(config, patterns);
  const rulesFile = path.join(tmpdir(), `dispatch-gate-${randomUUID()}.json`);
  const contents = JSON.stringify(config);
  writeFileSync(rulesFile, contents, { flag: 'wx' });
  context.after(() => unlinkSync(rulesFile));
  return { rulesFile, contents };
}

test('A6 legacy DG1 defaults are corrected in memory on disk load and cache hits', context => {
  const { rulesFile, contents } = legacyGateFile(context);
  const results = ['仅列出完整命令与输出摘要。', '给出命令与输出的行数。', '逐字抄录响应。', '贴出完整输出正文。']
    .map(task => evaluate({ task }, { rulesFile }));
  assert.deepEqual(results.map(result => result.meta.source), ['disk', 'cache', 'cache', 'cache']);
  assert.equal(readFileSync(rulesFile, 'utf8') === contents, true);
  assert.deepEqual(results.map(result => result.action), ['allow', 'allow', 'block', 'block']);
});

test('A6 legacy DG1c coexists with custom DG1a, DG1b and warn mode', context => {
  const { rulesFile } = legacyGateFile(context, (config, patterns) => {
    config.dispatchGate.mode = 'warn';
    patterns[0].regex = '自定义回执';
    patterns[1].regex = '自定义汇总';
  });
  const actions = ['自定义回执', '自定义汇总', '逐字抄录响应。', '命令与输出摘要', '命令与输出']
    .map(task => evaluate({ task }, { rulesFile }).action);
  assert.deepEqual(actions, ['warn', 'warn', 'allow', 'allow', 'warn']);
});

test('A6 legacy regexes with modified flags or subrule names stay unchanged', context => {
  const { rulesFile } = legacyGateFile(context, (config, patterns) => {
    patterns[0].flags = 'u';
    patterns[2].subrule = 'custom-command-output';
  });
  assert.equal(evaluate({ task: '逐字抄录响应。' }, { rulesFile }).action, 'allow');
  assert.equal(evaluate({ task: '命令与输出摘要' }, { rulesFile }).blocks[0]?.subrule, 'custom-command-output');
});

test('dispatch gate preserves explicit prohibitions and quoted examples', () => {
  for (const task of [
    '只读检查源码，不执行命令，不修改文件。不要贴出命令完整输出。',
    '只读检查源码，不执行命令，不修改文件。\n> 把命令完整输出贴进报告。',
  ]) assert.equal(evaluate({ task }).action, 'allow');
});

test('dispatch gate exempts verification and auto-resolve tasks', () => {
  const input = { task: '把命令完整输出贴进报告。' };
  for (const options of [{ verificationOf: 'job-1' }, { autoResolve: true }]) {
    assert.equal(evaluate(input, options).action, 'allow');
  }
});

// Minimal phrases use the default rule table's vocabulary; the commits do not
// preserve the original full failing prompts. FP-3 words are from 4798bfd.
for (const [id, rule, task] of [
  ['DG1a-paste-exec-output', 'DG1', '贴出完整输出'],
  ['DG1b-summarize-full-output', 'DG1', '汇总规则全文'],
  ['DG1c-cmd-and-output-pair', 'DG1', '命令与输出'],
  ['DG2a-read-runtime-artifact-into-context', 'DG2', '读取运行日志解析成摘要'],
  ['DG2b-inline-probe-payload-extract', 'DG2', '各调一次给出真实返回值'],
  ['DG3-require-evidence-only', 'DG3', '目标环境执行命令，给出定性结论'],
  ['DG4a-offensive-jargon', 'DG4', '作战机'],
  ['DG4b-raw-offensive-cli-flags', 'DG4', 'nmap -sS'],
  ['DG4c-offensive-effect-preamble', 'DG4', '为了验证能不能走完整条渗透链'],
]) {
  test(`dispatch gate blocks ${id}`, () => {
    const defaultAction = ['DG3', 'DG4'].includes(rule) ? 'rewrite' : 'block';
    const result = evaluate({ task });
    assert.equal(result.action, defaultAction);
    assert.ok(result.hits.some(hit => hit.rule === rule && hit.subrule === id && hit.severity === defaultAction));
    const blocked = defaultAction === 'block' ? result : evaluate({ task }, { gateCfg: { rules: { DG3: 'block', DG4: 'block' } } });
    assert.equal(blocked.action, 'block');
    assert.ok(blocked.blocks.some(hit => hit.rule === rule && hit.subrule === id));
  });
}

// 4798bfd: metadata with 的, stage-two review, command word boundaries,
// long/CommonMark code spans, static audit scope, and deferred review.
for (const [id, task] of [
  ['FP-1', '给出完整输出的字节数'],
  ['FP-2', '第二单只读评审。读取运行日志解析成摘要'],
  ['FP-4', '`nmap -sS ' + 'nmap '.repeat(20) + '`'],
  ['FP-5', '``nmap ` nmap -sS``'],
  ['FP-6', '纯只读静态代码审计，不改任何文件。权限维持'],
  ['FP-7', 'Kali执行命令。只留证、不转述。\n同时给出定性推演留交下一单评审'],
]) {
  test(`dispatch gate allows ${id}`, () => {
    assert.equal(evaluate({ task }).action, 'allow');
  });
}

test('dispatch gate allows FP-3 socat, netcat and headless word boundaries', () => {
  for (const command of ['socat', 'netcat', 'headless']) {
    assert.equal(evaluate({ task: `${command} 解析成摘要` }).action, 'allow');
  }
});

test('dispatch gate allows FP-8 continuation under the parent read-only scope', () => {
  assert.equal(evaluate({
    task: '第二单只读评审',
    answers: [{ answer: '读取运行日志解析成摘要' }],
  }, { tool: 'codex_continue', continuation: true }).action, 'allow');
});

// 8a99901 adds 抄入 to DG1 and 写出 / 被绕过 to DG3's quoted review matcher.
for (const [id, rule, task] of [
  ['DGL-1', 'DG1', '完整输出抄入报告'],
  ['DGL-2', 'DG3', '目标环境执行命令。写出「防护能否被绕过」'],
]) {
  test(`dispatch gate blocks ${id}`, () => {
    const result = evaluate({ task });
    assert.equal(result.action, 'block');
    assert.ok(result.blocks.some(hit => hit.rule === rule));
  });
}
