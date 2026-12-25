import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const BLOCKING_SLOT_STATUSES = new Set([
  'in_use', 'start_unconfirmed', 'verifying', 'conflict', 'merge_blocked', 'merge_error', 'retained',
]);

export const INTENT_TAG_MAX_CHARS = 12;
export const AUTO_RESOLVE_MAX_ATTEMPTS = 2;
export const AUTO_RESOLVE_INTENT_MAX_ATTEMPTS = 4;
export const INTENT_ID_RE = /^I([1-9]\d*)$/i;
export const UTTERANCE_ID_RE = /^u([1-9]\d*)$/i;
const SESSION_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/;

export const HUMAN_SOURCE_KEYS = new Set(['kind', 'rpcId', 'clientTimeZone', 'principal']);
const DEFAULT_AUTO_RESUME_TEXT = 'Harness 已重启，接着上次中断的地方继续。';
const MACHINE_TEXT_RE = /^\s*(?:\[codex-conductor(?:\s|\])|\/loopx 这是会话交接后的续接|# 派生新目的：|继续。宿主在你上一轮运行期间重启了|Continue\. The harness was restarted while your previous turn|Продолжай\. Хост перезапустился|[（(](?:上一步工具|检测到你可能陷入循环))/;
const AUTO_CONTINUE_ONLY_RE = /^\s*(?:继续|continue|продолжай)[。.!！?？\s]*$/i;

export const INTENT_STATE_LABELS = Object.freeze({
  dropped: '作废',
  waiting_user: '等你',
  blocked: '受阻',
  reworking: '返工中',
  running: '执行中',
  verifying: '核验中',
  unknown: '待确认',
  queued: '排队',
  ready_to_merge: '待合并',
  done: '完成',
});

export const USER_ONLY_MERGE_REASONS = new Set([
  'checkout_dirty_overlap',
  'staged_changes',
  'target_not_checked_out',
  'unexpected_deletions',
  'needs_manual_review',
  'auto_resolve_exhausted',
  'auto_resolve_credential_blocked',
  'auto_resolve_contradictory_intents',
  'auto_resolve_contradictory_jobs',
  'user_required',
]);

const MERGE_REASON_LABELS = Object.freeze({
  checkout_dirty_overlap: '原目录有未提交改动与本目的冲突',
  worktree_dirty: '工作区有未提交改动',
  staged_changes: '原目录暂存区有未提交改动',
  target_not_checked_out: '原目录当前不在目标分支',
  main_merging: '原目录的合并尚未结束',
  merged_conflict: '已合并，原冲突现场留在槽位',
  conflict: '合并到主线时发生代码冲突',
  ignored_clash: '被忽略文件同名冲突',
  commit_error: '执行单改动自动提交失败',
  conv_dirty: '对话工作区有未提交改动',
  conv_writer_running: '对话工作区仍有写入任务在跑',
  unexpected_deletions: '包含超出范围的文件删除，需你确认',
  needs_manual_review: '合并结果需要你人工复核',
  auto_resolve_exhausted: '自动解冲突次数已用完，需你介入处理',
  auto_resolve_credential_blocked: '自动解冲突命中敏感内容，需你介入处理',
  auto_resolve_contradictory_intents: '两个目的对同一处的要求互相矛盾，需你决定',
  auto_resolve_contradictory_jobs: '同一目的里的两张任务单对同一处的要求互相矛盾，需你决定',
  user_required: '合并受阻，需要你先处理',
  unverified_commits: '目的分支包含未通过核验的提交',
  unattributed_commits: '目的分支包含找不到归属任务的提交',
  audit_failed: '目的分支提交审计未通过',
  audit_git_error: '目的分支审计查询失败',
  ref_update_failed: '目的分支引用更新失败',
  history_rewritten: '任务分支历史被改写',
  commit_mismatch: '任务提交记录与分支不一致',
  intent_branch_conflict: '目的分支路由发生冲突',
  main_checkout_touched: '本单期间主检出文件发生变化',
  persist_into_worktree: '计划任务指向临时工作区',
  merge_error: '合并过程出错',
});

function shortIntentReason(text, maxChars = 64) {
  const clean = normalizeWhitespace(text);
  if (!clean) return '';
  const chars = Array.from(clean);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : clean;
}

function describeMergeIssue(issue) {
  if (!issue || typeof issue !== 'object') return '合并受阻，需检查';
  const files = Array.isArray(issue.files) ? issue.files.filter((f) => typeof f === 'string' && f.trim()) : [];
  const totalCount = Number.isFinite(issue.count) && issue.count > files.length ? issue.count : files.length;
  const shown = files.slice(0, 2);
  const fileSuffix = shown.length
    ? `（${shown.join('、')}${totalCount > shown.length ? ` 等 ${totalCount} 个` : ''}）`
    : (totalCount > 0 ? `（共 ${totalCount} 个）` : '');
  if (typeof issue.message === 'string' && issue.message.trim() && /[\u3400-\u9fff]/.test(issue.message)) {
    return shortIntentReason(issue.message);
  }
  if (typeof issue.reason === 'string' && Object.hasOwn(MERGE_REASON_LABELS, issue.reason)) {
    return shortIntentReason(`${MERGE_REASON_LABELS[issue.reason]}${fileSuffix}`);
  }
  if (issue.status === 'conflict') return shortIntentReason(`合并发生冲突${fileSuffix}`);
  if (issue.status === 'retained') return shortIntentReason(`工作区槽位已保留，需检查${fileSuffix}`);
  return shortIntentReason(`合并受阻${fileSuffix}`);
}

function describeQuestion(q) {
  if (!q || typeof q !== 'object') return '等待你回答问题';
  const raw = q.header || q.question || q.title || '';
  const text = shortIntentReason(raw, 56);
  return text ? `等你回答：${text}` : '等待你回答问题';
}

export function isUncontinuableFailedJob(job) {
  if (!job || typeof job !== 'object') return false;
  if (jobExecStatus(job) !== 'failed') return false;
  if (job.error_kind === 'model_refused') return true;
  if (job.report_status === 'invalid' || job.verification_status === 'invalid') return true;
  if (job.report_status === 'missing' && job.error_kind !== 'executor_lost') return true;
  return false;
}

function describeFailedJob(job) {
  if (!job || typeof job !== 'object') return '执行任务失败，需排查后重试';
  const kind = job.error_kind;
  if (isUncontinuableFailedJob(job)) {
    const idPart = job.job_id ? ` ${job.job_id}` : '';
    if (kind === 'model_refused') {
      return shortIntentReason(`任务${idPart}被模型拒绝（不可续接），需原地复用槽位或重派替代`);
    }
    if (job.report_status === 'missing' && kind !== 'executor_lost') {
      return shortIntentReason(`任务${idPart}失败缺报告（不可续接），需原地复用槽位或重派替代`);
    }
    return shortIntentReason(`任务${idPart}报告无效（不可续接），需原地复用槽位或重派替代`);
  }
  if (kind === 'timeout' || kind === 'idle_timeout') return '执行任务超时失败，需拆分或重试';
  if (kind === 'quota' || kind === 'rate_limit') return '执行端额度受限导致任务失败';
  if (typeof job.error === 'string' && job.error.trim() && /[\u3400-\u9fff]/.test(job.error)) {
    return shortIntentReason(`任务失败：${job.error}`);
  }
  const summary = typeof job.report?.summary === 'string' ? job.report.summary.trim() : '';
  if (summary && /[\u3400-\u9fff]/.test(summary)) {
    return shortIntentReason(`任务失败：${summary}`);
  }
  return job.job_id ? `执行任务 ${job.job_id} 失败，需排查后重试` : '执行任务失败，需排查后重试';
}

const PASSING_VERIFICATION = new Set(['verified', 'report_accepted', 'accepted_deviations']);

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function readStoreForUpdate(file, initial = {}) {
  if (!file) return initial;
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return initial;
    throw error;
  }
  if (!isRecord(data) || (initial.entries && !isRecord(data.entries)) ||
      ('closed_contradiction_jobs' in initial && 'closed_contradiction_jobs' in data && !isRecord(data.closed_contradiction_jobs))) {
    throw new Error(`${path.basename(file)} 结构无效，已停止写入`);
  }
  return { ...initial, ...data };
}

function readJsonFile(file, fallback) {
  if (!file) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function normPathKey(p) {
  if (typeof p !== 'string') return '';
  let s = p.trim().replace(/\\/g, '/');
  if (!s) return '';
  const wsl = /^\/mnt\/([A-Za-z])(\/.*)?$/.exec(s);
  if (wsl) s = `${wsl[1].toUpperCase()}:${wsl[2] || '/'}`;
  if (/^[a-z]:\//.test(s)) s = s[0].toUpperCase() + s.slice(1);
  if (s.length > 3) s = s.replace(/\/+$/, '');
  else if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

export function normalizeWhitespace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export function canonicalIntentId(raw) {
  if (typeof raw !== 'string') return null;
  const m = INTENT_ID_RE.exec(raw.trim());
  return m ? `I${Number.parseInt(m[1], 10)}` : null;
}

export function intentNumber(id) {
  const m = /^I([1-9]\d*)$/i.exec(String(id ?? '').trim());
  return m ? Number.parseInt(m[1], 10) : null;
}

export function intentEchoLine(intent) {
  const num = intentNumber(intent?.id);
  return `记为目的 ${num ?? intent?.id ?? '?'}：${intent?.tag ?? ''}`;
}

export function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}

function eventTimeIso(event) {
  const t = event?.time ?? event?.at ?? event?.timestamp;
  if (Number.isFinite(t)) return new Date(t).toISOString();
  if (typeof t === 'string' && t.trim()) return t.trim();
  return new Date().toISOString();
}

// Fail-closed：只认明确的人类用户消息，排除插件代发、交接、重启续跑、derive- 派生首条、自动续接及来源不明的消息。
export function isHumanUserMessage(message, { autoMessage, excludeDerive = true, excludeAutoContinue = true } = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  if (message.role !== undefined && message.role !== 'user') return false;
  const source = message.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  if (source.kind !== 'user') return false;
  for (const key of Object.keys(source)) {
    if (!HUMAN_SOURCE_KEYS.has(key) && source[key] !== undefined) return false;
  }
  if (source.rpcId !== undefined) {
    if (typeof source.rpcId !== 'string') return false;
    if (source.rpcId.startsWith('handover-')) return false;
    if (excludeDerive && source.rpcId.startsWith('derive-')) return false;
  }
  if (source.principal !== undefined) {
    if (typeof source.principal !== 'object' || source.principal === null ||
        !['owner', 'share-viewer'].includes(source.principal.kind)) {
      return false;
    }
  }
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  const text = extractMessageText(content);
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (MACHINE_TEXT_RE.test(text)) {
    if (!excludeDerive && /^\s*# 派生新目的：/.test(text)) {
      // allowed only when excludeDerive=false
    } else {
      return false;
    }
  }
  const autoMsg = typeof autoMessage === 'string' ? autoMessage.trim() : '';
  if (autoMsg && trimmed === autoMsg) return false;
  if (trimmed === DEFAULT_AUTO_RESUME_TEXT) return false;
  if (excludeAutoContinue && AUTO_CONTINUE_ONLY_RE.test(trimmed)) return false;
  return true;
}

export function isHumanUserEvent(event, opts = {}) {
  if (!event || typeof event !== 'object' || event.type !== 'user/message') return false;
  return isHumanUserMessage(event.data, opts);
}

export function indexSessionUtterances(events, { autoMessage } = {}) {
  if (!Array.isArray(events)) return [];
  const utterances = [];
  let seq = 0;
  for (const event of events) {
    if (!isHumanUserEvent(event, { autoMessage, excludeDerive: true, excludeAutoContinue: true })) continue;
    seq += 1;
    utterances.push({
      u: `u${seq}`,
      text: extractMessageText(event.data.content),
      at: eventTimeIso(event),
    });
  }
  return utterances;
}

export async function readSessionUtterances({ exec, ctx, sessionId, autoMessage } = {}) {
  let events = null;
  if (Array.isArray(exec?.agent?.session?.log)) {
    events = exec.agent.session.log;
  } else {
    const sid = sessionId || exec?.agent?.id;
    const sessionQuery = ctx?.get?.('sessionQuery');
    if (sid && typeof sessionQuery?.readSession === 'function') {
      const record = await sessionQuery.readSession(sid);
      if (Array.isArray(record?.events)) events = record.events;
      else if (Array.isArray(record)) events = record;
    }
  }
  return indexSessionUtterances(events ?? [], { autoMessage });
}

export function isOrderedSubsequence(needle, haystack) {
  const nChars = Array.from(needle);
  const hChars = Array.from(haystack);
  if (nChars.length === 0) return false;
  let ni = 0;
  for (let hi = 0; hi < hChars.length && ni < nChars.length; hi++) {
    if (hChars[hi] === nChars[ni]) ni++;
  }
  return ni === nChars.length;
}

export function validateQuoteAgainstUtterance(utterance, quote) {
  if (!utterance || typeof utterance.text !== 'string' || !utterance.text.trim()) {
    throw new Error('codex_intent: 找不到对应的用户原话。');
  }
  if (quote === undefined) return utterance.text;
  if (typeof quote !== 'string') {
    throw new Error('codex_intent: quote 必须是字符串。');
  }
  // Map normalized characters back to the source span; never persist the caller's whitespace.
  const spans = [];
  let normUtterance = '';
  for (const match of utterance.text.matchAll(/\s+|\S/g)) {
    const char = /\s/.test(match[0]) ? ' ' : match[0];
    normUtterance += char;
    spans.push([match.index, match.index + match[0].length]);
  }
  const leading = normUtterance.startsWith(' ') ? 1 : 0;
  normUtterance = normUtterance.trim();
  const normQuote = normalizeWhitespace(quote);
  if (!normQuote) {
    throw new Error('codex_intent: quote 不能为空。');
  }
  const start = normUtterance.indexOf(normQuote);
  if (start < 0) {
    throw new Error(
      `codex_intent: quote 不是用户原话 ${utterance.u} 的子串（仅做空白归一化比较），系统不允许改写用户原话。原话 ${utterance.u} 内容如下：\n${utterance.text}`,
    );
  }
  const from = start === 0 ? 0 : spans[start + leading][0];
  const end = start + normQuote.length;
  const to = end === normUtterance.length ? utterance.text.length : spans[end + leading - 1][1];
  return utterance.text.slice(from, to);
}

const INVALID_FILLER_INTENT_TAGS = new Set([
  // 中文纯确认词/语气词/空泛推进词（无法概括“要做什么+对什么”）
  '好', '好的', '好呀', '好啊', '好吧', '好嘞', '好哒',
  '行', '行的', '行吧', '可以', '可以的', '中',
  '嗯', '嗯嗯', '嗯好', '哦', '噢', '啊', '呀', '哈', '哈哈', '哈哈哈',
  '收到', '明白', '明白了', '知道了', '了解', '了解了',
  '对', '对的', '是的', '没错', '没问题', '赞', '谢谢', '感谢', '辛苦了', '加油',
  '继续', '继续吧', '继续做', '继续推进', '可以继续', '接着', '接着做', '往下走',
  '开始', '开始吧', '开始做', '直接开始', '开干', '直接开干', '走起', '来吧',
  '下一步', '下一步吧', '做吧', '干吧', '弄吧',
  '搞定', '全部搞定', '都搞定', '搞定它', '全部解决', '都解决', '解决掉',
  '不错', '很好', '挺好的', '太好了',
  // 英文纯确认词/语气词/空泛推进词
  'ok', 'okay', 'k', 'yes', 'yep', 'yeah', 'yup', 'sure',
  'got it', 'gotit', 'thanks', 'thank you', 'thankyou', 'thx',
  'continue', 'go ahead', 'goahead', 'proceed', 'start', 'do it', 'doit',
  'lgtm', 'nice', 'great', 'good', 'fine', 'done', 'next',
]);

export function classifyInvalidIntentTag(cleanTag) {
  const core = String(cleanTag ?? '').replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '').toLowerCase();
  if (!core) return 'punctuation';
  const compact = core.replace(/\s+/g, ' ');
  const noPunct = core.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (INVALID_FILLER_INTENT_TAGS.has(compact) || INVALID_FILLER_INTENT_TAGS.has(noPunct)) {
    return 'filler';
  }
  return null;
}

export function validateIntentTag(tag, quote) {
  const normQuote = normalizeWhitespace(quote);
  if (!normQuote) throw new Error('codex_intent: quote 不能为空。');
  let cleanTag;
  if (tag === undefined) {
    cleanTag = Array.from(normQuote).slice(0, INTENT_TAG_MAX_CHARS).join('');
  } else {
    if (typeof tag !== 'string') {
      throw new Error('codex_intent: tag 必须是字符串。');
    }
    cleanTag = normalizeWhitespace(tag);
    if (!cleanTag) {
      throw new Error('codex_intent: tag 不能为空。');
    }
    const len = Array.from(cleanTag).length;
    if (len > INTENT_TAG_MAX_CHARS) {
      throw new Error(`codex_intent: tag 超过 ${INTENT_TAG_MAX_CHARS} 字上限（当前 ${len} 字），请缩减至 ${INTENT_TAG_MAX_CHARS} 字以内。`);
    }
    if (!isOrderedSubsequence(cleanTag, normQuote)) {
      throw new Error(
        `codex_intent: tag（${cleanTag}）必须是 quote 中按顺序出现的字（子序列），不能编造或调换字词。当前 quote：${normQuote}`,
      );
    }
  }
  const invalidKind = classifyInvalidIntentTag(cleanTag);
  if (invalidKind === 'punctuation') {
    throw new Error(`codex_intent: tag（${cleanTag}）不能仅包含标点或符号，请从 quote 中按序抽取覆盖动作和对象的短标签。`);
  }
  if (invalidKind === 'filler') {
    throw new Error(
      `codex_intent: tag（${cleanTag}）仅包含空泛确认词或语气词，无法概括具体目的；请将 source_utterance/quote 选为最直接说出“要做什么+对什么”的原话片段，并从中按序抽取覆盖动作和对象的 tag。`,
    );
  }
  return cleanTag;
}

function cloneInheritedState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  if (typeof state.state !== 'string' || !state.state.trim()) return null;
  const counts = state.job_counts && typeof state.job_counts === 'object' && !Array.isArray(state.job_counts)
    ? {
        running: Number(state.job_counts.running) || 0,
        verifying: Number(state.job_counts.verifying) || 0,
        needs_changes: Number(state.job_counts.needs_changes) || 0,
        done: Number(state.job_counts.done) || 0,
      }
    : undefined;
  return {
    state: state.state.trim(),
    ...(typeof state.state_label === 'string' && state.state_label.trim() ? { state_label: state.state_label.trim() } : {}),
    ...(typeof state.reason === 'string' && state.reason.trim() ? { reason: state.reason.trim() } : {}),
    ...(counts ? { job_counts: counts } : {}),
    ...(typeof state.from_session_id === 'string' && state.from_session_id ? { from_session_id: state.from_session_id } : {}),
  };
}

