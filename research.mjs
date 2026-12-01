import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// 调研采集单的识别规则（e2e5，11-30）：last30days 引擎单与社交补采单。改识别口径只改这里。
export const RESEARCH_TASK_RULES = {
  // 引擎单：真的在用 run.ps1 跑采集，同时有 last30days、run.ps1 和采集参数（--search、--days 或紧跟 run.ps1 的检索词）；
  // 只读、修改或说明 run.ps1 的维护单不算。
  engine: [/last30days/i, /\brun\.ps1\b/i, /--search\b|--days\b|\brun\.ps1["']?\s+["'][^"'\n]+["']/i],
  // 社交补采单：正文出现任一项，且不是引擎单（引擎单里写 OpenCLI 兜底授权是正确做法）。
  social: [/reddit_capture/i, /x_capture/i, /\bopencli\b[^\n]{0,40}\btwitter\b/i, /mychrome_client/i],
  // 禁止 X 恢复步骤的分句：禁止运行 refresh-x-cookies / 不刷新 Cookie / 不换 OpenCLI。
  xRefreshBanned: /(?:禁止|不要|不得|不准|严禁|勿)[^。；;，,、\n]{0,6}(?:refresh-x-cookies|刷新\s*(?:x\s*的?\s*)?cookie)|不(?:再)?(?:运行|执行|跑|调用)?\s*(?:refresh-x-cookies|刷新\s*(?:x\s*的?\s*)?cookie)/iu,
  xOpenCliBanned: /(?:禁止|不要|不得|不准|严禁|勿|不)(?:再)?\s*(?:换用|改用|切换到|切到|换到|换|改|切|使用|调用|用|走)\s*opencli/iu,
  // 单写“不兜底”只在句子讲的是 X 时才算禁止换 OpenCLI；“Reddit 被拦截就停，不兜底”这类别的平台的句子不管（PR #148 第二轮审查）。
  xFallbackBanned: /不(?:做|用|走)?\s*(?:opencli\s*)?兜底/iu,
  xContext: /(?<![A-Za-z])x(?![A-Za-z])|bird|twitter|推特|opencli|cookie/i,
  // 分句禁止的是写操作或把凭据贴出来，不是恢复步骤。
  xNotRecovery: /发帖|点赞|评论|关注|投票|转发|写操作|\bpost\b|\blike\b|\brepost\b|\bfollow\b|\bvote\b|贴进|贴到|写进报告|cookie\s*值|凭据/i,
  // 拦截类停止条件：禁止所在的那一行写了这些，禁止是合规的停止规则。
  xStopCondition: /403|429|rate[- ]?limit|限流|频率限制|登录(?:页|跳转|墙|或验证|\/验证)|(?:强制|要求|需要)登录|验证(?:页|码)|人机验证|需要[^。，,；;]{0,4}验证|captcha|(?<!没有|未|无|不|非)(?:被|遇到?|出现|触发)拦截|拦截页|interstitial|anti-?bot|锁号|锁定|封号|封禁|suspend|locked|no-results|无结果|没有结果/i,
  // 只修饰本句的限定（ok、正常、成功、只刷新或重试一次、刷新后仍失败）只在禁止所在的句子里算：同一行别的句子写“采集成功即可”
  // 不能豁免这一句的无条件禁止（PR #149 核对）。
  xStopQualifier: /(?:刷新|重跑|重试)[^。，,；;]{0,6}(?:后|一次)[^。，,；;]{0,4}(?:仍|还|依然)|只(?:刷新|重跑|重试)一次|仅(?:刷新|重跑|重试)一次|(?:刷新|重跑|重试)只做一次|(?:是|为|返回)\s*ok\b|正常|成功/i,
  // 网络或代理错误先查代理、不刷新 Cookie（X 采集流程第 2 条，LOCAL-USAGE 第 76 行），所以这类条件下“不刷新 Cookie”合规（e2e6 seq 49/50）；
  // 不换 OpenCLI、不兜底不在此列：代理为 none 或重跑仍失败时要用 OpenCLI search 兜底。泛指的报错、失败、超时（含“总超时 40 分钟”这类时间预算）
  // 和单独出现的“代理”都不算网络条件（PR #148 审查）。
  xNetworkCondition: /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|unreachable|网络错误|网络或代理|网络类|连接类|连接错误|连不上|代理不通|先(?:查|看|检查)代理|proxy:/i,
  // OpenCLI 本身不可用时（OpenCLI 不可用、daemon 未运行、profile 不唯一）不调用 OpenCLI 是合规的（X 采集流程第 4 条）；指向 X 的“不可用”不算。
  xOpenCliUnavailable: /opencli[^。，,；;\n]{0,12}(?:不可用|unavailable|未运行|未安装)|daemon[^。，,；;\n]{0,8}(?:未运行|不在|not running)|profile[^。，,；;\n]{0,6}(?:不唯一|多个)|不唯一或核对不出/i,
  // 同句又把可恢复的失败（401、auth、bird 失败、不是 ok……）写成停止条件的，仍是无条件禁止（e2e5 seq 43）。
  xRecoverable: /401|\bauth|不是\s*ok|非\s*ok|not ok|(?:任何|所有|一切)[^。，,；;]{0,6}(?:错误|失败|异常|报错)|(?:bird|(?<![A-Za-z])x)\s*(?:报错|失败|出错)/i,
  // 派过调研采集单后，最终答复必须有的小标题（每组任一写法即可；英文会话认英文标题）。
  finalHeadings: [['来源原话', 'Source quotes', 'Quotes from sources'], ['已核实事实', 'Verified facts'],
    ['个人看法', 'Personal views?', 'Personal opinions?', 'My view', 'Opinion']],
  // source_status 的来源名在最终答复里的常见写法（不分大小写，key 本身总算）；状态值要和其中一个写在同一行、相距 40 字以内。
  sourceAliases: { x: ['推特', 'twitter'], youtube: [], hackernews: ['HN', 'Hacker News'], reddit: [], grounding: ['网页搜索', '网页'] },
  sourceStateGap: 40,
  // 规划端的内置抓取（DSH 的 web_fetch，参数 url；也会经 tool_call 包一层）直连、不走代理，抓这些站点每次卡约 10 秒后 fetch failed
  // （Trocador 会话 session-648a9598 第 47 轮）。子域名也算；r.jina.ai 转抓它们的同样拦。
  blockedFetchTools: ['web_fetch'],
  blockedFetchHosts: ['reddit.com', 'redd.it', 'x.com', 'twitter.com', 'youtube.com', 'youtu.be'],
  // engine.json 超过这个大小不读。
  maxEngineBytes: 5 * 1024 * 1024,
  // 来源原话逐字核对（e2e7–e2e9 规划端转写聊天答复时补标点、把人名换成 [longbridge]）：只查这么长以上的原话，
  // 只读产物目录下这几类文件，往下最多几层；单个文件、每次合计读入的上限（DSH 宿主平时约 1GB，回合结束时同步读盘不能太多，
  // 0.9.225 审查），超了跳过那个文件并记日志；文件数超了整项跳过。退回时列前几条。
  quoteMinChars: 12,
  quoteFiles: /\.(?:json|jsonl|md|txt)$/i,
  quoteDepth: 4,
  // 只计本会话的文件（0.9.226 起按 mtime 过滤，旧文件只 stat 不读），上限是遍历到的原话类文件数。
  quoteMaxFiles: 20000,
  quoteFileBytes: 4 * 1024 * 1024,
  quoteMaxBytes: 16 * 1024 * 1024,
  quoteShown: 5,
  // 最终答复链接核对（0.9.228 固定格式方案）：退回时列前几个；普通 URL 规范化去掉这些跟踪参数。
  linkShown: 5,
  trackingParam: /^(?:utm_.*|si|s|t|ref)$/i,
  // 固定原话格式的出处行前缀与译文行判定（答复和综述报告共用，改口径只改这里）。
  quoteAttrPrefix: /^[ \t]*(?:——|—|--|来源\s*[:：]|source\s*[:：])/i,
  quoteTranslationLine: /^(?:[（(]\s*)?(?:译文?|翻译|中文(?:大意|译文|翻译)|Translation)\s*[:：]/i,
  quoteInlineTranslation: /[（(]\s*(?:译文?|翻译|中文(?:大意|译文|翻译)|Translation)\s*[:：]/i,
  // 字幕类 JSON 按段存（{text, start|offset|duration} 数组），跨段的原话逐字找不到：各段 text 用空格拼起来再比（e2e10 6 条）。
  subtitleTiming: ['start', 'offset', 'duration'],
  // 综述单：任务书开头写明综述、汇总或调研报告（决定 A）。
  summaryTask: /综述|汇总成|调研报告|summary|synthesis/i,
};

// 固定原话格式模板（退回文案、格式说明、缺小标题提示与技能规范共用这一份原文）。
export const QUOTE_FORMAT_TEMPLATE =
  '每条来源原话须从报告逐字复制，并按以下两种固定格式之一书写：\n' +
  '块写法：\n' +
  '> 原文逐字（可以多行，每行都以 > 开头）\n' +
  '— 作者 · 日期 · https://完整链接\n' +
  '单行写法：\n' +
  '「原文逐字」— 作者 · 日期 · https://完整链接\n' +
  '出处行须紧跟在最后一行 > 后面（中间不能有空行），以 —、——、--、来源： 或 Source: 开头并包含至少一个完整 http(s) 链接；' +
  '中文译文放在出处行之后，单独一行写（译：……），不能写进 > 行或「」里。';
const matchesAll = (task, patterns) => typeof task === 'string' && patterns.every(p => p.test(task));
export const researchEngineTask = (task) => matchesAll(task, RESEARCH_TASK_RULES.engine);
export const researchSocialTask = (task) => typeof task === 'string' && !researchEngineTask(task) &&
  RESEARCH_TASK_RULES.social.some(p => p.test(task));
export const researchTask = (task) => researchEngineTask(task) || researchSocialTask(task);

export function xFlowRefusal(task) {
  if (!researchEngineTask(task)) return;
  const { xRefreshBanned, xOpenCliBanned, xFallbackBanned, xContext, xNotRecovery, xStopCondition, xStopQualifier, xNetworkCondition, xOpenCliUnavailable,
    xRecoverable } = RESEARCH_TASK_RULES;
  // 反引号不影响判断；跟在“写、说、例如”这类引述词后面的中文引号是在引用别人的话（如说明里“不得写‘不换 OpenCLI’这类话”），
  // 不算本句的禁止；用引号强调的禁止照常判断。
  // 禁止按句找，条件默认只看本句；本句带“时、则、就、这、此”这类承接词时，才借同一行它前面的句子（e2e7 seq 55/60 的
  // “这不是 Cookie 问题，不运行 refresh-x-cookies.py”）。不借后面的句子，也不借讲别的平台的句子（“YouTube 撞 429 就停。X 不刷新 Cookie”
  // 仍要拒，0.9.224 审查）；不扩到整段：编号列表各项常连成一段，别项的 403 不该豁免这一项。本句限定 xStopQualifier 只看本句。
  // 可恢复失败（401、bird 失败……）按句算：禁止所在的句子写了它就不豁免（e2e5 seq 43）；被借的句子写了它，那句不提供条件，
  // 现网说明“bird 失败”一行把网络错误和 401 两类写在同一行。
  let sentence;
  for (const raw of task.replace(/`/g, '').split('\n')) {
    const line = raw.replace(/(写|说|写成|说成|类似|诸如|例如|比如|如|叫做?|称为?)\s*(?:[“「『][^”」』\n]{0,80}[”」』][、，,\s]*)+/g, '$1');
    const sentences = line.split(/[。！？!?]/);
    sentence = sentences.find((s, i) => {
      // 承接只认句首（可带编号）：句中的“就、这、此外、采集时”是日常用词，不算承接（0.9.224 第二轮审查）。
      const refersBack = /^\s*(?:\d+[).、）]\s*)?(?:这(?:不是|时|种|类|些)|此时|命中|上述|以上(?:情形|情况|任一)|否则|(?:为|是|遇到?|当|若|如果)[^，,。；;]{0,30}时)/;
      const conditions = [s, ...(refersBack.test(s) ? sentences.slice(0, i) : [])]
        .filter(t => !xRecoverable.test(t)).join('。');
      const stop = xStopCondition.test(conditions);
      const network = xNetworkCondition.test(conditions);
      const unavailable = xOpenCliUnavailable.test(conditions);
      const clauses = s.split(/[，,；;：:]/).filter(c => !xNotRecovery.test(c));
      const exempt = !xRecoverable.test(s);
      const stopHere = stop || xStopQualifier.test(s);
      return (clauses.some(c => xRefreshBanned.test(c)) && !(exempt && (stopHere || network))) ||
        (clauses.some(c => xOpenCliBanned.test(c) || (xFallbackBanned.test(c) && xContext.test(s))) && !(exempt && (stopHere || unavailable)));
    });
    if (sentence !== undefined) break;
  }
  if (sentence === undefined) return;
  return `codex_run: last30days 引擎单的任务书无条件禁止了 X 的恢复步骤：「${sentence.trim().slice(0, 120)}」。` +
    '正确做法：fetch failed、ECONNRESET、unreachable 这类网络或代理错误先看 stderr 的 [run.ps1] proxy:，env 或 wininet 时只重跑 X 一次、不刷新 Cookie；' +
    '其他不是 ok（no-results 除外）的情况先运行 refresh-x-cookies 刷新 Cookie，只重跑 X 一次；仍失败（或代理为 none）再用 OpenCLI twitter search。' +
    '只有 403/429 或 rate-limited、登录或验证页、anti-bot 拦截页、锁号才整个 X 停止。改这一句：把停止限定在这些情形，或改成“刷新后仍失败才换 OpenCLI”；' +
    '只刷新一次、遇拦截停止、不用 OpenCLI 做写操作这些约束照常保留。';
}

// 内置抓取指向被墙站点（含经 r.jina.ai 转抓）时返回拒绝说明，规划和直接执行两种模式都拦（哪种模式下都抓不到），提示语分开写；
// 参数或 URL 解析不了就放行。
export function blockedFetchRefusal(name, args, direct = false) {
  let parsed = args;
  try { if (typeof args === 'string') parsed = JSON.parse(args); } catch { return; }
  if (name === 'tool_call') return blockedFetchRefusal(parsed?.name, parsed?.arguments, direct);
  if (!RESEARCH_TASK_RULES.blockedFetchTools.includes(name) || typeof parsed?.url !== 'string') return;
  const host = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return ''; } };
  let target = host(parsed.url);
  if (target === 'r.jina.ai') {
    const inner = parsed.url.replace(/^[^:/]*:\/\/[^/]+\/+/, '');
    target = host(/^[a-z][a-z0-9+.-]*:\/\//i.test(inner) ? inner : `https://${inner}`);
  }
  if (!RESEARCH_TASK_RULES.blockedFetchHosts.some(h => target === h || target.endsWith(`.${h}`))) return;
  return `${name}: 内置网页抓取直连、不走代理，读不到 ${target}（Reddit、X、YouTube 及经 r.jina.ai 转抓的这些站点都会卡约 10 秒后 fetch failed），` +
    '这次没有发请求。请先用 skill 加载 research-routing 技能，' + (direct
      ? '再按技能自己做：Reddit 用已登录 Chrome 的 playwright-mychrome（或 reddit_capture）；X 和 YouTube 用 PowerShell 跑 last30days 的 run.ps1。'
      : '再按技能派单：Reddit 派 Reddit 单，交执行端用已登录的 Chrome 抓；X 和 YouTube 派 last30days 引擎单。');
}

// 统一标题结构识别（missingResearchHeadings 与来源原话小节识别共用同一套规则）：
// 1) > 开头行（含 1. > / - >）、无序列表项（- / * / + / • 开头）、Markdown 表格行（| 开头）一律不算标题；
// 2) 只认带显式标题标记的行：ATX # 标题（level 1..6，长度与标点照旧）、整行加粗 **…** / ***…*** / __…__、
//    单独成行的 【…】 / […]（排除 Markdown 链接）以及带中文/数字编号的短行；
//    加粗、编号、【】三类标题去掉标记和编号后，最多 30 个可见字符，且不得含句末标点（。！？；.!?;），超出不算标题；
// 3) 去掉标题标记和编号后，文字须以 RESEARCH_TASK_RULES.finalHeadings 中的关键词开头，
//    后面要么结束，要么紧跟分隔符或连接词（：:、—-–（(【/·|&、与/和/及/跟/兼/and，中文关键词亦允许空格）再接副标题。
const RESEARCH_HEADING_KINDS = ['quotes', 'facts', 'opinion'];
const RESEARCH_HEADING_MATCHERS = RESEARCH_TASK_RULES.finalHeadings.map((names, idx) => {
  const parts = names.map(name => (/^[A-Za-z]/.test(name)
    ? `(?:${name})(?![A-Za-z])(?=$|[ \\t]*(?:[:：—–\\-（(【/·|&]|与|和|及|跟|兼)|[ \\t]+and(?![A-Za-z]))`
    : `(?:${name})(?=$|[ \\t]*(?:[:：—–\\-（(【/·|&]|与|和|及|跟|兼)|[ \\t]+)`));
  return { kind: RESEARCH_HEADING_KINDS[idx], label: names[0], re: new RegExp(`^(?:${parts.join('|')})`, 'iu') };
});
const NUMBERING_ANY = /^(?:(?:\d+|[一二三四五六七八九十]+)[.、．)）][ \t]*|[（(](?:\d+|[一二三四五六七八九十]+)[)）][ \t]*)/;
const STANDALONE_BOLD = /^(?:\*\*\*([^*\n]+?)\*\*\*|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__)([ \t]*(?:（[^）\n]*(?:（[^）\n]*）[^）\n]*)*）|\([^)\n]*(?:\([^)\n]*\)[^)\n]*)*\))?[ \t]*[:：]?)[ \t]*$/;
const STANDALONE_BRACKET = /^(?:【([^】\n]+?)】|\[([^\]\n]+?)\])([ \t]*(?:（[^）\n]*(?:（[^）\n]*）[^）\n]*)*）|\([^)\n]*(?:\([^)\n]*\)[^)\n]*)*\))?[ \t]*[:：]?)[ \t]*$/;
const HEADING_SENTENCE_PUNCT = /[。！？；.!?;]/;
const HEADING_MAX_VISIBLE_CHARS = 30;

