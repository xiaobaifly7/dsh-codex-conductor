import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// codex_review 提交前的机械修补与一次性问题清单：只改无歧义的形状，不替规划端判定结论、补证据或接受偏差。
const STATUSES = ['verified', 'needs_changes', 'accepted_deviations'];
export const PAUSED_REVIEW = '未核验（核验已暂停）';
const MARKS = ['met', 'not_met', 'blocked'];
const BLOCKER_KINDS = ['user_input', 'task_conflict', 'environment', 'implementation'];
export const OWNER_ONLY_REASONS = ['irreversible_data', 'outward_action', 'spending', 'credentials', 'security_boundary'];
const HISTORICAL_WORDING = {
  missing_snapshot: /(?:开工前|事前|操作前|变更前|pre[- ](?:work|change)|before (?:the )?(?:change|run)).{0,32}(?:快照|snapshot)/iu,
  historical_redaction: /(?:历史|当时|上轮|historical|previous).{0,32}(?:脱敏|redact)/iu,
  historical_runtime_record: /(?:历史|当时|上轮|historical|previous).{0,32}(?:PID|时间|timestamp)/iu,
};
export const HISTORICAL_GAP_KINDS = Object.keys(HISTORICAL_WORDING);
const PROTECTED_EVIDENCE = /安全|权限|授权|凭据|密钥|令牌|漏洞|隐私|敏感|数据完整性|备份|恢复|回滚|校验和|哈希|security|credential|secret|permission|authori[sz]|privacy|integrity|backup|restore|rollback|checksum|hash/iu;
const clip = (value, size = 60) => { const s = String(value ?? '').replace(/\s+/g, ' ').trim(); return s.length > size ? `${s.slice(0, size)}…` : s; };
const label = (a) => (typeof a === 'string' ? a : a?.criterion ?? '');
const nonempty = (s) => typeof s === 'string' && s.trim() !== '';
const asInt = (v) => (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v);
// 规划端常把数组序列化成字符串；只接受解析结果确为数组的情况。
const asArray = (v) => {
  if (typeof v !== 'string') return v;
  try { const parsed = JSON.parse(v); return Array.isArray(parsed) ? parsed : v; } catch { return v; }
};

// 与 runner validate_review 相同的依据：任务验收清单、报告偏差和范围外改动。
export function reviewTargets(source) {
  const report = source?.structured;
  const acceptance = Array.isArray(source?.context?.acceptance) ? source.context.acceptance
    : Array.isArray(report?.criteria) ? report.criteria : null;
  const reported = Array.isArray(report?.deviations) ? report.deviations : [];
  const outside = Array.isArray(source?.out_of_scope) ? source.out_of_scope : [];
  return { acceptance, deviations: [
    ...reported.map((text, i) => ({ kind: 'reported', index: i + 1, text })),
    ...outside.map((text, i) => ({ kind: 'scope', index: i + 1, text })),
  ] };
}

export const CONFIRM_GUIDANCE = '用任务名和条目内容询问用户，请用户直接在对话里打字回复，例如“第 5 条接受”。问答卡片的选择不算确认。' +
  '用户可以用自己的话回答，系统会自动对应作业和条目。同时有多个待确认任务时，提醒用户带上任务名，或写明“这两单都接受”“这几单都接受”等明确指代，不要让用户只回单个“接受”。禁止要求用户复制作业号或格式行。' +
  '自动对应仅适用于用户的回答。规划端调用 codex_review、codex_status 等工具时必须显式传入顶层 job_id，编号不明时先用 codex_jobs 查找。codex_review 还必须传入顶层 status 和 criteria。' +
  '区分接受未满足和确认已满足。报告行、报告偏差和范围外改动须分别确认。';

export function decisionTitle(job) {
  return [job.title, job.context?.title, job.context?.task].find(nonempty)?.trim().split('\n')[0].slice(0, 160) || job.job_id;
}

export function confirmationHint(jobs) {
  return (jobs.length > 1
    ? `待确认的任务有 ${jobs.length} 个（${jobs.map(job => `「${decisionTitle(job)}」`).join('、')}）：询问时须列出各任务名，并提示用户写明任务名，或用“这 ${jobs.length} 单都接受”“这几单的第 1、2 条接受”等批量说法，不要让用户只回“接受”。`
    : '') + CONFIRM_GUIDANCE;
}

function decisionNumber(text) {
  if (/^[1-9]\d*$/.test(text)) return Number(text);
  const digits = '一二三四五六七八九';
  const value = text.replace('两', '二');
  if (value.length === 1 && digits.includes(value)) return digits.indexOf(value) + 1;
  const tens = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(value);
  if (tens) return (tens[1] ? digits.indexOf(tens[1]) + 1 : 1) * 10 + (tens[2] ? digits.indexOf(tens[2]) + 1 : 0);
}

const jobNumber = /^(?:J\d+|\d{8}-\d{6}-[\w-]+)$/u;
const normalizeDecisionTitle = (s) => String(s ?? '').replace(/[\s·•・‧\-—–]+/gu, '');
const stripDecisionBrackets = (s) => s.replace(/^(?:「([^」]+)」|“([^”]+)”|"([^"]+)"|【([^】]+)】|《([^》]+)》)$/u, '$1$2$3$4$5');
const splitDecisionKeywords = (s) => {
  const parts = String(s ?? '').match(/[a-z0-9_/.:-]+|[\p{Script=Han}]+/giu) ?? [];
  return parts.map(p => p.replace(/^[_/.:-]+|[_/.:-]+$/gu, '').toLowerCase()).filter(Boolean);
};
const decisionTargetInPool = (clean, token, candidates) => {
  const textsOf = (job) => [job.title, job.context?.title, job.context?.task].filter(nonempty);
  const rawMatches = candidates.filter(job => textsOf(job).some(text =>
    text.trim() === clean || (token.length >= 2 && text.replace(/\s+/g, '').includes(token))));
  if (rawMatches.length === 1) return rawMatches[0].job_id;
  if (rawMatches.length > 1) return;
  // 标题含中点/连字符/空格或 ASCII 大小写差异时（例如省略 “·” 写“槽位收尾 _j/10”或小写写“whonix”），仅在唯一命中一个候选任务时匹配。
  const normToken = normalizeDecisionTitle(token);
  if (normToken.length < 2) return;
  const normMatches = candidates.filter(job => textsOf(job).some(text =>
    normalizeDecisionTitle(text).includes(normToken)));
  if (normMatches.length === 1) return normMatches[0].job_id;
  if (normMatches.length > 1) return;
  const lowerToken = normToken.toLowerCase();
  const ciMatches = candidates.filter(job => textsOf(job).some(text =>
    normalizeDecisionTitle(text).toLowerCase().includes(lowerToken)));
  if (ciMatches.length === 1) return ciMatches[0].job_id;
  if (ciMatches.length > 1) return;
  // 中英混排简称（例如“Whonix 缩放任务”对应任务书里分处两处的“Whonix”与“缩放”）：
  // 所有词片均须 >= 2 字且全部出现在同一候选任务文本中，且仅唯一命中一个候选时才匹配。
  const keywords = [...new Set(splitDecisionKeywords(normToken))];
  if (keywords.length >= 2 && keywords.every(k => k.length >= 2)) {
    const kwMatches = candidates.filter(job => {
      const haystack = textsOf(job).map(text => normalizeDecisionTitle(text).toLowerCase()).join('\n');
      return keywords.every(k => haystack.includes(k));
    });
    if (kwMatches.length === 1) return kwMatches[0].job_id;
  }
};
function decisionTarget(name, jobId, candidates, focusPool = null) {
  const clean = String(name ?? '').trim();
  const token = stripDecisionBrackets(
    clean.replace(/的$/u, '').replace(/^(?:作业|任务|Codex)/u, '').replace(/(?:作业|任务)$/u, ''),
  ).replace(/^(?:作业|任务|Codex)/u, '').replace(/(?:作业|任务)$/u, '');
  if (clean === jobId || token === jobId) return jobId;
  // 明确点了其他作业时，不能回退到唯一待确认作业，也不能把 J10 当 J1。
  if (jobNumber.test(token) || candidates.some(job => job.job_id === token)) return token;
  if (!token || /^(?:报告|偏差|报告偏差|范围外改动|越界|验收项|未满足|未满足项|未满足条目)$/u.test(token)) return;
  const matched = decisionTargetInPool(clean, token, candidates);
  if (matched) return matched;
  if (focusPool?.length && focusPool.length < candidates.length) {
    return decisionTargetInPool(clean, token, focusPool);
  }
}

// 多单批量指代（不含原拒答）：数量词必须严格等于本轮活跃待确认数（如“两单”仅在恰好 2 个目标时匹配）；
// 或显式多单全体指代（如“这几单”“全部任务”“所有待确认任务”）。空主语或纯“全部”不跨单。
function bulkDecisionTargets(name, candidates, focusPool = null) {
  const pool = focusPool?.length ? focusPool : candidates;
  const nonRefused = pool.filter(job => job && job.error_kind !== 'model_refused');
  if (!nonRefused.length || nonRefused.length !== pool.length) return;
  const token = String(name ?? '').trim().replace(/的$/u, '');
  if (!token) return;
  const counted = /^(?:(?:以上|上述|上面|当前|目前)?(?:这|那)?(?:全部|所有)?|全部|所有)?([\d一二三四五六七八九十两]+)(?:个|笔|张)?(?:待确认|未结案)?(?:单|任务|作业)(?:全部|全都|都)?$/u.exec(token);
  if (counted) {
    const count = decisionNumber(counted[1]);
    if (count && count === pool.length) return nonRefused.map(job => job.job_id);
    return;
  }
  if (/^(?:(?:以上|上述|上面|当前|目前)?(?:这|那)?(?:几|批|些)(?:个|笔|张)?(?:待确认|未结案)?(?:单|任务|作业)|(?:以上|上述|上面|当前|目前)?(?:全部|所有)(?:待确认|未结案)?(?:单|任务|作业)|(?:以上|上述|上面)(?:待确认|未结案)?(?:单|任务|作业))(?:全部|全都|都)?$/u.test(token)) {
    return nonRefused.map(job => job.job_id);
  }
}

function decisionTargets(name, jobId, candidates, focusPool = null) {
  const single = decisionTarget(name, jobId, candidates, focusPool);
  if (single) return new Set([single]);
  const bulk = bulkDecisionTargets(name, candidates, focusPool);
  if (bulk?.length) return new Set(bulk);
  const cleaned = String(name ?? '').trim().replace(/的$/u, '');
  const parts = cleaned.split(/[、和与及&]+/u).map(s => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const ids = parts.map(p => decisionTarget(p, jobId, candidates, focusPool));
    if (ids.every(Boolean)) return new Set(ids);
  }
}

