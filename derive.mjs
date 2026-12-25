import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const reloadQuery = new URL(import.meta.url).search;
const {
  deliver,
  placeInWorkspace,
  renameSession,
  renderTranscript,
  titleOf,
  transcriptPath,
  validSessionId,
  writeTextAtomic,
  writeTranscripts,
} = await import(new URL(`./handover.mjs${reloadQuery}`, import.meta.url));
const { findGitRoot, normalizePurpose, PURPOSE_MAX_CHARS } = await import(new URL(`./purpose.mjs${reloadQuery}`, import.meta.url));
const { buildSessionIntents, createIntentStore, formatInheritedIntentsSection } = await import(new URL(`./intent.mjs${reloadQuery}`, import.meta.url));

export const DERIVE_BASE_MODES = ['main'];
export const DERIVE_TASK_MAX_CHARS = 20_000;
export const DERIVE_CONTEXT_MAX_CHARS = 30_000;
export const DERIVE_PANEL_TASK_MAX_CHARS = 4_000;

// 一句话另开对话：消息以“另开对话”（可带“一个/个”“新/新的”）开头，后面跟分隔符和新目的；语音输入常把标点识别成全角或半角。
// “另开对话”后面至少要有一个空白或标点：连写的“另开对话的功能…”“另开对话吗？”“另开对话框…”是在说这个功能或界面，不算触发；问号也不算分隔（“另开对话？…”是在问）。
// 用户照着说明把新目的写在括号里（“另开对话（X）”“另开对话<X>”）也认，左括号算分隔，末尾的右括号去掉。
const PLAIN_DERIVE_TRIGGER = /^\s*另开(?:一个|个)?(?:新的?)?对话(问)?[\s，,：:。．.、！!；;…（(【[<＜《「—–~～-]+/u;
const PLAIN_DERIVE_OPEN = /[（(【[<＜《「]/u;
const PLAIN_DERIVE_CLOSE = /[）)】\]>＞》」]+$/u;
const SLASH_DERIVE_FALLBACK = /^\s*\/(derive|codex-derive|ds|codex-ds|dsg)(?=$|[\t\n\r ])([\s\S]*)$/iu;
const ASK_FLAG_PREFIX = /^(?:--ask|-q)(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const FRESH_FLAG_PREFIX = /^(?:--fresh|-f|--spawn)(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const FORK_FLAG_PREFIX = /^--fork(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const NEW_SESSION_FLAG_PREFIX = /^(?:--new|--session)(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const SUBAGENT_FLAG_PREFIX = /^(?:--subagent|--child)(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const DIRECT_FLAG_PREFIX = /^(?:--ds|--direct|-d)(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const CONDUCTOR_FLAG_PREFIX = /^(?:--conductor|--gemini)(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const GOAL_FLAG_PREFIX = /^(?:--goal|-g)(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const NO_GOAL_FLAG_PREFIX = /^--no-goal(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「])[\s，,：:。．.、！!；;…]*/iu;
const ASK_WORD_PREFIX = /^(?:问|提问|ask)[\s]*[：:，,][\s]*/iu;
const DIRECT_WORD_PREFIX = /^(?:直接|直执|deepseek)[\s]*[：:，,][\s]*/iu;
const GOAL_WORD_PREFIX = /^(?:跑到底|目标|goal)[\s]*[：:，,][\s]*/iu;
// 1 字极简中文快捷前缀（必须紧跟空白或冒号，防止误伤“新功能怎么写”等正常语句）
const SHORT_RUN_GOAL_PREFIX = /^(?:跑|盯)[\s：:]+/u;
const SHORT_NEW_SESSION_PREFIX = /^新[\s：:]+/u;
const SHORT_ASK_PREFIX = /^查[\s：:]+/u;
const LONG_RUNNING_GOAL_RE = /(?:(?:一直|持续|不间断|全天候|长期|连续)(?:盯|盯着|监控|巡检|观察|跟踪|监督|运行|推进|优化|渗透|执行|跑|干)|盯(?:着)?\s*\d+\s*(?:小时|天|h|hr)|(?:跑|干|做|盯)到底|直到[^\n，,。]{1,24}(?:完成|达成|结束|搞定|通过)|自动循环|别停|不要停|不能停|一直跑|keep\s+running|run\s+continuously|until\s+(?:done|complete|finished))/iu;

export function detectLongRunningGoalIntent(task) {
  if (typeof task !== 'string') return false;
  const clean = task.trim();
  if (!clean) return false;
  return LONG_RUNNING_GOAL_RE.test(clean);
}
const DERIVE_STATUS_QUERY = /^(?:list|ls|ps|status|状态|列表|进度|查看)$/iu;
const SPOKEN_FILLER_SEP = /^(?:我想知道一个问题|我想问一个问题|我想问一下|我想了解一下|现在有个问题|我有个问题|帮我看一下|帮我查一下|麻烦帮我|麻烦你帮我|请你帮我|你帮我|能不能帮我|可不可以帮我|就是说|然后呢|顺便问一下|顺便问下|顺便|请问一下|请问|那个|这个|呃+|嗯+|啊+)[\s，,：:。．.、！!；;…-]+/u;
const SPOKEN_FILLER_GLUED = /^(?:帮我看一下|帮我查一下|就是说|呃+|嗯+)(?=\S)/u;
const TRAILING_HANGING_PUNCT = /[，,、：:；;—–-]+$/u;

// 提取消息开头的顶层 Markdown 块引用（与 mobile-gateway serializeMessageText 对应）。
export function extractLeadingQuote(text) {
  if (typeof text !== 'string') return { quote: null, rest: '' };
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') i += 1;
  if (i >= lines.length || !/^> ?/u.test(lines[i])) return { quote: null, rest: text };
  const quoteLines = [];
  while (i < lines.length && /^> ?/u.test(lines[i])) {
    quoteLines.push(lines[i]);
    i += 1;
  }
  while (i < lines.length && lines[i].trim() === '') i += 1;
  const quote = quoteLines.join('\n').trim();
  const rest = lines.slice(i).join('\n');
  return { quote: quote || null, rest };
}

const SYMMETRIC_BRACKETS = [['（', '）'], ['(', ')'], ['<', '>'], ['＜', '＞'], ['【', '】'], ['[', ']'], ['《', '》'], ['「', '」']];

function stripWrappedBrackets(text) {
  let s = String(text ?? '').trim();
  for (const [open, close] of SYMMETRIC_BRACKETS) {
    if (s.startsWith(open) && s.endsWith(close) && s.length > open.length + close.length) {
      const inner = s.slice(open.length, s.length - close.length).trim();
      if (inner && !inner.includes(close)) return inner;
    }
  }
  return s;
}

function splitModeAndTask(raw, { initialMode = 'full', initialTarget = 'subagent', initialProvider = 'fork', initialDirect = null, initialGoal = false, autoSmart = false } = {}) {
  let mode = initialMode;
  let target = initialTarget;
  let provider = initialTarget === 'subagent' ? initialProvider : null;
  let forceFork = false;
  let explicitSubagent = false;
  let explicitTarget = initialTarget !== 'subagent';
  let explicitGoal = Boolean(initialGoal);
  let noGoal = false;
  let direct = initialDirect;
  let goal = Boolean(initialGoal);
  let task = stripWrappedBrackets(raw);
  for (let i = 0; i < 8; i += 1) {
    let matched = false;
    const askFlag = ASK_FLAG_PREFIX.exec(task);
    if (askFlag) {
      mode = 'ask';
      task = stripWrappedBrackets(task.slice(askFlag[0].length));
      matched = true;
      continue;
    }
    const freshFlag = FRESH_FLAG_PREFIX.exec(task);
    if (freshFlag) {
      target = 'subagent';
      provider = 'spawn';
      forceFork = false;
      explicitSubagent = true;
      explicitTarget = true;
      task = stripWrappedBrackets(task.slice(freshFlag[0].length));
      matched = true;
      continue;
    }
    const forkFlag = FORK_FLAG_PREFIX.exec(task);
    if (forkFlag) {
      target = 'subagent';
      provider = 'fork';
      forceFork = true;
      explicitSubagent = true;
      explicitTarget = true;
      task = stripWrappedBrackets(task.slice(forkFlag[0].length));
      matched = true;
      continue;
    }
    const subagentFlag = SUBAGENT_FLAG_PREFIX.exec(task);
    if (subagentFlag) {
      target = 'subagent';
      provider = provider ?? 'fork';
      explicitSubagent = true;
      explicitTarget = true;
      task = stripWrappedBrackets(task.slice(subagentFlag[0].length));
      matched = true;
      continue;
    }
    const newFlag = NEW_SESSION_FLAG_PREFIX.exec(task);
    if (newFlag) {
      target = 'session';
      provider = null;
      forceFork = false;
      explicitTarget = true;
      task = stripWrappedBrackets(task.slice(newFlag[0].length));
      matched = true;
      continue;
    }
    const directFlag = DIRECT_FLAG_PREFIX.exec(task);
    if (directFlag) {
      direct = true;
      task = stripWrappedBrackets(task.slice(directFlag[0].length));
      matched = true;
      continue;
    }
    const conductorFlag = CONDUCTOR_FLAG_PREFIX.exec(task);
    if (conductorFlag) {
      direct = false;
      task = stripWrappedBrackets(task.slice(conductorFlag[0].length));
      matched = true;
      continue;
    }
    const noGoalFlag = NO_GOAL_FLAG_PREFIX.exec(task);
    if (noGoalFlag) {
      goal = false;
      noGoal = true;
      explicitGoal = false;
      task = stripWrappedBrackets(task.slice(noGoalFlag[0].length));
      matched = true;
      continue;
    }
    const goalFlag = GOAL_FLAG_PREFIX.exec(task);
    if (goalFlag) {
      goal = true;
      explicitGoal = true;
      noGoal = false;
      task = stripWrappedBrackets(task.slice(goalFlag[0].length));
      matched = true;
      continue;
    }
    const wordMatch = ASK_WORD_PREFIX.exec(task);
    if (wordMatch) {
      mode = 'ask';
      task = stripWrappedBrackets(task.slice(wordMatch[0].length));
      matched = true;
      continue;
    }
    const directWord = DIRECT_WORD_PREFIX.exec(task);
    if (directWord) {
      direct = true;
      task = stripWrappedBrackets(task.slice(directWord[0].length));
      matched = true;
      continue;
    }
    const goalWord = GOAL_WORD_PREFIX.exec(task);
    if (goalWord) {
      goal = true;
      explicitGoal = true;
      noGoal = false;
      task = stripWrappedBrackets(task.slice(goalWord[0].length));
      matched = true;
      continue;
    }
    const shortRunGoal = SHORT_RUN_GOAL_PREFIX.exec(task);
    if (shortRunGoal) {
      const restTask = stripWrappedBrackets(task.slice(shortRunGoal[0].length));
      if (restTask) {
        target = 'session';
        provider = null;
        forceFork = false;
        explicitTarget = true;
        goal = true;
        explicitGoal = true;
        noGoal = false;
        if (direct === null) direct = true;
        task = restTask;
        matched = true;
        continue;
      }
    }
    const shortNew = SHORT_NEW_SESSION_PREFIX.exec(task);
    if (shortNew) {
      const restTask = stripWrappedBrackets(task.slice(shortNew[0].length));
      if (restTask) {
        target = 'session';
        provider = null;
        forceFork = false;
        explicitTarget = true;
        task = restTask;
        matched = true;
        continue;
      }
    }
    const shortAsk = SHORT_ASK_PREFIX.exec(task);
    if (shortAsk) {
      const restTask = stripWrappedBrackets(task.slice(shortAsk[0].length));
      if (restTask) {
        mode = 'ask';
        task = restTask;
        matched = true;
        continue;
      }
    }
    if (!matched) break;
  }
  let autoGoal = false;
  let autoPromotedSession = false;
  if (autoSmart && task && mode !== 'ask' && !noGoal && !explicitGoal && detectLongRunningGoalIntent(task)) {
    goal = true;
    autoGoal = true;
    if (!explicitTarget && !explicitSubagent) {
      target = 'session';
      provider = null;
      forceFork = false;
      autoPromotedSession = true;
    }
  }
  return { mode, target, provider, forceFork, task, direct, goal, autoGoal, autoPromotedSession };
}

export function isDeriveStatusQuery(rawInput) {
  if (typeof rawInput !== 'string') return false;
  return DERIVE_STATUS_QUERY.test(rawInput.trim());
}

// 解析 /derive 与 /ds 斜杠命令的参数：支持极简 1 字中文快捷（跑/盯/新/查）、自然语言长期 Goal 自动识别升级为独立顶级对话，及向下兼容全部 --flags。
export function parseDeriveCommandInput(rawInput, { defaultDirect = null, defaultGoal = false, defaultTarget = 'subagent', autoSmart = false } = {}) {
  if (typeof rawInput !== 'string') return null;
  const { quote, rest } = extractLeadingQuote(rawInput);
  const { mode, target, provider, forceFork, task, direct, goal, autoGoal, autoPromotedSession } = splitModeAndTask(rest, {
    initialTarget: defaultTarget,
    initialDirect: defaultDirect,
    initialGoal: defaultGoal,
    autoSmart,
  });
  if (!task) return null;
  return {
    task,
    mode,
    target,
    provider,
    quote,
    ...(forceFork ? { forceFork: true } : {}),
    ...(direct !== null ? { direct } : {}),
    ...(goal ? { goal: true } : {}),
    ...(autoGoal ? { autoGoal: true } : {}),
    ...(autoPromotedSession ? { autoPromotedSession: true } : {}),
  };
}

// 解析普通用户消息中的另开对话触发：支持可选前置引用块、带引用或带图回落到消息层的 /derive、/ds 与 /dsg，以及“另开对话，...”语音写法。
export function parsePlainDeriveMessage(text) {
  if (typeof text !== 'string') return null;
  const { quote, rest } = extractLeadingQuote(text);
  const slashMatch = SLASH_DERIVE_FALLBACK.exec(rest);
  if (slashMatch) {
    const cmdName = String(slashMatch[1] ?? '').toLowerCase();
    const isDsg = cmdName === 'dsg';
    const initialDirect = (cmdName === 'ds' || cmdName === 'codex-ds' || isDsg) ? true : null;
    const { mode, target, provider, forceFork, task, direct, goal, autoGoal, autoPromotedSession } = splitModeAndTask(slashMatch[2] ?? '', {
      initialDirect,
      initialGoal: isDsg,
      initialTarget: isDsg ? 'session' : 'subagent',
      autoSmart: !isDsg,
    });
    if (!task) return null;
    return {
      task,
      mode,
      target,
      provider,
      quote,
      via: 'command-fallback',
      ...(forceFork ? { forceFork: true } : {}),
      ...(direct !== null ? { direct } : {}),
      ...(goal ? { goal: true } : {}),
      ...(autoGoal ? { autoGoal: true } : {}),
      ...(autoPromotedSession ? { autoPromotedSession: true } : {}),
    };
  }
  const match = PLAIN_DERIVE_TRIGGER.exec(rest);
  if (!match) return null;
  let body = rest.slice(match[0].length).trim();
  if (PLAIN_DERIVE_OPEN.test(match[0])) body = body.replace(PLAIN_DERIVE_CLOSE, '').trim();
  const { mode, target, provider, forceFork, task, direct, goal, autoGoal, autoPromotedSession } = splitModeAndTask(body, { initialMode: match[1] ? 'ask' : 'full' });
  if (!task) return null;
  return {
    task,
    mode,
    target,
    provider,
    quote,
    via: 'plain',
    ...(forceFork ? { forceFork: true } : {}),
    ...(direct !== null ? { direct } : {}),
    ...(goal ? { goal: true } : {}),
    ...(autoGoal ? { autoGoal: true } : {}),
    ...(autoPromotedSession ? { autoPromotedSession: true } : {}),
  };
}

// 返回用户原话里的新目的（只去掉首尾空白和包住它的括号，其余逐字保留）；不是触发句或没写新目的时返回 null。
export function parsePlainDeriveTrigger(text) {
  return parsePlainDeriveMessage(text)?.task ?? null;
}

// 新对话标题：去掉开头口语填充词后取前 18 个字（极短句不剥空，末尾悬挂连接标点去掉，干净句原样截取）。
export function plainDerivePurpose(task) {
  let clean = String(task ?? '').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 6; i += 1) {
    const match = SPOKEN_FILLER_SEP.exec(clean) ?? SPOKEN_FILLER_GLUED.exec(clean);
    if (!match) break;
    const candidate = clean.slice(match[0].length).trim();
    if (Array.from(candidate).length < 4) break;
    clean = candidate;
  }
  let sliced = Array.from(clean).slice(0, PURPOSE_MAX_CHARS).join('').trim();
  const trimmedPunct = sliced.replace(TRAILING_HANGING_PUNCT, '').trim();
  if (trimmedPunct) sliced = trimmedPunct;
  return sliced;
}

// 直接派生不经规划器，背景摘要由插件机械生成：指向原对话全文和（非轻量模式下）目的清单。
export function plainDeriveContext({ parentPurpose, hasIntents, mode = 'full', via = 'plain', direct = false }) {
  const origin = via === 'command' ? '`/derive` 命令' : '“另开对话”';
  if (mode === 'ask') {
    return [
      `本对话由用户在原对话里通过${origin}以轻量问答模式直接派生：插件按用户原话建立，原对话的规划器没有参与，也没有继承原对话的待办目的清单。`,
      '上面“任务描述”就是用户的原话（逐字）。请先读下面“原会话全文入口”里的原对话全文，核对与问题直接相关的原文、路径和结论后直接作答。',
      parentPurpose ? `原对话的一句话目的：${parentPurpose}` : '原对话没有登记一句话目的。',
    ].join('\n');
  }
  return [
    `本对话由用户在原对话里通过${origin}直接派生：插件按用户原话建立，原对话的规划器没有参与，没有为新目的写背景摘要。`,
    direct
      ? '上面“任务描述”就是用户的原话（逐字）。背景请先读下面“原会话全文入口”里的原对话全文，找出与新目的有关的结论、路径和分工，再直接动手推进并验证。'
      : '上面“任务描述”就是用户的原话（逐字）。背景请先读下面“原会话全文入口”里的原对话全文，找出与新目的有关的结论、路径和分工，再开始规划。',
    parentPurpose ? `原对话的一句话目的：${parentPurpose}` : '原对话没有登记一句话目的。',
    hasIntents ? '原对话的目的清单见上面“继承的目的清单”。' : '原对话没有登记目的清单。',
  ].join('\n');
}

export function validateDeriveArgs(args, { requireContext = true } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('codex_derive_session: 参数必须是对象。');
  }
  let purpose;
  try {
    purpose = normalizePurpose(args.purpose);
  } catch (error) {
    throw new Error(String(error?.message ?? error).replace(/^codex_purpose:/, 'codex_derive_session:'));
  }
  if (typeof args.task !== 'string' || !args.task.trim()) {
    throw new Error('codex_derive_session: task 不能为空，请填写新目的的完整描述（尽量保留用户原话）。');
  }
  const task = args.task.trim();
  if (Array.from(task).length > DERIVE_TASK_MAX_CHARS) {
    throw new Error(`codex_derive_session: task 超过 ${DERIVE_TASK_MAX_CHARS} 字上限。`);
  }
  if (!requireContext && args.context === undefined) {
    // 一句话另开对话：context 由 deriveSession 在继承目的之后机械生成。
  } else if (typeof args.context !== 'string' || !args.context.trim()) {
    throw new Error('codex_derive_session: context 不能为空，请写明针对新目的的背景摘要、已知结论、关键路径与分工边界。');
  }
  const context = args.context?.trim();
  if (context && Array.from(context).length > DERIVE_CONTEXT_MAX_CHARS) {
    throw new Error(`codex_derive_session: context 超过 ${DERIVE_CONTEXT_MAX_CHARS} 字上限。`);
  }
  const base = args.base === undefined ? 'main' : args.base;
  if (typeof base !== 'string' || !DERIVE_BASE_MODES.includes(base)) {
    throw new Error(`codex_derive_session: base 目前只支持 ${DERIVE_BASE_MODES.map((m) => `'${m}'`).join('、')}。`);
  }
  if (args.report_back !== undefined && typeof args.report_back !== 'boolean') {
    throw new Error('codex_derive_session: report_back 必须是布尔值。');
  }
  return { purpose, task, context, base };
}

export function buildDeriveSteerMessage(task) {
  const clean = String(task ?? '').trim();
  return `用户要求另开一个对话做：${clean}。请用 codex_derive_session 派生，写好针对这个目的的背景后继续你原来的工作。`;
}

export function buildDerivePrompt({
  from,
  fromTitle,
  purpose,
  task,
  context,
  base = 'main',
  cwd,
  transcripts,
  transcriptError,
  sessionRead = false,
  inheritedIntents = [],
  mode = 'full',
  direct = false,
  goal = false,
  quote = null,
  attachmentCount = 0,
}) {
  const reversed = [...(transcripts ?? [])].reverse();
  const sampleFile = reversed.find((t) => t.file)?.file ?? '上面的文件';
  const intentLines = mode === 'ask' ? [] : formatInheritedIntentsSection(inheritedIntents, { mode: 'derive' });
  const transcriptLines = [
    '## 原会话全文入口（随时回查）',
    `- 原会话 ID：${from}${fromTitle ? `（标题：${fromTitle}）` : ''}（原会话仍在进行中，仅供回查，不要在原会话里操作）`,
    transcripts?.length
      ? '背景摘要只是派生时刻的概括，具体历史细节以原会话导出的完整原文为准（用户原话、助手回复、工具调用与结果开头），最近的在前：'
      : `原会话的全文未能导出（${transcriptError ?? '未知原因'}），请用原会话 ID 或下面的工具回查。`,
    ...reversed.map((t) => (t.error
      ? `- ${t.sessionId}：原文未能导出（${t.error}）${sessionRead ? '，可用 session_read 回查。' : '。'}`
      : `- ${t.sessionId}${t.first ? `（${t.first} 至 ${t.last}，用户消息 ${t.user} 条，助手回复 ${t.assistant} 条）` : ''}：${t.file}`)),
    `需要确认原会话里说过、做过或定过的细节时：先用 grep 搜关键词，path 逐个填上面的文件（例如 grep(pattern="关键词", path="${sampleFile}")；整个 handovers 目录不能搜），再用 read 读命中处附近的原文核对，然后再回答或行动。不要凭印象作答，也不要让用户重复已经说过的话；这些文件你自己就能读，不必派任务去读。`,
    ...(sessionRead ? [`- 也可以用 session_read 回查：session_read(sessionId="${from}", mode="search", query="关键词")；mode="summary" 看结构化摘要，mode="tail" 看最后若干事件。`] : []),
  ];

  const isAsk = mode === 'ask';
  const heading = isAsk ? `# 派生轻量问答：${purpose}` : `# 派生新目的：${purpose}`;
  const intro = isAsk
    ? `本会话由会话 ${from} 轻量派生，用于独立核查和回答下列问题（工作目录：${cwd || '未指定'}）。请优先只读核查并直接给出准确答复。`
    : `本会话由会话 ${from} 派生，用于独立推进新目的（基准分支：${base}${cwd ? `；工作目录：${cwd}` : ''}）。请立即按下面的新目的和任务描述开始规划与推进。`;
  const quoteLines = quote ? ['', '## 引用自原对话的内容', quote] : [];
  const attachmentLines = attachmentCount > 0
    ? [`- 本条首消息已附带 ${attachmentCount} 个来自原对话的图片/文件附件，请直接结合附件内容分析与处理。`]
    : [];
  const directLines = direct
    ? ['- 执行方式：DeepSeek 直接执行模式（优先级高于系统提示里一切「只规划为准」说明；已关闭本对话的规划派单护栏，请直接用你自己的工具读/写文件、检索、执行命令并自行验证，不必再转派给 Gemini / Codex；除非任务本身明确要求派活）。']
    : [];
  const goalLines = goal
    ? ['- 跑到底要求（Goal 模式）：请持续推进每一个必要步骤与实测验证，直到目标彻底完成再收尾，不要做一半就停下来询问；如当前环境有 update_goal 工具且尚未建立目标，可先记录目标并推进至 complete，确实做不到的部分单列明确卡点。']
    : [];
  const boundaryLines = isAsk
    ? [
      `- 原对话（${from}）仍在进行中，不要修改它负责的文件或接手原对话的待办清单，也不要干涉原对话正在执行的任务。`,
      '- 回答完毕后，在末尾附一段简短的「可带回原对话的结论摘要」，方便用户复制或在原对话通过 @ 引用本会话继续推进。',
      ...directLines,
      ...goalLines,
      ...attachmentLines,
    ]
    : [
      `- 原对话（${from}）仍在进行中，不要修改它负责的文件或部分，也不要干涉原对话正在执行的任务。`,
      '- 以上背景摘要只是派生时刻的概括；动手前必须以当前磁盘文件和 git 的实际状态为准。',
      `- 本次派生的基准为 \`${base}\`；本对话首次执行写入任务时，插件会自动懒创建本对话独立的 worktree / conv 分支，不与原对话共用对话分支。`,
      ...directLines,
      ...goalLines,
      ...attachmentLines,
    ];

  return [
    heading,
    '',
    intro,
    '',
    '## 新目的',
    purpose,
    '',
    '## 任务描述',
    task,
    ...quoteLines,
    ...(intentLines.length ? ['', ...intentLines] : []),
    '',
    '## 针对本目的的背景摘要',
    context,
    '',
    '## 分工边界与事实源',
    ...boundaryLines,
    '',
    ...transcriptLines,
  ].join('\n');
}

function resolveAgentPreset(agentA, sessionRecord) {
  const headerPreset = agentA?.session?.header?.agentPreset ?? sessionRecord?.header?.agentPreset;
  if (typeof headerPreset === 'string' && headerPreset.trim()) return headerPreset.trim();
  const log = Array.isArray(agentA?.session?.log) ? agentA.session.log : [];
  const selected = log.findLast((e) => e?.type === 'agent-preset/selected');
  const fromLog = selected?.data?.preset ?? selected?.data?.agentPreset ?? selected?.data?.id;
  return typeof fromLog === 'string' && fromLog.trim() ? fromLog.trim() : undefined;
}

async function exportParentTranscripts({ stateDirectory, aliases, from, agentA, readSession, at }) {
  if (!stateDirectory) throw new Error('stateDirectory unavailable');
  if (Array.isArray(agentA?.session?.log)) {
    return await writeTranscripts({ directory: stateDirectory, aliases, from, agentA, readSession, at });
  }
  if (typeof readSession !== 'function') throw new Error(`session log unavailable: ${from}`);
  const events = (await readSession(from))?.events;
  if (!Array.isArray(events)) throw new Error(`session log unavailable: ${from}`);
  const header = events.find((e) => e?.type === 'session');
  const title = events.findLast((e) => e?.type === 'session/title')?.data?.title;
  const file = transcriptPath(stateDirectory, from);
  const { text, ...stats } = renderTranscript(events, { sessionId: from, title, cwd: header?.cwd, at });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextAtomic(file, text);
  return [{ sessionId: from, file, ...stats }];
}

async function deliverWithAttachments({ ctx, controller, sessionId, text, attachments, waitMs }) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return await deliver(controller, sessionId, text, waitMs, {
      requestIdPrefix: 'derive-',
      mode: 'queue',
    });
  }
  try {
    let childAgent = ctx?.get?.('agents')?.get?.(sessionId);
    if (!childAgent && typeof controller.resolveAgent === 'function') {
      const resolved = await controller.resolveAgent(sessionId);
      childAgent = resolved?.agent ?? resolved;
    }
    if (childAgent && typeof childAgent.followup === 'function') {
      const message = Object.freeze({
        id: randomUUID(),
        role: 'user',
        content: Object.freeze([...attachments, Object.freeze({ type: 'text', text })]),
        source: Object.freeze({ kind: 'user', rpcId: `derive-${randomUUID()}` }),
      });
      childAgent.followup(message);
      return { delivered: 'prompted' };
    }
    return { delivered: 'failed', deliverError: '无法获取新会话实例以投递已准入附件' };
  } catch (error) {
    return { delivered: 'failed', deliverError: String(error?.message ?? error) };
  }
}

export function extractSessionLastError(events) {
  if (!Array.isArray(events) || !events.length) return '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    const d = ev.data ?? {};
    if (ev.type === 'turn/end' && d.reason?.kind === 'error') {
      const msg = d.reason?.error?.message ?? d.reason?.message ?? (typeof d.reason?.error === 'string' ? d.reason.error : '') ?? d.reason?.error?.code ?? '';
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    }
    if (ev.type === 'assistant/attempt' && Array.isArray(d.stream)) {
      for (let j = d.stream.length - 1; j >= 0; j -= 1) {
        const chunk = d.stream[j]?.chunk ?? d.stream[j];
        const msg = chunk?.reason?.failure?.message ?? chunk?.failure?.message ?? chunk?.error?.message ?? chunk?.reason?.failure?.code;
        if (typeof msg === 'string' && msg.trim()) return msg.trim();
      }
    }
  }
  return '';
}

const CONTEXT_LENGTH_FAILURE_RE = /context_length_exceeded|context_window_exceeded|context window exceeded|maximum context length|prompt is too long|too many tokens|bili_gate_oversize|request_body_too_large|payload too large|tokens.*exceed/iu;

export function isContextLengthFailure(message) {
  return typeof message === 'string' && CONTEXT_LENGTH_FAILURE_RE.test(message);
}

export const FORK_PREFLIGHT_MAX_EVENTS = 1800;
export const FORK_PREFLIGHT_MAX_CHARS = 1_200_000;

function estimateBlocksChars(blocks) {
  if (!Array.isArray(blocks)) return 0;
  let sum = 0;
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (typeof b.text === 'string') sum += b.text.length;
    if (typeof b.arguments === 'string') sum += b.arguments.length;
    if (Array.isArray(b.content)) sum += estimateBlocksChars(b.content);
  }
  return sum;
}

// 启动 fork 子代理前预判主对话体量：大对话经 billion-context 折叠，但 fork 出的新 childId 没有折叠状态，
// 直接发全量原始历史必撞 1048576 tokens 上限（导致宿主弹出「子智能体执行失败」并误唤醒主对话）。
export function assessParentForFork(parentAgent, {
  maxEvents = FORK_PREFLIGHT_MAX_EVENTS,
  maxChars = FORK_PREFLIGHT_MAX_CHARS,
  priorOverflow = false,
} = {}) {
  const session = parentAgent?.session;
  const log = Array.isArray(session?.log) ? session.log : [];
  const seqNum = Number(session?.seq);
  const eventCount = Math.max(log.length, Number.isFinite(seqNum) && seqNum > 0 ? seqNum : 0);
  if (priorOverflow) {
    return { safe: false, reason: 'prior-overflow', eventCount, rawChars: 0 };
  }
  if (eventCount >= maxEvents) {
    return { safe: false, reason: 'events', eventCount, rawChars: 0 };
  }
  let rawChars = 0;
  for (let i = 0; i < log.length; i += 1) {
    const ev = log[i];
    const d = ev?.data;
    if (!d || typeof d !== 'object') continue;
    if (Array.isArray(d.content)) rawChars += estimateBlocksChars(d.content);
    if (Array.isArray(d.message?.content)) rawChars += estimateBlocksChars(d.message.content);
    if (typeof d.arguments === 'string') rawChars += d.arguments.length;
    if (rawChars >= maxChars) {
      return { safe: false, reason: 'chars', eventCount, rawChars };
    }
  }
  return { safe: true, reason: null, eventCount, rawChars };
}

export function buildParentRecentDigest(agent, { maxTurns = 12, maxChars = 6000 } = {}) {
  const log = agent?.session?.log;
  if (!Array.isArray(log) || !log.length) return '';
  const entries = [];
  for (let i = log.length - 1; i >= 0 && entries.length < maxTurns; i -= 1) {
    const ev = log[i];
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'user/message') {
      const srcKind = String(ev.data?.source?.kind ?? '');
      if (srcKind && srcKind !== 'user') continue;
      const texts = Array.isArray(ev.data?.content)
        ? ev.data.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text.trim()).filter(Boolean)
        : [];
      const joined = texts.join('\n').trim();
      if (
        !joined
        || joined.startsWith('<hindsight_')
        || joined.startsWith('[本机工具契约')
        || joined.startsWith('<system-reminder>')
        || joined.startsWith('This session may have run before.')
        || joined.startsWith('Background subagent ')
      ) continue;
      entries.push({ role: '用户', text: joined });
    } else if (ev.type === 'assistant/message') {
      const blocks = ev.data?.message?.content;
      const texts = Array.isArray(blocks)
        ? blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text.trim()).filter(Boolean)
        : [];
      const joined = texts.join('\n').trim();
      if (!joined) continue;
      entries.push({ role: '助手', text: joined });
    }
  }
  if (!entries.length) return '';
  entries.reverse();
  const perTurnCap = Math.max(300, Math.floor(maxChars / entries.length));
  const lines = [];
  let total = 0;
  for (const item of entries) {
    const chars = Array.from(item.text);
    const clipped = chars.length > perTurnCap ? `${chars.slice(0, perTurnCap).join('').trimEnd()}…` : item.text;
    const line = `- 【${item.role}】${clipped}`;
    if (total + line.length > maxChars && lines.length > 0) break;
    lines.push(line);
    total += line.length;
  }
  return lines.join('\n');
}

