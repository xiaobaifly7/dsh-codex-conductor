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

function appendAll(dst, src) {
  for (let i = 0; i < src.length; i++) dst.push(src[i]);
}

// 最终答复“来源原话”一节里引用的原话：「」里的内容和 > 引用行（> 行里有「」“”时只取引号里的），
// 截断处分开的各段分别查，不足 quoteMinChars 个字符的不查。
// 跳过单独成行的出处行（—/——/--/来源：/Source: 开头）和单独成行的译文行（（译：……）），免得译文或说明里的「」触发误报。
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
    if (block === undefined && (/^[ \t]*(?:——|—|--|来源\s*[:：]|source\s*[:：])/i.test(line) ||
      /^[ \t]*[（(]\s*(?:译文?|翻译|中文(?:大意|译文|翻译)|Translation)\s*[:：]/i.test(line))) continue;
    const spans = [...line.matchAll(block === undefined ? /「([^」]+)」/g : /「([^」]+)」|“([^”]+)”/g)].map(m => m[1] ?? m[2]);
    if (spans.length) appendAll(quotes, spans);
    else if (block) quotes.push(blockQuote(block) ?? '');
  }
  const segments = quotes.flatMap(q => q.split(QUOTE_CUT)).map(normalizeQuote).map(q => q.replace(EMPHASIS, '').replace(/^["'\s]+|["'\s]+$/g, ''));
  return [...new Set(segments.filter(q => [...q].length >= RESEARCH_TASK_RULES.quoteMinChars))];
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

function linksEqual(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'url') return stripScheme(a.id) === stripScheme(b.id);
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
// YouTube、X、Reddit、HN 按平台 ID 比对；普通 http(s) 链接按 normalizeUrl 规范化后比对。
export function answerLinks(text) {
  const seen = new Map();
  for (const u of scanRawUrls(text)) {
    const item = classifyUrl(u);
    if (!item) continue;
    const key = `${item.kind}:${item.id}`;
    if (!seen.has(key)) seen.set(key, { kind: item.kind, id: item.id });
  }
  return [...seen.values()];
}

// 固定原话格式解析器（答复侧和已验收综述报告共用）：
// - sectionOnly=true（答复侧）：只解析「来源原话」（Source quotes）小节，从该标题开始到下一个同级或更高级标题结束；
//   小节里每个 > 块或「」都必须符合块写法或单行写法，否则返回 formatError。
// - sectionOnly=false（综述报告侧）：扫描整份报告，提取符合固定格式的（原文, 链接）对。
function stripMatchingOuterQuotes(s) {
  let out = s.trim();
  for (let pass = 0; pass < 2; pass++) {
    if ((out.startsWith('"') && out.endsWith('"') && out.length > 2) ||
        (out.startsWith('“') && out.endsWith('”') && out.length > 2) ||
        (out.startsWith('「') && out.endsWith('」') && out.length > 2)) {
      out = out.slice(1, -1).trim();
    } else break;
  }
  return out;
}

function cleanFormattedSegments(rawText) {
  const minChars = RESEARCH_TASK_RULES.quoteMinChars;
  const unwrapped = stripMatchingOuterQuotes(normalizeQuote(rawText));
  const pieces = unwrapped.split(QUOTE_CUT)
    .map(normalizeQuote)
    .map(q => q.replace(EMPHASIS, '').replace(/^["'\s]+|["'\s]+$/g, ''))
    .filter(q => [...q].length >= minChars);
  const fullClean = unwrapped
    .replace(new RegExp(QUOTE_CUT.source, 'g'), ' ')
    .replace(EMPHASIS, '')
    .replace(/^["'“”「」\s]+|["'“”「」\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const segments = [...new Set(pieces)];
  return { segments, fullClean, preview: segments[0] ?? fullClean };
}

function hasTranslationInside(linesArr) {
  const transLine = RESEARCH_TASK_RULES.quoteTranslationLine;
  const inlineTrans = RESEARCH_TASK_RULES.quoteInlineTranslation;
  for (const raw of linesArr) {
    const trimmed = String(raw ?? '').replace(/^[*_]+|[*_]+$/g, '').trim();
    if (transLine.test(trimmed) || inlineTrans.test(String(raw ?? ''))) return true;
  }
  return false;
}

export function parseFormattedQuotes(text, { sectionOnly = true } = {}) {
  const attrPrefix = RESEARCH_TASK_RULES.quoteAttrPrefix;
  const transLine = RESEARCH_TASK_RULES.quoteTranslationLine;
  const minChars = RESEARCH_TASK_RULES.quoteMinChars;
  const lines = String(text ?? '').split(/\r?\n/);
  let startIdx = 0;
  let endIdx = lines.length;
  if (sectionOnly) {
    const [quotesHeading, ...others] = RESEARCH_TASK_RULES.finalHeadings;
    const start = lines.findIndex(line => headingPattern(quotesHeading).test(line));
    if (start < 0) return [];
    const level = lines[start].match(/^[ \t]*(#{1,6})\s/)?.[1].length;
    startIdx = start + 1;
    for (let i = start + 1; i < lines.length; i++) {
      if (others.some(names => headingPattern(names).test(lines[i])) ||
          (level && new RegExp(`^[ \\t]*#{1,${level}}\\s`).test(lines[i]))) {
        endIdx = i;
        break;
      }
    }
  }
  const items = [];
  let inFence = false;
  for (let i = startIdx; i < endIdx; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    // 块写法：连续 > 行，出处行须紧跟在最后一行 > 后面（中间不能有空行）。
    if (/^[ \t]*>/.test(line)) {
      const blockStart = i;
      let blockEnd = i;
      while (blockEnd + 1 < endIdx && /^[ \t]*>/.test(lines[blockEnd + 1])) blockEnd++;
      const innerLines = [];
      const contentLines = [];
      for (let k = blockStart; k <= blockEnd; k++) {
        const inner = lines[k].replace(/^[ \t]*>(?:[ \t]*>)*[ \t]?/, '');
        innerLines.push(inner);
        const stripped = inner.replace(/^[*_]+|[*_]+$/g, '').trim();
        if (!transLine.test(stripped)) contentLines.push(inner);
      }
      const hasTrans = hasTranslationInside(innerLines);
      let cleaned = cleanFormattedSegments(contentLines.join(' '));
      if (!cleaned.segments.length && [...cleaned.fullClean].length < minChars && hasTrans) {
        cleaned = cleanFormattedSegments(innerLines.join(' '));
      }
      if (!cleaned.segments.length && [...cleaned.fullClean].length < minChars && !hasTrans) {
        i = blockEnd;
        continue;
      }
      const nextIdx = blockEnd + 1;
      const errors = [];
      if (hasTrans) errors.push('译文不能写进 > 行，请放在出处行之后单独一行写（译：……）');
      let url;
      let link;
      let endLine = blockEnd;
      if (nextIdx < endIdx && attrPrefix.test(lines[nextIdx])) {
        endLine = nextIdx;
        i = nextIdx;
        const urls = extractHttpUrls(lines[nextIdx]);
        url = urls[0];
        link = url ? classifyUrl(url) : undefined;
        if (!link) errors.push('出处行缺少完整的 http(s) 链接');
      } else {
        i = blockEnd;
        if (nextIdx < endIdx && lines[nextIdx].trim() === '' && nextIdx + 1 < endIdx && attrPrefix.test(lines[nextIdx + 1])) {
          errors.push('出处行与最后一行 > 之间不能有空行');
        } else {
          errors.push('缺出处行（须紧跟在最后一行 > 后面，以 —、——、--、来源： 或 Source: 开头并附完整 http(s) 链接）');
        }
      }
      const segments = cleaned.segments.length ? cleaned.segments : (cleaned.fullClean ? [cleaned.fullClean] : []);
      if (sectionOnly || (!errors.length && link)) {
        items.push({
          index: items.length + 1,
          kind: 'block',
          text: cleaned.preview,
          segments,
          url,
          link: link ? { ...link, raw: url } : undefined,
          formatError: errors.length ? errors.join('；') : null,
          startLine: blockStart,
          endLine,
        });
      }
      continue;
    }
    if (/^[ \t]*#{1,6}[ \t]/.test(line)) continue;
    // 独立的中文译文行（（译：……））和独立出处行跳过，不把其中的「」误判为单行原话。
    if (/^[ \t]*[（(]\s*(?:译文?|翻译|中文(?:大意|译文|翻译)|Translation)\s*[:：]/i.test(line)) continue;
    if (attrPrefix.test(line)) continue;
    if (!line.includes('「')) continue;
    // 单行写法：「原文逐字」— 作者 · 日期 · https://完整链接（可选列表项前缀）
    const sm = line.match(/^[ \t]*(?:(?:[-*+•]|\d+[.)、])[ \t]+)?「([^」\n]+)」[ \t]*((?:——|—|--|来源\s*[:：]|source\s*[:：]).*)$/i);
    if (sm) {
      const rawQuote = sm[1];
      const attrPart = sm[2];
      const hasTrans = hasTranslationInside([rawQuote]);
      const cleaned = cleanFormattedSegments(rawQuote);
      if (!cleaned.segments.length && [...cleaned.fullClean].length < minChars && !hasTrans) continue;
      const urls = extractHttpUrls(attrPart);
      const url = urls[0];
      const link = url ? classifyUrl(url) : undefined;
      const extraInline = [...attrPart.matchAll(/「([^」\n]+)」/g)]
        .some(m => [...normalizeQuote(m[1])].length >= minChars);
      const errors = [];
      if (hasTrans) errors.push('译文不能写进「」里，请放在出处行之后单独一行写（译：……）');
      if (!link) errors.push('出处行缺少完整的 http(s) 链接');
      if (extraInline) errors.push('一行只能写一条单行原话，请分行书写');
      const segments = cleaned.segments.length ? cleaned.segments : (cleaned.fullClean ? [cleaned.fullClean] : []);
      if (sectionOnly || (!errors.length && link)) {
        items.push({
          index: items.length + 1,
          kind: 'inline',
          text: cleaned.preview,
          segments,
          url,
          link: link ? { ...link, raw: url } : undefined,
          formatError: errors.length ? errors.join('；') : null,
          startLine: i,
          endLine: i,
        });
      }
      continue;
    }
    if (!sectionOnly) continue;
    for (const m of line.matchAll(/「([^」\n]+)」/g)) {
      const rawQuote = m[1];
      const hasTrans = hasTranslationInside([rawQuote]);
      const cleaned = cleanFormattedSegments(rawQuote);
      if (!cleaned.segments.length && [...cleaned.fullClean].length < minChars && !hasTrans) continue;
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
        link: undefined,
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
  const key = compareKey(text) + (/\.json$/i.test(file) ? subtitleText(raw) : '');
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

// 读产物目录下的原话文件（和单独给出的文件 files），返回每个文件的比对键 keys、解码文本 texts、延迟计算的规范化链接集合 urls、文件缓存条目 files 和因大小上限没读的文件 skipped；整项跳过时给出 reason。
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
  const fileEntries = [];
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
      fileEntries.push({ file, entry });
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

function hasLinkInSources({ kind, id }, texts, files, urls) {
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
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRe(id)}(?![A-Za-z0-9])`, 'i');
    return texts.some(t => re.test(t));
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
  const missing = items.filter(item => !hasLinkInSources(item, texts, files, files ? undefined : sources.urls)).map(item => item.id);
  if (missing.length && skipped.length) {
    log(`链接核对跳过：${missing.length} 个链接没找到，但有 ${skipped.length} 个文件或目录没读，这次不退回`);
    return [];
  }
  return missing;
}

// --- 原话与链接固定格式配对核对（0.9.228：a. 已验收综述报告 -> b. 已知采集器精确解析 -> c. 未知格式仅核链接存在） ---
const normWinPath = (p) => path.win32.normalize(String(p ?? '')).toLowerCase();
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
  return String(s ?? '').replace(/<\/?(?:p|i|b|em|strong|code|pre|br|a(?:\s+[^>]*)?)\s*\/?>/gi, ' ');
}

function hnText(parts) {
  const raw = joinParts(parts);
  if (!raw) return '';
  if (!raw.includes('<')) return raw;
  return `${raw}\0${stripSimpleHtml(raw)}`;
}

function pushCollectorRecord(out, text, url, parentUrl) {
  if (typeof text !== 'string' || !text.trim()) return;
  const key = compareKey(text);
  if (key.length < RESEARCH_TASK_RULES.quoteMinChars) return;
  const u1 = typeof url === 'string' ? trimUrl(url) : undefined;
  const l1 = u1 ? classifyUrl(u1) : undefined;
  const u2 = typeof parentUrl === 'string' ? trimUrl(parentUrl) : undefined;
  const l2 = u2 ? classifyUrl(u2) : undefined;
  if (l1) {
    const same = l2 && linksEqual(l1, l2);
    out.push({
      key,
      url: u1,
      link: { ...l1, raw: u1 },
      parentUrl: same ? undefined : (l2 ? u2 : undefined),
      parentLink: same ? undefined : (l2 ? { ...l2, raw: u2 } : undefined),
    });
  } else if (l2) {
    out.push({ key, url: u2, link: { ...l2, raw: u2 }, parentUrl: undefined, parentLink: undefined });
  }
}

// 解包 playwright-mychrome MCP JSON-RPC 外壳（{ result: { content: [{ text: "### Result\n{...}" }] } }）。
function unwrapMcpResult(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const res = obj.result && typeof obj.result === 'object' ? obj.result : obj;
  const text = Array.isArray(res?.content) ? res.content[0]?.text : undefined;
  if (typeof text !== 'string') return obj;
  const marker = text.indexOf('### Result\n');
  const slice = (marker >= 0 ? text.slice(marker + '### Result\n'.length) : text).trimStart();
  if (!slice.startsWith('{') && !slice.startsWith('[')) return obj;
  try { return JSON.parse(slice); } catch {}
  const nextSection = slice.indexOf('\n### ');
  if (nextSection > 0) {
    try { return JSON.parse(slice.slice(0, nextSection)); } catch {}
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
      pushCollectorRecord(out, joinParts(parts), itemUrl, altUrl);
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
          const cText = joinParts([c.body, c.excerpt, c.text]);
          const cUrl = fullRedditUrl(c.url ?? c.permalink) ?? (isValidHttpUrl(c.url) ? c.url : undefined) ?? itemUrl;
          pushCollectorRecord(out, cText, cUrl, itemUrl);
        }
      }
    }
  }
  return true;
}

// 2) reddit_capture 原始输出与规范化输出（captures/*-capture.json、nav*.payload.json、normalized/*-comments.json、merged-*.json、parsed/post-*.json、post-*.json）。
function extractRedditCapture(root, out) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return false;
  let matched = false;
  if (Array.isArray(root.responses) && root.responses.some(r => r && (Array.isArray(r.posts) || Array.isArray(r.comments)))) {
    matched = true;
    const rootPostId = extractRedditPostId(root.url);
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
          const parentUrl = (pid ? `https://www.reddit.com/comments/${pid}/` : undefined) ?? respUrl;
          const cUrl = fullRedditUrl(a.permalink) ?? parentUrl;
          pushCollectorRecord(out, joinParts([c.body, c.text]), cUrl, parentUrl);
        }
      }
    }
  }
  if (root.platform === 'Reddit' && Array.isArray(root.records)) {
    matched = true;
    const rootPid = stripT3(root.root_id);
    for (let i = 0; i < root.records.length; i++) {
      const r = root.records[i];
      if (!r || typeof r !== 'object') continue;
      const pid = rootPid ?? extractRedditPostId(r.url) ?? extractRedditPostId(r.source_endpoint) ?? stripT3(r.parent_id);
      const parentUrl = fullRedditUrl(r.source_endpoint) ?? (pid ? `https://www.reddit.com/comments/${pid}/` : undefined);
      const recUrl = fullRedditUrl(r.url ?? r.permalink) ?? parentUrl;
      pushCollectorRecord(out, joinParts([r.title, r.text, r.body]), recUrl, parentUrl);
    }
  }
  if (root.post && typeof root.post === 'object' &&
      (stripT3(root.post.id) || isRedditUrl(root.post.permalink) || isRedditUrl(root.post.url) || typeof root.post.subreddit === 'string')) {
    matched = true;
    const p = root.post;
    const postUrl = fullRedditUrl(p.permalink ?? p.url) ?? redditPostUrl(p.id, p.subreddit);
    pushCollectorRecord(out, joinParts([p.title, p.body, p.selftext]), postUrl);
    if (Array.isArray(root.comments)) {
      for (let i = 0; i < root.comments.length; i++) {
        const c = root.comments[i];
        if (!c || typeof c !== 'object') continue;
        const cUrl = fullRedditUrl(c.url ?? c.permalink) ?? postUrl;
        pushCollectorRecord(out, joinParts([c.text, c.body]), cUrl, postUrl);
      }
    }
  }
  if (root.platform === 'Reddit' && !Array.isArray(root.records) && (typeof root.title === 'string' || typeof root.body === 'string')) {
    matched = true;
    const postUrl = fullRedditUrl(root.url ?? root.permalink) ?? redditPostUrl(root.fullname ?? root.id, root.subreddit);
    pushCollectorRecord(out, joinParts([root.title, root.body]), postUrl);
    if (Array.isArray(root.comments)) {
      for (let i = 0; i < root.comments.length; i++) {
        const c = root.comments[i];
        if (!c || typeof c !== 'object') continue;
        const cUrl = fullRedditUrl(c.url ?? c.permalink) ?? postUrl;
        pushCollectorRecord(out, joinParts([c.text, c.body]), cUrl, postUrl);
      }
    }
  }
  return matched;
}

// 3) Arctic Shift / Reddit API JSON（Listing 树、{ data: [...] }、裸数组或单条 post/comment 对象，comment 用 link_id 指回主帖）。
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
      for (let i = root.length - 1; i >= 0; i--) stack.push({ node: root[i], postUrl: undefined });
    } else {
      stack.push({ node: root, postUrl: undefined });
    }
    let discoveredPostUrl;
    while (stack.length) {
      const { node, postUrl } = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.kind === 'Listing' && Array.isArray(node.data?.children)) {
        const ch = node.data.children;
        for (let i = ch.length - 1; i >= 0; i--) stack.push({ node: ch[i], postUrl: postUrl ?? discoveredPostUrl });
      } else if (node.kind === 't3' && node.data && typeof node.data === 'object') {
        const d = node.data;
        const pUrl = fullRedditUrl(d.permalink) ?? redditPostUrl(d.id, d.subreddit);
        if (pUrl && !discoveredPostUrl) discoveredPostUrl = pUrl;
        pushCollectorRecord(out, joinParts([d.title, d.selftext]), pUrl);
      } else if (node.kind === 't1' && node.data && typeof node.data === 'object') {
        const d = node.data;
        const pid = stripT3(d.link_id) ?? extractRedditPostId(d.permalink) ?? stripT3(d.parent_id);
        const parentUrl = postUrl ?? discoveredPostUrl ?? (pid ? redditPostUrl(pid, d.subreddit) : undefined);
        const cUrl = fullRedditUrl(d.permalink) ?? parentUrl;
        pushCollectorRecord(out, d.body, cUrl, parentUrl);
        if (d.replies && typeof d.replies === 'object') {
          stack.push({ node: d.replies, postUrl: parentUrl });
        }
      }
    }
    return true;
  }
  const list = Array.isArray(root) ? root
    : (Array.isArray(root.data) && root.ok !== true ? root.data : (isArcticRedditItem(root) ? [root] : null));
  if (!list || !list.some(isArcticRedditItem)) return false;
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (!isArcticRedditItem(x)) continue;
    const isComment = typeof x.link_id === 'string' ||
      (typeof x.body === 'string' && !('title' in x) && !('selftext' in x));
    if (isComment) {
      const pid = stripT3(x.link_id) ?? extractRedditPostId(x.permalink) ?? stripT3(x.parent_id);
      const parentUrl = pid ? redditPostUrl(pid, x.subreddit) : undefined;
      const cid = typeof x.id === 'string' ? x.id.replace(/^t1_/i, '') : '';
      const sub = typeof x.subreddit === 'string' ? x.subreddit.replace(/^r\//i, '').trim() : '';
      const fallbackCommentUrl = pid && cid
        ? (sub ? `https://www.reddit.com/r/${sub}/comments/${pid}/comment/${cid}/` : `https://www.reddit.com/comments/${pid}/_/${cid}/`)
        : parentUrl;
      const cUrl = fullRedditUrl(x.permalink) ?? (isRedditUrl(x.url) ? x.url : undefined) ?? fallbackCommentUrl;
      pushCollectorRecord(out, x.body, cUrl, parentUrl);
    } else {
      const pid = stripT3(x.id) ?? extractRedditPostId(x.permalink) ?? x.id;
      const pUrl = fullRedditUrl(x.permalink) ?? (isRedditUrl(x.url) ? x.url : undefined) ?? redditPostUrl(pid, x.subreddit);
      pushCollectorRecord(out, joinParts([x.title, x.selftext, x.body]), pUrl);
    }
  }
  return true;
}

// 4) HN Algolia / Firebase / tree JSON（story、comment；comment 用 story_id 或沿父级继承主帖链接）。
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

// 5) X 采集器：bird JSON、FxTwitter JSON、OpenCLI twitter search/thread、x-capture extracted / GraphQL、x-reply-trees。
function emitXTweet(t, out, fallbackParentUrl) {
  if (!t || typeof t !== 'object') return;
  const author = typeof t.author === 'string' ? t.author
    : (t.author?.username ?? t.author?.screen_name ?? t.user?.screen_name ?? t.author_handle ??
      t.core?.user_results?.result?.core?.screen_name ?? t.core?.user_results?.result?.legacy?.screen_name);
  const url = (isXUrl(t.permanent_url) ? t.permanent_url : undefined) ??
    (isXUrl(t.url) ? t.url : undefined) ??
    xStatusUrl(t.id ?? t.rest_id, author);
  const parentId = t.conversationId ?? t.conversation_id_str ?? t.raw?.legacy?.conversation_id_str ??
    t.legacy?.conversation_id_str ?? t.inReplyToStatusId ?? t.in_reply_to_status_id_str ??
    t.legacy?.in_reply_to_status_id_str ?? t.in_reply_to ?? t.replying_to_status ?? t.parent_id;
  const parentUrl = fallbackParentUrl ?? xStatusUrl(parentId);
  const text = joinParts([
    t.note_tweet?.note_tweet_results?.result?.text,
    t.raw?.note_tweet?.note_tweet_results?.result?.text,
    t.text,
    t.full_text,
    t.raw_text?.text,
    t.legacy?.full_text,
    t.raw?.legacy?.full_text,
  ]);
  pushCollectorRecord(out, text, url, parentUrl);
  const qt = t.quotedTweet ?? t.quoted_tweet ?? t.quote;
  if (qt && typeof qt === 'object') emitXTweet(qt, out, url);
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
  // x-reply-trees.json: { threads: [{ root_id, tree: { ..., children: [...] } }] }
  if (!Array.isArray(root) && Array.isArray(root.threads) && root.threads.some(th => th?.tree && typeof th.tree === 'object')) {
    for (let i = 0; i < root.threads.length; i++) {
      const th = root.threads[i];
      if (!th?.tree || typeof th.tree !== 'object') continue;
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
    return true;
  }
  // Raw GraphQL x-capture responses (TweetDetail / SearchTimeline)
  if (!Array.isArray(root) && (Array.isArray(root.responses) || root.response?.body?.data || root.data?.threaded_conversation_with_injections_v2 || root.data?.search_by_raw_query)) {
    const rootUrl = (isXUrl(root.url) ? root.url : undefined) ?? xStatusUrl(root.root_id);
    const stack = [];
    if (Array.isArray(root.responses)) {
      for (let i = root.responses.length - 1; i >= 0; i--) {
        const d = root.responses[i]?.body?.data;
        if (d) stack.push(d);
      }
    } else {
      stack.push(root.response?.body?.data ?? root.data);
    }
    let found = false;
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
        continue;
      }
      if ('promotedMetadata' in node) continue;
      if (node.tweet_results && typeof node.tweet_results === 'object') {
        const r = node.tweet_results.result;
        const tw = r?.tweet ?? r;
        if (tw?.rest_id && tw?.legacy) {
          emitXTweet(tw, out, rootUrl);
          found = true;
        }
        continue;
      }
      for (const k of ['threaded_conversation_with_injections_v2', 'search_by_raw_query', 'search_timeline', 'timeline', 'instructions', 'entries', 'entry', 'content', 'items', 'moduleItems', 'item', 'itemContent']) {
        if (node[k] && typeof node[k] === 'object') stack.push(node[k]);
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

// 6) YouTube 字幕 / 详情 / 评论 / 集合 JSON（视频 ID + 全部分段拼接，保留同对象标题/简介，支持子目录文件名提取视频 ID）。
function videoIdFromFilename(file) {
  const base = path.win32.basename(file).replace(/\.json$/i, '');
  const cleaned = base
    .replace(/^(?:youtube[-_])?(?:transcript|subtitles?|captions?|sub|comments|details|video)[-_]/i, '')
    .replace(/(?:\.[a-z]{2}(?:-[A-Za-z0-9]{2,4})?|[-_](?:transcript|subtitles?|captions?|sub|auto))+$/i, '');
  if (!/^[A-Za-z0-9_-]{11}$/.test(cleaned)) return;
  if (!(/\d/.test(cleaned) || (/[a-z]/.test(cleaned) && /[A-Z]/.test(cleaned)))) return;
  return cleaned;
}

function ytIdFromObject(obj) {
  if (!obj || typeof obj !== 'object') return;
  if (isYtUrl(obj.url)) {
    const c = classifyUrl(obj.url);
    if (c?.kind === 'youtube') return c.id;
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
    } else {
      const key = compareKey(joined);
      if (key.length >= RESEARCH_TASK_RULES.quoteMinChars) {
        out.push({ key, url: undefined, link: undefined, parentUrl: undefined, parentLink: undefined, isBareSubtitle: true });
      }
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
    if (url) {
      pushCollectorRecord(out, segTexts.join(' '), url);
      pushCollectorRecord(out, joinParts([root.title, root.description, root.body]), url);
    } else {
      const key = compareKey(segTexts.join(' '));
      if (key.length >= RESEARCH_TASK_RULES.quoteMinChars) {
        out.push({ key, url: undefined, link: undefined, parentUrl: undefined, parentLink: undefined, isBareSubtitle: true });
      }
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
  // 6d) youtube-collection.json 或含 YouTube 条目的 videos / unique_search_candidates / items 列表
  let any = false;
  for (const key of ['unique_search_candidates', 'videos', 'items']) {
    const arr = root[key];
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (!v || typeof v !== 'object') continue;
      const vUrl = (isYtUrl(v.url) ? v.url : undefined) ?? (key !== 'items' ? ytWatchUrl(v.video_id ?? v.videoId ?? v.id) : undefined);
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
  return any;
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
    const fullKey = compareKey(q.segments.join(' '));
    if (fullKey.length < RESEARCH_TASK_RULES.quoteMinChars) continue;
    out.push({ url: q.url, link: q.link, fullKey });
  }
  entry.reportQuotes = out;
  return out;
}

// 最终答复「来源原话」的固定格式与出处配对核对：
// - 只解析「来源原话」（Source quotes）小节；格式不符（缺出处行、空行隔开、无完整 http(s) 链接、译文写进 > 或「」）直接报 format_error；
// - 配对优先级：a. 已验收综述报告（同一解析器）-> b. 已知采集器精确解析（本条链接或父帖链接均算通过）-> c. 未知格式不做错配判定；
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

      // a. 已验收综述报告优先
      const matchedReports = [];
      for (let i = 0; i < reportQuotes.length; i++) {
        const r = reportQuotes[i];
        if (segKeys.every(k => r.fullKey.includes(k))) matchedReports.push(r);
      }
      if (matchedReports.length) {
        if (!matchedReports.some(r => linksEqual(q.link, r.link))) {
          const expected = matchedReports[0].url;
          const chars = [...q.text];
          const preview = chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : q.text;
          issues.push({
            kind: 'mismatch',
            index: q.index,
            quote: q.text,
            expected,
            actual: q.url,
            source: 'report',
            message: `第 ${q.index} 条原话「${preview}」出自 ${expected}，答复里配的是 ${q.url}，请改成报告里这条原话的原链接。`,
          });
        }
        continue;
      }

      // b. 已知采集器产物精确解析（原话本身不在产物里由 unverifiedQuotes 负责，这里跳过）
      const presentKeys = segKeys.filter(k => keys.some(fk => fk.includes(k)));
      if (!presentKeys.length) continue;
      const matchedRecords = [];
      for (let i = 0; i < files.length; i++) {
        const { file, entry } = files[i];
        if (!entry.isJson || reportSet.has(normWinPath(file))) continue;
        if (!presentKeys.some(k => entry.key.includes(k))) continue;
        const recs = getCollectorRecords(file, entry);
        for (let j = 0; j < recs.length; j++) {
          const rec = recs[j];
          if (!presentKeys.every(k => rec.key.includes(k))) continue;
          if (rec.isBareSubtitle && !rec.link) {
            const base = path.win32.basename(file);
            for (let s = 0; s < files.length; s++) {
              if (files[s].file === file) continue;
              for (const vid of getEntryYoutubeIds(files[s].entry)) {
                if (base.includes(vid)) {
                  const u = ytWatchUrl(vid);
                  matchedRecords.push({ ...rec, url: u, link: { kind: 'youtube', id: vid, raw: u } });
                }
              }
            }
          } else if (rec.link) {
            matchedRecords.push(rec);
          }
        }
      }
      if (!matchedRecords.length) continue; // c. 格式未知文件，不做错配判定
      const ok = matchedRecords.some(r =>
        linksEqual(q.link, r.link) || (r.parentLink && linksEqual(q.link, r.parentLink)));
      if (!ok) {
        const expected = matchedRecords[0].url;
        const chars = [...q.text];
        const preview = chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : q.text;
        issues.push({
          kind: 'mismatch',
          index: q.index,
          quote: q.text,
          expected,
          actual: q.url,
          source: 'collector',
          message: `第 ${q.index} 条原话「${preview}」出自 ${expected}，答复里配的是 ${q.url}，请改成报告里这条原话的原链接。`,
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