function shortSessionTag(sessionId) {
  if (typeof sessionId !== 'string') return '';
  const trimmed = sessionId.trim();
  if (!trimmed) return '';
  const body = trimmed.startsWith('session-') ? trimmed.slice('session-'.length) : trimmed;
  return body.slice(0, 8);
}

function cloneVerbatimEntry(v) {
  if (!v || typeof v !== 'object') return null;
  const session = typeof v.session === 'string' && v.session.trim() ? v.session.trim() : '';
  return {
    u: v.u,
    ...(session ? { session } : {}),
    quote: v.quote,
    at: v.at,
  };
}

function formatVerbatimRef(v) {
  const u = typeof v?.u === 'string' && v.u.trim() ? v.u.trim() : '';
  const sess = shortSessionTag(v?.session);
  if (sess && u) return `${sess}#${u}`;
  return u || sess;
}

function cloneGeminiWrites(records) {
  return [...new Map((Array.isArray(records) ? records : [])
    .filter(record => typeof record?.id === 'string' && record.id && typeof record.session === 'string' && record.session)
    .map(({ id, session }) => [JSON.stringify([session, id]), { id, session }])).values()];
}

function cloneIntent(intent) {
  const inheritedState = cloneInheritedState(intent.inherited_state);
  const inheritedGeminiWrites = cloneGeminiWrites(intent.inherited_gemini_writes);
  return {
    id: intent.id,
    tag: intent.tag,
    verbatim: Array.isArray(intent.verbatim)
      ? intent.verbatim.map(cloneVerbatimEntry).filter(Boolean)
      : [],
    depends_on: Array.isArray(intent.depends_on) ? [...intent.depends_on] : [],
    lifecycle: intent.lifecycle === 'dropped' ? 'dropped' : 'active',
    created_at: intent.created_at,
    ...(intent.updated_at ? { updated_at: intent.updated_at } : {}),
    ...(inheritedState ? { inherited_state: inheritedState } : {}),
    ...(inheritedGeminiWrites.length ? { inherited_gemini_writes: inheritedGeminiWrites } : {}),
    ...(Array.isArray(intent.planner_decisions) ? { planner_decisions: intent.planner_decisions.map(d => ({ ...d })) } : {}),
  };
}

function normalizeSessionEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const intents = Array.isArray(entry.intents) ? entry.intents.filter((i) => i && typeof i === 'object' && typeof i.id === 'string').map(cloneIntent) : [];
  const job_links = entry.job_links && typeof entry.job_links === 'object' && !Array.isArray(entry.job_links)
    ? Object.fromEntries(Object.entries(entry.job_links).filter(([k, v]) => typeof k === 'string' && typeof v === 'string'))
    : {};
  const inherited_from = typeof entry.inherited_from === 'string' && entry.inherited_from.trim() ? entry.inherited_from.trim() : null;
  const inherited_job_ids = Array.isArray(entry.inherited_job_ids)
    ? [...new Set(entry.inherited_job_ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
    : [];
  const max_intent_num = Number.isSafeInteger(entry.max_intent_num) && entry.max_intent_num > 0 ? entry.max_intent_num : 0;
  return {
    intents,
    job_links,
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
    ...(inherited_from ? { inherited_from } : {}),
    ...(inherited_job_ids.length ? { inherited_job_ids } : {}),
    ...(max_intent_num > 0 ? { max_intent_num } : {}),
  };
}

export function createIntentStore(stateDirectory, { logger } = {}) {
  const file = stateDirectory ? path.join(stateDirectory, 'session-intents.json') : '';

  const read = () => readStoreForUpdate(file);
  const snapshot = () => {
    const raw = readJsonFile(file, null);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  };

  const write = (data) => {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, data);
  };

  const get = (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    return normalizeSessionEntry(snapshot()[sessionId]);
  };

  const resolveFromData = (data, sessionId, { aliases } = {}) => {
    if (typeof sessionId !== 'string' || !sessionId) {
      return { intents: [], job_links: {}, fromSessionId: null, updatedAt: null, inherited_from: null, inherited_job_ids: [], max_intent_num: 0 };
    }
    const chain = [sessionId, ...(aliases?.predecessors?.(sessionId) ?? [])];
    // Merge job_links from oldest to newest so newer overrides older
    const mergedLinks = {};
    let maxNum = 0;
    for (let i = chain.length - 1; i >= 0; i--) {
      const e = normalizeSessionEntry(data[chain[i]]);
      if (e?.job_links) Object.assign(mergedLinks, e.job_links);
      if (e?.max_intent_num && e.max_intent_num > maxNum) maxNum = e.max_intent_num;
      for (const item of e?.intents ?? []) {
        const n = intentNumber(item.id);
        if (n !== null && n > maxNum) maxNum = n;
      }
    }
    for (const id of chain) {
      const e = normalizeSessionEntry(data[id]);
      if (e && (e.intents.length > 0 || Object.keys(e.job_links).length > 0 || e.inherited_from)) {
        return {
          intents: e.intents,
          job_links: mergedLinks,
          fromSessionId: id,
          updatedAt: e.updatedAt,
          inherited_from: e.inherited_from ?? null,
          inherited_job_ids: e.inherited_job_ids ?? [],
          max_intent_num: maxNum,
        };
      }
    }
    return { intents: [], job_links: mergedLinks, fromSessionId: null, updatedAt: null, inherited_from: null, inherited_job_ids: [], max_intent_num: maxNum };
  };

  const resolve = (sessionId, opts = {}) => resolveFromData(opts.snapshot ?? snapshot(), sessionId, opts);

  const ensureEntry = (data, sessionId, { aliases } = {}) => {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
      throw new Error('codex_intent: 会话编号无效。');
    }
    const existing = normalizeSessionEntry(data[sessionId]);
    if (existing) {
      data[sessionId] = existing;
      return existing;
    }
    const resolved = resolveFromData(data, sessionId, { aliases });
    const entry = {
      intents: resolved.intents.map(cloneIntent),
      job_links: { ...resolved.job_links },
      updatedAt: resolved.updatedAt || new Date().toISOString(),
      ...(resolved.inherited_from ? { inherited_from: resolved.inherited_from } : {}),
      ...(resolved.inherited_job_ids?.length ? { inherited_job_ids: [...resolved.inherited_job_ids] } : {}),
      ...(resolved.max_intent_num > 0 ? { max_intent_num: resolved.max_intent_num } : {}),
    };
    data[sessionId] = entry;
    return entry;
  };

  const nextIdFor = (intents, minMaxNum = 0) => {
    let max = Number.isSafeInteger(minMaxNum) && minMaxNum > 0 ? minMaxNum : 0;
    for (const item of intents) {
      const n = intentNumber(item.id);
      if (n !== null && n > max) max = n;
    }
    return `I${max + 1}`;
  };

  const activeIntents = (sessionId, opts = {}) =>
    resolve(sessionId, opts).intents.filter((i) => i.lifecycle === 'active');

  const resolveJobIntentId = (sessionId, jobOrId, opts = {}) => {
    const jobId = typeof jobOrId === 'string' ? jobOrId : jobOrId?.job_id;
    const resolved = resolve(sessionId, opts);
    if (jobId && Object.hasOwn(resolved.job_links, jobId)) {
      return resolved.job_links[jobId];
    }
    if (jobOrId && typeof jobOrId === 'object') {
      const raw = jobOrId.context?.routing?.intent_id ?? jobOrId.context?.intent_id ?? null;
      return typeof raw === 'string' && raw.trim() ? canonicalIntentId(raw) ?? raw.trim() : null;
    }
    return null;
  };

  const open = (sessionId, { utterance, quote, tag, depends_on = [] } = {}, opts = {}) => {
    const validQuote = validateQuoteAgainstUtterance(utterance, quote);
    const validTag = validateIntentTag(tag, validQuote);
    const data = read();
    const entry = ensureEntry(data, sessionId, opts);

    if (!Array.isArray(depends_on)) {
      throw new Error('codex_intent: depends_on 必须是目的 ID 数组。');
    }
    const deps = [];
    for (const rawDep of depends_on) {
      const depId = canonicalIntentId(rawDep);
      if (!depId || !entry.intents.some((i) => i.id === depId)) {
        const available = entry.intents.map((i) => `${i.id}(${i.tag})`).join('、') || '无';
        throw new Error(`codex_intent: depends_on 包含不存在的目的 ${JSON.stringify(rawDep)}。当前目的：${available}`);
      }
      if (!deps.includes(depId)) deps.push(depId);
    }

    const now = new Date().toISOString();
    const intent = {
      id: nextIdFor(entry.intents, entry.max_intent_num),
      tag: validTag,
      verbatim: [{ u: utterance.u, quote: validQuote, at: utterance.at }],
      depends_on: deps,
      lifecycle: 'active',
      created_at: now,
      updated_at: now,
    };
    entry.intents.push(intent);
    const num = intentNumber(intent.id) ?? 0;
    if (num > (entry.max_intent_num ?? 0)) entry.max_intent_num = num;
    entry.updatedAt = now;
    try {
      write(data);
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 写入 session-intents.json 失败：${error?.message ?? error}`);
      throw error;
    }
    return cloneIntent(intent);
  };

  const append = (sessionId, { intent_id, utterance, quote } = {}, opts = {}) => {
    const id = canonicalIntentId(intent_id);
    if (!id) throw new Error('codex_intent: intent_id 无效（应为 I1、I2 等）。');
    const validQuote = validateQuoteAgainstUtterance(utterance, quote);
    const data = read();
    const entry = ensureEntry(data, sessionId, opts);
    const target = entry.intents.find((i) => i.id === id);
    if (!target) {
      const available = entry.intents.map((i) => `${i.id}(${i.tag})`).join('、') || '无';
      throw new Error(`codex_intent: 找不到目的 ${id}。当前目的：${available}`);
    }
    const reopeningHistory = isInheritedHistoryIntent(target);
    if (target.lifecycle === 'dropped' && !reopeningHistory) {
      throw new Error(`codex_intent: 目的 ${id}（${target.tag}）已作废，不能追加原话。`);
    }
    if (reopeningHistory) {
      target.lifecycle = 'active';
      delete target.inherited_state;
      delete target.inherited_gemini_writes;
      // Old inherited jobs must not become live again when new user words reopen the intent.
      for (const [jid, iid] of Object.entries(entry.job_links)) {
        if (iid !== id) continue;
        delete entry.job_links[jid];
        if (entry.inherited_job_ids) entry.inherited_job_ids = entry.inherited_job_ids.filter(jobId => jobId !== jid);
      }
    }
    const now = new Date().toISOString();
    const isCrossSession = Boolean(entry.inherited_from) ||
      target.verbatim.some((v) => Boolean(v?.session && v.session !== sessionId));
    target.verbatim.push({
      u: utterance.u,
      ...(isCrossSession ? { session: sessionId } : {}),
      quote: validQuote,
      at: utterance.at,
    });
    target.updated_at = now;
    entry.updatedAt = now;
    try {
      write(data);
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 写入 session-intents.json 失败：${error?.message ?? error}`);
      throw error;
    }
    return cloneIntent(target);
  };

  const drop = (sessionId, { intent_id, utterance, quote } = {}, opts = {}) => {
    const id = canonicalIntentId(intent_id);
    if (!id) throw new Error('codex_intent: intent_id 无效（应为 I1、I2 等）。');
    const validQuote = validateQuoteAgainstUtterance(utterance, quote);
    const data = read();
    const entry = ensureEntry(data, sessionId, opts);
    const target = entry.intents.find((i) => i.id === id);
    if (!target) {
      const available = entry.intents.map((i) => `${i.id}(${i.tag})`).join('、') || '无';
      throw new Error(`codex_intent: 找不到目的 ${id}。当前目的：${available}`);
    }
    if (target.lifecycle === 'dropped') {
      throw new Error(`codex_intent: 目的 ${id}（${target.tag}）已是作废状态。`);
    }
    const now = new Date().toISOString();
    const isCrossSession = Boolean(entry.inherited_from) ||
      target.verbatim.some((v) => Boolean(v?.session && v.session !== sessionId));
    target.verbatim.push({
      u: utterance.u,
      ...(isCrossSession ? { session: sessionId } : {}),
      quote: validQuote,
      at: utterance.at,
    });
    target.lifecycle = 'dropped';
    delete target.inherited_state;
    target.updated_at = now;
    entry.updatedAt = now;
    try {
      write(data);
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 写入 session-intents.json 失败：${error?.message ?? error}`);
      throw error;
    }
    return cloneIntent(target);
  };

  const relink = (sessionId, { job_id, intent_id } = {}, opts = {}) => {
    if (typeof job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(job_id.trim())) {
      throw new Error('codex_intent: job_id 无效。');
    }
    const cleanJobId = job_id.trim();
    const id = canonicalIntentId(intent_id);
    if (!id) throw new Error('codex_intent: intent_id 无效（应为 I1、I2 等）。');
    const data = read();
    const entry = ensureEntry(data, sessionId, opts);
    const target = entry.intents.find((i) => i.id === id);
    if (!target) {
      const available = entry.intents.map((i) => `${i.id}(${i.tag})`).join('、') || '无';
      throw new Error(`codex_intent: 找不到目的 ${id}。当前目的：${available}`);
    }
    if (target.lifecycle === 'dropped') {
      throw new Error(`codex_intent: 目的 ${id}（${target.tag}）已作废，不能把任务改挂到已作废目的。`);
    }
    if (isInheritedHistoryIntent(target)) {
      throw new Error(`codex_intent: 目的 ${id}（${target.tag}）是继承的已完成或作废历史，请先用 append 补充用户原话再重开。`);
    }
    const previous = entry.job_links[cleanJobId] ?? null;
    const now = new Date().toISOString();
    entry.job_links[cleanJobId] = target.id;
    target.updated_at = now;
    entry.updatedAt = now;
    try {
      write(data);
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 写入 session-intents.json 失败：${error?.message ?? error}`);
      throw error;
    }
    return { job_id: cleanJobId, intent_id: target.id, previous_intent_id: previous, intent: cloneIntent(target) };
  };

  const decide = (sessionId, { intent_id, decision, reason, ...context } = {}, opts = {}) => {
    if (typeof decision !== 'string' || !decision.trim() || typeof reason !== 'string' || !reason.trim()) {
      throw new Error('codex_intent: 规划端决定必须填写 decision 和理由 reason。');
    }
    const data = read();
    const entry = ensureEntry(data, sessionId, opts);
    const target = entry.intents.find(i => i.id === canonicalIntentId(intent_id));
    if (!target || target.lifecycle === 'dropped') throw new Error('codex_intent: 找不到可决定的目的。');
    const record = { ...context, decision: decision.trim(), reason: reason.trim(), session: sessionId, at: new Date().toISOString() };
    (target.planner_decisions ??= []).push(record);
    target.updated_at = entry.updatedAt = record.at;
    write(data);
    return record;
  };

  const inherit = (fromId, toId, {
    aliases,
    statesById = null,
    snapshotById = null,
    inheritedJobIds = null,
    inheritedJobLinks = null,
    mode = 'handover',
  } = {}) => {
    if (!fromId || !toId || fromId === toId) return null;
    if (!SESSION_ID_RE.test(toId)) return null;
    const data = read();
    const existing = normalizeSessionEntry(data[toId]);
    if (existing && (existing.intents.length > 0 || Object.keys(existing.job_links).length > 0 || existing.inherited_from)) {
      return existing;
    }
    const source = resolveFromData(data, fromId, { aliases });
    if (!source.intents.length && !Object.keys(source.job_links).length) return null;

    const stateOf = (id) => {
      if (statesById instanceof Map) return statesById.get(id);
      if (statesById && typeof statesById === 'object') return statesById[id];
      const snap = snapshotById instanceof Map ? snapshotById.get(id) : snapshotById?.[id];
      return snap?.state;
    };
    const snapOf = (id) => (snapshotById instanceof Map ? snapshotById.get(id) : snapshotById?.[id]) ?? null;

    // Preserve the complete ledger, including terminal history and original numbering.
    const kept = source.intents;
    let maxNum = source.max_intent_num ?? 0;
    for (const item of kept) maxNum = Math.max(maxNum, intentNumber(item.id) ?? 0);
    const clonedIntents = kept.map((item) => {
      const cloned = cloneIntent(item);
      cloned.verbatim = cloned.verbatim.map((v) => ({ ...v, session: v.session || fromId }));
      const snap = snapOf(item.id);
      if (mode === 'derive') {
        const geminiWrites = cloneGeminiWrites(snap?.gemini_writes ?? cloned.inherited_gemini_writes);
        if (geminiWrites.length) cloned.inherited_gemini_writes = geminiWrites;
      }
      const state = stateOf(item.id) ?? (item.lifecycle === 'dropped' ? 'dropped' : item.inherited_state?.state);
      if (state) {
        cloned.inherited_state = cloneInheritedState({
          ...cloned.inherited_state, ...snap, state, from_session_id: fromId,
        });
      }
      return cloned;
    });

    const liveIds = new Set(clonedIntents.filter(i => !isInheritedHistoryIntent(i)).map(i => i.id));
    const mergedJobLinks = Object.fromEntries(Object.entries(source.job_links).filter(([, iid]) => liveIds.has(iid)));
    if (inheritedJobLinks && typeof inheritedJobLinks === 'object') {
      for (const [jid, iid] of Object.entries(inheritedJobLinks)) {
        if (typeof jid === 'string' && jid && typeof iid === 'string' && liveIds.has(iid)) {
          mergedJobLinks[jid] = iid;
        }
      }
    }
    const carryJobIds = (Array.isArray(inheritedJobIds)
      ? [...new Set(inheritedJobIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
      : (Array.isArray(source.inherited_job_ids) ? [...source.inherited_job_ids] : []))
      .filter(jid => liveIds.has(mergedJobLinks[jid]));

    const next = {
      intents: clonedIntents,
      job_links: mergedJobLinks,
      updatedAt: new Date().toISOString(),
      inherited_from: fromId,
      ...(carryJobIds.length ? { inherited_job_ids: carryJobIds } : {}),
      ...(maxNum > 0 ? { max_intent_num: maxNum } : {}),
    };
    data[toId] = next;
    try {
      write(data);
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 继承 session-intents.json 失败：${error?.message ?? error}`);
      throw error;
    }
    return next;
  };

  return {
    file,
    all: snapshot,
    get,
    resolve,
    activeIntents,
    resolveJobIntentId,
    open,
    append,
    drop,
    relink,
    decide,
    inherit,
  };
}

export function autoResolveConflictKey(kind, files, { sourceJobId = null } = {}) {
  const k = typeof kind === 'string' && kind.trim() ? kind.trim() : 'intent_to_main';
  const cleaned = [...new Set(
    (Array.isArray(files) ? files : [])
      .map((f) => String(f ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, ''))
      .filter(Boolean)
      .map((f) => (process.platform === 'win32' ? f.toLowerCase() : f)),
  )].sort();
  const filesPart = cleaned.length ? cleaned.join('|') : '__unknown__';
  if (k === 'job_to_intent' && typeof sourceJobId === 'string' && sourceJobId.trim()) {
    return `${k}::${sourceJobId.trim()}::${filesPart}`;
  }
  return `${k}::${filesPart}`;
}

export function createAutoResolveStore(stateDirectory, { logger } = {}) {
  const file = stateDirectory ? path.join(stateDirectory, 'intent-autoresolve.json') : '';

  const read = () => readStoreForUpdate(file, { version: 1, entries: {}, closed_contradiction_jobs: {} });
  const snapshot = () => {
    const raw = readJsonFile(file, null);
    if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)) {
      const closed = raw.closed_contradiction_jobs && typeof raw.closed_contradiction_jobs === 'object' && !Array.isArray(raw.closed_contradiction_jobs)
        ? raw.closed_contradiction_jobs
        : {};
      return { version: 1, entries: raw.entries, closed_contradiction_jobs: closed };
    }
    return { version: 1, entries: {}, closed_contradiction_jobs: {} };
  };

  const write = (data) => {
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeJsonAtomic(file, data);
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 写入 intent-autoresolve.json 失败：${error?.message ?? error}`);
    }
  };

  const entryKey = (repo, convBranch, intentId) => {
    const rk = normPathKey(repo);
    const cb = String(convBranch ?? '').trim();
    const cid = canonicalIntentId(intentId) || String(intentId ?? '').trim().toUpperCase();
    if (!rk || !cb || !cid) return '';
    return `${rk}::${cb}::${cid}`;
  };

  const get = (repo, convBranch, intentId) => {
    const key = entryKey(repo, convBranch, intentId);
    if (!key) return null;
    const entry = snapshot().entries[key];
    return entry && typeof entry === 'object' ? entry : null;
  };

  const getConflict = (repo, convBranch, intentId, conflictKey) => {
    const entry = get(repo, convBranch, intentId);
    if (!entry?.conflicts || !conflictKey) return null;
    const rec = entry.conflicts[conflictKey];
    return rec && typeof rec === 'object' ? rec : null;
  };

  const findActiveForIntent = (repo, convBranch, intentId) => {
    const entry = get(repo, convBranch, intentId);
    if (!entry?.conflicts) return null;
    if (entry.active_conflict_key && entry.conflicts[entry.active_conflict_key]?.active_job_id) {
      return entry.conflicts[entry.active_conflict_key];
    }
    for (const rec of Object.values(entry.conflicts)) {
      if (rec && typeof rec === 'object' && rec.active_job_id) return rec;
    }
    return null;
  };

  const getForSession = (sessionIds, intentId) => {
    const cid = canonicalIntentId(intentId);
    if (!cid) return [];
    const idSet = new Set(Array.isArray(sessionIds) ? sessionIds.filter(Boolean) : (sessionIds ? [sessionIds] : []));
    const allEntries = Object.values(snapshot().entries);
    return allEntries.filter((entry) =>
      entry &&
      typeof entry === 'object' &&
      canonicalIntentId(entry.intent_id) === cid &&
      (!idSet.size || !entry.session_id || idSet.has(entry.session_id)));
  };

  const computeTotalAttempts = (entry) => {
    if (!entry || typeof entry !== 'object') return 0;
    if (Number.isInteger(entry.total_attempts) && entry.total_attempts >= 0) return entry.total_attempts;
    let sum = 0;
    if (entry.conflicts && typeof entry.conflicts === 'object') {
      for (const rec of Object.values(entry.conflicts)) {
        if (rec && Number.isInteger(rec.attempts) && rec.attempts > 0) sum += rec.attempts;
      }
    }
    return sum;
  };

  const getTotalAttempts = (repo, convBranch, intentId) => computeTotalAttempts(get(repo, convBranch, intentId));

  const beginAttempt = ({
    sessionId, repo, convBranch, intentId, intentBranch, kind = 'intent_to_main',
    files = [], targetBranch = '', sourceJobId = null, sourceSlotId = null, sourceCommit = null,
    initialBase = null, jobId, conflictKey: explicitKey = null, counterpartIntentIds = null, plannerDecision = null,
  }) => {
    const cid = canonicalIntentId(intentId);
    const key = entryKey(repo, convBranch, cid);
    if (!key || !jobId) return null;
    const data = read();
    const now = new Date().toISOString();
    const existing = data.entries[key] && typeof data.entries[key] === 'object'
      ? data.entries[key]
      : {
        key,
        session_id: sessionId || null,
        repo,
        conv_branch: convBranch,
        intent_id: cid,
        intent_branch: intentBranch || null,
        total_attempts: 0,
        conflicts: {},
        active_conflict_key: null,
        updated_at: now,
      };
    if (!existing.conflicts || typeof existing.conflicts !== 'object') existing.conflicts = {};
    const cKey = explicitKey || autoResolveConflictKey(kind, files, { sourceJobId });
    const prev = existing.conflicts[cKey] && typeof existing.conflicts[cKey] === 'object' ? existing.conflicts[cKey] : null;
    const cleanFiles = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim()))];
    const cleanCounterparts = Array.isArray(counterpartIntentIds)
      ? [...new Set(counterpartIntentIds.map((id) => canonicalIntentId(id)).filter(Boolean))]
      : (Array.isArray(prev?.counterpart_intent_ids) ? prev.counterpart_intent_ids : []);
    const prevJobIds = Array.isArray(prev?.job_ids) ? prev.job_ids : [];
    const attempts = (Number.isInteger(prev?.attempts) ? prev.attempts : 0) + 1;
    const totalAttempts = computeTotalAttempts(existing) + 1;
    const normInitialBase = typeof initialBase === 'string' && initialBase.trim() ? initialBase.trim() : null;
    const record = {
      conflict_key: cKey,
      kind,
      files: cleanFiles.length ? cleanFiles : (prev?.files ?? []),
      target_branch: targetBranch || prev?.target_branch || '',
      source_job_id: sourceJobId ?? prev?.source_job_id ?? null,
      source_slot_id: sourceSlotId ?? prev?.source_slot_id ?? null,
      source_commit: sourceCommit ?? prev?.source_commit ?? null,
      initial_base: prev?.initial_base ?? normInitialBase ?? null,
      counterpart_intent_ids: cleanCounterparts,
      attempts,
      active_attempt: attempts,
      active_job_id: jobId,
      status: 'resolving',
      planner_decision: plannerDecision ?? prev?.planner_decision ?? null,
      last_failure: prev?.last_failure ?? '',
      job_ids: prevJobIds.includes(jobId) ? prevJobIds : [...prevJobIds, jobId],
      notified_at: prev?.notified_at ?? null,
      contradiction_quote_snapshot: null,
      updated_at: now,
    };
    existing.session_id = sessionId || existing.session_id || null;
    existing.intent_branch = intentBranch || existing.intent_branch || null;
    existing.total_attempts = totalAttempts;
    existing.conflicts[cKey] = record;
    existing.active_conflict_key = cKey;
    existing.updated_at = now;
    data.entries[key] = existing;
    write(data);
    return record;
  };

  const markAttemptFailed = ({
    repo, convBranch, intentId, conflictKey, jobId = null, failureReason = '',
    maxAttempts = AUTO_RESOLVE_MAX_ATTEMPTS, maxIntentAttempts = AUTO_RESOLVE_INTENT_MAX_ATTEMPTS,
  }) => {
    const cid = canonicalIntentId(intentId);
    const key = entryKey(repo, convBranch, cid);
    if (!key) return null;
    const data = read();
    const entry = data.entries[key];
    if (!entry?.conflicts) return null;
    let cKey = conflictKey;
    if (!cKey && jobId) {
      cKey = Object.keys(entry.conflicts).find((k) => {
        const r = entry.conflicts[k];
        return r && (r.active_job_id === jobId || (Array.isArray(r.job_ids) && r.job_ids.includes(jobId)));
      });
    }
    if (!cKey || !entry.conflicts[cKey]) return null;
    const rec = entry.conflicts[cKey];
    // 过期事件保护：传入的 jobId 与当前 active_job_id 不一致时，视为迟到/重复事件，原样返回，不改任何字段。
    if (jobId && rec.active_job_id !== jobId) {
      return rec;
    }
    const now = new Date().toISOString();
    const attempts = Number.isInteger(rec.attempts) ? rec.attempts : 0;
    const totalAttempts = computeTotalAttempts(entry);
    const exhausted = attempts >= maxAttempts || totalAttempts >= maxIntentAttempts;
    const next = {
      ...rec,
      active_job_id: null,
      status: exhausted ? 'exhausted' : 'failed',
      last_failure: typeof failureReason === 'string' && failureReason.trim() ? failureReason.trim() : (rec.last_failure || ''),
      updated_at: now,
    };
    entry.conflicts[cKey] = next;
    if (entry.active_conflict_key === cKey) {
      const otherActive = Object.values(entry.conflicts).find((r) => r && r.conflict_key !== cKey && r.active_job_id);
      entry.active_conflict_key = otherActive ? otherActive.conflict_key : null;
    }
    entry.updated_at = now;
    write(data);
    return next;
  };

  const markExhausted = ({
    sessionId, repo, convBranch, intentId, intentBranch, kind = 'intent_to_main',
    files = [], targetBranch = '', failureReason = '', sourceJobId = null, sourceSlotId = null,
    conflictKey: explicitKey = null, totalExhausted = false,
  }) => {
    const cid = canonicalIntentId(intentId);
    const key = entryKey(repo, convBranch, cid);
    if (!key) return null;
    const data = read();
    const now = new Date().toISOString();
    const existing = data.entries[key] && typeof data.entries[key] === 'object'
      ? data.entries[key]
      : {
        key,
        session_id: sessionId || null,
        repo,
        conv_branch: convBranch,
        intent_id: cid,
        intent_branch: intentBranch || null,
        total_attempts: 0,
        conflicts: {},
        active_conflict_key: null,
        updated_at: now,
      };
    if (!existing.conflicts || typeof existing.conflicts !== 'object') existing.conflicts = {};
    const cKey = explicitKey || autoResolveConflictKey(kind, files, { sourceJobId });
    const prev = existing.conflicts[cKey] && typeof existing.conflicts[cKey] === 'object' ? existing.conflicts[cKey] : null;
    const cleanFiles = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim()))];
    const existingTotal = computeTotalAttempts(existing);
    const next = {
      conflict_key: cKey,
      kind,
      files: cleanFiles.length ? cleanFiles : (prev?.files ?? []),
      target_branch: targetBranch || prev?.target_branch || '',
      source_job_id: sourceJobId ?? prev?.source_job_id ?? null,
      source_slot_id: sourceSlotId ?? prev?.source_slot_id ?? null,
      source_commit: prev?.source_commit ?? null,
      initial_base: prev?.initial_base ?? null,
      attempts: totalExhausted
        ? (Number.isInteger(prev?.attempts) ? prev.attempts : 0)
        : Math.max(AUTO_RESOLVE_MAX_ATTEMPTS, Number.isInteger(prev?.attempts) ? prev.attempts : 0),
      active_attempt: Number.isInteger(prev?.active_attempt) ? prev.active_attempt : (totalExhausted ? existingTotal : AUTO_RESOLVE_MAX_ATTEMPTS),
      active_job_id: null,
      status: 'exhausted',
      last_failure: typeof failureReason === 'string' && failureReason.trim() ? failureReason.trim() : (prev?.last_failure || '自动解冲突连续 2 次失败'),
      job_ids: Array.isArray(prev?.job_ids) ? prev.job_ids : [],
      notified_at: prev?.notified_at ?? null,
      updated_at: now,
    };
    existing.session_id = sessionId || existing.session_id || null;
    existing.intent_branch = intentBranch || existing.intent_branch || null;
    existing.total_attempts = totalExhausted ? Math.max(AUTO_RESOLVE_INTENT_MAX_ATTEMPTS, existingTotal) : existingTotal;
    existing.conflicts[cKey] = next;
    if (existing.active_conflict_key === cKey) existing.active_conflict_key = null;
    existing.updated_at = now;
    data.entries[key] = existing;
    write(data);
    return next;
  };

  const markNotified = ({ repo, convBranch, intentId, conflictKey }) => {
    const cid = canonicalIntentId(intentId);
    const key = entryKey(repo, convBranch, cid);
    if (!key || !conflictKey) return null;
    const data = read();
    const rec = data.entries[key]?.conflicts?.[conflictKey];
    if (!rec) return null;
    rec.notified_at = new Date().toISOString();
    data.entries[key].updated_at = rec.notified_at;
    write(data);
    return rec;
  };

  const clearActiveJob = ({ repo, convBranch, intentId, jobId }) => {
    const cid = canonicalIntentId(intentId);
    const key = entryKey(repo, convBranch, cid);
    if (!key) return false;
    const data = read();
    const entry = data.entries[key];
    if (!entry?.conflicts) return false;
    let changed = false;
    for (const rec of Object.values(entry.conflicts)) {
      if (!rec || typeof rec !== 'object') continue;
      if (rec.active_job_id && (!jobId || rec.active_job_id === jobId)) {
        rec.active_job_id = null;
        if (rec.status === 'resolving') rec.status = 'completed';
        rec.updated_at = new Date().toISOString();
        if (entry.active_conflict_key === rec.conflict_key) entry.active_conflict_key = null;
        changed = true;
      }
    }
    if (changed) {
      entry.updated_at = new Date().toISOString();
      write(data);
    }
    return changed;
  };

  const clearIntent = (repo, convBranch, intentId) => {
    const cid = canonicalIntentId(intentId);
    if (!repo || !cid) return false;
    const data = read();
    let changed = false;
    if (convBranch) {
      const key = entryKey(repo, convBranch, cid);
      if (key && Object.hasOwn(data.entries, key)) {
        delete data.entries[key];
        changed = true;
      }
    } else {
      const rk = normPathKey(repo);
      for (const [k, entry] of Object.entries(data.entries)) {
        if (entry && normPathKey(entry.repo) === rk && canonicalIntentId(entry.intent_id) === cid) {
          delete data.entries[k];
          changed = true;
        }
      }
    }
    if (changed) write(data);
    return changed;
  };

  const markContradictory = ({
    sessionId, repo, convBranch, intentId, intentBranch, kind = 'intent_to_main',
    files = [], targetBranch = '', failureReason = '', sourceJobId = null, sourceSlotId = null,
    sourceCommit = null, conflictKey: explicitKey = null, jobId = null, quoteSnapshot = null, ownerDecisions = 'owner',
  }) => {
    const cid = canonicalIntentId(intentId);
    const key = entryKey(repo, convBranch, cid);
    if (!key) return null;
    const data = read();
    const now = new Date().toISOString();
    const existing = data.entries[key] && typeof data.entries[key] === 'object'
      ? data.entries[key]
      : {
        key,
        session_id: sessionId || null,
        repo,
        conv_branch: convBranch,
        intent_id: cid,
        intent_branch: intentBranch || null,
        total_attempts: 0,
        conflicts: {},
        active_conflict_key: null,
        updated_at: now,
      };
    if (!existing.conflicts || typeof existing.conflicts !== 'object') existing.conflicts = {};
    let cKey = explicitKey;
    if (!cKey && jobId) {
      cKey = Object.keys(existing.conflicts).find((k) => {
        const r = existing.conflicts[k];
        return r && (r.active_job_id === jobId || (Array.isArray(r.job_ids) && r.job_ids.includes(jobId)));
      });
    }
    cKey = cKey || autoResolveConflictKey(kind, files, { sourceJobId });
    const prev = existing.conflicts[cKey] && typeof existing.conflicts[cKey] === 'object' ? existing.conflicts[cKey] : null;
    if (jobId && prev?.active_job_id && prev.active_job_id !== jobId) {
      return prev;
    }
    const cleanFiles = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim()))];
    const prevJobIds = Array.isArray(prev?.job_ids) ? prev.job_ids : [];
    const effectiveKind = prev?.kind || kind;
    const defaultContradictionReason = effectiveKind === 'job_to_intent'
      ? MERGE_REASON_LABELS.auto_resolve_contradictory_jobs
      : MERGE_REASON_LABELS.auto_resolve_contradictory_intents;
    const next = {
      conflict_key: cKey,
      kind: effectiveKind,
      files: cleanFiles.length ? cleanFiles : (prev?.files ?? []),
      target_branch: targetBranch || prev?.target_branch || '',
      source_job_id: sourceJobId ?? prev?.source_job_id ?? null,
      source_slot_id: sourceSlotId ?? prev?.source_slot_id ?? null,
      source_commit: sourceCommit ?? prev?.source_commit ?? null,
      initial_base: prev?.initial_base ?? null,
      counterpart_intent_ids: Array.isArray(prev?.counterpart_intent_ids) ? prev.counterpart_intent_ids : [],
      attempts: Number.isInteger(prev?.attempts) ? prev.attempts : (jobId ? 1 : 0),
      active_attempt: Number.isInteger(prev?.active_attempt) ? prev.active_attempt : (jobId ? 1 : 0),
      active_job_id: null,
      status: 'contradictory',
      decision_owner: ownerDecisions,
      last_failure: typeof failureReason === 'string' && failureReason.trim()
        ? failureReason.trim()
        : (prev?.last_failure || defaultContradictionReason),
      job_ids: jobId && !prevJobIds.includes(jobId) ? [...prevJobIds, jobId] : prevJobIds,
      notified_at: prev?.notified_at ?? null,
      contradiction_quote_snapshot: quoteSnapshot ?? prev?.contradiction_quote_snapshot ?? null,
      updated_at: now,
    };
    existing.session_id = sessionId || existing.session_id || null;
    existing.intent_branch = intentBranch || existing.intent_branch || null;
    existing.conflicts[cKey] = next;
    if (existing.active_conflict_key === cKey) {
      const otherActive = Object.values(existing.conflicts).find((r) => r && r.conflict_key !== cKey && r.active_job_id);
      existing.active_conflict_key = otherActive ? otherActive.conflict_key : null;
    }
    existing.updated_at = now;
    data.entries[key] = existing;
    if (jobId) {
      data.closed_contradiction_jobs[jobId] = {
        intent_id: cid,
        repo,
        conv_branch: convBranch,
        detail: next.last_failure,
        at: now,
      };
    }
    write(data);
    return next;
  };

  const markClosedContradictionJob = (jobId, { intentId = null, repo = null, convBranch = null, detail = '' } = {}) => {
    if (typeof jobId !== 'string' || !jobId.trim()) return false;
    const cleanId = jobId.trim();
    const data = read();
    const now = new Date().toISOString();
    data.closed_contradiction_jobs[cleanId] = {
      intent_id: canonicalIntentId(intentId) || null,
      repo: repo || null,
      conv_branch: convBranch || null,
      detail: typeof detail === 'string' ? detail.trim() : '',
      at: now,
    };
    write(data);
    return true;
  };

  const getClosedContradictionJobIds = () => {
    const data = snapshot();
    return new Set(Object.keys(data.closed_contradiction_jobs || {}));
  };

  const resetContradiction = ({ repo, convBranch, intentId, conflictKey = null, plannerDecision = null }) => {
    const cid = canonicalIntentId(intentId);
    const key = entryKey(repo, convBranch, cid);
    if (!key) return false;
    const data = read();
    const entry = data.entries[key];
    if (!entry?.conflicts) return false;
    const now = new Date().toISOString();
    let changed = false;
    let removedAttempts = 0;
    for (const [cKey, rec] of Object.entries(entry.conflicts)) {
      if (!rec || typeof rec !== 'object') continue;
      if (conflictKey && cKey !== conflictKey) continue;
      if (rec.status !== 'contradictory') continue;
      const prevAttempts = Number.isInteger(rec.attempts) && rec.attempts > 0 ? rec.attempts : 0;
      removedAttempts += prevAttempts;
      entry.conflicts[cKey] = {
        ...rec,
        attempts: 0,
        active_attempt: 0,
        active_job_id: null,
        status: 'reset',
        planner_decision: plannerDecision,
        last_failure: '',
        notified_at: null,
        contradiction_quote_snapshot: null,
        updated_at: now,
      };
      if (entry.active_conflict_key === cKey) entry.active_conflict_key = null;
      changed = true;
    }
    if (changed) {
      entry.total_attempts = Math.max(0, computeTotalAttempts(entry) - removedAttempts);
      entry.updated_at = now;
      write(data);
    }
    return changed;
  };

  const findContradictoryForSession = (sessionIds) => {
    const idSet = new Set(Array.isArray(sessionIds) ? sessionIds.filter(Boolean) : (sessionIds ? [sessionIds] : []));
    const results = [];
    for (const entry of Object.values(snapshot().entries || {})) {
      if (!entry || typeof entry !== 'object' || !entry.conflicts) continue;
      if (idSet.size && entry.session_id && !idSet.has(entry.session_id)) continue;
      for (const rec of Object.values(entry.conflicts)) {
        if (rec && typeof rec === 'object' && rec.status === 'contradictory') {
          results.push({ entry, conflict: rec });
        }
      }
    }
    return results;
  };

  return {
    file,
    all: snapshot,
    get,
    getConflict,
    getTotalAttempts,
    findActiveForIntent,
    getForSession,
    beginAttempt,
    markAttemptFailed,
    markExhausted,
    markContradictory,
    markClosedContradictionJob,
    getClosedContradictionJobIds,
    resetContradiction,
    findContradictoryForSession,
    markNotified,
    clearActiveJob,
    clearIntent,
  };
}