function stripHeadingDecorations(plainText) {
  let s = String(plainText ?? '').trim();
  for (let pass = 0; pass < 4; pass++) {
    const prev = s;
    s = s.replace(NUMBERING_ANY, '').trim();
    if (s.startsWith('【') && s.endsWith('】') && s.length > 2 && !s.slice(1, -1).includes('】')) s = s.slice(1, -1).trim();
    else if (s.startsWith('[') && s.endsWith(']') && s.length > 2 && !s.slice(1, -1).includes(']')) s = s.slice(1, -1).trim();
    if (s === prev) break;
  }
  return s;
}

function matchHeadingKeyword(plainText) {
  const s = stripHeadingDecorations(plainText);
  for (const { kind, re } of RESEARCH_HEADING_MATCHERS) {
    if (re.test(s)) return kind;
  }
  return undefined;
}

function isValidNonAtxHeadingBody(rawBody) {
  const stripped = stripHeadingDecorations(stripEmphasis(rawBody));
  if (!stripped) return false;
  if (nonSpaceChars(stripped) > HEADING_MAX_VISIBLE_CHARS) return false;
  if (HEADING_SENTENCE_PUNCT.test(stripped)) return false;
  return true;
}

function parseHeadingLine(line) {
  if (typeof line !== 'string') return null;
  if (/^[ \t]*>/.test(line) || BLOCKQUOTE_START.test(line)) return null;
  if (/^[ \t]*(?:[-+•][ \t]|\*[ \t]|\|)/.test(line)) return null;
  const s = line.trim();
  if (!s) return null;
  const atx = s.match(/^(#{1,6})(?!#)[ \t]*(.+?)[ \t]*$/);
  if (atx) {
    const body = stripEmphasis(atx[2].replace(/[ \t]+#+[ \t]*$/, '')).trim();
    if (!body) return null;
    return { isAtx: true, level: atx[1].length, kind: matchHeadingKeyword(body) };
  }
  const bm = s.match(STANDALONE_BOLD);
  if (bm) {
    const inner = (bm[1] ?? bm[2] ?? bm[3] ?? '').trim();
    const tail = (bm[4] ?? '').trim();
    if (!inner || /[「」>|]/.test(inner) || /https?:\/\//i.test(inner)) return null;
    const combined = `${inner}${tail}`;
    if (!isValidNonAtxHeadingBody(combined)) return null;
    return { isAtx: false, level: 9, kind: matchHeadingKeyword(combined) };
  }
  if (!(s.startsWith('[') && /\]\([^)\n]+\)$/.test(s))) {
    const br = s.match(STANDALONE_BRACKET);
    if (br) {
      const inner = (br[1] ?? br[2] ?? '').trim();
      const tail = (br[3] ?? '').trim();
      if (!inner || /[「」>|]/.test(inner) || /https?:\/\//i.test(inner)) return null;
      const combined = `${inner}${tail}`;
      if (!isValidNonAtxHeadingBody(combined)) return null;
      return { isAtx: false, level: 9, kind: matchHeadingKeyword(combined) };
    }
  }
  if (NUMBERING_ANY.test(s)) {
    if (/[「」>|]/.test(s) || /https?:\/\//i.test(s)) return null;
    const body = stripEmphasis(s.replace(NUMBERING_ANY, '')).trim();
    if (!isValidNonAtxHeadingBody(body)) return null;
    return { isAtx: false, level: 8, kind: matchHeadingKeyword(body) };
  }
  return null;
}

export function matchResearchHeading(line) {
  return parseHeadingLine(line)?.kind;
}

// 最终答复缺的小标题：复用统一的 matchResearchHeading，跳过代码块。
export function missingResearchHeadings(text) {
  const found = new Set();
  let inFence = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^[ \t]*(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const kind = matchResearchHeading(line);
    if (kind) found.add(kind);
  }
  return RESEARCH_HEADING_MATCHERS.filter(({ kind }) => !found.has(kind)).map(({ label }) => label);
}

// 引擎单 --output 指向的 engine.json；相对路径按任务 cwd，/、\、~ 开头的原样返回（之后按非本机盘符跳过）。
export function engineOutputPath(task, cwd) {
  const m = typeof task === 'string' && task.match(/--output\s+(?:"([^"\n]+)"|'([^'\n]+)'|(\S+))/);
  const file = m && (m[1] ?? m[2] ?? m[3]);
  if (!file) return;
  return /^[A-Za-z]:[\\/]|^[\\/~]/.test(file) || !cwd ? file : `${String(cwd).replace(/[\\/]+$/, '')}/${file}`;
}

// 只读本机盘符路径上的普通文件，超过上限、UNC 或网络路径、读不出或解析失败都返回 undefined。
export function readSourceStatus(file, maxBytes = RESEARCH_TASK_RULES.maxEngineBytes) {
  if (typeof file !== 'string' || !/^[A-Za-z]:[\\/]/.test(file)) return;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return;
    return JSON.parse(readFileSync(file, 'utf8'))?.source_status;
  } catch { return; }
}

// engine.json 的 source_status 里、最终答复没有原样写出的状态值（如 x=unreachable）：状态值要和来源名（或别名）在同一行、相距 40 字以内，
// 只写“一切 ok，部分 partial”不算（e2e7 第 5 条）。
export function missingSourceStates(text, sourceStatus) {
  if (!sourceStatus || typeof sourceStatus !== 'object') return [];
  const { sourceAliases, sourceStateGap: gap } = RESEARCH_TASK_RULES;
  const word = (s) => `(?<![A-Za-z0-9_-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`;
  return Object.entries(sourceStatus).filter(([source, value]) => {
    if (typeof value?.state !== 'string' || !value.state) return false;
    const name = `(?:${[source, ...(sourceAliases[source.toLowerCase()] ?? [])].map(word).join('|')})`;
    const state = word(value.state);
    return !new RegExp(`${name}[^\\n]{0,${gap}}?${state}|${state}[^\\n]{0,${gap}}?${name}`, 'i').test(text ?? '');
  }).map(([source, value]) => `${source}=${value.state}`);
}

const localPath = (p) => typeof p === 'string' && /^[A-Za-z]:[\\/]/.test(p);

// 调研单的产物目录（原话逐字核对在这里找）：引擎单取 --output 所在目录；Reddit 单、社交单取 scope 和 required_writes；
// 派过采集单之后的其他单（综述单）followUp 为真，只取 required_writes，不取 scope（改代码的单 scope 常是整个仓库，0.9.225 审查）。
// 写的是文件（末段带扩展名）就取所在目录。相对路径按任务 cwd；只认本机盘符路径，UNC、网络、WSL 路径丢掉。
export function researchOutputDirs(args, cwd, followUp = false) {
  const base = typeof args?.cwd === 'string' && args.cwd ? args.cwd : cwd;
  const engine = researchEngineTask(args?.task) && engineOutputPath(args.task, base);
  const list = (v) => Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  const paths = engine ? [engine] : [...(followUp ? [] : list(args?.scope)), ...list(args?.required_writes)];
  const dirs = paths.filter(p => typeof p === 'string' && p)
    .map(p => localPath(p) ? p : localPath(base) && !/^[\\/~]/.test(p) ? path.win32.join(base, p) : undefined)
    .filter(localPath).map(p => path.win32.normalize(p).replace(/[\\/]+$/, ''))
    .map(p => engine || /\.[A-Za-z0-9]{1,8}$/.test(path.win32.basename(p)) ? path.win32.dirname(p) : p);
  return [...new Set(dirs)];
}

// 显示用的规范化：HTML 实体、markdown 转义、全角半角引号统一，空白折叠。
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeEntities = (text) => {
  const s = String(text ?? '');
  if (!s.includes('&')) return s;
  return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi, (m, dec, hex, name) => {
    const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : undefined;
    return name ? ENTITIES[name.toLowerCase()] : code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
};
export function normalizeQuote(text) {
  let s = decodeEntities(text);
  if (s.includes('\\')) s = s.replace(/\\([\\`*_{}[\]()#+\-.!|<>"'~])/g, '$1');
  return s
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'").replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\s\u200b\ufeff]+/g, ' ').trim();
}

// 比对键：再去掉全部空白和 markdown 强调符号（*、_），原话和产物两边同样处理；标点照比。
// 去空白而不是折叠：e2e9 RevolutionAwkward603 原文是“Unfortunately ,”，答复删了逗号前的空格。
const compareKey = (text) => normalizeQuote(text).replace(/[\s*_]/g, '');

// .json、.jsonl 的原始响应常是 JSON 里再套一层 JSON 字符串（Reddit raw 的 \\n、\\\"）：解两层转义再比；.md、.txt 按原文。
const unescapeJson = (s) => s.replace(/\\u([0-9a-fA-F]{4})|\\(["\\/bfnrt])/g, (m, hex, c) =>
  hex ? String.fromCharCode(parseInt(hex, 16)) : 'nrtbf'.includes(c) ? ' ' : c);

// 统一 12 字符下限口径：去掉全部空白后的 Unicode 字符数（答复侧、报告侧与采集器记录共用）；
// 字符串 UTF-16 长度 >= min*2 时必满足 >= min 个码点，直接短路，避免对长文本做 `[...s]` 字符数组分配。
const nonSpaceChars = (s) => [...String(s ?? '').replace(/\s+/g, '')].length;
function hasMinNonSpaceChars(s, min = RESEARCH_TASK_RULES.quoteMinChars) {
  const stripped = String(s ?? '').replace(/\s+/g, '');
  if (stripped.length < min) return false;
  if (stripped.length >= min * 2) return true;
  return [...stripped].length >= min;
}

// 块引用行首（支持普通 > 与列表前缀 1. > / - > / 1、> / (1) >）；续行只认普通 >，相邻编号项不合并。
const BLOCKQUOTE_START = /^[ \t]*(?:(?:[-*+•][ \t]+|\d+[.)、．）][ \t]*|[（(]\d+[)）][ \t]*)>|>)/;
const stripBlockquotePrefix = (line) =>
  line.replace(/^[ \t]*(?:(?:[-*+•][ \t]+|\d+[.)、．）][ \t]*|[（(]\d+[)）][ \t]*)>|>)(?:[ \t]*>)*[ \t]?/, '');
// 单行原话可选的列表或编号前缀：- 、* 、+ 、• 、1. 、1、（可无空格）、1．、1）、(1)、（1）。
const INLINE_LIST_PREFIX = /^[ \t]*(?:[-*+•][ \t]+|\d+[.)、．）][ \t]*|[（(]\d+[)）][ \t]*)/;

// 识别译文行与出处行前缀前，先剥掉加粗/斜体标记（如 （**译**：……）、**来源**：、**Source:**）。
const stripEmphasis = (s) => String(s ?? '')
  .replace(/\*{2,3}|_{2,3}/g, '')
  .replace(/(?<![\w*])[*_](?=\S)|(?<=\S)[*_](?![\w*])/g, '');

// 「来源原话」小节范围（仅用于识别小节内未按固定格式书写的原话；全文的 > 块与「…」— 出处均独立核对，不依赖小节识别）：
// - 遇到「已核实事实」或「个人看法」（含英文对应词）标题时结束；
// - 小节以 # 标题开头时，遇到同级或更高级 # 标题也结束；
// - 加粗、编号、【】形式的小标题，除非本身是事实或看法标题，否则一律不结束小节。
function findQuoteSections(lines) {
  const sections = [];
  let inFence = false;
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/^[ \t]*(?:```|~~~)/.test(ln)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const h = parseHeadingLine(ln);
    if (!h) continue;
    if (h.kind === 'quotes') {
      if (cur) sections.push({ start: cur.start, end: i });
      cur = { start: i + 1, isAtx: h.isAtx, level: h.level };
    } else if (cur && (h.kind === 'facts' || h.kind === 'opinion' || (cur.isAtx && h.isAtx && h.level <= cur.level))) {
      sections.push({ start: cur.start, end: i });
      cur = null;
    }
  }
  if (cur) sections.push({ start: cur.start, end: lines.length });
  return sections;
}

function buildQuoteSectionMask(lines) {
  const sections = findQuoteSections(lines);
  if (!sections.length) return null;
  const mask = new Uint8Array(lines.length);
  for (const { start, end } of sections) {
    for (let i = start; i < end; i++) mask[i] = 1;
  }
  return mask;
}

// 平衡提取行内最外层「…」片段（支持原话内部嵌套「」与『』）。
function extractCornerQuotes(line) {
  const out = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '「') {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (ch === '」' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push(line.slice(start, i));
        start = -1;
      }
    }
  }
  if (depth > 0 && start >= 0) {
    for (const m of line.slice(start - 1).matchAll(/「([^」\n]+)」/g)) out.push(m[1]);
  }
  return out;
}

// 提取行内顶层「…」与“…”引号片段（避免「」内嵌套“”时重复计数，按从左到右顺序返回）。
function extractUnformattedQuotes(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '「') {
      let depth = 1;
      const start = i + 1;
      let j = i + 1;
      while (j < line.length && depth > 0) {
        if (line[j] === '「') depth++;
        else if (line[j] === '」') depth--;
        j++;
      }
      if (depth === 0) {
        out.push(line.slice(start, j - 1));
        i = j;
        continue;
      }
    } else if (ch === '“') {
      const close = line.indexOf('”', i + 1);
      if (close > i) {
        out.push(line.slice(i + 1, close));
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return out;
}

function stripOuterEmphasisAndQuotes(s) {
  let out = String(s ?? '').trim();
  for (let pass = 0; pass < 4; pass++) {
    const prev = out;
    out = out.replace(/^(?:\*\*|__)(.+)(?:\*\*|__)$/s, '$1').trim();
    if ((out.startsWith('*') && out.endsWith('*') && out.length > 2 && !out.startsWith('**')) ||
        (out.startsWith('_') && out.endsWith('_') && out.length > 2 && !out.startsWith('__'))) {
      out = out.slice(1, -1).trim();
    }
    if ((out.startsWith('"') && out.endsWith('"') && out.length > 2) ||
        (out.startsWith("'") && out.endsWith("'") && out.length > 2) ||
        (out.startsWith('“') && out.endsWith('”') && out.length > 2) ||
        (out.startsWith('「') && out.endsWith('」') && out.length > 2) ||
        (out.startsWith('『') && out.endsWith('』') && out.length > 2)) {
      out = out.slice(1, -1).trim();
    }
    if (out === prev) break;
  }
  return out;
}

// 截断标记：省略号连同包着它的方括号、圆括号一起算分隔（[...]、(...)、[…]，0.9.225 审查第 1 条）。
const QUOTE_CUT = /[[(（]\s*(?:\.{3,}|…+|⋯+)\s*[\])）]|\.{3,}|…+|⋯+/;
// markdown 加粗、斜体标记（**、__、贴着词的 * 和 _；snake_case 里的 _ 不动）。
const EMPHASIS = /\*\*|__|(?<![\w*])[*_](?=\S)|(?<=\S)[*_](?![\w*])/g;
// 同一行在原话后面的署名：— u/foo、– @x、（u/foo，日期）。
const QUOTE_ATTRIBUTION = /\s*(?:—+|–|--)\s*(?:u\/|@|r\/).*$|\s*[（(]\s*(?:u\/|@|r\/).*$/;
// 单独一行的署名或标签（**u/xxx**（r/xx，日期）：、以“译：”开头的译文行）、—— 开头的署名行，不当原话查。
const QUOTE_LABEL = /^(?:—|–|~|u\/)|^(?:译文?|翻译|Translation)\s*[:：]|^(?=.*(?:u\/|@|r\/)).*[:：]$/i;

// > 引用行里的原话：去掉编号或列表前缀；整行在 ASCII 引号里就取引号内容，否则截掉同一行的署名；标签行返回 undefined。
function blockQuote(content) {
  const line = content.replace(/^(?:\d+[.)、]|[-*+•])\s+/, '').trim();
  if (QUOTE_LABEL.test(line.replace(/[*_]/g, '').trim())) return;
  const bare = line.replace(/^[*_]+/, '');
  const close = bare.lastIndexOf('"');
  return bare.startsWith('"') && close > 0 ? bare.slice(1, close) : line.replace(QUOTE_ATTRIBUTION, '');
}

function appendAll(dst, src) {
  for (let i = 0; i < src.length; i++) dst.push(src[i]);
}

// 最终答复全文与「来源原话」小节里引用的原话：
// - 全文（跳过代码块）所有 > 引用块（含 1. > / - >，> 行里有「」“”时只取引号里的）和所有「…」— 出处单行原话，不管写在哪一节，一律纳入逐字存在核对；
// - 「来源原话」小节内未匹配固定单行写法的行，仅对行首以「开头（允许列表/编号前缀）的独立原话行提取「」纳入逐字核对；小节内其余裸「…」与非 > 行“…”+http 仅由 parseFormattedQuotes 报 format_error，不扩进 sourceQuotes；
// - 截断处分开的各段分别查，去掉空白后不足 quoteMinChars 个字符的不查；跳过独立出处行和规范兼容的译文行。
export function sourceQuotes(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const inSection = buildQuoteSectionMask(lines);
  const quotes = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const isBlock = BLOCKQUOTE_START.test(line);
    if (isBlock) {
      const block = stripBlockquotePrefix(line).trim();
      // “”只在 > 行里算原话：行文里的“”多是中文译名和说明（e2e10 “Anthropic IPO”帖下这类 8 条误报）。
      const spans = [
        ...extractCornerQuotes(block),
        ...[...block.matchAll(/“([^”]+)”/g)].map(m => m[1]),
      ];
      if (spans.length) appendAll(quotes, spans);
      else if (block) quotes.push(blockQuote(block) ?? '');
      continue;
    }
    if (matchResearchHeading(line)) continue;
    const plain = stripEmphasis(line);
    if (/^[ \t]*(?:——|—|--|来源\s*[:：]|source\s*[:：])/i.test(plain) ||
        /^(?:[（(]\s*)?(?:译文?|翻译|中文(?:大意|译文|翻译)|Translation)\s*[:：]/i.test(plain.trim())) continue;
    const smList = parseSingleLineQuotes(line);
    if (smList.length) {
      for (const sm of smList) quotes.push(sm.rawQuote);
      continue;
    }
    if (!inSection?.[i]) continue;
    if (line.replace(INLINE_LIST_PREFIX, '').trimStart().startsWith('「')) {
      const spans = extractCornerQuotes(line);
      if (spans.length) appendAll(quotes, spans);
    }
  }
  const segments = quotes
    .flatMap(q => stripOuterEmphasisAndQuotes(normalizeQuote(q)).split(QUOTE_CUT))
    .map(q => stripOuterEmphasisAndQuotes(normalizeQuote(q).replace(EMPHASIS, '')));
  return [...new Set(segments.filter(q => nonSpaceChars(q) >= RESEARCH_TASK_RULES.quoteMinChars))];
}

// 字幕类 JSON 数组判定：{text, start|offset|duration} 数组（长度 > 1）。
function isSubtitleArray(x) {
  const timing = RESEARCH_TASK_RULES.subtitleTiming;
  return Array.isArray(x) && x.length > 1 && x.every(s => typeof s?.text === 'string' && timing.some(k => typeof s[k] === 'number'));
}

// 字幕类 JSON 里各段 text 拼起来的比对键（前面加 \0，免得和整份文件的键首尾相接）；不是字幕或解析不了返回 ''。
// 迭代遍历，避免超深嵌套或大数组触发调用栈溢出。
function subtitleText(raw) {
  const timing = RESEARCH_TASK_RULES.subtitleTiming;
  if (!raw.includes('"text"') || !timing.some(k => raw.includes(`"${k}"`))) return '';
  let data;
  try { data = JSON.parse(raw); } catch { return ''; }
  const joined = [];
  const stack = [data];
  while (stack.length) {
    const x = stack.pop();
    if (Array.isArray(x)) {
      if (isSubtitleArray(x)) joined.push(x.map(s => s.text).join(' '));
      else for (let i = x.length - 1; i >= 0; i--) {
        if (x[i] && typeof x[i] === 'object') stack.push(x[i]);
      }
    } else if (x && typeof x === 'object') {
      const vals = Object.values(x);
      for (let i = vals.length - 1; i >= 0; i--) {
        if (vals[i] && typeof vals[i] === 'object') stack.push(vals[i]);
      }
    }
  }
  return joined.map(t => `\0${compareKey(t)}`).join('');
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// URL 提取（答复侧与产物侧共用）：只认 ASCII 可见字符，遇到中文、破折号、省略号、中点、箭头、假名等任何非 ASCII 字符即截断。
const RAW_URL = /https?:\/\/(?:[^\x00-\x20\x7f-\uffff<>"'`\[\]|\\]|\\[_*~()[\]-]|\[[0-9a-fA-F:]+\])+/gi;
// 采集产物里的 markdown 链接常省掉 https://（如 e2e10 的 `](bun.com/blog/bun-v1.4.5)`，含可选 title）。
const MD_BARE_URL = /\]\(<?([a-z0-9](?:[a-z0-9-]*\.)+[a-z]{2,}(?:\/(?:[^\x00-\x20\x7f-\uffff<>"'`\[\]|\\()]|\\[_*~()[\]-]|\([^\x00-\x20\x7f-\uffff()]*\))*)?)>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/gi;
const LOCAL_EXT = /\.(?:md|json|jsonl|txt|log|py|js|mjs|ps1|yml|yaml|csv)$/i;
const stripScheme = (url) => url.replace(/^https?:\/\//i, '');
function cutParenDepth(raw) {
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) { i++; continue; }
    if (i > 8 && (raw[i] === ',' || raw[i] === ';') && /^https?:\/\//i.test(raw.slice(i + 1))) return i;
    if (raw[i] === '(') depth++;
    else if (raw[i] === ')') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return raw.length;
}
function trimUrl(raw) {
  let url = raw.slice(0, cutParenDepth(raw)).replace(/\\([_*~()[\]-])/g, '$1');
  const openStack = [];
  for (let i = 0; i < url.length; i++) {
    if (url[i] === '(') openStack.push(i);
    else if (url[i] === ')' && openStack.length) openStack.pop();
  }
  if (openStack.length) url = url.slice(0, openStack[0]);
  let prev;
  do {
    prev = url;
    url = url.replace(/(?:\*\*|[*`\]}>.,;:!?'"~]+)$/, '');
  } while (url !== prev);
  return url;
}
function scanRawUrls(text) {
  const s = decodeEntities(text);
  if (!s.includes('://')) return [];
  const out = [];
  const re = new RegExp(RAW_URL.source, 'gi');
  let m;
  while ((m = re.exec(s)) !== null) {
    const cut = cutParenDepth(m[0]);
    const u = trimUrl(m[0]);
    if (u) out.push(u);
    if (cut < m[0].length) re.lastIndex = m.index + Math.max(1, cut);
  }
  return out;
}
function productUrlKeys(text) {
  const decoded = decodeEntities(text);
  const rawSet = new Set();
  for (const u of scanRawUrls(decoded)) rawSet.add(u);
  for (const m of decoded.matchAll(MD_BARE_URL)) {
    const target = trimUrl(m[1]);
    if (target && (target.includes('/') || !LOCAL_EXT.test(target))) rawSet.add(`https://${target}`);
  }
  const set = new Set();
  for (const raw of rawSet) {
    const norm = normalizeUrl(raw);
    if (norm) set.add(stripScheme(norm));
  }
  return set;
}
const isInternalHost = (host) => {
  const h = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return !h || h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' ||
    /^127(?:\.\d{1,3}){3}$/.test(h) || h === 'dsh.local' || h.endsWith('.dsh.local');
};
// 普通 URL 规范化：去掉末尾 /、# 片段、主机前 www./m./mobile./old.、twitter.com 统一成 x.com、路径 decodeURI
// （含非 ASCII 时从首个非 ASCII 字符截断并丢弃查询串，与纯 ASCII 的 RAW_URL 两侧一致）、去掉常见跟踪参数（utm_*、si、s、t、ref）。
export function normalizeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) {
    if (RESEARCH_TASK_RULES.trackingParam.test(k)) u.searchParams.delete(k);
  }
  u.searchParams.sort();
  let host = u.host.toLowerCase().replace(/^(?:www\.|m\.|mobile\.|old\.)/, '');
  if (host === 'twitter.com' || host.startsWith('twitter.com:')) host = `x.com${host.slice('twitter.com'.length)}`;
  let pathname = u.pathname;
  try { pathname = decodeURI(pathname); } catch {}
  let search = u.search;
  const nonAscii = pathname.search(/[^\x00-\x7f]/);
  if (nonAscii >= 0) {
    pathname = pathname.slice(0, nonAscii);
    search = '';
  }
  return `${u.protocol}//${host}${pathname.replace(/\/+$/, '')}${search}`;
}

function classifyUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (isInternalHost(host)) return;
  if (host === 'youtu.be') {
    const m = u.pathname.match(/^\/([A-Za-z0-9_-]{11})(?:\/|$)/);
    if (m) return { kind: 'youtube', id: m[1] };
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com')) {
    if (/^\/watch\/?$/i.test(u.pathname)) {
      const v = u.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return { kind: 'youtube', id: v };
    }
    const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/i);
    if (m) return { kind: 'youtube', id: m[1] };
  }
  if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) {
    const m = u.pathname.match(/\/status(?:es)?\/(\d+)(?:\/|$)/i);
    if (m) return { kind: 'x', id: m[1] };
  }
  if (host === 'redd.it') {
    const m = u.pathname.match(/^\/([a-z0-9]+)(?:\/|$)/i);
    if (m) return { kind: 'reddit', id: m[1].toLowerCase() };
  }
  if (host === 'reddit.com' || host.endsWith('.reddit.com')) {
    const mComment = u.pathname.match(/\/comments\/([a-z0-9]+)(?:\/[^/]+)?\/comment\/(?:t1_)?([a-z0-9]+)(?:\/|$)/i);
    if (mComment) {
      return { kind: 'reddit', id: mComment[1].toLowerCase(), commentId: mComment[2].toLowerCase() };
    }
    const m = u.pathname.match(/\/comments\/([a-z0-9]+)(?:\/[^/]+\/(?:t1_)?([a-z0-9]+))?(?:\/|$)/i);
    if (m) {
      const id = m[1].toLowerCase();
      const rawCid = m[2]?.toLowerCase();
      const commentId = rawCid && !/^(?:about|new|hot|top|rising|controversial|gilded|wiki|submit|search|comment|comments)$/.test(rawCid)
        ? rawCid : undefined;
      return commentId ? { kind: 'reddit', id, commentId } : { kind: 'reddit', id };
    }
  }
  if (host === 'news.ycombinator.com' && /^\/item\/?$/i.test(u.pathname)) {
    const id = u.searchParams.get('id');
    if (id && /^\d+$/.test(id)) return { kind: 'hn', id };
  }
  const norm = normalizeUrl(raw);
  return norm ? { kind: 'url', id: norm } : undefined;
}

function linksEqual(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'url') return stripScheme(a.id) === stripScheme(b.id);
  if (a.kind === 'reddit') return a.id === b.id && (a.commentId ?? '') === (b.commentId ?? '');
  return a.id === b.id;
}

function extractHttpUrls(text) {
  const out = [];
  for (const u of scanRawUrls(text)) {
    if (classifyUrl(u)) out.push(u);
  }
  return out;
}

// 从最后一份最终答复的全文里提取需要核对的完整 http(s) 链接（不识别裸写 ID，不查报告路径、本机路径、DSH 内部链接）。
// YouTube、X、Reddit（含可选评论 ID）、HN 按平台 ID 比对；普通 http(s) 链接按 normalizeUrl 规范化后比对。
export function answerLinks(text) {
  const seen = new Map();
  for (const u of scanRawUrls(text)) {
    const item = classifyUrl(u);
    if (!item) continue;
    const key = item.kind === 'reddit' && item.commentId ? `reddit:${item.id}:${item.commentId}` : `${item.kind}:${item.id}`;
    if (!seen.has(key)) seen.set(key, item.commentId ? { kind: item.kind, id: item.id, commentId: item.commentId } : { kind: item.kind, id: item.id });
  }
  return [...seen.values()];
}

// 固定原话格式解析器（答复侧和已验收综述报告共用）：
// - sectionOnly=true（答复侧）：全文解析所有 > 块（含 1. > / - >）和「…」— 出处单行原话，不依赖标题识别；
//   同时在「来源原话」小节内，对 >=12 非空字符的裸「…」（不看有无链接）以及非 > 行同行含 http(s) 链接的 >=12 非空字符“…”报 formatError。
// - sectionOnly=false（综述报告侧）：扫描整份报告，提取符合固定格式的（原文, 链接）对。
function cleanFormattedSegments(rawText) {
  const minChars = RESEARCH_TASK_RULES.quoteMinChars;
  const unwrapped = stripOuterEmphasisAndQuotes(normalizeQuote(rawText));
  const pieces = unwrapped.split(QUOTE_CUT)
    .map(q => stripOuterEmphasisAndQuotes(normalizeQuote(q).replace(EMPHASIS, '')))
    .filter(q => nonSpaceChars(q) >= minChars);
  const fullClean = stripOuterEmphasisAndQuotes(
    unwrapped
      .replace(new RegExp(QUOTE_CUT.source, 'g'), ' ')
      .replace(EMPHASIS, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  const segments = [...new Set(pieces)];
  return { segments, fullClean, preview: segments[0] ?? fullClean };
}

function hasTranslationInside(linesArr) {
  const transLine = RESEARCH_TASK_RULES.quoteTranslationLine;
  const inlineTrans = RESEARCH_TASK_RULES.quoteInlineTranslation;
  for (const raw of linesArr) {
    const plain = stripEmphasis(raw);
    if (transLine.test(plain.trim()) || inlineTrans.test(plain)) return true;
  }
  return false;
}

// 解析单行写法（返回数组）：[可选列表或编号前缀]「原文逐字（内部可嵌套「」/『』或不成对「/」）」[空格][出处分隔符…]
// - 单条原话以最后一个「」+ 出处分隔符」为准；
// - 同一行并列多条独立「…」原话时全部拆出并标记 multiSameLine，先报 format_error（一行只能写一条单行原话），
//   即使首条不足 12 非空字符也不提前跳过，且后续各条照常进入逐字与出处配对核对。
const INLINE_ATTR_SEP = /^[ \t]*(?:——|—|--|来源\s*[:：]|source\s*[:：])/i;
function parseSingleLineLastClose(segment) {
  for (let i = segment.length - 1; i > 0; i--) {
    if (segment[i] !== '」') continue;
    const after = segment.slice(i + 1);
    if (!INLINE_ATTR_SEP.test(stripEmphasis(after))) continue;
    return { rawQuote: segment.slice(1, i), attrPart: after.trim(), hasAttr: true };
  }
  return null;
}
function parseSingleLineQuotes(line) {
  const minChars = RESEARCH_TASK_RULES.quoteMinChars;
  const rest = line.replace(INLINE_LIST_PREFIX, '').replace(/^[ \t]+/, '');
  if (!rest.startsWith('「')) return [];
  const topSpans = [];
  let depth = 0;
  let open = -1;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '「') {
      if (depth === 0) open = i;
      depth++;
    } else if (rest[i] === '」' && depth > 0) {
      depth--;
      if (depth === 0 && open >= 0) {
        topSpans.push({ open, close: i, rawQuote: rest.slice(open + 1, i) });
        open = -1;
      }
    }
  }
  if (topSpans.length >= 2) {
    const hasAttrSep = topSpans.some((sp, idx) => {
      const nextOpen = idx + 1 < topSpans.length ? topSpans[idx + 1].open : rest.length;
      return INLINE_ATTR_SEP.test(stripEmphasis(rest.slice(sp.close + 1, nextOpen)));
    });
    const hasLongQuote = topSpans.some(sp =>
      nonSpaceChars(normalizeQuote(sp.rawQuote)) >= minChars || hasTranslationInside([sp.rawQuote]));
    const extraSpans = topSpans.slice(1).filter((sp, idx) => {
      const nextOpen = idx + 2 < topSpans.length ? topSpans[idx + 2].open : rest.length;
      const tail = rest.slice(sp.close + 1, nextOpen);
      return nonSpaceChars(normalizeQuote(sp.rawQuote)) >= minChars ||
        hasTranslationInside([sp.rawQuote]) ||
        INLINE_ATTR_SEP.test(stripEmphasis(tail));
    });
    if (hasAttrSep && hasLongQuote && extraSpans.length > 0) {
      const results = [];
      for (let k = 0; k < topSpans.length; k++) {
        const sp = topSpans[k];
        const nextOpen = k + 1 < topSpans.length ? topSpans[k + 1].open : rest.length;
        if (k === topSpans.length - 1) {
          const single = parseSingleLineLastClose(rest.slice(sp.open));
          if (single) {
            results.push({ ...single, multiSameLine: true, isFirstOnMultiLine: k === 0 });
            continue;
          }
        }
        const after = rest.slice(sp.close + 1, nextOpen).trim();
        const hasAttr = INLINE_ATTR_SEP.test(stripEmphasis(after));
        results.push({
          rawQuote: sp.rawQuote,
          attrPart: hasAttr ? after : '',
          hasAttr,
          multiSameLine: true,
          isFirstOnMultiLine: k === 0,
        });
      }
      return results;
    }
  }
  const single = parseSingleLineLastClose(rest);
  return single ? [{ ...single, multiSameLine: false, isFirstOnMultiLine: false }] : [];
}

function extractAttrLinks(text) {
  const urls = [];
  const links = [];
  const seen = new Set();
  for (const raw of extractHttpUrls(text)) {
    const c = classifyUrl(raw);
    if (!c) continue;
    const key = c.kind === 'reddit' && c.commentId ? `reddit:${c.id}:${c.commentId}` : `${c.kind}:${c.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(raw);
    links.push({ ...c, raw });
  }
  return { urls, links };
}

export function parseFormattedQuotes(text, { sectionOnly = true } = {}) {
  const attrPrefix = RESEARCH_TASK_RULES.quoteAttrPrefix;
  const transLine = RESEARCH_TASK_RULES.quoteTranslationLine;
  const minChars = RESEARCH_TASK_RULES.quoteMinChars;
  const isAttrLine = (ln) => attrPrefix.test(stripEmphasis(ln));
  const isTransLine = (ln) => transLine.test(stripEmphasis(ln).trim());
  const lines = String(text ?? '').split(/\r?\n/);
  // 答复侧（sectionOnly=true）：全文核对所有 > 引用块和「…」— 出处单行原话，防漏查不依赖标题识别；
  // 小节识别仅用于在「来源原话」小节内检查 >=12 非空字符的裸「…」（不看有无链接）与非 > 行同行含 http(s) 链接的 >=12 非空字符“…”。
  // 综述报告侧（sectionOnly=false）：全文提取符合固定格式的合法原话。
  const inSection = sectionOnly ? buildQuoteSectionMask(lines) : null;
  const items = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    // 块写法：全文任意位置的连续 > 行（首行允许列表/编号前缀 1. > / - >，续行仅认 >），出处行须紧跟在最后一行 > 后面（中间不能有空行）。
    if (BLOCKQUOTE_START.test(line)) {
      const blockStart = i;
      let blockEnd = i;
      while (blockEnd + 1 < lines.length && /^[ \t]*>/.test(lines[blockEnd + 1])) blockEnd++;
      const innerLines = [];
      const contentLines = [];
      for (let k = blockStart; k <= blockEnd; k++) {
        const inner = k === blockStart
          ? stripBlockquotePrefix(lines[k])
          : lines[k].replace(/^[ \t]*>(?:[ \t]*>)*[ \t]?/, '');
        innerLines.push(inner);
        if (!isTransLine(inner)) contentLines.push(inner);
      }
      const hasTrans = hasTranslationInside(innerLines);
      let cleaned = cleanFormattedSegments(contentLines.join(' '));
      if (!cleaned.segments.length && nonSpaceChars(cleaned.fullClean) < minChars && hasTrans) {
        cleaned = cleanFormattedSegments(innerLines.join(' '));
      }
      if (!cleaned.segments.length && nonSpaceChars(cleaned.fullClean) < minChars && !hasTrans) {
        i = blockEnd;
        continue;
      }
      const nextIdx = blockEnd + 1;
      const errors = [];
      if (hasTrans) errors.push('译文不能写进 > 行，请放在出处行之后单独一行写（译：……）');
      let urls = [];
      let links = [];
      let endLine = blockEnd;
      if (nextIdx < lines.length && isAttrLine(lines[nextIdx])) {
        endLine = nextIdx;
        i = nextIdx;
        ({ urls, links } = extractAttrLinks(lines[nextIdx]));
        if (!links.length) errors.push('出处行缺少完整的 http(s) 链接');
      } else {
        i = blockEnd;
        if (nextIdx < lines.length && lines[nextIdx].trim() === '' && nextIdx + 1 < lines.length && isAttrLine(lines[nextIdx + 1])) {
          errors.push('出处行与最后一行 > 之间不能有空行');
        } else {
          errors.push('缺出处行（须紧跟在最后一行 > 后面，以 —、——、--、来源： 或 Source: 开头并附完整 http(s) 链接）');
        }
      }
      const segments = cleaned.segments.length ? cleaned.segments : (cleaned.fullClean ? [cleaned.fullClean] : []);
      if (sectionOnly || (!errors.length && links.length)) {
        items.push({
          index: items.length + 1,
          kind: 'block',
          text: cleaned.preview,
          segments,
          url: urls[0],
          urls,
          link: links[0],
          links,
          formatError: errors.length ? errors.join('；') : null,
          startLine: blockStart,
          endLine,
        });
      }
      continue;
    }
    if (matchResearchHeading(line)) continue;
    // 规范兼容的独立译文行（含前缀加粗/斜体，如 （**译**：…）、译文：…）和独立出处行（如 **来源**：…）跳过。
    if (isTransLine(line)) continue;
    if (isAttrLine(line)) continue;
    // 单行写法：全文任意位置的「原文逐字」— 作者 · 日期 · https://完整链接（支持各类列表/编号前缀及原话内部嵌套「」/『』）
    if (line.includes('「')) {
      const smList = parseSingleLineQuotes(line);
      if (smList.length) {
        for (const sm of smList) {
          const { rawQuote, attrPart, hasAttr, multiSameLine, isFirstOnMultiLine } = sm;
          const hasTrans = hasTranslationInside([rawQuote]);
          const cleaned = cleanFormattedSegments(rawQuote);
          const isLong = cleaned.segments.length > 0 || nonSpaceChars(cleaned.fullClean) >= minChars;
          const { urls, links } = hasAttr ? extractAttrLinks(attrPart) : { urls: [], links: [] };
          const extraInline = !multiSameLine && extractCornerQuotes(attrPart)
            .some(q => nonSpaceChars(normalizeQuote(q)) >= minChars);
          const errors = [];
          if (hasTrans) errors.push('译文不能写进「」里，请放在出处行之后单独一行写（译：……）');
          if (!hasAttr) {
            errors.push('单行原话须按「原文逐字」— 作者 · 日期 · https://完整链接 格式书写，并在同行附完整 http(s) 链接');
          } else if (!links.length) {
            errors.push('出处行缺少完整的 http(s) 链接');
          }
          if (extraInline || isFirstOnMultiLine) errors.push('一行只能写一条单行原话，请分行书写');
          if (!isLong && !hasTrans && !isFirstOnMultiLine && !extraInline) continue;
          const segments = cleaned.segments.length ? cleaned.segments : (cleaned.fullClean ? [cleaned.fullClean] : []);
          if (sectionOnly || (!errors.length && links.length && !multiSameLine)) {
            items.push({
              index: items.length + 1,
              kind: 'inline',
              text: cleaned.preview,
              segments,
              url: urls[0],
              urls,
              link: links[0],
              links,
              formatError: errors.length ? errors.join('；') : null,
              startLine: i,
              endLine: i,
            });
          }
        }
        continue;
      }
    }
    if (!sectionOnly || !inSection?.[i]) continue;
    // 「来源原话」小节内未按固定格式书写的原话（只报 format_error，不扩进 sourceQuotes）：
    // (a) >=12 非空字符的裸「…」，不管有没有链接；
    // (b) 不在 > 行上、>=12 非空字符的“…”，且同一行含 http(s) 链接。
    const hasCorner = line.includes('「');
    const hasDoubleWithHttp = line.includes('“') && /https?:\/\//i.test(line) && extractHttpUrls(line).length > 0;
    if (!hasCorner && !hasDoubleWithHttp) continue;
    const rawQuotes = hasDoubleWithHttp ? extractUnformattedQuotes(line) : extractCornerQuotes(line);
    for (const rawQuote of rawQuotes) {
      const hasTrans = hasTranslationInside([rawQuote]);
      const cleaned = cleanFormattedSegments(rawQuote);
      if (!cleaned.segments.length && nonSpaceChars(cleaned.fullClean) < minChars && !hasTrans) continue;
      const reason = hasTrans
        ? '译文不能写进「」里，请放在出处行之后单独一行写（译：……）'
        : '单行原话须按「原文逐字」— 作者 · 日期 · https://完整链接 格式书写，并在同行附完整 http(s) 链接';
      const segments = cleaned.segments.length ? cleaned.segments : (cleaned.fullClean ? [cleaned.fullClean] : []);
      items.push({
        index: items.length + 1,
        kind: 'inline',
        text: cleaned.preview,
        segments,
        url: undefined,
        urls: [],
        link: undefined,
        links: [],
        formatError: reason,
        startLine: i,
        endLine: i,
      });
    }
  }
  return items;
}

// 每个文件的比对数据按 路径+mtime+大小 缓存（原话核对、链接核对、报告与采集器解析共用），文件没变就不重复读、不重复解析；
// 缓存按原始文件大小计上限（不超过 quoteMaxBytes），命中时刷新顺序（LRU），保证单次 16 MB 会话热检查不抖动。
const quoteCache = new Map();
let quoteCacheChars = 0;
function getEntryUrls(entry) {
  if (entry.urls === undefined) entry.urls = productUrlKeys(entry.text);
  return entry.urls;
}
function quoteFileEntry(file, { mtimeMs, size }) {
  const stamp = `${mtimeMs}:${size}`;
  const hit = quoteCache.get(file);
  if (hit?.stamp === stamp) {
    quoteCache.delete(file);
    quoteCache.set(file, hit);
    return hit;
  }
  const raw = readFileSync(file, 'utf8');
  const isJson = /\.jsonl?$/i.test(file);
  let text = raw;
  if (isJson && raw.includes('\\')) {
    text = unescapeJson(raw);
    if (text.includes('\\')) text = unescapeJson(text);
  }
  // JSON 产物含 HN/论坛 HTML 标签（<p>/<i>/<a> 等）时，同步生成去标签（及去段落开头 &gt; 引用符）后的比对键，避免多段评论或行内标签被前置过滤跳过。
  let htmlKey = '';
  if (isJson && /<\/?(?:p|i|b|em|strong|code|pre|br|a|span|blockquote)(?:\s|>|\/)/i.test(text)) {
    const plain = stripSimpleHtml(text);
    htmlKey = `\0${compareKey(plain)}`;
    if (/(?:<p\s*\/?>|\n)\s*(?:&gt;|>)/i.test(text)) {
      htmlKey += `\0${compareKey(stripSimpleHtml(stripHnQuoteMarkers(text)))}`;
    }
  }
  const key = compareKey(text) + htmlKey + (/\.json$/i.test(file) ? subtitleText(raw) : '');
  const linkText = text.includes('\\') ? text.replace(/\\([_\-*~()[\]])/g, '$1') : text;
  const chars = size;
  const entry = {
    stamp,
    key,
    text: linkText,
    urls: undefined,
    chars,
    isJson,
    reportQuotes: undefined,
    collectorRecords: undefined,
    youtubeIds: undefined,
  };
  if (hit) quoteCacheChars -= hit.chars;
  quoteCache.delete(file);
  quoteCache.set(file, entry);
  quoteCacheChars += chars;
  for (const [cached, old] of quoteCache) {
    if (quoteCacheChars <= RESEARCH_TASK_RULES.quoteMaxBytes || cached === file) break;
    quoteCache.delete(cached);
    quoteCacheChars -= old.chars;
  }
  return entry;
}

const normWinPath = (p) => path.win32.normalize(String(p ?? '')).toLowerCase();
const trimQuoteDir = (d) => {
  const norm = path.win32.normalize(d);
  return /^[A-Za-z]:\\$/.test(norm) ? norm : norm.replace(/[\\/]+$/, '');
};
const dirPrefixOf = (normDir) => (normDir.endsWith('\\') ? normDir.toLowerCase() : `${normDir.toLowerCase()}\\`);

// 统一目录归并（readQuoteSources、isWalkedByDirs 与 index.mjs 共用同一口径）：
// 只对本机盘符路径做规范化与完全相同路径去重，不用父目录前缀吞并深层或隐藏子目录，
// 避免 dirs 同时含父目录与深层/隐藏子目录时静默漏读，同时保留盘符根目录（如 D:\）。
export function dedupeQuoteDirs(dirs) {
  const map = new Map();
  for (const raw of dirs ?? []) {
    if (!localPath(raw)) continue;
    const norm = trimQuoteDir(raw);
    const key = dirPrefixOf(norm);
    if (!map.has(key)) map.set(key, norm);
  }
  return [...map.values()];
}

// 判断文件是否确定会被 readQuoteSources(dirs) 的目录遍历读到：
// 共用 dedupeQuoteDirs(dirs)；须匹配 quoteFiles、位于某非符号链接根目录下、中间目录层数 <= quoteDepth、
// 且路径中不含隐藏目录（. 开头）、node_modules 或符号链接。
export function isWalkedByDirs(file, dirs) {
  if (!localPath(file) || !RESEARCH_TASK_RULES.quoteFiles.test(file)) return false;
  const normFile = path.win32.normalize(file);
  const fileLower = normFile.toLowerCase();
  const { quoteDepth } = RESEARCH_TASK_RULES;
  const roots = dedupeQuoteDirs(dirs);
  for (const normDir of roots) {
    const prefix = dirPrefixOf(normDir);
    if (!fileLower.startsWith(prefix)) continue;
    const relParts = normFile.slice(prefix.length).split('\\').filter(Boolean);
    if (!relParts.length) continue;
    const interDirs = relParts.slice(0, -1);
    if (interDirs.length > quoteDepth) continue;
    if (interDirs.some(seg => seg.startsWith('.') || seg.toLowerCase() === 'node_modules')) continue;
    try {
      if (lstatSync(normDir).isSymbolicLink()) continue;
      let cur = normDir;
      let linked = false;
      for (let i = 0; i < relParts.length; i++) {
        cur = path.win32.join(cur, relParts[i]);
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || (i === relParts.length - 1 && !st.isFile())) { linked = true; break; }
      }
      if (linked) continue;
      return true;
    } catch { continue; }
  }
  return false;
}

// 读产物目录下的原话文件（和单独给出的文件 files），返回每个文件的比对键 keys、解码文本 texts、延迟计算的规范化链接集合 urls、文件缓存条目 files 和因大小上限没读的文件 skipped；整项跳过时给出 reason。
// since（毫秒）：只读这之后改过或建出的文件（mtime、birthtime 取较新的：Copy-Item、copy2、解压保留旧 mtime，0.9.226 审查建议 1），
// 更早的是别的会话的产物，不读也不算没读（e2e10 scope 写成整个 data 目录，读满 16MB 后静默跳过）。
// 只读；只认本机盘符路径，本身是 junction 或符号链接的目录、下层的链接、隐藏目录和 node_modules 都不进。
export function readQuoteSources(dirs, { since = 0, files: extra = [] } = {}) {
  const { quoteFiles, quoteDepth, quoteMaxFiles, quoteFileBytes, quoteMaxBytes } = RESEARCH_TASK_RULES;
  const roots = dedupeQuoteDirs(dirs);
  // 只有确认目录遍历一定能读到的文件才从显式 files 里排除；深度 > quoteDepth、隐藏目录、node_modules 或符号链接下的显式文件照常读取。
  const singles = dedupeQuoteDirs(extra).filter(f => quoteFiles.test(f) && !isWalkedByDirs(f, roots));
  if (!roots.length && !singles.length) return { reason: '没有本机盘符上的产物目录' };
  const keys = [];
  const texts = [];
  const fileEntries = [];
  const skipped = [];
  const seenFiles = new Set();
  const walkedDepth = new Map();
  let files = 0;
  let bytes = 0;
  const read = (file) => {
    const fileKey = normWinPath(file);
    if (seenFiles.has(fileKey)) return;
    seenFiles.add(fileKey);
    if (++files > quoteMaxFiles) throw new RangeError(`产物目录里的原话文件超过 ${quoteMaxFiles} 个`);
    try {
      const stat = statSync(file);
      if (!stat.isFile() || Math.max(stat.mtimeMs, stat.birthtimeMs) < since) return;
      if (stat.size > quoteFileBytes) return void skipped.push({ file, why: `单个文件超过 ${quoteFileBytes} 字节` });
      if (bytes + stat.size > quoteMaxBytes) return void skipped.push({ file, why: `本次合计读入超过 ${quoteMaxBytes} 字节` });
      const entry = quoteFileEntry(file, stat);
      keys.push(entry.key);
      texts.push(entry.text);
      fileEntries.push({ file, entry });
      bytes += stat.size;
    } catch (error) {
      if (error?.code !== 'ENOENT') skipped.push({ file, why: `读取失败（${error?.code ?? error?.message ?? 'unknown'}）` });
    }
  };
  const walk = (dir, depth) => {
    const dirKey = dirPrefixOf(trimQuoteDir(dir));
    const prevDepth = walkedDepth.get(dirKey);
    if (prevDepth !== undefined && prevDepth <= depth) return;
    walkedDepth.set(dirKey, depth);
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (error) {
      if (error?.code !== 'ENOENT') skipped.push({ file: dir, why: `目录读取失败（${error?.code ?? error?.message ?? 'unknown'}）` });
      return;
    }
    for (const entry of entries) {
      const file = path.win32.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < quoteDepth && !entry.name.startsWith('.') && entry.name.toLowerCase() !== 'node_modules') walk(file, depth + 1);
      } else if (entry.isFile() && quoteFiles.test(entry.name)) read(file);
    }
  };
  try {
    for (const file of singles) read(file);
    for (const dir of roots) {
      try { if (lstatSync(dir).isSymbolicLink()) { skipped.push({ file: dir, why: '目录是 junction 或符号链接，不跟进' }); continue; } }
      catch (error) {
        if (error?.code !== 'ENOENT') skipped.push({ file: dir, why: `目录读取失败（${error?.code ?? error?.message ?? 'unknown'}）` });
        continue;
      }
      walk(dir, 0);
    }
  } catch (error) {
    if (error instanceof RangeError) return { reason: error.message };
    throw error;
  }
  if (!keys.length) return { reason: '产物目录读不到或没有可读的原话文件', skipped };
  return {
    keys,
    texts,
    get urls() { return fileEntries.map(f => getEntryUrls(f.entry)); },
    files: fileEntries,
    skipped,
  };
}

// 最终答复来源原话里、在本会话产物里逐字找不到的原话。没有原话就不读盘；产物读不到、整项跳过，或有找不到的原话
// 而有文件因上限没读（原话可能在里面）时返回 []，不退回。log 收跳过原因，一次一行。options 同 readQuoteSources（since、files、sources）。
export function unverifiedQuotes(text, dirs, log = () => {}, options) {
  const quotes = sourceQuotes(text);
  if (!quotes.length) return [];
  const { keys, skipped = [], reason } = options?.sources ?? readQuoteSources(dirs, options);
  if (!options?.sources) for (const { file, why } of skipped) log(`来源原话核对没读 ${file}：${why}`);
  if (reason) {
    log(`来源原话核对跳过：${reason}`);
    return [];
  }
  const missing = quotes.filter(q => { const key = compareKey(q); return !keys.some(k => k.includes(key)); });
  if (missing.length && skipped.length) {
    log(`来源原话核对跳过：${missing.length} 条原话没找到，但有 ${skipped.length} 个文件或目录没读，这次不退回`);
    return [];
  }
  return missing;
}

function hasLinkInSources({ kind, id, commentId }, texts, files, urls) {
  if (kind === 'url') {
    const key = stripScheme(id);
    if (Array.isArray(files)) return files.some(({ entry }) => getEntryUrls(entry).has(key));
    return (urls ?? []).some(set => set.has(key));
  }
  if (kind === 'youtube') return texts.some(t => t.includes(id));
  if (kind === 'x' || kind === 'hn') {
    const re = new RegExp(`(?<!\\d)${id}(?!\\d)`);
    return texts.some(t => re.test(t));
  }
  if (kind === 'reddit') {
    const rePost = new RegExp(`(?<![A-Za-z0-9])${escapeRe(id)}(?![A-Za-z0-9])`, 'i');
    if (!texts.some(t => rePost.test(t))) return false;
    if (!commentId) return true;
    const reCid = new RegExp(`(?<![A-Za-z0-9])${escapeRe(commentId)}(?![A-Za-z0-9])`, 'i');
    return texts.some(t => reCid.test(t));
  }
  return false;
}

// 最终答复里的完整 http(s) 链接、在本会话产物里找不到的项。复用原话核对的产物读取和缓存；
// 没有链接就不读盘；产物读不到、整项跳过，或有找不到的项而有文件因上限没读时不退回。
export function unverifiedLinks(text, dirs, log = () => {}, options) {
  const items = answerLinks(text);
  if (!items.length) return [];
  const sources = options?.sources ?? readQuoteSources(dirs, options);
  const { texts, files, skipped = [], reason } = sources;
  if (!options?.sources) for (const { file, why } of skipped) log(`链接核对没读 ${file}：${why}`);
  if (reason) {
    log(`链接核对跳过：${reason}`);
    return [];
  }
  const missing = items
    .filter(item => !hasLinkInSources(item, texts, files, files ? undefined : sources.urls))
    .map(item => (item.kind === 'reddit' && item.commentId ? `${item.id}/comment/${item.commentId}` : item.id));
  if (missing.length && skipped.length) {
    log(`链接核对跳过：${missing.length} 个链接没找到，但有 ${skipped.length} 个文件或目录没读，这次不退回`);
    return [];
  }
  return missing;
}

// --- 原话与链接固定格式配对核对（0.9.228：a. 已验收综述报告 -> b. 已知采集器精确解析 -> c. 未知格式仅核链接存在） ---
const isValidHttpUrl = (s) => typeof s === 'string' && /^https?:\/\//i.test(s) && Boolean(classifyUrl(s));
const isRedditUrl = (s) => typeof s === 'string' && /^https?:\/\/(?:[^/]+\.)?(?:reddit\.com|redd\.it)\//i.test(s);
const isXUrl = (s) => typeof s === 'string' && /^https?:\/\/(?:[^/]+\.)?(?:x\.com|twitter\.com)\//i.test(s);
const isYtUrl = (s) => typeof s === 'string' && /^https?:\/\/(?:[^/]+\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\//i.test(s);

function fullRedditUrl(raw) {
  if (typeof raw !== 'string') return;
  const s = raw.trim();
  if (!s) return;
  if (/^\/r\/[^/\s]+/i.test(s)) return `https://www.reddit.com${s}`;
  if (/^https?:\/\//i.test(s)) return s;
  return;
}

function stripT3(raw) {
  if (typeof raw !== 'string') return;
  const m = raw.trim().match(/^t3_([a-z0-9]{5,10})$/i);
  return m ? m[1].toLowerCase() : undefined;
}

function stripT1(raw) {
  if (typeof raw !== 'string') return;
  const m = raw.trim().match(/^t1_([a-z0-9]+)$/i);
  return m ? m[1].toLowerCase() : undefined;
}

function extractRedditPostId(raw) {
  if (typeof raw !== 'string') return;
  const m = raw.match(/\/comments\/([a-z0-9]{5,10})(?:\/|$)/i);
  return m ? m[1].toLowerCase() : undefined;
}

function redditPostUrl(id, subreddit) {
  const pid = stripT3(String(id ?? '')) ?? (/^[a-z0-9]{5,10}$/i.test(String(id ?? '')) ? String(id).toLowerCase() : undefined);
  if (!pid) return;
  const sub = typeof subreddit === 'string' ? subreddit.replace(/^r\//i, '').trim() : '';
  return sub ? `https://www.reddit.com/r/${sub}/comments/${pid}/` : `https://www.reddit.com/comments/${pid}/`;
}

function redditCommentUrl(pid, cid, subreddit) {
  if (!pid || !cid) return;
  const cleanCid = String(cid).replace(/^t1_/i, '').toLowerCase();
  if (!/^[a-z0-9]+$/i.test(cleanCid)) return;
  const sub = typeof subreddit === 'string' ? subreddit.replace(/^r\//i, '').trim() : '';
  return sub
    ? `https://www.reddit.com/r/${sub}/comments/${pid}/comment/${cleanCid}/`
    : `https://www.reddit.com/comments/${pid}/comment/${cleanCid}/`;
}

function collectRedditParentUrls(ownCid, parentId, parentMap, pid, postUrl, subreddit) {
  const urls = [];
  if (postUrl) urls.push(postUrl);
  else if (pid) urls.push(redditPostUrl(pid, subreddit));
  let cur = stripT1(parentId);
  const seen = new Set(ownCid ? [String(ownCid).replace(/^t1_/i, '').toLowerCase()] : []);
  let steps = 0;
  while (cur && !seen.has(cur) && steps++ < 50) {
    seen.add(cur);
    if (pid) {
      const u = redditCommentUrl(pid, cur, subreddit);
      if (u) urls.push(u);
    }
    cur = parentMap ? stripT1(parentMap.get(cur)) : undefined;
  }
  return urls.filter(Boolean);
}

function xStatusUrl(id, author) {
  const sid = String(id ?? '').trim();
  if (!/^\d{15,20}$/.test(sid)) return;
  const handle = typeof author === 'string' ? author.replace(/^@/, '').trim() : '';
  return `https://x.com/${handle || 'i'}/status/${sid}`;
}

function ytWatchUrl(id) {
  const vid = String(id ?? '').trim();
  return /^[A-Za-z0-9_-]{11}$/.test(vid) ? `https://www.youtube.com/watch?v=${vid}` : undefined;
}

function hnItemUrl(id) {
  const sid = String(id ?? '').trim();
  return /^\d{5,10}$/.test(sid) ? `https://news.ycombinator.com/item?id=${sid}` : undefined;
}

function joinParts(parts) {
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (typeof p === 'string' && p.trim()) out.push(p);
  }
  return out.join('\n');
}

function stripSimpleHtml(s) {
  return String(s ?? '').replace(/<\/?(?:p|i|b|em|strong|code|pre|br|a|span|blockquote)(?:\s+[^>]*)?\s*\/?>/gi, ' ');
}

function stripHnQuoteMarkers(s) {
  return String(s ?? '').replace(/(?:^|<p\s*\/?>|\n)[ \t]*(?:&gt;|>)+[ \t]?/gi, ' ');
}

function hnText(parts) {
  const raw = joinParts(parts);
  if (!raw) return '';
  if (!raw.includes('<') && !/(?:^|\n)[ \t]*(?:&gt;|>)/.test(raw)) return raw;
  const plain = stripSimpleHtml(raw);
  const dequoted = stripSimpleHtml(stripHnQuoteMarkers(raw));
  return dequoted !== plain ? `${raw}\0${plain}\0${dequoted}` : `${raw}\0${plain}`;
}

function pushCollectorRecord(out, text, url, parentUrls) {
  if (typeof text !== 'string' || !text.trim()) return;
  // 与答复侧保持统一口径：按去掉空白后的字符数判断是否达到 12 字符下限；
  // 先算一次 compareKey，长度 >= min*2 且不含 \0 时直接短路，零额外字符串分配。
  const key = compareKey(text);
  const min = RESEARCH_TASK_RULES.quoteMinChars;
  if (key.length < min * 2 || key.includes('\0')) {
    const sep = text.indexOf('\0');
    const plain = sep >= 0 ? text.slice(0, sep) : text;
    if (!hasMinNonSpaceChars(normalizeQuote(plain), min)) return;
  }
  const u1 = typeof url === 'string' ? trimUrl(url) : undefined;
  const l1 = u1 ? classifyUrl(u1) : undefined;
  const rawParents = Array.isArray(parentUrls) ? parentUrls : (parentUrls ? [parentUrls] : []);
  const parentLinks = [];
  for (let i = 0; i < rawParents.length; i++) {
    const pu = typeof rawParents[i] === 'string' ? trimUrl(rawParents[i]) : undefined;
    const pl = pu ? classifyUrl(pu) : undefined;
    if (!pl) continue;
    if (l1 && linksEqual(l1, pl)) continue;
    if (parentLinks.some(existing => linksEqual(existing, pl))) continue;
    parentLinks.push({ ...pl, raw: pu });
  }
  if (l1) {
    out.push({
      key,
      url: u1,
      link: { ...l1, raw: u1 },
      parentUrl: parentLinks[0]?.raw,
      parentLink: parentLinks[0],
      parentLinks,
    });
  } else if (parentLinks.length) {
    const [first, ...rest] = parentLinks;
    out.push({
      key,
      url: first.raw,
      link: first,
      parentUrl: rest[0]?.raw,
      parentLink: rest[0],
      parentLinks: rest,
    });
  }
}

// 解包 playwright-mychrome MCP JSON-RPC 外壳（{ result: { content: [{ text: "### Result\r?\n{...}" }] } }）。
function unwrapMcpResult(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const res = obj.result && typeof obj.result === 'object' ? obj.result : obj;
  const text = Array.isArray(res?.content) ? res.content[0]?.text : undefined;
  if (typeof text !== 'string') return obj;
  const markerMatch = text.match(/### Result\r?\n/);
  const slice = (markerMatch ? text.slice(markerMatch.index + markerMatch[0].length) : text).trimStart();
  if (!slice.startsWith('{') && !slice.startsWith('[')) return obj;
  try { return JSON.parse(slice); } catch {}
  const nextMatch = slice.match(/\r?\n### /);
  if (nextMatch && nextMatch.index > 0) {
    try { return JSON.parse(slice.slice(0, nextMatch.index)); } catch {}
  }
  return obj;
}

// 1) last30days engine.json（含 *-raw.json）：items_by_source 下各源条目、评论（含 permalink / url）和字幕。
function extractLast30DaysEngine(root, out) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return false;
  const bySource = root.items_by_source;
  if (!bySource || typeof bySource !== 'object' || Array.isArray(bySource)) return false;
  for (const [source, items] of Object.entries(bySource)) {
    if (!Array.isArray(items)) continue;
    const src = source.toLowerCase();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== 'object') continue;
      const itemSrc = String(item.source ?? src).toLowerCase();
      let itemUrl;
      let altUrl;
      if (itemSrc === 'hackernews' || itemSrc === 'hn') {
        const hnUrl = (typeof item.metadata?.hn_url === 'string' && isValidHttpUrl(item.metadata.hn_url))
          ? item.metadata.hn_url
          : hnItemUrl(item.item_id ?? item.id);
        itemUrl = hnUrl ?? (isValidHttpUrl(item.url) ? item.url : undefined);
        altUrl = hnUrl && isValidHttpUrl(item.url) && item.url !== hnUrl ? item.url : undefined;
      } else if (itemSrc === 'youtube') {
        itemUrl = (isYtUrl(item.url) ? item.url : undefined) ?? ytWatchUrl(item.video_id ?? item.videoId ?? item.item_id ?? item.id);
      } else if (itemSrc === 'x' || itemSrc === 'twitter') {
        itemUrl = (isXUrl(item.url) ? item.url : undefined) ?? xStatusUrl(item.id ?? item.item_id, item.author);
      } else if (itemSrc === 'reddit') {
        itemUrl = fullRedditUrl(item.url ?? item.permalink) ?? redditPostUrl(item.id ?? item.item_id, item.subreddit);
      } else {
        itemUrl = isValidHttpUrl(item.url) ? item.url : undefined;
      }
      const parts = [
        item.title,
        item.description,
        item.body,
        item.snippet,
        item.text,
        item.legacy?.full_text,
      ];
      if (Array.isArray(item.metadata?.transcript_highlights)) appendAll(parts, item.metadata.transcript_highlights);
      if (Array.isArray(item.metadata?.comment_insights)) appendAll(parts, item.metadata.comment_insights);
      const itemText = (itemSrc === 'hackernews' || itemSrc === 'hn') ? hnText(parts) : joinParts(parts);
      pushCollectorRecord(out, itemText, itemUrl, altUrl);
      const subArr = isSubtitleArray(item.transcript) ? item.transcript
        : isSubtitleArray(item.transcript?.segments) ? item.transcript.segments
        : isSubtitleArray(item.segments) ? item.segments : undefined;
      if (subArr) {
        const segTexts = [];
        for (let j = 0; j < subArr.length; j++) segTexts.push(subArr[j].text);
        pushCollectorRecord(out, segTexts.join(' '), itemUrl, altUrl);
      }
      const commentLists = [item.metadata?.top_comments, item.top_comments, item.comments];
      for (const list of commentLists) {
        if (!Array.isArray(list)) continue;
        for (let j = 0; j < list.length; j++) {
          const c = list[j];
          if (!c || typeof c !== 'object') continue;
          const cText = (itemSrc === 'hackernews' || itemSrc === 'hn')
            ? hnText([c.body, c.excerpt, c.text])
            : joinParts([c.body, c.excerpt, c.text]);
          const cUrl = fullRedditUrl(c.url ?? c.permalink) ?? (isValidHttpUrl(c.url) ? c.url : undefined) ?? itemUrl;
          pushCollectorRecord(out, cText, cUrl, itemUrl);
        }
      }
    }
  }
  return true;
}

// 2) reddit_capture 原始输出与规范化输出（captures/*-capture.json、nav*.payload.json、normalized/*-comments.json、merged-*.json、parsed/post-*.json、post-*.json、verified-summary.json）。
function extractRedditCapture(root, out) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return false;
  let matched = false;
  if (Array.isArray(root.responses) && root.responses.some(r => r && (Array.isArray(r.posts) || Array.isArray(r.comments)))) {
    matched = true;
    const rootPostId = extractRedditPostId(root.url);
    // 先汇总本文件所有评论的 parentId 映射以构建完整父链。
    const parentMap = new Map();
    for (let i = 0; i < root.responses.length; i++) {
      const comments = root.responses[i]?.comments;
      if (!Array.isArray(comments)) continue;
      for (let j = 0; j < comments.length; j++) {
        const c = comments[j];
        const a = c?.attributes ?? {};
        const cid = stripT1(a.thingid) ?? (typeof c?.id === 'string' ? c.id.replace(/^t1_/i, '').toLowerCase() : undefined);
        const pidRef = a.parentid ?? c?.parent_id;
        if (cid && typeof pidRef === 'string') parentMap.set(cid, pidRef);
      }
    }
    for (let i = 0; i < root.responses.length; i++) {
      const resp = root.responses[i];
      if (!resp || typeof resp !== 'object') continue;
      const respUrl = fullRedditUrl(resp.endpoint) ?? (isRedditUrl(root.url) ? root.url : undefined);
      const respPid = extractRedditPostId(resp.endpoint) ?? rootPostId;
      if (Array.isArray(resp.posts)) {
        for (let j = 0; j < resp.posts.length; j++) {
          const p = resp.posts[j];
          if (!p || typeof p !== 'object') continue;
          const a = p.attributes ?? {};
          const pUrl = fullRedditUrl(a.permalink) ?? redditPostUrl(a.id) ?? respUrl;
          pushCollectorRecord(out, joinParts([a['post-title'], p.title, p.body]), pUrl);
        }
      }
      if (Array.isArray(resp.comments)) {
        for (let j = 0; j < resp.comments.length; j++) {
          const c = resp.comments[j];
          if (!c || typeof c !== 'object') continue;
          const a = c.attributes ?? {};
          const pid = stripT3(a.postid) ?? extractRedditPostId(a.permalink) ?? respPid;
          const postUrl = (pid ? `https://www.reddit.com/comments/${pid}/` : undefined) ?? respUrl;
          const cid = stripT1(a.thingid) ?? (typeof c.id === 'string' ? c.id.replace(/^t1_/i, '').toLowerCase() : undefined);
          const cUrl = fullRedditUrl(a.permalink) ?? redditCommentUrl(pid, cid) ?? postUrl;
          const parents = collectRedditParentUrls(cid, a.parentid ?? c.parent_id, parentMap, pid, postUrl);
          pushCollectorRecord(out, joinParts([c.body, c.text]), cUrl, parents);
        }
      }
    }
  }
  if (root.platform === 'Reddit' && Array.isArray(root.records)) {
    matched = true;
    const rootPid = stripT3(root.root_id);
    const parentMap = new Map();
    for (let i = 0; i < root.records.length; i++) {
      const r = root.records[i];
      const cid = stripT1(r?.fullname) ?? (typeof r?.id === 'string' ? r.id.replace(/^t1_/i, '').toLowerCase() : undefined);
      if (cid && typeof r?.parent_id === 'string') parentMap.set(cid, r.parent_id);
    }
    for (let i = 0; i < root.records.length; i++) {
      const r = root.records[i];
      if (!r || typeof r !== 'object') continue;
      const pid = rootPid ?? extractRedditPostId(r.url) ?? extractRedditPostId(r.source_endpoint) ?? stripT3(r.parent_id);
      const postUrl = fullRedditUrl(r.source_endpoint) ?? (pid ? `https://www.reddit.com/comments/${pid}/` : undefined);
      const cid = stripT1(r.fullname) ?? (typeof r.id === 'string' && !stripT3(r.fullname ?? r.id) ? r.id.replace(/^t1_/i, '').toLowerCase() : undefined);
      const recUrl = fullRedditUrl(r.url ?? r.permalink) ?? redditCommentUrl(pid, cid) ?? postUrl;
      const parents = collectRedditParentUrls(cid, r.parent_id, parentMap, pid, postUrl);
      pushCollectorRecord(out, joinParts([r.title, r.text, r.body]), recUrl, parents);
    }
  }
  if (root.post && typeof root.post === 'object' &&
      (stripT3(root.post.id) || isRedditUrl(root.post.permalink) || isRedditUrl(root.post.url) || typeof root.post.subreddit === 'string')) {
    matched = true;
    const p = root.post;
    const pid = stripT3(p.id) ?? extractRedditPostId(p.permalink ?? p.url) ?? (/^[a-z0-9]{5,10}$/i.test(String(p.id ?? '')) ? String(p.id).toLowerCase() : undefined);
    const postUrl = fullRedditUrl(p.permalink ?? p.url) ?? redditPostUrl(p.id, p.subreddit);
    pushCollectorRecord(out, joinParts([p.title, p.body, p.selftext]), postUrl);
    if (Array.isArray(root.comments)) {
      const parentMap = new Map();
      for (let i = 0; i < root.comments.length; i++) {
        const c = root.comments[i];
        const cid = stripT1(c?.fullname) ?? (typeof c?.id === 'string' ? c.id.replace(/^t1_/i, '').toLowerCase() : undefined);
        if (cid && typeof c?.parent_id === 'string') parentMap.set(cid, c.parent_id);
      }
      for (let i = 0; i < root.comments.length; i++) {
        const c = root.comments[i];
        if (!c || typeof c !== 'object') continue;
        const cid = stripT1(c.fullname) ?? (typeof c.id === 'string' ? c.id.replace(/^t1_/i, '').toLowerCase() : undefined);
        const cUrl = fullRedditUrl(c.url ?? c.permalink) ?? redditCommentUrl(pid, cid, p.subreddit) ?? postUrl;
        const parents = collectRedditParentUrls(cid, c.parent_id, parentMap, pid, postUrl, p.subreddit);
        pushCollectorRecord(out, joinParts([c.text, c.body]), cUrl, parents);
      }
    }
  }
  if (root.platform === 'Reddit' && !Array.isArray(root.records) && (typeof root.title === 'string' || typeof root.body === 'string')) {
    matched = true;
    const pid = stripT3(root.fullname ?? root.id) ?? extractRedditPostId(root.url ?? root.permalink) ?? (/^[a-z0-9]{5,10}$/i.test(String(root.id ?? '')) ? String(root.id).toLowerCase() : undefined);
    const postUrl = fullRedditUrl(root.url ?? root.permalink) ?? redditPostUrl(root.fullname ?? root.id, root.subreddit);
    pushCollectorRecord(out, joinParts([root.title, root.body]), postUrl);
    if (Array.isArray(root.comments)) {
      const parentMap = new Map();
      for (let i = 0; i < root.comments.length; i++) {
        const c = root.comments[i];
        const cid = stripT1(c?.fullname) ?? (typeof c?.id === 'string' ? c.id.replace(/^t1_/i, '').toLowerCase() : undefined);
        if (cid && typeof c?.parent_id === 'string') parentMap.set(cid, c.parent_id);
      }
      for (let i = 0; i < root.comments.length; i++) {
        const c = root.comments[i];
        if (!c || typeof c !== 'object') continue;
        const cid = stripT1(c.fullname) ?? (typeof c.id === 'string' ? c.id.replace(/^t1_/i, '').toLowerCase() : undefined);
        const cUrl = fullRedditUrl(c.url ?? c.permalink) ?? redditCommentUrl(pid, cid, root.subreddit) ?? postUrl;
        const parents = collectRedditParentUrls(cid, c.parent_id, parentMap, pid, postUrl, root.subreddit);
        pushCollectorRecord(out, joinParts([c.text, c.body]), cUrl, parents);
      }
    }
  }
  for (const key of ['in_window_posts', 'historical_posts']) {
    const arr = root[key];
    if (!Array.isArray(arr) || !arr.some(p => p && (isRedditUrl(p.url) || stripT3(p.fullname)))) continue;
    matched = true;
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i];
      if (!p || typeof p !== 'object') continue;
      const pUrl = fullRedditUrl(p.url ?? p.permalink) ?? redditPostUrl(p.fullname ?? p.id, p.subreddit);
      pushCollectorRecord(out, joinParts([p.title, p.body, p.selftext]), pUrl);
    }
  }
  return matched;
}

// 3) Arctic Shift / Reddit API JSON（Listing 树、{ data: [...] }、裸数组或单条 post/comment 对象，comment 用 link_id 指回主帖并保留父链）。
function isArcticRedditItem(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  if (typeof x.link_id === 'string' && /^t3_[a-z0-9]+$/i.test(x.link_id)) return true;
  if (typeof x.permalink === 'string' && /^\/r\/[^/\s]+\/comments\//i.test(x.permalink)) return true;
  if (typeof x.subreddit === 'string' && (typeof x.body === 'string' || typeof x.selftext === 'string' || typeof x.title === 'string')) return true;
  return false;
}

function extractRedditArcticOrApi(root, out) {
  if (!root || typeof root !== 'object') return false;
  if (root.kind === 'Listing' || (Array.isArray(root) && root.length > 0 && root.every(x => x?.kind === 'Listing'))) {
    const stack = [];
    if (Array.isArray(root)) {
      for (let i = root.length - 1; i >= 0; i--) stack.push({ node: root[i], postUrl: undefined, ancestors: [] });
    } else {
      stack.push({ node: root, postUrl: undefined, ancestors: [] });
    }
    let discoveredPostUrl;
    while (stack.length) {
      const { node, postUrl, ancestors } = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.kind === 'Listing' && Array.isArray(node.data?.children)) {
        const ch = node.data.children;
        for (let i = ch.length - 1; i >= 0; i--) stack.push({ node: ch[i], postUrl: postUrl ?? discoveredPostUrl, ancestors });
      } else if (node.kind === 't3' && node.data && typeof node.data === 'object') {
        const d = node.data;
        const pUrl = fullRedditUrl(d.permalink) ?? redditPostUrl(d.id, d.subreddit);
        if (pUrl && !discoveredPostUrl) discoveredPostUrl = pUrl;
        pushCollectorRecord(out, joinParts([d.title, d.selftext]), pUrl);
      } else if (node.kind === 't1' && node.data && typeof node.data === 'object') {
        const d = node.data;
        const pid = stripT3(d.link_id) ?? extractRedditPostId(d.permalink) ?? stripT3(d.parent_id);
        const parentUrl = postUrl ?? discoveredPostUrl ?? (pid ? redditPostUrl(pid, d.subreddit) : undefined);
        const cid = typeof d.id === 'string' ? d.id.replace(/^t1_/i, '').toLowerCase() : undefined;
        const cUrl = fullRedditUrl(d.permalink) ?? redditCommentUrl(pid, cid, d.subreddit) ?? parentUrl;
        const parentUrls = [...(parentUrl ? [parentUrl] : []), ...ancestors];
        pushCollectorRecord(out, d.body, cUrl, parentUrls);
        if (d.replies && typeof d.replies === 'object') {
          stack.push({ node: d.replies, postUrl: parentUrl, ancestors: cUrl ? [...ancestors, cUrl] : ancestors });
        }
      }
    }
    return true;
  }
  const list = Array.isArray(root) ? root
    : (Array.isArray(root.data) && root.ok !== true ? root.data : (isArcticRedditItem(root) ? [root] : null));
  if (!list || !list.some(isArcticRedditItem)) return false;
  const parentMap = new Map();
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    const cid = typeof x?.id === 'string' ? x.id.replace(/^t1_/i, '').toLowerCase() : undefined;
    if (cid && typeof x?.parent_id === 'string') parentMap.set(cid, x.parent_id);
  }
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (!isArcticRedditItem(x)) continue;
    const isComment = typeof x.link_id === 'string' ||
      (typeof x.body === 'string' && !('title' in x) && !('selftext' in x));
    if (isComment) {
      const pid = stripT3(x.link_id) ?? extractRedditPostId(x.permalink) ?? stripT3(x.parent_id);
      const postUrl = pid ? redditPostUrl(pid, x.subreddit) : undefined;
      const cid = typeof x.id === 'string' ? x.id.replace(/^t1_/i, '').toLowerCase() : '';
      const fallbackCommentUrl = redditCommentUrl(pid, cid, x.subreddit) ?? postUrl;
      const cUrl = fullRedditUrl(x.permalink) ?? (isRedditUrl(x.url) ? x.url : undefined) ?? fallbackCommentUrl;
      const parents = collectRedditParentUrls(cid, x.parent_id, parentMap, pid, postUrl, x.subreddit);
      pushCollectorRecord(out, x.body, cUrl, parents);
    } else {
      const pid = stripT3(x.id) ?? extractRedditPostId(x.permalink) ?? x.id;
      const pUrl = fullRedditUrl(x.permalink) ?? (isRedditUrl(x.url) ? x.url : undefined) ?? redditPostUrl(pid, x.subreddit);
      pushCollectorRecord(out, joinParts([x.title, x.selftext, x.body]), pUrl);
    }
  }
  return true;
}

// 4) HN Algolia / Firebase / tree / stories-selected / summary JSON（story、comment；comment 用 story_id 或沿父级继承主帖链接）。
function extractHnAlgolia(root, out) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return false;
  if (Array.isArray(root.hits)) {
    let any = false;
    for (let i = 0; i < root.hits.length; i++) {
      const hit = root.hits[i];
      if (!hit || typeof hit !== 'object') continue;
      const ownUrl = hnItemUrl(hit.objectID ?? hit.id);
      if (!ownUrl) continue;
      if (hit.story_id == null && hit.comment_text == null && hit.story_text == null &&
          !Array.isArray(hit._tags) && !('points' in hit) && !('num_comments' in hit)) continue;
      any = true;
      const storyUrl = hnItemUrl(hit.story_id);
      const isComment = hit.comment_text != null || (Array.isArray(hit._tags) && hit._tags.includes('comment'));
      if (isComment) {
        pushCollectorRecord(out, hnText([hit.comment_text, hit.text]), ownUrl, storyUrl);
      } else {
        pushCollectorRecord(out, hnText([hit.title, hit.story_text, hit.text]), ownUrl, isValidHttpUrl(hit.url) ? hit.url : undefined);
      }
    }
    if (any) return true;
  }
  // hn/stories-selected.json: { platform: "Hacker News", records: [...] }
  if (Array.isArray(root.records) && (root.platform === 'Hacker News' || root.records.some(r => r?.platform === 'Hacker News'))) {
    for (let i = 0; i < root.records.length; i++) {
      const r = root.records[i];
      if (!r || typeof r !== 'object') continue;
      const ownUrl = (typeof r.hn_url === 'string' && isValidHttpUrl(r.hn_url) ? r.hn_url : undefined) ?? hnItemUrl(r.id ?? r.objectID);
      const parents = [hnItemUrl(r.story_id), hnItemUrl(r.parent_id), isValidHttpUrl(r.external_url) ? r.external_url : undefined, isValidHttpUrl(r.url) ? r.url : undefined].filter(Boolean);
      pushCollectorRecord(out, hnText([r.title, r.text, r.comment_text, r.story_text]), ownUrl, parents);
    }
    return true;
  }
  // zed-editor-hn/summary.json: { relevant_stories: [...], rejected_stories: [...] }
  let summaryMatched = false;
  for (const key of ['relevant_stories', 'rejected_stories']) {
    const arr = root[key];
    if (!Array.isArray(arr) || !arr.some(s => s && (hnItemUrl(s.objectID ?? s.id) || (typeof s.hn_url === 'string' && s.hn_url.includes('news.ycombinator.com'))))) continue;
    summaryMatched = true;
    for (let i = 0; i < arr.length; i++) {
      const s = arr[i];
      if (!s || typeof s !== 'object') continue;
      const ownUrl = (typeof s.hn_url === 'string' && isValidHttpUrl(s.hn_url) ? s.hn_url : undefined) ?? hnItemUrl(s.objectID ?? s.id);
      const extUrl = isValidHttpUrl(s.url) ? s.url : undefined;
      pushCollectorRecord(out, hnText([s.title, s.story_text, s.text]), ownUrl, extUrl);
    }
  }
  if (summaryMatched) return true;
  if (Array.isArray(root.nodes) && (hnItemUrl(root.story_id) || (typeof root.hn_url === 'string' && root.hn_url.includes('news.ycombinator.com')))) {
    const storyUrl = (isValidHttpUrl(root.hn_url) ? root.hn_url : undefined) ?? hnItemUrl(root.story_id);
    for (let i = 0; i < root.nodes.length; i++) {
      const n = root.nodes[i];
      if (!n || typeof n !== 'object') continue;
      const ownUrl = hnItemUrl(n.id) ?? storyUrl;
      if (n.type === 'comment' || (!n.title && n.text)) {
        pushCollectorRecord(out, hnText([n.text, n.comment_text]), ownUrl, storyUrl);
      } else {
        const ext = isValidHttpUrl(n.url) ? n.url : (isValidHttpUrl(root.external_url) ? root.external_url : storyUrl);
        pushCollectorRecord(out, hnText([n.title, n.text]), ownUrl, ext);
      }
    }
    return true;
  }
  const rootOwnUrl = (typeof root.hn_url === 'string' && isValidHttpUrl(root.hn_url) ? root.hn_url : undefined) ?? hnItemUrl(root.id);
  const looksLikeHnItem = Boolean(rootOwnUrl) && (
    Array.isArray(root.children) ||
    typeof root.hn_url === 'string' ||
    ['story', 'comment', 'poll', 'job'].includes(root.type) ||
    Array.isArray(root.kids) ||
    hnItemUrl(root.story_id) != null
  );
  if (!looksLikeHnItem) return false;
  const rootStoryUrl = hnItemUrl(root.story_id) ??
    ((root.type === 'story' || Array.isArray(root.children) || typeof root.hn_url === 'string') ? rootOwnUrl : undefined);
  const stack = [{ node: root, inheritedStoryUrl: rootStoryUrl }];
  while (stack.length) {
    const { node: n, inheritedStoryUrl } = stack.pop();
    if (!n || typeof n !== 'object') continue;
    const ownUrl = (typeof n.hn_url === 'string' && isValidHttpUrl(n.hn_url) ? n.hn_url : undefined) ?? hnItemUrl(n.id ?? n.objectID);
    const storyUrl = hnItemUrl(n.story_id) ?? inheritedStoryUrl;
    const isComment = n.type === 'comment' || (!n.title && (typeof n.text === 'string' || typeof n.comment_text === 'string'));
    if (isComment) {
      pushCollectorRecord(out, hnText([n.text, n.comment_text]), ownUrl ?? storyUrl, storyUrl);
    } else {
      pushCollectorRecord(out, hnText([n.title, n.text, n.story_text]), ownUrl ?? storyUrl, isValidHttpUrl(n.url) ? n.url : storyUrl);
    }
    if (Array.isArray(n.children)) {
      const nextStory = storyUrl ?? ownUrl;
      for (let i = n.children.length - 1; i >= 0; i--) {
        if (n.children[i] && typeof n.children[i] === 'object') {
          stack.push({ node: n.children[i], inheritedStoryUrl: nextStory });
        }
      }
    }
  }
  return true;
}

// 5) X 采集器：bird JSON、FxTwitter JSON、OpenCLI twitter search/thread、x-capture extracted / GraphQL、x-reply-trees(-supplement)。
function emitXTweet(t, out, fallbackParentUrl) {
  if (!t || typeof t !== 'object') return;
  const author = typeof t.author === 'string' ? t.author
    : (t.author?.username ?? t.author?.screen_name ?? t.user?.screen_name ?? t.author_handle ??
      t.core?.user_results?.result?.core?.screen_name ?? t.core?.user_results?.result?.legacy?.screen_name);
  const url = (isXUrl(t.permanent_url) ? t.permanent_url : undefined) ??
    (isXUrl(t.url) ? t.url : undefined) ??
    xStatusUrl(t.id ?? t.rest_id, author);
  const parentUrls = [];
  if (Array.isArray(fallbackParentUrl)) appendAll(parentUrls, fallbackParentUrl);
  else if (fallbackParentUrl) parentUrls.push(fallbackParentUrl);
  for (const pid of [
    t.conversationId, t.conversation_id_str, t.raw?.legacy?.conversation_id_str, t.legacy?.conversation_id_str,
    t.inReplyToStatusId, t.in_reply_to_status_id_str, t.legacy?.in_reply_to_status_id_str,
    t.in_reply_to, t.replying_to_status, t.parent_id,
  ]) {
    const pu = xStatusUrl(pid);
    if (pu) parentUrls.push(pu);
  }
  const text = joinParts([
    t.note_tweet?.note_tweet_results?.result?.text,
    t.raw?.note_tweet?.note_tweet_results?.result?.text,
    t.text,
    t.full_text,
    t.raw_text?.text,
    t.legacy?.full_text,
    t.raw?.legacy?.full_text,
  ]);
  pushCollectorRecord(out, text, url, parentUrls);
  const qt = t.quotedTweet ?? t.quoted_tweet ?? t.quote;
  if (qt && typeof qt === 'object') emitXTweet(qt, out, url);
  return url;
}

function isBirdLikeTweet(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  if (isXUrl(x.permanent_url) || isXUrl(x.url)) return true;
  if (/^\d{15,20}$/.test(String(x.id ?? x.rest_id ?? '')) &&
      (typeof x.text === 'string' || typeof x.full_text === 'string' || typeof x.legacy?.full_text === 'string')) return true;
  return false;
}

function extractXCollectors(root, out) {
  if (!root || typeof root !== 'object') return false;
  // FxTwitter: { code: 200, tweet: { id, url, text, ... } }
  if (!Array.isArray(root) && root.tweet && typeof root.tweet === 'object' && isBirdLikeTweet(root.tweet)) {
    emitXTweet(root.tweet, out);
    return true;
  }
  // OpenCLI twitter search / thread: { ok: true, data: [...] }
  if (!Array.isArray(root) && root.ok === true && Array.isArray(root.data) && root.data.some(isBirdLikeTweet)) {
    const byId = new Map();
    for (let i = 0; i < root.data.length; i++) {
      const t = root.data[i];
      if (t?.id) byId.set(String(t.id), t);
    }
    const resolveRoot = (t) => {
      let cur = t;
      const seen = new Set();
      while (cur?.in_reply_to && byId.has(String(cur.in_reply_to)) && !seen.has(String(cur.id))) {
        seen.add(String(cur.id));
        cur = byId.get(String(cur.in_reply_to));
      }
      if (cur && cur !== t) return (isXUrl(cur.url) ? cur.url : undefined) ?? xStatusUrl(cur.id, cur.author);
      return xStatusUrl(t.in_reply_to);
    };
    for (let i = 0; i < root.data.length; i++) {
      const t = root.data[i];
      if (isBirdLikeTweet(t)) emitXTweet(t, out, resolveRoot(t));
    }
    return true;
  }
  // x-capture extracted / thread-*-tree: { platform: "X", root_id?, records|nodes: [...] }
  if (!Array.isArray(root) && root.platform === 'X' && (Array.isArray(root.records) || Array.isArray(root.nodes))) {
    const list = root.records ?? root.nodes;
    const rootUrl = xStatusUrl(root.root_id);
    for (let i = 0; i < list.length; i++) emitXTweet(list[i], out, rootUrl);
    return true;
  }
  // x-reply-trees.json 与 x-reply-trees-supplement.json:
  // { threads: [{ root_id, tree: { ..., children } }] } 或 { threads: [{ tweet_id, author, url, root_text, live_focal_counts, replies: [...] }] }
  if (!Array.isArray(root) && Array.isArray(root.threads) &&
      root.threads.some(th => th && typeof th === 'object' && ((th.tree && typeof th.tree === 'object') || Array.isArray(th.replies) || typeof th.root_text === 'string'))) {
    for (let i = 0; i < root.threads.length; i++) {
      const th = root.threads[i];
      if (!th || typeof th !== 'object') continue;
      if (th.tree && typeof th.tree === 'object') {
        const rootUrl = (isXUrl(th.tree.url) ? th.tree.url : undefined) ?? xStatusUrl(th.root_id ?? th.tree.id);
        const stack = [th.tree];
        while (stack.length) {
          const node = stack.pop();
          if (!node || typeof node !== 'object') continue;
          emitXTweet(node, out, rootUrl);
          if (Array.isArray(node.children)) {
            for (let j = node.children.length - 1; j >= 0; j--) stack.push(node.children[j]);
          }
        }
      }
      if (typeof th.root_text === 'string' || typeof th.live_focal_counts?.full_text === 'string' || Array.isArray(th.replies)) {
        const rootUrl = (isXUrl(th.url) ? th.url : undefined) ?? xStatusUrl(th.tweet_id ?? th.root_id, th.author);
        pushCollectorRecord(out, joinParts([th.root_text, th.live_focal_counts?.full_text]), rootUrl);
        if (Array.isArray(th.replies)) {
          for (let j = 0; j < th.replies.length; j++) {
            emitXTweet(th.replies[j], out, rootUrl);
          }
        }
      }
    }
    return true;
  }
  // Raw GraphQL x-capture responses (TweetDetail / SearchTimeline，含 quoted_status_result 与 retweeted_status_result)
  if (!Array.isArray(root) && (Array.isArray(root.responses) || root.response?.body?.data || root.data?.threaded_conversation_with_injections_v2 || root.data?.search_by_raw_query)) {
    const rootUrl = (isXUrl(root.url) ? root.url : undefined) ?? xStatusUrl(root.root_id);
    const stack = [];
    if (Array.isArray(root.responses)) {
      for (let i = root.responses.length - 1; i >= 0; i--) {
        const d = root.responses[i]?.body?.data;
        if (d) stack.push({ node: d, parentUrl: rootUrl });
      }
    } else {
      stack.push({ node: root.response?.body?.data ?? root.data, parentUrl: rootUrl });
    }
    let found = false;
    while (stack.length) {
      const { node, parentUrl } = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) stack.push({ node: node[i], parentUrl });
        continue;
      }
      if ('promotedMetadata' in node) continue;
      if (node.tweet_results && typeof node.tweet_results === 'object') {
        const r = node.tweet_results.result;
        const tw = r?.tweet ?? r;
        if (tw?.rest_id && tw?.legacy) {
          const twUrl = emitXTweet(tw, out, parentUrl);
          found = true;
          if (tw.quoted_status_result && typeof tw.quoted_status_result === 'object') {
            stack.push({ node: { tweet_results: tw.quoted_status_result }, parentUrl: twUrl ?? parentUrl });
          }
          const rt = tw.legacy?.retweeted_status_result ?? tw.retweeted_status_result;
          if (rt && typeof rt === 'object') {
            stack.push({ node: { tweet_results: rt }, parentUrl: twUrl ?? parentUrl });
          }
        }
        continue;
      }
      for (const k of ['threaded_conversation_with_injections_v2', 'search_by_raw_query', 'search_timeline', 'timeline', 'instructions', 'entries', 'entry', 'content', 'items', 'moduleItems', 'item', 'itemContent']) {
        if (node[k] && typeof node[k] === 'object') stack.push({ node: node[k], parentUrl });
      }
    }
    if (found) return true;
  }
  // bird JSON: bare array or { tweets: [...] } or { items: [...] }
  const birdList = Array.isArray(root) ? root
    : (Array.isArray(root.tweets) ? root.tweets : (Array.isArray(root.items) ? root.items : null));
  if (birdList && birdList.some(isBirdLikeTweet)) {
    for (let i = 0; i < birdList.length; i++) {
      if (isBirdLikeTweet(birdList[i])) emitXTweet(birdList[i], out);
    }
    return true;
  }
  return false;
}

// 6) YouTube 字幕 / 详情 / 评论 / 集合 JSON / yt-dlp raw.jsonl（视频 ID + 全部分段拼接，保留同对象标题/简介，支持子目录文件名提取视频 ID）。
function videoIdFromFilename(file) {
  const base = path.win32.basename(file).replace(/\.jsonl?$/i, '').replace(/\.raw$/i, '');
  const cleaned = base
    .replace(/^(?:youtube[-_])?(?:transcript|subtitles?|captions?|sub|comments|details|video)[-_]/i, '')
    .replace(/(?:\.[a-z]{2}(?:-[A-Za-z0-9]{2,4})?|[-_](?:transcript|subtitles?|captions?|sub|auto))+$/i, '');
  if (!/^[A-Za-z0-9_-]{11}$/.test(cleaned)) return;
  if (!(/\d/.test(cleaned) || (/[a-z]/.test(cleaned) && /[A-Z]/.test(cleaned)))) return;
  return cleaned;
}

function ytIdFromObject(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const u of [obj.url, obj.webpage_url]) {
    if (isYtUrl(u)) {
      const c = classifyUrl(u);
      if (c?.kind === 'youtube') return c.id;
    }
  }
  for (const k of ['video_id', 'videoId', 'id']) {
    if (typeof obj[k] === 'string' && /^[A-Za-z0-9_-]{11}$/.test(obj[k])) return obj[k];
  }
  return;
}

function extractYouTubeCollectors(root, file, out) {
  if (!root || typeof root !== 'object') return false;
  // 6a) 裸字幕数组 [{ text, start|offset|duration }, ...]
  if (isSubtitleArray(root)) {
    const segTexts = [];
    for (let i = 0; i < root.length; i++) segTexts.push(root[i].text);
    const joined = segTexts.join(' ');
    const vid = videoIdFromFilename(file);
    if (vid) {
      pushCollectorRecord(out, joined, ytWatchUrl(vid));
    } else if (hasMinNonSpaceChars(normalizeQuote(joined))) {
      out.push({ key: compareKey(joined), url: undefined, link: undefined, parentUrl: undefined, parentLink: undefined, parentLinks: [], isBareSubtitle: true });
    }
    return true;
  }
  if (Array.isArray(root)) return false;
  // 6b) 字幕对象：{ id|video_id|url, segments|transcript }
  const subArr = isSubtitleArray(root.segments) ? root.segments
    : isSubtitleArray(root.transcript) ? root.transcript
    : isSubtitleArray(root.transcript?.segments) ? root.transcript.segments : undefined;
  if (subArr) {
    const vid = ytIdFromObject(root) ?? videoIdFromFilename(file);
    const url = (isYtUrl(root.url) ? root.url : undefined) ?? ytWatchUrl(vid);
    const segTexts = [];
    for (let i = 0; i < subArr.length; i++) segTexts.push(subArr[i].text);
    const joined = segTexts.join(' ');
    if (url) {
      pushCollectorRecord(out, joined, url);
      pushCollectorRecord(out, joinParts([root.title, root.description, root.body]), url);
    } else if (hasMinNonSpaceChars(normalizeQuote(joined))) {
      out.push({ key: compareKey(joined), url: undefined, link: undefined, parentUrl: undefined, parentLink: undefined, parentLinks: [], isBareSubtitle: true });
    }
    return true;
  }
  // 6c) youtube-comments-<vid>.json / youtube-details-<vid>.json / youtube-video-<vid>.json
  if (Array.isArray(root.records) && (ytWatchUrl(root.video_id) || root.records.some(r => r?.platform === 'YouTube'))) {
    const parentUrl = ytWatchUrl(root.video_id) ?? ytWatchUrl(videoIdFromFilename(file));
    for (let i = 0; i < root.records.length; i++) {
      const r = root.records[i];
      if (!r || typeof r !== 'object') continue;
      const rUrl = (isYtUrl(r.url) ? r.url : undefined) ?? ytWatchUrl(r.id) ?? parentUrl;
      const pUrl = parentUrl ?? ytWatchUrl(r.parent_id);
      pushCollectorRecord(out, joinParts([r.title, r.text, r.description, r.raw?.title, r.raw?.description, r.raw?.text]), rUrl, pUrl);
    }
    return true;
  }
  // 6d) youtube-collection.json（含 verified_in_window_videos / verified_out_of_window_videos / unique_search_candidates / videos / items / transcripts 对象 / comments 对象）
  let any = false;
  for (const key of ['unique_search_candidates', 'verified_in_window_videos', 'verified_out_of_window_videos', 'videos', 'items']) {
    const arr = root[key];
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (!v || typeof v !== 'object') continue;
      const vUrl = (isYtUrl(v.url) ? v.url : undefined)
        ?? (isYtUrl(v.webpage_url) ? v.webpage_url : undefined)
        ?? (key !== 'items' ? ytWatchUrl(v.video_id ?? v.videoId ?? v.id) : undefined);
      if (!vUrl) continue;
      any = true;
      pushCollectorRecord(out, joinParts([v.title, v.description, v.search_description_snippet, v.body, v.text]), vUrl);
      const vSub = isSubtitleArray(v.segments) ? v.segments
        : isSubtitleArray(v.transcript) ? v.transcript
        : isSubtitleArray(v.transcript?.segments) ? v.transcript.segments : undefined;
      if (vSub) {
        const segTexts = [];
        for (let j = 0; j < vSub.length; j++) segTexts.push(vSub[j].text);
        pushCollectorRecord(out, segTexts.join(' '), vUrl);
      }
      if (Array.isArray(v.comments)) {
        for (let j = 0; j < v.comments.length; j++) {
          const c = v.comments[j];
          if (!c || typeof c !== 'object') continue;
          const cUrl = (isYtUrl(c.url) ? c.url : undefined) ?? vUrl;
          pushCollectorRecord(out, joinParts([c.text, c.body]), cUrl, vUrl);
        }
      }
    }
  }
  if (root.transcripts && typeof root.transcripts === 'object' && !Array.isArray(root.transcripts)) {
    for (const [vidKey, entry] of Object.entries(root.transcripts)) {
      if (!entry || typeof entry !== 'object') continue;
      const vUrl = (isYtUrl(entry.url) ? entry.url : undefined) ?? ytWatchUrl(entry.video_id ?? entry.id ?? vidKey);
      if (!vUrl) continue;
      const segs = Array.isArray(entry.segments) ? entry.segments : (Array.isArray(entry.transcript) ? entry.transcript : null);
      if (segs && segs.length > 0 && segs.every(s => typeof s?.text === 'string')) {
        any = true;
        const segTexts = [];
        for (let j = 0; j < segs.length; j++) segTexts.push(segs[j].text);
        pushCollectorRecord(out, segTexts.join(' '), vUrl);
      }
      if (typeof entry.title === 'string' || typeof entry.description === 'string') {
        any = true;
        pushCollectorRecord(out, joinParts([entry.title, entry.description]), vUrl);
      }
    }
  }
  if (root.comments && typeof root.comments === 'object' && !Array.isArray(root.comments)) {
    for (const [vidKey, entry] of Object.entries(root.comments)) {
      if (!entry || typeof entry !== 'object') continue;
      const vUrl = (isYtUrl(entry.url) ? entry.url : undefined) ?? ytWatchUrl(entry.video_id ?? entry.id ?? vidKey);
      if (!vUrl) continue;
      const list = Array.isArray(entry.comments) ? entry.comments : (Array.isArray(entry.records) ? entry.records : null);
      if (!list) continue;
      any = true;
      for (let j = 0; j < list.length; j++) {
        const c = list[j];
        if (!c || typeof c !== 'object') continue;
        const cUrl = (isYtUrl(c.url) ? c.url : undefined) ?? (typeof c.id === 'string' && c.id ? `${vUrl}&lc=${c.id}` : vUrl);
        pushCollectorRecord(out, joinParts([c.text, c.body]), cUrl, vUrl);
      }
    }
  }
  if (any) return true;
  // 6e) yt-dlp 原始输出（youtube-video-*.raw.jsonl / youtube-details-*.raw.jsonl / youtube-search-*.raw.jsonl）
  const ytDlpUrl = (isYtUrl(root.webpage_url) ? root.webpage_url : undefined)
    ?? (isYtUrl(root.url) ? root.url : undefined)
    ?? ((typeof root.channel_id === 'string' || typeof root.uploader_id === 'string' || typeof root.upload_date === 'string' || typeof root.view_count === 'number')
      ? ytWatchUrl(root.id) : undefined);
  if (ytDlpUrl) {
    pushCollectorRecord(out, joinParts([root.title, root.description]), ytDlpUrl);
    if (Array.isArray(root.comments)) {
      for (let j = 0; j < root.comments.length; j++) {
        const c = root.comments[j];
        if (!c || typeof c !== 'object') continue;
        const cUrl = (isYtUrl(c.url) ? c.url : undefined) ?? (typeof c.id === 'string' && c.id ? `${ytDlpUrl}&lc=${c.id}` : ytDlpUrl);
        pushCollectorRecord(out, joinParts([c.text, c.body]), cUrl, ytDlpUrl);
      }
    }
    return true;
  }
  return false;
}

function extractCollectorRecordsFromRoot(rawRoot, file, out) {
  const root = unwrapMcpResult(rawRoot);
  if (!root || typeof root !== 'object') return;
  if (extractLast30DaysEngine(root, out)) return;
  if (extractRedditCapture(root, out)) return;
  if (extractYouTubeCollectors(root, file, out)) return;
  if (extractHnAlgolia(root, out)) return;
  if (extractXCollectors(root, out)) return;
  extractRedditArcticOrApi(root, out);
}

function getCollectorRecords(file, entry) {
  if (entry.collectorRecords !== undefined) return entry.collectorRecords;
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return (entry.collectorRecords = []); }
  const out = [];
  if (/\.jsonl$/i.test(file)) {
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      try { extractCollectorRecordsFromRoot(JSON.parse(line), file, out); } catch {}
    }
  } else {
    try { extractCollectorRecordsFromRoot(JSON.parse(raw), file, out); } catch {}
  }
  entry.collectorRecords = out;
  return out;
}