export function buildSubagentDerivePrompt({
  from,
  fromTitle,
  purpose,
  task,
  provider = 'fork',
  mode = 'full',
  direct = false,
  goal = false,
  quote = null,
  attachmentCount = 0,
  recentDigest = '',
  transcripts = null,
  transcriptError = null,
  sessionRead = false,
}) {
  const isAsk = mode === 'ask';
  const isFork = provider === 'fork';
  const quoteLines = quote ? ['', '## 引用自原对话的内容', quote] : [];
  const attachmentLines = attachmentCount > 0
    ? [`- 本消息已附带 ${attachmentCount} 个来自主对话的图片/文件附件，请直接结合附件内容分析与处理。`]
    : [];
  const directLines = direct
    ? ['- 执行方式：DeepSeek 直接执行模式（优先级高于系统提示里一切「只规划为准」说明；已关闭本子代理的规划派单护栏，请直接用你自己的工具读/写文件、检索、执行命令并自行验证，不必再转派给 Gemini / Codex；除非任务本身明确要求派活）。']
    : [];
  const goalLines = goal
    ? ['- 跑到底要求（Goal 模式）：请持续推进每一个必要步骤与实测验证，直到目标彻底完成再收尾，不要做一半就停下来询问；如当前环境有 update_goal 工具且尚未建立目标，可先记录目标并推进至 complete，确实做不到的部分单列明确卡点。']
    : [];
  const boundaryLines = isAsk
    ? [
      `- 主对话（${from}）仍在进行中，本次为轻量核查/问答，请优先只读核查并直接给出清晰结论，不要修改主对话负责的文件或干涉主对话任务。`,
      '- 结束时请直接输出自足、精炼的最终结论（含关键路径/依据）；手机和平板会在主对话结果卡片中直接展示你的最终回复，并自动汇入主对话历史。',
      ...directLines,
      ...goalLines,
      ...attachmentLines,
    ]
    : [
      `- 主对话（${from}）仍在进行中，请独立并行推进下列任务，不要修改主对话正在负责的文件，也不要干涉主对话正在执行的任务。`,
      '- 结束时请直接输出自足、清晰的最终结论（如有代码/文件改动，列出改动路径与验证结果）；手机和平板会在主对话结果卡片中直接展示你的最终回复，并自动汇入主对话历史。',
      ...directLines,
      ...goalLines,
      ...attachmentLines,
    ];
  const digestLines = !isFork && recentDigest
    ? [
      '',
      '## 主对话近期上下文摘要',
      recentDigest,
    ]
    : [];
  const transcriptLines = isFork ? [] : (() => {
    const reversed = [...(transcripts ?? [])].reverse();
    const sampleFile = reversed.find((t) => t.file)?.file ?? '上面的文件';
    return [
      ...digestLines,
      '',
      '## 原会话全文入口（按需回查）',
      `- 主对话 ID：${from}${fromTitle ? `（标题：${fromTitle}）` : ''}（本子代理以轻装模式启动，未复制主对话历史；需要核对历史细节时请按需检索）`,
      transcripts?.length
        ? '已导出的主对话原文如下（最近的在前）：'
        : `原会话全文未能导出（${transcriptError ?? '未知原因'}），可按需使用主对话 ID 回查。`,
      ...reversed.map((t) => (t.error
        ? `- ${t.sessionId}：原文未能导出（${t.error}）${sessionRead ? '，可用 session_read 回查。' : '。'}`
        : `- ${t.sessionId}${t.first ? `（${t.first} 至 ${t.last}，用户消息 ${t.user} 条，助手回复 ${t.assistant} 条）` : ''}：${t.file}`)),
      `需要确认主对话细节时，先 grep(pattern="关键词", path="${sampleFile}") 再 read 附近原文核对。`,
      ...(sessionRead ? [`- 也可用 session_read(sessionId="${from}", mode="search", query="关键词") 回查。`] : []),
    ];
  })();

  return [
    isAsk ? `# 主对话并行子代理（轻量问答）：${purpose}` : `# 主对话并行子代理任务：${purpose}`,
    '',
    isFork
      ? `你是主对话 ${from} 并行派出的可续接子代理（已继承主对话截至上一轮的完整上下文）。请立即围绕下列任务/问题开展工作。`
      : `你是主对话 ${from} 并行派出的轻装可续接子代理。请立即围绕下列任务/问题开展工作。`,
    '',
    '## 任务描述',
    task,
    ...quoteLines,
    '',
    '## 分工边界与汇回要求',
    ...boundaryLines,
    ...transcriptLines,
  ].join('\n');
}

