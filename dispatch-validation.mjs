import { readFileSync } from 'node:fs';

const reloadQuery = new URL(import.meta.url).search;
const { checkEngine } = await import(new URL(`./engines.mjs${reloadQuery}`, import.meta.url));
const { under } = await import(new URL(`./guard.mjs${reloadQuery}`, import.meta.url));
const { taskScopePath } = await import(new URL(`./task-prompts.mjs${reloadQuery}`, import.meta.url));

// 外部看门狗通过 send-request 补发的固定话术。
const AUTOMATIC_TEXTS = new Set(['继续']);
const messageText = (e) => (Array.isArray(e.data?.content) ? e.data.content : []).filter(c => c?.type === 'text').map(c => c.text).join('\n');
// 夜间自动代答（bark-ring-night）和本插件代发的消息都带用户身份，只能按 via 区分。
const automaticSource = source => source.via === 'bark-ring-night' || source.via?.startsWith('codex-conductor');
// 用户本人最近一条消息的文字：不算插件代发、夜间自动代答、看门狗补发和其他来源（技能说明、记忆召回）的消息。
export function lastUserText(log) {
  const user = log.findLast(e => e.type === 'user/message' && e.data?.source?.kind === 'user' &&
    !automaticSource(e.data.source) && !AUTOMATIC_TEXTS.has(messageText(e).trim()));
  return user ? messageText(user) : '';
}
// dsh-agy-link 模型目录里的模型名：每个模型本身，加上「模型-档位」；读不到时返回 null，不拦。
export function catalogModels(file) {
  try {
    const catalog = JSON.parse(readFileSync(file, 'utf8'));
    const lists = [catalog?.current?.models, ...Object.values(catalog?.accounts ?? {}).map(account => account?.models)];
    const names = new Set();
    for (const model of lists.flat()) {
      if (typeof model?.id !== 'string') continue;
      names.add(model.id);
      for (const effort of Array.isArray(model.efforts) ? model.efforts : []) names.add(`${model.id}-${effort}`);
    }
    return names.size ? names : null;
  } catch {
    return null;
  }
}
const EFFORT_WORDS = { low: ['low', '低'], medium: ['medium', '中'], high: ['high', '高'], xhigh: ['xhigh', '超高'], max: ['max', '最高'] };
// 用户的话里要有模型的系列名（carbon、neon……），带档位的还要有档位（high 或「高」）；不要求写全 gemini-4-。
export function userNamedModel(text, model) {
  const words = model.toLowerCase().replace(/^gemini-\d+(?:\.\d+)?-/, '').split('-').filter(Boolean);
  const said = text.toLowerCase();
  return words.length > 0 && words.every(word => (EFFORT_WORDS[word] ?? [word]).some(form => said.includes(form)));
}
export function hasUserReply(log, job, owner, autoMessage) {
  return Boolean(userReplyEvent(log, job, owner, autoMessage));
}
export function userReplyEvent(log, job, owner, autoMessage) {
  // autoResume submits its restart notice with the user source; nobody answered anything.
  // 插件自己代发的续接、看门狗补发的“继续”都不是用户回复（宿主提问的自动代答 kind 是 user-question-reply，本来就不算）。
  const user = log.findLastIndex(e => e.type === 'user/message' && e.data?.source?.kind === 'user' &&
    !automaticSource(e.data.source) && !(autoMessage && messageText(e) === autoMessage) && !AUTOMATIC_TEXTS.has(messageText(e).trim()));
  if (user < 0) return;
  const replyAt = log[user].at ?? log[user].time;
  const review = job.verification;
  if (review?.blockers?.length && Number.isFinite(review.time) &&
      (!Number.isFinite(replyAt) || replyAt <= review.time * 1000)) return;
  const label = `Codex ${job.job_id}`;
  const native = log.findLast(e => e.type === 'job/registered' && e.data?.kind === 'codex' && e.data.owner === owner &&
    (e.data.label === label || e.data.label?.startsWith(`${label} · `)));
  const settled = native?.data?.jobId && log.findLastIndex(e => e.type === 'job/settled' && e.data?.jobId === native.data.jobId);
  const later = Number.isInteger(settled) && settled >= 0 ? user > settled :
    Number.isFinite(replyAt) && Number.isFinite(job.finished_at) && replyAt > job.finished_at * 1000;
  if (later) return log[user];
}