function getEntryYoutubeIds(entry) {
  if (entry.youtubeIds !== undefined) return entry.youtubeIds;
  const ids = new Set();
  for (const u of scanRawUrls(entry.text)) {
    const c = classifyUrl(u);
    if (c?.kind === 'youtube') ids.add(c.id);
  }
  for (const m of entry.text.matchAll(/"(?:video_id|videoId)"\s*:\s*"([A-Za-z0-9_-]{11})"/g)) {
    ids.add(m[1]);
  }
  entry.youtubeIds = ids;
  return ids;
}

function getReportQuotes(entry) {
  if (entry.reportQuotes !== undefined) return entry.reportQuotes;
  const parsed = parseFormattedQuotes(entry.text, { sectionOnly: false });
  const out = [];
  for (let i = 0; i < parsed.length; i++) {
    const q = parsed[i];
    if (q.formatError || !q.link) continue;
    const joined = q.segments.join(' ');
    if (!hasMinNonSpaceChars(normalizeQuote(joined))) continue;
    const links = q.links?.length ? q.links : [q.link];
    out.push({
      url: links[0]?.raw ?? q.url,
      urls: q.urls?.length ? q.urls : [q.url],
      link: links[0] ?? q.link,
      links,
      fullKey: compareKey(joined),
    });
  }
  entry.reportQuotes = out;
  return out;
}