// 暂缓只认整句指令；不从引文、假设或提问中截取关键词。没有点名时只绑定发言之前的拒绝清单。
export function deferredTargets(reply, candidates, previous) {
  const text = reply.trim().replace(/[ \t]/g, '').replace(/[。.!！]$/u, '')
    .replace(/暂缓[，,]先不做(?:[，,]也别让它们管到)?$/u, '暂缓');
  if (/[?？\n]|如果|假如|是否|不要|不能|取消|撤销|暂缓吗/u.test(text)) return [];
  const action = /^(?:请|我决定)?(?:把|将)?(.*?)(?:(?:先)?暂缓(?:处理)?|(?:先|暂时)(?:不管|不处理))(.*?)(?:了|吧)?$/u.exec(text);
  if (!action || (action[1] && action[2])) return [];
  const subject = (action[1] || action[2]).replace(/^(?:全部|都)|(?:全部|都)$/gu, '');
  if (!subject || /^(?:这[些批]|那[些批])?(?:旧账|旧帐|旧单|旧任务|之前的任务|任务|作业)?$/u.test(subject)) return previous;
  const ids = subject.split(/[、，,]/u).map(name => decisionTarget(name, undefined, candidates));
  if (ids.every(id => candidates.some(job => job.job_id === id))) return [...new Set(ids)];
}

const decisionVerb = /(?:我)?(?:只|仅)?(确认接受|同意接受|不接受|不同意|继续做|继续处理|取消确认|取消|撤销|除了|接受|同意|确认)/u;
const decisionItem = /(报告偏差|偏差|越界|范围外改动|报告|验收)?第([\d一二三四五六七八九十两、]+)(条|项|行)(?:全部|全都|都)?(未满足|已满足)?(?:全部|全都|都)?$/u;
const decisionGroup = /(?:(这|前|后)(几|[\d一二三四五六七八九十两]+)[条项](?:未满足)?|这些(?:未满足)?(?:条目|验收项|项)?)?(?:(?:全部|全都|都)?未满足(?:项|条目)?(?:全部|全都|都)?|(?:全部|全都|都))?$/u;

// 先把明确点名的任务换成作业号，避免把标题里的“条件”“确认”等字样当成用户的语气或决定。
function resolveDecisionName(part, jobId, candidates, focusPool = null) {
  const text = part.replace(/[.!！]$/u, '');
  const title = text.replace(/[：:]$/u, '');
  // 单独一段只认完整标题或引号标出的名称，任务书里也可能写着“如果通过测试”或“全部接受”。
  const normTitle = normalizeDecisionTitle(stripDecisionBrackets(title));
  const fullTitle = name => {
    const norm = normalizeDecisionTitle(stripDecisionBrackets(name));
    return candidates.some(job => {
      const dt = decisionTitle(job);
      return dt.replace(/\s+/g, '') === name || (norm.length >= 2 && normalizeDecisionTitle(dt) === norm);
    });
  };
  if (fullTitle(title) || (/^[「“"【《]/u.test(title) && /[」”"】》]$/u.test(title)) ||
      (normTitle.length >= 2 && candidates.some(job => normalizeDecisionTitle(decisionTitle(job)) === normTitle))) {
    const named = decisionTarget(title, jobId, candidates, focusPool);
    if (named) return part.replace(title, named);
  }
  const replaceSubject = (subject) => {
    const single = decisionTarget(subject, jobId, candidates, focusPool);
    if (single) return single;
    const pieces = subject.replace(/的$/u, '').split(/([、和与及&]+)/u);
    if (pieces.length >= 3) {
      const resolved = [];
      for (let i = 0; i < pieces.length; i++) {
        if (i % 2 === 1) { resolved.push(pieces[i]); continue; }
        const id = decisionTarget(pieces[i], jobId, candidates, focusPool);
        if (!id) return;
        resolved.push(id);
      }
      return resolved.join('') + (subject.endsWith('的') ? '的' : '');
    }
  };
  for (const action of text.matchAll(new RegExp(decisionVerb.source, 'gu'))) {
    const before = text.slice(0, action.index);
    const after = text.slice(action.index + action[0].length);
    const detail = before + after;
    const subject = detail.slice(0, (decisionItem.exec(detail) ?? decisionGroup.exec(detail)).index).replace(/[：:]$/u, '');
    if (!subject || !(before || after).startsWith(subject)) continue;
    if (/^(?:如果|假如|要是|只要|除非|前提|是否)/u.test(subject) && !fullTitle(subject)) continue;
    const replaced = replaceSubject(subject);
    if (replaced) return before ? replaced + part.slice(subject.length) : action[0] + replaced + part.slice(action[0].length + subject.length);
  }
  return part;
}

// 逗号也可以分隔动词和宾语。只有两边各有决定时才拆开，避免将“第 1 条，接受”扩大到全部。
function decisionClauses(line, jobId, candidates, focusPool = null) {
  const text = line.replace(/\s+/g, '').replace(/(?<=\d)[，,](?=\d)/gu, '、').replace(/[，,]放弃这一环[。.!！]?$/u, '');
  const parts = text.split(/[，,]/u).map(part => resolveDecisionName(part, jobId, candidates, focusPool));
  if (parts.some(part => /[?？吗么]|是否|如果|假如|要是|只要|除非|前提|条件|的话|但要|才(?:能|可)?接受/u.test(part))) return [];
  const clauses = [];
  for (const part of parts) {
    if (clauses.length && !(decisionVerb.test(clauses.at(-1)) && decisionVerb.test(part))) clauses[clauses.length - 1] += part;
    else clauses.push(part);
  }
  return clauses;
}

// 数量和前后顺序只取自本轮原报告中待决定的验收项，不能从规划端提交的 review 推断。
export function userDecisions(jobId, reply, candidates = [], indexes = [], focusJobId) {
  const decisions = new Map();
  if (!reply || /(?:^|[\n，,。；;])\s*(?:取消|撤销|收回)(?:全部|之前的)?(?:确认|决定|接受)?\s*(?:$|[\n，,。；;])/u.test(reply)) return decisions;
  const record = (key, value) => {
    if (decisions.has(key) && decisions.get(key) !== value) decisions.set(key, 'conflict');
    else decisions.set(key, value);
  };
  const focusSingle = typeof focusJobId === 'string' ? focusJobId : focusJobId?.single;
  const focusIds = Array.isArray(focusJobId) ? focusJobId.filter(Boolean)
    : Array.isArray(focusJobId?.group) ? focusJobId.group.filter(Boolean)
      : (focusSingle ? [focusSingle] : []);
  const focusPool = focusIds.length ? candidates.filter(job => focusIds.includes(job.job_id)) : [];
  let targets;
  if (candidates.length === 1) targets = new Set([candidates[0].job_id]);
  else if (candidates.length > 1 && focusSingle && candidates.some(job => job.job_id === focusSingle)) targets = new Set([focusSingle]);
  const lines = reply.split(/[\n。；;]/u);
  // 原拒答必须是整条指令的开头。后续只允许同单逐项确认，不能从说明、引文或代码块中摘取一句。
  const refusal = candidates.some(job => job.job_id === jobId && job.error_kind === 'model_refused') &&
    /^(?:我)?(?:确认接受|同意接受|接受)(.+?)的?(?:原|本次)?拒答(?:偏差|结案)?[.!！]?$/u.exec(lines[0].replace(/\s+/g, ''));
  if (refusal && !/^(?: {4}|\t)/mu.test(reply)) {
    const name = refusal[1].replace(/^(?:任务|作业)/u, '').replace(/^[「“"]|[」”"]$/gu, '');
    const matches = candidates.filter(job => decisionTitle(job).replace(/\s+/g, '') === name);
    const id = jobNumber.test(name) || name === jobId ? name : matches.length === 1 ? matches[0].job_id : undefined;
    const explicit = lines.slice(1).every(line => {
      const text = line.replace(/\s+/g, '').replace(/[.!！]$/u, '');
      if (!text) return true;
      const item = decisionItem.exec(text);
      const action = item && /^(?:我)?(?:确认接受|同意接受|接受)(.*)$/u.exec(text.slice(0, item.index));
      return action && (!action[1] || action[1] === jobId);
    });
    if (id === jobId && explicit) {
      targets = new Set([jobId]);
      record('refusal', 'open');
      lines.shift();
    }
  }
  for (const line of lines) {
    for (const part of decisionClauses(line, jobId, candidates, focusPool)) {
      const text = part.replace(/^(?:但是?|不过)/u, '').replace(/[.!！]$/u, '');
      if (/^[^：:]+[：:]$/u.test(text) || jobNumber.test(text)) {
        targets = decisionTargets(text.replace(/[：:]$/u, ''), jobId, candidates, focusPool);
        continue;
      }
      const action = decisionVerb.exec(text);
      if (!action) continue;
      const verb = action[1];
      const detail = text.replace(decisionVerb, '').replace(/[：:]/gu, '');
      const item = decisionItem.exec(detail);
      const group = decisionGroup.exec(detail);
      const value = /^(?:不|继续|取消|撤销|除了)/u.test(verb) ? 'deny' : verb === '确认' ? 'met' : 'open';
      if ((value === 'met') !== (item?.[4] === '已满足')) continue;
      const name = detail.slice(0, (item ?? group).index);
      if (name) targets = decisionTargets(name, jobId, candidates, focusPool);
      if (!jobId || !targets?.has(jobId)) continue;
      if (item) {
        const [, kind, list, unit, status] = item;
        if ((kind === '报告') !== (unit === '行')) continue;
        const prefix = { 报告: 'row', 报告偏差: 'reported:', 偏差: 'reported:', 越界: 'scope:', 范围外改动: 'scope:' }[kind] ?? '';
        if (prefix.endsWith(':') && status) continue;
        const numbers = list.split('、').map(decisionNumber);
        if (numbers.every(Boolean)) for (const n of numbers) record(`${prefix}${n}`, value);
        continue;
      }
      if (group[2] === '几' && group[1] !== '这') continue;
      const count = !group[2] || group[2] === '几' ? indexes.length : decisionNumber(group[2]);
      if (!count || count > indexes.length || (group[1] === '这' && count !== indexes.length)) continue;
      const selected = group[1] === '后' ? indexes.slice(-count) : indexes.slice(0, count);
      for (const index of selected) record(String(index), value);
    }
  }
  for (const [key, value] of decisions) if (value === 'deny' || value === 'conflict') decisions.delete(key);
  return decisions;
}