export async function deriveSubagent({
  ctx,
  subagents: explicitSubagents = null,
  from,
  parentAgent,
  purpose,
  task,
  provider = 'fork',
  forceFork = false,
  priorForkOverflow = false,
  mode = 'full',
  direct = false,
  goal = false,
  onBeforeStart = null,
  onStartFailed = null,
  onStarted = null,
  quote = null,
  attachments = [],
  stateDirectory,
  aliases,
  sessionRead = () => false,
  signal,
}) {
  const subagents = explicitSubagents ?? ctx?.get?.('subagents');
  const useActivation = typeof subagents?.startActivation === 'function';
  const useContinuable = !useActivation && typeof subagents?.startContinuable === 'function';
  if (!subagents || (!useActivation && !useContinuable)) {
    return { status: 'unavailable', error: '当前宿主未启用可续接子代理服务（subagents）' };
  }
  const hasProvider = (name) => (typeof subagents.getProvider === 'function' ? Boolean(subagents.getProvider(name)) : true);
  let resolvedProvider = provider === 'spawn' ? 'spawn' : 'fork';
  if (!hasProvider(resolvedProvider)) {
    const fallback = resolvedProvider === 'fork' ? 'spawn' : 'fork';
    if (hasProvider(fallback)) resolvedProvider = fallback;
    else return { status: 'unavailable', error: `当前宿主未挂载子代理后端 ${resolvedProvider}` };
  }

  let agentA = parentAgent;
  const controller = ctx?.get?.('sessionController');
  if (!agentA && typeof controller?.resolveAgent === 'function') {
    try {
      const resolved = await controller.resolveAgent(from);
      agentA = resolved?.agent ?? resolved;
    } catch {}
  }
  if (!agentA) {
    return { status: 'failed', stage: 'parent', error: `找不到在线的主对话实例 ${from}` };
  }

  let autoSpawnReason = null;
  if (resolvedProvider === 'fork' && !forceFork && hasProvider('spawn')) {
    const forkCheck = assessParentForFork(agentA, { priorOverflow: Boolean(priorForkOverflow) });
    if (!forkCheck.safe) {
      resolvedProvider = 'spawn';
      autoSpawnReason = forkCheck.reason;
    }
  }

  const fromTitle = titleOf(agentA) ?? (typeof ctx?.get?.('sessions')?.get?.(from)?.title === 'string' ? ctx.get('sessions').get(from).title : undefined);
  let transcripts = null;
  let transcriptError = null;
  if (resolvedProvider === 'spawn' && stateDirectory) {
    const at = new Date().toISOString();
    const query = ctx?.get?.('sessionQuery');
    const readSession = typeof query?.readSession === 'function' ? (id) => query.readSession(id) : undefined;
    try {
      transcripts = await exportParentTranscripts({ stateDirectory, aliases, from, agentA, readSession, at });
    } catch (error) {
      transcriptError = String(error?.message ?? error);
    }
  }

  const normalizedAttachments = Array.isArray(attachments) ? attachments : [];
  const recentDigest = resolvedProvider === 'spawn' ? buildParentRecentDigest(agentA) : '';
  const promptText = buildSubagentDerivePrompt({
    from,
    fromTitle,
    purpose,
    task,
    provider: resolvedProvider,
    mode,
    direct: Boolean(direct),
    goal: Boolean(goal),
    quote,
    attachmentCount: normalizedAttachments.length,
    recentDigest,
    transcripts,
    transcriptError,
    sessionRead: typeof sessionRead === 'function' ? Boolean(sessionRead()) : Boolean(sessionRead),
  });
  const promptBlocks = [...normalizedAttachments, { type: 'text', text: promptText }];
  const maxDepth = typeof subagents.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth(undefined) : undefined;
  const reservedChildId = useActivation && (direct || goal) ? randomUUID() : null;
  let beforeStarted = false;

  try {
    if (reservedChildId && typeof onBeforeStart === 'function') {
      await onBeforeStart(reservedChildId);
      beforeStarted = true;
    }
    const activeSignal = signal ?? new AbortController().signal;
    const started = useActivation
      ? await subagents.startActivation({
        provider: resolvedProvider,
        label: purpose,
        parent: agentA,
        prompt: promptBlocks,
        ...(reservedChildId ? { childId: reservedChildId } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        signal: activeSignal,
        delivery: 'parent',
      })
      : await subagents.startContinuable({
        provider: resolvedProvider,
        label: purpose,
        request: {
          parent: agentA,
          prompt: promptBlocks,
          ...(maxDepth !== undefined ? { maxDepth } : {}),
        },
        signal: activeSignal,
      });
    const childId = started?.childId;
    if (!childId || typeof childId !== 'string') {
      throw new Error(`subagents.${useActivation ? 'startActivation' : 'startContinuable'} 未返回有效的子代理 ID`);
    }
    if (beforeStarted && reservedChildId && childId !== reservedChildId) {
      try { await onStartFailed?.(reservedChildId); } catch {}
      beforeStarted = false;
    }
    if ((direct || goal) && !beforeStarted && typeof onStarted === 'function') {
      try { await onStarted(childId); } catch {}
    }
    return {
      status: 'ok',
      kind: 'subagent',
      provider: resolvedProvider,
      ...(autoSpawnReason ? { auto_spawn_reason: autoSpawnReason } : {}),
      subagent_id: childId,
      ...(typeof started?.name === 'string' && started.name ? { subagent_name: started.name } : {}),
      session_id: childId,
      message_id: started?.messageId ?? null,
      result_promise: started?.result ?? null,
      title: purpose,
      purpose,
      parent_id: from,
      mode,
      direct: Boolean(direct),
      goal: Boolean(goal),
      ...(normalizedAttachments.length ? { attachment_count: normalizedAttachments.length } : {}),
      ...(quote ? { has_quote: true } : {}),
    };
  } catch (error) {
    if (beforeStarted && reservedChildId && typeof onStartFailed === 'function') {
      try { await onStartFailed(reservedChildId); } catch {}
    }
    return {
      status: 'failed',
      stage: 'subagent',
      error: `启动并行子代理失败：${error?.message ?? error}`,
      kind: 'subagent',
      provider: resolvedProvider,
      title: purpose,
      parent_id: from,
      mode,
      direct: Boolean(direct),
      goal: Boolean(goal),
    };
  }
}

export function formatDurationZh(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
}

export function extractTerminalOutputText(terminal) {
  if (!terminal || typeof terminal !== 'object') return '';
  const parts = [];
  if (typeof terminal.output === 'string' && terminal.output.trim()) {
    parts.push(terminal.output.trim());
  } else if (Array.isArray(terminal.output)) {
    for (const block of terminal.output) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
  }
  if (!parts.length && terminal.structured !== undefined) {
    try { parts.push(JSON.stringify(terminal.structured, null, 2)); } catch {}
  }
  if (!parts.length && typeof terminal.diagnostic === 'string' && terminal.diagnostic.trim()) {
    parts.push(terminal.diagnostic.trim());
  }
  return parts.join('\n\n').trim();
}

const SUBAGENT_RESULT_LIMIT = 60_000;

function truncateForCard(text, maxChars = SUBAGENT_RESULT_LIMIT) {
  const clean = String(text ?? '').trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars).join('').trimEnd()}\n…（已省略后半部分，共 ${chars.length} 字，完整内容已自动汇回主对话）`;
}

export function summarizeForBoard(text, maxChars = 120) {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  const chars = Array.from(oneLine);
  return chars.length <= maxChars ? oneLine : `${chars.slice(0, maxChars).join('')}…`;
}

export function formatSubagentCompletionCard(run, terminal, { finishedAt = Date.now() } = {}) {
  const stopReason = String(terminal?.stopReason ?? 'completed');
  const dur = formatDurationZh(finishedAt - (Number(run?.startedAt) || finishedAt));
  const execLabel = `${run?.direct ? 'DeepSeek 直接执行' : '指挥 Gemini'}${run?.goal ? '｜Goal 跑到底' : ''}`;
  const seqLabel = Number.isInteger(run?.seq) && run.seq > 0 ? `#${run.seq}` : '';
  const title = run?.title || '并行任务';
  const rawOutput = (() => {
    if (!terminal || typeof terminal !== 'object') return '';
    if (typeof terminal.output === 'string') return terminal.output.trim();
    if (Array.isArray(terminal.output)) {
      return terminal.output.filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim()).map((b) => b.text.trim()).join('\n\n').trim();
    }
    return '';
  })();
  const diag = typeof terminal?.diagnostic === 'string' ? terminal.diagnostic.trim() : '';
  const body = truncateForCard(rawOutput);
  const isOk = stopReason === 'completed';

  let header;
  if (isOk) {
    header = `✅ 并行 ${seqLabel} 已完成（用时 ${dur}｜${execLabel}）：${title}`.replace(/\s+/g, ' ');
  } else if (stopReason === 'aborted') {
    header = `⚠️ 并行 ${seqLabel} 已停止（用时 ${dur}｜${execLabel}）：${title}`.replace(/\s+/g, ' ');
  } else {
    const reasonMap = {
      'max-tokens': '达到上下文上限',
      refusal: '拒绝执行',
      error: '执行出错',
    };
    const reasonLabel = reasonMap[stopReason] ?? stopReason;
    header = `❌ 并行 ${seqLabel} 未完成（${reasonLabel}｜用时 ${dur}｜${execLabel}）：${title}`.replace(/\s+/g, ' ');
  }

  const lines = [header];
  if (isOk) lines.push('结果已自动汇回主对话上下文。');
  if (body) {
    lines.push('', '结果：', body);
    if (!isOk && diag) lines.push('', `错误原因：${diag}`);
  } else if (diag) {
    lines.push('', `错误原因：${diag}`);
  } else {
    lines.push('（子代理未输出正文结论。）');
  }
  return {
    kind: isOk ? 'success' : 'error',
    text: lines.join('\n'),
    summary: summarizeForBoard(rawOutput || diag || ''),
    stopReason,
    status: isOk ? 'completed' : stopReason === 'aborted' ? 'aborted' : 'error',
  };
}