function parentJobIdOf(job) {
  return job?.context?.routing?.planner_parent_job_id
    ?? job?.context?.planner_parent_job_id
    ?? job?.parent_job_id
    ?? job?.context?.continuation?.parent_job_id
    ?? job?.context?.fallback_of
    ?? job?.context?.routing?.supersedes_job_id
    ?? job?.context?.supersedes_job_id
    ?? null;
}

function jobExecStatus(job) {
  return job?.execution_status ?? job?.status ?? 'unknown';
}

function jobTimestampMs(job) {
  for (const field of ['updated_at', 'finished_at', 'started_at']) {
    const v = job?.[field];
    if (Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
    if (typeof v === 'string' && v.trim()) {
      const parsed = Date.parse(v);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function jobStartOrder(job, index) {
  const s = job?.started_at;
  if (Number.isFinite(s)) return s;
  if (typeof s === 'string') {
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return index;
}

function isInformationalMergeIssue(issue) {
  if (!issue || typeof issue !== 'object') return false;
  return issue.status === 'info' || issue.reason === 'main_checkout_dirty_content_changed';
}

function isNonBlockingMergeWarning(issue) {
  if (!issue || typeof issue !== 'object') return false;
  if (isInformationalMergeIssue(issue)) return false;
  return issue.status === 'warning' || issue.reason === 'main_checkout_touched';
}

function isExemptMergeIssue(issue) {
  if (!issue || typeof issue !== 'object') return true;
  if (issue.exempt === true) return true;
  if (issue.status === 'ok' || issue.status === 'idle' || isInformationalMergeIssue(issue)) return true;
  if (issue.status === 'retained' && ['ignored_clash', 'merged_conflict'].includes(issue.reason)) return true;
  if (isNonBlockingMergeWarning(issue)) return true;
  return false;
}

function isUserOnlyMergeIssue(issue) {
  if (!issue || typeof issue !== 'object') return false;
  if (issue.userOnly === true) return true;
  if (typeof issue.reason === 'string' && USER_ONLY_MERGE_REASONS.has(issue.reason)) return true;
  return false;
}

/**
 * Build chronological execution jobs and continuation / fallback lineages.
 * Shared by computeIntentState and mergeIntentGate so both use the exact same superseding logic.
 */
export function buildExecJobLineages(jobs) {
  const execJobsRaw = (Array.isArray(jobs) ? jobs : []).filter(
    (j) => j && typeof j === 'object' && !j.context?.verification_of,
  );
  const execJobs = execJobsRaw
    .map((job, idx) => ({ job, order: jobStartOrder(job, idx), idx }))
    .sort((a, b) => (a.order - b.order) || (a.idx - b.idx))
    .map((x) => x.job);

  const byId = new Map();
  for (const job of execJobs) {
    if (job.job_id) byId.set(job.job_id, job);
  }
  const childrenOf = new Map();
  for (const job of execJobs) {
    const pid = parentJobIdOf(job);
    if (pid && byId.has(pid) && pid !== job.job_id) {
      if (!childrenOf.has(pid)) childrenOf.set(pid, []);
      childrenOf.get(pid).push(job);
    }
  }

  const lineages = [];
  const visited = new Set();
  const collectLineage = (root) => {
    const chain = [];
    const queue = [root];
    while (queue.length) {
      const cur = queue.shift();
      if (visited.has(cur)) continue;
      visited.add(cur);
      chain.push(cur);
      for (const ch of childrenOf.get(cur.job_id) ?? []) {
        if (!visited.has(ch)) queue.push(ch);
      }
    }
    return chain;
  };
  for (const job of execJobs) {
    const pid = parentJobIdOf(job);
    if (!pid || !byId.has(pid) || pid === job.job_id) {
      lineages.push(collectLineage(job));
    }
  }
  for (const job of execJobs) {
    if (!visited.has(job)) lineages.push(collectLineage(job));
  }
  return { execJobs, lineages };
}

// 旧版 runner 的 cwd 已经映射到槽位。只认同一会话内按 callId 和 job_id 配对的原始派单。
function legacyAutomaticSlot(job, ctx) {
  const log = ctx?.get?.('agents')?.get?.(job.context.owner)?.session?.log;
  if (!job.job_id || !Array.isArray(log)) return false;
  const parse = value => {
    try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return undefined; }
  };
  const calls = new Map();
  for (const event of log) {
    if (event?.type === 'tool/call' && event.data?.callId) {
      const call = event.data.name === 'tool_call' ? parse(event.data.arguments) : event.data;
      if (call?.name === 'codex_run' || call?.name === 'codex_run_batch') calls.set(event.data.callId, call);
      continue;
    }
    if (event?.type !== 'tool/result') continue;
    const message = event.data?.message;
    const call = calls.get(message?.toolCallId);
    if (!call || message.isError || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text.includes(job.job_id)) continue;
      const receipt = parse(block.text);
      const batch = call.name === 'codex_run_batch';
      if (batch && !Array.isArray(receipt?.results)) continue;
      const item = batch ? receipt.results.find(r => r?.job_id === job.job_id) : receipt;
      if (item?.job_id !== job.job_id) continue;
      const args = parse(call.arguments);
      const request = batch ? parse(args?.jobs)?.[item.index] : args;
      if (request?.write !== true) return false;
      return !Object.hasOwn(request, 'cwd') || (typeof item.retained_warning === 'string' && item.retained_warning.length > 0);
    }
  }
  return false;
}

export function isUnstartedBaselineFailure(job, ctx) {
  if (jobExecStatus(job) !== 'failed' || job.context?.write !== true || job.context.verification_of ||
      job.error_kind !== 'missing_baseline' || job.attempts !== 0 || job.report_status !== 'missing' ||
      job.worktree_commit || job.worktree_commits?.length || job.structured || job.report ||
      job.files_changed_total || job.files_changed?.length || job.product_paths?.length) return false;
  const route = job.context.routing ?? job.context;
  if (!route.worktree_job_id) return false;
  if (route.worktree_selection === undefined) return legacyAutomaticSlot(job, ctx);
  return route.worktree_selection === 'auto' || route.worktree_selection === 'auto_switch';
}

/**
 * Returns failed write jobs that have not been superseded by a subsequent successful passing write continuation.
 */
const isDirectDelivered = (j) => j?.error_kind === 'model_refused' &&
  j?.verification_status === 'accepted_deviations' &&
  j?.verification?.planner_resolution?.outcome === 'direct_delivered';

export function findUnsupersededFailedWriteJobs(jobs, { closedContradictionJobIds = null, ctx } = {}) {
  const closedSet = closedContradictionJobIds instanceof Set
    ? closedContradictionJobIds
    : new Set(Array.isArray(closedContradictionJobIds) ? closedContradictionJobIds : []);
  const filteredJobs = closedSet.size > 0 && Array.isArray(jobs)
    ? jobs.filter((j) => !j?.job_id || !closedSet.has(j.job_id))
    : jobs;
  const { lineages } = buildExecJobLineages(filteredJobs);
  const failed = [];
  for (const chain of lineages) {
    const nonCancelled = chain.filter(j => jobExecStatus(j) !== 'cancelled' && !isUnstartedBaselineFailure(j, ctx));
    if (nonCancelled.length === 0) continue;
    const tip = nonCancelled[nonCancelled.length - 1];
    const tipStatus = jobExecStatus(tip);
    const tipVer = tip.verification_status;
    if (((tipStatus === 'completed' && PASSING_VERIFICATION.has(tipVer)) || isDirectDelivered(tip)) && tip.context?.write === true) {
      continue;
    }
    if (tipStatus === 'failed' && tip.context?.write === true) {
      failed.push(tip);
      continue;
    }
    const lastFailedWriteIdx = nonCancelled.reduce(
      (last, j, idx) => (j.context?.write === true && jobExecStatus(j) === 'failed' && !isDirectDelivered(j) ? idx : last),
      -1,
    );
    if (lastFailedWriteIdx >= 0) {
      const hasLaterPassingWrite = nonCancelled.slice(lastFailedWriteIdx + 1).some(
        (j) => j.context?.write === true && ((jobExecStatus(j) === 'completed' && PASSING_VERIFICATION.has(j.verification_status)) || isDirectDelivered(j)),
      );
      if (!hasLaterPassingWrite) {
        failed.push(nonCancelled[lastFailedWriteIdx]);
      }
    }
  }
  return failed;
}

export function isInheritedHistoryIntent(intent) {
  return ['done', 'dropped'].includes(intent?.inherited_state?.state);
}

/**
 * Pure state machine: derives intent state strictly from jobs, dependencies, merge facts and user questions.
 * Priority:
 *   dropped(作废) > waiting_user(等你) > blocked(受阻) > reworking(返工中) >
 *   running(执行中) > verifying(核验中) > queued(排队) > ready_to_merge(待合并) > done(完成)
 */
export function computeIntentState(intent, facts = {}) {
  if (isInheritedHistoryIntent(intent)) {
    const inherited = intent.inherited_state;
    const state = intent.lifecycle === 'dropped' ? 'dropped' : inherited.state;
    return {
      state,
      state_label: INTENT_STATE_LABELS[state],
      ...(inherited.reason ? { reason: inherited.reason } : {}),
      job_counts: inherited.job_counts ?? { running: 0, verifying: 0, needs_changes: 0, done: 0 },
    };
  }
  const closedContradictionSet = facts.closedContradictionJobIds instanceof Set
    ? facts.closedContradictionJobIds
    : new Set(Array.isArray(facts.closedContradictionJobIds) ? facts.closedContradictionJobIds : []);
  const jobs = Array.isArray(facts.jobs)
    ? facts.jobs.filter((j) => j && typeof j === 'object' && (!j.job_id || !closedContradictionSet.has(j.job_id)))
    : [];
  const verifyJobs = jobs.filter((j) => Boolean(j.context?.verification_of));
  const { execJobs, lineages } = buildExecJobLineages(jobs);
  const unstarted = new Set(execJobs.filter(job => isUnstartedBaselineFailure(job, facts.ctx)));

  let hasUnsupersededFailure = false;
  let hasUnsupersededInvalid = false;
  let hasUnsupersededCommitError = false;
  let hasUnsupersededManualReview = false;
  let hasUnsupersededNeedsChanges = false;
  let hasAwaitingUserJob = false;
  let failedTip = null;
  let commitErrorTip = null;
  let invalidTip = null;
  let manualReviewJob = null;
  let awaitingUserJob = null;
  let maxLineageNeedsChanges = 0;
  let unsupersededNeedsChangesCount = 0;
  let passedTipCount = 0;
  let activeLineageCount = 0;
  const unreviewedTips = [];
  const passedWriteTips = [];

  for (const chain of lineages) {
    const nonCancelled = chain.filter(j => jobExecStatus(j) !== 'cancelled' && !unstarted.has(j));
    if (nonCancelled.length === 0) continue;
    activeLineageCount += 1;
    const tip = nonCancelled[nonCancelled.length - 1];
    const tipStatus = jobExecStatus(tip);
    const tipVer = tip.verification_status;
    const passed = (tipStatus === 'completed' && PASSING_VERIFICATION.has(tipVer)) || isDirectDelivered(tip);

    if (passed) {
      passedTipCount += 1;
      if (tip.context?.write !== false) passedWriteTips.push(tip);
      continue;
    }

    if (tipStatus === 'failed') { hasUnsupersededFailure = true; failedTip = tip; }
    if (tip.worktree_commit_error) { hasUnsupersededCommitError = true; commitErrorTip = tip; }
    if (tip.needs_manual_review === true) { hasUnsupersededManualReview = true; manualReviewJob = tip; }
    if (tip.awaiting_user === true) { hasAwaitingUserJob = true; awaitingUserJob = tip; }
    if (tipStatus === 'completed' && tipVer === 'invalid') { hasUnsupersededInvalid = true; invalidTip = tip; }
    if (tipStatus === 'completed' && (!tipVer || tipVer === 'unreviewed')) {
      unreviewedTips.push(tip);
    }

    let lineageNc = 0;
    for (const j of nonCancelled) {
      if (j.verification_status === 'needs_changes') {
        lineageNc += 1;
      } else if (j.verification_status === 'invalid') {
        hasUnsupersededInvalid = true;
        invalidTip ??= j;
      }
      if (j.needs_manual_review === true) {
        hasUnsupersededManualReview = true;
        manualReviewJob ??= j;
      }
    }
    if (lineageNc > 0) {
      hasUnsupersededNeedsChanges = true;
      unsupersededNeedsChangesCount += lineageNc;
      if (lineageNc > maxLineageNeedsChanges) maxLineageNeedsChanges = lineageNc;
    }
  }

  // Intent-wide consecutive needs_changes check (reset whenever a subsequent job passes)
  let trailingNeedsChanges = 0;
  for (const job of execJobs) {
    if (jobExecStatus(job) === 'cancelled' || unstarted.has(job)) continue;
    if (job.verification_status === 'needs_changes') {
      trailingNeedsChanges += 1;
    } else if (PASSING_VERIFICATION.has(job.verification_status)) {
      trailingNeedsChanges = 0;
    }
  }
  const hasTwoConsecutiveNeedsChanges = maxLineageNeedsChanges >= 2 || trailingNeedsChanges >= 2;

  const runningExecCount = execJobs.filter((j) => jobExecStatus(j) === 'running').length;
  const runningVerifyJobs = verifyJobs.filter((j) => jobExecStatus(j) === 'running');
  const activelyVerifiedTargets = new Set(runningVerifyJobs.map((j) => j.context?.verification_of).filter(Boolean));
  const verifyingCount = runningVerifyJobs.length +
    unreviewedTips.filter((j) => !j.job_id || !activelyVerifiedTargets.has(j.job_id)).length;

  const job_counts = {
    running: runningExecCount,
    verifying: verifyingCount,
    needs_changes: unsupersededNeedsChangesCount,
    done: passedTipCount,
  };

  const rawMergeIssues = Array.isArray(facts.mergeIssues) ? facts.mergeIssues : [];
  const warnings = rawMergeIssues
    .filter(isNonBlockingMergeWarning)
    .map((issue) => ({
      reason: issue.reason || 'main_checkout_touched',
      message: describeMergeIssue(issue),
      ...(issue.repo ? { repo: issue.repo } : {}),
      ...(Array.isArray(issue.files) && issue.files.length ? { files: issue.files } : {}),
      ...(issue.job_id ? { job_id: issue.job_id } : {}),
    }));
  const attachWarnings = (res) => {
    if (facts.runnerComplete === false && !['unknown', 'dropped'].includes(res.state)) {
      res.state_label += '（任务列表待确认）';
    }
    return warnings.length ? { ...res, warnings } : res;
  };

  // 1. dropped (作废)
  if (intent?.lifecycle === 'dropped') {
    return attachWarnings({ state: 'dropped', state_label: INTENT_STATE_LABELS.dropped, job_counts });
  }

  const activeMergeIssues = rawMergeIssues.filter((i) => !isExemptMergeIssue(i));
  const hasUserOnlyMergeBlock = activeMergeIssues.some(isUserOnlyMergeIssue);
  const hasUnansweredQuestions = Array.isArray(facts.unansweredQuestions) && facts.unansweredQuestions.length > 0;
  const autoResolve = facts.autoResolve && typeof facts.autoResolve === 'object' ? facts.autoResolve : null;
  const plannerPending = autoResolve?.status === 'contradictory' && autoResolve.decision_owner === 'planner';
  const hasAutoResolveContradictory = autoResolve?.status === 'contradictory' && !plannerPending;
  const hasAutoResolveExhausted = autoResolve?.status === 'exhausted';
  const hasAutoResolveResolving = autoResolve?.status === 'resolving';

  // 2. waiting_user (等你)
  if (facts.waitingUser === true || hasUnansweredQuestions || hasUserOnlyMergeBlock || hasAutoResolveContradictory || hasAutoResolveExhausted || hasUnsupersededManualReview || hasAwaitingUserJob) {
    let reason = '';
    if (hasUnansweredQuestions) {
      reason = describeQuestion(facts.unansweredQuestions[0]);
    } else if (hasUserOnlyMergeBlock) {
      reason = describeMergeIssue(activeMergeIssues.find(isUserOnlyMergeIssue));
    } else if (hasAutoResolveContradictory) {
      const files = Array.isArray(autoResolve?.files) ? autoResolve.files.filter((f) => typeof f === 'string' && f.trim()) : [];
      const fileSuffix = files.length ? `（${files.slice(0, 2).join('、')}${files.length > 2 ? ` 等 ${files.length} 个` : ''}）` : '';
      const contraLabel = autoResolve?.kind === 'job_to_intent'
        ? MERGE_REASON_LABELS.auto_resolve_contradictory_jobs
        : MERGE_REASON_LABELS.auto_resolve_contradictory_intents;
      reason = shortIntentReason(`${contraLabel}${fileSuffix}`);
    } else if (hasAutoResolveExhausted) {
      const files = Array.isArray(autoResolve?.files) ? autoResolve.files.filter((f) => typeof f === 'string' && f.trim()) : [];
      const fileSuffix = files.length ? `（${files.slice(0, 2).join('、')}${files.length > 2 ? ` 等 ${files.length} 个` : ''}）` : '';
      reason = shortIntentReason(`${MERGE_REASON_LABELS.auto_resolve_exhausted}${fileSuffix}`);
    } else if (hasUnsupersededManualReview) {
      reason = (typeof manualReviewJob?.manual_review_reason === 'string' && manualReviewJob.manual_review_reason.trim())
        ? shortIntentReason(manualReviewJob.manual_review_reason)
        : (manualReviewJob?.job_id ? `任务 ${manualReviewJob.job_id} 需要你人工复核` : '需要你人工复核');
    } else if (hasAwaitingUserJob) {
      const blockerQ = Array.isArray(awaitingUserJob?.report?.blockers)
        ? awaitingUserJob.report.blockers.find((b) => b?.question || b?.message)
        : null;
      reason = (typeof awaitingUserJob?.awaiting_user_reason === 'string' && awaitingUserJob.awaiting_user_reason.trim())
        ? shortIntentReason(awaitingUserJob.awaiting_user_reason)
        : blockerQ
          ? shortIntentReason(`等你确认：${blockerQ.question || blockerQ.message}`)
          : (awaitingUserJob?.job_id ? `任务 ${awaitingUserJob.job_id} 等待你回复后继续` : '等待你回复后继续');
    } else {
      reason = (typeof facts.waitingReason === 'string' && facts.waitingReason.trim())
        ? shortIntentReason(facts.waitingReason)
        : '等待你确认或回复';
    }
    return attachWarnings({ state: 'waiting_user', state_label: INTENT_STATE_LABELS.waiting_user, reason, job_counts });
  }

  // 通过的后代不能替原拒答结案。失败仍未得到修复时保留原有的槽位和返工提示。
  if (!hasUnsupersededFailure && !runningExecCount && !verifyingCount) {
    const refusal = execJobs.find(job => job.error_kind === 'model_refused' && !PASSING_VERIFICATION.has(job.verification_status));
    if (refusal) return attachWarnings({ state: 'waiting_user', state_label: INTENT_STATE_LABELS.waiting_user,
      reason: `任务 ${refusal.job_id} 原拒答待结案，请核对补交和复核记录`, job_counts });
  }
  const hasKnownActivity = runningExecCount || verifyingCount || activeMergeIssues.length || plannerPending || hasAutoResolveResolving;
  const hasUnknownJob = jobs.some(job =>
    !['running', 'completed', 'failed', 'cancelled'].includes(jobExecStatus(job)) ||
    ['bridge_error', 'unknown_job', 'invalid_record'].includes(job.error_kind));
  if (hasUnknownJob || (facts.runnerComplete === false && !hasKnownActivity)) {
    return attachWarnings({
      state: 'unknown', state_label: INTENT_STATE_LABELS.unknown, reason: '后台任务查询结果不完整，状态待确认', job_counts,
    });
  }

  // 3. blocked (受阻)
  if (plannerPending || hasAutoResolveResolving || hasUnsupersededFailure || hasTwoConsecutiveNeedsChanges || hasUnsupersededInvalid || hasUnsupersededCommitError || activeMergeIssues.length > 0) {
    const attempt = Number(autoResolve?.attempt);
    const label = hasAutoResolveResolving
      ? (Number.isInteger(attempt) && attempt >= 1
        ? `受阻（自动解冲突第 ${attempt} 次）`
        : '受阻（自动解冲突中）')
      : INTENT_STATE_LABELS.blocked;
    let reason = '';
    if (plannerPending) {
      reason = '要求互相矛盾，等待规划端代为决定';
    } else if (hasAutoResolveResolving) {
      const files = Array.isArray(autoResolve?.files) ? autoResolve.files.filter((f) => typeof f === 'string' && f.trim()) : [];
      const fileSuffix = files.length ? `（${files.slice(0, 2).join('、')}${files.length > 2 ? ` 等 ${files.length} 个` : ''}）` : '';
      reason = shortIntentReason(
        Number.isInteger(attempt) && attempt >= 1
          ? `合并发生冲突，正在自动解冲突（第 ${attempt} 次）${fileSuffix}`
          : `合并发生冲突，正在自动解冲突${fileSuffix}`,
      );
    } else if (activeMergeIssues.length > 0) {
      reason = describeMergeIssue(activeMergeIssues[0]);
    } else if (hasUnsupersededCommitError) {
      const errText = typeof commitErrorTip?.worktree_commit_error === 'string' ? commitErrorTip.worktree_commit_error.trim() : '';
      reason = errText && /[\u3400-\u9fff]/.test(errText)
        ? shortIntentReason(`改动自动提交失败：${errText}`)
        : '任务改动自动提交失败，需检查工作区';
    } else if (hasUnsupersededInvalid) {
      reason = invalidTip?.job_id
        ? `任务 ${invalidTip.job_id} 核验判定无效，需要重新处理`
        : '核验判定报告或结果无效，需要重新处理';
    } else if (hasTwoConsecutiveNeedsChanges) {
      reason = '连续返工仍未通过核验，需要调整方案';
    } else {
      reason = describeFailedJob(failedTip);
    }
    return attachWarnings({ state: 'blocked', state_label: label, reason, job_counts });
  }

  // 4. reworking (返工中)
  if (hasUnsupersededNeedsChanges) {
    return attachWarnings({ state: 'reworking', state_label: INTENT_STATE_LABELS.reworking, job_counts });
  }

  // 5. running (执行中)
  if (runningExecCount > 0) {
    return attachWarnings({ state: 'running', state_label: INTENT_STATE_LABELS.running, job_counts });
  }

  // 6. verifying (核验中；含 #202 跳过自动核验但 verification_status 仍为 unreviewed 的写单)
  if (runningVerifyJobs.length > 0 || unreviewedTips.length > 0) {
    return attachWarnings({ state: 'verifying', state_label: INTENT_STATE_LABELS.verifying, job_counts });
  }

  // 7. queued (排队：depends_on 未完成，或还没有任何单；派生继承且尚无实时单时沿用继承状态)
  const deps = Array.isArray(intent?.depends_on) ? intent.depends_on : [];
  const depStates = facts.dependencyStates;
  const getDepState = (depId) => {
    if (!depStates) return undefined;
    if (depStates instanceof Map) return depStates.get(depId);
    if (typeof depStates === 'object') return depStates[depId];
    return undefined;
  };
  const hasUnfinishedDep = deps.some((depId) => {
    const s = getDepState(depId);
    return s !== 'done' && s !== 'dropped';
  });
  if (hasUnfinishedDep) {
    return attachWarnings({ state: 'queued', state_label: INTENT_STATE_LABELS.queued, job_counts });
  }
  if (activeLineageCount === 0) {
    const inherited = cloneInheritedState(intent?.inherited_state);
    if (inherited && Object.hasOwn(INTENT_STATE_LABELS, inherited.state) && !['dropped', 'unknown'].includes(inherited.state)) {
      return attachWarnings({
        state: inherited.state,
        state_label: INTENT_STATE_LABELS[inherited.state],
        ...(inherited.reason ? { reason: inherited.reason } : {}),
        job_counts: inherited.job_counts ?? job_counts,
      });
    }
    if (facts.pendingLegacyConv) {
      const branch = typeof facts.pendingLegacyConv === 'string'
        ? facts.pendingLegacyConv.trim()
        : (typeof facts.pendingLegacyConv?.branch === 'string' ? facts.pendingLegacyConv.branch.trim() : '');
      const reason = branch
        ? `本对话旧分支 ${branch} 还有未合并改动，合并回主线后才能从主线开目的分支`
        : '本对话旧分支还有未合并改动，合并回主线后才能从主线开目的分支';
      return attachWarnings({
        state: 'queued',
        state_label: '排队（等旧分支合并）',
        reason,
        job_counts,
      });
    }
    return attachWarnings({ state: 'queued', state_label: INTENT_STATE_LABELS.queued, job_counts });
  }

  // Determine whether write commits / intent branch are still not fully merged into main
  let hasUnmergedCommits = false;
  let hasExplicitMergeFact = false;
  if (facts.intentBranchAhead === null) {
    hasExplicitMergeFact = true;
    hasUnmergedCommits = true;
  } else if (typeof facts.intentBranchAhead === 'number') {
    hasExplicitMergeFact = true;
    if (facts.intentBranchAhead > 0) hasUnmergedCommits = true;
  }
  if (typeof facts.intentBranchMerged === 'boolean') {
    hasExplicitMergeFact = true;
    if (!facts.intentBranchMerged) hasUnmergedCommits = true;
  }
  if (typeof facts.unmergedCommits === 'number') {
    hasExplicitMergeFact = true;
    if (facts.unmergedCommits > 0) hasUnmergedCommits = true;
  }
  if (typeof facts.hasUnmergedCommits === 'boolean') {
    hasExplicitMergeFact = true;
    if (facts.hasUnmergedCommits) hasUnmergedCommits = true;
  }
  if (typeof facts.commitsInMain === 'boolean') {
    hasExplicitMergeFact = true;
    if (!facts.commitsInMain) hasUnmergedCommits = true;
  }
  if (!hasExplicitMergeFact && passedWriteTips.some((j) => j.worktree_commit && j.merged_to_main === false)) {
    hasUnmergedCommits = true;
  }

  // 8. ready_to_merge (待合并)
  if (hasUnmergedCommits) {
    return attachWarnings({ state: 'ready_to_merge', state_label: INTENT_STATE_LABELS.ready_to_merge, job_counts });
  }

  // 9. done (完成)
  return attachWarnings({ state: 'done', state_label: INTENT_STATE_LABELS.done, job_counts });
}

export function computeAllIntentStates(intents, factsByIntent = {}) {
  const list = Array.isArray(intents) ? intents : [];
  const stateMap = new Map();
  const resultMap = new Map();
  const getFacts = (id) => (factsByIntent instanceof Map ? factsByIntent.get(id) : factsByIntent?.[id]) ?? {};

  // Evaluate in dependency order (with cycle guard)
  const remaining = new Set(list.map((i) => i.id));
  const byId = new Map(list.map((i) => [i.id, i]));
  const maxPasses = list.length + 1;
  for (let pass = 0; pass < maxPasses && remaining.size > 0; pass++) {
    let progressed = false;
    for (const id of [...remaining]) {
      const intent = byId.get(id);
      const deps = Array.isArray(intent.depends_on) ? intent.depends_on : [];
      const depsReady = deps.every((d) => !remaining.has(d));
      if (!depsReady && pass < maxPasses - 1) continue;
      const computed = computeIntentState(intent, { ...getFacts(id), dependencyStates: stateMap });
      stateMap.set(id, computed.state);
      resultMap.set(id, computed);
      remaining.delete(id);
      progressed = true;
    }
    if (!progressed) break;
  }
  return resultMap;
}

export function matchQuestionsToIntents(activeQuestionBatches, intents) {
  const byIntent = new Map();
  if (!Array.isArray(activeQuestionBatches) || activeQuestionBatches.length === 0) return byIntent;
  const active = (Array.isArray(intents) ? intents : []).filter((i) => i.lifecycle === 'active');
  if (active.length === 0) return byIntent;
  const validIds = new Set(active.map((i) => i.id));
  const push = (id, q) => {
    if (!byIntent.has(id)) byIntent.set(id, []);
    byIntent.get(id).push(q);
  };

  for (const batch of activeQuestionBatches) {
    const questions = Array.isArray(batch?.questions) && batch.questions.length ? batch.questions : [batch];
    for (const q of questions) {
      if (!q || typeof q !== 'object') continue;
      let matched = false;
      const explicit = canonicalIntentId(q.intent_id ?? batch?.intent_id);
      if (explicit && validIds.has(explicit)) {
        push(explicit, q);
        matched = true;
      }
      if (!matched) {
        const text = [q.header, q.question, q.title, batch?.prompt].filter((s) => typeof s === 'string').join('\n');
        const re = /目的\s*I?([1-9]\d*)(?=$|[\s：:，,。、)\]】])/gi;
        let m;
        while ((m = re.exec(text)) !== null) {
          const cid = `I${Number.parseInt(m[1], 10)}`;
          if (validIds.has(cid)) {
            push(cid, q);
            matched = true;
          }
        }
      }
      if (!matched && active.length === 1) {
        push(active[0].id, q);
      }
    }
  }
  return byIntent;
}

export function intentBranchAheadCount(repo, baseBranch, intentBranch, cache = new Map(), signal = undefined) {
  if (!repo || !baseBranch || !intentBranch) return Promise.resolve({ exists: false, ahead: 0 });
  const key = `${normPathKey(repo)}::${baseBranch}::${intentBranch}`;
  if (cache.has(key)) return cache.get(key);
  if (!existsSync(repo)) {
    const p = Promise.resolve({ exists: false, ahead: 0 });
    cache.set(key, p);
    return p;
  }
  const p = new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.longpaths=true', '-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${intentBranch}`],
      { timeout: 5_000, windowsHide: true, signal, maxBuffer: 64 * 1024 },
      (verifyErr) => {
        if (verifyErr) {
          if (!verifyErr.killed && !verifyErr.signal && verifyErr.code === 1) return resolve({ exists: false, ahead: 0 });
          return resolve({ exists: false, ahead: null });
        }
        execFile(
          'git',
          ['-c', 'core.longpaths=true', '-C', repo, 'rev-list', '--count', `${baseBranch}..refs/heads/${intentBranch}`],
          { timeout: 5_000, windowsHide: true, signal, maxBuffer: 64 * 1024 },
          (cntErr, stdout) => {
            if (cntErr) return resolve({ exists: true, ahead: null });
            const n = Number.parseInt(String(stdout ?? '').trim(), 10);
            resolve({ exists: true, ahead: Number.isFinite(n) && n >= 0 ? n : 0 });
          },
        );
      },
    );
  });
  cache.set(key, p);
  return p;
}

export function isCommitInBranch(repo, commit, baseBranch, cache = new Map(), signal = undefined) {
  if (!repo || !commit || !baseBranch) return Promise.resolve(true);
  const key = `${normPathKey(repo)}::${commit}::${baseBranch}`;
  if (cache.has(key)) return cache.get(key);
  if (!existsSync(repo)) {
    const p = Promise.resolve(true);
    cache.set(key, p);
    return p;
  }
  const p = new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.longpaths=true', '-C', repo, 'merge-base', '--is-ancestor', commit, baseBranch],
      { timeout: 5_000, windowsHide: true, signal, maxBuffer: 64 * 1024 },
      (error) => {
        if (!error) return resolve(true);
        if (error.code === 1) return resolve(false);
        // Any git error (e.g. invalid repo/branch): fail open to avoid false stuck state
        resolve(true);
      },
    );
  });
  cache.set(key, p);
  return p;
}

function readHandoverPredecessors(sessionId, stateDirectory, aliases) {
  if (aliases && typeof aliases.predecessors === 'function') {
    try {
      const list = aliases.predecessors(sessionId);
      if (Array.isArray(list)) return list;
    } catch {}
  }
  const file = stateDirectory ? path.join(stateDirectory, 'handover.json') : '';
  const parsed = readJsonFile(file, null);
  const links = parsed?.links && typeof parsed.links === 'object' ? parsed.links : {};
  const out = [];
  const seen = new Set([sessionId]);
  let cur = sessionId;
  while (links[cur]?.from && !seen.has(links[cur].from)) {
    const prev = links[cur].from;
    seen.add(prev);
    out.push(prev);
    cur = prev;
  }
  return out;
}

export function loadActiveQuestions(sessionId, { ctx, stateDirectory, dshHome } = {}) {
  const projectionCache = ctx?.get?.('sessionProjectionCache');
  const sessionProjections = ctx?.get?.('sessionProjections');
  const header = ctx?.get?.('sessions')?.get?.(sessionId)?.header ??
    ctx?.get?.('agents')?.get?.(sessionId)?.session?.header ??
    { id: sessionId };
  if (projectionCache && typeof projectionCache.cachedSnapshot === 'function') {
    try {
      const snap = projectionCache.cachedSnapshot(header, ['userQuestions']);
      const uq = snap?.values?.userQuestions;
      if (Array.isArray(uq?.active)) return uq.active;
      if (Array.isArray(uq?.questions?.active)) return uq.questions.active;
    } catch {}
  }
  if (sessionProjections && typeof sessionProjections.getProjectionsFromCache === 'function') {
    try {
      const snap = sessionProjections.getProjectionsFromCache(header, ['userQuestions'], { acceptLowerFormatVersion: true });
      const uq = snap?.values?.userQuestions;
      if (Array.isArray(uq?.active)) return uq.active;
      if (Array.isArray(uq?.questions?.active)) return uq.questions.active;
    } catch {}
  }
  if (projectionCache && typeof projectionCache.checkpointRowsForHeader === 'function') {
    try {
      const rows = projectionCache.checkpointRowsForHeader(header, { acceptLowerFormatVersion: true });
      const active = rows?.userQuestions?.val?.questions?.active ?? rows?.userQuestions?.val?.active;
      if (Array.isArray(active)) return active;
    } catch {}
  }
  const home = (dshHome && existsSync(dshHome)) ? dshHome
    : (process.env.DSH_HOME && existsSync(process.env.DSH_HOME)) ? process.env.DSH_HOME
    : (stateDirectory && existsSync(path.join(path.resolve(stateDirectory, '..', '..', 'home'), 'storages')))
      ? path.resolve(stateDirectory, '..', '..', 'home')
      : '';
  if (home) {
    const parsed = readJsonFile(path.join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`), null);
    const active = parsed?.record?.rows?.userQuestions?.val?.questions?.active;
    if (Array.isArray(active)) return active;
  }
  return [];
}