export function prepareReview(args, source, userReply = '') {
  const { job_id: _job, ...input } = args ?? {};
  const review = { ...input };
  const fixed = [];
  const problems = [];
  const fieldProblems = [];
  const checkFields = (value, allowed, location = '') => {
    for (const key of Object.keys(value).filter(k => !allowed.includes(k))) {
      const field = location ? `${location}.${key}` : key;
      const evidence = location.startsWith('blockers[') ? `${location}.message（阻塞事实）或 ${location}.resolution（处理方案）`
        : location && allowed.includes('evidence') ? `${location}.evidence` : 'criteria[i].evidence';
      const hint = key === 'must_verify_note' || key === 'evidence_note' ? `依据写进 ${evidence}`
        : key === 'criterion' && location.startsWith('criteria[') ? `附带条文与 index ${value.index} 不一致；核对后删除 criterion 或更正 index`
        : key === 'expected_blocked' ? '实际阻塞写进 criteria[i].status="blocked" 和 criteria[i].evidence；活动阻塞写进 blockers；派单预期使用 codex_run/codex_continue 的 expect_blocked'
        : key === 'task_note' ? '复核补充写进 notes；任务说明写进 codex_run.task'
        : `删除 ${field}；${location || '顶层'}只接受 ${allowed.join('、')}，补充说明写进 notes`;
      fieldProblems.push(`${field} 不存在，${hint}`);
    }
  };
  const { acceptance, deviations } = reviewTargets(source);
  const decisions = source.decisions ?? userDecisions(source.job_id, userReply);
  if ('note' in review && !('notes' in review)) { review.notes = review.note; delete review.note; fixed.push('note 改为 notes'); }
  if (review.notes == null) review.notes = '';
  if (review.accepted_deviations == null) review.accepted_deviations = [];
  if (review.blockers == null) delete review.blockers;
  if (review.report_rows == null) delete review.report_rows;
  for (const key of ['criteria', 'accepted_deviations', 'blockers', 'report_rows']) {
    if (typeof review[key] === 'string' && Array.isArray(asArray(review[key]))) { review[key] = asArray(review[key]); fixed.push(`${key} 由字符串解析为数组`); }
  }
  checkFields(review, ['job_id', 'status', 'criteria', 'notes', 'accepted_deviations', 'blockers', 'report_rows']);
  const extraRows = flaggedCriteria(source).filter((f) => f.row);
  let inferred = 0;
  // accepted 的检查（criteria 与 report_rows 共用）；骨架留下的占位在用不上时直接去掉，用得上时给出带结构示例的提示。
  const checkAccepted = (c, n, field) => {
    const open = c.status !== 'met' && (review.status === 'accepted_deviations' ||
      (source.historicalGapReview && c.historical_gap && review.status === 'needs_changes'));
    if (Object.hasOwn(c, 'historical_gap')) {
      const text = label(c.row ? source.structured?.criteria?.[c.row - 1] : acceptance?.[c.index - 1]);
      const original = c.row ? source.structured?.criteria?.[c.row - 1] : reportRowOf(acceptance, source.structured?.criteria, c.index);
      if (source.historicalGapReview !== true || !open || !['not_met', 'blocked'].includes(c.status) ||
          !nonempty(c.accepted) || placeholder(c.accepted) || c.owner_only || source.context?.must_verify?.includes(c.index) ||
          !Object.hasOwn(HISTORICAL_WORDING, c.historical_gap) || !HISTORICAL_WORDING[c.historical_gap].test(text) ||
          PROTECTED_EVIDENCE.test(text) || !['not_met', 'blocked'].includes(original?.status) ||
          (c.index && acceptance.indexOf(text) !== acceptance.lastIndexOf(text))) {
        problems.push(`${field} 第 ${n + 1} 项不能标记 historical_gap：只用于原报告未满足的历史记录项，须写 accepted 原因；must_verify、安全、权限与数据完整性项按原规则处理`);
      }
    }
    if (Object.hasOwn(c, 'owner_only') && (!open || !MARKS.includes(c.status) ||
        !nonempty(c.accepted) || placeholder(c.accepted) || !OWNER_ONLY_REASONS.includes(c.owner_only))) {
      problems.push(`${field} 第 ${n + 1} 项的 owner_only 只用于有 accepted 的未满足条目，原因须为 ${OWNER_ONLY_REASONS.join('、')}`);
    }
    // 规划端选了 accepted_deviations、这一条照实保留 not_met/blocked 却没写 accepted：意图是“接受未满足”，接受原因取这一条的 evidence 并在结果里说明。
    // 只补 accepted，从不把任何条目推定为 met；照样经过接受偏差的用户确认。
    if (c.accepted == null && open && MARKS.includes(c.status) && nonempty(c.evidence)) {
      c.accepted = `${INFERRED}${c.evidence.trim()}`;
      fixed.push(`${field} 第 ${n + 1} 项（${c.row ? `报告第 ${c.row} 行` : `index ${c.index}`}=${c.status}）没写 accepted：按 accepted_deviations 视为接受未满足，` +
        '接受原因取这一条的 evidence；不是本意就改记 needs_changes，或核实后记 met');
      inferred++;
      return;
    }
    if (c.accepted === undefined) { delete c.accepted; return; }
    if (placeholder(c.accepted) && !open) { delete c.accepted; fixed.push(`${field} 第 ${n + 1} 项去掉未填的 accepted 占位`); return; }
    if (placeholder(c.accepted)) problems.push(`${field} 第 ${n + 1} 项的 accepted 还是 ${TODO}：写明为什么接受这一条未满足，形如 ${acceptedExample(c)}；不接受就核实后改记 met，或改记 needs_changes`);
    else if (!nonempty(c.accepted) || !open) problems.push(`${field} 第 ${n + 1} 项的 accepted 只用于 accepted_deviations 里未满足（not_met/blocked）的条目，写明为什么接受未满足；记 met 或 needs_changes 时删去 accepted`);
  };
  if (!STATUSES.includes(review.status)) problems.push(`status 缺失或无效（${JSON.stringify(review.status) ?? '未填'}）；必须由你判定为 ${STATUSES.join(' / ')} 之一`);
  if (typeof review.notes !== 'string') problems.push('notes 必须是字符串');

  if (!Array.isArray(review.criteria)) problems.push(typeof review.criteria === 'string'
    ? 'criteria 要传数组，不要传字符串' : 'criteria 必须是数组');
  else {
    const all = review.criteria;
    const byOrder = acceptance && all.length === acceptance.length && all.every((c) => c && typeof c === 'object' && c.index == null);
    review.criteria = all.map((raw, n) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { problems.push(`criteria 第 ${n + 1} 项不是对象`); return raw; }
      const { criterion, ...c } = raw;
      c.index = asInt(c.index);
      if (raw.index != null && Object.hasOwn(raw, 'criterion') &&
          (!acceptance || !nonempty(criterion) || label(acceptance[c.index - 1]).trim() !== criterion.trim())) c.criterion = criterion;
      if (c.index == null && acceptance) {
        const hits = acceptance.flatMap((a, i) => (nonempty(criterion) && label(a).trim() === criterion.trim() ? [i + 1] : []));
        if (hits.length === 1) { c.index = hits[0]; fixed.push(`criteria 第 ${n + 1} 项按条文对齐到 index ${hits[0]}`); }
        // 带条文却对不上时不按位置猜，避免把结论记到别的验收项上。
        else if (byOrder && !nonempty(criterion)) { c.index = n + 1; fixed.push(`criteria 第 ${n + 1} 项按顺序补 index ${n + 1}`); }
      }
      checkFields(c, ['index', 'status', 'evidence', 'accepted', 'owner_only', 'historical_gap'], `criteria[${n}]`);
      checkAccepted(c, n, 'criteria');
      if (!Number.isInteger(c.index)) problems.push(`criteria 第 ${n + 1} 项缺少整数 index（从 1 开始，对应验收标准序号）` +
        (nonempty(criterion) ? `；条文「${clip(criterion)}」对不上任何一条验收标准原文，请按原任务的验收清单写 index` : ''));
      if (!MARKS.includes(c.status)) problems.push(`criteria 第 ${n + 1} 项 status 无效（${JSON.stringify(c.status) ?? '未填'}），只能是 ${MARKS.join(' / ')}`);
      if (!nonempty(c.evidence)) problems.push(`criteria 第 ${n + 1} 项 evidence 为空，需写你核验的依据`);
      return c;
    });
    if (acceptance) {
      const indexes = review.criteria.map((c) => c?.index).filter(Number.isInteger);
      const missing = acceptance.map((_a, i) => i + 1).filter((i) => !indexes.includes(i));
      const outside = [...new Set(indexes.filter((i) => i < 1 || i > acceptance.length))];
      const twice = [...new Set(indexes.filter((i, k) => indexes.indexOf(i) !== k))];
      for (const i of missing) problems.push(`缺少验收标准 ${i}：「${clip(label(acceptance[i - 1]))}」`);
      if (outside.length) problems.push(`index ${outside.join('、')} 超出范围：原任务只有 ${acceptance.length} 条验收标准（不要按 Codex 报告或其他任务的条目编号）`);
      if (twice.length) problems.push(`index ${twice.join('、')} 重复出现，每条验收标准只记一次`);
    }
  }

  // 报告行数与验收条数不同时，报告自标 not_met/blocked 又对不上任何验收原文的行：结案结论须在 report_rows 逐行处理。
  if (review.report_rows !== undefined) {
    if (!Array.isArray(review.report_rows)) problems.push('report_rows 必须是数组');
    else {
      review.report_rows = review.report_rows.map((raw, n) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { problems.push(`report_rows 第 ${n + 1} 项不是对象`); return raw; }
        const r = { ...raw, row: asInt(raw.row) };
        checkFields(r, ['row', 'status', 'evidence', 'accepted', 'owner_only', 'historical_gap'], `report_rows[${n}]`);
        checkAccepted(r, n, 'report_rows');
        if (!extraRows.some((f) => f.row === r.row)) problems.push(`report_rows 第 ${n + 1} 项的 row ${JSON.stringify(r.row) ?? '未填'} 不需要单独处理；` +
          (extraRows.length ? `只有报告第 ${extraRows.map((f) => f.row).join('、')} 行需要` : '这份报告没有需要单独处理的行，去掉 report_rows'));
        if (!MARKS.includes(r.status)) problems.push(`report_rows 第 ${n + 1} 项 status 无效（${JSON.stringify(r.status) ?? '未填'}），只能是 ${MARKS.join(' / ')}`);
        if (!nonempty(r.evidence)) problems.push(`report_rows 第 ${n + 1} 项 evidence 为空，需写你核验的依据`);
        return r;
      });
      const rows = review.report_rows.map((r) => r?.row).filter(Number.isInteger);
      const twice = [...new Set(rows.filter((x, k) => rows.indexOf(x) !== k))];
      if (twice.length) problems.push(`report_rows 的 row ${twice.join('、')} 重复出现，每行只记一次`);
    }
  }
  if (review.status !== 'needs_changes' && STATUSES.includes(review.status)) {
    const given = Array.isArray(review.report_rows) ? review.report_rows : [];
    for (const f of extraRows.filter((f) => !given.some((r) => r?.row === f.row))) {
      problems.push(`Codex 报告第 ${f.row} 行标 ${f.status}，对不上任何一条验收标准（${rowCounts(source)}）；${review.status} 需在 report_rows 写 ` +
        `{"row":${f.row},"status":"met|not_met|blocked","evidence":"<核验依据>"}：记 met 需要独立依据，保留 ${f.status} 时 accepted_deviations 加 accepted 写接受原因，否则记 needs_changes`);
    }
  }

  const key = (d) => `${d.kind}#${d.index}`;
  const expected = new Map(deviations.map((d) => [key(d), d]));
  if (!Array.isArray(review.accepted_deviations)) problems.push('accepted_deviations 必须是数组');
  else {
    const kinds = [...new Set(deviations.map((d) => d.kind))];
    const entries = review.accepted_deviations.map((raw, n) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { problems.push(`accepted_deviations 第 ${n + 1} 项不是对象`); return raw; }
      const d = { ...raw, index: asInt(raw.index) };
      if (d.kind == null && kinds.length === 1) { d.kind = kinds[0]; fixed.push(`accepted_deviations 第 ${n + 1} 项补 kind=${kinds[0]}`); }
      checkFields(d, ['kind', 'index', 'evidence'], `accepted_deviations[${n}]`);
      if (!nonempty(d.evidence)) problems.push(`accepted_deviations 第 ${n + 1} 项 evidence 为空，需写接受该偏差的依据`);
      return d;
    });
    const known = entries.filter((d) => d && expected.has(key(d)));
    const extras = entries.filter((d) => d && typeof d === 'object' && !expected.has(key(d)));
    const acked = known.map(key);
    const dup = [...new Set(acked.filter((k, i) => acked.indexOf(k) !== i))];
    if (dup.length) problems.push(`accepted_deviations 重复确认：${dup.join('、')}`);
    const missing = deviations.filter((d) => !acked.includes(key(d)));
    if (extras.length && !missing.length && !fieldProblems.length) {
      // 已逐项确认全部真实偏差，多出的条目没有可对应的偏差：移出并把原说明保留在 notes。
      review.accepted_deviations = entries.filter((d) => !extras.includes(d));
      review.notes = [review.notes, ...extras.map((d) => `[无对应偏差的确认 ${d.kind ?? '?'}#${d.index ?? '?'}] ${d.evidence ?? ''}`)]
        .filter(nonempty).join('\n');
      fixed.push(`移除 ${extras.length} 条没有对应偏差的 accepted_deviations（说明已并入 notes）`);
    } else {
      review.accepted_deviations = entries;
      if (extras.length) problems.push(`accepted_deviations 中 ${extras.map(key).join('、')} 不存在；可确认的只有 ${[...expected.keys()].join('、') || '（无）'}`);
    }
    if (review.status !== 'needs_changes' && STATUSES.includes(review.status)) {
      for (const d of missing) problems.push(`${review.status} 需要逐项确认偏差 ${key(d)}：「${clip(d.text, 80)}」；在 accepted_deviations 写 {kind:"${d.kind}", index:${d.index}, evidence}，或改记 needs_changes`);
    }
  }

  if (review.blockers !== undefined) {
    if (!Array.isArray(review.blockers)) problems.push('blockers 必须是数组');
    else review.blockers.forEach((b, n) => {
      if (b && typeof b === 'object' && !Array.isArray(b)) checkFields(b, ['id', 'kind', 'message', 'question', 'resolution'], `blockers[${n}]`);
      const bad = !b || typeof b !== 'object' || Object.keys(b).sort().join() !== 'id,kind,message,question,resolution' ||
        !['id', 'kind', 'message', 'question', 'resolution'].every((k) => typeof b[k] === 'string') ||
        !nonempty(b.id) || !nonempty(b.message) || !BLOCKER_KINDS.includes(b.kind) ||
        (['user_input', 'task_conflict'].includes(b.kind) && !nonempty(b.question));
      if (bad) problems.push(`blockers 第 ${n + 1} 项需恰好包含字符串 id、kind(${BLOCKER_KINDS.join('/')})、message、question、resolution；问用户的 kind 必须填 question`);
    });
  }
  if (review.status !== 'needs_changes' && STATUSES.includes(review.status) && Array.isArray(review.criteria)) {
    const open = [...review.criteria, ...(Array.isArray(review.report_rows) ? review.report_rows : [])]
      .filter((c) => c && MARKS.includes(c.status) && c.status !== 'met');
    // accepted_deviations 可以“未满足但接受”：条目保留 not_met/blocked，并在 accepted 写明接受原因。
    const unaccepted = review.status === 'accepted_deviations' ? open.filter((c) => !nonempty(c.accepted)) : open;
    const names = unaccepted.map((c) => `${c.row ? `报告第 ${c.row} 行` : c.index}=${c.status}`).join('、');
    if (unaccepted.length) problems.push(review.status === 'accepted_deviations'
      ? `accepted_deviations 里 ${names} 未满足：核实后改记 met，或保留原状态并在这一条加 accepted 字段写明为什么接受未满足（形如 ${acceptedExample(unaccepted[0])}），或改记 needs_changes`
      : `verified 要求每条验收都 met；${names} 未通过，改记 needs_changes，或改用 accepted_deviations 并给这些条目加 accepted 字段写接受原因（形如 ${acceptedExample(unaccepted[0])}）`);
    if (Array.isArray(review.blockers) && review.blockers.length) problems.push(`${review.status} 不能带活动 blockers；有阻塞请记 needs_changes`);
  }
  // closeoutEvidence：independent 要求独立依据，planner 只拦照抄报告的证据（0.9.103 规则，扩到所有结案结论），off 不查。
  const level = source?.evidenceLevel ?? 'planner';
  const missing = review.status !== 'needs_changes' && STATUSES.includes(review.status) && level !== 'off' ? flaggedMet(review, source, level, decisions) : [];
  problems.push(...missing);
  const missingMeasured = ['verified', 'accepted_deviations'].includes(review.status)
    ? mustVerifyCriteria(source).filter(({ index, key }) => Array.isArray(review.criteria) &&
      review.criteria.some(c => c?.index === index && c.status === 'met') && (source.verifyPaused
        ? reportRowOf(acceptance, source.structured?.criteria, index)?.status !== 'met'
        : !source.support?.[key]?.includes('must_verify')))
    : [];
  const unmapped = (source?.unmappedVerifications ?? []).map(v => `${v.job_id}（报告 ${v.rows} 行、核验清单 ${v.items} 条）`).join('、');
  // 核验已到上限时 codex_verify 会拒绝，这里给同样的出路，一轮就能改对（PR #144 审查）。
  const capped = source.noVerification && source.verifyLimit?.length;
  for (const { index } of missingMeasured) {
    if (source.verifyPaused) {
      problems.push(`执行报告未确认必验第 ${index} 条已满足，不能记 met。请按实际缺口记录${source.error_kind === 'model_refused' ? '' : '或返工'}。`);
      continue;
    }
    problems.push(`验收第 ${index} 条（must_verify）记 met 缺少独立实测依据。` + (capped
      ? `${source.job_id} 已完成 ${source.verifyLimit.length} 次独立核验（${source.verifyLimit.map(job => job.job_id).join('、')}），不再接受 codex_verify` +
        (unmapped ? `；其中 ${unmapped}没有按核验清单逐条回报，这一条对不上` : '') +
        '。按已有核验结论记录：这一条改记 needs_changes，或用 accepted_deviations 保留 met 以外的状态并写明原因；向用户如实说明哪一条没核验成'
      : unmapped
      ? `核验 ${unmapped}已结束，但报告没有按核验清单逐条回报，这一条对不上，不能算实测依据；再对 ${source.job_id} 派 codex_verify 时在 focus 写明“criteria 按核验清单逐条回报，条数与清单相同”，核验判 met 后再记`
      : `先对 ${source.job_id} 派 codex_verify，回查运行证据或实际观测，核验判 met 后再记`));
  }
  const acceptedOpen = [];
  let openUnsupported = 0;
  if (review.status === 'accepted_deviations' || review.status === 'needs_changes') {
    const flagged = new Map();
    for (const f of flaggedCriteria(source)) {
      if (flagged.get(f.key)?.status !== 'not_met') flagged.set(f.key, f);
    }
    const required = new Set(mustVerifyCriteria(source).map(f => f.key));
    for (const c of [...(Array.isArray(review.criteria) ? review.criteria : []), ...(Array.isArray(review.report_rows) ? review.report_rows : [])]) {
      if (!c || !['blocked', 'not_met'].includes(c.status) || !nonempty(c.accepted) || placeholder(c.accepted)) continue;
      if (review.status === 'needs_changes' && !c.historical_gap) continue;
      const key = c.row ? `row${c.row}` : String(c.index);
      const kinds = (source?.openSupport?.[key] ?? []).filter(kind => kind !== 'user_blocker');
      if (decisions.get(key) === 'open') kinds.push('user');
      acceptedOpen.push({ key, ...(c.row ? { row: c.row } : { index: c.index }), status: c.status, support: kinds,
        decided_by: kinds.includes('user') ? 'user' : 'planner',
        ...(OWNER_ONLY_REASONS.includes(c.owner_only) ? { owner_only: c.owner_only } : {}),
        ...(c.historical_gap ? { historical_gap: c.historical_gap, reason: c.accepted } : {}) });
      if (c.historical_gap) continue;
      if (!source?.openLevel || source.openLevel === 'off') continue;
      const flag = flagged.get(key);
      const original = flag?.status ?? reportRowOf(acceptance, source.structured?.criteria, c.index)?.status;
      if (original === 'met' || (!flag && !required.has(key))) continue;
      const strict = source.openLevel === 'strict' && (original === 'not_met' || c.status === 'not_met');
      if (strict ? kinds.some(kind => kind === 'verification' || kind === 'user') : kinds.length) continue;
      openUnsupported++;
      const where = c.row ? `报告第 ${c.row} 行（对不上验收清单）` : `报告第 ${c.index} 条`;
      const running = source.runningVerification ? `核验 ${source.runningVerification} 正在跑，等它结束再记；` : '';
      problems.push(running + `Codex ${where}为 ${original ?? c.status}，accepted_deviations 接受它未满足需要依据（规划端判断不算）：` +
        // codex_verify refuses a blocked job with nothing to verify, so do not offer it there.
        (source.verifyPaused || source.noVerification ? '' : `① ${deferralPath([source.job_id])}，核验看过这一条后再记；`) +
        (strict || source.error_kind === 'model_refused' ? '' : `② codex_continue ${source.job_id} 再试一次这一条；`) +
        `③ 作业结束后用户的确认；④ 改记 needs_changes。${c.row ? '报告行' : '验收项'}「${clip(flag?.criterion ?? label(acceptance?.[c.index - 1]))}」`);
    }
  }
  if (review.status === 'verified') problems.push(...unaddressed(review, source, acceptance));
  // accepted 的占位已在上面单独提示。
  const withoutAccepted = (list) => (Array.isArray(list) ? list.map((c) => (c && typeof c === 'object' ? { ...c, accepted: undefined } : c)) : list);
  if (JSON.stringify([review.status, withoutAccepted(review.criteria), withoutAccepted(review.report_rows), review.accepted_deviations, review.notes]).includes(TODO)) {
    problems.push(`骨架里还有 ${TODO} 占位没有换成你的结论或依据`);
  }
  if (review.status === 'needs_changes' && !deviations.length && Array.isArray(review.criteria) && review.criteria.length &&
      [...review.criteria, ...(Array.isArray(review.report_rows) ? review.report_rows : [])].every((c) => c?.status === 'met' || c?.historical_gap) && !(review.blockers ?? []).length) {
    problems.push('所有验收项都 met 且无阻塞、无偏差时不能记 needs_changes：被审对象的缺陷写进 notes 并记 verified；确有执行缺口就把对应条目标 not_met' +
      (extraRows.length ? `（对不上验收清单的报告第 ${extraRows.map((f) => f.row).join('、')} 行在 report_rows 标）` : '') + ' 或加 blocker');
  }
  if (source.verifyPaused) {
    if (review.status === 'verified') review.status = 'report_accepted';
    if (typeof review.notes === 'string' && !review.notes.includes(PAUSED_REVIEW)) {
      review.notes = [review.notes, PAUSED_REVIEW].filter(Boolean).join('\n');
    }
  }
  return { review, fixed, fieldProblems, problems: [...fieldProblems, ...problems], unsupported: (level === 'independent' ? missing.length : 0) + missingMeasured.length,
    inferred, acceptedOpen, openUnsupported };
}