export function formatDeriveStatusBoard(runs, { now = Date.now(), parentDirect = false } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  if (!list.length) {
    return [
      '当前对话还没有通过 /derive 或 /ds 派出的并行分身。',
      `当前主对话模式：${parentDirect ? 'DeepSeek 直接执行' : '指挥 Gemini'}`,
      '用法：/derive <任务>（默认指挥 Gemini）｜/ds <任务>（DeepSeek 直接执行）',
    ].join('\n');
  }
  const runningCount = list.filter((r) => r.status === 'running').length;
  const completedCount = list.filter((r) => r.status === 'completed').length;
  const failedCount = list.length - runningCount - completedCount;
  const countParts = [`进行中 ${runningCount}`, `已完成 ${completedCount}`];
  if (failedCount > 0) countParts.push(`已停止/失败 ${failedCount}`);

  const lines = [`当前对话并行分身（${countParts.join(' / ')}）：`];
  for (const r of list) {
    const execLabel = r.nativeOnly
      ? '原生子代理'
      : `${r.direct ? 'DeepSeek 直接执行' : '指挥 Gemini'}${r.goal ? '｜Goal 跑到底' : ''}`;
    const hasSeq = Number.isInteger(r.seq) && r.seq > 0;
    const seqLabel = hasSeq ? `#${r.seq}` : (r.name || String(r.childId || '').slice(0, 8));
    const namePart = hasSeq && r.name ? `｜${r.name}` : '';
    const queuePart = Number(r.queuedCount) > 0 ? `｜排队 ${r.queuedCount} 条` : '';
    if (r.status === 'running') {
      const elapsed = r.startedAt ? formatDurationZh(now - (Number(r.startedAt) || now)) : '';
      lines.push(`${seqLabel} ⏳ 运行中（${elapsed ? `已跑 ${elapsed}｜` : ''}${execLabel}${namePart}${queuePart}）《${r.title || '子代理任务'}》`);
    } else if (r.status === 'completed' || r.status === 'idle') {
      const dur = r.startedAt ? formatDurationZh((Number(r.finishedAt) || now) - (Number(r.startedAt) || now)) : '';
      lines.push(`${seqLabel} ✅ 已完成（${dur ? `用时 ${dur}｜` : ''}${execLabel}${namePart}${queuePart}${r.nativeOnly ? '' : '｜已汇回'}）《${r.title || '子代理任务'}》`);
      if (r.summary) lines.push(`   结论：${r.summary}`);
    } else {
      const icon = r.status === 'aborted' ? '⚠️ 已停止' : '❌ 未完成';
      const dur = r.startedAt ? formatDurationZh((Number(r.finishedAt) || now) - (Number(r.startedAt) || now)) : '';
      lines.push(`${seqLabel} ${icon}（${dur ? `用时 ${dur}｜` : ''}${execLabel}${namePart}${queuePart}）《${r.title || '子代理任务'}》`);
      if (r.summary) lines.push(`   说明：${r.summary}`);
    }
  }
  lines.push('极简速查：/ds <说人话>（短活进轻装分身，带“一直/盯/24小时/跑到底”自动另开独立长跑 Goal）');
  lines.push('1 字快捷：/ds 跑 <目标>（或 /dsg <目标>）独立长跑｜/ds 新 <任务> 独立对话｜/ds 并 队列转并发｜/ds goal <编号> 继续/暂停');
  lines.push('查看与追问：/ds show <编号>（--full 看全文）｜/ds ask <编号> <追问>｜/ds 批 任务A；任务B');
  return lines.join('\n');
}

export function createDeriveRunStore(stateDirectory, { maxRuns = 120, maxOverflowParents = 60, sharedState = null } = {}) {
  const file = stateDirectory ? path.join(stateDirectory, 'derive-runs.json') : null;
  let state = sharedState && Array.isArray(sharedState.runs) ? sharedState : { runs: [], overflowParents: [] };
  if (!Array.isArray(state.overflowParents)) state.overflowParents = [];
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(raw?.runs)) state.runs = raw.runs.slice(-maxRuns);
      if (Array.isArray(raw?.overflowParents)) {
        state.overflowParents = raw.overflowParents.filter((id) => typeof id === 'string' && id).slice(-maxOverflowParents);
      }
    } catch {}
  }
  const save = () => {
    if (!file) return;
    try {
      writeTextAtomic(file, `${JSON.stringify({
        runs: state.runs.slice(-maxRuns),
        ...(state.overflowParents.length ? { overflowParents: state.overflowParents.slice(-maxOverflowParents) } : {}),
      }, null, 2)}\n`);
    } catch {}
  };
  return {
    markForkOverflow(parentId) {
      if (typeof parentId !== 'string' || !parentId) return;
      if (!state.overflowParents.includes(parentId)) {
        state.overflowParents.push(parentId);
        if (state.overflowParents.length > maxOverflowParents) {
          state.overflowParents = state.overflowParents.slice(-maxOverflowParents);
        }
        save();
      }
    },
    hasForkOverflow(parentId) {
      return typeof parentId === 'string' && Boolean(parentId) && state.overflowParents.includes(parentId);
    },
    recordLaunch({ parentId, childId, name = null, title, provider = 'fork', mode = 'full', direct = false, goal = false, startedAt = Date.now() }) {
      const existing = state.runs.filter((r) => r.parentId === parentId);
      const nextSeq = existing.reduce((max, r) => Math.max(max, Number(r.seq) || 0), 0) + 1;
      const entry = {
        seq: nextSeq,
        parentId,
        childId,
        name: name || null,
        title: title || '并行任务',
        provider,
        mode,
        direct: Boolean(direct),
        goal: Boolean(goal),
        status: 'running',
        startedAt,
        finishedAt: null,
        summary: '',
        stopReason: null,
      };
      state.runs.push(entry);
      if (state.runs.length > maxRuns) state.runs = state.runs.slice(-maxRuns);
      save();
      return entry;
    },
    updateChildForRetry(parentId, oldChildId, { childId, name = null, provider = 'spawn' }) {
      const entry = state.runs.find((r) => r.parentId === parentId && r.childId === oldChildId);
      if (!entry) return null;
      entry.childId = childId;
      if (name) entry.name = name;
      entry.provider = provider;
      entry.status = 'running';
      entry.finishedAt = null;
      entry.stopReason = null;
      save();
      return entry;
    },
    recordSettled(parentId, childId, { status = 'completed', stopReason = 'completed', finishedAt = Date.now(), summary = '' } = {}) {
      const entry = state.runs.find((r) => r.parentId === parentId && r.childId === childId);
      if (!entry) return null;
      entry.status = status;
      entry.stopReason = stopReason;
      entry.finishedAt = finishedAt;
      if (summary) entry.summary = summary;
      save();
      return entry;
    },
    markRunningForFollowup(parentId, childId, { name = null, title = null, direct = false, startedAt = Date.now() } = {}) {
      let entry = state.runs.find((r) => r.parentId === parentId && r.childId === childId);
      if (!entry) {
        const existing = state.runs.filter((r) => r.parentId === parentId);
        const nextSeq = existing.reduce((max, r) => Math.max(max, Number(r.seq) || 0), 0) + 1;
        entry = {
          seq: nextSeq,
          parentId,
          childId,
          name: name || null,
          title: title || name || '子代理追问',
          provider: 'spawn',
          mode: 'full',
          direct: Boolean(direct),
          goal: false,
          status: 'running',
          startedAt,
          finishedAt: null,
          summary: '',
          stopReason: null,
        };
        state.runs.push(entry);
        if (state.runs.length > maxRuns) state.runs = state.runs.slice(-maxRuns);
      } else {
        entry.status = 'running';
        entry.startedAt = startedAt;
        entry.finishedAt = null;
        entry.stopReason = null;
        if (name && !entry.name) entry.name = name;
      }
      save();
      return { ...entry };
    },
    listForParent(parentId) {
      return state.runs.filter((r) => r.parentId === parentId).map((r) => ({ ...r }));
    },
    parentOfChild(childId) {
      if (typeof childId !== 'string' || !childId) return null;
      const hit = state.runs.find((r) => r.childId === childId);
      return hit?.parentId ?? null;
    },
  };
}