function recordMatchesLink(rec, link) {
  if (!rec || !link) return false;
  if (rec.link && linksEqual(link, rec.link)) return true;
  if (Array.isArray(rec.parentLinks) && rec.parentLinks.some(pl => linksEqual(link, pl))) return true;
  if (rec.parentLink && linksEqual(link, rec.parentLink)) return true;
  return false;
}

function findMatchingCollectorRecords(segKeys, files, reportSet) {
  const matched = [];
  for (let i = 0; i < files.length; i++) {
    const { file, entry } = files[i];
    if (!entry.isJson || reportSet.has(normWinPath(file))) continue;
    if (!segKeys.some(k => entry.key.includes(k))) continue;
    const recs = getCollectorRecords(file, entry);
    for (let j = 0; j < recs.length; j++) {
      const rec = recs[j];
      if (!segKeys.every(k => rec.key.includes(k))) continue;
      if (rec.isBareSubtitle && !rec.link) {
        const base = path.win32.basename(file);
        for (let s = 0; s < files.length; s++) {
          if (files[s].file === file) continue;
          for (const vid of getEntryYoutubeIds(files[s].entry)) {
            if (base.includes(vid)) {
              const u = ytWatchUrl(vid);
              matched.push({ ...rec, url: u, link: { kind: 'youtube', id: vid, raw: u }, parentLinks: [] });
            }
          }
        }
      } else if (rec.link) {
        matched.push(rec);
      }
    }
  }
  return matched;
}

