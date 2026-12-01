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
  // 最终答复链接和 ID 核对（e2e12 必须修 1）：退回时列前几个；普通 URL 规范化去掉这些跟踪参数。
  linkShown: 5,
  trackingParam: /^(?:utm_.*|si|s|t|ref)$/i,
  // 字幕类 JSON 按段存（{text, start|offset|duration} 数组），跨段的原话逐字找不到：各段 text 用空格拼起来再比（e2e10 6 条）。
  subtitleTiming: ['start', 'offset', 'duration'],
  // 综述单：任务书开头写明综述、汇总或调研报告（决定 A）。
  summaryTask: /综述|汇总成|调研报告|summary|synthesis/i,
};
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

// 最终答复缺的小标题：要求出现在行首（可带 #、列表符号、**、【、编号）。
export function missingResearchHeadings(text) {
  return RESEARCH_TASK_RULES.finalHeadings.filter(names =>
    !new RegExp(`^[ \\t>]*(?:(?:#{1,6}|[-*+•]|\\*\\*|__|【|[一二三四五六七八九十\\d]+[、.．)）])[ \\t]*)*(?:${names.join('|')})`, 'imu').test(text ?? ''))
    .map(names => names[0]);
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
const decodeEntities = (text) => String(text ?? '')
  .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi, (m, dec, hex, name) => {
    const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : undefined;
    return name ? ENTITIES[name.toLowerCase()] : code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
export function normalizeQuote(text) {
  return decodeEntities(text)
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>"'~])/g, '$1')
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'").replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\s\u200b\ufeff]+/g, ' ').trim();
}

// 比对键：再去掉全部空白和 markdown 强调符号（*、_），原话和产物两边同样处理；标点照比。
// 去空白而不是折叠：e2e9 RevolutionAwkward603 原文是“Unfortunately ,”，答复删了逗号前的空格。
const compareKey = (text) => normalizeQuote(text).replace(/[\s*_]/g, '');

// .json、.jsonl 的原始响应常是 JSON 里再套一层 JSON 字符串（Reddit raw 的 \\n、\\\"）：解两层转义再比；.md、.txt 按原文。
const unescapeJson = (s) => s.replace(/\\u([0-9a-fA-F]{4})|\\(["\\/bfnrt])/g, (m, hex, c) =>
  hex ? String.fromCharCode(parseInt(hex, 16)) : 'nrtbf'.includes(c) ? ' ' : c);

const headingPattern = (names) =>
  new RegExp(`^[ \\t>]*(?:(?:#{1,6}|[-*+•]|\\*\\*|__|【|[一二三四五六七八九十\\d]+[、.．)）])[ \\t]*)*(?:${names.join('|')})`, 'iu');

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

// 最终答复“来源原话”一节里引用的原话：「」里的内容和 > 引用行（> 行里有「」“”时只取引号里的），
// 截断处分开的各段分别查，不足 quoteMinChars 个字符的不查。
export function sourceQuotes(text) {
  const [quotesHeading, ...others] = RESEARCH_TASK_RULES.finalHeadings;
  const lines = String(text ?? '').split(/\r?\n/);
  const start = lines.findIndex(line => headingPattern(quotesHeading).test(line));
  if (start < 0) return [];
  const level = lines[start].match(/^[ \t]*(#{1,6})\s/)?.[1].length;
  const quotes = [];
  for (const line of lines.slice(start + 1)) {
    if (others.some(names => headingPattern(names).test(line)) || (level && new RegExp(`^[ \\t]*#{1,${level}}\\s`).test(line))) break;
    // “”只在 > 行里算原话：行文里的“”多是中文译名和说明（e2e10 “Anthropic IPO”帖下这类 8 条误报）。
    const block = line.match(/^[ \t]*>[>\s]*(.*)$/)?.[1];
    const spans = [...line.matchAll(block === undefined ? /「([^」]+)」/g : /「([^」]+)」|“([^”]+)”/g)].map(m => m[1] ?? m[2]);
    if (spans.length) quotes.push(...spans);
    else if (block) quotes.push(blockQuote(block) ?? '');
  }
  const segments = quotes.flatMap(q => q.split(QUOTE_CUT)).map(normalizeQuote).map(q => q.replace(EMPHASIS, '').replace(/^["'\s]+|["'\s]+$/g, ''));
  return [...new Set(segments.filter(q => [...q].length >= RESEARCH_TASK_RULES.quoteMinChars))];
}

// 字幕类 JSON 里各段 text 拼起来的比对键（前面加 \0，免得和整份文件的键首尾相接）；不是字幕或解析不了返回 ''。
function subtitleText(raw) {
  const timing = RESEARCH_TASK_RULES.subtitleTiming;
  if (!raw.includes('"text"') || !timing.some(k => raw.includes(`"${k}"`))) return '';
  let data;
  try { data = JSON.parse(raw); } catch { return ''; }
  const joined = [];
  const walk = (x) => {
    if (Array.isArray(x)) {
      if (x.length > 1 && x.every(s => typeof s?.text === 'string' && timing.some(k => typeof s[k] === 'number'))) joined.push(x.map(s => s.text).join(' '));
      else x.forEach(walk);
    } else if (x && typeof x === 'object') Object.values(x).forEach(walk);
  };
  walk(data);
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
  let depth = 0;
  for (let i = 0; i < url.length; i++) {
    if (url[i] === '(') depth++;
    else if (url[i] === ')') depth--;
  }
  while (depth > 0 && url.endsWith('(')) { url = url.slice(0, -1); depth--; }
  let prev;
  do {
    prev = url;
    url = url.replace(/(?:\*\*|[*`\]}>.,;:!?'"~]+)$/, '');
  } while (url !== prev);
  return url;
}
function productUrlKeys(text) {
  const decoded = decodeEntities(text);
  const set = new Set();
  const add = (raw) => {
    const norm = normalizeUrl(raw);
    if (norm) set.add(stripScheme(norm));
  };
  for (const m of decoded.matchAll(RAW_URL)) {
    const u = trimUrl(m[0]);
    if (u) add(u);
  }
  for (const m of decoded.matchAll(MD_BARE_URL)) {
    const target = trimUrl(m[1]);
    if (target && (target.includes('/') || !LOCAL_EXT.test(target))) add(`https://${target}`);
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
const isYmdDate = (s) => /^20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(s);
const looksLikeYouTubeId = (id) =>
  /^[A-Za-z0-9_-]{11}$/.test(id) && /[A-Za-z]/.test(id) &&
  !/^[A-Z][a-z]{2}-\d{2}-\d{4}$/i.test(id) && !/^\d{2}-[A-Z][a-z]{2}-\d{4}$/i.test(id) && !/\d{4}-\d{2}-\d{2}/.test(id) &&
  (/\d/.test(id) || (/[a-z]/.test(id) && /[A-Z]/.test(id) && !/^[A-Z][a-z_-]{10}$/.test(id)));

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
    const m = u.pathname.match(/\/comments\/([a-z0-9]+)(?:\/|$)/i);
    if (m) return { kind: 'reddit', id: m[1].toLowerCase() };
  }
  if (host === 'news.ycombinator.com' && /^\/item\/?$/i.test(u.pathname)) {
    const id = u.searchParams.get('id');
    if (id && /^\d+$/.test(id)) return { kind: 'hn', id };
  }
  const norm = normalizeUrl(raw);
  return norm ? { kind: 'url', id: norm } : undefined;
}

// 从最后一份最终答复的全文里提取需要核对的链接和平台 ID（不查报告路径、本机路径、DSH 内部链接）。
// YouTube、X、Reddit、HN 只比对 ID 本身；普通 http(s) 链接按 normalizeUrl 规范化后比对。
export function answerLinks(text) {
  const str = decodeEntities(text);
  const found = [];
  // 用非分隔、非 ID 字符 \u0001 等长遮挡已识别 URL/路径/文件名，保持偏移不变且防止标签跨过链接误抓后面的词。
  const mask = (s) => '\u0001'.repeat(s.length);
  const afterRaw = str.replace(RAW_URL, (m, offset) => {
    const cut = cutParenDepth(m);
    const item = classifyUrl(trimUrl(m));
    if (item) found.push({ pos: offset, ...item });
    return '\u0001'.repeat(cut) + m.slice(cut);
  });
  const bare = afterRaw
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\x00-\x20\x7f-\uffff<>"'`)\]]+/gi, mask)
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\x00-\x20\x7f-\uffff<>"'`)\]]+/g, mask)
    .replace(/[^\x00-\x20\x7f-\uffff<>"'`()[\]]+\.(?:md|json|jsonl|txt|log|py|js|mjs|ps1|yml|yaml|html|csv)\b/gi, mask);
  for (const m of bare.matchAll(/(?:(?<![A-Za-z0-9.-])youtu\.be\/|(?<![A-Za-z0-9-])youtube(?:-nocookie)?\.com\/(?:watch\?[^\x00-\x20\x7f-\uffff<>"'`)\]]{0,200}\bv=|(?:shorts|embed|live)\/))([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/gi)) {
    found.push({ pos: m.index, kind: 'youtube', id: m[1] });
  }
  for (const m of bare.matchAll(/(?<![A-Za-z0-9-])(?:x|twitter)\.com\/[^\x00-\x20\x7f-\uffff<>"'`)\]]{1,80}\/status(?:es)?\/(\d+)(?!\d)/gi)) {
    found.push({ pos: m.index, kind: 'x', id: m[1] });
  }
  for (const m of bare.matchAll(/(?<![A-Za-z0-9-])reddit\.com\/(?:r\/[^\x00-\x20\x7f-\uffff/]{1,60}\/)?comments\/([a-z0-9]+)(?![a-z0-9])/gi)) {
    found.push({ pos: m.index, kind: 'reddit', id: m[1].toLowerCase() });
  }
  for (const m of bare.matchAll(/(?<![A-Za-z0-9.-])redd\.it\/([a-z0-9]+)(?![a-z0-9.])/gi)) {
    found.push({ pos: m.index, kind: 'reddit', id: m[1].toLowerCase() });
  }
  for (const m of bare.matchAll(/(?<![A-Za-z0-9.-])news\.ycombinator\.com\/item\?[^\x00-\x20\x7f-\uffff<>"'`)\]]{0,200}\bid=(\d+)(?!\d)/gi)) {
    found.push({ pos: m.index, kind: 'hn', id: m[1] });
  }
  // 裸写 ID 逐行提取，绝不跨换行；支持同行用 、，,/和空格 连写的多个 ID。
  const otherPlatform = /(?<![A-Za-z0-9_-])(?:reddit|x|twitter|youtube)(?![A-Za-z0-9_-])|推特|油管/i;
  let offset = 0;
  let inHnSection = false;
  const chain = (line, start, re, kind, ok = () => true) => {
    let cursor = start;
    for (;;) {
      const next = line.slice(cursor).match(re);
      if (!next || !ok(next[1])) break;
      found.push({ pos: offset + cursor, kind, id: next[1] });
      cursor += next[0].length;
    }
  };
  for (const line of bare.split('\n')) {
    if (/^[ \t]*#{1,6}[ \t]/.test(line)) {
      inHnSection = /hacker[ \t]*news|\bhn\b/i.test(line) && !otherPlatform.test(line);
    } else if (/^\s*\*\*[^*\n]+\*\*\s*[:：]?\s*$/.test(line)) {
      inHnSection = false;
    }
    for (const re of [
      /视频(?:[ \t*（(\[_-]*(?:id|编号))?(?:[ \t]*[是为])?[ \t:：=（(\[`'"*·—#「-]*?(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/giu,
      /(?<![A-Za-z0-9_-])(?:youtube(?:[ \t]+video)?|video)(?:[ \t*（(\[_-]*(?:id|编号))?[ \t:：=（(\[`'"*·—#「-]+?(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/giu,
    ]) {
      for (const m of line.matchAll(re)) {
        if (!looksLikeYouTubeId(m[1])) continue;
        found.push({ pos: offset + m.index, kind: 'youtube', id: m[1] });
        chain(line, m.index + m[0].length,
          /^(?:[ \t*`'"）】」]*[、，,/和][ \t*`'"（(\[「-]*?|[ \t]+)(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/u,
          'youtube', looksLikeYouTubeId);
      }
    }
    for (const m of line.matchAll(/(?:推文|(?<![A-Za-z0-9_-])tweet|(?<![A-Za-z0-9_-])(?:x|twitter)[ \t*·—-]{1,4}(?:帖子|推文|post|status))(?:[ \t*（(\[_-]*(?:id|编号))?(?:[ \t]*[是为])?[ \t:：=#（(\[`'"*·—「-]*?(?<!\d)(\d{15,20})(?!\d)/giu)) {
      found.push({ pos: offset + m.index, kind: 'x', id: m[1] });
      chain(line, m.index + m[0].length,
        /^(?:[ \t*`'"）】」]*(?:[、，,/和]|(?:推文|tweet)(?:[ \t_-]*(?:id|编号))?)[ \t*`'"（(\[「:：=#·—-]*?|[ \t]+)(?<!\d)(\d{15,20})(?!\d)/iu,
        'x');
    }
    let hnHit = false;
    const addHn = (pos, id, end) => {
      if (isYmdDate(id)) return;
      hnHit = true;
      found.push({ pos: offset + pos, kind: 'hn', id });
      chain(line, end,
        /^(?:[ \t*`'"）】」]*[、，,/和][ \t*`'"（(\[「:：=#·—-]*?|[ \t]+)(?<!\d)(\d{7,9})(?!\d)/u,
        'hn', (d) => !isYmdDate(d));
    };
    for (const m of line.matchAll(/(?:hacker[ \t]*news|\bhn\b)[^\n]{0,12}?(?:评论|帖子|(?<![A-Za-z0-9])(?:comment|story|item)(?![A-Za-z0-9]))(?:[ \t*（(\[_-]*(?:id|编号))?[ \t:：=#（(\[`'"*·—「-]*?(?<!\d)(\d{7,9})(?!\d)/giu)) {
      addHn(m.index, m[1], m.index + m[0].length);
    }
    for (const m of line.matchAll(/(?:hacker[ \t]*news|\bhn\b)(?:[ \t*（(\[_-]*(?:id|编号))?[ \t:：=#（(\[`'"*·—「-]+?(?<!\d)(\d{7,9})(?!\d)/giu)) {
      addHn(m.index, m[1], m.index + m[0].length);
    }
    if (inHnSection || hnHit) {
      for (const m of line.matchAll(/(?:评论|帖子|(?<![A-Za-z0-9])(?:comment|story|item)(?![A-Za-z0-9]))(?:[ \t*（(\[_-]*(?:id|编号))?[ \t:：=#（(\[`'"*·—「-]*?(?<!\d)(\d{7,9})(?!\d)/giu)) {
        addHn(m.index, m[1], m.index + m[0].length);
      }
    }
    offset += line.length + 1;
  }
  found.sort((a, b) => a.pos - b.pos);
  const seen = new Map();
  for (const { kind, id } of found) {
    const key = `${kind}:${id}`;
    if (!seen.has(key)) seen.set(key, { kind, id });
  }
  return [...seen.values()];
}

// 每个文件的比对数据按 路径+mtime+大小 缓存（原话核对与链接/ID 核对共用），文件没变就不重复读、不重复解析；
// 缓存合计不超过 quoteMaxBytes 个字符，先进先出。
const quoteCache = new Map();
let quoteCacheChars = 0;
function quoteFileEntry(file, { mtimeMs, size }) {
  const stamp = `${mtimeMs}:${size}`;
  const hit = quoteCache.get(file);
  if (hit?.stamp === stamp) return hit;
  const raw = readFileSync(file, 'utf8');
  const text = /\.jsonl?$/i.test(file) ? unescapeJson(unescapeJson(raw)) : raw;
  const key = compareKey(text) + (/\.json$/i.test(file) ? subtitleText(raw) : '');
  const linkText = text.replace(/\\([_\-*~()[\]])/g, '$1');
  const urls = productUrlKeys(text);
  let chars = key.length + linkText.length;
  for (const u of urls) chars += u.length;
  const entry = { stamp, key, text: linkText, urls, chars };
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

// 读产物目录下的原话文件（和单独给出的文件 files），返回每个文件的比对键 keys、解码文本 texts、规范化链接集合 urls 和因大小上限没读的文件 skipped；整项跳过时给出 reason。
// since（毫秒）：只读这之后改过或建出的文件（mtime、birthtime 取较新的：Copy-Item、copy2、解压保留旧 mtime，0.9.226 审查建议 1），
// 更早的是别的会话的产物，不读也不算没读（e2e10 scope 写成整个 data 目录，读满 16MB 后静默跳过）。
// 只读；只认本机盘符路径，本身是 junction 或符号链接的目录、下层的链接、隐藏目录和 node_modules 都不进。
export function readQuoteSources(dirs, { since = 0, files: extra = [] } = {}) {
  const { quoteFiles, quoteDepth, quoteMaxFiles, quoteFileBytes, quoteMaxBytes } = RESEARCH_TASK_RULES;
  const id = (d) => `${d.toLowerCase()}\\`;
  const clean = (list) => [...new Map((list ?? []).filter(localPath).map(d => path.win32.normalize(d).replace(/[\\/]+$/, '')).map(d => [id(d), d])).values()];
  const roots = clean(dirs);
  const singles = clean(extra).filter(f => quoteFiles.test(f) && !roots.some(d => id(f).startsWith(id(d))));
  if (!roots.length && !singles.length) return { reason: '没有本机盘符上的产物目录' };
  const unique = roots.filter(d => !roots.some(o => o !== d && id(d).startsWith(id(o))));
  const keys = [];
  const texts = [];
  const urls = [];
  const skipped = [];
  let files = 0;
  let bytes = 0;
  const read = (file) => {
    if (++files > quoteMaxFiles) throw new RangeError(`产物目录里的原话文件超过 ${quoteMaxFiles} 个`);
    try {
      const stat = statSync(file);
      if (!stat.isFile() || Math.max(stat.mtimeMs, stat.birthtimeMs) < since) return;
      if (stat.size > quoteFileBytes) return void skipped.push({ file, why: `单个文件超过 ${quoteFileBytes} 字节` });
      if (bytes + stat.size > quoteMaxBytes) return void skipped.push({ file, why: `本次合计读入超过 ${quoteMaxBytes} 字节` });
      const entry = quoteFileEntry(file, stat);
      keys.push(entry.key);
      texts.push(entry.text);
      urls.push(entry.urls);
      bytes += stat.size;
    } catch (error) {
      if (error?.code !== 'ENOENT') skipped.push({ file, why: `读取失败（${error?.code ?? error?.message ?? 'unknown'}）` });
    }
  };
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (error) {
      if (error?.code !== 'ENOENT') skipped.push({ file: dir, why: `目录读取失败（${error?.code ?? error?.message ?? 'unknown'}）` });
      return;
    }
    for (const entry of entries) {
      const file = path.win32.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < quoteDepth && !entry.name.startsWith('.') && entry.name !== 'node_modules') walk(file, depth + 1);
      } else if (entry.isFile() && quoteFiles.test(entry.name)) read(file);
    }
  };
  try {
    for (const file of singles) read(file);
    for (const dir of unique) {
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
  return { keys, texts, urls, skipped };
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

function hasLinkInSources({ kind, id }, texts, urls) {
  if (kind === 'url') {
    const key = stripScheme(id);
    return urls.some(set => set.has(key));
  }
  if (kind === 'youtube') return texts.some(t => t.includes(id));
  if (kind === 'x' || kind === 'hn') {
    const re = new RegExp(`(?<!\\d)${id}(?!\\d)`);
    return texts.some(t => re.test(t));
  }
  if (kind === 'reddit') {
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRe(id)}(?![A-Za-z0-9])`, 'i');
    return texts.some(t => re.test(t));
  }
  return false;
}

// 最终答复里的链接和平台 ID、在本会话产物里找不到的项。复用原话核对的产物读取和缓存；
// 没有链接/ID 就不读盘；产物读不到、整项跳过，或有找不到的项而有文件因上限没读时不退回。
export function unverifiedLinks(text, dirs, log = () => {}, options) {
  const items = answerLinks(text);
  if (!items.length) return [];
  const { texts, urls, skipped = [], reason } = options?.sources ?? readQuoteSources(dirs, options);
  if (!options?.sources) for (const { file, why } of skipped) log(`链接和 ID 核对没读 ${file}：${why}`);
  if (reason) {
    log(`链接和 ID 核对跳过：${reason}`);
    return [];
  }
  const missing = items.filter(item => !hasLinkInSources(item, texts, urls)).map(item => item.id);
  if (missing.length && skipped.length) {
    log(`链接和 ID 核对跳过：${missing.length} 个链接或 ID 没找到，但有 ${skipped.length} 个文件或目录没读，这次不退回`);
    return [];
  }
  return missing;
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
