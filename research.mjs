import { readFileSync, statSync } from 'node:fs';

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