export function formatDeriveCommandResult(result, { mode = 'full', attachmentCount = 0, hasQuote = false, seq = null, direct = null, goal = null, autoGoal = false, autoPromotedSession = false } = {}) {
  const ok = result?.status === 'ok' || result?.stage === 'purpose';
  if (!ok) {
    return {
      kind: 'error',
      text: result?.error ? `另开任务失败：${result.error}` : '另开任务失败：原因未知。',
    };
  }
  const effectiveDirect = typeof direct === 'boolean' ? direct : Boolean(result?.direct);
  const effectiveGoal = typeof goal === 'boolean' ? goal : Boolean(result?.goal);
  const execLabel = `${effectiveDirect ? 'DeepSeek 直接执行' : '指挥 Gemini'}${effectiveGoal ? '｜Goal 跑到底' : ''}`;
  const effectiveSeq = Number.isInteger(seq) && seq > 0 ? seq : (Number.isInteger(result?.seq) && result.seq > 0 ? result.seq : null);
  const seqBadge = effectiveSeq ? ` #${effectiveSeq}` : '';
  if (result.kind === 'subagent') {
    const providerLabel = result.provider === 'spawn'
      ? (result.auto_spawn_reason
        ? `轻装子代理${seqBadge}（${execLabel}｜大对话自动轻装，已附主对话近期摘要与原文入口）`
        : `轻装子代理${seqBadge}（${execLabel}｜独立上下文）`)
      : `并行子代理${seqBadge}（${execLabel}｜继承主对话上下文）`;
    const idLine = result.subagent_name
      ? `子代理：${result.subagent_name}（ID：${result.subagent_id}）`
      : `子代理 ID：${result.subagent_id}`;
    const lines = [
      `已挂载${providerLabel}：${result.title}`,
      idLine,
      ...(mode === 'ask' ? ['模式：轻量问答/核查'] : []),
      ...(attachmentCount > 0 ? [`已附带附件：${attachmentCount} 个`] : []),
      ...(hasQuote ? ['已带入引用内容'] : []),
      '运行中（不会在侧栏新增顶级对话）；跑完后会直接在主对话弹出结果卡片，结论并自动汇入当前主对话历史。发 /ds 可随时查看状态与极简速查。',
    ];
    return { kind: 'success', text: lines.join('\n') };
  }
  const lines = [
    `已另开对话：${result.title}`,
    `会话 ID：${result.session_id}`,
    ...(effectiveDirect || effectiveGoal ? [`执行方式：${execLabel}`] : []),
    ...(autoPromotedSession ? ['智能分流：检测到长期 Goal 任务，已自动升级为独立顶级对话（不拖慢当前主对话，且原生 Goal 按钮全可用；如需强制挂为子代理可加 --subagent）'] : []),
    ...(!autoPromotedSession && autoGoal ? ['智能识别：已自动开启原生 Goal 持续推进（如需关闭自动识别可加 --no-goal）'] : []),
    ...(mode === 'ask' ? ['模式：轻量问答/调研（未继承原对话待办清单）'] : []),
    ...(attachmentCount > 0 ? [`已附带附件：${attachmentCount} 个`] : []),
    ...(hasQuote ? ['已带入引用内容'] : []),
    ...(result?.stage === 'purpose' && result?.purpose_error ? [`提示：新对话已启动，但登记目的清单失败（${result.purpose_error}）`] : []),
    `新对话已出现在同一项目的会话列表中并自动开始执行；跑完后如需把结论汇回当前主对话，可执行 /merge ${result.session_id}。`,
  ];
  return { kind: 'success', text: lines.join('\n') };
}

// ── /merge：借鉴 dsh-session-git，纯机械增量把另一个会话的结论与改动汇回当前主对话 ──
const MERGE_MAX_DIGEST_CHARS = 12_000;
const MERGE_PER_MSG_MAX_CHARS = 2_500;
const WRITE_TOOL_NAMES = new Set(['write_file', 'edit_file', 'apply_patch', 'create_file', 'delete_file', 'codex_run', 'codex_run_batch', 'gemini_write']);

export function parseMergeCommandInput(rawInput) {
  if (typeof rawInput !== 'string') return null;
  const tokens = rawInput.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  let sessionId = null;
  let wake = false;
  let all = false;
  const noteParts = [];
  for (const token of tokens) {
    if (!sessionId && !token.startsWith('-')) {
      sessionId = token;
      continue;
    }
    if (!noteParts.length && (token === '--wake' || token === '-w')) {
      wake = true;
      continue;
    }
    if (!noteParts.length && (token === '--all' || token === '-a')) {
      all = true;
      continue;
    }
    noteParts.push(token);
  }
  if (!sessionId) return null;
  return { sessionId, wake, all, note: noteParts.join(' ').trim() || null };
}

function collectFilesFromToolArgs(toolName, args, files) {
  if (!args || typeof args !== 'object') return;
  const addPath = (p) => {
    if (typeof p === 'string' && p.trim() && p.length <= 260) files.add(p.trim());
  };
  if (WRITE_TOOL_NAMES.has(String(toolName ?? ''))) {
    addPath(args.path);
    addPath(args.file);
    addPath(args.output);
    if (Array.isArray(args.scope)) args.scope.forEach(addPath);
    if (Array.isArray(args.jobs)) {
      for (const j of args.jobs) {
        if (Array.isArray(j?.scope)) j.scope.forEach(addPath);
      }
    }
  }
}

function clipText(text, maxChars) {
  const s = String(text ?? '').trim();
  const chars = Array.from(s);
  return chars.length <= maxChars ? s : `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function extractSessionMergeDigest({ events, fromIndex = 0, targetId, note = null }) {
  const list = Array.isArray(events) ? events : [];
  let title = null;
  for (const ev of list) {
    if (ev?.type === 'session/title' && typeof ev?.data?.title === 'string' && ev.data.title.trim()) {
      title = ev.data.title.trim();
    }
  }
  const start = Math.max(0, Math.min(fromIndex, list.length));
  const slice = list.slice(start);
  const userTexts = [];
  const assistantTexts = [];
  const files = new Set();

  for (const ev of slice) {
    const t = ev?.type;
    if (t === 'user/message' || (t === 'message/append' && ev?.data?.message?.role === 'user')) {
      const msg = t === 'user/message' ? ev.data : ev.data.message;
      const srcKind = msg?.source?.kind;
      if (srcKind && srcKind !== 'user' && srcKind !== 'agent-message') continue;
      const rawText = (msg?.content ?? []).filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim();
      const text = srcKind === 'agent-message' ? cleanSubagentUserPrompt(rawText) : rawText;
      if (text) userTexts.push(clipText(text, 600));
    } else if (t === 'assistant/message' || (t === 'message/append' && ev?.data?.message?.role === 'assistant')) {
      const msg = ev?.data?.message ?? ev?.data;
      const content = Array.isArray(msg?.content) ? msg.content : [];
      const texts = [];
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          texts.push(block.text.trim());
        } else if (block?.type === 'toolCall' || block?.type === 'tool_use') {
          collectFilesFromToolArgs(block.name, block.arguments ?? block.input, files);
        }
      }
      if (texts.length) assistantTexts.push(clipText(texts.join('\n'), MERGE_PER_MSG_MAX_CHARS));
    } else if (t === 'tool/call') {
      collectFilesFromToolArgs(ev?.data?.name ?? ev?.data?.tool, ev?.data?.arguments ?? ev?.data?.input, files);
    }
  }

  const fileList = [...files].slice(0, 40);
  const recentUsers = userTexts.slice(-6);
  const recentAssistants = assistantTexts.slice(-4);
  const sections = [
    `[codex-conductor] 已从会话 ${targetId}${title ? `（${title}）` : ''} 机械合并摘要${start > 0 ? `（增量：自第 ${start} 条事件起）` : '（全量）'}：`,
    ...(recentUsers.length ? ['', '### 对方会话中的用户提问/要求', ...recentUsers.map((u, i) => `${i + 1}. ${u}`)] : []),
    ...(fileList.length ? ['', '### 涉及改动/写入的文件与范围', ...fileList.map((f) => `- ${f}`)] : []),
    ...(recentAssistants.length ? ['', '### 对方会话的助手结论与关键回复', ...recentAssistants.map((a, i) => `#### 回复 ${i + 1}\n${a}`)] : []),
    ...(note ? ['', '### 用户合并附言', note] : []),
  ];
  const digestText = clipText(sections.join('\n'), MERGE_MAX_DIGEST_CHARS);
  return {
    title,
    nextIndex: list.length,
    newEventCount: slice.length,
    userCount: userTexts.length,
    assistantCount: assistantTexts.length,
    files: fileList,
    digestText,
  };
}

function readMergeCursors(stateDirectory) {
  if (!stateDirectory) return {};
  const file = path.join(stateDirectory, 'merged-branches.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeMergeCursor(stateDirectory, key, cursor) {
  if (!stateDirectory) return;
  const file = path.join(stateDirectory, 'merged-branches.json');
  const map = readMergeCursors(stateDirectory);
  map[key] = { index: cursor, mergedAt: new Date().toISOString() };
  fs.mkdirSync(stateDirectory, { recursive: true });
  writeTextAtomic(file, JSON.stringify(map, null, 2));
}

export async function mergeSessionIntoParent({ ctx, parentAgent, rawInput, stateDirectory }) {
  const parsed = parseMergeCommandInput(rawInput);
  if (!parsed) {
    return { kind: 'error', text: '用法：/merge <会话ID>（可选：--wake 立刻唤醒主对话处理，--all 从头全量合并，后面可接附言）' };
  }
  const parentId = parentAgent?.id ?? parentAgent?.session?.header?.id;
  if (!validSessionId(parentId)) {
    return { kind: 'error', text: '当前主会话不可用，无法执行合并。' };
  }
  if (!validSessionId(parsed.sessionId)) {
    return { kind: 'error', text: `无效的会话 ID：${parsed.sessionId}` };
  }
  if (parsed.sessionId === parentId) {
    return { kind: 'error', text: '不能把当前会话合并到自己身上，请填写要合回的另一个会话 ID。' };
  }

  let events = ctx?.get?.('agents')?.get?.(parsed.sessionId)?.session?.log;
  if (!Array.isArray(events)) {
    try {
      const read = await ctx?.get?.('sessionQuery')?.readSession?.(parsed.sessionId);
      if (Array.isArray(read?.events)) events = read.events;
    } catch (error) {
      return { kind: 'error', text: `读取会话 ${parsed.sessionId} 失败：${error?.message ?? error}` };
    }
  }
  if (!Array.isArray(events)) {
    return { kind: 'error', text: `找不到会话 ${parsed.sessionId} 的记录，请确认会话 ID 是否正确。` };
  }

  const cursorKey = `${parentId}::${parsed.sessionId}`;
  const prevIndex = parsed.all ? 0 : (readMergeCursors(stateDirectory)[cursorKey]?.index ?? 0);
  const digest = extractSessionMergeDigest({
    events,
    fromIndex: prevIndex,
    targetId: parsed.sessionId,
    note: parsed.note,
  });
  if (digest.userCount === 0 && digest.assistantCount === 0 && digest.files.length === 0) {
    return {
      kind: 'success',
      text: `会话 ${parsed.sessionId}${digest.title ? `（${digest.title}）` : ''} 自上次合并以来没有新增对话内容，无需重复合并（加 --all 可从头全量合并）。`,
    };
  }

  const liveParent = ctx?.get?.('agents')?.get?.(parentId) ?? parentAgent;
  if (parsed.wake) {
    if (typeof liveParent?.followup === 'function') {
      liveParent.followup(Object.freeze({
        id: randomUUID(),
        role: 'user',
        content: Object.freeze([Object.freeze({ type: 'text', text: digest.digestText })]),
        source: Object.freeze({ kind: 'user', rpcId: `merge-${randomUUID()}` }),
      }));
    } else {
      const controller = ctx?.get?.('sessionController');
      if (typeof controller?.prompt !== 'function') {
        return { kind: 'error', text: '无法唤醒当前主会话以投递合并摘要。' };
      }
      await deliver(controller, parentId, digest.digestText, 5_000, { requestIdPrefix: 'merge-', mode: 'queue' });
    }
  } else if (typeof liveParent?.inject === 'function') {
    liveParent.inject({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: digest.digestText }],
      source: { kind: 'plugin:codex-conductor' },
    });
  } else {
    return { kind: 'error', text: '当前主会话不支持静默注入，请加 --wake 重试。' };
  }

  try {
    writeMergeCursor(stateDirectory, cursorKey, digest.nextIndex);
  } catch {}

  return {
    kind: 'success',
    text: [
      `已合并会话：${digest.title ? `${digest.title}（${parsed.sessionId}）` : parsed.sessionId}`,
      `范围：${parsed.all ? '全量' : prevIndex > 0 ? '增量' : '首次'}（提问 ${digest.userCount} 条、回复 ${digest.assistantCount} 条${digest.files.length ? `、涉及文件 ${digest.files.length} 个` : ''}）`,
      parsed.wake ? '已立即唤醒当前主对话处理这份汇总。' : '已静默写入当前主对话上下文，你发下一条消息时主对话会自动看到（加 --wake 可立刻让主对话处理）。',
    ].join('\n'),
  };
}