// 最终答复原话的固定格式与出处配对核对：
// - 全文解析所有 > 块和「…」— 出处单行原话，小节内对 >=12 非空字符的裸「…」（不看有无链接）及非 > 行同行含 http(s) 链接的 >=12 非空字符“…”报 format_error；
//   格式不符（缺出处行、空行隔开、无完整 http(s) 链接、译文写进 > 或「」）直接报 format_error；
// - 配对优先级：a. 已验收综述报告（同一解析器，支持与采集器记录互认同一组主帖与评论链接）-> b. 已知采集器精确解析（本条链接或父帖/父链链接均算通过）-> c. 未知格式不做错配判定；
// - 解析结果复用 quoteCache；产物没读全（skipped > 0）时不退回；内部任何异常只跳过配对并记一行日志。
export function unverifiedQuoteLinks(text, dirs, log = () => {}, options) {
  try {
    const quotes = parseFormattedQuotes(text, { sectionOnly: true });
    if (!quotes.length) return [];
    const readOpts = options?.sources ? undefined : (options?.reports?.length
      ? { ...options, files: [...(options.files ?? []), ...options.reports] }
      : options);
    const sources = options?.sources ?? readQuoteSources(dirs, readOpts);
    const { keys = [], files = [], skipped = [], reason } = sources;
    if (!options?.sources) for (const { file, why } of skipped) log(`原话与链接配对核对没读 ${file}：${why}`);
    if (reason) {
      log(`原话与链接配对核对跳过：${reason}`);
      return [];
    }
    const reportSet = new Set((options?.reports ?? []).filter(Boolean).map(normWinPath));
    const reportQuotes = [];
    for (let i = 0; i < files.length; i++) {
      const { file, entry } = files[i];
      if (!reportSet.has(normWinPath(file))) continue;
      appendAll(reportQuotes, getReportQuotes(entry));
    }

    const issues = [];
    for (let qi = 0; qi < quotes.length; qi++) {
      const q = quotes[qi];
      if (q.formatError) {
        issues.push({
          kind: 'format_error',
          index: q.index,
          quote: q.text,
          reason: q.formatError,
          message: `第 ${q.index} 条原话格式不符（${q.formatError}）`,
        });
        continue;
      }
      const segKeys = q.segments.map(compareKey).filter(Boolean);
      if (!segKeys.length) continue;
      const qLinks = q.links?.length ? q.links : (q.link ? [q.link] : []);
      if (!qLinks.length) continue;
      const actualDisplay = q.urls?.length > 1 ? q.urls.join('、') : q.url;

      // a. 已验收综述报告优先：出处行里所有完整链接任一个与报告记录一致即通过（含主帖/评论互认）；全部对不上才算错配。
      const matchedReports = [];
      for (let i = 0; i < reportQuotes.length; i++) {
        const r = reportQuotes[i];
        if (segKeys.every(k => r.fullKey.includes(k))) matchedReports.push(r);
      }
      if (matchedReports.length) {
        let reportOk = matchedReports.some(r =>
          (r.links ?? [r.link]).some(rl => qLinks.some(ql => linksEqual(ql, rl))));
        if (!reportOk) {
          // 规范第 6 条：报告写某帖评论链接、答复只写该主帖链接时，结构上即为其主帖，直接通过。
          reportOk = qLinks.some(ql => ql.kind === 'reddit' && !ql.commentId &&
            matchedReports.some(r => (r.links ?? [r.link]).some(rl => rl.kind === 'reddit' && rl.id === ql.id && Boolean(rl.commentId))));
        }
        if (!reportOk) {
          const collectorRecs = findMatchingCollectorRecords(segKeys, files, reportSet);
          reportOk = collectorRecs.some(rec =>
            qLinks.some(ql => recordMatchesLink(rec, ql)) &&
            matchedReports.some(r => (r.links ?? [r.link]).some(rl => recordMatchesLink(rec, rl))));
        }
        if (!reportOk) {
          const expected = matchedReports[0].url;
          const chars = [...q.text];
          const preview = chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : q.text;
          issues.push({
            kind: 'mismatch',
            index: q.index,
            quote: q.text,
            expected,
            actual: actualDisplay,
            source: 'report',
            message: `第 ${q.index} 条原话「${preview}」出自 ${expected}，答复里配的是 ${actualDisplay}，请改成报告里这条原话的原链接。`,
          });
        }
        continue;
      }

      // b. 已知采集器产物精确解析：出处行所有链接任一个与记录（本条或父帖/父链）一致即通过；原话不在产物里由 unverifiedQuotes 负责。
      const presentKeys = segKeys.filter(k => keys.some(fk => fk.includes(k)));
      if (!presentKeys.length) continue;
      const matchedRecords = findMatchingCollectorRecords(presentKeys, files, reportSet);
      if (!matchedRecords.length) continue; // c. 格式未知文件，不做错配判定
      const ok = matchedRecords.some(r => qLinks.some(ql => recordMatchesLink(r, ql)));
      if (!ok) {
        const expected = matchedRecords[0].url;
        const chars = [...q.text];
        const preview = chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : q.text;
        issues.push({
          kind: 'mismatch',
          index: q.index,
          quote: q.text,
          expected,
          actual: actualDisplay,
          source: 'collector',
          message: `第 ${q.index} 条原话「${preview}」出自 ${expected}，答复里配的是 ${actualDisplay}，请改成报告里这条原话的原链接。`,
        });
      }
    }
    if (issues.length && skipped.length) {
      log(`原话与链接配对核对跳过：${issues.length} 条原话格式或出处未通过，但有 ${skipped.length} 个文件或目录没读，这次不退回`);
      return [];
    }
    return issues;
  } catch (error) {
    log(`原话与链接配对核对异常，已跳过：${error?.message ?? error}`);
    return [];
  }
}

