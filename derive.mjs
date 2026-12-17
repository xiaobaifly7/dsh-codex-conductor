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
const SLASH_DERIVE_FALLBACK = /^\s*\/(?:derive|codex-derive)(?=$|[\t\n\r ])([\s\S]*)$/iu;
const ASK_FLAG_PREFIX = /^(?:--ask|-q)(?=$|[\s，,：:。．.、！!；;…（(【[<＜《「-])[\s，,：:。．.、！!；;…-]*/iu;
const ASK_WORD_PREFIX = /^(?:问|提问|ask)[\s]*[：:，,][\s]*/iu;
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

function splitModeAndTask(raw, { initialMode = 'full' } = {}) {
  let mode = initialMode;
  let task = stripWrappedBrackets(raw);
  const flagMatch = ASK_FLAG_PREFIX.exec(task);
  if (flagMatch) {
    mode = 'ask';
    task = stripWrappedBrackets(task.slice(flagMatch[0].length));
  } else {
    const wordMatch = ASK_WORD_PREFIX.exec(task);
    if (wordMatch) {
      mode = 'ask';
      task = stripWrappedBrackets(task.slice(wordMatch[0].length));
    }
  }
  return { mode, task };
}

// 解析 /derive 斜杠命令的参数：支持可选 --ask / -q / 问：轻量模式，以及可选前置引用块。
export function parseDeriveCommandInput(rawInput) {
  if (typeof rawInput !== 'string') return null;
  const { quote, rest } = extractLeadingQuote(rawInput);
  const { mode, task } = splitModeAndTask(rest);
  if (!task) return null;
  return { task, mode, quote };
}

// 解析普通用户消息中的另开对话触发：支持可选前置引用块、带引用或带图回落到消息层的 /derive，以及“另开对话，...”语音写法。
export function parsePlainDeriveMessage(text) {
  if (typeof text !== 'string') return null;
  const { quote, rest } = extractLeadingQuote(text);
  const slashMatch = SLASH_DERIVE_FALLBACK.exec(rest);
  if (slashMatch) {
    const { mode, task } = splitModeAndTask(slashMatch[1] ?? '');
    if (!task) return null;
    return { task, mode, quote, via: 'command-fallback' };
  }
  const match = PLAIN_DERIVE_TRIGGER.exec(rest);
  if (!match) return null;
  let body = rest.slice(match[0].length).trim();
  if (PLAIN_DERIVE_OPEN.test(match[0])) body = body.replace(PLAIN_DERIVE_CLOSE, '').trim();
  const { mode, task } = splitModeAndTask(body, { initialMode: match[1] ? 'ask' : 'full' });
  if (!task) return null;
  return { task, mode, quote, via: 'plain' };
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
export function plainDeriveContext({ parentPurpose, hasIntents, mode = 'full', via = 'plain' }) {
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
    '上面“任务描述”就是用户的原话（逐字）。背景请先读下面“原会话全文入口”里的原对话全文，找出与新目的有关的结论、路径和分工，再开始规划。',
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
  const boundaryLines = isAsk
    ? [
      `- 原对话（${from}）仍在进行中，不要修改它负责的文件或接手原对话的待办清单，也不要干涉原对话正在执行的任务。`,
      '- 回答完毕后，在末尾附一段简短的「可带回原对话的结论摘要」，方便用户复制或在原对话通过 @ 引用本会话继续推进。',
      ...attachmentLines,
    ]
    : [
      `- 原对话（${from}）仍在进行中，不要修改它负责的文件或部分，也不要干涉原对话正在执行的任务。`,
      '- 以上背景摘要只是派生时刻的概括；动手前必须以当前磁盘文件和 git 的实际状态为准。',
      `- 本次派生的基准为 \`${base}\`；本对话首次执行写入任务时，插件会自动懒创建本对话独立的 worktree / conv 分支，不与原对话共用对话分支。`,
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

export function formatDeriveCommandResult(result, { mode = 'full', attachmentCount = 0, hasQuote = false } = {}) {
  const ok = result?.status === 'ok' || result?.stage === 'purpose';
  if (!ok) {
    return {
      kind: 'error',
      text: result?.error ? `另开对话失败：${result.error}` : '另开对话失败：原因未知。',
    };
  }
  const lines = [
    `已另开对话：${result.title}`,
    `会话 ID：${result.session_id}`,
    ...(mode === 'ask' ? ['模式：轻量问答/调研（未继承原对话待办清单）'] : []),
    ...(attachmentCount > 0 ? [`已附带附件：${attachmentCount} 个`] : []),
    ...(hasQuote ? ['已带入引用内容'] : []),
    ...(result?.stage === 'purpose' && result?.purpose_error ? [`提示：新对话已启动，但登记目的清单失败（${result.purpose_error}）`] : []),
    '新对话已出现在同一项目的会话列表中并自动开始执行；如需在当前对话引用它的结论，可稍后用 @ 选择该会话或粘贴会话 ID。',
  ];
  return { kind: 'success', text: lines.join('\n') };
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
      ? plainDeriveContext({ parentPurpose: purposeStore.resolve?.(from, { aliases })?.purpose, hasIntents: inheritedIntents.length > 0, mode, via })
      : validated.context,
    base: validated.base,
    cwd,
    transcripts,
    transcriptError,
    sessionRead: typeof sessionRead === 'function' ? Boolean(sessionRead()) : Boolean(sessionRead),
    inheritedIntents,
    mode,
    quote,
    attachmentCount: normalizedAttachments.length,
  });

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