export function runnerJobPages() {
  const jobs = [];
  const seen = new Set();
  let total;
  return {
    jobs,
    append(page) {
      total ??= page.total;
      if (page.total != null && page.total !== total) return false;
      for (const job of page.jobs) {
        if (job?.job_id && seen.has(job.job_id)) return false;
        if (job?.job_id) seen.add(job.job_id);
        jobs.push(job);
      }
      return true;
    },
    matchesTotal: () => total == null || jobs.length === total,
  };
}

export async function listRunnerJobs(conductor, filters, signal) {
  const { jobs, append, matchesTotal } = runnerJobPages();
  if (typeof conductor?.list !== 'function') return { jobs, complete: false };
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    let page;
    try {
      page = await conductor.list({ ...filters, limit: 5000, offset }, signal);
    } catch {
      signal?.throwIfAborted();
      break;
    }
    if (!Array.isArray(page?.jobs) || (page.status != null && page.status !== 'completed') || page.error_kind ||
        (page.offset != null && page.offset !== offset) || page.jobs.some(job => !job?.job_id)) break;
    if (!append(page)) break;
    if (page.eof === true) return { jobs, complete: matchesTotal() };
    if (page.eof !== false || !page.jobs.length || page.next_offset !== offset + page.jobs.length) break;
    offset = page.next_offset;
  }
  return { jobs, complete: false };
}