const writeAction = /新增|新建|创建|添加|加入|修改|改动|写入|改写|扩[大展]范围|写|改|\b(?:add|create|modify|write|edit)\b/iu;
function namedPaths(cwd, text) {
  const words = text.replace(writeAction, '$& ').matchAll(/["“`']([^"”`']+)["”`']|[^\s"'`“”‘’「」【】（），,、。；;：?!？！]+/gu);
  return new Set(Array.from(words, match => taskScopePath(cwd, match[1] ?? match[0])));
}

export function scopeApprovalMissing(job, scope, cwd, requested, overlaps, reply) {
  if (!scope?.length) return false;
  const previous = scope.map(name => taskScopePath(job.cwd, name));
  const added = (requested?.length ? requested : ['.']).map(name => taskScopePath(cwd, name))
    .filter(target => !previous.some(root => under(target, root)));
  if (!added.length) return overlaps;
  if (!overlaps) {
    const pending = job.blocking.blockers.filter(item => item.kind === 'task_conflict')
      .flatMap(item => [item.question, item.message]).map(text => namedPaths(job.cwd, text ?? ''));
    if (!added.some(target => pending.some(paths => paths.has(target)))) return false;
  }
  const grant = /^\s*(?:我)?(?:明确)?(?:同意|允许|授权|批准|确认|可以|请|approve\b|allow\b|yes\b)/iu;
  const approvals = reply.split(/[。！；;\n]/u)
    .filter(line => grant.test(line) && !/[?？]|不|别|禁止|拒绝|取消|暂缓|再议|\b(?:no|not|never|don't)\b/iu.test(line))
    .flatMap(line => line.split(/[，,]/u)).filter(clause => writeAction.test(clause))
    .map(clause => namedPaths(job.cwd, clause));
  return added.some(target => !approvals.some(paths => paths.has(target)));
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_REASONS = ['concurrency_or_locking', 'cross_session_state', 'security_boundary', 'data_migration', 'prior_rework'];
const defaultEffort = (cfg, write) => write === true ? cfg.effort : cfg.readOnlyEffort || cfg.effort;
// 上游脱敏代理会把命中的词替换成 {{SECRET_xxxxxxxx}} / {{ACCOUNT_xxxxxxxx}} 等占位符；若混入路径参数，整单产出必判越界。
export const REDACTION_PLACEHOLDER_RE = /\{\{(?:SECRET|ACCOUNT|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY|KEY|HOST|IP|EMAIL|PHONE|USER|USERNAME)_[A-Za-z0-9_-]{4,}\}\}/;
const findRedactionPlaceholder = (value) => {
  const m = typeof value === 'string' ? value.match(REDACTION_PLACEHOLDER_RE) : null;
  return m ? m[0] : null;
};
const ABSOLUTE_CWD_RE = /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/\/[^\\/]+\/[^\\/]+)/;

export function validateRun(args) {
  checkEngine(args?.engine);
  if (typeof args?.task !== 'string' || args.task.trim().length < 10) throw new Error('codex_run: task 必须写清目标、相关路径和约束（至少 10 个字符）');
  if (!Array.isArray(args.acceptance) || args.acceptance.length === 0 ||
    args.acceptance.some((a) => typeof a !== 'string' || a.trim().length < 4)) {
    throw new Error('codex_run: acceptance 必须是至少 1 条可核验的验收标准（每条至少 4 个字符，条数不限），请传数组，如 "acceptance":["输出包含总数"]');
  }
  if (args.must_verify !== undefined && (!Array.isArray(args.must_verify) ||
    args.must_verify.some(i => !Number.isInteger(i) || i < 1 || i > args.acceptance.length))) {
    throw new Error(`codex_run: must_verify 必须是验收条目编号数组，编号为 1–${args.acceptance.length} 的整数`);
  }
  const validIndex = index => Number.isInteger(index) && index >= 1 && index <= args.acceptance.length;
  if (args.expect_blocked !== undefined && (!Array.isArray(args.expect_blocked) || !args.expect_blocked.every(validIndex))) {
    throw new Error('codex_run: expect_blocked 必须是验收条目编号数组');
  }
  if (args.acceptance_needs !== undefined && (!Array.isArray(args.acceptance_needs) ||
      args.acceptance_needs.some(entry => !validIndex(entry?.index) || !Array.isArray(entry.steps) ||
        !entry.steps.length || entry.steps.some(step => typeof step !== 'string' || !step.trim())))) {
    throw new Error('codex_run: acceptance_needs 必须列出验收条目编号 index 和非空步骤名称数组 steps');
  }
  // 不传就默认只读时，实际常因此白跑一整轮（只读任务又不能 resume），所以必须明说
  if (typeof args.write !== 'boolean') {
    throw new Error('codex_run: write 必须是布尔值 true 或 false（不能省略，也不能写成字符串）：要改文件、做修复或建备份传 true，只读调查传 false');
  }
  for (const k of ['cwd', 'resume', 'effort', 'rerun_after_change']) {
    if (args[k] !== undefined && (typeof args[k] !== 'string' || !args[k].trim())) throw new Error(`codex_run: ${k} 必须是非空字符串`);
  }
  const cwdPlaceholder = findRedactionPlaceholder(args.cwd);
  if (cwdPlaceholder) {
    throw new Error(`codex_run: cwd 含有未还原的脱敏占位符（${cwdPlaceholder}），不是有效路径；请填写原始真实路径后重试。`);
  }
  if (args.cwd !== undefined) {
    const rawCwd = args.cwd;
    const trimmedCwd = rawCwd.trim();
    if (rawCwd !== trimmedCwd || /["\r\n\0]/.test(rawCwd) || /^['"`]|['"`]$/.test(trimmedCwd)) {
      throw new Error(`codex_run: cwd 不能包含首尾空白、引号或控制字符（收到 ${JSON.stringify(rawCwd)}）；请去掉外层引号并填写完整绝对路径，或省略 cwd 使用当前会话工作区。`);
    }
    if (!ABSOLUTE_CWD_RE.test(trimmedCwd)) {
      throw new Error(`codex_run: cwd 必须是完整绝对路径，不能为相对路径（收到 ${JSON.stringify(rawCwd)}）；请填写完整绝对路径（如 F:\\渗透 或 /mnt/f/渗透），或省略 cwd 使用当前会话工作区。`);
    }
  }
  if (args.wait_seconds !== undefined && (!Number.isInteger(args.wait_seconds) || args.wait_seconds < 0)) {
    throw new Error('codex_run: wait_seconds 必须是非负整数');
  }
  for (const k of ['scope', 'writable_roots', 'required_writes']) {
    if (args[k] !== undefined && (!Array.isArray(args[k]) || args[k].length > 50 ||
      args[k].some((s) => typeof s !== 'string' || !s.trim()))) {
      throw new Error(`codex_run: ${k} 必须是不超过 50 个非空路径`);
    }
    if (Array.isArray(args[k])) {
      for (const entry of args[k]) {
        const hit = findRedactionPlaceholder(entry);
        if (hit) {
          throw new Error(`codex_run: ${k} 含有未还原的脱敏占位符（${hit}），不能作为交付范围路径（否则整单产出会被判越界）；请填真实相对路径（必要时用父目录或避开命中脱敏词）后重试。`);
        }
      }
    }
  }
  if (args.writable_roots?.length && args.write !== true) throw new Error('codex_run: writable_roots 需要 write=true');
}

export { defaultEffort, EFFORTS, messageText, EFFORT_REASONS };