export async function deriveSession({
  ctx,
  from,
  parentAgent,
  args,
  stateDirectory,
  purposeStore,
  intentStore = null,
  mergeHealthStore = null,
  autoResolveStore = null,
  activeGeminiWrites = null,
  conductor = null,
  aliases,
  workspaces,
  sessionRead = () => false,
  deliverWaitMs = 5_000,
  plain = false,
  mode = 'full',
  direct = false,
  goal = false,
  onBeforeDeliver = null,
  quote = null,
  attachments = [],
  via = 'plain',
}) {
  if (!validSessionId(from)) {
    throw new Error('codex_derive_session: 需要有效的当前会话 ID。');
  }
  if (!stateDirectory || !purposeStore) {
    throw new Error('codex_derive_session: 需要插件状态目录与目的存储。');
  }
  const validated = validateDeriveArgs(args, { requireContext: !plain });
  const controller = ctx?.get?.('sessionController');
  if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
    throw new Error('codex_derive_session: sessionController 不可用，无法派生新会话。');
  }

  let agentA = parentAgent;
  if ((!agentA?.session?.header || !Array.isArray(agentA?.session?.log)) && typeof controller.resolveAgent === 'function') {
    try {
      const resolved = await controller.resolveAgent(from);
      if (resolved?.agent) agentA = resolved.agent;
    } catch {}
  }

  const sessionRecord = ctx?.get?.('sessions')?.get?.(from);
  const header = agentA?.session?.header ?? sessionRecord?.header ?? {};
  const cwd = typeof header.cwd === 'string' && header.cwd.trim() ? header.cwd : undefined;
  const agentPreset = resolveAgentPreset(agentA, sessionRecord);
  const fromTitle = titleOf(agentA) ?? (typeof sessionRecord?.title === 'string' ? sessionRecord.title : undefined);

  const at = new Date().toISOString();
  const query = ctx?.get?.('sessionQuery');
  const readSession = typeof query?.readSession === 'function' ? (id) => query.readSession(id) : undefined;
  let transcripts;
  let transcriptError;
  try {
    transcripts = await exportParentTranscripts({ stateDirectory, aliases, from, agentA, readSession, at });
  } catch (error) {
    transcriptError = String(error?.message ?? error);
  }

  // Create child session with identical cwd and agentPreset; never modify parent session.
  let to;
  try {
    const created = await controller.create({
      ...(cwd ? { cwd } : {}),
      ...(agentPreset ? { agentPreset } : {}),
    });
    to = created?.sessionId;
    if (!validSessionId(to)) throw new Error('sessionController.create 未返回有效的会话 ID');
  } catch (error) {
    return {
      status: 'failed',
      stage: 'create',
      error: `创建派生会话失败：${error?.message ?? error}`,
      session_id: null,
      title: validated.purpose,
      purpose: validated.purpose,
      parent_id: from,
      base: validated.base,
    };
  }

  const { project } = findGitRoot(cwd ?? '');
  let purposeError;
  try {
    purposeStore.set(to, { purpose: validated.purpose, project: project || null, parentId: from });
  } catch (error) {
    purposeError = String(error?.message ?? error);
  }

  // Inherit the complete intent ledger without mutating or freezing the parent (skipped in lightweight ask mode).
  let inheritedIntents = [];
  const effectiveIntentStore = mode === 'ask' ? null : (intentStore ?? (stateDirectory ? createIntentStore(stateDirectory) : null));
  if (effectiveIntentStore) {
    try {
      const resolvedActiveGeminiWrites = typeof activeGeminiWrites === 'function'
        ? activeGeminiWrites()
        : activeGeminiWrites;
      const snap = await buildSessionIntents({
        sessionId: from,
        stateDirectory,
        intentStore: effectiveIntentStore,
        mergeHealthStore,
        autoResolveStore,
        aliases,
        ctx,
        conductor,
        ...(Array.isArray(resolvedActiveGeminiWrites) ? { activeGeminiWrites: resolvedActiveGeminiWrites } : {}),
        includeJobIds: true,
      });
      if (Array.isArray(snap?.intents) && snap.intents.length > 0) {
        const statesById = new Map(snap.intents.map((i) => [i.id, i.state]));
        const snapshotById = new Map(snap.intents.map((i) => [i.id, i]));
        const keptSnapshots = snap.intents;
        const inheritedJobIds = [];
        const inheritedJobLinks = {};
        for (const item of keptSnapshots) {
          if (['done', 'dropped'].includes(item.state)) continue;
          for (const jid of snap.job_ids_by_intent?.[item.id] ?? []) {
            if (typeof jid === 'string' && jid) {
              inheritedJobIds.push(jid);
              inheritedJobLinks[jid] = item.id;
            }
          }
        }
        const inheritedEntry = effectiveIntentStore.inherit(from, to, {
          aliases,
          statesById,
          snapshotById,
          inheritedJobIds,
          inheritedJobLinks,
          mode: 'derive',
        });
        const keptById = new Map((inheritedEntry?.intents ?? []).map((i) => [i.id, i]));
        inheritedIntents = keptSnapshots
          .filter((i) => keptById.has(i.id))
          .map((i) => ({
            ...i,
            depends_on: [...(keptById.get(i.id)?.depends_on ?? i.depends_on ?? [])],
          }));
      }
    } catch {}
  }

  const titleStep = await renameSession(controller, to, validated.purpose);
  const placed = await placeInWorkspace(typeof workspaces === 'function' ? workspaces() : workspaces, from, to, { copyPin: false });

  const normalizedAttachments = Array.isArray(attachments) ? attachments : [];
  const promptText = buildDerivePrompt({
    from,
    fromTitle,
    purpose: validated.purpose,
    task: validated.task,
    context: plain
      ? plainDeriveContext({ parentPurpose: purposeStore.resolve?.(from, { aliases })?.purpose, hasIntents: inheritedIntents.length > 0, mode, via, direct: Boolean(direct) })
      : validated.context,
    base: validated.base,
    cwd,
    transcripts,
    transcriptError,
    sessionRead: typeof sessionRead === 'function' ? Boolean(sessionRead()) : Boolean(sessionRead),
    inheritedIntents,
    mode,
    direct: Boolean(direct),
    goal: Boolean(goal),
    quote,
    attachmentCount: normalizedAttachments.length,
  });

  if (typeof onBeforeDeliver === 'function') {
    try { await onBeforeDeliver(to); } catch {}
  }

  const delivery = await deliverWithAttachments({
    ctx,
    controller,
    sessionId: to,
    text: promptText,
    attachments: normalizedAttachments,
    waitMs: deliverWaitMs,
  });

  const ownTranscript = transcripts?.find((t) => t.sessionId === from && t.file)?.file;
  const baseReceipt = {
    session_id: to,
    title: validated.purpose,
    purpose: validated.purpose,
    parent_id: from,
    project: project || null,
    cwd: cwd ?? null,
    agent_preset: agentPreset ?? null,
    base: validated.base,
    mode,
    ...(direct ? { direct: true } : {}),
    ...(goal ? { goal: true } : {}),
    ...(normalizedAttachments.length ? { attachment_count: normalizedAttachments.length } : {}),
    ...(quote ? { has_quote: true } : {}),
    delivered: delivery.delivered,
    renamed: titleStep === 'set',
    ...(titleStep !== 'set' ? { rename_status: titleStep } : {}),
    ...(placed?.workspace ? { workspace: placed.workspace } : {}),
    ...(ownTranscript ? { transcript_path: ownTranscript } : {}),
    ...(transcriptError ? { transcript_error: transcriptError } : {}),
    ...(purposeError ? { purpose_error: purposeError } : {}),
    ...(inheritedIntents.length ? {
      inherited_intents: inheritedIntents.map(({ id, tag, state, state_label }) => ({ id, tag, state, state_label })),
    } : {}),
  };

  if (delivery.delivered === 'failed') {
    return {
      status: 'failed',
      stage: 'prompt',
      error: `新会话 ${to}（标题：${validated.purpose}）已创建，但发送首条消息失败：${delivery.deliverError}`,
      deliver_error: delivery.deliverError,
      ...baseReceipt,
      note: `会话 ${to} 已建好并记入目的列表，但首条消息未能送达；可打开该会话直接发送任务。`,
    };
  }

  if (purposeError) {
    return {
      status: 'failed',
      stage: 'purpose',
      error: `新会话 ${to} 已创建并发送首条消息，但写入目的记录失败：${purposeError}`,
      ...baseReceipt,
    };
  }

  return {
    status: 'ok',
    ...baseReceipt,
  };
}

export async function steerDeriveSession({ ctx, sessionId, task, deliverWaitMs = 5_000 }) {
  if (!validSessionId(sessionId)) {
    throw Object.assign(new Error('会话编号不正确，请刷新侧栏后重试。'), { status: 400 });
  }
  if (typeof task !== 'string' || !task.trim()) {
    throw Object.assign(new Error('请先输入新目的描述后再提交。'), { status: 400 });
  }
  const cleanTask = task.trim();
  if (Array.from(cleanTask).length > DERIVE_PANEL_TASK_MAX_CHARS) {
    throw Object.assign(new Error(`新目的描述不能超过 ${DERIVE_PANEL_TASK_MAX_CHARS} 个字，请精简后重试。`), { status: 400 });
  }
  const controller = ctx?.get?.('sessionController');
  if (!controller || typeof controller.prompt !== 'function') {
    throw Object.assign(new Error('当前环境暂时无法向会话发送派生指令，请稍后重试。'), { status: 503 });
  }
  const text = buildDeriveSteerMessage(cleanTask);
  const delivery = await deliver(controller, sessionId, text, deliverWaitMs, {
    requestIdPrefix: 'derive-steer-',
    mode: 'steer',
  });
  if (delivery.delivered === 'failed') {
    const notFound = /not.?found/i.test(delivery.deliverError || '');
    throw Object.assign(
      new Error(notFound
        ? '找不到对应的原会话，请刷新侧栏后重试。'
        : `向原会话发送派生指令失败（${delivery.deliverError}），请检查会话状态后重试。`),
      { status: notFound ? 404 : 502 },
    );
  }
  return { steered: true, sessionId, delivered: delivery.delivered };
}

// ── 子代理历史浏览、完整对话查看与原地追问（/ds show、/ds ask 及桌面端面板共用） ──

const SUBAGENT_NOISE_SOURCES = new Set([
  'hooks-codex',
  'tool-contract-guard',
  'tool-result-loop-guard',
  'hindsight-crossbank',
  'hindsight-memory',
  'repeat-tool-reminder',
  'system',
  'runtime-context',
]);

export function parseDeriveSubcommand(rawInput) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) return null;
  if (isDeriveStatusQuery(trimmed)) return { action: 'list' };

  const showMatch = trimmed.match(/^(?:show|view|log|logs|history|查看|看|历史)(?:\s+([\s\S]*))?$/i);
  if (showMatch) {
    const rest = String(showMatch[1] ?? '').trim();
    const tokens = rest ? rest.split(/\s+/).filter(Boolean) : [];
    let full = false;
    let target = null;
    for (const tok of tokens) {
      if (/^(?:--full|-f|--all|全文|完整)$/i.test(tok)) {
        full = true;
      } else if (!target) {
        target = tok;
      }
    }
    return { action: 'show', target, full };
  }

  const askMatch = trimmed.match(/^(?:ask|reply|cont|continue|followup|追问|继续|回复)(?:\s+([\s\S]*))?$/i);
  if (askMatch) {
    const rest = String(askMatch[1] ?? '').trim();
    if (!rest) return { action: 'ask', target: null, prompt: '' };
    const firstSpace = rest.search(/\s/);
    if (firstSpace < 0) return { action: 'ask', target: rest, prompt: '' };
    const target = rest.slice(0, firstSpace).trim();
    const prompt = rest.slice(firstSpace + 1).trim();
    return { action: 'ask', target, prompt };
  }

  const batchMatch = trimmed.match(/^(?:batch|parallel|批|批量|并行)(?:\s+([\s\S]*))?$/i);
  if (batchMatch) {
    return { action: 'batch', body: String(batchMatch[1] ?? '').trim() };
  }

  const drainMatch = trimmed.match(/^(?:drain|并|并发队列|队列并行|转并发)(?:\s+([\s\S]*))?$/i);
  if (drainMatch) {
    const tokens = String(drainMatch[1] ?? '').trim().split(/\s+/).filter(Boolean);
    let wake = false;
    let direct = null;
    let goal = false;
    for (const tok of tokens) {
      if (/^(?:--wake|-w|唤醒)$/i.test(tok)) wake = true;
      else if (/^(?:--goal|-g|跑到底)$/i.test(tok)) goal = true;
      else if (/^(?:--ds|--direct)$/i.test(tok)) direct = true;
      else if (/^(?:--conductor|--gemini)$/i.test(tok)) direct = false;
    }
    return { action: 'drain', wake, direct, goal };
  }

  if (/^(?:queue|排队|查看队列)$/i.test(trimmed)) {
    return { action: 'queue' };
  }

  // /ds goal <编号或名称> [status|resume|pause|clear|<新目标>]（注意“目标：...”无空格冒号仍走 GOAL_WORD_PREFIX）
  const goalCtrlMatch = trimmed.match(/^(?:goal|目标)\s+(\S+)(?:\s+([\s\S]*))?$/i);
  if (goalCtrlMatch) {
    const target = String(goalCtrlMatch[1] ?? '').trim();
    const rest = String(goalCtrlMatch[2] ?? '').trim();
    const lower = rest.toLowerCase();
    let subAction = 'status';
    let objective = '';
    if (!rest || ['status', '状态', '查看'].includes(lower)) subAction = 'status';
    else if (['resume', '继续', '恢复', '开', 'start'].includes(lower)) subAction = 'resume';
    else if (['pause', '暂停', '停'].includes(lower)) subAction = 'pause';
    else if (['clear', '清除', '取消', 'stop', '停止'].includes(lower)) subAction = 'clear';
    else {
      subAction = 'create';
      objective = rest;
    }
    return { action: 'goal', target, subAction, objective };
  }

  return null;
}

export const BATCH_MAX_TASKS = 10;

export function parseBatchTasks(rawBody, { maxTasks = BATCH_MAX_TASKS } = {}) {
  const raw = String(rawBody ?? '').trim();
  const opts = { wake: false, goal: false, direct: null, forceFork: false, provider: null, tasks: [] };
  if (!raw) return opts;

  const stripLeadingFlags = (line) => {
    let rest = line.trim();
    while (rest) {
      const m = rest.match(/^(--wake|-w|--goal|-g|--fresh|--spawn|--fork|--ds|--direct|--conductor|--gemini)(?=\s|$)/i);
      if (!m) break;
      const flag = m[1].toLowerCase();
      if (flag === '--wake' || flag === '-w') opts.wake = true;
      else if (flag === '--goal' || flag === '-g') opts.goal = true;
      else if (flag === '--fresh' || flag === '--spawn') opts.provider = 'spawn';
      else if (flag === '--fork') { opts.provider = 'fork'; opts.forceFork = true; }
      else if (flag === '--ds' || flag === '--direct') opts.direct = true;
      else if (flag === '--conductor' || flag === '--gemini') opts.direct = false;
      rest = rest.slice(m[0].length).trim();
    }
    return rest;
  };

  const rawLines = raw.split(/\r?\n/);
  rawLines[0] = stripLeadingFlags(rawLines[0] ?? '');
  const cleanLines = rawLines
    .map((l) => l.trim().replace(/^(?:\d+[.、)）]|[-*•])\s*/, '').trim())
    .filter(Boolean);

  let tasks = cleanLines;
  if (tasks.length === 1) {
    const split = tasks[0]
      .split(/\s*(?:；|;|\|\||\s\|\s)\s*/)
      .map((s) => s.trim().replace(/^(?:\d+[.、)）]|[-*•])\s*/, '').trim())
      .filter(Boolean);
    if (split.length >= 2) tasks = split;
  }

  opts.tasks = tasks.slice(0, maxTasks);
  return opts;
}

function extractInboxTextAndAttachments(msg) {
  const blocks = Array.isArray(msg?.content) ? msg.content : [];
  const textParts = [];
  const attachments = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      textParts.push(b.text.trim());
    } else if (b.type && b.type !== 'text') {
      attachments.push(b);
    }
  }
  return { text: textParts.join('\n').trim(), attachments };
}

function isHumanInboxMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role && msg.role !== 'user') return false;
  const kind = msg.source?.kind;
  if (kind && kind !== 'user') return false;
  const { text, attachments } = extractInboxTextAndAttachments(msg);
  if (!text && !attachments.length) return false;
  if (text && isInjectedNoiseUserMessage(msg, text)) return false;
  return true;
}