// 报告自标 blocked / not_met、结案结论却记成 met 的条目。independent：需要独立依据（source.support[index]：
// 晚于该轮结束的核验任务判这一条 met、同一单元的后续轮次报告这一条 met，或原会话用户在作业结束后的确认）；
// planner：只要求不照抄报告原文（0.9.103 规则）。规划端自己写的证据不算独立依据。
function flaggedMet(review, source, level, decisions) {
  const job = source?.job_id ?? '?';
  return flaggedCriteria(source).flatMap(({ key, index, row, status, evidence }) => {
    const list = row ? review.report_rows : review.criteria;
    const entry = Array.isArray(list) ? list.find((r) => (row ? r?.row === row : r?.index === index)) : undefined;
    if (entry?.status !== 'met' || !nonempty(entry.evidence)) return [];
    const where = row ? `报告第 ${row} 行（对不上验收清单）` : `报告第 ${index} 条`;
    if (level === 'planner') {
      if (entry.evidence.trim() !== String(evidence ?? '').trim()) return [];
      return [`Codex ${where}为 ${status}；${review.status} 需要你在 ${row ? `report_rows row ${row}` : `criteria index ${index}`} 写出自己核实已满足的证据，不能照抄报告原文，否则记 needs_changes`];
    }
    if (source?.support?.[key]?.length || decisions.get(key) === 'met') return [];
    return [`Codex ${where}为 ${status}，${review.status} 记成 met 但没有独立依据（规划端自己写的证据不算）。` +
      (source.verifyPaused || source.noVerification ? '' : `① ${deferralPath([job])}（核验会单列这一条），核验判 met 后再记；`) +
      (source.error_kind === 'model_refused' ? '' : `② codex_continue ${job} 返工这一条；`) +
      `③ 这一条保留 ${status}：记 accepted_deviations 并写 accepted 说明为什么接受未满足，或记 needs_changes`];
  });
}