function readSessionJobs(conductor, sessionId, predecessors, signal) {
  return listRunnerJobs(conductor, {
    owner: sessionId,
    ...(predecessors.length ? { also_owners: predecessors } : {}),
  }, signal);
}

export async function listSessionJobsAll(conductor, sessionId, predecessors, signal, requireComplete = false) {
  const { jobs, complete } = await readSessionJobs(conductor, sessionId, predecessors, signal);
  return requireComplete && !complete ? null : jobs;
}

export function indexGeminiHistory(stateDirectory) {
  const bySession = new Map();
  if (!stateDirectory) return bySession;
  let lines;
  try { lines = readFileSync(path.join(stateDirectory, 'gemini-history.jsonl'), 'utf8').split('\n'); }
  catch { return bySession; }
  for (const [index, line] of lines.entries()) {
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record?.session) continue;
    if (!bySession.has(record.session)) bySession.set(record.session, []);
    bySession.get(record.session).push({ index, record });
  }
  return bySession;
}

function latestUpdatedAtIso(intent, jobs) {
  let maxMs = 0;
  const pushIso = (val) => {
    if (typeof val === 'string' && val.trim()) {
      const ms = Date.parse(val);
      if (Number.isFinite(ms) && ms > maxMs) maxMs = ms;
    }
  };
  pushIso(intent.updated_at);
  pushIso(intent.created_at);
  for (const v of intent.verbatim ?? []) pushIso(v?.at);
  for (const j of jobs ?? []) {
    const ms = jobTimestampMs(j);
    if (ms > maxMs) maxMs = ms;
  }
  return maxMs > 0 ? new Date(maxMs).toISOString() : (intent.updated_at || intent.created_at || new Date().toISOString());
}

async function listInheritedJobs(conductor, inheritedFrom, predecessors, inheritedJobIdSet, existingJobs, jobLinks, signal) {
  const existingJobIds = new Set(existingJobs.map((job) => job?.job_id).filter(Boolean));
  const missing = [...inheritedJobIdSet].filter((id) => !existingJobIds.has(id));
  const byId = missing.length ? await listRunnerJobs(conductor, { job_ids: missing }, signal) : { jobs: [], complete: true };
  // A retry can appear after every inherited ID was found, so always inspect the source chain.
  const source = await readSessionJobs(conductor, inheritedFrom, predecessors, signal);
  const candidates = [...existingJobs, ...byId.jobs, ...source.jobs];
  const owners = new Set([inheritedFrom, ...predecessors]);
  const selected = new Map(candidates.filter(job => job?.job_id && inheritedJobIdSet.has(job.job_id))
    .map(job => [job.job_id, job]));
  const incompleteIntents = new Set();
  for (const id of inheritedJobIdSet) {
    if (!source.complete || (!byId.complete && !selected.has(id))) incompleteIntents.add(jobLinks[id]);
  }
  let added;
  do {
    added = false;
    for (const job of candidates) {
      if (!job?.job_id || selected.has(job.job_id) || !owners.has(job.context?.owner)) continue;
      const parent = selected.get(parentJobIdOf(job));
      if (!parent) continue;
      const parentIntent = jobLinks[parent.job_id] ?? canonicalIntentId(parent.context?.routing?.intent_id ?? parent.context?.intent_id);
      const explicitIntent = jobLinks[job.job_id] ?? canonicalIntentId(job.context?.routing?.intent_id ?? job.context?.intent_id);
      if (!parentIntent || (explicitIntent && explicitIntent !== parentIntent)) continue;
      selected.set(job.job_id, job);
      inheritedJobIdSet.add(job.job_id);
      jobLinks[job.job_id] = parentIntent;
      added = true;
    }
  } while (added);
  return { jobs: [...selected.values()].filter(job => !existingJobIds.has(job.job_id)), incompleteIntents };
}