export function inspectParentQueuedMessages(agent) {
  const nextTurn = Array.isArray(agent?.inbox?.nextTurn) ? agent.inbox.nextTurn : [];
  const out = [];
  for (let i = 0; i < nextTurn.length; i++) {
    const msg = nextTurn[i];
    if (!isHumanInboxMessage(msg)) continue;
    const { text, attachments } = extractInboxTextAndAttachments(msg);
    out.push({
      id: typeof msg.id === 'string' && msg.id ? msg.id : `idx-${i}`,
      index: i,
      text,
      preview: summarizeForBoard(text || `[${attachments.length} 个附件]`, 90),
      attachmentCount: attachments.length,
      attachments,
    });
  }
  return out;
}

export function removeParentQueuedMessages(agent, messageIds = null) {
  const inbox = agent?.inbox;
  if (!inbox || !Array.isArray(inbox.nextTurn) || typeof inbox.splice !== 'function') return [];
  const idSet = Array.isArray(messageIds) && messageIds.length > 0 ? new Set(messageIds) : null;
  const current = inspectParentQueuedMessages(agent);
  const selected = idSet ? current.filter((item) => idSet.has(item.id)) : current;
  if (!selected.length) return [];

  // Splice from highest index downward so indices stay stable
  const byIndexDesc = [...selected].sort((a, b) => b.index - a.index);
  for (const item of byIndexDesc) {
    inbox.splice('next-turn', item.index, 1, []);
  }
  return selected;
}

export function createSubagentBatchTracker({ maxBatches = 40 } = {}) {
  let seqCounter = 0;
  const batches = [];
  const childToBatch = new Map();

  return {
    createBatch({ parentId, direct = false, goal = false, wake = false, items = [], startedAt = Date.now() }) {
      seqCounter += 1;
      const batch = {
        id: `B${seqCounter}`,
        parentId,
        direct: Boolean(direct),
        goal: Boolean(goal),
        wake: Boolean(wake),
        startedAt,
        finishedAt: null,
        items: items.map((it) => ({
          seq: it.seq ?? null,
          childId: it.childId,
          name: it.name ?? null,
          title: it.title || '并行任务',
          status: 'running',
          stopReason: null,
          summary: '',
          output: '',
          finishedAt: null,
        })),
      };
      for (const it of batch.items) {
        if (it.childId) childToBatch.set(it.childId, batch);
      }
      batches.push(batch);
      if (batches.length > maxBatches) {
        const dropped = batches.shift();
        for (const it of dropped?.items ?? []) childToBatch.delete(it.childId);
      }
      return batch;
    },
    replaceChildId(oldChildId, newChildId, newName = null) {
      const batch = childToBatch.get(oldChildId);
      if (!batch) return null;
      const item = batch.items.find((it) => it.childId === oldChildId);
      if (!item) return null;
      childToBatch.delete(oldChildId);
      item.childId = newChildId;
      if (newName) item.name = newName;
      childToBatch.set(newChildId, batch);
      return batch;
    },
    recordItemSettled(childId, { status = 'completed', stopReason = 'completed', summary = '', output = '', finishedAt = Date.now() } = {}) {
      const batch = childToBatch.get(childId);
      if (!batch || batch.finishedAt !== null) return null;
      const item = batch.items.find((it) => it.childId === childId);
      if (!item) return null;
      item.status = status;
      item.stopReason = stopReason;
      item.summary = summary || summarizeForBoard(output, 160);
      item.output = output || summary || '';
      item.finishedAt = finishedAt;
      if (batch.items.some((it) => it.status === 'running')) return null;
      batch.finishedAt = finishedAt;
      for (const it of batch.items) childToBatch.delete(it.childId);
      return batch;
    },
    listForParent(parentId) {
      return batches.filter((b) => b.parentId === parentId);
    },
  };
}

export function formatBatchSummaryCard(batch, { finishedAt = Date.now() } = {}) {
  const items = Array.isArray(batch?.items) ? batch.items : [];
  const total = items.length;
  const okCount = items.filter((it) => it.status === 'completed').length;
  const dur = formatDurationZh((batch?.finishedAt || finishedAt) - (Number(batch?.startedAt) || finishedAt));
  const execLabel = `${batch?.direct ? 'DeepSeek 直接执行' : '指挥 Gemini'}${batch?.goal ? '｜Goal 跑到底' : ''}`;
  const allOk = okCount === total && total > 0;
  const header = `📦 批次并发已完成（${okCount}/${total} 成功｜总用时 ${dur}｜${execLabel}）`;
  const lines = [header, '全部子代理结论已合并汇回主对话：'];

  const perItemLimit = Math.max(400, Math.floor(3200 / Math.max(1, total)));
  for (const it of items) {
    const icon = it.status === 'completed' ? '✅' : it.status === 'aborted' ? '⚠️' : '❌';
    const seqBadge = Number.isInteger(it.seq) && it.seq > 0 ? `#${it.seq}` : (it.name || String(it.childId || '').slice(0, 8));
    lines.push('', `### ${icon} ${seqBadge} ${it.title}`);
    const body = clipText(it.output || it.summary || '（无正文输出）', perItemLimit);
    lines.push(body);
  }
  return {
    kind: allOk ? 'success' : (okCount > 0 ? 'success' : 'error'),
    text: lines.join('\n'),
    okCount,
    total,
  };
}

function normalizeActivityStatus(activity, fallbackStatus) {
  if (activity === 'running') return 'running';
  if (fallbackStatus && fallbackStatus !== 'running') return fallbackStatus;
  if (activity === 'idle') return 'completed';
  if (activity === 'error' || activity === 'failed') return 'error';
  if (activity === 'aborted' || activity === 'stopped') return 'aborted';
  return fallbackStatus || 'completed';
}

function resolveRootSessionId({ ctx, sessionId, deriveRunStore }) {
  let cur = sessionId;
  const visited = new Set([cur]);
  for (let depth = 0; depth < 12; depth++) {
    let parent = null;
    if (typeof deriveRunStore?.parentOfChild === 'function') {
      parent = deriveRunStore.parentOfChild(cur);
    }
    if (!parent) {
      try {
        const sess = ctx?.get?.('sessions')?.get?.(cur) ?? ctx?.get?.('agents')?.get?.(cur)?.session;
        if (typeof sess?.header?.parentSession === 'string' && sess.header.parentSession) {
          parent = sess.header.parentSession;
        }
      } catch {}
    }
    if (!parent) {
      try {
        const ag = ctx?.get?.('agents')?.get?.(cur);
        const root = ag && ctx?.get?.('subagents')?.rootOf?.(ag);
        const rootId = typeof root === 'string' ? root : (root?.id ?? root?.session?.header?.id);
        if (typeof rootId === 'string' && rootId && rootId !== cur) parent = rootId;
      } catch {}
    }
    if (!parent || visited.has(parent)) break;
    visited.add(parent);
    cur = parent;
  }
  return cur;
}

export async function listSessionSubagents({ ctx, parentId, deriveRunStore, pendingFollowupQueues = null, signal } = {}) {
  if (typeof parentId !== 'string' || !parentId) return [];
  const rootId = resolveRootSessionId({ ctx, sessionId: parentId, deriveRunStore });
  const byId = new Map();

  const tracked = typeof deriveRunStore?.listForParent === 'function' ? deriveRunStore.listForParent(rootId) : [];
  for (const run of tracked) {
    if (!run?.childId) continue;
    byId.set(run.childId, {
      childId: run.childId,
      parentId: run.parentId ?? rootId,
      seq: Number.isInteger(run.seq) ? run.seq : null,
      name: run.name || null,
      title: run.title || '并行任务',
      provider: run.provider || 'spawn',
      mode: 'continuable',
      direct: Boolean(run.direct),
      goal: Boolean(run.goal),
      status: run.status || 'completed',
      stopReason: run.stopReason ?? null,
      startedAt: Number(run.startedAt) || null,
      finishedAt: Number(run.finishedAt) || null,
      summary: run.summary || '',
      depth: 1,
      nativeOnly: false,
    });
  }

  const subagentsSvc = ctx?.get?.('subagents');
  if (typeof subagentsSvc?.listDescendants === 'function') {
    try {
      const descendants = await subagentsSvc.listDescendants(rootId, signal);
      if (Array.isArray(descendants)) {
        let idx = 0;
        for (const item of descendants) {
          idx += 1;
          if (!item || item.kind !== 'child' || typeof item.id !== 'string' || !item.id) continue;
          const prev = byId.get(item.id);
          const mode = typeof item.mode === 'string' && item.mode ? item.mode : (prev?.mode ?? 'continuable');
          const activity = typeof item.activity === 'string' ? item.activity : undefined;
          const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : null;
          if (prev) {
            prev.name = prev.name || item.name || null;
            prev.mode = mode;
            prev.depth = Number.isInteger(item.depth) ? item.depth : prev.depth;
            prev.parentId = item.parentId || prev.parentId;
            if (activity) prev.status = normalizeActivityStatus(activity, prev.status);
            if (!prev.title && label) prev.title = label;
          } else {
            byId.set(item.id, {
              childId: item.id,
              parentId: item.parentId || parentId,
              seq: null,
              name: item.name || null,
              title: label || item.name || `子代理 ${idx}`,
              provider: item.provider || 'native',
              mode,
              direct: false,
              goal: false,
              status: normalizeActivityStatus(activity, 'completed'),
              stopReason: null,
              startedAt: Number(item.createdAt) || null,
              finishedAt: null,
              summary: '',
              depth: Number.isInteger(item.depth) ? item.depth : 1,
              nativeOnly: true,
            });
          }
        }
      }
    } catch {}
  }

  // Also check live agents map for any running children not yet reflected in descendants
  try {
    const liveAgents = ctx?.get?.('agents')?.list?.() ?? [];
    for (const ag of liveAgents) {
      const hdr = ag?.session?.header;
      if (!hdr?.id || hdr.parentSession !== rootId) continue;
      const prev = byId.get(hdr.id);
      if (prev) {
        if (ag.status === 'running') prev.status = 'running';
      } else {
        byId.set(hdr.id, {
          childId: hdr.id,
          parentId,
          seq: null,
          name: null,
          title: hdr.title || hdr.id.slice(0, 8),
          provider: 'native',
          mode: 'continuable',
          direct: false,
          goal: false,
          status: ag.status === 'running' ? 'running' : 'completed',
          stopReason: null,
          startedAt: Number(hdr.createdAt) || null,
          finishedAt: null,
          summary: '',
          depth: Number(hdr.delegationDepth) || 1,
          nativeOnly: true,
        });
      }
    }
  } catch {}

  const items = [...byId.values()];
  // Enrich each subagent with its live queued follow-up messages + live Goal state
  const agentsSvc = ctx?.get?.('agents');
  const goalsSvc = ctx?.get?.('goals');
  for (const item of items) {
    const previews = [];
    const seenTexts = new Set();
    let goalState = null;
    try {
      const liveChild = agentsSvc?.get?.(item.childId);
      const childQueued = inspectParentQueuedMessages(liveChild);
      for (const q of childQueued) {
        if (q.preview && !seenTexts.has(q.preview)) {
          seenTexts.add(q.preview);
          previews.push(q.preview);
        }
      }
      if (liveChild?.status === 'running') item.status = 'running';
      if (liveChild && typeof goalsSvc?.get === 'function') {
        const g = goalsSvc.get(liveChild);
        if (g && typeof g === 'object') {
          goalState = {
            id: g.id ?? null,
            revision: g.revision ?? null,
            objective: g.objective ?? '',
            phase: g.phase ?? 'active',
            activation: g.activation ?? 'disarmed',
            roundsStarted: Number(g.roundsStarted) || 0,
            maxGoalRounds: Number(g.maxGoalRounds) || 0,
          };
          item.goal = g.phase !== 'complete';
        }
      }
    } catch {}
    item.goalState = goalState;
    if (pendingFollowupQueues && typeof pendingFollowupQueues.get === 'function') {
      const trackedQ = pendingFollowupQueues.get(item.childId);
      if (Array.isArray(trackedQ) && trackedQ.length > 0) {
        // Items beyond the currently executing turn are queued waiting
        const waiting = item.status === 'running' ? trackedQ.slice(1) : trackedQ;
        for (const entry of waiting) {
          const p = summarizeForBoard(entry?.prompt || '', 90);
          if (p && !seenTexts.has(p)) {
            seenTexts.add(p);
            previews.push(p);
          }
        }
      }
    }
    item.queuedCount = previews.length;
    item.queuedPreviews = previews;
  }

  items.sort((a, b) => {
    const runDiff = (b.status === 'running' ? 1 : 0) - (a.status === 'running' ? 1 : 0);
    if (runDiff !== 0) return runDiff;
    const tDiff = (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0);
    if (tDiff !== 0) return tDiff;
    const sDiff = (Number(b.seq) || 0) - (Number(a.seq) || 0);
    if (sDiff !== 0) return sDiff;
    return String(b.name || b.childId).localeCompare(String(a.name || a.childId), undefined, { numeric: true });
  });
  return items;
}