// verified 不能与原报告矛盾：报告的 unresolved 与 blockers 没有专门的条目结构，须在 notes 里逐项用标记说明
// （自标未满足的条目由 flaggedMet 检查，偏差与范围外改动已由 accepted_deviations 覆盖）。
function unaddressed(review, source, acceptance) {
  const report = source?.structured;
  if (!report || typeof report !== 'object' || !Array.isArray(review.criteria)) return [];
  const problems = [];
  const notes = typeof review.notes === 'string' ? review.notes : '';
  (Array.isArray(report.unresolved) ? report.unresolved : []).forEach((u, i) => {
    if (!notes.includes(`unresolved#${i + 1}`)) problems.push(`报告未决项 unresolved#${i + 1}「${clip(u, 80)}」未处理；verified 需在 notes 写「unresolved#${i + 1}: 已解决或不影响验收的依据」，否则记 needs_changes`);
  });
  (Array.isArray(report.blockers) ? report.blockers : []).forEach((b) => {
    const id = b?.id ?? '?';
    if (!notes.includes(`blocker:${id}`)) problems.push(`报告阻塞 blocker:${id}「${clip(b?.message, 80)}」未处理；verified 需在 notes 写「blocker:${id}: 已解除的依据」，否则记 needs_changes`);
  });
  return problems;
}

// 被拒后直接给出可提交的骨架：沿用本次已填好的条目，只把还缺的位置留成占位，规划端改完占位即可一次提交。
export const TODO = '<待填>';
// 由 evidence 推定的 accepted 带这个前缀，记录里能和规划端亲手写的区分开。
export const INFERRED = '（按 evidence 推定）';
export function reviewSkeleton(jobId, source, review = {}) {
  const { acceptance, deviations } = reviewTargets(source);
  const report = source?.structured;
  const status = STATUSES.includes(review.status) ? review.status : TODO;
  const given = new Map((Array.isArray(review.criteria) ? review.criteria : [])
    .filter((c) => c && Number.isInteger(c.index)).map((c) => [c.index, c]));
  // accepted_deviations 里保留 not_met/blocked 的条目带上 accepted：沿用已填的原因，没有就留占位。
  const withAccepted = (entry, c) => ((status === 'accepted_deviations' || c?.historical_gap) && ['not_met', 'blocked'].includes(entry.status)
    ? { ...entry, accepted: nonempty(c?.accepted) && !placeholder(c.accepted) ? c.accepted : TODO,
      ...(OWNER_ONLY_REASONS.includes(c?.owner_only) ? { owner_only: c.owner_only } : {}),
      ...(HISTORICAL_GAP_KINDS.includes(c?.historical_gap) ? { historical_gap: c.historical_gap } : {}) } : entry);
  const criteria = acceptance ? acceptance.map((_a, i) => {
    const c = given.get(i + 1);
    return withAccepted({ index: i + 1, status: MARKS.includes(c?.status) ? c.status : TODO, evidence: nonempty(c?.evidence) ? c.evidence : TODO }, c);
  }) : review.criteria;
  const skeleton = { job_id: jobId, status, criteria };
  const rows = new Map((Array.isArray(review.report_rows) ? review.report_rows : [])
    .filter((r) => r && Number.isInteger(r.row)).map((r) => [r.row, r]));
  const extraRows = flaggedCriteria(source).filter((f) => f.row);
  if (extraRows.length && (status !== 'needs_changes' || rows.size)) skeleton.report_rows = extraRows.map(({ row }) => {
    const r = rows.get(row);
    return withAccepted({ row, status: MARKS.includes(r?.status) ? r.status : TODO, evidence: nonempty(r?.evidence) ? r.evidence : TODO }, r);
  });
  // needs_changes 不需要确认偏差，也不需要逐项说明未决项和阻塞。
  if (status !== 'needs_changes') {
    const acks = new Map((Array.isArray(review.accepted_deviations) ? review.accepted_deviations : [])
      .filter((d) => d && typeof d === 'object').map((d) => [`${d.kind}#${d.index}`, d.evidence]));
    if (deviations.length) skeleton.accepted_deviations = deviations.map((d) =>
      ({ kind: d.kind, index: d.index, evidence: nonempty(acks.get(`${d.kind}#${d.index}`)) ? acks.get(`${d.kind}#${d.index}`) : TODO }));
    const notes = typeof review.notes === 'string' ? review.notes : '';
    const markers = [...(Array.isArray(report?.unresolved) ? report.unresolved : []).map((_u, i) => `unresolved#${i + 1}`),
      ...(Array.isArray(report?.blockers) ? report.blockers : []).map((b) => `blocker:${b?.id ?? '?'}`)];
    const text = [notes, ...markers.filter((m) => !notes.includes(m)).map((m) => `${m}: ${TODO}`)].filter(nonempty).join('\n');
    if (text) skeleton.notes = text;
  } else if (nonempty(review.notes)) skeleton.notes = review.notes;
  return skeleton;
}

function unfilledFields(value, prefix = '') {
  if (typeof value === 'string') return value.includes(TODO) ? [prefix] : [];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([field, entry]) =>
    unfilledFields(entry, Array.isArray(value) ? `${prefix}[${field}]` : prefix ? `${prefix}.${field}` : field));
}

