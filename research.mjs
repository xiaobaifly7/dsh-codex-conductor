import path from 'node:path';

// 调研采集单的识别规则（e2e5，11-30）：last30days 引擎单与社交补采单。改识别口径只改这里。
export const RESEARCH_TASK_RULES = {
  // 引擎单：正文同时出现这几项（collectors/last30days/run.ps1 也满足）。
  engine: [/last30days/i, /\brun\.ps1\b/i],
  // 社交补采单：正文出现任一项，且不是引擎单（引擎单里写 OpenCLI 兜底授权是正确做法）。
  social: [/reddit_capture/i, /x_capture/i, /\bopencli\b[^\n]{0,40}\btwitter\b/i, /mychrome_client/i],
  // 引擎单里明文禁止 X 流程的写法：禁止运行 refresh-x-cookies / 不刷新 Cookie、不换 OpenCLI。
  xRefreshBanned: /(?:禁止|不要|不得|不准|严禁|勿)[^。；;，,、\n]{0,6}(?:refresh-x-cookies|刷新\s*(?:x\s*的?\s*)?cookie)|不(?:再)?(?:运行|执行|跑|调用)?\s*(?:refresh-x-cookies|刷新\s*(?:x\s*的?\s*)?cookie)/iu,
  xOpenCliBanned: /(?:禁止|不要|不得|不准|严禁|勿|不)(?:再)?\s*(?:换用|改用|切换到|切到|换到|换|改|切|使用|调用|用|走)\s*opencli/iu,
  // 只针对 403/429、登录或验证页、锁号（或 X 正常）的那句停止规则是正确写法，不拦；同句带上 401、auth、fetch failed 等就是把可恢复的失败也写成了停止。
  xStopOnly: /403|429|验证页|登录页|登录或验证|锁号|captcha|\bok\b|正常|成功/i,
  xRecoverable: /401|auth|fetch failed|unreachable|超时|timeout|任何|所有|一切|失败|报错|不是\s*ok|非\s*ok|not ok/i,
  // 本轮派过调研采集单时，最终答复必须有的小标题。
  finalHeadings: ['来源原话', '已核实事实', '个人看法'],
};
const matchesAll = (task, patterns) => typeof task === 'string' && patterns.every(p => p.test(task));
export const researchEngineTask = (task) => matchesAll(task, RESEARCH_TASK_RULES.engine);
export const researchSocialTask = (task) => typeof task === 'string' && !researchEngineTask(task) &&
  RESEARCH_TASK_RULES.social.some(p => p.test(task));
export const researchTask = (task) => researchEngineTask(task) || researchSocialTask(task);

export function xFlowRefusal(task) {
  if (!researchEngineTask(task)) return;
  const { xRefreshBanned, xOpenCliBanned, xStopOnly, xRecoverable } = RESEARCH_TASK_RULES;
  const sentence = task.split(/[。！？!?\n]/).find(s => (xRefreshBanned.test(s) || xOpenCliBanned.test(s)) &&
    !(xStopOnly.test(s) && !xRecoverable.test(s)));
  if (sentence === undefined) return;
  return `codex_run: last30days 引擎单的任务书禁止了 X 的恢复步骤：「${sentence.trim().slice(0, 120)}」。` +
    '正确做法：source_status.x 不是 ok 时，先运行 refresh-x-cookies 刷新 Cookie，只重跑 X 一次；仍失败再用 OpenCLI twitter search。' +
    '只有 403/429、登录或验证页、锁号才整个 X 停止。改好任务书后重新派单。';
}

// 最终答复缺的小标题：要求出现在行首（可带 #、**、【、编号）。
export function missingResearchHeadings(text) {
  return RESEARCH_TASK_RULES.finalHeadings.filter(heading =>
    !new RegExp(`^[ \\t>]*(?:(?:#{1,6}|\\*\\*|【|[一二三四五六七八九十\\d]+[、.．)）])[ \\t]*)*${heading}`, 'mu').test(text ?? ''));
}

// 引擎单 --output 指向的 engine.json；相对路径按任务 cwd。
export function engineOutputPath(task, cwd) {
  const m = typeof task === 'string' && task.match(/--output\s+(?:"([^"\n]+)"|'([^'\n]+)'|(\S+))/);
  const file = m && (m[1] ?? m[2] ?? m[3]);
  if (!file) return;
  return path.isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file) || !cwd ? file : `${String(cwd).replace(/[\\/]+$/, '')}/${file}`;
}

// engine.json 的 source_status 里、最终答复没有原样写出的状态值（如 x=unreachable）。
export function missingSourceStates(text, sourceStatus) {
  if (!sourceStatus || typeof sourceStatus !== 'object') return [];
  return Object.entries(sourceStatus).filter(([, value]) => typeof value?.state === 'string' && value.state &&
    !new RegExp(`(?<![A-Za-z_-])${value.state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z_-])`, 'i').test(text ?? ''))
    .map(([source, value]) => `${source}=${value.state}`);
}