export function resolveSubagentTarget(subagents, target) {
  const list = Array.isArray(subagents) ? subagents : [];
  if (!list.length) return null;
  const raw = String(target ?? '').trim();
  if (!raw) return list[0];

  const numMatch = raw.match(/^#?(\d+)$/);
  if (numMatch) {
    const num = Number(numMatch[1]);
    const bySeq = list.find((s) => Number(s.seq) === num);
    if (bySeq) return bySeq;
    const byAgentName = list.find((s) => String(s.name || '').toLowerCase() === `agent-${num}`);
    if (byAgentName) return byAgentName;
  }

  const lower = raw.toLowerCase();
  const exactName = list.find((s) => String(s.name || '').toLowerCase() === lower);
  if (exactName) return exactName;

  const exactId = list.find((s) => String(s.childId || '').toLowerCase() === lower);
  if (exactId) return exactId;

  if (lower.length >= 4) {
    const prefixMatches = list.filter((s) => String(s.childId || '').toLowerCase().startsWith(lower));
    if (prefixMatches.length === 1) return prefixMatches[0];
  }
  return null;
}

function cleanSubagentUserPrompt(text) {
  let raw = String(text ?? '').trim();
  if (!raw) return '';
  raw = raw
    .replace(/^Agent\s+[^\r\n]+?\s+sent a message:\s*/i, '')
    .replace(/\s*Your final answer is delivered automatically if your parent is still online\.[\s\S]*$/i, '')
    .trim();
  if (!raw) return '';
  if (raw.startsWith('# 主对话并行子代理任务：') || raw.startsWith('# 派生')) {
    const taskMatch = raw.match(/## 任务描述\r?\n([\s\S]*?)(?:\r?\n## |$)/);
    const quoteMatch = raw.match(/## 引用自原对话的内容\r?\n([\s\S]*?)(?:\r?\n## |$)/);
    const parts = [];
    if (taskMatch?.[1]?.trim()) parts.push(taskMatch[1].trim());
    if (quoteMatch?.[1]?.trim()) parts.push(`【引用】\n${quoteMatch[1].trim()}`);
    if (parts.length) return parts.join('\n\n');
  }
  return raw;
}

function isInjectedNoiseUserMessage(data, text) {
  const kind = data?.source?.kind;
  if (typeof kind === 'string' && SUBAGENT_NOISE_SOURCES.has(kind)) return true;
  if (!text) return true;
  if (/^<(?:skill_content|system-reminder|hindsight_cross_bank_memory|hindsight_memory)\b/i.test(text)) return true;
  if (/^\[本机工具契约\s+v\d+\]/.test(text)) return true;
  if (/^This session may have run before\. Call mcp__context-mode/.test(text)) return true;
  return false;
}

function summarizeToolArg(name, argsRaw) {
  try {
    const obj = typeof argsRaw === 'string' ? JSON.parse(argsRaw) : (argsRaw && typeof argsRaw === 'object' ? argsRaw : null);
    if (!obj) return '';
    const pick = obj.command ?? obj.pattern ?? obj.path ?? obj.query ?? obj.url ?? obj.task ?? obj.file ?? '';
    if (typeof pick === 'string' && pick.trim()) return clipText(pick.trim().replace(/\s+/g, ' '), 90);
  } catch {}
  return '';
}

export async function readSubagentTranscript({ ctx, childId, signal, maxMessages = 80, maxCharsPerMessage } = {}) {
  if (typeof childId !== 'string' || !childId) {
    return { childId: '', title: null, mode: null, totalEvents: 0, totalMessages: 0, messages: [], truncated: false };
  }
  let events = [];
  let inheritedEventCount = 0;
  let header = null;

  const query = ctx?.get?.('sessionQuery');
  if (typeof query?.readSurface === 'function') {
    try {
      const surface = await query.readSurface(childId);
      header = surface?.session ?? null;
      inheritedEventCount = Number(surface?.inheritedEventCount) || 0;
      if (Array.isArray(surface?.events)) events = surface.events;
    } catch {}
  }
  if (!events.length && typeof query?.listEvents === 'function') {
    try {
      const records = await query.listEvents(childId);
      if (Array.isArray(records)) events = records.map((r) => r?.event ?? r).filter(Boolean);
    } catch {}
  }
  if (!events.length) {
    const liveSess = ctx?.get?.('sessions')?.get?.(childId) ?? ctx?.get?.('agents')?.get?.(childId)?.session;
    if (liveSess) {
      header = header ?? liveSess.header ?? null;
      inheritedEventCount = Number(liveSess.inheritedEventCount) || inheritedEventCount;
      if (typeof liveSess.ownEvents === 'function') {
        events = liveSess.ownEvents();
        inheritedEventCount = 0;
      } else if (typeof liveSess.snapshotEvents === 'function') {
        events = liveSess.snapshotEvents();
      } else if (Array.isArray(liveSess.events)) {
        events = liveSess.events;
      } else if (Array.isArray(liveSess.log)) {
        events = liveSess.log;
      }
    }
  }
  signal?.throwIfAborted?.();

  let title = header?.title ?? null;
  let mode = null;
  const messages = [];
  let pendingToolCalls = [];
  let pendingReasoning = '';

  const flushAssistant = ({ text, toolCalls, reasoning, time, seq }) => {
    const cleanText = clipText(text, maxCharsPerMessage ?? SUBAGENT_RESULT_LIMIT);
    const mergedTools = [...pendingToolCalls, ...(toolCalls ?? [])];
    const cleanReasoning = clipText(reasoning || pendingReasoning, 300);
    pendingToolCalls = [];
    pendingReasoning = '';
    if (!cleanText && !mergedTools.length) return;
    messages.push({
      role: 'assistant',
      text: cleanText,
      ...(cleanReasoning ? { reasoningPreview: cleanReasoning } : {}),
      toolCalls: mergedTools,
      time: time ?? null,
      seq: seq ?? null,
    });
  };

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (Number.isInteger(ev.seq) && ev.seq < inheritedEventCount) continue;
    if (ev.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
      title = ev.data.title.trim();
      continue;
    }
    if (ev.type === 'subagent/descriptor' && typeof ev.data?.mode === 'string') {
      mode = ev.data.mode;
      if (!title && typeof ev.data?.label === 'string' && ev.data.label.trim()) title = ev.data.label.trim();
      continue;
    }
    if (ev.type === 'user/message') {
      if (pendingToolCalls.length) flushAssistant({ text: '', toolCalls: [], reasoning: '', time: ev.time, seq: ev.seq });
      const data = ev.data ?? {};
      const blocks = Array.isArray(data.content) ? data.content : [];
      const rawText = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
      if (isInjectedNoiseUserMessage(data, rawText)) continue;
      const cleaned = cleanSubagentUserPrompt(rawText);
      if (!cleaned) continue;
      messages.push({
        role: 'user',
        text: clipText(cleaned, maxCharsPerMessage ?? 6000),
        time: ev.time ?? null,
        seq: ev.seq ?? null,
      });
      continue;
    }
    if (ev.type === 'assistant/message') {
      const msg = ev.data?.message ?? ev.data;
      const blocks = Array.isArray(msg?.content) ? msg.content : [];
      const textParts = [];
      const toolCalls = [];
      let reasoning = '';
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          textParts.push(b.text.trim());
        } else if (b.type === 'reasoning' && typeof b.text === 'string' && b.text.trim()) {
          reasoning = b.text.trim();
        } else if (b.type === 'tool-call' || b.type === 'toolCall' || b.type === 'tool_use') {
          const toolName = String(b.name ?? '').trim();
          if (toolName) toolCalls.push({ name: toolName, summary: summarizeToolArg(toolName, b.arguments ?? b.input) });
        }
      }
      const joinedText = textParts.join('\n\n').trim();
      if (joinedText) {
        flushAssistant({ text: joinedText, toolCalls, reasoning, time: ev.time, seq: ev.seq });
      } else {
        pendingToolCalls.push(...toolCalls);
        if (reasoning) pendingReasoning = reasoning;
      }
      continue;
    }
    if (ev.type === 'turn/end') {
      const kind = ev.data?.reason?.kind;
      if (pendingToolCalls.length) {
        flushAssistant({ text: '', toolCalls: [], reasoning: '', time: ev.time, seq: ev.seq });
      }
      if (kind && kind !== 'completed') {
        const errMsg = ev.data?.reason?.error?.message || ev.data?.reason?.reason || kind;
        messages.push({
          role: 'error',
          stopReason: kind,
          text: String(errMsg),
          time: ev.time ?? null,
          seq: ev.seq ?? null,
        });
      }
    }
  }
  if (pendingToolCalls.length) {
    flushAssistant({ text: '', toolCalls: [], reasoning: '', time: null, seq: null });
  }

  let goalState = null;
  for (const ev of events) {
    if (ev?.type === 'goal/change') {
      const op = ev.data?.operation;
      if (op === 'clear') {
        goalState = null;
      } else if (ev.data?.goal && typeof ev.data.goal === 'object') {
        const g = ev.data.goal;
        goalState = {
          id: g.id ?? null,
          revision: g.revision ?? null,
          objective: g.objective ?? '',
          phase: g.phase ?? 'active',
          activation: 'disarmed',
          roundsStarted: Number(ev.data?.roundsStarted) || 0,
          maxGoalRounds: Number(g.maxGoalRounds) || 0,
        };
      }
    } else if (ev?.type === 'user/message' && ev.data?.source?.kind === 'goal' && goalState) {
      const r = Number(ev.data?.source?.round);
      if (Number.isFinite(r) && r > goalState.roundsStarted) goalState.roundsStarted = r;
    }
  }
  try {
    const liveChild = ctx?.get?.('agents')?.get?.(childId);
    const liveGoal = liveChild ? ctx?.get?.('goals')?.get?.(liveChild) : null;
    if (liveGoal && typeof liveGoal === 'object') {
      goalState = {
        id: liveGoal.id ?? null,
        revision: liveGoal.revision ?? null,
        objective: liveGoal.objective ?? '',
        phase: liveGoal.phase ?? 'active',
        activation: liveGoal.activation ?? 'disarmed',
        roundsStarted: Number(liveGoal.roundsStarted) || 0,
        maxGoalRounds: Number(liveGoal.maxGoalRounds) || 0,
      };
    }
  } catch {}

  const totalMessages = messages.length;
  const truncated = totalMessages > maxMessages;
  const sliced = truncated ? messages.slice(-maxMessages) : messages;
  return {
    childId,
    title,
    mode,
    goalState,
    totalEvents: events.length,
    totalMessages,
    messages: sliced,
    truncated,
  };
}

export function formatSubagentTranscriptCard(subagent, transcript, { full = false, now = Date.now() } = {}) {
  const s = subagent ?? {};
  const idBadge = Number.isInteger(s.seq) && s.seq > 0
    ? `#${s.seq}${s.name ? ` / ${s.name}` : ''}`
    : (s.name || String(s.childId || '').slice(0, 8));
  const statusMap = { running: '⏳ 运行中', completed: '✅ 已完成', idle: '✅ 已完成', error: '❌ 出错', aborted: '⚠️ 已停止' };
  const statusLabel = statusMap[s.status] ?? s.status ?? '已完成';
  const dur = s.startedAt
    ? formatDurationZh((Number(s.finishedAt) || now) - (Number(s.startedAt) || now))
    : '';
  const title = s.title || transcript?.title || '子代理对话';
  const targetRef = Number.isInteger(s.seq) && s.seq > 0 ? String(s.seq) : (s.name || String(s.childId || '').slice(0, 8));

  const lines = [
    `📜 子代理对话记录 ${idBadge}（${statusLabel}${dur ? `｜用时 ${dur}` : ''}）：${title}`,
    `ID：${s.childId || transcript?.childId || '未知'}`,
  ];

  const msgs = Array.isArray(transcript?.messages) ? transcript.messages : [];
  if (!msgs.length) {
    lines.push('', '（暂未读取到该子代理的对话消息记录。）');
  } else {
    const budget = full ? 11_000 : 4_200;
    const bodyBlocks = [];
    for (const m of msgs) {
      if (m.role === 'user') {
        bodyBlocks.push(`👤 任务/追问：\n${clipText(m.text, full ? 1500 : 600)}`);
      } else if (m.role === 'assistant') {
        const sub = [];
        if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
          const counts = new Map();
          for (const tc of m.toolCalls) counts.set(tc.name, (counts.get(tc.name) || 0) + 1);
          const summary = [...counts.entries()].map(([k, v]) => (v > 1 ? `${k}×${v}` : k)).join('、');
          sub.push(`🔧 调用工具：${summary}`);
        }
        if (m.text) sub.push(`🤖 回复：\n${clipText(m.text, full ? 4500 : 2200)}`);
        if (sub.length) bodyBlocks.push(sub.join('\n'));
      } else if (m.role === 'error') {
        bodyBlocks.push(`❌ 回合结束（${m.stopReason || 'error'}）：${m.text}`);
      }
    }
    const joined = bodyBlocks.join('\n\n────────\n\n');
    const chars = Array.from(joined);
    if (chars.length <= budget) {
      lines.push('', joined);
    } else {
      // Keep the head (initial prompt) and the tail (latest conclusion)
      const headBudget = Math.min(700, Math.floor(budget * 0.25));
      const tailBudget = budget - headBudget;
      lines.push(
        '',
        chars.slice(0, headBudget).join('').trimEnd(),
        `\n…（中间省略 ${chars.length - budget} 字；发送 /ds show ${targetRef} --full 查看更完整记录）…\n`,
        chars.slice(-tailBudget).join('').trimStart(),
      );
    }
  }

  lines.push('', `操作：/ds ask ${targetRef} <继续追问内容>｜/ds list 查看全部子代理`);
  return lines.join('\n');
}

export async function askSubagentFollowup({
  subagents,
  targetSubagent,
  prompt,
  attachments = [],
  onBeforePrompt = null,
  signal,
} = {}) {
  const childId = targetSubagent?.childId;
  if (typeof childId !== 'string' || !childId) {
    return { status: 'failed', error: '缺少目标子代理 ID。' };
  }
  const cleanPrompt = String(prompt ?? '').trim();
  if (!cleanPrompt) {
    return { status: 'failed', error: '追问内容不能为空。' };
  }
  if (targetSubagent?.mode === 'one-shot') {
    return { status: 'failed', error: `子代理 ${targetSubagent.name || childId} 是一次性（one-shot）子代理，不支持续聊追问；请用 /ds 新派一个任务。` };
  }
  if (!subagents || typeof subagents.prompt !== 'function') {
    return { status: 'failed', error: '当前宿主不支持向子代理发送追问消息（subagents.prompt 不可用）。' };
  }
  if (typeof onBeforePrompt === 'function') {
    try { await onBeforePrompt(childId); } catch {}
  }
  const normalizedAttachments = Array.isArray(attachments) ? attachments : [];
  const content = [...normalizedAttachments, { type: 'text', text: cleanPrompt }];
  try {
    const activeSignal = signal ?? new AbortController().signal;
    const res = await subagents.prompt({
      childSessionId: childId,
      delivery: 'queue',
      content,
      requestId: `derive-ask-${randomUUID()}`,
    }, activeSignal);
    return {
      status: 'ok',
      childId,
      name: targetSubagent?.name ?? null,
      seq: targetSubagent?.seq ?? null,
      title: targetSubagent?.title ?? targetSubagent?.name ?? childId.slice(0, 8),
      messageId: res?.messageId ?? null,
    };
  } catch (error) {
    return {
      status: 'failed',
      error: `向子代理发送追问失败：${error?.message ?? error}`,
    };
  }
}