export function reviewRejection(jobId, source, { fixed, problems, review, fieldProblems = [], openUnsupported }, { owner, recent, candidates = [] } = {}) {
  const { acceptance, deviations } = reviewTargets(source);
  const otherProblems = problems.filter(p => !fieldProblems.includes(p));
  const corrections = (fieldProblems.length ? `codex_review: 还错的字段及修改位置：\n${fieldProblems.map(p => `- ${p}`).join('\n')}\n` : '') +
    `codex_review: 未写入核验记录，共 ${fieldProblems.length + otherProblems.length} 处问题，一次改完再提交：\n` +
    otherProblems.map((p, i) => `${i + 1}. ${p}`).join('\n') +
    (openUnsupported ? `\n任务「${decisionTitle(source)}」：${confirmationHint(candidates)}` : '');
  const skeleton = reviewSkeleton(jobId, source, review ?? {});
  if (owner && recent) {
    const key = JSON.stringify([owner, jobId]);
    const report = source?.structured ?? source?.report;
    const layout = JSON.stringify([skeleton, review?.blockers], (field, value) =>
      typeof value === 'string' && ['evidence', 'accepted', 'notes', 'message', 'question', 'resolution'].includes(field)
        ? value.includes(TODO) : value);
    const signature = createHash('sha256').update(JSON.stringify([
      acceptance, deviations, source?.context?.must_verify, report?.criteria, report?.unresolved, report?.blockers, corrections,
    ])).update(layout).digest('hex');
    if (recent.get(key) === signature) {
      const gaps = corrections.includes(TODO) ? unfilledFields(review) : [];
      return corrections + (gaps.length ? `\n待填字段：${gaps.join('、')}` : '') +
        `\n沿用任务 ${jobId} 上次的模板，保留本次修改，自行核验结论和证据后完整提交。`;
    }
    recent.set(key, signature);
    if (recent.size > 64) recent.delete(recent.keys().next().value);
  }
  const extraRows = flaggedCriteria(source).filter((f) => f.row);
  const shape = `{job_id:"${jobId}", status:"verified|needs_changes|accepted_deviations", ` +
    `criteria:[${acceptance ? `恰好 ${acceptance.length} 项，index 1..${acceptance.length} 各一次，` : ''}{index, status:"met|not_met|blocked", evidence, accepted?:"accepted_deviations 里保留 not_met/blocked 时写接受原因"}], ` +
    (extraRows.length ? `report_rows:[${rowCounts(source)}，第 ${extraRows.map((f) => `${f.row} 行（${f.status}）`).join('、')}对不上验收清单，` +
      '通过时须逐行记 {row, status:"met|not_met|blocked", evidence, accepted?}], ' : '') +
    `accepted_deviations:[${deviations.length ? `通过时须覆盖 ${deviations.map((d) => `${d.kind}#${d.index}`).join('、')}，` : '本任务没有可确认的偏差，留空；'}{kind:"reported|scope", index, evidence}], ` +
    'notes?:string, blockers?:[{id, kind, message, question, resolution}]}';
  return corrections +
    (fixed.length ? `\n（以下已自动修正，无需再改：${fixed.join('；')}）` : '') +
    `\n应提交的形状：${shape}` +
    (acceptance ? `\n验收清单：${acceptance.map((a, i) => `${i + 1}. ${clip(label(a))}`).join('；')}` : '') +
    `\n可直接修改后提交的骨架（把每个 ${TODO} 换成你的结论或依据；记 needs_changes 时可删去 accepted_deviations 和 notes 里的标记行）：\n` +
    JSON.stringify(skeleton) +
    '\n结论和证据由你核验后填写，插件不会代填。';
}

// runner 标的 infra_failure：路由、上游、额度或登录、agy 租号失败，且没跑命令、没改文件。执行端没干活，不算一轮返工，
// 也不用核验；返工仍落在上一轮。11-30 一轮 53 秒就因 usage limit 失败，被当成待返工轮次要求核验，核验跑了 246 秒。
export const infraFailed = (job) => (job?.execution_status ?? job?.status) === 'failed' && job.infra_failure === true;

// 后续重开线程靠 parent_job_id 关联，原线程里的 resume 靠 thread_id（Codex）或 conversation_id（Gemini）关联。
const jobThread = job => job?.thread_id || job?.conversation_id || '';
const isUncontinuableTail = (job) => {
  if (!job || job.error_kind === 'model_refused') return false;
  const execStatus = job.execution_status ?? job.status;
  return execStatus === 'cancelled' || infraFailed(job) || (execStatus === 'failed' && job.report_status !== 'valid');
};
function pendingRework(job, rounds) {
  // 若本轮是无有效产出的失败/取消子轮（且非模型拒答），当其父链已被结案或已被跳过它新派的后续返工轮接替时，
  // 不能把它永久滞留在 needsChanges 里阻挡新派单或收尾。
  if (isUncontinuableTail(job) && job.parent_job_id) {
    const byId = new Map(rounds.map(r => [r.job_id, r]));
    let anchor = byId.get(job.parent_job_id);
    for (let hops = 0; anchor && hops < 50; hops++) {
      if (!isUncontinuableTail(anchor) || !anchor.parent_job_id) break;
      anchor = byId.get(anchor.parent_job_id);
    }
    if (anchor && anchor.job_id !== job.job_id) {
      if (CLOSED.includes(anchor.verification_status) && !(anchor.verification?.time < job.started_at)) return null;
      const chain = roundChain(anchor, rounds);
      let later = null;
      for (const other of rounds) {
        if (!chain.ids.has(other.job_id) || other.job_id === job.job_id || !(other.started_at > job.started_at)) continue;
        const oStatus = other.execution_status ?? other.status;
        if (oStatus === 'completed' && CLOSED.includes(other.verification_status)) return null;
        if (!infraFailed(other)) later = other;
      }
      if (later) return later.job_id;
    }
  }
  const ids = new Set([job.job_id]);
  const tid = jobThread(job);
  const threads = new Map(tid ? [[tid, job.started_at]] : []);
  let latest = job;
  for (const other of rounds) {
    const otid = jobThread(other);
    if (other.job_id === job.job_id ||
        !(ids.has(other.parent_job_id) || (otid && other.started_at > threads.get(otid)))) continue;
    if (other.execution_status === 'completed' && CLOSED.includes(other.verification_status)) return null;
    ids.add(other.job_id);
    if (otid && !threads.has(otid)) threads.set(otid, other.started_at);
    if (!infraFailed(other)) latest = other;
  }
  return latest.job_id;
}

// 核验任务的验收记在原任务上。新口径只跟踪本版加载之后记录的 needs_changes。
export function pendingCloseout(jobs, since, reworkSince = Infinity) {
  const unreviewed = new Set();
  const needsChanges = new Set();
  const rounds = jobs.filter(job => job && !job.context?.verification_of).sort((a, b) => a.started_at - b.started_at);
  const byId = new Map(rounds.map(job => [job.job_id, job]));
  for (const job of jobs) {
    if (!job || job.context?.verification_of || !(job.finished_at >= since)) continue;
    if (job.verification_status === 'unreviewed' && job.review_status === 'needs_attention' &&
        ['completed', 'failed'].includes(job.execution_status) && job.report_status === 'valid') {
      const latestId = pendingRework(job, rounds);
      if (!latestId) continue;
      if (latestId === job.job_id) {
        unreviewed.add(job.job_id);
      } else {
        const latest = byId.get(latestId);
        const execStatus = latest?.execution_status ?? latest?.status;
        if (execStatus === 'running') needsChanges.add(latestId);
        else if (latest && ['completed', 'failed'].includes(execStatus) && latest.report_status === 'valid') {
          if (latest.verification_status !== 'needs_changes') unreviewed.add(latestId);
        } else {
          unreviewed.add(job.job_id);
        }
      }
    } else if (job.verification_status === 'needs_changes') {
      if (job.verification?.time >= reworkSince) {
        const latest = pendingRework(job, rounds);
        if (latest) needsChanges.add(latest);
      } else if (!jobs.some(other => other && other.job_id !== job.job_id &&
          (other.parent_job_id === job.job_id || (jobThread(job) && jobThread(other) === jobThread(job) && other.started_at > job.started_at)))) {
        needsChanges.add(job.job_id);
      }
    }
  }
  return { unreviewed: [...unreviewed], needsChanges: [...needsChanges] };
}

// 核验/返工中放行：每个待收尾任务都在积极闭环中（待验收任务正由首次核验处理；needs_changes 返工链的最新一轮正在运行，
// 或已完成且正由首次核验处理），没有未动手的欠账时，允许派不重叠的新任务，让长链在上一单返工或核验期间推进下一棒。
// 每个已完成任务只在第一次核验在跑时放行：已有结束的核验就不再放行，核验结束后照常要先验收，所以不能靠连环核验一直拖着不验收；
// 叠几层由 speculativeBase 的上限管。
export function closeoutDeferral(jobs, { unreviewed, needsChanges }, deferFor) {
  if (!unreviewed.length && !needsChanges.length) return null;
  const byId = new Map(jobs.filter((job) => job && !job.context?.verification_of).map((job) => [job.job_id, job]));
  const unreviewedSet = new Set(unreviewed);
  const all = [...new Set([...unreviewed, ...needsChanges])];
  const reworkRunning = [];
  let via = null;
  for (const id of all) {
    if (!unreviewedSet.has(id)) {
      const latest = byId.get(id);
      if (!latest || latest.verification_status === 'needs_changes') return null;
      const execStatus = latest.execution_status ?? latest.status;
      if (execStatus === 'running') {
        reworkRunning.push(id);
        continue;
      }
      if (execStatus !== 'completed') return null;
    }
    const checks = jobs.filter((job) => job?.context?.verification_of === id);
    if (checks.some((job) => (job.execution_status ?? job.status) !== 'running')) return null;
    if (!checks.length) {
      if (deferFor !== id) return null;
      via = 'verify_previous';
    } else if (via !== 'verify_previous') {
      via = 'running';
    }
  }
  const finalVia = via ?? 'rework_running';
  return {
    job_id: finalVia === 'verify_previous' ? deferFor : all[0],
    via: finalVia,
    ...(all.length > 1 ? { job_ids: all } : {}),
    ...(via && reworkRunning.length ? { rework_ids: reworkRunning } : {}),
  };
}
export const deferralPath = (ids) => `先对 ${ids.join('、')} 派 codex_verify（或在下一单上带 verify_previous），核验在跑时可以派不重叠的下一单`;

// 流水线最多叠两层未验收：下一棒建立在上一单之上，再下一棒建立在这两单之上。再叠就是在没验收的结果上继续猜，
// 上游一条 not_met 要连带重核的下游太多（11-30 长链核验约 34% 有 not_met）。不做成配置项。
export const SPECULATIVE_DEPTH = 2;
export const CLOSED = ['verified', 'report_accepted', 'accepted_deviations'];