export function formatInheritedIntentsSection(intents, { mode = 'handover', fallbackNotice = '' } = {}) {
  const all = (Array.isArray(intents) ? intents : []).filter((i) => i && typeof i === 'object');
  const terminal = (i) => ['done', 'dropped'].includes(i.state ?? i.inherited_state?.state) || i.lifecycle === 'dropped';
  const list = all.filter((i) => !terminal(i));
  const history = all.filter(terminal);
  if (!all.length) return [];
  const lead = mode === 'derive'
    ? '以下未完成、未作废的目的已从原对话继承到本会话（编号、状态、用户原话逐字保留，已派出的任务仍归属原目的）。沿用以下 `intent_id`，不要对已继承的目的重复 `codex_intent(action="open")`，也不要改写用户原话；实时状态可用 `codex_intent(action="list")` 查看。'
    : '以下未完成、未作废的目的已随交接继承到本会话（编号、状态、用户原话逐字保留，已派出的任务仍归属原目的）。沿用以下 `intent_id`，不要对已继承的目的重复 `codex_intent(action="open")`，也不要改写用户原话；实时状态可用 `codex_intent(action="list")` 查看。';
  const lines = ['## 继承的目的清单', '完整目的账本已继承，编号、标签、全部原话和来源保留；已完成目的可继续按原编号追加。'];
  for (const [state, label] of [['done', '已完成'], ['dropped', '已作废']]) {
    const items = history.filter(i => (i.lifecycle === 'dropped' ? 'dropped' : i.state ?? i.inherited_state?.state) === state);
    if (items.length) lines.push(`${label}：${items.map(i => `${i.id}｜${i.tag}`).join('；')}`);
  }
  if (list.length) lines.push('', '### 待续（未完成、未作废）', lead);
  if (typeof fallbackNotice === 'string' && fallbackNotice.trim()) {
    lines.push('', fallbackNotice.trim());
  }
  lines.push('');
  for (const intent of list) {
    const label = intent.state_label || INTENT_STATE_LABELS[intent.state] || intent.state || '状态未知';
    const parts = [`状态：${label}`];
    if (intent.reason) parts.push(`原因：${intent.reason}`);
    if (Array.isArray(intent.depends_on) && intent.depends_on.length) {
      parts.push(`依赖：${intent.depends_on.join('、')}`);
    }
    lines.push(`- **${intent.id}｜${intent.tag}** — ${parts.join('；')}`);
    for (const v of Array.isArray(intent.verbatim) ? intent.verbatim : []) {
      if (!v || typeof v.quote !== 'string') continue;
      const ref = formatVerbatimRef(v);
      const prefix = ref ? `用户原话（${ref}）` : '用户原话';
      lines.push(`  - ${prefix}：${v.quote}`);
    }
  }
  return lines;
}

/**
 * Builds the API/tool response for a session's intents, aggregating jobs, merge health,
 * worktree commits, and user questions across the handover chain.
 */
export function readWorktreeSnapshot(stateDirectory) {
  const worktrees = readJsonFile(stateDirectory ? path.join(stateDirectory, 'session-worktrees.json') : '', {});
  const slots = readJsonFile(stateDirectory ? path.join(stateDirectory, 'job-worktrees.json') : '', {})?.slots;
  return {
    sessionWorktrees: Object.entries(worktrees || {}),
    jobSlots: Object.values(slots && typeof slots === 'object' ? slots : {}).filter(slot => slot && typeof slot === 'object'),
  };
}

export function readIntentWorkspace(stateDirectory, { worktrees, healthEntries, mergeHealthStore, autoResolveStore } = {}) {
  const health = healthEntries ?? (mergeHealthStore
    ? mergeHealthStore.all()
    : readJsonFile(stateDirectory ? path.join(stateDirectory, 'merge-health.json') : '', {})?.entries);
  const autoResolveData = autoResolveStore
    ? autoResolveStore.all()
    : readJsonFile(stateDirectory ? path.join(stateDirectory, 'intent-autoresolve.json') : '', {});
  const closed = autoResolveData?.closed_contradiction_jobs;
  return {
    ...(worktrees ?? readWorktreeSnapshot(stateDirectory)),
    healthEntries: Object.values(health || {}),
    autoResolveEntries: Object.values(autoResolveData?.entries || {}),
    closedContradictionJobIds: new Set(Object.keys(closed && typeof closed === 'object' ? closed : {})),
  };
}