// 综述单：要写文件、开头写明综述或汇总的单（e2e10 seq 228、e2e8 seq 221）。它的 required_writes 里的 .md 先当报告路径，
// 验收时换成 runner 回报的实际写入文件。
export const researchSummaryTask = (args) => args?.write === true && typeof args.task === 'string' &&
  RESEARCH_TASK_RULES.summaryTask.test(args.task.slice(0, 300));
export function summaryReports(args, cwd) {
  const base = typeof args?.cwd === 'string' && args.cwd ? args.cwd : cwd;
  const list = Array.isArray(args?.required_writes) ? args.required_writes : typeof args?.required_writes === 'string' ? [args.required_writes] : [];
  return list.filter(p => typeof p === 'string' && /\.md$/i.test(p)).map(p => path.win32.normalize(localPath(p) || !localPath(base) ? p : path.win32.join(base, p)));
}

// 已验收综述单的报告，规划端可以直接读（e2e11 seq 192 读会话目录里的报告副本被当成原料拒绝，只好凭空写结论）：
// reports（runner 回报或 required_writes 里的 .md）加上 copies（scope 里写明的 .md）中和某份报告逐字节相同的副本；
// 都只认 since 之后写过的文件。副本要和报告相同，免得 scope 里列的采集原始文件跟着放开。
export function acceptedReports(job, since = 0) {
  const stat = (f) => { try { const s = statSync(f); return s.isFile() && Math.max(s.mtimeMs, s.birthtimeMs) >= since ? s : undefined; } catch { return; } };
  const reports = [...new Set(job?.reports ?? [])].filter(f => localPath(f) && stat(f));
  const copies = [...new Set(job?.copies ?? [])].filter(f => {
    if (!localPath(f) || reports.includes(f)) return false;
    const s = stat(f);
    try { return s && reports.some(r => statSync(r).size === s.size && readFileSync(r).equals(readFileSync(f))); } catch { return false; }
  });
  return [...reports, ...copies];
}

// 后续单的 scope 只写了一个目录时返回这个目录；写的是文件、写了多项、不在本机盘符时返回 undefined。
export function singleScopeDir(args, cwd) {
  const scope = Array.isArray(args?.scope) ? args.scope : typeof args?.scope === 'string' ? [args.scope] : [];
  if (scope.length !== 1 || typeof scope[0] !== 'string' || /\.[A-Za-z0-9]{1,8}$/.test(scope[0].replace(/[\\/]+$/, ''))) return;
  return researchOutputDirs({ cwd: args.cwd, scope }, cwd)[0];
}
// 目录是 since（毫秒）之后建的，或还不存在（任务还没建）。
export function createdSince(dir, since) {
  try { return statSync(dir).birthtimeMs >= since; } catch (error) { return error?.code === 'ENOENT'; }
}