// 一个任务的整条返工链：沿 parent_job_id 和同一线程里后开的轮次往后找（与 pendingRework 同一口径）。基础设施失败轮留在链里
// （Gemini 接替单的 parent_job_id 指向它），但不算最后一轮；建立在链上任务之上的下游不算返工。rows 按 started_at 升序。
export function roundChain(job, rows) {
  const ids = new Set([job.job_id]);
  const tid = jobThread(job);
  const threads = new Map(tid ? [[tid, job.started_at]] : []);
  let latest = job;
  for (const other of rows) {
    const otid = jobThread(other);
    if (other.job_id === job.job_id || !(ids.has(other.parent_job_id) || (otid && other.started_at > threads.get(otid))) ||
        other.context?.speculative_on?.some(id => ids.has(id))) continue;
    ids.add(other.job_id);
    if (otid && !threads.has(otid)) threads.set(otid, other.started_at);
    if (!infraFailed(other)) latest = other;
  }
  return { latest, ids };
}
// 返工链的第一轮：沿 parent_job_id 或同一线程更早的轮次往回找，遇到自己建立在其上的上游就停。
export function chainRoot(job, rows) {
  const byId = new Map(rows.map(row => [row.job_id, row]));
  for (let hops = 0; job && hops < 50; hops++) {
    const tid = jobThread(job);
    const up = byId.get(job.parent_job_id) ??
      rows.find(row => tid && jobThread(row) === tid && row.started_at < job.started_at);
    if (!up || job.context?.speculative_on?.includes(up.job_id)) break;
    job = up;
  }
  return job;
}
const sessionRounds = (jobs) => jobs.filter(job => job && !job.context?.verification_of).sort((a, b) => a.started_at - b.started_at);

// 派单时还没验收的任务：核验正在跑的、本单 verify_previous 随单核验的、还在执行的写单（可能还没有改动文件，按任务号和 scope 认），
// 以及已完成、还没记 verified / accepted_deviations、也没有后续返工轮的写单（since 之后结束的；先派下一棒、后核验时也要算）。
// 其中只有本单真正依赖的才记成 speculative_on 并计层数：verify_previous 那一单、builds_on 显式声明的、depends(job) 判定的
// （任务书写了它的任务号或产物路径，或 scope 与它的产物重叠）。其余未验收的（不分目录）记 concurrent_with：不计层数，
// 上游真返工时才要复核（会话通常只有一个目录，按目录计层数会把互不相关的顺序派单叠成多层）。
// inherited 是返工轮从原任务继承的上游，exclude 是本单自己的返工链。depth：依赖的未验收上游各自叠在几层未验收之上，取最深的。
export function speculativeBase(jobs, { verifyPrevious, buildsOn = [], depends = () => false,
  exclude = new Set(), inherited = [], since = -Infinity } = {}) {
  const rows = sessionRounds(jobs);
  const byId = new Map(rows.map(job => [job.job_id, job]));
  const pending = new Set([
    ...jobs.filter(job => job?.context?.verification_of && job.execution_status === 'running').map(job => job.context.verification_of),
    ...(verifyPrevious ? [verifyPrevious] : []),
    ...rows.filter(job => job.context?.write === true && roundChain(job, rows).latest === job &&
      ((job.execution_status ?? job.status) === 'running' ||
        (job.execution_status === 'completed' && !CLOSED.includes(job.verification_status) && !(job.finished_at < since)))).map(job => job.job_id)]);
  for (const id of exclude) pending.delete(id);
  const layers = new Map();
  const layer = (id) => {
    if (!layers.has(id)) layers.set(id, 1 + Math.max(0, ...(byId.get(id)?.context?.speculative_on ?? [])
      .filter(up => pending.has(up) && up !== id).map(layer)));
    return layers.get(id);
  };
  // builds_on 或任务书点名返工链上任一轮（A 链早期的 A），都算依赖这条链现在的最后一轮（A2），与 notedUpstream 同一口径。
  const chainOf = (id) => byId.has(id) ? [...roundChain(chainRoot(byId.get(id), rows), rows).ids].map(round => byId.get(round)) : [];
  const deps = [...pending].filter(id => id === verifyPrevious ||
    chainOf(id).some(round => buildsOn.includes(round.job_id) || depends(round)) || buildsOn.includes(id));
  const on = [...new Set([...inherited, ...deps])].filter(id => !exclude.has(id));
  const concurrent = [...pending].filter(id => !on.includes(id) && byId.has(id));
  const open = on.filter(id => pending.has(id));
  return { on, concurrent, depth: Math.max(0, ...open.map(layer)), layers: open.map(id => ({ job_id: id, layer: layer(id) })) };
}

// 取消、基础设施失败、失败且没有有效报告的下游没有可复核的产出，不再列为待复核。
// 运行中被取消、留下了改动的写单：产物没做完也没核验，建立在它之上的下游要复核。
// 确实没有改动的可靠信号只有两种：排队时（QUEUED_PHASES，执行端尚未启动）被取消，或 git 差异为空（diff_status === 'empty'）。
// runner 硬取消只写 diff_end、不写 files_changed，非 git 目录、关了 jobDiff、差异跳过或超时都拿不到改动列表，按留下了改动算。
export const QUEUED_PHASES = ['lock_wait', 'engine_wait'];
const cancelledWithChanges = (job) => job.execution_status === 'cancelled' && !QUEUED_PHASES.includes(job.phase) &&
  (job.product_paths?.length > 0 || job.files_changed?.length > 0 || job.diff_files > 0 || job.diff_status !== 'empty');
const settledWithoutProduct = (job) => job.execution_status === 'cancelled' || infraFailed(job) ||
  (job.execution_status === 'failed' && job.report_status !== 'valid');

// 一条返工链各轮记下的上游的并集（不含链内自己）：用 resume 接旧线程派出的下游，记上游的那一轮不是链的第一轮。
// concurrent：派出时还没验收（不分目录）、但没认出依赖的单（concurrent_with）。依赖可能漏判（只写目录、换了说法），
// 执行端又可能读到它们的产物，所以它们真的返工了也要复核；只是不计层数，没返工就不管。
function chainUpstreams(root, rows) {
  const chain = roundChain(root, rows);
  const mine = rows.filter(job => chain.ids.has(job.job_id));
  const collect = (key) => [...new Set(mine.flatMap(job => job.context?.[key] ?? []))].filter(id => !chain.ids.has(id));
  const upstream = collect('speculative_on');
  return { ...chain, upstream, concurrent: collect('concurrent_with').filter(id => !upstream.includes(id)) };
}
// 「upstream:<上游任务号>」要是确切的任务号，上游返工链上任一轮的都认（upstream:A 和 upstream:A2 都算 A 链的），
// 但 upstream:A2 不能被当成 A22。
const notedUpstream = (notes, ids) => [...ids].some(id => new RegExp(`upstream:${id}(?![A-Za-z0-9_-])`).test(String(notes ?? '')));

// 流水线下游：派出时上游还没验收（speculative_on），上游后来返工、判 needs_changes 或运行中被取消且留下了改动，下游可能用了
// 旧产物或半成品；concurrent_with 里的
// 上游真的返工了（有后续轮次）也算。上游最后一轮结束之后，下游（的最后一轮）要重新核验并记 codex_review；或在 codex_review 的
// notes 写「upstream:<上游>: 理由」说明返工不影响本单，这条随时可记。
export function staleDownstream(jobs) {
  const rows = sessionRounds(jobs);
  const byId = new Map(rows.map(job => [job.job_id, job]));
  const stale = [];
  for (const job of rows) {
    // 每条返工链判一次，上游取链上各轮的并集，状态看链的最后一轮。
    if (chainRoot(job, rows) !== job) continue;
    const { latest: mine, upstream: ups, concurrent } = chainUpstreams(job, rows);
    if ((!ups.length && !concurrent.length) || settledWithoutProduct(mine)) continue;
    const disturbed = (id, strict) => {
      const up = byId.get(id);
      const last = up && roundChain(up, rows).latest;
      if (!up || (last === up && !(strict && (up.verification_status === 'needs_changes' || cancelledWithChanges(up))))) return false;
      const review = mine.verification;
      if (CLOSED.includes(mine.verification_status) && notedUpstream(review?.notes, roundChain(chainRoot(up, rows), rows).ids)) return false;
      const since = last.execution_status === 'running' ? Infinity : last.finished_at ?? Infinity;
      if (!CLOSED.includes(mine.verification_status) || !(review?.time > since)) return true;
      return !jobs.some(check => check?.context?.verification_of === mine.job_id && check.execution_status === 'completed' && check.started_at >= since);
    };
    const upstream = [...ups.filter(id => disturbed(id, true)), ...concurrent.filter(id => disturbed(id, false))];
    // 报链的最后一轮：要复核的是它。
    if (upstream.length) stale.push({ job_id: mine.job_id, upstream });
  }
  return stale;
}
// id 所在返工链（从第一轮起）上建立的下游，每条下游链列一次，状态取它的最后一轮。返回 { root, rows, concurrent }：
// rows 是认出依赖的，concurrent 是派出时还没验收（不分目录）、没认出依赖的。
export function downstreamOf(jobs, id) {
  const rows = sessionRounds(jobs);
  const self = rows.find(job => job.job_id === id);
  if (!self) return { root: id, rows: [], concurrent: [] };
  const root = chainRoot(self, rows);
  const { ids } = roundChain(root, rows);
  const chains = rows.filter(job => !ids.has(job.job_id) && chainRoot(job, rows) === job).map(job => chainUpstreams(job, rows));
  const pick = (key) => chains.filter(chain => chain[key].some(up => ids.has(up))).map(chain => chain.latest).filter(job => !settledWithoutProduct(job));
  return { root: root.job_id, rows: pick('upstream'), concurrent: pick('concurrent') };
}
// 上游核验判 not_met 或记 needs_changes 时，回执列出建立在它上面的任务。
const listed = (rows) => rows.map(job => `${job.job_id}（${job.execution_status === 'running' ? '运行中' : '已结束'}）`).join('、');
export function downstreamAdvice(id, rows, concurrent = [], { verifyPaused = false, reworkId = id, refused = false } = {}) {
  if (!rows.length && !concurrent.length) return '';
  const target = reworkId || id;
  const targetLabel = target === id ? id : `${target}（${id} 的最新轮次）`;
  const affected = (rows.length ? `建立在 ${id} 之上（派出时 ${id} 还没验收）的任务：${listed(rows)}。` : '') +
    (concurrent.length ? `${id} 还没验收时派出（不分目录）、可能读过它产物的任务：${listed(concurrent)}。` : '');
  if (refused) return affected + `${targetLabel}：${REFUSED_TERMINAL}${REFUSED_REDO}请复核下游影响，确认无影响时在对应 codex_review notes 写「upstream:${id}: 理由」。`;
  return affected +
    `先用 codex_continue 返工 ${targetLabel}；` +
    (verifyPaused ? '核验已暂停，受影响的任务先保留缺口并返工，'
      : `${target} 返工并通过核验后，这些任务要重新 codex_verify 并记 codex_review，`) +
    `或核实返工不影响它后，在它的 codex_review notes 写「upstream:${id}: 理由」，否则会话目标不能标记完成。`;
}