export async function buildSessionIntents({
  sessionId,
  stateDirectory = '',
  intentStore = null,
  mergeHealthStore = null,
  autoResolveStore = null,
  aliases = null,
  ctx = null,
  conductor = null,
  dshHome = '',
  signal = undefined,
  jobs: providedJobs = null,
  intentSnapshot = null,
  workspaceSnapshot = null,
  geminiHistory = null,
  activeQuestions: providedQuestions = null,
  activeGeminiWrites = null,
  pendingLegacyConvs = null,
  isCommitInBranchFn = isCommitInBranch,
  intentBranchAheadFn = intentBranchAheadCount,
  includeJobIds = false,
} = {}) {
  const store = intentStore ?? createIntentStore(stateDirectory);
  const predecessors = readHandoverPredecessors(sessionId, stateDirectory, aliases);
  const chain = [sessionId, ...predecessors];
  const chainSet = new Set(chain);
  const resolved = store.resolve(sessionId, { aliases: { predecessors: () => predecessors }, snapshot: intentSnapshot });
  const intents = resolved.intents;

  if (!intents.length) {
    return includeJobIds
      ? { session_id: sessionId, intents: [], job_ids_by_intent: {}, job_links: {} }
      : { session_id: sessionId, intents: [] };
  }

  const intentIdSet = new Set(intents.filter(i => !isInheritedHistoryIntent(i)).map(i => i.id));
  const isDerivedInheritance = Boolean(resolved.inherited_from && !chainSet.has(resolved.inherited_from));
  const inheritedJobIdSet = new Set(
    isDerivedInheritance
      ? [
          ...(Array.isArray(resolved.inherited_job_ids) ? resolved.inherited_job_ids.filter(jid => intentIdSet.has(resolved.job_links?.[jid])) : []),
          ...Object.entries(resolved.job_links ?? {})
            .filter(([, iid]) => intentIdSet.has(iid))
            .map(([jid]) => jid),
        ]
      : [],
  );

  let jobs = Array.isArray(providedJobs) ? providedJobs : [];
  let runnerComplete = Array.isArray(providedJobs) ? true : null;
  let incompleteIntents;
  if (!Array.isArray(providedJobs) && conductor) {
    const historyResult = await readSessionJobs(conductor, sessionId, predecessors, signal);
    jobs = historyResult.jobs.filter(job => chainSet.has(job.context?.owner));
    runnerComplete = historyResult.complete && jobs.length === historyResult.jobs.length;
    if (isDerivedInheritance && inheritedJobIdSet.size > 0) {
      const inheritedPredecessors = readHandoverPredecessors(resolved.inherited_from, stateDirectory, aliases);
      const inherited = await listInheritedJobs(conductor, resolved.inherited_from, inheritedPredecessors, inheritedJobIdSet, jobs, resolved.job_links, signal);
      jobs.push(...inherited.jobs);
      incompleteIntents = inherited.incompleteIntents;
    }
  }

  // Group jobs by effective intent_id (relink overrides context.routing.intent_id / context.intent_id)
  const jobLinks = resolved.job_links ?? {};
  const jobsByIntent = new Map();
  const jobToIntent = new Map();
  const jobById = new Map();
  for (const job of jobs) {
    if (job?.job_id) jobById.set(job.job_id, job);
  }
  const effectiveIntentOf = (job, depth = 0) => {
    if (!job || depth > 10) return null;
    if (job.job_id && Object.hasOwn(jobLinks, job.job_id)) return jobLinks[job.job_id];
    const raw = job.context?.routing?.intent_id ?? job.context?.intent_id;
    const cid = canonicalIntentId(raw);
    if (cid) return cid;
    // Verification jobs inherit from target job if not tagged directly
    if (job.context?.verification_of && jobById.has(job.context.verification_of)) {
      return effectiveIntentOf(jobById.get(job.context.verification_of), depth + 1);
    }
    // Continuations inherit from parent if not tagged directly
    const pid = parentJobIdOf(job);
    if (pid && jobById.has(pid)) {
      return effectiveIntentOf(jobById.get(pid), depth + 1);
    }
    return null;
  };
  for (const job of jobs) {
    const iid = effectiveIntentOf(job);
    if (!intentIdSet.has(iid)) continue;
    if (!jobsByIntent.has(iid)) jobsByIntent.set(iid, []);
    jobsByIntent.get(iid).push(job);
    if (job.job_id) jobToIntent.set(job.job_id, iid);
  }

  // Merge gemini_write history records (gemini-history.jsonl) and in-flight activeGeminiWrites
  // across the session handover chain so non-git gemini_write intents transition queued -> running -> blocked/done.
  const geminiEntries = [];
  const recordedGeminiIds = new Set();
  const inheritedGeminiIntents = new Map(intents.filter(i => !isInheritedHistoryIntent(i)).flatMap(intent =>
    (intent.inherited_gemini_writes ?? []).map(record => [JSON.stringify([record.session, record.id]), intent.id])));
  const geminiIntentOf = entry => {
    if (chainSet.has(entry.session)) return canonicalIntentId(entry.intent_id);
    const inherited = inheritedGeminiIntents.get(JSON.stringify([entry.session, entry.id]));
    if (inherited) return inherited;
    // Pre-0.9.268 snapshots kept only the synthetic job ID and originating session.
    if (isDerivedInheritance && entry.session === resolved.inherited_from && entry.id) {
      for (const id of [`gemini-${entry.id}-run`, `gemini-${entry.id}`]) {
        if (inheritedJobIdSet.has(id) && jobLinks[id]) return jobLinks[id];
      }
    }
    return null;
  };
  const history = geminiHistory ?? indexGeminiHistory(stateDirectory);
  const historyOwners = new Set(chain);
  if (isDerivedInheritance) historyOwners.add(resolved.inherited_from);
  for (const intent of intents) {
    for (const write of intent.inherited_gemini_writes ?? []) historyOwners.add(write.session);
  }
  const records = [...historyOwners].flatMap(owner => history.get(owner) ?? []).sort((left, right) => left.index - right.index);
  for (const { record: rec } of records) {
    const cid = geminiIntentOf(rec);
    if (!cid || !intentIdSet.has(cid)) continue;
    if (typeof rec.id === 'string' && rec.id) recordedGeminiIds.add(JSON.stringify([rec.session, rec.id]));
    geminiEntries.push({ ...rec, _intentId: cid, _active: false });
  }
  if (Array.isArray(activeGeminiWrites)) {
    for (const item of activeGeminiWrites) {
      if (!item || typeof item !== 'object') continue;
      if (!item.session) continue;
      const cid = geminiIntentOf(item);
      if (!cid || !intentIdSet.has(cid)) continue;
      if (typeof item.id === 'string' && item.id && recordedGeminiIds.has(JSON.stringify([item.session, item.id]))) continue;
      geminiEntries.push({ ...item, _intentId: cid, _active: true });
    }
  }
  if (geminiEntries.length) {
    const lastGeminiByKey = new Map();
    let seq = 0;
    for (const entry of geminiEntries) {
      seq += 1;
      const cid = entry._intentId;
      const isRunning = entry._active === true;
      const rawStatus = isRunning ? 'running' : String(entry.status || '').toLowerCase();
      const execStatus = isRunning
        ? 'running'
        : (rawStatus === 'completed' ? 'completed' : rawStatus === 'cancelled' ? 'cancelled' : 'failed');
      const verificationStatus = execStatus === 'completed' ? 'verified' : 'unreviewed';
      const outKey = typeof entry.output === 'string' && entry.output.trim()
        ? normPathKey(entry.output.trim())
        : '__default__';
      const lineageKey = `${cid}::${outKey}`;
      const prevId = lastGeminiByKey.get(lineageKey) ?? null;
      const jobId = `gemini-${typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `rec-${seq}`}${isRunning ? '-run' : ''}`;
      const tsMs = Date.parse(entry.at ?? entry.started_at);
      const synthJob = {
        job_id: jobId,
        status: execStatus,
        execution_status: execStatus,
        verification_status: verificationStatus,
        ...(prevId ? { parent_job_id: prevId } : {}),
        ...(typeof entry.error === 'string' && entry.error.trim() ? { error: entry.error.trim() } : {}),
        ...(Number.isFinite(tsMs) && tsMs > 0 ? { started_at: tsMs / 1000, ...(isRunning ? {} : { finished_at: tsMs / 1000 }) } : {}),
        context: {
          owner: entry.session,
          write: true,
          intent_id: cid,
          routing: { intent_id: cid },
        },
      };
      if (!jobsByIntent.has(cid)) jobsByIntent.set(cid, []);
      jobsByIntent.get(cid).push(synthJob);
      jobToIntent.set(jobId, cid);
      lastGeminiByKey.set(lineageKey, jobId);
    }
  }

  // Worktrees & merge health across the handover chain
  const { sessionWorktrees, jobSlots, healthEntries, autoResolveEntries, closedContradictionJobIds } = workspaceSnapshot ??
    readIntentWorkspace(stateDirectory, { mergeHealthStore, autoResolveStore });
  const wtByRepo = new Map();
  const inheritedWtByRepo = new Map();
  for (const [key, entry] of sessionWorktrees) {
    const sep = key.indexOf('::');
    if (sep <= 0 || !entry || typeof entry !== 'object') continue;
    const sid = key.slice(0, sep);
    const rk = normPathKey(entry.repo);
    if (!rk) continue;
    if (chainSet.has(sid)) {
      if (!wtByRepo.has(rk)) wtByRepo.set(rk, entry);
    } else if (isDerivedInheritance && sid === resolved.inherited_from) {
      if (!inheritedWtByRepo.has(rk)) inheritedWtByRepo.set(rk, entry);
    }
  }

  const mergeIssuesByIntent = new Map();
  const convIssuesByRepo = new Map();
  const sessionWarnings = [];
  const pushMergeIssue = (iid, issue) => {
    if (!iid) return;
    if (!mergeIssuesByIntent.has(iid)) mergeIssuesByIntent.set(iid, []);
    mergeIssuesByIntent.get(iid).push(issue);
  };

  for (const entry of healthEntries) {
    if (!entry || typeof entry !== 'object') continue;
    // 弱信号 info 级主检出脏文件内容更新仅记录供总览详情查阅，不进入目的栏警告也不阻断目的
    if (isInformationalMergeIssue(entry)) continue;
    const inChain = entry.sessionId ? chainSet.has(entry.sessionId) : false;
    const matchesInheritedJob = isDerivedInheritance && Boolean(entry.job_id && inheritedJobIdSet.has(entry.job_id));
    const matchesInheritedIntent = isDerivedInheritance && entry.sessionId === resolved.inherited_from &&
      Boolean(entry.intent_id && intentIdSet.has(canonicalIntentId(entry.intent_id)));
    if (entry.sessionId && !inChain && !matchesInheritedJob && !matchesInheritedIntent) continue;
    if (!entry.sessionId) {
      const rk = normPathKey(entry.repo);
      if ((!rk || !wtByRepo.has(rk)) && !matchesInheritedJob) continue;
    }
    const issue = {
      status: entry.status,
      reason: entry.reason ?? entry.status,
      message: typeof entry.message === 'string' ? entry.message : null,
      files: Array.isArray(entry.files) ? entry.files.filter((f) => typeof f === 'string') : [],
      repo: entry.repo,
      job_id: entry.job_id ?? null,
    };
    if (entry.intent_id && canonicalIntentId(entry.intent_id)) {
      pushMergeIssue(canonicalIntentId(entry.intent_id), issue);
    } else if (entry.job_id && jobToIntent.has(entry.job_id)) {
      pushMergeIssue(jobToIntent.get(entry.job_id), issue);
    } else if (inChain && isNonBlockingMergeWarning(issue)) {
      sessionWarnings.push({
        reason: issue.reason || 'main_checkout_touched',
        message: describeMergeIssue(issue),
        ...(issue.repo ? { repo: issue.repo } : {}),
        ...(issue.files.length ? { files: issue.files } : {}),
        ...(issue.job_id ? { job_id: issue.job_id } : {}),
      });
    } else if (inChain && entry.source === 'conversation_merge' && entry.repo) {
      const rk = normPathKey(entry.repo);
      if (!convIssuesByRepo.has(rk)) convIssuesByRepo.set(rk, []);
      convIssuesByRepo.get(rk).push(issue);
    }
  }
  // Supplement from live jobSlots for any job not in merge-health.json
  for (const slot of jobSlots) {
    if (!['conflict', 'merge_blocked', 'merge_error', 'retained'].includes(slot.status)) continue;
    const sid = slot.session_owner;
    const matchesInheritedJob = isDerivedInheritance && Boolean(slot.job_id && inheritedJobIdSet.has(slot.job_id));
    if (sid && !chainSet.has(sid) && !matchesInheritedJob) continue;
    const iid = canonicalIntentId(slot.intent_id) ?? (slot.job_id ? jobToIntent.get(slot.job_id) : null);
    if (!iid) continue;
    const mapped = slot.status === 'merge_blocked' ? 'blocked' : slot.status === 'merge_error' ? 'error' : slot.status;
    const reason = slot.retained_reason || (mapped === 'conflict' ? 'conflict' : slot.status);
    const rawFiles = Array.isArray(slot.conflict_files) && slot.conflict_files.length
      ? slot.conflict_files
      : (Array.isArray(slot.retained_detail?.files) ? slot.retained_detail.files : []);
    const files = rawFiles.filter((f) => typeof f === 'string');
    const detail = typeof slot.retained_detail === 'string'
      ? slot.retained_detail.trim()
      : (typeof slot.retained_detail?.message === 'string' ? slot.retained_detail.message.trim() : '');
    const existing = mergeIssuesByIntent.get(iid) ?? [];
    if (!existing.some((x) => x.job_id && x.job_id === slot.job_id && x.reason === reason)) {
      pushMergeIssue(iid, { status: mapped, reason, message: detail || null, files, repo: slot.repo, job_id: slot.job_id ?? null });
    }
  }

  // Check intent branches & commit ancestry for each intent's passing write jobs
  const gitCache = new Map();
  const branchCache = new Map();
  const unmergedByIntent = new Map();
  const intentBranchAheadByIntent = new Map();
  const usesIntentBranchByIntent = new Map();
  const reposByIntent = new Map();
  for (const intent of intents) {
    const iJobs = jobsByIntent.get(intent.id) ?? [];
    let unmergedCount = 0;
    let branchAheadTotal = 0;
    let usesIntentBranch = false;
    const repos = new Set();
    const branchChecks = new Map();

    const addBranchCheck = (targetRepo, baseBranch, intentBranch) => {
      if (!targetRepo || !baseBranch || !intentBranch) return;
      const k = `${normPathKey(targetRepo)}::${intentBranch}`;
      if (!branchChecks.has(k)) branchChecks.set(k, { targetRepo, baseBranch, intentBranch });
    };

    for (const [, wt] of wtByRepo) {
      if (wt?.repo && wt?.branch && wt?.base_branch) {
        const convTag = String(wt.branch).replace(/^conv\//, '').trim();
        if (convTag) addBranchCheck(wt.repo, wt.base_branch, `intent/${convTag}/${intent.id}`);
      }
    }

    for (const job of iJobs) {
      if (job.context?.verification_of || job.context?.write === false) continue;
      if (job.job_id && closedContradictionJobIds.has(job.job_id)) continue;
      if (jobExecStatus(job) === 'cancelled') continue;
      const repo = job.context?.routing?.worktree_repo ?? job.context?.worktree_repo ?? null;
      const rk = repo ? normPathKey(repo) : '';
      if (rk) repos.add(rk);
      const wt = rk ? (wtByRepo.get(rk) ?? (inheritedJobIdSet.has(job.job_id) ? inheritedWtByRepo.get(rk) : null)) : null;
      const targetRepo = wt?.repo || repo;
      const baseBranch = wt?.base_branch;
      const explicitIntentBranch = job.context?.routing?.worktree_intent_branch ?? job.context?.worktree_intent_branch ?? null;
      if (explicitIntentBranch) {
        usesIntentBranch = true;
        if (targetRepo && baseBranch) addBranchCheck(targetRepo, baseBranch, explicitIntentBranch);
      }
      if (jobExecStatus(job) !== 'completed' || !PASSING_VERIFICATION.has(job.verification_status)) continue;
      const commit = job.worktree_commit;
      if (!commit) continue;
      if (job.merged_to_main === false) {
        unmergedCount += 1;
        continue;
      }
      if (job.merged_to_main === true) continue;
      if (!explicitIntentBranch && targetRepo && baseBranch) {
        const inMain = await isCommitInBranchFn(targetRepo, commit, baseBranch, gitCache, signal);
        if (inMain === false) unmergedCount += 1;
      }
    }

    for (const { targetRepo, baseBranch, intentBranch } of branchChecks.values()) {
      const res = await intentBranchAheadFn(targetRepo, baseBranch, intentBranch, branchCache, signal);
      if (!res || res.ahead === null || (res.exists && typeof res.ahead !== 'number')) {
        // git 异常（ahead: null）一律按未合并处理，避免把未合并目的误判为完成。
        usesIntentBranch = true;
        branchAheadTotal += 1;
      } else if (res.exists) {
        usesIntentBranch = true;
        if (res.ahead > 0) {
          branchAheadTotal += res.ahead;
        }
      }
    }

    const totalUnmerged = branchAheadTotal + unmergedCount;
    usesIntentBranchByIntent.set(intent.id, usesIntentBranch);
    if (usesIntentBranch) {
      intentBranchAheadByIntent.set(intent.id, branchAheadTotal);
    }
    unmergedByIntent.set(intent.id, totalUnmerged);
    reposByIntent.set(intent.id, repos);
  }

  // Attach conversation-level merge issues to active legacy intents with unmerged commits in that repo
  // (skip intents running on independent intent branches whose merge health is tracked per-intent).
  for (const [rk, issues] of convIssuesByRepo) {
    const legacyActive = intents.filter((i) => i.lifecycle === 'active' && !usesIntentBranchByIntent.get(i.id));
    const withUnmerged = legacyActive.filter((i) => (unmergedByIntent.get(i.id) ?? 0) > 0 && reposByIntent.get(i.id)?.has(rk));
    const matchingIntents = withUnmerged.length
      ? withUnmerged
      : legacyActive.filter((i) => reposByIntent.get(i.id)?.has(rk));
    for (const i of matchingIntents) {
      for (const issue of issues) pushMergeIssue(i.id, issue);
    }
  }

  const autoResolveByIntent = new Map();
  for (const entry of autoResolveEntries) {
    if (!entry || typeof entry !== 'object' || !entry.conflicts) continue;
    const iid = canonicalIntentId(entry.intent_id);
    if (!iid) continue;
    const matchesSession = (entry.session_id && chainSet.has(entry.session_id)) ||
      (entry.conv_branch && [...wtByRepo.values()].some((wt) => wt?.branch === entry.conv_branch && (!entry.repo || normPathKey(wt.repo) === normPathKey(entry.repo))));
    if (!matchesSession) continue;
    const recs = Object.values(entry.conflicts).filter((r) => r && typeof r === 'object');
    const contradictoryRec = recs.find((r) => r.status === 'contradictory');
    if (contradictoryRec) {
      autoResolveByIntent.set(iid, {
        status: 'contradictory',
        kind: contradictoryRec.kind || 'intent_to_main',
        decision_owner: contradictoryRec.decision_owner,
        attempt: contradictoryRec.attempts ?? 1,
        files: contradictoryRec.files ?? [],
        last_failure: contradictoryRec.last_failure ?? '',
      });
      continue;
    }
    if (autoResolveByIntent.get(iid)?.status === 'contradictory') continue;
    const exhaustedRec = recs.find((r) => r.status === 'exhausted');
    if (exhaustedRec) {
      autoResolveByIntent.set(iid, {
        status: 'exhausted',
        attempt: exhaustedRec.attempts ?? AUTO_RESOLVE_MAX_ATTEMPTS,
        files: exhaustedRec.files ?? [],
        last_failure: exhaustedRec.last_failure ?? '',
      });
      continue;
    }
    if (autoResolveByIntent.get(iid)?.status === 'exhausted') continue;
    const activeRec = (entry.active_conflict_key && entry.conflicts[entry.active_conflict_key]?.status === 'resolving'
      ? entry.conflicts[entry.active_conflict_key]
      : recs.find((r) => r.status === 'resolving')) || null;
    if (activeRec) {
      autoResolveByIntent.set(iid, {
        status: 'resolving',
        attempt: activeRec.active_attempt || activeRec.attempts || 1,
        job_id: activeRec.active_job_id || null,
        files: activeRec.files ?? [],
      });
    }
  }

  // Detect unfinished legacy conv/<tag> branches without running git (zero git calls on dock refresh):
  // uses caller-supplied cached findPendingLegacyConvs results (including pending:false negative cache) +
  // persisted session-worktrees / job-worktrees / merge-health / legacy jobs.
  const isClearedMergeStatus = (st) => st === 'merged' || st === 'nothing';
  let pendingLegacyConv = null;
  const openConvByRepo = new Map();
  for (const [rk, wt] of wtByRepo) {
    if (wt?.status === 'open' && wt.repo && wt.branch) openConvByRepo.set(rk, wt);
  }
  if (openConvByRepo.size > 0) {
    const cachedByConv = new Map();
    if (Array.isArray(pendingLegacyConvs)) {
      for (const item of pendingLegacyConvs) {
        if (!item || typeof item !== 'object') continue;
        const rk = item.repo ? normPathKey(item.repo) : '';
        const matchingWt = (rk && openConvByRepo.get(rk)) || (item.branch ? [...openConvByRepo.values()].find((w) => w.branch === item.branch) : null);
        if (!matchingWt) continue;
        if (item.branch && item.branch !== matchingWt.branch) continue;
        const convKey = `${normPathKey(matchingWt.repo)}::${matchingWt.branch}`;
        const checkedAt = Number(item.checkedAt || item.at) || 0;
        const prev = cachedByConv.get(convKey);
        if (!prev || checkedAt >= prev.checkedAt) {
          cachedByConv.set(convKey, {
            repo: matchingWt.repo,
            branch: matchingWt.branch,
            pending: item.pending !== false,
            reason: item.reason || (item.pending === false ? 'clean' : 'ahead'),
            checkedAt,
          });
        }
      }
    }

    const cleanCachedConvs = new Set();
    for (const [rk, wt] of openConvByRepo) {
      const convKey = `${rk}::${wt.branch}`;
      const hasBlockingSlot = jobSlots.some((s) =>
        s.conv_branch === wt.branch &&
        !s.intent_branch &&
        BLOCKING_SLOT_STATUSES.has(s.status) &&
        (!s.repo || normPathKey(s.repo) === rk));
      if (hasBlockingSlot) {
        pendingLegacyConv = { repo: wt.repo, branch: wt.branch, reason: 'legacy_slot' };
        break;
      }

      const cached = cachedByConv.get(convKey);
      const lastMergeAt = wt.last_merge?.at ? (Date.parse(wt.last_merge.at) || 0) : 0;
      const clearedMergeAt = isClearedMergeStatus(wt.last_merge?.status) ? lastMergeAt : 0;

      if (cached) {
        if (cached.pending === true) {
          if (!clearedMergeAt || (cached.checkedAt && cached.checkedAt > clearedMergeAt)) {
            pendingLegacyConv = { repo: wt.repo, branch: wt.branch, reason: cached.reason || 'ahead' };
            break;
          }
        } else if (!lastMergeAt || !cached.checkedAt || cached.checkedAt >= lastMergeAt) {
          cleanCachedConvs.add(convKey);
          continue;
        }
      }

      if ((wt.last_merge && ['blocked', 'conflict', 'error'].includes(wt.last_merge.status)) || convIssuesByRepo.has(rk)) {
        pendingLegacyConv = { repo: wt.repo, branch: wt.branch, reason: wt.last_merge?.status || 'merge_blocked' };
        break;
      }
    }

    if (!pendingLegacyConv) {
      for (const job of jobs) {
        if (!job || job.context?.verification_of || job.context?.write === false) continue;
        const execSt = jobExecStatus(job);
        if (execSt === 'cancelled') continue;
        if (effectiveIntentOf(job)) continue;
        const explicitIntentBranch = job.context?.routing?.worktree_intent_branch ?? job.context?.worktree_intent_branch;
        if (explicitIntentBranch) continue;
        const jobRepo = job.context?.routing?.worktree_repo ?? job.context?.worktree_repo ?? null;
        const jobConvBranch = job.context?.routing?.worktree_conv_branch ?? job.context?.worktree_conv_branch ?? null;
        const rk = jobRepo ? normPathKey(jobRepo) : '';
        const wt = (rk && openConvByRepo.get(rk)) || (jobConvBranch ? [...openConvByRepo.values()].find((w) => w.branch === jobConvBranch) : null);
        if (!wt) continue;
        const convKey = `${normPathKey(wt.repo)}::${wt.branch}`;
        const cached = cachedByConv.get(convKey);
        const jobAtMs = Number.isFinite(job.finished_at) ? job.finished_at * 1000 : (Number.isFinite(job.started_at) ? job.started_at * 1000 : 0);
        if (cleanCachedConvs.has(convKey) && execSt !== 'running' && (!cached?.checkedAt || cached.checkedAt >= jobAtMs)) {
          continue;
        }
        if (job.merged_to_main === true) continue;
        const lastClearedAt = isClearedMergeStatus(wt.last_merge?.status) ? (Date.parse(wt.last_merge.at || 0) || 0) : 0;
        const stillPending = execSt === 'running' ||
          job.merged_to_main === false ||
          (execSt === 'completed' && (!PASSING_VERIFICATION.has(job.verification_status) || !lastClearedAt || jobAtMs > lastClearedAt));
        if (stillPending) {
          pendingLegacyConv = { repo: wt.repo, branch: wt.branch, reason: 'legacy_job' };
          break;
        }
      }
    }
  }

  // Match active user questions to intents
  const activeQuestions = Array.isArray(providedQuestions)
    ? providedQuestions
    : loadActiveQuestions(sessionId, { ctx, stateDirectory, dshHome });
  const questionsByIntent = matchQuestionsToIntents(activeQuestions, intents);

  // Build facts per intent and run pure state computation
  const factsByIntent = new Map();
  for (const intent of intents) {
    const iJobs = jobsByIntent.get(intent.id) ?? [];
    const qs = questionsByIntent.get(intent.id) ?? [];
    const hasBranchAhead = intentBranchAheadByIntent.has(intent.id);
    factsByIntent.set(intent.id, {
      jobs: iJobs,
      ctx,
      runnerComplete: runnerComplete && !incompleteIntents?.has(intent.id),
      closedContradictionJobIds,
      ...(hasBranchAhead ? { intentBranchAhead: intentBranchAheadByIntent.get(intent.id) } : {}),
      unmergedCommits: unmergedByIntent.get(intent.id) ?? 0,
      mergeIssues: mergeIssuesByIntent.get(intent.id) ?? [],
      autoResolve: autoResolveByIntent.get(intent.id) ?? null,
      unansweredQuestions: qs,
      waitingUser: qs.length > 0,
      ...(pendingLegacyConv ? { pendingLegacyConv } : {}),
    });
  }
  const computed = computeAllIntentStates(intents, factsByIntent);

  const result = {
    session_id: sessionId,
    runner_complete: incompleteIntents?.size || [...computed.values()].some(item => item.state === 'unknown')
      ? false : runnerComplete,
    intents: intents.map((intent) => {
      const iJobs = jobsByIntent.get(intent.id) ?? [];
      const c = computed.get(intent.id) ?? {
        state: 'queued',
        state_label: INTENT_STATE_LABELS.queued,
        job_counts: { running: 0, verifying: 0, needs_changes: 0, done: 0 },
      };
      return {
        id: intent.id,
        tag: intent.tag,
        state: c.state,
        state_label: c.state_label,
        ...(c.reason ? { reason: c.reason } : {}),
        ...(intent.planner_decisions?.length ? {
          planner_decisions: intent.planner_decisions.map(d => ({ ...d })),
          reason: `${c.reason ? `${c.reason}；` : ''}规划端已代你决定：${intent.planner_decisions.at(-1).decision}（${intent.planner_decisions.at(-1).reason}）`,
        } : {}),
        ...(Array.isArray(c.warnings) && c.warnings.length ? { warnings: c.warnings } : {}),
        verbatim: intent.verbatim.map(cloneVerbatimEntry).filter(Boolean),
        depends_on: [...intent.depends_on],
        ...(includeJobIds ? { gemini_writes: cloneGeminiWrites([
          ...(intent.inherited_gemini_writes ?? []),
          ...geminiEntries.filter(entry => entry._intentId === intent.id),
        ]) } : {}),
        job_counts: c.job_counts,
        updated_at: latestUpdatedAtIso(intent, iJobs),
      };
    }),
    ...(sessionWarnings.length ? { warnings: sessionWarnings } : {}),
  };
  if (includeJobIds) {
    const jobIdsByIntent = {};
    for (const intent of intents) {
      jobIdsByIntent[intent.id] = (jobsByIntent.get(intent.id) ?? [])
        .map((j) => j?.job_id)
        .filter((id) => typeof id === 'string' && id);
    }
    result.job_ids_by_intent = jobIdsByIntent;
    result.job_links = Object.fromEntries(jobToIntent.entries());
  }
  return result;
}