const resolveBlockers = '按该单回执处理阻塞：需要用户回答的先问用户，再用 codex_continue 提交 answers 或 resolution；不可逆、对外、花钱、凭据类决定留给所有者。';
export const NO_PRODUCT_NEXT = `本单无可核验产出，不要 codex_verify，也不要 verify_previous；${resolveBlockers}`;
export const NO_PRODUCT_CLOSEOUT = '仅当决定不再继续这单（放弃、或用户决定不做）时，用下面模板记 needs_changes 或 accepted_deviations。';
export const REFUSED_TERMINAL = '模型拒答终态（model_refused），不可调用 codex_continue 续接或原样重派。';
export const REFUSED_REDO = '如需重做，须先结案或暂缓旧单，再重构任务书另派新单。';

// resume=false when the engine is locked to Gemini: a codex_run with resume is then always refused.
export function closeoutRefusal(tool, { unreviewed, needsChanges, stale = [] }, { resume = true, withoutProduct = [], refused = [], verifyPaused = false } = {}) {
  if (!unreviewed.length && !needsChanges.length && !stale.length) return '';
  const blocked = [...new Set([...unreviewed, ...needsChanges])].filter(id => !refused.includes(id) && withoutProduct.includes(id));
  const ordinary = id => !refused.includes(id) && !blocked.includes(id);
  unreviewed = unreviewed.filter(ordinary);
  needsChanges = needsChanges.filter(ordinary);
  return (refused.length ? `任务 ${refused.join('、')}：${REFUSED_TERMINAL}请按原拒答回执处理，放弃须经本人确认后用 codex_review 记 accepted_deviations。${REFUSED_REDO}\n` : '') +
    blocked.map(id => `任务 ${id}：${verifyPaused ? resolveBlockers : NO_PRODUCT_NEXT}\n`).join('') +
    `${tool}: 本会话还有已结束但未收尾的 Codex 任务，${tool === 'update_goal' ? '会话目标暂不能标记完成' : '未启动新任务'}。` +
    (unreviewed.length ? `报告标出问题却没有验收记录，先用 codex_review 记录：${unreviewed.join('、')}。` : '') +
    (unreviewed.length && tool === 'codex_run' && !verifyPaused ? `需要核验再记的：${deferralPath(unreviewed)}（每个待验收任务只在第一次核验在跑时放行，最多叠 ${SPECULATIVE_DEPTH} 层未验收）。` : '') +
    (needsChanges.length ? `needs_changes 尚未结案，最新轮次：${needsChanges.join('、')}；用 codex_continue${resume ? ' 或带 resume 的 codex_run' : ''} 返工，` +
      '或核实后用 codex_review 记 accepted_deviations（写明理由）或 verified。' : '') +
    (stale.length ? `上游返工过（或被取消时留下了改动）、还没据此复核的下游任务：${stale.map(s => `${s.job_id}（上游 ${s.upstream.join('、')}）`).join('、')}；` +
      (verifyPaused ? '核验已暂停，受影响的任务先保留缺口并返工，' : '上游最后一轮结束后对它重新 codex_verify 并记 codex_review，') +
      '或核实上游返工不影响它后，在它的 codex_review notes 写「upstream:<上游任务号>: 理由」。' : '') +
    (unreviewed.length || needsChanges.length || stale.length ? `codex_continue、${verifyPaused ? '' : 'codex_verify、'}codex_review、codex_status、codex_output、codex_cancel 仍可使用。` : '');
}

// 截止时间：本机第一次加载带收尾护栏的版本时记下（秒，与 runner 的 finished_at 同单位），之后保持不变；
// 在此之前结束的任务一律不拦。没有目录（测试或非 Windows）时取本次加载时间。
export function closeoutSince(directory, now = Date.now() / 1000, name = 'closeout-since.json') {
  if (!directory) return now;
  const file = path.join(directory, name);
  try {
    const since = JSON.parse(readFileSync(file, 'utf8')).since;
    if (Number.isFinite(since)) return since;
  } catch {}
  try { mkdirSync(directory, { recursive: true }); writeFileSync(file, JSON.stringify({ since: now })); } catch {}
  return now;
}

const placeholder = (v) => typeof v === 'string' && v.trim() === TODO;
const acceptedExample = (c) => `{${c?.row ? `"row":${c.row}` : `"index":${Number.isInteger(c?.index) ? c.index : 1}`},` +
  `"status":"${['not_met', 'blocked'].includes(c?.status) ? c.status : 'blocked'}","evidence":"<核验依据>","accepted":"<为什么接受未满足>"}`;
const rowCounts = (source) => {
  const { acceptance } = reviewTargets(source);
  return `报告 ${(source?.structured ?? source?.report)?.criteria?.length ?? 0} 行、验收 ${acceptance?.length ?? 0} 条`;
};

// 报告行与验收项的对应：条文与某条验收原文一致就按条文；报告行数与验收条数相同时按位置。
// 条数不同时位置不可信（核验报告曾按抽查结论逐行汇报），对不上的行不猜，返回 0。
export function acceptanceIndexOfRow(acceptance, rows, i) {
  if (!Array.isArray(acceptance) || !Array.isArray(rows)) return 0;
  const c = rows[i];
  const hit = acceptance.findIndex((a) => nonempty(c?.criterion) && label(a).trim() === c.criterion.trim());
  return hit >= 0 ? hit + 1 : rows.length === acceptance.length ? i + 1 : 0;
}
// 某条验收（从 1 起）在报告里对应的行；对不上时 undefined。
export function reportRowOf(acceptance, rows, index) {
  if (!Array.isArray(acceptance) || !Array.isArray(rows)) return;
  const text = label(acceptance[index - 1]).trim();
  // 同一编号可能同时命中原文和位置，原文优先。
  return (acceptance.findIndex(item => label(item).trim() === text) === index - 1
    ? rows.find(row => nonempty(row?.criterion) && row.criterion.trim() === text) : undefined) ??
    (acceptanceIndexOfRow(acceptance, rows, index - 1) === index ? rows[index - 1] : undefined);
}

// 原报告自标 blocked / not_met 的条目：能对上验收清单的按验收编号（key 为编号），对不上的按报告行号（row，key 为 row<k>）。
export function flaggedCriteria(source) {
  const { acceptance } = reviewTargets(source);
  const report = source?.structured ?? source?.report;
  const rows = Array.isArray(report?.criteria) ? report.criteria : [];
  return rows.flatMap((c, i) => {
    if (!c || !['not_met', 'blocked'].includes(c.status)) return [];
    const index = acceptance ? acceptanceIndexOfRow(acceptance, rows, i) : i + 1;
    if (!index) return [{ key: `row${i + 1}`, row: i + 1, status: c.status, criterion: c.criterion, evidence: c.evidence }];
    return [{ key: String(index), index, status: c.status, criterion: acceptance ? label(acceptance[index - 1]) : c.criterion, evidence: c.evidence }];
  });
}

// 待用户确认的验收项：原报告自标 not_met/blocked + 尚未 met 的 must_verify +（可选）无有效报告的失败单全部验收项。
export function confirmableCriteria(source, { reportValid, includeReportlessFailed = false } = {}) {
  const out = [...flaggedCriteria(source)];
  const seen = new Set(out.map(item => item.key));
  const { acceptance } = reviewTargets(source);
  const report = source?.structured ?? source?.report;
  const rows = Array.isArray(report?.criteria) ? report.criteria : null;
  for (const item of mustVerifyCriteria(source)) {
    if (seen.has(item.key)) continue;
    const row = rows ? reportRowOf(acceptance, rows, item.index) : undefined;
    if (row?.status === 'met') continue;
    seen.add(item.key);
    out.push({ key: item.key, index: item.index, status: row?.status ?? 'not_met', criterion: item.criterion, evidence: row?.evidence ?? '' });
  }
  const isFailed = (source?.execution_status ?? source?.status) === 'failed';
  const hasValidReport = reportValid ?? (Boolean(rows) && source?.report_status !== 'missing');
  if (includeReportlessFailed && isFailed && !hasValidReport && Array.isArray(acceptance) && acceptance.length) {
    for (let i = 0; i < acceptance.length; i++) {
      const key = String(i + 1);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, index: i + 1, status: 'not_met', criterion: label(acceptance[i]), evidence: '' });
    }
  }
  return out;
}

export function historicalCriteria(source) {
  const inherited = source?.context?.routing?.historical_criteria ?? [];
  const review = source?.verification;
  if (!['accepted_deviations', 'needs_changes'].includes(review?.status)) return inherited;
  return [...new Set([...inherited, ...(review.criteria ?? []).filter(item => HISTORICAL_GAP_KINDS.includes(item.historical_gap))
    .map(item => source.context?.acceptance?.[item.index - 1]).filter(Boolean)])];
}

// 核验任务为每个自标未满足的原验收项（或对不上验收清单的报告行）单列一条验收，核验报告的这一条就是该项的独立结论。
export const mustVerifyCriteria = ({ context } = {}) => [...new Set(context?.must_verify ?? [])].map(index =>
  ({ index, key: String(index), criterion: context.acceptance[index - 1], mustVerify: true }));

export const verifyCriterionItem = ({ index, row, status, criterion, mustVerify }) =>
  `${row ? `原报告第 ${row} 行（原报告标 ${status}，未对上原验收清单）`
    : `原验收第 ${index} 条（${mustVerify ? '必须实测' : `原报告标 ${status}`}）`}：${String(criterion ?? '').trim()}` +
  '——独立核实现在是否满足：满足记 met，不满足记 not_met，无法核实记 blocked，evidence 写出处。';
export const VERIFY_ITEM = /^原验收第 (\d+) 条（(?:原报告标 |必须实测）)/;
export const VERIFY_ROW = /^原报告第 (\d+) 行（原报告标 /;
export function verificationItemKey(item) {
  const index = VERIFY_ITEM.exec(item);
  if (index) return index[1];
  const row = VERIFY_ROW.exec(item);
  return row ? `row${row[1]}` : undefined;
}
