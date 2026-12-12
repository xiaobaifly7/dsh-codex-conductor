// dsh-codex-conductor —— 「DSH agent 规划 → WSL 里的 Codex 执行 → agent 验收」的执行层与护栏
//
// 执行交给随包附带的 runner/codex_runner.py，在 WSL 里运行（超时、断线、重试、写锁、
// 按 thread 续跑、改动快照都在那里）。本插件负责：
//   · 结构化派活：codex_run 的任务、必填验收标准、执行约束和允许范围经 stdin 交给 runner，
//     要求 Codex 按 report.v2.schema.json 逐条回报；结果里标出自报未满足、偏离计划和范围外的改动
//   · 等待与取消：start 后立即登记 DSH 后台任务（任务表里看得到进度和结束摘要），经任务表等结果；
//     agent 留在本轮用 codex_status 长等待；空闲会话仍由结束通知唤醒。
//     停止观察不取消任务；未登记后台的派单同步等待被取消时，仍由 runner 清理 Codex 进程树。
//   · 护栏：config.workspaces 内的会话，写文件类工具一律拒绝，shell 只放行只读核验命令
//   · 防虚报：回合结束时声称已派 Codex、却没调用 codex_* 也没有在跑的任务，就提醒它补上或更正
//
// 护栏 fail-closed：范围内判定出错就拒绝并给出原因；范围外的会话完全不受影响。

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
// helper 继承入口的重载 query，避免入口刷新后仍复用旧依赖。
const reloadQuery = new URL(import.meta.url).search;
const { validReport, blockingState, prepareContinuation, previousRoundBrief, ownerBlockerIds, resolvedBlockerIds,
  repeatedOutcome, writeContradictions, withoutVerificationProduct, continuationSubmission, sameCriteria } = await import(new URL(`./workflow.mjs${reloadQuery}`, import.meta.url));
const { runtimeIdentity, loadedRecord, pidReused, registerRuntimeTool, queryWithTimeout, QUERY_TIMEOUT_MS,
  AUTO_VERIFY_DEFAULTS, AUTO_VERIFY_MODES, REPEAT_FAILURE_DEFAULTS, validRepeatFailureField } = await import(new URL(`./runtime.mjs${reloadQuery}`, import.meta.url));
const { registerResumeRequests, registerAutoWake, createRestartQueueGuard, sendSessionMessage } = await import(new URL(`./resume.mjs${reloadQuery}`, import.meta.url));
const { geminiWrite } = await import(new URL(`./gemini.mjs${reloadQuery}`, import.meta.url));
const { ENGINE_GUIDANCE, ENGINE_PARAMETER, checkEngine, engineGuidance, defaultEngineLine, jobEngine, runEngine, verifyEngine, geminiArgv, poolAccount, geminiQuotaCap, quotaOptions, formatQuotaCapLine, codexQuotaUntil } =
  await import(new URL(`./engines.mjs${reloadQuery}`, import.meta.url));
const { registerPanel } = await import(new URL(`./panel.mjs${reloadQuery}`, import.meta.url));
const { CLOSED, PAUSED_REVIEW, prepareReview, reviewRejection, reviewSkeleton, reviewTargets, pendingCloseout, closeoutRefusal, closeoutDeferral, closeoutSince, NO_PRODUCT_CLOSEOUT,
  flaggedCriteria, mustVerifyCriteria, verifyCriterionItem, verificationItemKey, reportRowOf, userDecisions, OWNER_ONLY_REASONS,
  HISTORICAL_GAP_KINDS, historicalCriteria, infraFailed, speculativeBase, staleDownstream, downstreamOf, downstreamAdvice, roundChain, chainRoot,
  SPECULATIVE_DEPTH, QUEUED_PHASES } = await import(new URL(`./closeout.mjs${reloadQuery}`, import.meta.url));
const { writeJsonAtomic, createAliases, registerHandoverRequests, createHistoryTracker, createAutoHandover, AUTO_HANDOVER_DEFAULTS, autoContinueFromSettings, outsideHmr, repairLinks, lastSuccessor, handoverBlocker, forwardRetiredNotices, instructionArchivePath, transcriptPath, summarizing, summaryStepRejected } = await import(new URL(`./handover.mjs${reloadQuery}`, import.meta.url));
const { registerAutoAnswer, normalizeAutoAnswer, AUTO_ANSWER_DEFAULTS } = await import(new URL(`./autoanswer.mjs${reloadQuery}`, import.meta.url));
const { wslPath, PS_SYNTAX, normPath, under, inWorkspace, splitCommand, readOnlyCommand, decide, knownTool, createProductReads, PRODUCT_DENY_HINT } =
  await import(new URL(`./guard.mjs${reloadQuery}`, import.meta.url));
const {
  repoFor, within, relocate, relocateText, mainRepoGitWrite, openWorktree, mergeWorktree, worktreeStatus, closeWorktree, missingWorktreeCloseStatus, checkoutDirty, pathKey,
  acquireJobWorktree, auditIntentCommits, BROKEN_SLOT_LIVE_RECHECK_MAX_FILES, BROKEN_SLOT_VERIFY_CACHE_TTL_MS,
  checkSharedIgnoredScope, checkSlotOwnership, checkoutVerifyWorktree, cleanupBrokenHardlinkSlot, countSlotFilesUpTo, diffMainCheckoutSnapshots, ensureIntentBranch,
  findCrossRepoMainCheckoutWrite, findJunctionEscapes, formatOwnershipBlock, getRawFs, gitRun, intentBranchName, isDotGitConfirmedMissing, isOrphanRegisteredSlot, jobWorktreeStatus,
  listIntentBranches, listRegisteredJobWorktrees, listWindowsScheduledTasks, mergeIntentToMain, mergeJobToConv, mergeJobToIntent,
  PERSIST_SCAN_INTERVAL_MS, PERSIST_SCAN_TIMEOUT_MS, createPersistIntoWorktreeScanner, deriveManagedWorktreeRoots,
  pruneStaleJunctions, rawFs, rawFsp, rawFsStatus, readSlotOwnerMarker, realPathKey, recycleJobWorktree, retainedFilesChanged, slotBlockerMessage, removeSlotOwnerMarker, resolveRealPath, sameRealPath,
  slotState, snapshotMainCheckouts, missingWorktreeInputs, syncIgnored, verifyBrokenSlotContent, withinReal, writeSlotOwnerMarker,
} = await import(new URL(`./worktree.mjs${reloadQuery}`, import.meta.url));
const currentRawFs = () => getRawFs?.().fs ?? rawFs;
const currentRawFsp = () => getRawFs?.().fsp ?? rawFsp;
const rawExistsSync = (p) => (currentRawFs()?.existsSync ?? existsSync)(p);
const rawLstatSync = (...args) => (currentRawFs()?.lstatSync ?? lstatSync)(...args);
const rawRealpathSync = (...args) => (currentRawFs()?.realpathSync ?? realpathSync)(...args);
const rawReadFileSync = (...args) => (currentRawFs()?.readFileSync ?? readFileSync)(...args);
const { lintTaskBrief, lintContinuationDelta, lintGeminiWrite, localResourceContradictions, normalizedTaskIdentity, predispatchExcerpt, GEMINI_WRITE_REFUSAL } = await import(new URL(`./task-lint.mjs${reloadQuery}`, import.meta.url));
const { evaluateDispatchGate, DISPATCH_GATE_COUNTERS } = await import(new URL(`./dispatch-gate.mjs${reloadQuery}`, import.meta.url));
const { researchEngineTask, researchSocialTask, researchTask, missingResearchHeadings, engineOutputPath,
  readSourceStatus, missingSourceStates, blockedFetchRefusal, researchOutputDirs, unverifiedQuotes, researchSummaryTask, summaryReports, singleScopeDir,
  createdSince, acceptedReports, RESEARCH_TASK_RULES } =
  await import(new URL(`./research.mjs${reloadQuery}`, import.meta.url));
const { parseSectionHeaders, verifyOffsets } = await import(new URL(`./offset-calc.mjs${reloadQuery}`, import.meta.url));
const { createPurposeStore, createMergeHealthStore, buildWorkspaceOverview, listProjectConversations, findSameProjectConversation, findGitRoot, normalizePurpose } = await import(new URL(`./purpose.mjs${reloadQuery}`, import.meta.url));
const {
  createIntentStore, createAutoResolveStore, readSessionUtterances, buildSessionIntents, buildExecJobLineages,
  canonicalIntentId, intentNumber, intentEchoLine, isInheritedHistoryIntent, findUnsupersededFailedWriteJobs, isUncontinuableFailedJob, autoResolveConflictKey,
  AUTO_RESOLVE_MAX_ATTEMPTS, AUTO_RESOLVE_INTENT_MAX_ATTEMPTS, UTTERANCE_ID_RE,
} = await import(new URL(`./intent.mjs${reloadQuery}`, import.meta.url));
const { deriveSession, steerDeriveSession } = await import(new URL(`./derive.mjs${reloadQuery}`, import.meta.url));
const {
  DAG_DISPATCH_DEFAULTS, DISPATCH_GRACE_MS, normalizeDagDispatch, buildDagToolSchema,
  validateDagActionKeys, validateDagSubmit, createDagRecord, createDagStore,
  recomputeDagStates, applyExecutionSettled, applyVerificationSettled, applyReviewRecorded,
  applyContinuationStarted, applyVerificationFallbackStarted, applyCancelDag, applyResumeDag,
  classifyDispatchError, findNodeByJobId, findExecNodeByJobId, findNodeByToken,
  formatDagStatus, formatDagCompactProgress, ACTIVE_DAG_STATUSES,
} = await import(new URL(`./dag.mjs${reloadQuery}`, import.meta.url));
export { PS_SYNTAX, normPath, splitCommand, readOnlyCommand, decide };

function errorText(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) {
    const details = Object.fromEntries(['code', 'stderr', 'cause']
      .filter(key => value[key] !== undefined).map(key => [key, value[key]]));
    return value.message + (Object.keys(details).length ? ` ${errorText(details)}` : '');
  }
  return inspect(value, { depth: 5, breakLength: Infinity, customInspect: false, getters: false });
}

const PREDISPATCH_COUNTERS = {
  M1: 'predispatch_m1_purpose', M2: 'predispatch_m2_sensitive_literal',
  M3: 'predispatch_m3_missing_context', M4: 'predispatch_m4_concrete_target',
  M5: 'predispatch_m5_repeat_breaker', M6: 'predispatch_m6_offset_check',
};

// codex_runtime 每次都要汇总事件日志；日志约 50 MB 时整份读一次要阻塞宿主约 1 秒。按目录缓存汇总结果和读到的偏移量，
// 下次只解析新增的完整行；日志被截断或换成另一个文件、或旧统计文件变了，就整份重算。没有换行结尾的末行照旧当场解析，不记进缓存。
const closeoutStatsCache = new Map();
export const closeoutStatsReads = { bytes: 0 };
function closeoutStatsState(baseline) {
  return { total: new Map(Object.entries(baseline?.total ?? {})),
    sessions: new Map(Object.entries(baseline?.sessions ?? {}).map(([id, counts]) => [id, new Map(Object.entries(counts))])),
    repeated: new Set(baseline?.repeat_blocked_jobs ?? []), since: baseline?.since, updatedAt: baseline?.updatedAt, recorded: Boolean(baseline) };
}
function applyCloseoutEvent(state, line) {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (!event || typeof event.at !== 'string' || !event.increments || typeof event.increments !== 'object' || Array.isArray(event.increments) ||
      (event.session_id != null && typeof event.session_id !== 'string')) return;
  const increments = Object.entries(event.increments);
  if (!increments.length || increments.some(([, amount]) => !Number.isSafeInteger(amount) || amount <= 0)) return;
  if (event.repeat_job_id) {
    if (state.repeated.has(event.repeat_job_id)) return;
    state.repeated.add(event.repeat_job_id);
  }
  state.recorded = true;
  state.since ??= event.at;
  state.updatedAt = event.at;
  let mine;
  if (event.session_id != null) {
    if (!state.sessions.has(event.session_id)) state.sessions.set(event.session_id, new Map());
    mine = state.sessions.get(event.session_id);
  }
  for (const [kind, amount] of increments) {
    state.total.set(kind, (state.total.get(kind) ?? 0) + amount);
    if (mine) mine.set(kind, (mine.get(kind) ?? 0) + amount);
  }
}
const statSignature = (info) => info && `${info.dev}:${info.ino}:${info.birthtimeMs}`;
export function readCloseoutStats(directory) {
  closeoutStatsReads.bytes = 0;
  if (!directory) return null;
  const statOrNull = (file) => {
    try { return statSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  };
  const baselineFile = path.join(directory, 'closeout-stats.json');
  const journalFile = path.join(directory, 'predispatch-events.jsonl');
  const baselineInfo = statOrNull(baselineFile);
  const baselineKey = baselineInfo ? `${statSignature(baselineInfo)}:${baselineInfo.size}:${baselineInfo.mtimeMs}` : '';
  const journalInfo = statOrNull(journalFile);
  let tail = '';
  let cached = closeoutStatsCache.get(directory);
  const fd = journalInfo ? openSync(journalFile, 'r') : undefined;
  try {
    // 开头 256 字节当指纹：原地截断后又长过原偏移量时，大小和文件编号都对得上，只有开头的内容变了。
    const head = Buffer.alloc(fd !== undefined ? Math.min(256, journalInfo.size) : 0);
    if (fd !== undefined) readSync(fd, head, 0, head.length, 0);
    if (!cached || cached.baselineKey !== baselineKey || cached.journal !== statSignature(journalInfo) || (journalInfo?.size ?? 0) < cached.offset ||
        !head.subarray(0, cached.head.length).equals(cached.head)) {
      let baseline = null;
      if (baselineInfo) {
        try { baseline = JSON.parse(readFileSync(baselineFile, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      cached = { baselineKey, journal: statSignature(journalInfo), offset: 0, head, baseline, state: closeoutStatsState(baseline) };
      closeoutStatsCache.set(directory, cached);
    }
    if (fd !== undefined && journalInfo.size > cached.offset) {
      const chunk = Buffer.alloc(journalInfo.size - cached.offset);
      const read = readSync(fd, chunk, 0, chunk.length, cached.offset);
      closeoutStatsReads.bytes = read;
      const last = chunk.subarray(0, read).lastIndexOf(0x0a);
      // 只有完整的行（\n 不会出现在多字节 UTF-8 字符中间）记进缓存。
      for (const line of chunk.subarray(0, last + 1).toString('utf8').split('\n')) applyCloseoutEvent(cached.state, line);
      tail = chunk.subarray(last + 1, read).toString('utf8');
      cached.offset += last + 1;
    }
  } finally { if (fd !== undefined) closeSync(fd); }
  let state = cached.state;
  if (tail.trim()) {
    state = { ...state, total: new Map(state.total), sessions: new Map([...state.sessions].map(([id, counts]) => [id, new Map(counts)])),
      repeated: new Set(state.repeated) };
    applyCloseoutEvent(state, tail);
  }
  if (!state.recorded) return null;
  const counts = (map) => ({ ...Object.fromEntries(Object.values(PREDISPATCH_COUNTERS).map(key => [key, 0])), ...Object.fromEntries(map) });
  return { ...cached.baseline, since: state.since, updatedAt: state.updatedAt, total: counts(state.total),
    sessions: Object.fromEntries([...state.sessions].map(([id, map]) => [id, counts(map)])),
    repeat_blocked_jobs: [...state.repeated] };
}

const loadedIdentity = runtimeIdentity(import.meta.url);

export const name = 'codex-conductor';
// systemPrompt 不列为依赖（这里的 inject 每一项都是必需的），用 ctx.get 取：有就注入规划要求，没有照样能用其余功能
export const inject = ['tools'];

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const bundledAgentsMd = here('./executor-agents.md');
const nativeDefaults = {
  python: 'python.exe',
  runner: here('./runner/codex_runner.py'),
  reportSchema: here('./report.v2.schema.json'),
};

// 留空的项都沿用 WSL 默认发行版和 Codex 自己的配置
const DEFAULTS = {
  runnerMode: 'wsl',
  distro: '',
  python: 'python3',
  runner: wslPath(nativeDefaults.runner),
  codexBin: '',
  pwshDir: '',
  codexHome: '',
  runnerHome: '',
  stateDir: '',
  // Codex 任务用的用户级 AGENTS.md：留空沿用 CODEX_HOME 里的；none 不带；绝对路径换成该文件（仅未传 use_user_config 的任务）
  runnerAgentsMd: '',
  routerCheckUrl: '',
  codexRoute: null,
  model: '',
  defaultEngine: 'codex',
  lockEngine: false,
  geminiFallback: true,
  crossEngineVerify: true,
  // 核验单的引擎（codex/gemini），lockEngine 时也生效；留空按 lockEngine / crossEngineVerify
  verifyEngine: '',
  verifyModel: '',
  verifyEffort: '',
  verifyPaused: false,
  maxGeminiRunningJobs: 2,
  agyAskPerHour: 5,
  modelAB: { enabled: false, models: ['codex/gpt-6.1-sol', 'codex/gpt-6.2-sol'], share: 0.5 },
  // 对话 worktree：repos 里的仓库，新对话的写入单放进本对话专用的 git worktree，核验通过后合并回原分支。
  // root 留空时 worktree 建在仓库旁的 conversation-worktrees 目录；原目录未纳入也未忽略的文件超过 maxUntracked 时不开 worktree。
  // perJob 为 true 时，在对话分支下为每张写入单分配独立复用池槽位（_j/<n>），完成后自动并回对话分支；默认 false 保持旧行为。
  worktree: { repos: [], root: '', maxUntracked: 200, perJob: false, maxJobPool: 6 },
  effort: '',
  effortOverride: 'planner',
  // 只读任务的推理强度，留空与 effort 相同
  readOnlyEffort: '',
  serviceTier: '',
  // Codex 核验单的 service tier（如 fast），留空同 serviceTier
  verifyServiceTier: '',
  waitSeconds: 0,
  autoWakeBlockedInbox: true,
  // codex_status 等待期间收到人类用户新消息时的唤醒策略：any（排队和插话都唤醒，排队先转插话）| steer（仅插话唤醒）| off（不唤醒）
  statusWake: 'any',
  // delaySeconds > 0：宿主启动后等这么久再续接，只补那些到时仍没有新回合的会话（让 auto-continue 先扫）；0 立即续接
  autoResume: { enabled: true, maxAgeHours: 12, message: 'Harness 已重启，接着上次中断的地方继续。', exclude: [],
    delaySeconds: 0, reloadDelaySeconds: 20 },
  timeoutSeconds: null,
  idleTimeoutSeconds: null,
  retries: null,
  repeatFailureGuard: REPEAT_FAILURE_DEFAULTS,
  lockTimeoutSeconds: null,
  maxStorageMb: null,
  // 同时运行（含排队等写锁）的 Codex 任务数上限；留空不限制
  maxRunningJobs: null,
  // 每个会话累计可派的任务数、累计用量（token）上限；留空不限制
  maxSessionJobs: null,
  // 会话消息数超过这个值时标记“建议交接”；0 关闭（自动交接的提醒、询问也随之关闭）
  handoverSuggestMessages: 5000,
  // 最近 20 次请求的上下文都不低于这个 token 数时也建议交接（压缩已降不下来）；0 关闭。
  handoverContextTokens: 0,
  // 新派活的验收标准超过这么多条时，在派活回执里提醒一句（不拦截）；0 关闭
  acceptanceWarnAbove: 8,
  // 结案（verified / accepted_deviations）时，原报告自标 blocked / not_met 的条目记成 met 需要什么依据：
  // independent 需独立依据（核验任务、后续轮次或用户确认）；planner 规划端自己的非照抄证据即可；off 不查
  closeoutEvidence: 'independent',
  acceptOpenEvidence: 'strict',
  autoVerify: AUTO_VERIFY_DEFAULTS,
  // 报告只是停下来等规划端回答（阻塞全是 user_input / task_conflict、没有 not_met）时不自动核验；false 照旧核验
  autoVerifySkipQuestions: true,
  // codex_continue（不带 answers）续接的原线程上一次请求超过这么多输入 token 时，改开新线程并附上轮交接内容；0 总是沿用原线程
  continueFreshAboveTokens: 100000,
  // 标记建议交接之后怎么办：off 只标记；notify 面板提醒；confirm 空闲时在面板询问；auto 空闲时直接交接，回合一直不结束时在步骤边界结束它再交接
  autoHandover: AUTO_HANDOVER_DEFAULTS,
  autoAnswer: AUTO_ANSWER_DEFAULTS,
  dagDispatch: DAG_DISPATCH_DEFAULTS,
  maxSessionTokens: null,
  // 可写任务在 git 仓库里记录本单改动的 diff（可回滚）；false 关闭
  jobDiff: true,
  // 本会话有已结束、报告有标记却未 codex_review 或 needs_changes 未跟进的任务时，拒绝开新工作的 codex_run；false 关闭
  closeoutGuard: true,
  convergenceGuard: true,
  historicalGapReview: true,
  dispatchConsistency: true,
  // 同会话已有写入单在跑/排队时，拒绝写入范围包含宽根（等于 cwd 或其上级目录）的新写单，及单次 codex_run_batch 内含宽根的重叠写单；false 关闭
  broadScopeGuard: true,
  taskBriefGuard: 'block',
  redactLiterals: [],
  actionableReceipts: true,
  verificationReuse: true,
  // 受护栏会话的工具放行方式，allowlist 只放行护栏认识的工具和配置的名单。
  toolPolicy: 'denylist',
  allowTools: [],
  mcpWriteAllow: [],
  workspaces: [],
  denyTools: [],
  allowCommands: [],
  ignoreChanges: [],
  // 允许 codex_run 传 host_access=true，让 Codex 在沙箱外运行（能启动 Windows 程序）；默认关闭
  allowHostAccess: false,
  // 省略 host_access 时默认使用主机模式，仍须开启 allowHostAccess
  defaultHostAccess: false,
  plannerAnswers: false,
  ownerDecisions: 'planner',
  plannerReads: 'open',
  plannerReadAllow: [],
  // runner 在 WSL 里读取这个文件，用 --output-schema 约束 Codex 的最终答复
  reportSchema: wslPath(nativeDefaults.reportSchema),
  // 用户写给 DeepSeek 的规划要求（Markdown）；留空用 %LOCALAPPDATA%\dsh-codex-conductor\planner-prompt.md
  plannerPromptFile: '',
  // 附在每一单任务书后面、给 Codex 的固定要求（Markdown）；留空用规划要求文件同目录的 executor-prompt.md
  executorPromptFile: '',
  runtimeProfileFile: '',
  gemini: null,
};

const EXECUTOR_TEMPLATE = `<!--
每一单交给 Codex 的固定要求（dsh-codex-conductor）。

写在这段注释下面的内容，会附在每一单任务书的执行约束后面，Codex 每单都会看到；
它不增加权限，也不改变任务范围和验收标准。保存后下一单就生效，不用重载插件。
只留这段注释（或清空文件）就不附加任何内容。
-->
`;

const PLANNER_TEMPLATE = `<!--
DeepSeek 派活给 Codex 前的规划要求（dsh-codex-conductor）。

写在这段注释下面的内容，会作为系统提示词的一段注入给 DeepSeek，每一步都带着；
它是给 DeepSeek 自己规划用的（怎么拆任务、写 task 和验收标准时要注意什么），不会原样发给 Codex。
保存后下一步就生效，不用重载插件。只留这段注释（或清空文件）就不附加自定义要求，内置派单说明仍生效。
-->
`;

// 规划要求文件的有效内容：去掉 HTML 注释；文件不存在或读不了就当没有
// 给外部看门狗：哪些会话正有交接排队或进行中（自动交接的 pending，或还没处理完的交接请求文件）。只含会话 ID。
export function handoverPendingSessions(directory) {
  const ids = new Set();
  try {
    const sessions = JSON.parse(readFileSync(path.join(directory, 'auto-handover.json'), 'utf8')).sessions ?? {};
    for (const [id, record] of Object.entries(sessions)) if (record?.pending) ids.add(id);
  } catch {}
  // 面板排队、等当前回合结束再执行的交接（handover-queue.json）。
  try { for (const id of Object.keys(JSON.parse(readFileSync(path.join(directory, 'handover-queue.json'), 'utf8')).sessions ?? {})) ids.add(id); } catch {}
  let names = [];
  try { names = readdirSync(directory); } catch {}
  for (const name of names) {
    if (!/^handover-request(\.[0-9a-f-]+\.processing)?\.json$/.test(name)) continue;
    try {
      const request = JSON.parse(readFileSync(path.join(directory, name), 'utf8').replace(/^﻿/, ''));
      for (const id of [request.sessionId, request.adopt?.from, request.adopt?.to, request.revert?.from, request.revert?.to]) {
        if (typeof id === 'string' && id) ids.add(id);
      }
    } catch {}
  }
  return [...ids].sort();
}

export function promptText(text, { verification = true, writing = true } = {}) {
  if (!verification) text = text.replace(/<!-- conductor:verify -->[\s\S]*?<!-- \/conductor:verify -->/g, '');
  if (!writing) text = text.replace(/<!-- conductor:writing -->[\s\S]*?<!-- \/conductor:writing -->/g, '');
  return text.replace(/<!--[\s\S]*?-->/g, '').trim();
}

export function plannerPrompt(file, sections) {
  try {
    return promptText(readFileSync(file, 'utf8'), sections);
  } catch {
    return '';
  }
}

export function plannerSection(text) {
  return text ? '## 派活给 Codex 前的规划要求（用户设定）\n' +
    '按下列要求写 task 和 acceptance，派单前核对授权与本轮可取证性。不要原样抄给 Codex。\n\n' +
    text : '';
}

// 声称已经派出 / Codex 正在执行的说法
const DISPATCH_CLAIM = new RegExp([
  '(已|已经)[^。\\n]{0,8}(派|派发|派出|交给|委派|提交)[^。\\n]{0,12}codex',
  'codex[^。\\n]{0,12}(正在|在做|在跑|执行中|处理中)',
  '派出去了',
  '(dispatched|delegated|handed (it )?(off|over)|sent)( it| the task)? to codex',
  'codex is (now )?(working|running|handling)',
].join('|'), 'i');
const NUDGE = '[codex-conductor] 你刚才说已经派 Codex 去做或 Codex 正在执行，但这一轮没有调用 codex_run / codex_status，' +
  '也没有由 codex_run 启动且仍在运行的任务。确实需要 Codex 执行的，现在调用 codex_run；' +
  '只是计划或需要用户先确认的，请更正说法，不要说已经派出。';

function routeConfiguration(cfg) {
  const router = cfg.routerCheckUrl && new URL(cfg.routerCheckUrl);
  if (router && !['http:', 'https:'].includes(router.protocol)) throw new Error('routerCheckUrl 必须是 HTTP(S) URL');
  const route = cfg.codexRoute;
  let routeUrl;
  if (route != null) {
    if (typeof route.provider !== 'string' || !/^[A-Za-z0-9_-]+$/.test(route.provider) || typeof route.baseUrl !== 'string') {
      throw new Error('codexRoute 需要已有自定义 provider 和 baseUrl');
    }
    routeUrl = new URL(route.baseUrl);
    if (!['http:', 'https:'].includes(routeUrl.protocol) || routeUrl.username || routeUrl.password) {
      throw new Error('codexRoute.baseUrl 必须是无凭据的 HTTP(S) URL');
    }
  }
  return { router, route, routeUrl };
}

function loadedGateway(cfg) {
  try {
    const { router, route, routeUrl } = routeConfiguration(cfg);
    return { codexRoute: routeUrl ? { provider: route.provider, origin: routeUrl.origin } : null,
      routerCheck: router ? { transport: 'tcp', origin: router.origin }
        : routeUrl ? { transport: 'http', origin: routeUrl.origin } : null };
  } catch {
    return { routeConfigInvalid: true };
  }
}

// wsl.exe 的参数。配置了的路径用 env 显式传入，不依赖宿主进程继承来的环境
function runnerEnvironment(cfg, mapPath) {
  const { router, route, routeUrl } = routeConfiguration(cfg);
  return [
    cfg.codexHome && `CODEX_HOME=${cfg.codexHome}`,
    cfg.runnerHome && `CODEX_RUNNER_HOME=${cfg.runnerHome}`,
    cfg.runnerAgentsMd && `CODEX_RUNNER_AGENTS_MD=${cfg.runnerAgentsMd === 'bundled' ? mapPath(bundledAgentsMd) : cfg.runnerAgentsMd}`,
    router && `CODEX_RUNNER_ROUTER_URL=${router.origin}`,
    routeUrl && `CODEX_RUNNER_ROUTE_PROVIDER=${route.provider}`,
    routeUrl && `CODEX_RUNNER_ROUTE_URL=${routeUrl.href}`,
    cfg.codexBin && `CODEX_RUNNER_CMD=${JSON.stringify([cfg.codexBin])}`,
  ].filter(Boolean);
}

export function runnerArgv(cfg, args) {
  return [...(cfg.distro ? ['-d', cfg.distro] : []), '-e', 'env', ...runnerEnvironment(cfg, wslPath),
    cfg.python, cfg.runner, ...args];
}

// 跑一个命令，返回它输出的最后一行 JSON。timeoutMs 到了还没结束（WSL 卡死或起不来）就结束它并按 bridge_error 返回，
export function runProcess(command, argv, { stdin, signal, timeoutMs, env, onProgress, singleResult = false } = {}) {
  if (signal?.aborted) return Promise.resolve({ status: 'failed', error_kind: 'bridge_error',
    error: `${command} 调用前已被中止`, retryable: true });
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, argv, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch (error) {
      resolve({ status: 'failed', error_kind: 'bridge_error', error: errorText(error), retryable: true });
      return;
    }
    const out = [];
    const err = [];
    const stopChild = () => {
      child.kill();
      // The promise and the Node process must both be free to exit when a bridge is done.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    };
    if (!onProgress && !singleResult) child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const onAbort = () => {
      cleanup();
      stopChild();
      resolve({ status: 'failed', error_kind: 'bridge_error', error: `${command} 查询已中止`, retryable: true });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // 用 1 秒一跳的 interval，而不是一个长 setTimeout：Windows 上 libuv 计时走 QueryPerformanceCounter，含睡眠时间，
    // 一个长 setTimeout 会在电脑睡眠唤醒后立刻判超时、误杀在飞的 status；interval 睡眠期间只补一跳（约 1 秒），不会误杀，
    // 也不会因 timeoutMs 超过 2^31 而被 Node 夹成 1 毫秒立刻触发。
    const cleanup = () => {
      clearInterval(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    let ticks = 0;
    const timer = timeoutMs && setInterval(() => {
      if (++ticks * 1000 < timeoutMs) return;
      cleanup();
      stopChild();
      resolve({ status: 'failed', error_kind: 'bridge_error', retryable: true,
        error: `${command} 超过 ${Math.round(timeoutMs / 1000)} 秒没有返回，已结束该查询进程` });
    }, 1000);
    if (onProgress || singleResult) {
      const lines = createInterface({ input: child.stdout });
      const fail = (error) => { cleanup(); stopChild(); reject(error); };
      lines.on('error', fail);
      lines.on('line', (line) => {
        if (!line.trim()) return;
        let value;
        try { value = JSON.parse(line); } catch { return; }
        if (typeof value?.status !== 'string') return;
        if (!onProgress || value.status !== 'running') {
          // Runner emits one JSON result; inherited pipes must not delay its delivery.
          cleanup();
          resolve(value);
          stopChild();
          return;
        }
        ticks = 0;
        try { onProgress(value); } catch (error) { fail(error); }
      });
    }
    child.on('error', (error) => {
      cleanup();
      resolve({ status: 'failed', error_kind: 'bridge_error', error: error.message, retryable: true });
    });
    child.on('close', (code) => {
      cleanup();
      const stdout = Buffer.concat(out).toString('utf8').trim();
      if (!onProgress) {
        try { resolve(JSON.parse(stdout.split('\n').at(-1))); return; } catch {}
      }
      const stderr = Buffer.concat(err).toString('utf8').trim().slice(-2000);
      const detail = stderr || (onProgress ? 'status stream closed without a final result' : stdout.slice(-2000));
      resolve({ status: 'failed', error_kind: 'bridge_error', error: `runner exited ${code}: ${detail}`, retryable: true });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
  });
}

// 调用 WSL 里的 runner。不设 WSL_UTF8 时 wsl.exe 自己的报错是 UTF-16LE，按 UTF-8 读出来是乱码
// exec 可注入，默认 runProcess；测试据此验证超时/stdin/signal/env 真的传到了 spawn，而不是只在假 run 上验证
const bundledRunner = (cfg) => cfg.runnerMode === 'native'
  ? typeof cfg.runner === 'string' && path.win32.isAbsolute(cfg.runner) && path.win32.relative(nativeDefaults.runner, cfg.runner) === ''
  : cfg.runner === DEFAULTS.runner;

function resolveStatePath(dir) {
  try {
    return realpathSync.native(dir);
  } catch (error) {
    if (error.code !== 'ENOENT' || path.dirname(dir) === dir || lstatSync(dir, { throwIfNoEntry: false })) throw error;
    return path.join(resolveStatePath(path.dirname(dir)), path.basename(dir));
  }
}

function validateNativeState(cfg) {
  const local = process.env.LOCALAPPDATA;
  const profile = process.env.USERPROFILE || homedir();
  const protectedRoots = [path.join(profile, '.codex'), path.join(profile, '.local', 'state', 'codex-runner'),
    ...(local ? [path.join(local, 'dsh-codex-conductor'), path.join(local, 'codex-runner')] : [])]
    .flatMap(dir => [dir, resolveStatePath(dir)]);
  const directories = {};
  for (const key of ['stateDir', 'runnerHome', 'codexHome']) {
    if (typeof cfg[key] !== 'string' || path.win32.parse(cfg[key]).root.length < 3) {
      throw new Error(`Windows 原生模式需要配置独立的绝对路径 ${key}`);
    }
    const dir = path.win32.normalize(cfg[key]);
    const resolved = resolveStatePath(dir);
    for (const candidate of [dir, resolved]) {
      if (protectedRoots.some(root => {
        const relative = path.win32.relative(root, candidate);
        return relative === '' || (!path.win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'));
      })) throw new Error(`Windows 原生模式的 ${key} 指向线上状态目录：${candidate}`);
    }
    directories[key] = resolved;
  }
  return directories;
}

export function runRunner(cfg, args, opts = {}, exec = runProcess) {
  const options = { ...opts, singleResult: bundledRunner(cfg) };
  if (cfg.runnerMode === 'native') {
    try {
      if (process.platform !== 'win32') throw new Error('原生 runner 需要 Windows');
      cfg = { ...cfg, ...validateNativeState(cfg) };
    } catch (error) {
      return Promise.resolve({ status: 'failed', error_kind: 'bridge_error', retryable: false,
        error: error.message });
    }
    const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
    if (cfg.pwshDir) env.CODEX_RUNNER_PWSH_DIR = cfg.pwshDir;
    for (const assignment of runnerEnvironment(cfg, (file) => file)) {
      const separator = assignment.indexOf('=');
      env[assignment.slice(0, separator)] = assignment.slice(separator + 1);
    }
    return exec(cfg.python || 'python.exe', [cfg.runner, ...args], { ...options, env });
  }
  return exec('wsl.exe', runnerArgv(cfg, args), { ...options, env: { ...process.env, WSL_UTF8: '1' } });
}

// Mutations retain the cold-start allowance; only background streams use the longer silence watchdog.
const BRIDGE_TIMEOUT_MS = 120_000;
// 整段历史一次取完：runner 每取一页都要重读全部匹配任务，按 100 条翻页时耗时随任务数平方增长（2026-11-23 派单前等 11 秒）。
// 交接链超过 1000 个任务时每次还要翻两页（2026-11-24 一条链 1134 个），上限提到 runner 的 5000。
const HISTORY_PAGE = 5000;
const BRIDGE_SLACK_MS = 60_000;
const MAX_TASK_TIMEOUT_SECONDS = 3 * 60 * 60;
const TASK_TIMEOUT_GUIDANCE = '预计超过 50 分钟的批量任务，或任务书有明确长测/长任务预算时，传 timeout_seconds（按预算加准备和收尾余量），或拆成多批/续接推进；仅可调大，低于现有执行上限时仍按现有值，最多 10800 秒（3 小时），不传保持原行为。';
const TASK_TIMEOUT_PARAMETER = { type: 'integer', minimum: 1, maximum: MAX_TASK_TIMEOUT_SECONDS, description: TASK_TIMEOUT_GUIDANCE };

const unknownState = (value) => ['bridge_error', 'unknown_job', 'invalid_record'].includes(value.error_kind) ||
  ['monitor_failed', 'unknown'].includes(value.status);
const cancelUnconfirmed = (value) => unknownState(value) || value.cleanup_pending === true ||
  (value.error_kind === 'process_cleanup_failed' && !value.cleanup_confirmed_at) ||
  !['cancelled', 'completed', 'failed'].includes(value.status);

export function createConductor(cfg, run = runRunner, { warn } = {}) {
  async function query(argv, signal, timeoutMs = QUERY_TIMEOUT_MS) {
    try {
      return await queryWithTimeout((signal) => run(cfg, argv, { signal, timeoutMs }), signal, timeoutMs);
    } catch (error) {
      if (error?.code !== 'query_timeout' && !signal?.aborted) throw error;
      return { status: 'failed', error_kind: 'bridge_error', error: error.message, retryable: true };
    }
  }

  // 手动查询仍有界；随包 runner 的后台观察可以在同一进程内继续等待。
  async function waitJob(jobId, seconds, signal, onProgress) {
    // 夹在 1 天内：既防超大值让底层 status 等上几十天，也让 timeoutMs 远小于 2^31
    const wait = Math.min(Math.max(0, seconds), 86_400);
    const follow = onProgress && bundledRunner(cfg);
    const argv = ['status', jobId, '--wait', String(wait)];
    if (follow) argv.push('--follow');
    const value = signal?.aborted ? undefined
      : follow ? await run(cfg, argv, { signal, timeoutMs: wait * 1000 + BRIDGE_SLACK_MS, onProgress })
        : await query(argv, signal, wait * 1000 + QUERY_TIMEOUT_MS);
    signal?.throwIfAborted();
    const note = value.status === 'running' ? { note: `等了 ${seconds} 秒仍在执行，任务在后台继续。` } : {};
    return { job_id: jobId, ...value, ...note };
  }

  async function start(args, cwd, signal, context, hooks) {
    if (cfg.runnerMode === 'native' && args.use_user_config === true) {
      throw new Error('Windows 原生模式使用独立的 Codex home，不支持 use_user_config=true。请改用默认精简配置，或在 WSL 模式使用原用户配置。');
    }
    let timeout = cfg.timeoutSeconds;
    if (args.timeout_seconds !== undefined) {
      if (!Number.isSafeInteger(args.timeout_seconds) || args.timeout_seconds < 1 || args.timeout_seconds > MAX_TASK_TIMEOUT_SECONDS) {
        throw new Error(`timeout_seconds 必须是 1–${MAX_TASK_TIMEOUT_SECONDS} 的整数秒数（最多 3 小时）`);
      }
      timeout = Math.max(timeout ?? 3600, args.timeout_seconds);
      if (timeout > MAX_TASK_TIMEOUT_SECONDS) throw new Error(`timeout_seconds: 当前配置已超过 ${MAX_TASK_TIMEOUT_SECONDS} 秒，不能调小现有执行上限`);
    }
    const argv = ['start', '--cwd', cwd];
    const engine = runEngine(args, cfg, Boolean(context?.verification_of));
    const repeat = cfg.repeatFailureGuard ?? REPEAT_FAILURE_DEFAULTS;
    argv.push('--repeat-guard', repeat.enabled ? 'on' : 'off', '--repeat-min-seconds', String(repeat.minSeconds),
      '--repeat-failures', String(repeat.failures), '--repeat-window-hours', String(repeat.windowHours));
    if (args.rerun_after_change) argv.push('--allow-rerun');
    const hostAccess = args.host_access ?? (cfg.defaultHostAccess === true);
    if (engine === 'gemini') {
      argv.push(...geminiArgv(args, cfg, { warn, onQuotaCap: hooks?.onQuotaCap }));
    } else {
      const effort = args.effort ?? (context?.verification_of ? undefined : defaultEffort(cfg, args.write));
      if (effort) argv.push('--effort', effort);
      const model = args.model ?? cfg.model;
      const serviceTier = args.service_tier ?? cfg.serviceTier;
      if (cfg.modelAB?.enabled && args.model === undefined && !args.resume && context && !context.continuation && !context.verification_of) {
        argv.push('--model-ab', JSON.stringify([cfg.modelAB.models, cfg.modelAB.share]));
      } else if (model) argv.push('--model', model);
      if (serviceTier) argv.push('--service-tier', serviceTier);
      if (cfg.geminiFallback !== false && cfg.gemini?.command && context?.owner) argv.push('--gemini-fallback-check');
    }
    if (timeout != null) argv.push('--timeout', String(timeout));
    for (const [key, flag] of [['idleTimeoutSeconds', '--idle-timeout'], ['retries', '--retries'],
      ['lockTimeoutSeconds', '--lock-timeout'], ['maxStorageMb', '--max-storage-mb']]) {
      if (cfg[key] != null) argv.push(flag, String(cfg[key]));
    }
    if (cfg.jobDiff === false) argv.push('--no-diff');
    // host_access 不管 write 都在沙箱外运行，write=false 的只读只靠提示约束
    if (hostAccess === true) argv.push('--sandbox', 'danger-full-access');
    else if (args.write === true) argv.push('--sandbox', 'workspace-write');
    const resume = engine === 'gemini' ? args.conversation_id : args.resume;
    if (resume) argv.push('--resume', resume);
    if (engine === 'codex' && args.use_user_config === true) argv.push('--use-user-config');
    if (cfg.reportSchema) argv.push('--schema', cfg.reportSchema);
    for (const s of args.scope ?? []) argv.push('--scope', s);
    for (const root of args.writable_roots ?? []) argv.push('--writable-root', root);
    // runner 在截取前 300 条改动之前就过滤，改动数和超出 scope 的检查才准
    for (const pattern of cfg.ignoreChanges ?? []) argv.push('--ignore', pattern);
    const task = args.rerun_after_change ? `${args.task.trim()}\n\n## 规划端说明的变化\n${args.rerun_after_change.trim()}` : args.task;
    const prompt = composePrompt(task, args.acceptance, args.scope, { hostAccess: hostAccess === true, write: args.write === true,
      ignore: cfg.ignoreChanges ?? [], fixed: cfg.executorPromptFile ? plannerPrompt(cfg.executorPromptFile, { verification: Boolean(context?.verification_of) }) : '', mustVerify: args.must_verify,
      expectBlocked: args.expect_blocked, verification: Boolean(context?.verification_of), evidenceAvailable: engine !== 'gemini' || (hostAccess === true && args.write === true) });
    if (context !== undefined) argv.push('--context-json');
    const stdin = context === undefined ? prompt : JSON.stringify({ prompt, context });
    hooks?.onStartAttempted?.();
    return run(cfg, argv, { stdin, signal, timeoutMs: BRIDGE_TIMEOUT_MS });
  }

  async function cancel(jobId, signal) {
    const value = await run(cfg, ['cancel', jobId], { timeoutMs: BRIDGE_TIMEOUT_MS });
    if (signal?.aborted && cancelUnconfirmed(value)) {
      throw new Error(`Codex 任务 ${jobId} 的取消未确认：${errorText(value.error ?? value.error_kind ?? value.status)}。` +
        `任务可能仍在运行，用 codex_jobs 核对正确 job_id，再用 codex_status 查询 ${jobId}，不要重派。`);
    }
    return value;
  }

  async function list(filters = {}, signal) {
    const argv = ['list', '--limit', String(filters.limit ?? 20), '--offset', String(filters.offset ?? 0)];
    for (const key of ['cwd', 'owner', 'status']) if (filters[key] !== undefined) argv.push(`--${key}`, filters[key]);
    for (const id of filters.owner !== undefined ? filters.also_owners ?? [] : []) argv.push('--also-owner', id);
    for (const [key, flag] of [['thread_id', '--thread-id'], ['parent_job', '--parent-job'],
      ['task_key', '--task-key'], ['verification_of', '--verification-of']]) if (filters[key] !== undefined) argv.push(flag, filters[key]);
    if (filters.needs_attention) argv.push('--needs-attention');
    if (filters.scope_conflicts) argv.push('--scope-conflicts');
    if (filters.verification_scan) argv.push('--verification-scan');
    if (filters.started_between) argv.push('--started-between', ...filters.started_between.map(String));
    for (const id of filters.job_ids ?? []) argv.push('--job-id', id);
    return query(argv, signal);
  }

  async function output(jobId, { artifact = 'report', offset = 0, limit = 4000 } = {}, signal) {
    return query(['output', jobId, '--artifact', artifact, '--offset', String(offset), '--limit', String(limit)], signal);
  }

  async function review(jobId, review, reviewer, signal) {
    return run(cfg, ['review', jobId, '--reviewer', reviewer],
      { stdin: JSON.stringify(review), signal, timeoutMs: BRIDGE_TIMEOUT_MS });
  }

  async function summary(filters = {}, signal) {
    const argv = ['summary'];
    for (const key of ['cwd', 'owner']) if (filters[key] !== undefined) argv.push(`--${key}`, filters[key]);
    for (const id of filters.owner !== undefined ? filters.also_owners ?? [] : []) argv.push('--also-owner', id);
    if (filters.thread_id !== undefined) argv.push('--thread-id', filters.thread_id);
    for (const key of ['limit', 'offset']) if (filters[key] !== undefined) argv.push(`--${key}`, String(filters[key]));
    for (const id of filters.job_ids ?? []) argv.push('--job-id', id);
    return run(cfg, argv, { signal, timeoutMs: BRIDGE_TIMEOUT_MS });
  }

  const products = (owner) => run(cfg, ['products', '--owner', owner, '--limit', '10000'], { timeoutMs: BRIDGE_TIMEOUT_MS });
  const threadSize = (threadId, signal) => query(['thread-size', threadId], signal);
  const verificationVersion = (jobId, signal) => query(['verification-version', jobId], signal);
  function repeatGuard(cwd, signal) {
    const argv = ['repeat-guard'];
    if (cwd) {
      argv.push('--cwd', cwd);
      const repeat = cfg.repeatFailureGuard ?? REPEAT_FAILURE_DEFAULTS;
      for (const [key, flag] of [['failures', '--repeat-failures'], ['windowHours', '--repeat-window-hours']]) {
        if (repeat[key] !== REPEAT_FAILURE_DEFAULTS[key]) argv.push(flag, String(repeat[key]));
      }
    }
    return query(argv, signal).catch(() => undefined);
  }
  const doctor = (signal) => run(cfg, cfg.runnerMode === 'native' ? ['doctor', '--sandbox'] : ['doctor'],
    { signal, timeoutMs: BRIDGE_TIMEOUT_MS });
  const rollback = (jobId, { check = false } = {}, signal) =>
    run(cfg, ['rollback', jobId, ...(check ? ['--check'] : [])], { signal, timeoutMs: BRIDGE_TIMEOUT_MS });
  const recordRiskTierSkip = (jobId, reason, signal) => {
    const argv = ['record-risk-skip', jobId];
    if (reason) argv.push('--reason', String(reason));
    return query(argv, signal);
  };
  return { start, waitJob, cancel, list, output, review, summary, products, doctor, rollback, threadSize, repeatGuard, verificationVersion, recordRiskTierSkip };
}

export function composePrompt(task, acceptance, scope = [], { hostAccess = false, write = false, ignore = [], fixed = '', mustVerify = [], expectBlocked = [], verification = false, evidenceAvailable = true } = {}) {
  return `${task.trim()}\n\n## 验收标准\n完成后逐条自查，每条都要满足：\n` +
    acceptance.map((a, i) => `${i + 1}. ${a.trim()}`).join('\n') +
    (mustVerify.length ? `\n验收第 ${mustVerify.join('、')} 条必须实测；在 evidence 写清实际运行或观测的结果及可回查的证据位置。` : '') +
    expectBlocked.map(index => `\n第 ${index} 条预计在本环境受阻：不要在这一条上花时间，直接标 blocked，blockers 写 environment 并说明原因。`).join('') +
    '\n\n## 执行约束\n' +
    '- 只做上面任务和验收标准要求的事，不扩大范围，不顺手重构或修改无关文件。\n' +
    '- 脚本可能触及禁止的访问或状态变更时，先只读检查。副作用无法确认、会越出授权或破坏数据时，停该步。\n' +
    (!verification ? evidenceAvailable ? '- 验收靠命令输出、HTTP 响应或其他观测证明时，在授权范围内把完整原始输出存进 {{CONDUCTOR_EVIDENCE_DIR}}，evidence 写文件路径。只在终端里看过的不算留证。用户明确禁止落盘时，证据目录也不得写入，改用已有证据，证据不足记 blocked。\n' : '- 本单是只读或非主机 Gemini 任务，没有证据目录，保持原有权限；无法留存的观测证据如实标 blocked。\n' : '') +
    '- 大段输出只读相关行、计数和失败摘要，保留命令退出码，不把整份日志带入上下文。\n' +
    (scope.length || verification ? '- 核对改动范围时扣除已确认归属其他作业且本单未写的改动。无法归属或本单越界的改动仍须逐项报告，不能只凭并发或目录重叠排除。\n' : '') +
    (scope.length ? `- ${evidenceAvailable ? '除证据目录外，' : ''}只允许改动这些路径：${scope.join('、')}；其他文件一律不要动。\n` : '') +
    (ignore.length ? `- 路径（相对任务目录，用 / 分隔）匹配这些 Python re 正则的文件会被其他进程持续写入：${ignore.join('、')}。` +
      '它们在任务期间的变化不一定是你造成的：不要因此认为现状与任务不符，也不要因此把验收标准标为 blocked；' +
      '任务或验收标准本身要求查看或修改这些文件时照常处理。\n' : '') +
    (hostAccess ? '- 你在沙箱外运行，对这台机器有完全访问权限，可以通过 WSL interop 启动 Windows 程序（pwsh.exe、ssh.exe、Hyper-V cmdlet 等）。' +
      '只做任务需要的事；任务没有点名的虚拟机、文件和网络设置，不要删除、停止、重建或改配置。\n' : '') +
    (hostAccess && !write && !verification ? '- 这是只读调查：证据目录外不要修改任何文件，也不要改变虚拟机、网络或系统状态。\n' : '') +
    '- 计划步骤、工具或路径不可用时，在原授权内换方法证明同一验收结果。不得扩大写入、主机访问或目标范围。' +
    '在 deviations 写明换了什么、为何等价。完成可做的部分。\n' +
    '- 不要为了通过验收去修改验收脚本、测试或判据本身，除非任务明确要求。\n' +
    '- 脚本的关键观测、清理或恢复失败时，须以非零状态退出。\n' +
    (fixed ? '\n## 用户的固定要求\n以下要求适用于每一单，不增加权限，也不扩大范围；与上面的任务、验收标准或执行约束冲突时，' +
      `以上面的为准，并在 deviations 里说明。\n${fixed}\n` : '') +
    '\n## 最后汇报\n最终答复只输出符合给定 JSON 格式的对象：summary 概述结果；items_obtained 填本单实际取到的主要交付条数（采集、检索、读取类任务的帖子、评论、正文、记录等），一条都没取到写 0，不是这类任务写 null；criteria 按上面的顺序逐条给出（条数与验收标准相同，一条对一条，不拆分、不合并、不另加）' +
    'status（met / not_met / blocked）和 evidence（按授权写判定和证据位置，如命令、退出码和原始记录路径，或文件与行号，默认不贴原始输出）。files_changed 列出改动的文件；' +
    'deviations 列出与计划不一致的地方及原因（没有就空数组）；unresolved 列出没解决的问题。\n' +
    '实测结果不符记 not_met；缺权限、环境、输入或证据无法事后补采时记 blocked，写明缺失的前置。' +
    '同一前置导致多条未测时，首条写清，其余引用。未运行的步骤不得报通过。\n' +
    'blockers 列出真实阻塞，没有就 []；每项包含唯一 id、kind、message、question、resolution 五个字符串。' +
    'kind 只用 user_input（缺用户信息）、task_conflict（任务冲突需用户取舍）、environment（环境条件未满足）、implementation（实现待修）。' +
    '前两类必须写清 question；其余没有问题时 question 留空，resolution 写已知解除条件，不确定原因时不要猜分类。\n' +
    'JSON 字符串里的 Windows 路径优先写成 D:/docs/log.txt；必须保留反斜杠时按 JSON 转义。返回前确认整个对象可被 JSON 解析。\n' +
    '任务或验收标准里对最终答复版式的要求（如单独的结论行）写进 summary 即算满足，不算偏离，也不要因此标 blocked。\n';
}

const taskScopePath = (cwd, p) => normPath(/^([A-Za-z]:|\/)/.test(p) ? p : `${cwd.replace(/[\\/]+$/, '')}/${p}`);

// 任务书里的路径按小写、正斜杠比，WSL 的 /mnt/x/ 写成 x:/。
export const pathText = (text) => String(text ?? '').toLowerCase().replace(/\\/g, '/').replace(/\/mnt\/([a-z])(?=\/|$|[^a-z0-9_.-])/g, '$1:');
// name 在 text 里作为一个完整路径出现：相对写法前面是开头、空白、引号、标点或 /（metadata.json 不算 data.json）；
// 后面不能接着路径字符，/ 或 . 之后也不能接着更深的路径、更长的扩展名（findings/other.md 不算提到 findings/a.md）。
const PATH_LEFT = /[\s'"`“”‘’「」『』《》()（）【】[\]:：,，、;；/]/u;
export function mentionsPath(text, name) {
  const absolute = /^([a-z]:|\/)/.test(name);
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
    const before = text[i - 1], after = text[i + name.length], then = text[i + name.length + 1] ?? '';
    if (before !== undefined && (absolute ? /[a-z0-9_.\-/]/.test(before) : !PATH_LEFT.test(before))) continue;
    if (after !== undefined && /[a-z0-9_-]/.test(after)) continue;
    if ((after === '/' && /[\p{L}\p{N}_.-]/u.test(then)) || (after === '.' && /[a-z0-9]/.test(then))) continue;
    return true;
  }
  return false;
}

const evidenceDirectory = (value) => value.evidence_available === false ? undefined : value.evidence_dir || (value.log_dir ? `${value.log_dir}/evidence` : undefined);

function confirmedPeerChanges(source) {
  const changes = source.files_changed_elsewhere;
  if (!changes?.length || !changes.every(change => change.confirmed === true)) return '';
  const count = source.files_changed_elsewhere_total ?? changes.length;
  return `已确认归属其他作业且未计入本单的快照改动（共 ${count} 个）：` +
    changes.slice(0, 12).map(change => `${change.path} → ${change.job_id}`).join('、') +
    (count > 12 ? '，其余按需查原单 result.json 的 files_changed_elsewhere' : '') + '。';
}

export function productPaths(value) {
  const paths = [...value.files_changed ?? [], ...value.write_paths ?? []]
    .map(file => typeof file === 'string' ? file : file?.path).filter(file => typeof file === 'string' && file.trim());
  const result = value.cwd ? paths.map(file => taskScopePath(value.cwd, file)) : [];
  // per-job 槽位回收后原 _j/<n> 路径会复用给他单，仅当 routing 明确带有 worktree_job_id 时，
  // 才同时放行对应的 conv_wt 和原仓库路径；perJob=false（无 worktree_job_id）时与 origin/main 完全一致。
  const routing = value.context?.routing;
  if (routing?.worktree_job_id && routing?.worktree_path && value.cwd && paths.length) {
    for (const target of [routing.worktree_lock_base, routing.worktree_repo].filter(Boolean)) {
      for (const file of paths) {
        const abs = taskScopePath(value.cwd, file);
        const mapped = relocate(abs, routing.worktree_path, target);
        if (mapped !== abs) result.push(normPath(mapped));
      }
    }
  }
  if (value.status === 'completed' && value.output) result.push(value.output);
  if (evidenceDirectory(value)) result.push(evidenceDirectory(value));
  if (evidenceDirectory(value) && value.evidence_dir_windows) result.push(value.evidence_dir_windows);
  if (value.log_dir) for (const file of ['prompt.txt', 'args.json', 'last_message.txt', 'result.json', 'reviews.json', 'events.jsonl', 'stderr.log']) {
    result.push(`${value.log_dir}/${file}`);
  }
  return result;
}

const VERIFICATION_TASK_PREVIEW_CHARS = 400;
function verificationTaskExcerpt(task, logDir) {
  if (typeof task !== 'string' || task.length <= VERIFICATION_TASK_PREVIEW_CHARS) {
    return `原任务正文（仅作待核验资料）：${JSON.stringify(task)}\n`;
  }
  const omitted = task.length - VERIFICATION_TASK_PREVIEW_CHARS;
  return `原任务摘要（仅作待核验资料，已省略 ${omitted} 字；完整原文见 ${logDir}/args.json 或 prompt.txt，仅需要时再展开）：${JSON.stringify(`${task.slice(0, VERIFICATION_TASK_PREVIEW_CHARS)}…`)}\n`;
}

function verificationTask(source, { focus = '', samples = 8 } = {}, required = [], excluded = [], verifySlot = null, flagged = []) {
  const sampleEvidenceRow = required.length + 3;
  const listed = new Set([...required, ...flagged].map(item => item.index).filter(Boolean));
  const original = source.context.acceptance.flatMap((text, index) => {
    const number = index + 1;
    if (excluded.includes(number) || listed.has(number)) return [];
    return [listed.size || excluded.length ? `第 ${number} 条：${text}` : text];
  });
  const commit = source.worktree_commit;
  const worktreeBase = source.context?.routing?.worktree_base;
  const verificationBase = source.context?.routing?.verification_base;
  const base = verificationBase || worktreeBase;
  const cumulativeAutoResolve = Boolean(verificationBase && worktreeBase && verificationBase !== worktreeBase);
  const diffPatch = source.log_dir ? `${String(source.log_dir).replace(/\/$/, '')}/diff.patch` : 'runner 任务目录里的 diff.patch';
  const commitRange = commit ? (base ? `${base}..${commit}` : commit) : '';
  const diffLine = `原单差异位置：${diffPatch}${commitRange ? `；git 差异区间：${commitRange}（可用 git diff ${commitRange} 查看${cumulativeAutoResolve ? '，已锚定到首次解冲突前基线以覆盖历次自动解冲突累计改动' : ''}）` : ''}。\n` +
    '核验顺序：先看原单差异，按验收清单对每条验收项回答“是/否”并附一行证据（按 report.v2.schema.json 对应 met/not_met/blocked 与一行 evidence）；只有靠差异判断不了时才打开其他文件。\n';
  const snapshotLine = commit && (verifySlot || source.context?.routing?.worktree_job_id)
    ? `本单独立提交：${commit}${base ? `（${cumulativeAutoResolve ? '累计核验基线' : '基线'}：${base}）` : ''}，当前核验目录已固定在该提交的只读快照上；可用 git diff ${base ? `${base}..` : ''}${commit} 查看本单精确改动范围${cumulativeAutoResolve ? '（包含前一次自动解冲突尝试的累计改动，请一并核查是否存在越界修改）' : ''}。\n`
    : '';
  return `你是独立核验员。这是新线程，不续接原作者的思路，也不把原报告当作事实。\n` +
    `核验对象 job_id：${source.job_id}\n` +
    `原任务目录：${verifySlot?.cwd ?? source.cwd}\n` +
    snapshotLine +
    `原任务记录目录：${source.log_dir}\n` +
    (source.files_changed_elsewhere?.length ? `${confirmedPeerChanges(source)}\n` : '') +
    diffLine +
    (evidenceDirectory(source)
      ? `按每条验收项先定位原始证据（命令输出、文件、差异）：先查证据目录 ${evidenceDirectory(source)}${source.evidence_dir_windows ? `（Windows 路径：${source.evidence_dir_windows}）` : ''} 的原始输出、对应产物文件与差异；仅在需要对照任务要求、上下文不足或依据矛盾时，再按需展开记录目录中 prompt.txt、args.json、last_message.txt、result.json 的相关片段或全文。\n`
      : '原执行单没有证据目录；按每条验收项先定位原始证据（命令输出、文件、差异）与原始产物，仅在需要对照任务要求或报告细节时再按需展开记录目录的 prompt.txt、args.json、last_message.txt、result.json 全文；仅自述的观测结论记 [缺证据]。\n') +
    verificationTaskExcerpt(source.context.task, source.log_dir) +
    (listed.size ? '下方验收清单已逐条列出必验和未满足项，抽查优先覆盖其余结论。\n' : '') +
    (original.length ? `原验收标准：${JSON.stringify(original)}\n` : '') +
    (excluded.length ? `原验收第 ${excluded.join('、')} 条历史记录已结案，不再核验，即使在原始任务书中看到也跳过。\n` : '') +
    `已记录的产物路径：${JSON.stringify(productPaths(source))}\n` +
    `重点：${focus || '优先核对关键结论、数字和引用。'}\n` +
    (required.length ? `先核对必验的原验收第 ${required.map(item => item.index).join('、')} 条，再抽查其余结论。逐条运行允许的只读检查或回查原始运行记录；evidence 写观测结果和可定位的来源，只有自报或静态推断时记 blocked。\n` : '') +
    `独立抽查 ${samples} 条带出处的结论；不足 ${samples} 条则全部核对，并说明实际条数。不要只复述原报告。\n` +
    `逐条回到原始出处，优先定位与该项直接相关的命令输出、文件切片或差异，仅在需要时再展开全文，检查原文、上下文、数字与计算；找不到出处、出处不支持结论时明确说无法确认，不要猜测。\n` +
    `criteria 只按验收标准逐条给出，条数与验收标准相同，不要为每条抽查结论另加一行。抽查的每条结论写在第 ${sampleEvidenceRow} 条验收的 evidence 里，各占一行：` +
    `核对的结论；出处（文件与行号或可定位的来源）；是否属实（属实/不属实/无法确认）；不属实时实际是什么。\n` +
    `按 report.v2.schema.json 返回；第 ${sampleEvidenceRow} 条在有结论不属实时记 not_met，没有不属实但有无法确认时记 blocked，并说明缺少什么；summary 汇总抽查数和结果。\n` +
    '每条 blocked 的 evidence 必须以一个标签开头：[缺证据]（执行证据未留下或只有自述）、[环境]（网络、工具、超时、平台）、[需用户]（缺用户信息、凭据、授权或外部材料）、[需改状态]（检查有副作用，只读核验不做）。\n' +
    `这是只读核验，项目写入范围为空。预期从原任务目录实际运行验收检查，允许产生临时文件和测试缓存。` +
    (source.sandbox === 'danger-full-access' ? '将临时文件和测试缓存放到项目外的临时目录。' : '将临时文件和测试缓存放到 TMPDIR。') +
    `保持项目、产物、日志和系统状态不变；需要在项目内写入或改变系统状态的检查应报告其限制。files_changed 必须为 []。`;
}

// 不在 scope 内的改动；没给 scope 或 runner 没给出改动清单时返回 undefined
export function outOfScope(value, cwd, scope) {
  if (!scope?.length || !Array.isArray(value.files_changed)) return undefined;
  const roots = scope.map(p => taskScopePath(cwd, p));
  const outside = value.files_changed.map(f => f.path).filter(p => !roots.some(r => under(taskScopePath(cwd, p), r)));
  return Array.isArray(value.out_of_scope) ? [...new Set([...value.out_of_scope, ...outside])] : outside;
}

function logicalLockPath(p, routing) {
  if (typeof p !== 'string' || !routing?.worktree_path || !routing?.worktree_lock_base) return p;
  return withinReal(p, routing.worktree_path) ? normPath(relocate(p, routing.worktree_path, routing.worktree_lock_base)) : p;
}

// 与 runner 的 write_lock_roots 同口径：主机访问写单（以及 per-job worktree 下声明了 scope 的沙箱写单）按逻辑路径只锁 scope；
// 共享被忽略目录（worktree_lock_all）、路径穿过 junction 逃出槽位或未写 scope 时锁整个逻辑对话目录；
// writable_roots 和仓库外的 scope 路径不论走哪个分支都并入写锁根目录。
function writeLockRoots(cwd, sandbox, scope, writableRoots, routing = null) {
  const hasLockBase = Boolean(routing?.worktree_path && routing?.worktree_lock_base);
  const rawScope = (scope ?? []).filter(p => typeof p === 'string' && p.trim());
  const rawWritable = (writableRoots ?? []).filter(p => typeof p === 'string' && p.trim());
  const physicalLockPath = p => {
    const absolute = taskScopePath(cwd, p);
    const local = process.platform === 'win32' ? absolute : wslPath(absolute);
    return process.platform === 'win32' && /^\/(?!\/)/.test(local)
      ? normPath(local) : normPath(resolveRealPath(local));
  };
  const lockPath = p => {
    const physical = physicalLockPath(p);
    return process.platform === 'win32' && /^\/(?!\/)/.test(physical)
      ? physical : logicalLockPath(physical, routing);
  };
  const extraWritable = rawWritable.map(lockPath);

  if (hasLockBase) {
    const wtPath = routing.worktree_path;
    const wtReal = resolveRealPath(wtPath);
    const escapes = findJunctionEscapes(wtPath, [...rawScope, ...rawWritable], {
      cwd,
      repo: routing.worktree_repo,
      lockBase: routing.worktree_lock_base,
    });
    if (routing.worktree_lock_all === true || escapes.length > 0) {
      const roots = [
        normPath(routing.worktree_lock_base),
        ...(routing.worktree_shared_ignored_roots ?? []).map(normPath),
        ...escapes.map(normPath),
      ];
      for (const p of rawScope) {
        const real = physicalLockPath(p);
        if (!within(real, wtReal)) roots.push(normPath(real));
      }
      roots.push(...extraWritable);
      return [...new Set(roots)];
    }
  }
  if (rawScope.length && (sandbox === 'danger-full-access' || (sandbox === 'workspace-write' && hasLockBase))) {
    return [...new Set([
      ...rawScope.map(lockPath),
      ...extraWritable,
    ])];
  }
  const cwdReal = resolveRealPath(cwd);
  const externalScope = [];
  for (const p of rawScope) {
    const real = physicalLockPath(p);
    if (!within(real, cwdReal)) externalScope.push(logicalLockPath(normPath(real), routing));
  }
  return [...new Set([
    logicalLockPath(normPath(cwd), routing),
    ...extraWritable,
    ...externalScope,
  ])];
}

const rootsOverlap = (a, b) => Boolean(a && b) && (under(a, b) || under(b, a));

// 计算写入单的写锁根与宽根（等于 cwd 或其上级目录）。
// 复用 writeLockRoots 的路径规范化与逻辑映射；workspace-write 无 per-job worktree（或 worktree_lock_all）时
// writeLockRoots 会固定锁整个 cwd，此时仅当未写 scope 或显式在 scope/writable_roots 写了宽路径才算宽根。
function broadWriteLockRoots(cwd, sandbox, scope, writableRoots, routing = null) {
  const cwdRoot = logicalLockPath(normPath(cwd), routing);
  if (!cwdRoot) return { roots: [], broadRoots: [] };
  const roots = writeLockRoots(cwd, sandbox, scope, writableRoots, routing);
  const rawScope = (scope ?? []).filter(p => typeof p === 'string' && p.trim());
  const rawWritable = (writableRoots ?? []).filter(p => typeof p === 'string' && p.trim());
  const hasLockBase = Boolean(routing?.worktree_path && routing?.worktree_lock_base);
  const declaredImplicitCwd = rawScope.length > 0 &&
    ((sandbox === 'workspace-write' && !hasLockBase) || routing?.worktree_lock_all === true);
  let broadRoots;
  if (declaredImplicitCwd) {
    const declared = [...rawScope, ...rawWritable].map(p => logicalLockPath(taskScopePath(cwd, p), routing));
    broadRoots = roots.filter(r => r && under(cwdRoot, r) && declared.some(d => d && under(cwdRoot, d) && under(d, r)));
  } else {
    broadRoots = roots.filter(r => r && under(cwdRoot, r));
  }
  return { roots, broadRoots };
}

function widensOverlappingScope(previousCwd, original, cwd, requested) {
  if (!original?.length) return false;
  if (!requested?.length && normPath(previousCwd) === normPath(cwd)) return true;
  const before = original.map(p => taskScopePath(previousCwd, p));
  const after = requested?.length ? requested.map(p => taskScopePath(cwd, p)) : [normPath(cwd)];
  return after.some(p => before.some(r => under(p, r) || under(r, p))) &&
    after.some(p => !before.some(r => under(p, r)));
}

// 外部看门狗通过 send-request 补发的固定话术。
const AUTOMATIC_TEXTS = new Set(['继续']);
const messageText = (e) => (Array.isArray(e.data?.content) ? e.data.content : []).filter(c => c?.type === 'text').map(c => c.text).join('\n');
// 用户本人最近一条消息的文字：不算插件代发、看门狗补发和其他来源（技能说明、记忆召回）的消息。
export function lastUserText(log) {
  const user = log.findLast(e => e.type === 'user/message' && e.data?.source?.kind === 'user' &&
    !e.data.source.via?.startsWith('codex-conductor') && !AUTOMATIC_TEXTS.has(messageText(e).trim()));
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
  const text = (e) => (Array.isArray(e.data?.content) ? e.data.content : []).filter(c => c?.type === 'text').map(c => c.text).join('\n');
  // autoResume submits its restart notice with the user source; nobody answered anything.
  // 插件自己代发的续接、看门狗补发的“继续”都不是用户回复（宿主提问的自动代答 kind 是 user-question-reply，本来就不算）。
  const user = log.findLastIndex(e => e.type === 'user/message' && e.data?.source?.kind === 'user' &&
    !e.data.source.via?.startsWith('codex-conductor') && !(autoMessage && text(e) === autoMessage) && !AUTOMATIC_TEXTS.has(text(e).trim()));
  if (user < 0) return false;
  const replyAt = log[user].at ?? log[user].time;
  const review = job.verification;
  if (review?.blockers?.length && Number.isFinite(review.time) &&
      (!Number.isFinite(replyAt) || replyAt <= review.time * 1000)) return false;
  const label = `Codex ${job.job_id}`;
  const native = log.findLast(e => e.type === 'job/registered' && e.data?.kind === 'codex' && e.data.owner === owner &&
    (e.data.label === label || e.data.label?.startsWith(`${label} · `)));
  const settled = native?.data?.jobId && log.findLastIndex(e => e.type === 'job/settled' && e.data?.jobId === native.data.jobId);
  return Number.isInteger(settled) && settled >= 0 ? user > settled :
    Number.isFinite(replyAt) && Number.isFinite(job.finished_at) && replyAt > job.finished_at * 1000;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_REASONS = ['concurrency_or_locking', 'cross_session_state', 'security_boundary', 'data_migration', 'prior_rework'];
const defaultEffort = (cfg, write) => write === true ? cfg.effort : cfg.readOnlyEffort || cfg.effort;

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
  if (args.wait_seconds !== undefined && (!Number.isInteger(args.wait_seconds) || args.wait_seconds < 0)) {
    throw new Error('codex_run: wait_seconds 必须是非负整数');
  }
  for (const k of ['scope', 'writable_roots', 'required_writes']) {
    if (args[k] !== undefined && (!Array.isArray(args[k]) || args[k].length > 50 ||
      args[k].some((s) => typeof s !== 'string' || !s.trim()))) {
      throw new Error(`codex_run: ${k} 必须是不超过 50 个非空路径`);
    }
  }
  if (args.writable_roots?.length && args.write !== true) throw new Error('codex_run: writable_roots 需要 write=true');
}

// 执行完成不等于独立验收通过；模型自报全 met 仍需规划端核验。
export function reviewState(value) {
  const report = Object.hasOwn(value, 'structured') ? value.structured : value.report;
  const counts = { met: 0, not_met: 0, blocked: 0 };
  const criteria = Array.isArray(report?.criteria) ? report.criteria : [];
  for (const item of criteria) if (Object.hasOwn(counts, item?.status)) counts[item.status]++;
  const valid = validReport(report);
  const unknown = unknownState(value);
  const execution = unknown ? 'unknown' : value.error_kind === 'schema_invalid' ? 'completed' : value.status;
  const pending = execution === 'running';
  const reportStatus = unknown ? 'missing' : pending ? 'pending' : value.error_kind === 'schema_invalid' || value.report_status === 'invalid' ? 'invalid'
    : report === undefined ? 'missing' : valid ? 'valid' : 'invalid';
  const expected = value.acceptance ?? value.context?.acceptance;
  const attention = execution !== 'completed' || reportStatus !== 'valid' || counts.not_met > 0 || counts.blocked > 0 ||
    report?.unresolved?.length > 0 || report?.deviations?.length > 0 || report?.blockers?.length > 0 || value.out_of_scope?.length > 0 ||
    Boolean(value.worktree_commit_error) || Boolean(value.needs_manual_review) || (Array.isArray(value.unexpected_deletions) && value.unexpected_deletions.length > 0) ||
    (Array.isArray(expected) && expected.length !== criteria.length);
  return { execution_status: execution, report_status: reportStatus,
    review_status: pending ? 'pending' : attention ? 'needs_attention' : 'needs_verification', criteria_counts: counts };
}

// 将 runner 的规范化路径用于范围检查，并把 structured 汇报改名为 report。
// schema_invalid 的执行回合已结束，保留原始答复并把报告标为无效，等待独立核验。
export function withReport(value) {
  const { structured, ...rest } = value;
  if (rest.context?.acceptance) rest.acceptance = rest.context.acceptance;
  const outside = outOfScope(rest, rest.cwd, rest.scope_paths);
  if (outside) rest.out_of_scope = outside;
  Object.assign(rest, reviewState({ ...rest, ...(structured !== undefined ? { structured } : {}) }));
  if (rest.status === 'failed' && rest.error_kind === 'schema_invalid') {
    const { error_kind: _kind, error, retryable: _retryable, ...done } = rest;
    const prefix = 'Final message is not valid JSON: ';
    const detail = typeof error === 'string' && error.startsWith(prefix) ? `\nJSON 解析错误：${error.slice(prefix.length)}` : '';
    const value = { ...done, status: 'completed', report_note: 'Codex 没按 JSON 格式逐条汇报，核验时以 final_message 和实际文件为准。' + detail };
    return { ...value, blocking: blockingState(value) };
  }
  if (structured === undefined) return { ...rest, blocking: blockingState(rest) };
  const lists = ['criteria', 'files_changed', 'deviations', 'unresolved'];
  if (!structured || typeof structured !== 'object' || Array.isArray(structured) ||
      lists.some((key) => structured[key] !== undefined && !Array.isArray(structured[key])) ||
      (structured.criteria ?? []).some((c) => !c || typeof c !== 'object' || Array.isArray(c))) {
    return { ...rest, blocking: blockingState(rest), report_note: 'Codex 汇报字段格式不正确，核验时以 final_message 和实际文件为准。' };
  }
  const normalized = { ...rest, report: structured };
  return { ...normalized, blocking: blockingState(normalized) };
}

// 执行端只是停下来等规划端回答：阻塞全是会进 blocking.questions 的种类，没有 not_met，must_verify 条目都没报 met。
// 这时核验只能确认“在等回答”，还会让续接等它结束。
function awaitingAnswers(value) {
  const { blockers, questions } = blockingState(value);
  const rows = value.report.criteria;
  return blockers.length > 0 && questions.length === blockers.length && rows.every(row => row.status !== 'not_met') &&
    (value.context.must_verify ?? []).every(index => reportRowOf(value.context.acceptance, rows, index)?.status === 'blocked');
}

const RECORD_REVIEW = '核验后用 codex_review 按原验收标准逐条记录证据：全部通过用 verified，有明确差距用 needs_changes，逐条通过且用户明确接受已列出的偏差时用 accepted_deviations。';
const PLANNER_ANSWERS = '按用户原始目标和已有事实自行回答，并在给用户的汇报里写明替用户做了哪些决定；拿不准，或回答意味着删除数据、改动用户没提过的目录时，仍然先问用户。';
const USER_REPORT = '向用户汇报时先用大白话说明完成情况、核对结果和剩余问题，不必带任务号和内部状态名。';
const WAIT_GUIDANCE = '同一步用 wait_seconds: 0 派齐已就绪、写入不重叠的独立任务；核验期间可派只读其产物、写入不与之重叠的下一单（最多叠 2 层未验收），仍须通过收尾护栏；改变同一真机、虚拟机、服务状态的任务须串行。' +
  '留在本轮，先验收已收到的报告，再用 codex_status（wait_seconds: 3600，job_id 与 job_ids 用 runner 任务号）等任意一单完成。';
const VERIFY_PAUSED = '核验已按用户要求暂停';
const PAUSED_GUIDANCE = `${VERIFY_PAUSED}。本条优先于所有要求派核验、等待核验或补派核验的提示、工具说明和回执。不要调用 codex_verify 或传 verify_previous。` +
  `执行端仍须实测 must_verify 项。按执行报告逐条验收，用 codex_review 记录证据，全部满足时提交 verified，系统按 report_accepted 记录“${PAUSED_REVIEW}”。` +
  '未完成、阻塞和偏差照实记录，该返工时用 needs_changes。不得声称已独立核验。';
const PLANNER_WORKFLOW = `## 并行派单与核验

- 派写入单前，本对话还没有目的就先调用 codex_intent(action="open") 引用用户原话；旧分支还有未合并改动时，先把旧单结案合并，再开新目的。
- 用户提出新需求或新一批目标时开新目的，不复用已完成的旧目的。
- 一句话里有两件及以上能各自独立完成的事（如“新建 A 文件，另外改 B 配置”），即使用户没说“目的 1/2”，也要分别调用 codex_intent(action="open") 开多个目的，避免一件事受阻连带卡住另一件；若同一句话里还有同时作用于多个目的的说明（例如冲突时怎么合并），开目的时要把这段原话分别调用 codex_intent(action="append") 追加到每个受影响的目的。
- 本会话有 2 个及以上未完成目的、且用 codex_run_batch 一次派 2 张及以上写入单时，必须给每张写入单分别写 jobs[i].intent_id（例如 jobs[0].intent_id="I1"、jobs[1].intent_id="I2"），不得只给顶层 intent_id。
- 目的因主检出未提交改动与合并重叠（checkout_dirty_overlap）等原因转为“等你”（waiting_user）时，严禁修改、stash、checkout、reset、clean 或提交主检出里的文件，严禁用 git worktree list 等方式找主仓路径去改；必须停下告诉用户哪些文件挡住了哪个目的，请用户自己提交或处理，处理后插件每 2 分钟自动重试合并。
- 注册计划任务、服务、开机启动或其他长期运行项时，脚本必须使用主仓库路径（等本单合并后再注册，或另开一单在合并后注册），输出、日志、状态写到仓库外的稳定目录；不得使用当前临时工作区或槽位（_j/<n>）路径。
- 同一步用 wait_seconds: 0 派出已就绪的独立任务，需要前一单结果、写入范围重叠或改变同一真机、虚拟机、服务状态时须串行。大任务能按独立结果和互不重叠的写入范围拆分时并行派出；不要拆得过碎，避免核验和协调开销。
- 先看当前核验开关，暂停指令优先。核验可用时，blocked、not_met 可触发插件自动核验，先查回执，已派不重复派，受阻且无可核验产出先解阻。按复核规则确需核验时，仅对有产出且无可复用核验的单用 codex_verify({job_id: "已完成的任务号", wait_seconds: 0})。must_verify、安全与数据完整性等强制核验仍须完成。回执标明「风险分级跳过核验」时不手动补派 codex_verify，核对报告无误后直接用 codex_review 结案。普通条目证据充分时可直接用 codex_review 记录。不等核验结束就推进：下一单（含链式任务的下一棒）只读上一单的产物、写入范围不与它的产物或 scope 重叠且通过收尾护栏时，同一步派出。下一单要改上一单的产物文件时，等核验结束再派，避免 verification_writes_running。下一单用到上一单的结果时，在任务书里写明上一单的任务号或产物路径（或用 builds_on 声明），这样派出的单记为建立在未验收任务之上，最多叠 2 层；互不相关的单不受层数限制。
- 核验判 not_met 或记 needs_changes 时，先用 codex_continue 返工原单，再看回执列出的下游任务是否用到了受影响的内容：用到的等原单返工通过后重新核验，没用到的在它的 codex_review notes 写「upstream:原单任务号: 理由」（不必等原单返工结束）。向用户报告完成前，所需核验必须通过并用 codex_review 记录，既有质量和安全要求照常执行。
- 有单在跑时先推进其他获准的独立工作；需要等待时，用 codex_status({job_id: "J1", job_ids: ["J2", "J3"], wait_seconds: 3600}) 等任意一单完成，同时结束的会一起返回，其余继续跑。先处理已返回的报告，再等剩余任务，不零等待轮询或重复派单。有 DSH 后台任务服务时，空闲会话也会收到完成通知；用户叫停后不靠通知自动续跑。
`;
const waitForJob = (jobId) => `先派齐本批获准的独立任务，再留在本轮等结果，例如 codex_status(${JSON.stringify({ job_id: jobId, wait_seconds: 3600 })})；` +
  '本批还有别的单在跑时加上 job_ids 一起等，哪单先结束先返回。先验收已收到的报告，再等尚未完成的单，勿零等待轮询或重派。';
const RERUN_AFTER_CHANGE = { type: 'string', minLength: 1,
  description: '外部条件已经改变时填写具体变化（例如用户修好了虚拟机），允许本次重新运行此前反复失败的步骤。' };
const minutes = seconds => Math.round(seconds / 60);
const EXPECT_BLOCKED = { type: 'array', items: { type: 'integer', minimum: 1 },
  description: '预计在本环境无法完成的验收条目编号（从 1 起）。执行端直接标 blocked 并说明环境原因。' };
const ACCEPTANCE_NEEDS = { type: 'array', items: { type: 'object', additionalProperties: false,
  properties: { index: { type: 'integer', minimum: 1 }, steps: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } },
  required: ['index', 'steps'] }, description: '显式声明验收条目依赖的步骤名称（Verb-Noun 或脚本文件名），派单时提示本目录的近期重复失败。' };
const SCRIPT_EXTENSIONS = new Set('ps1 psm1 psd1 py pyi sh bash zsh fish js mjs cjs ts jsx tsx bat cmd rb pl php lua'.split(' '));
const stepWords = step => (step.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(word => !SCRIPT_EXTENSIONS.has(word));
function predispatchWarnings(args, cwd, parent, repeat) {
  if (repeat?.status !== 'completed') return [];
  const warnings = new Set();
  const report = parent?.report ?? parent?.structured;
  const previous = parent?.predispatch ?? (validReport(report) && report.blockers?.some(blocker => blocker.kind === 'environment')
    ? { acceptance: parent.context?.acceptance, criteria: report.criteria } : undefined);
  if (parent?.cwd && normPath(parent.cwd) === normPath(cwd) && previous && Number.isFinite(parent.finished_at) &&
      Number.isFinite(repeat._changed_at) && repeat._changed_at <= parent.finished_at) {
    args.acceptance.forEach((criterion, i) => {
      if (criterion === previous.acceptance?.[i] && reportRowOf(previous.acceptance, previous.criteria, i + 1)?.status === 'blocked') {
        warnings.add(`第 ${i + 1} 条在本环境上一轮已受阻且之后无改动：要么改验收项，要么先解决环境，要么在派单时用 expect_blocked 标出这一条`);
      }
    });
  }
  for (const { index, steps } of args.acceptance_needs ?? []) {
    for (const word of new Set(steps.flatMap(stepWords))) {
      const hash = createHash('sha1').update(word).digest('hex').slice(0, 8);
      const failure = repeat.standing?.find(entry => entry.words?.includes(hash));
      if (failure) warnings.add(`第 ${index} 条依赖的步骤 ${word} 在本目录近期反复失败（${failure.failures} 次、约 ${minutes(failure.seconds)} 分钟）：先解决环境、改验收项，或用 expect_blocked 标出这一条`);
    }
  }
  return [...warnings];
}
function repeatStandingLine(standing) {
  if (!standing?.length) return '';
  const failures = standing.reduce((sum, step) => sum + step.failures, 0);
  const seconds = standing.reduce((sum, step) => sum + step.seconds, 0);
  return `这个目录有 ${standing.length} 个步骤近期反复失败（共 ${failures} 次、约 ${minutes(seconds)} 分钟），环境问题未解决前，依赖它们的工作会被拦下。`;
}
function repeatBlockLine(blocks) {
  if (!blocks?.length) return '';
  // 整理报告时同一步骤还可能被拦一次，此前的失败只计一份。
  const prior = [...new Map(blocks.map(block => [block.step, block])).values()];
  const failures = prior.reduce((sum, block) => sum + block.prior_failures, 0);
  const seconds = prior.reduce((sum, block) => sum + block.prior_seconds, 0);
  return `runner 拦下了重复运行同一个失败步骤 ${blocks.length} 次（此前已失败 ${failures} 次、约 ${minutes(seconds)} 分钟）；` +
    '依赖它的验收项应记 blocked（environment 或 user_input），不要再派同样依赖它的任务；外部情况已经改变时，下一单带 rerun_after_change 写明改变了什么。';
}
// 核验任务里记抽查结论是否属实的那一条验收的开头；收尾护栏按它找这一行。
const SAMPLE_VERDICT = '每条写明核对的结论、出处、是否属实';
const SERVICE_FAILURE = new Map([
  ['reconnect_timeout', 'Codex 重连超时'], ['router_down', 'Codex 本地路由不可达'],
  ['idle_timeout', 'Codex 执行空闲超时'], ['transient', '模型服务或连接暂时异常'],
  ['timeout', 'Codex 执行达到总超时，runner 不自动重试'],
  ['permission_denied', '执行端要做的操作超出本单权限（多为只读单写文件），被自动拒绝；需要落盘的任务派 write=true 并声明 scope，' +
    '只读调查让结论写进报告，不要在只读单的 task 里要求写文件'],
  ['command_hung','一条命令开着却长时间没有任何输出，runner 判定卡死并结束了这次运行、不自动重试；' +
    '不要原样重派同一条命令，改成自带超时或放到后台，或把依赖它的验收记 blocked'],
  ['sandbox_setup_failed', 'Windows Codex 沙箱初始化失败，命令未启动'],
]);

function failureReceipt(value, cause) {
  const attempts = value.attempts ?? value.attempt;
  const files = value.files_changed_total ?? value.files_changed?.length;
  return `${cause}。${attempts == null ? '尝试次数未记录' : `runner 共尝试 ${attempts} 次`}，` +
    (files == null ? '文件改动数未记录。' : `记录的文件改动共 ${files} 个。`) +
    (files > 0 ? '先用 git status 或对比文件确认现状。' : '');
}

// 核验员把原验收条目改写着报、没按核验清单逐条回报时，必验条目对不上任何一行，codex_review 会拒绝；结束时就说清，免得规划端以为插件没关联上。
function unmappedVerificationAdvice(value) {
  const acceptance = value.context?.acceptance;
  const rows = (value.structured ?? value.report)?.criteria;
  if (!Array.isArray(acceptance) || !Array.isArray(rows)) return '';
  const missing = acceptance.flatMap((item, i) => /^原验收第 \d+ 条（必须实测）/.test(item) && !reportRowOf(acceptance, rows, i + 1) ? [i + 1] : []);
  return missing.length ? `\n这份核验报告 ${rows.length} 行、核验清单 ${acceptance.length} 条，没有逐条对应：清单第 ${missing.join('、')} 条（必验）找不到对应行，` +
    `不能作为原任务必验条目的依据。需要时对 ${value.context.verification_of} 再派 codex_verify，focus 写明“criteria 按核验清单逐条回报，条数与清单相同”。` : '';
}

function blockedVerificationAdvice(value) {
  const source = value.context?.verification_of;
  if (!source) return '';
  const groups = new Map(['缺证据', '环境', '需用户', '需改状态'].map(label => [label, []]));
  (value.structured?.criteria ?? value.report?.criteria ?? []).forEach((row, index) => {
    const label = row.status === 'blocked' && /^\[(缺证据|环境|需用户|需改状态)\]/.exec(String(row.evidence).trimStart())?.[1];
    if (label) groups.get(label).push(index + 1);
  });
  const actions = {
    缺证据: `在原线程 codex_continue ${source}，让执行端补采完整原始输出存进证据目录（见执行任务书），再对 ${source} codex_verify。`,
    环境: `稍后对 ${source} 重新 codex_verify，或下一单用 expect_blocked 声明预计受阻项。`,
    需用户: '按现有授权记 accepted_deviations 并写明原因（可用 owner_only 保留开放项），或者问用户。',
    需改状态: '按现有授权记 accepted_deviations 并写明原因（可用 owner_only 保留开放项），或者问用户。',
  };
  return [...groups].filter(([, rows]) => rows.length)
    .map(([label, rows]) => `\n[${label}] 第 ${rows.join('、')} 条：${actions[label]}`).join('');
}

const PRODUCTS_VERIFY_NUDGE = '任务结束后只做机械核对：产物在不在、结论有没有带出处、数字对不对得上；内容是否属实用 codex_verify 交给独立 Codex 核验。';
function stripProductsVerifyNudge(text) {
  if (typeof text !== 'string' || !text.includes(PRODUCTS_VERIFY_NUDGE)) return text;
  return text.split('\n').filter(line => line.trim() !== PRODUCTS_VERIFY_NUDGE).join('\n');
}

// resumed：这次是否带了 resume；codex_status 不知道时传 undefined，按 runner 有没有给 thread_id 判断
// readOnly：这次是不是只读任务；host_access=true、write=false 的任务沙箱是 danger-full-access，只能由调用方告知
export function nextStep(value, acceptance, resumed, { readOnly = value.context?.write === false || value.sandbox === 'read-only', plannerAnswers = false, plannerReads = 'open', ownerDecisions, lockEngine = false, verifyPaused = false } = {}) {
  const blocking = blockingState(value);
  if (blocking.next_action === 'done' && reportOnly(value)) {
    return `${PAUSED_REVIEW}。已按执行报告结案，完整依据可用 codex_output artifact=review 重读。` +
      (emptyResult(value) ? '结果为空，须如实说明缺少的内容。' : '');
  }
  if (blocking.next_action === 'done') return `独立核验已记录（${value.verification_status}）。本轮已关闭；完整依据可用 codex_output artifact=review 重读。` +
    (emptyResult(value) ? `注意：这一单交付的是空结果（报告：「${String(emptyResult(value)).slice(0, 80)}」），核验确认的是空结果属实，不是取到了内容。` +
      '向用户汇报写“核验通过但结果为空”，并说明缺了什么，不要说成验收全部通过。'
      : emptyState(value)?.unclear ? `注意：报告概述里既有取到 0 的说法又有其他计数（「${emptyState(value).unclear.slice(0, 80)}」），插件判断不了这一单是不是空结果；` +
        '向用户汇报前先核对产物里实际取到的条数。' : '');
  if (value.error_kind === 'model_refused' && value.refusal_scope) {
    return failureReceipt(value, `${REFUSAL_LABELS[value.refusal_scope] ?? '模型拒绝'}，未验收`) +
      (value.refusal_scope === 'partial' ? '保留已完成部分和原始逐项结果，另行核对可交付内容。' : '') +
      '不要原样重派或自动续接。';
  }
  if (verifyPaused && value.context?.verification_of && (value.status === 'failed' ||
      (value.status === 'completed' && ['invalid', 'missing'].includes(value.report_status)))) {
    const issue = value.error_kind === 'verification_tree_changed'
      ? '核验期间工作树有变化，先确认改动归属，勿使用本轮结论' : `核验未取得有效依据（${value.error_kind ?? value.report_status}）`;
    return `${issue}。${VERIFY_PAUSED}。对原任务 ${value.context.verification_of} 核对执行报告，缺少依据时保留缺口并记 needs_changes。`;
  }
  const providerRetry = (jobEngine(value) === 'gemini' ? value.conversation_id : value.thread_id) &&
    validReport(Object.hasOwn(value, 'report') ? value.report : value.structured) &&
    value.report_status !== 'invalid' && value.verification_status !== 'invalid'
    ? `用 codex_continue ${value.job_id ?? ''} 续接，只补缺项。`
    : '先核对已有产物，保留原任务书、验收标准、cwd、scope 和原授权，用 codex_run 重新派单' +
      `（builds_on: ${JSON.stringify(value.job_id ? [value.job_id] : [])}），只补缺项，不传 resume。`;
  if ((value.status === 'running' && value.phase === 'retry_wait') ||
      (value.status === 'failed' && ((value.error_kind === 'provider_permanent' &&
        (value.provider_not_started === true || value.retry_after_ms != null || value.recovery_at)) || value.lease_code ||
        (value.error_kind === 'transient' && (value.provider_not_started || value.retry_after_ms != null || value.recovery_at))))) {
    const engine = jobEngine(value);
    const label = engine === 'gemini' ? 'Gemini' : 'Codex';
    const model = value.task_options?.model ?? value.context?.routing?.model ?? value.context?.model;
    const target = value.context?.verification_of;
    const waiting = value.status === 'running';
    const recoveryDate = typeof value.recovery_at === 'number' ? new Date(value.recovery_at) : null;
    const recovery = recoveryDate ? (Number.isNaN(recoveryDate.getTime()) ? null : recoveryDate.toISOString()) : value.recovery_at;
    const receipt = `${label}${model ? `（模型 ${model}）` : ''}${waiting ? ` 任务 ${value.job_id} 正在等待重试` : ' 提供方无法执行'}：` +
      `${errorText(value.error ?? value.last_error_kind ?? '请核对账号、模型和额度').slice(0, 300)}。` +
      (value.lease_code ? `租约代码：${value.lease_code}。` : '') +
      (value.lease_reason != null ? `租约详情：${JSON.stringify(value.lease_reason)}。` : '') +
      (value.provider_not_started ? '提供方尚未启动。' : '') +
      (Number.isFinite(value.retry_after_ms) ? `重试等待：${value.retry_after_ms} 毫秒。` : '') +
      (recovery ? `预计恢复时间：${recovery}。` : '恢复时间未知。') +
      (value.lease_code === 'no_account' ? '恢复时间前不要再按同引擎、同模型、同原因派单；' +
        (recovery ? '到时先确认账号恢复可用。' : '等待条件改变或账号恢复并确认可用后再派单。') : '');
    if (waiting) return receipt + waitForJob(value.job_id);
    const retry = target ? `再对原任务 ${target} 重新 codex_verify。`
      : providerRetry;
    // 锁定引擎时改传 engine 不生效；缺少会话或有效报告时只能重新派单。
    if (lockEngine) return receipt + `执行端已锁定为 ${label}，改传 engine 不会生效。` +
      '故障解除前不要再派新任务：先向用户说明原因，恢复后' + retry;
    if (value.error_kind === 'provider_permanent') {
      const fallback = engine === 'gemini' ? 'codex' : 'gemini';
      return receipt + `若 ${fallback === 'gemini' ? 'Gemini' : 'Codex'} 可用，` +
        (target ? `用 codex_verify 对 ${target} 显式传 engine: "${fallback}" 重新核验。`
          : `先核对已有产物，再按原授权用 codex_run 显式传 engine: "${fallback}" 重新派单，只补缺项。`);
    }
    return receipt + '先确认故障解除并核对已有产物，恢复后' + retry;
  }
  if (value.error_kind === 'provider_permanent') {
    const target = value.context?.verification_of;
    // 执行端锁定 Gemini 时改传 engine 不生效，照旧建议换 Codex 只会让规划端接着派注定失败的 Gemini 任务。
    if (lockEngine) return `Gemini 提供方无法执行：${errorText(value.error ?? '请核对账号、模型和额度').slice(0, 300)}。` +
      '执行端已锁定为 Gemini，改传 engine 不会生效。额度或账号恢复前不要再派新任务：先向用户说明原因，' +
      (target ? `恢复后再对原任务 ${target} 重新 codex_verify。` : `恢复后${providerRetry}`);
    return `Gemini 提供方无法执行：${errorText(value.error ?? '请核对账号、模型和额度').slice(0, 300)}。` +
      (target ? `用 codex_verify 对 ${target} 显式传 engine: "codex" 重新核验。`
        : '先核对已有产物，再按原授权用 codex_run 显式传 engine: "codex" 重新派单，只补缺项。');
  }
  if (jobEngine(value) === 'gemini' && value.error_kind === 'bad_arguments') {
    const error = errorText(value.error ?? '请核对 agy 参数和任务权限').slice(0, 300);
    return `Gemini 启动参数无效：${error}。` + (/local Windows drive path/.test(error)
      ? '该目录不在 Windows 盘符下，Windows 上的 agy 进不去；改用 engine: "codex" 重新派单或核验。' : '');
  }
  if (value.error_kind === 'executor_lost') {
    const resume = value.thread_id ? `，或用 codex_continue ${value.job_id} 在原线程续接（fresh=false）` : '';
    return `任务 ${value.job_id} 的执行环境中断（${value.lost_reason}：WSL 重启或执行进程退出），没有生成报告。` +
      `先核对已有产物（codex_output artifact=diff/events），再按原任务重新派单${resume}；不要当作失败结论处理。`;
  }
  if (value.error_kind === 'verification_tree_changed') {
    const names = Array.isArray(value.verification_changed_paths) ? value.verification_changed_paths : [];
    const total = Number.isInteger(value.verification_changed_total) ? value.verification_changed_total : undefined;
    const target = value.context?.verification_of ? `对原任务 ${value.context.verification_of} ` : '';
    return '主机核验期间受核验范围的 Git 状态、索引或文件内容发生变化，核验失败，勿使用本轮核验结论。' + (names.length
      ? `变化的文件（相对仓库根目录）：${names.join('、')}${total > names.length ? ` 等 ${total} 个` : ''}。` +
        `若只是检查自己生成的缓存、日志或构建产物，${target}重新派 codex_verify 即可；若是代码改动，先等改动来源（同目录的写任务）结束再核验。`
      : total === 0 ? '没有可列出的文件内容变化，变的是 Git 的 HEAD、暂存区或被删除的文件（期间有人提交、暂存或删除了文件）；确认改动来源后再核验。'
        : '请核对仓库改动来源和现状。');
  }
  if (value.status === 'completed' && value.context?.verification_of && !['invalid', 'missing'].includes(value.report_status)) return `对原任务 ${value.context.verification_of} 的独立核验已结束。` +
    (value.verification_integrity === 'concurrent_changes' ? (Array.isArray(value.verification_changed_paths) && value.verification_changed_paths.length
      ? `核验期间 ${value.verification_changed_paths.join('、')}${value.verification_changed_total > value.verification_changed_paths.length ? ` 等 ${value.verification_changed_total} 个文件` : ''}` +
        '有变化；它们核验前就已改动，也不是原任务的产物，只是被追加了内容' +
        (value.verification_append_check === 'size' ? '（项目里改动的文件太多，这次只核对了文件变大，没有逐字核对原有内容）' : '') +
        '，按其他进程（如常驻程序写日志）处理，核验结论照常可用；若验收依赖这些文件，请核对对应证据。'
      : '检测到范围外或与其他任务重叠的仓库变化，请核对验收证据。')
      : value.verification_integrity === 'unavailable' ? 'Git 状态完整性比对不可用（例如非 Git 目录或查询超时）。' : '') +
    (value.verification_unchecked_files > 0 ? `有 ${value.verification_unchecked_files} 个文件的内容未比对，请核对对应验收证据。` : '') +
    `先机械核对抽查条数、出处与证据是否齐全，再按原任务验收标准用 codex_review 记录原任务 ${value.context.verification_of}（核验任务本身不复核、不再核验）；发现不属实或无法确认的结论时记录差距，不把核验结束当作全部通过。` + blockedVerificationAdvice(value) + unmappedVerificationAdvice(value);
  const noProduct = ['completed', 'failed'].includes(value.status) && withoutVerificationProduct(value) &&
    (value.report ?? value.structured)?.criteria?.some(c => c.status === 'blocked');
  const productNotice = noProduct ? (verifyPaused ? '本单无可核验产出，保留缺口。\n' : '本单无可核验产出，不要 codex_verify，也不要 verify_previous。\n') : '';
  if (!verifyPaused && plannerReads === 'products' && !noProduct) return nextStep(value, acceptance, resumed, { readOnly, plannerAnswers, ownerDecisions })
    .replace('用只读检查逐条核验', '先对产物做机械核对，逐条检查')
    .replace('先用 git status 或对比文件确认现状', '先用 git status 核对文件列表，内容核对交给 codex_verify')
    .replace('再用 git status 或对比文件核对已有产物', '再用 git status 核对产物列表，内容核对交给 codex_verify') +
    `\n${PRODUCTS_VERIFY_NUDGE}`;
  acceptance ??= value.acceptance ?? value.context?.acceptance;
  const recordReview = verifyPaused ? `${VERIFY_PAUSED}。按执行报告逐条用 codex_review 记录验收结果和缺口。` : plannerAnswers
    ? RECORD_REVIEW.replace('用户明确接受已列出的偏差时', '已列出的偏差符合用户原始目标和已有事实时') + PLANNER_ANSWERS : RECORD_REVIEW;
  if (!value.job_id && unknownState(value)) {
    return productNotice + '这次未取得任务编号，无法确认 Codex 是否已经启动。先用 codex_jobs 按相同任务目录和原任务核对近期记录，找回 job_id 后再查状态，不要直接重派。';
  }
  if (value.job_id && unknownState(value)) {
    return productNotice + `当前未取得可信状态或报告，Codex 任务 ${value.job_id} 可能仍在运行。` +
      `用 codex_jobs 核对正确 job_id；先用 codex_status 查询，不要直接重派。`;
  }
  if (value.status === 'failed' && value.error_kind === 'repeated_failure') {
    return productNotice + failureReceipt(value, 'runner 拦下了重复失败的步骤（repeated_failure，不自动重试）') +
      '不要原样重派。可用 codex_review 验收已有结果，把依赖项记为 blocked（environment 或 user_input）。' +
      '需要继续时先修复环境，外部条件改变后在下一单用 rerun_after_change 写明变化。';
  }
  if (value.status === 'running') {
    if (value.phase === 'engine_wait') return `任务 ${value.job_id} 正在排队等 Gemini ${value.last_error_kind === 'no_account' ? '可用账号（号池暂时无可选账号）' : '名额（同时运行的 Gemini 任务已满）'}，尚未启动。${waitForJob(value.job_id)}不要重复派活。`;
    if (value.phase === 'lock_wait') {
      const upstream = value.context?.routing?.speculative_on ?? value.context?.speculative_on;
      const hint = Array.isArray(upstream) && upstream.length ? `本单依赖尚未验收的上游 ${upstream.join('、')}，避免继续派入相同写入范围。` : '';
      return `任务 ${value.job_id} 正在等待写锁（写入范围与在跑的写任务重叠），尚未启动 ${jobEngine(value) === 'gemini' ? 'Gemini' : 'Codex'}。${hint}${waitForJob(value.job_id)}需要退出队列时用 codex_cancel，只取消本任务，不要重复派活。`;
    }
    if (value.phase === 'codex_reconnecting') return `任务 ${value.job_id} 正在重连模型服务。${waitForJob(value.job_id)}不要重复派活。`;
    return `任务 ${value.job_id} 仍在执行。${waitForJob(value.job_id)}不要自己动手补做。`;
  }
  // 取消会保留恢复信息，但不会重建中断前的改动清单。
  if (value.status === 'cancelled') {
    if (value.phase === 'lock_wait') return `已取消排队，尚未启动 ${jobEngine(value) === 'gemini' ? 'Gemini' : 'Codex'}；没有取消持锁任务。不要自行恢复或重派。`;
    if (value.phase === 'engine_wait') return '已取消排队，Gemini 尚未启动；没有取消其他任务。不要自行恢复或重派。';
    return 'Codex 任务已取消（用户停止、会话归档或调用中止）：不要自行续跑或重派，先问用户。' +
      '如果这是可写任务，取消前可能已改了部分文件且没有改动清单，核验前先用 git status 或对比文件确认现状。';
  }
  const report = value.report ?? {};
  const original = sameCriteria(report, acceptance);
  const list = !original && Array.isArray(acceptance) ? acceptance.map((a, i) => `${i + 1}. ${a}`).join('\n') : '';
  const reportIssue = value.error_kind === 'incomplete' ||
      (value.status === 'completed' && value.context?.verification_of && value.report_status === 'missing') ? '缺少任务完成报告（incomplete）'
    : value.error_kind === 'schema_invalid' || (value.status === 'completed' && value.report_status === 'invalid') ? '报告格式不合格（schema_invalid）' : '';
  if (reportIssue && value.context?.verification_of) return failureReceipt(value, reportIssue) +
    '缺内容时用 codex_output（artifact=report）补读核验原文。' +
    `仍缺有效依据时，对原任务 ${value.context.verification_of} 调用 codex_verify；核验任务本身不复核、不再核验。`;
  if (reportIssue) return productNotice + failureReceipt(value, reportIssue) +
    '工作可能已做。缺内容时用 codex_output（artifact=report）补读，' +
    (noProduct || verifyPaused ? '' : '再用 codex_verify 按原验收标准核验已有产物，') + '不要原样重派。' +
    recordReview + (list ? `\n原验收标准：\n${list}` : '');
  if (value.status === 'completed' && value.manual_review_reason === 'unexpected_changes' && Array.isArray(value.unexpected_changes)) {
    const count = value.unexpected_changes_total ?? value.unexpected_changes.length;
    return productNotice + `任务 ${value.job_id ?? ''} 检测到超出交付范围的改动（unexpected_changes，${count} 个文件），未自动提交。请保留分支和工作区，人工复核交付范围。`;
  }
  if (value.status === 'completed' && (value.needs_manual_review || (Array.isArray(value.unexpected_deletions) && value.unexpected_deletions.length > 0))) {
    if (value.manual_review_reason && value.manual_review_reason !== 'unexpected_deletions') {
      return productNotice + `任务 ${value.job_id ?? ''} 需要人工复核：${value.worktree_commit_error || value.manual_review_reason}。请保留分支和工作区，确认交付范围后再处理。`;
    }
    const delList = Array.isArray(value.unexpected_deletions) && value.unexpected_deletions.length
      ? value.unexpected_deletions.slice(0, 3).join('、') + (value.unexpected_deletions.length > 3 ? ` 等 ${value.unexpected_deletions.length} 个文件` : '')
      : '（见 git status）';
    return productNotice + `任务 ${value.job_id ?? ''} 检测到超出范围的被跟踪文件删除（${delList}），runner 已拒绝自动提交并标记为需要人工复核。` +
      '请先向用户确认这些删除是否符合预期、或恢复误删文件后再提交并合并，切勿盲目自动提交或合并。';
  }
  if (value.status === 'completed' || blocking.blockers.length || [...CLOSED, 'needs_changes', 'invalid'].includes(value.verification_status)) {
    if (blocking.next_action === 'ask_user') {
      const environment = blocking.blockers.some((b) => b.kind === 'environment');
      const guidance = ownerDecisions === 'planner'
        ? '按所有者的常设授权，依据当前目标选方案，用 codex_continue 提交 answers（包含选定方案、理由及放弃的方案）或 resolution。' +
          '不可逆数据变更、对外动作、花钱、账号凭据及扩大安全边界留给所有者。' +
          (environment ? '同时用 resolution 说明环境条件已满足的证据。' : '') + '\n'
        : plannerAnswers
        ? PLANNER_ANSWERS + (environment
          ? '同时核实报告里的环境解除条件；答案齐全且条件已满足后，用 codex_continue 同时提交 answers 和 resolution，resolution 写明条件已满足的具体证据。条件未齐备时先不要续接；不要重复派活：\n'
          : '用 codex_continue 提交 answers；不要重复派活：\n')
        : environment
        ? '先向用户提出以下具体问题，同时核实报告里的环境解除条件。取得回答且条件已满足后，用 codex_continue 同时提交 answers 和 resolution，resolution 写明条件已满足的具体证据。条件未齐备时先不要续接；不要重复派活或替用户决定：\n'
        : '先向用户提出以下具体问题，取得回答后用 codex_continue 提交 answers；不要重复派活或替用户决定：\n';
      return productNotice + guidance + blocking.questions.map((q) => `${q.id}: ${q.question}`).join('\n');
    }
    if (blocking.next_action === 'wait_condition') return productNotice + '当前受环境条件阻塞。先说明 blockers 中的解除条件；条件改变并取得证据后，用 codex_continue 的 resolution 说明事实再续跑，不要原样重试。';
    if (blocking.next_action === 'inspect_report') {
      const complete = value.status === 'completed' && original && validReport(report) && !value.truncated &&
        !report.criteria.some(row => row.evidence.length > EVIDENCE_LIMIT);
      return productNotice + '报告或任务状态仍需核对。' + (complete
        ? '按本回执的完整报告与实际产物逐条核对。' : '先读完整报告和实际状态，按原验收标准逐条核对。') +
        '对照原任务范围区分真实缺口与已说明的验证边界；边界说明本身不自动增加补做要求。确有遗留问题时，再查清需要用户回答、环境变化还是实现修正；不能把未知原因当实现问题重复派活。\n' +
        recordReview +
        (value.out_of_scope?.length ? `\n范围外改动待核实：${value.out_of_scope.join('、')}。快照也可能包含其他进程写的文件，先核实归属，不能仅凭快照认定 Codex 越界。` : '') +
        (list ? `\n原验收标准：\n${list}` : '');
    }
    if (blocking.next_action === 'resume_fix') return productNotice + '已有明确实现差距。用 codex_continue 续接原任务，它会保留原目录、验收、write、scope 和主机权限；不得借修正扩大授权。';
  }
  if (value.status !== 'completed') {
    if (value.error_kind === 'model_refused') {
      return productNotice + failureReceipt(value, '执行模型拒绝了这单（model_refused，终态）') +
        '不要原样重派。可回看任务书有无与目标无关的内容、有无显式目的交代（M1 已自动拦这类），或把影响告诉用户，由用户决定下一步。';
    }
    if (value.error_kind === 'upstream_rejected') {
      return productNotice + failureReceipt(value, '模型服务拒收请求（upstream_rejected，runner 不自动重试）') +
        '先查明拒收原因并核对完成情况，确认有缺项再按原授权补做。不要用 resume 续这条线程或原样重派。';
    }
    if (value.error_kind === 'lock_timeout') {
      if (value.lease_code === 'no_account') {
        return productNotice + failureReceipt(value, '排队等待可用 Gemini 账号超时，尚未启动 Gemini') +
          '请先推进其他获准工作，待账号冷却或额度恢复后再派单；不要立刻原样重派。';
      }
      return productNotice + failureReceipt(value, `等待写锁超时，尚未启动 ${jobEngine(value) === 'gemini' ? 'Gemini' : 'Codex'}`) +
        '先用 codex_jobs 查询同目录正在运行的任务，再决定等待还是用 codex_cancel 取消持锁任务；不要直接重派。';
    }
    // 只读任务用 --ephemeral 运行；只有它续跑的持久线程还能续。
    const thread = (value.sandbox !== 'read-only' || resumed !== false) && value.thread_id;
    const resume = value.conversation_id ? '沿用原授权，用 codex_continue(job_id) 续接，只补缺项。'
      : thread ? '沿用原授权，用 codex_run 的 resume 填原 thread_id，传 fresh=false 续接，只补缺项。' : '按原授权补做缺项。';
    if (value.error_kind === 'worker_died') {
      const check = readOnly ? '先按原验收核对已有产物。'
        : '退出前可能已改了部分文件。先用 codex_output（artifact=context）取回原验收标准，再用 git status 或对比文件核对已有产物。';
      return productNotice + failureReceipt(value, '执行进程已中断（worker_died）') + check +
        (value.residual_codex_pid ? '先确认残留的 Codex 进程已结束，再决定下一步。' : `确认有缺项后，${resume}`);
    }
    const cause = SERVICE_FAILURE.get(value.error_kind) ?? `Codex 任务失败（${value.error_kind ?? '原因未记录'}）`;
    if (value.retryable) return productNotice + failureReceipt(value, cause) +
      `先确认故障解除并核对已有产物。确认有缺项后，${resume}不要原样重派。`;
    return productNotice + failureReceipt(value, cause) +
      '先用大白话说明哪一步没做成和实际影响，必要时附原始错误。核对已完成项后再决定下一步，不要原样重派。' +
      (value.error_kind === 'timeout'
        ? '先核对已有产物，把剩余工作拆成可独立验收的小批次，在任务正文里写明每批的数量或时间预算；长命令自带超时并预留收尾时间。报告有效且满足续接条件时用 codex_continue；报告缺失时，核实已有产物后只为当前这一小批新建任务。'
        : '');
  }
  const alerts = [
    report.deviations?.length ? `Codex 自报偏离计划：${report.deviations.join('；')}` : '',
    value.out_of_scope?.length ? `改动超出 scope：${value.out_of_scope.join('、')}。这份清单来自目录快照，可能含同时段其他进程写的文件（如定期日志）；` +
      '不在 Codex 自报 files_changed 里、明显来自其他进程的，只需一句说明，不算 Codex 越界，也不用请用户决定；其余的先核实是否应保留；' +
      '总是由其他进程写的文件，可以请用户写进插件配置 ignoreChanges，以后不再列出' : '',
  ].filter(Boolean);
  const where = original ? '上面逐条汇报里的验收标准' : list ? '下面的验收标准' : '验收标准';
  return productNotice + (alerts.length ? `${alerts.join('\n')}\n${plannerAnswers ? PLANNER_ANSWERS : '偏离或冲突需要用户取舍的，先向用户说明，不要替用户选。'}\n` : '') +
    (verifyPaused ? '' : `Codex 的答复不是完成证据。用只读检查逐条核验${where}，给出每条的证据；`) +
    recordReview +
    `有差距时先记录 needs_changes，再用 codex_continue 在原权限内修正。${list ? `\n${list}` : ''}`;
}

const reportOnly = value => value.verification_status === 'report_accepted' || value.verification?.notes?.includes(PAUSED_REVIEW);
function reviewRecord(value, receipt = false) {
  if (!value?.verification_status) return '';
  const paused = reportOnly(value);
  const label = paused ? '按执行报告验收（核验已暂停）' : '独立核验';
  const reviewer = value.verification?.reviewer;
  const by = reviewer && `${paused ? '记录人' : '核验人'}：${reviewer}`;
  return `${receipt ? '已记录' : ''}${label}：${value.verification_status}` +
    (by ? (receipt ? `（${by}）` : `；${by}`) : '');
}
const MARK = { met: '✓', not_met: '✗', blocked: '⛔' };
const REFUSAL_LABELS = { full: '整体拒绝', partial: '部分拒绝', filtered: '无末答（请求被过滤）' };
// 每条证据最多显示的字数：Codex 的答复本来就不是完成证据，全文留在 runner 任务目录的 last_message.txt
const EVIDENCE_LIMIT = 800;

// 空结果（11-30 4148c8e6：取得正文 0 篇、评论 0 条的单核验通过，被规划端汇报成“所有验收条目都通过”）。
// 报告的 items_obtained（report.v2 新字段，执行端自报取到的条数）是整数时只看它：0 为空；null 或缺这个字段按措辞判断。
// 没有这个字段的旧报告按分句判断：有一句说取到 0（或未取得、结果为空），其余分句都没有内容计数才算空；
// 另有分句带正数计数（“帖子 50 条”“沿用已有 3 个文件”）时判断不了，不标空，回执提示规划端核对（PR #141 两轮审查的误判句）。
// “访问 3 个页面”“尝试 2 个账号”“写入 1 个空文件”这类计数不算取到内容。
const EMPTY_CLAUSE = /空结果|零记录|结果为空|(?:取得|采到|拿到|获取|读到|共)(?:(?!失败|去重|缺失|重复|错误|异常)[^\d]){0,12}?(?<![\d.])(?:0|零)\s*(?:(?:条|篇|个|帖|项)(?!失败|不属实|缺失|重复|错误|异常|无法)|$)|未(?:能)?(?:取得|采到|拿到|获取)[^\d]{0,10}(?:正文|评论|帖子|数据|内容|记录|结果)/;
const COUNT_CLAUSE = /[1-9]\d*\s*(?:条|篇|个|帖|项)/;
const NOT_CONTENT = /访问|尝试|搜索|检索|请求|关键词|页面|账号|空文件|失败|缺失|去重|重复|错误|异常|不属实|无法确认/;
export function emptyState(value) {
  // A continuation that got 0 stays "结果为空": a parent id doesn't prove earlier rounds had content (PR #144 review).
  return reportedEmpty(value?.structured ?? value?.report);
}
function reportedEmpty(report) {
  // null 也可能是采集单填错了，退回按措辞判断（PR #144 审查建议）。
  if (Number.isInteger(report?.items_obtained)) return report.items_obtained === 0 ? { empty: 'items_obtained: 0' } : undefined;
  if (typeof report?.summary !== 'string') return;
  const clauses = report.summary.split(/[。；;，,、\n]+/).map(c => c.trim()).filter(Boolean);
  const content = (c) => COUNT_CLAUSE.test(c) && !NOT_CONTENT.test(c);
  // 同一句里带内容计数的（“未能取得正文的 3 篇已单独标注”）是部分缺失，不算这一句为空。
  const empty = clauses.map(c => !content(c) && c.match(EMPTY_CLAUSE)?.[0]).find(Boolean);
  if (!empty) return;
  const counted = clauses.find(content);
  return counted ? { unclear: `${empty}…${counted}` } : { empty };
}
export const emptyResult = (value) => emptyState(value)?.empty;
// 同一完成任务已完成几次独立核验（自动核验也算）后，不再接受手动 codex_verify。
const VERIFY_LIMIT = 3;
const READBACK_TASK = /(?:原样|逐字|全文|原文|正文|内容要点)[^。\n]{0,20}(?:贴|带回|搬|打印|交回|回报)|(?:贴|带回|搬运|交回)[^。\n]{0,12}(?:正文|全文|原文|内容)/;
// 任务书里有读回以外的动作（对照、翻译、汇总……）就不是读回单。
const BEYOND_READBACK = /对照|比对|核对|核实|翻译|改写|重写|汇总|总结|统计|分析|整理|转换|生成|修改|修正|补采|补充|计算|筛选|去重|校对|检查|评估/;
// 动作词只算交给执行端做的：说明规划端自己要做什么（“我要检查一下”“供我汇总时使用”）或禁止做的（“不要总结”）分句不算（PR #141 第二轮审查建议）。
const NOT_EXECUTOR_ACTION = /供我|我要|我来|我会|我自己|我再|不要|不用|不必|无需|勿|别/;
const beyondReadback = (task) => task.split(/[。；;，,\n]+/).some(clause => !NOT_EXECUTOR_ACTION.test(clause) && BEYOND_READBACK.test(clause));
const TASK_PATH = /(?:[A-Za-z]:[\\/]|\/)?[\w.-]+(?:[\\/][\w.-]+)+\.[A-Za-z0-9]+/g;
// 续接链（从父单到根，新的在前）上各单写过的产物，在链上最晚结束的写单之后有没有被改过（别的写单、脚本都算）。
// 每条路径按最近一次改动核对；任何一单清单不全、来源不是快照，或合起来一个产物都没有、文件读不到时判断不了，按改过处理。
// 只核对最近写过文件的那一单不够：G1 写 summary.md、G2 返工只改 b.md 时，summary.md 被改也看不出来（PR #144 审查）。
// 时间取 max(mtime, ctime)：cp -p、shutil.copy2、robocopy 会把 mtime 改回旧值，但改时间本身会更新 ctime（ext4 和 NTFS 实测都会）。
// shortcut: 不维护 ctime 的文件系统（如 FAT、部分网络盘）上保留时间戳的覆盖仍看不出来；要可靠得比对内容哈希。
function productsUntouchedSince(chain) {
  const products = new Map();
  for (const job of chain) {
    const files = job.files_changed;
    if (!Array.isArray(files) || (job.files_changed_total ?? files.length) !== files.length || typeof job.finished_at !== 'number' ||
        typeof job.cwd !== 'string' || !String(job.files_changed_source ?? '').includes('snapshot')) return false;
    const cwd = process.platform === 'win32' ? job.cwd.replace(/^\/mnt\/([a-z])(?=\/|$)/i, (_m, d) => `${d}:`) : job.cwd;
    for (const { path: file, change } of files) {
      if (typeof file !== 'string') return false;
      const full = path.resolve(cwd, file);
      if (!products.has(full)) products.set(full, change);
    }
  }
  // 只取写过文件的单的结束时间：0 文件续接的核验是沿用来的，不能为它结束前的改动作保。
  const since = Math.max(...chain.filter(job => job.files_changed.length).map(job => job.finished_at));
  return products.size > 0 && [...products].every(([file, change]) => {
    const info = rawLstatSync(file, { throwIfNoEntry: false });
    return change === 'deleted' ? !info : info?.isFile() && Math.max(info.mtimeMs, info.ctimeMs) / 1000 <= since;
  });
}
// 0 文件只在来自快照、且没有改动挪给并行写单时可信：只有补丁事件时，shell 或脚本覆盖的产物不计数（PR #141 审查）。
const changedNothing = (job) => job.files_changed_total === 0 && !job.files_changed?.length && !job.write_paths?.length &&
  String(job.files_changed_source ?? '').includes('snapshot') && !job.files_changed_elsewhere_total && !job.files_changed_elsewhere?.length;
// 核验上限：原任务结束后完成的核验满 VERIFY_LIMIT 次后不再派；有条目受阻（环境原因等）的不计入，环境恢复后还能再核验。
// 但受阻的也计入总数上限 VERIFY_TOTAL_LIMIT，免得核验端每次都受阻时规划端换 focus 无限重派（PR #141 第二轮审查：8 次受阻后第 9 次仍派出）。
// 选总数上限而不是“只豁免第一次受阻”：环境恢复往往要试一两次，第一次恢复后再受阻仍有余地。
const VERIFY_TOTAL_LIMIT = 5;
const completedVerification = (job, source) => job.context?.verification_of === source.job_id && job.execution_status === 'completed' &&
  job.finished_at > (source.finished_at ?? 0);
// 达到上限时返回计入的核验单，否则 undefined。
function verifyLimitReached(jobs, source) {
  const done = jobs.filter(job => completedVerification(job, source));
  const counted = done.filter(job => !(job.criteria_counts?.blocked > 0));
  return counted.length >= VERIFY_LIMIT ? counted : done.length >= VERIFY_TOTAL_LIMIT ? done : undefined;
}
function continuationError(message) {
  return new Error(`续接未启动：${message}\ncontinuation_ready=false`);
}

// 一行摘要，任务表的 detail 和结果第一行都以它开头，如 completed · 12 met / 1 blocked · 3 files · 148 s
export function summaryLine(value) {
  const criteria = value.report?.criteria ?? [];
  const counts = Object.keys(MARK).map((s) => [s, criteria.filter((c) => c.status === s).length])
    .filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(' / ');
  const files = value.files_changed_total ?? value.files_changed?.length;
  const done = value.status === 'completed';
  const refusal = value.error_kind === 'model_refused' && REFUSAL_LABELS[value.refusal_scope];
  const summary = [String(value.status), done ? counts : value.error_kind,
    refusal && `${refusal}，未验收`, refusal && counts,
    refusal && Number.isInteger(value.commands_run) && `${value.commands_run} 条命令`,
    done && files !== undefined && `${files} files`,
    typeof value.duration_s === 'number' && `${Math.round(value.duration_s)} s`,
    CLOSED.includes(value.verification_status) && `${reportOnly(value) ? PAUSED_REVIEW : '已核验'} ${value.verification_status}${emptyResult(value) ? '（结果为空）' : ''}`,
    done && !CLOSED.includes(value.verification_status) && value.review_status === 'needs_attention' && '待关注',
    done && !CLOSED.includes(value.verification_status) && value.review_status === 'needs_verification' && '待核验',
    done && value.verification_status === 'needs_changes' && '核验待修',
    done && value.report_status === 'invalid' && '报告异常'].filter(Boolean).join(' · ');
  return value.continuation_ready === false
    ? `续接未启动：${value.next?.split('\n')[0]} · continuation_ready=false\n原任务状态：${summary}` : summary;
}

// 结果文字里列出的改动文件数上限；一单常有上百个证据文件，全列会让每次 codex_status 多出上万字
const FILES_SHOWN = 30;

// 非完成态回执里只留规划端做决策用得上的字段（错误/进度/产物与日志路径/复核异常/续接状态），
// 去掉与首行、逐条汇报、阻塞区重复或仅 runner 内部使用的字段（task_options、pid、blocking、structured 等）。
const NON_COMPLETED_DETAIL_KEYS = new Set([
  'error_kind', 'error', 'retryable', 'last_error_kind', 'retry_at', 'attempts',
  'phase', 'attempt', 'seconds_since_last_event', 'last_activity',
  'background_job_id', 'note',
  'cwd', 'log_dir', 'output', 'out_of_scope',
  'verification_error', 'report_note', 'ignore_warnings',
  'reused_existing_child', 'submitted', 'blocking_jobs', 'unchanged',
]);

// 已完成的结果只留核验用得上的：任务目录和一行改动清单；失败、取消、仍在执行的也只留决策与排查字段。
// 用量、日志目录等完整字段在 runner 的 result.json（runnerHome/jobs/<job_id>/）里
function details(rest) {
  if (rest.status !== 'completed') {
    const value = {};
    const statusMismatch = Boolean(rest.execution_status && rest.execution_status !== rest.status);
    for (const [key, entry] of Object.entries(rest)) {
      if (entry === undefined || entry === null) continue;
      if (NON_COMPLETED_DETAIL_KEYS.has(key)) value[key] = entry;
      else if (key === 'execution_status' && statusMismatch) value[key] = entry;
      else if (key === 'report_status' && (entry === 'invalid' || statusMismatch || (rest.status !== 'running' && entry === 'missing'))) value[key] = entry;
      else if (key === 'review_status' && statusMismatch) value[key] = entry;
      else if (key === 'verification_status' && entry !== 'unreviewed') value[key] = entry;
      else if (key === 'files_changed' && Array.isArray(entry) && entry.length) {
        value.files_changed = entry.slice(0, FILES_SHOWN);
        if ((rest.files_changed_total ?? entry.length) > value.files_changed.length) {
          value.files_changed_total = rest.files_changed_total ?? entry.length;
        }
      }
    }
    if (rest.context?.verification_of) value.verification_of = rest.context.verification_of;
    return Object.keys(value).length ? [JSON.stringify(value, null, 2)] : [];
  }
  // runner 最多列 300 条，总数照实给；文字里只列前 FILES_SHOWN 条，超出 scope 的改动由 outOfScope 单独列出
  const shown = rest.files_changed?.length;
  const total = rest.files_changed_total ?? shown;
  const listed = rest.files_changed?.slice(0, FILES_SHOWN);
  const files = Array.isArray(rest.files_changed) && `改动文件（${rest.files_changed_source ?? '来源未知'}，共 ${total} 个` +
    `${total > shown ? `，只列出前 ${shown} 个，超出 scope 的检查也只看这些，其余的到任务目录里核对` : ''}）：` +
    (listed.map((f) => `${f.path}(${f.change})`).join('、') || '无') +
    (shown > listed.length ? `；此处只显示前 ${listed.length} 个，完整清单用 codex_output（artifact: "result"）查看` +
      (rest.out_of_scope?.length ? `；其中超出 scope 的：${rest.out_of_scope.join('、')}` : '') : '');
  // runner 按派单记录归给同时运行的写单的快照改动：照样列出，免得那一单没报时没人看见。
  const elsewhere = confirmedPeerChanges(rest) || rest.files_changed_elsewhere?.length && `未算进本单的快照改动（共 ${rest.files_changed_elsewhere_total ?? rest.files_changed_elsewhere.length} 个，` +
    '位于同时运行的写单 scope 内，按派单记录归给它们；不在那一单报告里的，按本单范围外改动核实）：' +
    rest.files_changed_elsewhere.slice(0, FILES_SHOWN).map((f) => `${f.path}(${f.change}) → ${f.job_id}`).join('、');
  return [rest.cwd && `任务目录：${rest.cwd}`, files, elsewhere,
    rest.context?.verification_of && `独立核验任务；核验对象：${rest.context.verification_of}`,
    rest.execution_status && `执行：${rest.execution_status}；报告：${rest.report_status}；执行端自报检查：${rest.review_status}`,
    reviewRecord(rest),
    rest.verification_error && `核验记录异常：${errorText(rest.verification_error)}`,
    rest.verification?.notes && `${reportOnly(rest) ? '验收' : '核验'}说明：${rest.verification.notes}`,
    ...(rest.verification?.criteria ?? []).map((c) => `${reportOnly(rest) ? '验收' : '核验'}第 ${c.index} 条 ${c.status}：${c.evidence}`),
    rest.usage && `用量（${rest.usage_scope ?? '统计范围未知'}，不是费用）：${JSON.stringify(rest.usage)}`,
    ...(rest.ignore_warnings ?? []),
    rest.final_message_repaired?.length && `报告的 JSON 经转义修复（${[rest.final_message_repaired].flat().join('、')}）后才解析成功：` +
      `证据里带反斜杠的路径或正则可能与原文不同，以 ${rest.log_dir ? `${rest.log_dir}/last_message.txt` : 'last_message.txt'} 原文为准。`,
    rest.report_note].filter(Boolean);
}

function render(value) {
  // 后台任务结算时存下的成品文字，原样交回
  if (typeof value?.rendered === 'string') return [{ type: 'text', text: value.rendered }];
  // acceptance 已在逐条汇报或下一步里列出，continuation_ready=false 已在首行。
  const { final_message: answer, report, next, acceptance, resubmit, continuation_ready, ...rest } = value ?? {};
  const executor = jobEngine(rest) === 'gemini' ? 'Gemini' : 'Codex';
  const blockers = value?.blocking ?? blockingState(value);
  const header = `${summaryLine(value ?? {})}${rest.job_id ? `  job_id: ${rest.job_id}` : ''}${rest.thread_id ? `  thread_id: ${rest.thread_id}` : ''}` +
    (executor === 'Gemini' ? `  engine: gemini${rest.conversation_id ? `  conversation_id: ${rest.conversation_id}` : ''}` : '');
  // 续接被拒回执：规划端已看过原报告，不再重复整份逐条汇报与完成态明细，只留状态、错误、路径、阻塞、重提模板和下一步。
  if (continuation_ready === false) {
    const errorLine = rest.error_kind || rest.error
      ? `错误${rest.error_kind ? `（${rest.error_kind}）` : ''}：${errorText(rest.error ?? rest.error_kind)}` : '';
    const paths = [rest.cwd && `任务目录：${rest.cwd}`, rest.log_dir && `日志目录：${rest.log_dir}`, rest.output && `产物：${rest.output}`]
      .filter(Boolean).join('；');
    return [{ type: 'text', text: [
      header, errorLine, paths,
      ...(blockers.blockers.length ? ['--- 阻塞与待回答问题 ---', ...blockers.blockers.map((b) =>
        `${b.id} [${b.kind}] ${b.message}${b.question ? `\n需要回答：${b.question}` : ''}${b.resolution ? `\n解除条件/已有信息：${b.resolution}` : ''}`)] : []),
      ...(resubmit ? [`可填好后提交：codex_continue ${JSON.stringify(resubmit)}`] : []),
      ...(next ? ['--- 下一步 ---', next] : []),
    ].filter(Boolean).join('\n') }];
  }
  const full = rest.log_dir ? `${rest.log_dir}/last_message.txt` : 'runner 任务目录里的 last_message.txt';
  // 不合 schema 的汇报（如 evidence 为 null）也要能显示；截断处不留半个代理对
  const clip = (v) => {
    const s = typeof v === 'string' ? v : String(v ?? '');
    return s.length > EVIDENCE_LIMIT ? `${s.slice(0, EVIDENCE_LIMIT).replace(/[\uD800-\uDBFF]$/, '')}…（已截断，全文见 ${full}）` : s;
  };
  const original = sameCriteria(report, acceptance);
  const reportLines = report ? [
    `--- ${executor} 逐条汇报（保留原记录）---`, `概述：${report.summary ?? ''}`,
    ...(report.criteria ?? []).map((c, i) => `${MARK[c.status] ?? '?'} ${i + 1}. ${original ? acceptance[i] : c.criterion} —— ${clip(c.evidence)}`),
    `自报改动：${report.files_changed?.join('、') || '无'}`,
    `偏离计划：${report.deviations?.join('；') || '无'}`,
    `未解决：${report.unresolved?.join('；') || '无'}`,
  ] : [];
  const extra = details(rest);
  return [{ type: 'text', text: [
    header,
    ...(report ? reportLines
      : answer ? [`--- ${executor} 最终答复${rest.truncated ? `（超过 8000 字已截断，全文见 ${full}）` : ''} ---`, answer] : []),
    ...(extra.length ? ['--- 详细字段 ---', ...extra] : []),
    ...(blockers.blockers.length ? ['--- 阻塞与待回答问题 ---', ...blockers.blockers.map((b) =>
      `${b.id} [${b.kind}] ${b.message}${b.question ? `\n需要回答：${b.question}` : ''}${b.resolution ? `\n解除条件/已有信息：${b.resolution}` : ''}`)] : []),
    ...(resubmit ? [`可填好后提交：codex_continue ${JSON.stringify(resubmit)}`] : []),
    ...(next ? ['--- 下一步 ---', next, USER_REPORT] : []),
  ].join('\n') }];
}

// 这一轮的最后一条回复文字，以及调用过的工具名（tool_call 间接调用按其参数里的真实工具名算）
export function turnSummary(log, turn) {
  let text = '';
  const tools = [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    const t = e?.data?.turn;
    if (t === undefined) continue;
    if (t < turn) break;
    if (t !== turn) continue;
    if (e.type === 'tool/call') {
      tools.push(e.data.name);
      if (e.data.name === 'tool_call') tools.push(...(String(e.data.arguments).match(/codex_\w+/g) ?? []));
    } else if (e.type === 'assistant/message' && !text) {
      text = (e.data.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    }
  }
  return { text, tools };
}

// 当前这一步（最后一条带工具调用的助手消息）里有没有 last30days 引擎单：宿主按顺序执行同一步的调用，
// 社交补采单排在引擎单前面时引擎单还没派出，只能从这条消息看出来（e2e5 seq 42 两单同一步）。
export function sameStepEngine(log) {
  for (let i = (log?.length ?? 0) - 1; i >= 0; i--) {
    const e = log[i];
    if (e?.type !== 'assistant/message') continue;
    const calls = (e.data?.message?.content ?? []).filter(c => c?.type === 'tool-call');
    if (!calls.length) continue;
    return calls.some(c => {
      if (c.name !== 'codex_run' && c.name !== 'codex_run_batch' && c.name !== 'tool_call') return false;
      const raw = typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {});
      if (c.name === 'tool_call') return (raw.includes('codex_run') || raw.includes('codex_run_batch')) && researchEngineTask(raw);
      try {
        const parsed = typeof c.arguments === 'string' ? JSON.parse(raw) : c.arguments;
        if (c.name === 'codex_run_batch') return Array.isArray(parsed?.jobs) && parsed.jobs.some(j => researchEngineTask(j?.task));
        return researchEngineTask(parsed?.task);
      } catch { return false; }
    });
  }
  return false;
}

// 调研最终答复的退回提示：回合结束时插进来的消息，或拒绝 ask_user_question 的工具结果。
const RESEARCH_BOUNCE = /^(?:\[codex-conductor\] |Error: ask_user_question: )本会话派过调研采集单/;
const researchBounce = (e) => (e?.type === 'user/message' && e.data?.source?.kind === `plugin:${name}` ? e.data.content
  : e?.type === 'tool/result' && e.data?.message?.isError ? e.data.message.content : [])?.some?.(c => RESEARCH_BOUNCE.test(c?.text ?? ''));
// 这一回合从最近一条用户消息起、助手发出的全部文字，按时间顺序拼接：报告和后面的一句引导语分在两步写时一起算（PR #148 审查）。
// 被退回过的，只算最后一次退回之后重写的答复：同一回合的几份答复拼在一起时，前一份里的小标题、状态和原话会替后一份过关（e2e11 必须修 2）。
export function turnText(log, turn) {
  const parts = [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e?.type === 'user/message' && e.data?.source?.kind === 'user' && !e.data.source.via) break;
    if (researchBounce(e)) break;
    const t = e?.data?.turn;
    if (t !== undefined && t < turn) break;
    if (e?.type === 'assistant/message' && t === turn) {
      parts.push((e.data.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));
    }
  }
  return parts.reverse().join('\n');
}

const OUTPUT = { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => render(value) };

// codex_review 写入后的回执：规划端刚看过报告、刚写完验收，不再把整份报告、改动清单和它自己的核验证据原样回显，
// 只留结案状态、仍待回答的阻塞和下一步。完整内容仍可用 codex_status / codex_output 读取。
function renderReview(value) {
  if (typeof value?.rendered === 'string') return [{ type: 'text', text: value.rendered }];
  const blockers = value?.blocking ?? blockingState(value);
  const recorded = reviewRecord(value, true);
  return [{ type: 'text', text: [
    `${summaryLine(value ?? {})}${value?.job_id ? `  job_id: ${value.job_id}` : ''}${value?.thread_id ? `  thread_id: ${value.thread_id}` : ''}`,
    recorded, value?.verification_error && `核验记录异常：${errorText(value.verification_error)}`,
    value?.status !== 'completed' && value?.error && `错误：${errorText(value.error)}`,
    ...(blockers.blockers.length ? ['--- 阻塞与待回答问题 ---', ...blockers.blockers.map((b) =>
      `${b.id} [${b.kind}] ${b.message}${b.question ? `\n需要回答：${b.question}` : ''}${b.resolution ? `\n解除条件/已有信息：${b.resolution}` : ''}`)] : []),
    ...(value?.next ? ['--- 下一步 ---', value.next, USER_REPORT] : []),
  ].filter(Boolean).join('\n') }];
}
const REVIEW_OUTPUT = { schema: OUTPUT.schema, render: (_args, value) => renderReview(value) };
function renderBatch(value) {
  if (typeof value?.rendered === 'string') return [{ type: 'text', text: value.rendered }];
  const results = Array.isArray(value?.results) ? value.results : [];
  const total = value?.total ?? results.length;
  const succeeded = value?.succeeded ?? results.filter(r => r?.job_id).length;
  const failed = value?.failed ?? results.filter(r => !r?.job_id).length;
  const queuedByIndex = new Map((value?.write_lock_queued ?? []).map(q => [q.index, q]));
  const lines = [`批量派单：共 ${total} 项，成功 ${succeeded} 项，失败 ${failed} 项`];
  for (const item of results) {
    if (item?.job_id) {
      const q = queuedByIndex.get(item.index);
      const qNote = q
        ? ` · 写锁排队${q.behind_job_ids?.length ? `（排在 ${q.behind_job_ids.join('、')} 后）` : '（排在已有运行中写单后）'}`
        : '';
      lines.push(`[${item.index}] job_id: ${item.job_id} (${item.status ?? 'dispatched'})${item.background_job_id !== undefined ? ` · 后台 ${item.background_job_id}` : ''}${qNote}`);
    } else {
      lines.push(`[${item?.index ?? '?'}] 失败：${errorText(item?.error ?? '未知错误')}`);
    }
  }
  if (value?.next) lines.push('--- 下一步 ---', value.next);
  return [{ type: 'text', text: lines.join('\n') }];
}
const BATCH_OUTPUT = { schema: OUTPUT.schema, render: (_args, value) => renderBatch(value) };
const DATA_OUTPUT = { schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };

// 任务列表只用来找回编号、看状态：核验明细约占一页的四成，和空字段、执行端目录一起不放进列表，
// 规划端每次查列表都要把整页留在上下文里。核验明细用 codex_status 或 codex_output（artifact: "review"）读取。
export function listedJob(job) {
  const { verification, task_options: options, context, ...rest } = job ?? {};
  const kept = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null));
  if (verification?.reviewer) kept.verification_reviewer = verification.reviewer;
  if (options) {
    const { agy_home: _home, ...used } = options;
    kept.task_options = Object.fromEntries(Object.entries(used).filter(([, v]) => v !== null));
  }
  if (context) {
    const { dispatcher, ...task } = context;
    kept.context = dispatcher ? { ...task, dispatcher: { version: dispatcher.version, pid: dispatcher.pid } } : task;
  }
  return kept;
}

// 工具卡片和任务表用的短标题：任务的第一行，截到 n 个字
export function taskLine(args, n) {
  const line = typeof args?.task === 'string' ? args.task.trim().split('\n')[0].trim() : '';
  return line.length > n ? `${line.slice(0, n)}…` : line;
}
// 结果第一行里 job_id 之前的一行摘要
const resultSummary = (result) =>
  (result?.content?.find((c) => c?.type === 'text')?.text ?? '').split('\n')[0].split('  job_id')[0].trim();
// 聊天里 codex_* 调用卡片的标题：进行中显示派了什么，结束后换成一行摘要；只依赖参数和结果，重放时也一样
const PRESENT = {
  codex_run: {
    presentCall: (a) => ({ card: 'generic', kind: a?.write === true || a?.host_access === true ? 'execute' : 'read', rawInput: a,
      title: [`${a?.resume ? 'Codex 返工' : 'Codex'}${a?.host_access === true ? '（主机）' : ''}`, taskLine(a, 60)].filter(Boolean).join(' · ') }),
    presentResult: (a, r) => r?.isError || !resultSummary(r) ? undefined
      : { card: 'generic', title: [`Codex ${resultSummary(r)}`, taskLine(a, 40)].filter(Boolean).join(' · ') },
  },
  codex_run_batch: {
    presentCall: (a) => ({ card: 'generic', kind: a?.jobs?.some?.(j => j?.write === true || j?.host_access === true) ? 'execute' : 'read', rawInput: a,
      title: `Codex 批量派单（${Array.isArray(a?.jobs) ? a.jobs.length : 0} 项）` }),
    presentResult: (_a, r) => r?.isError || !resultSummary(r) ? undefined
      : { card: 'generic', title: `Codex ${resultSummary(r)}` },
  },
  codex_status: {
    presentCall: (a) => ({ card: 'generic', kind: 'read', title: `Codex 状态 ${a?.job_id ?? ''}` }),
    presentResult: (a, r) => r?.isError || !resultSummary(r) ? undefined
      : { card: 'generic', title: `Codex 状态 ${a?.job_id ?? ''} · ${resultSummary(r)}` },
  },
  codex_cancel: {
    presentCall: (a) => ({ card: 'generic', kind: 'execute', title: `取消 Codex ${a?.job_id ?? ''}` }),
  },
};
const sessionCwd = (exec) => exec?.agent?.session?.header?.cwd;

// 任务目录：显式 cwd > 包含会话工作区的 workspaces 条目的 cwd（最具体的那条）> 会话工作区
export function taskCwd(args, session, workspaces) {
  if (args.cwd) return args.cwd;
  const hits = workspaces.filter((w) => w.cwd && inWorkspace(session, [w.root]));
  return hits.sort((a, b) => b.root.length - a.root.length)[0]?.cwd ?? session;
}

function settings(config, logger) {
  // A misspelt key (workspace for workspaces) would otherwise switch the guard off without a trace.
  const unknownConfig = Object.keys(config).filter(key => !Object.hasOwn(DEFAULTS, key));
  if (unknownConfig.length) logger?.warn?.(`[codex-conductor] 未知配置项 ${unknownConfig.join(', ')} 已忽略，请核对拼写`);
  config = Object.fromEntries(Object.entries(DEFAULTS).map(([key, defaults]) => {
    const fallback = config.runnerMode === 'native' ? (nativeDefaults[key] ?? defaults) : defaults;
    const value = config[key];
    const counts = ['maxRunningJobs', 'maxSessionJobs', 'maxSessionTokens', 'maxGeminiRunningJobs'];
    const optionalBudget = ['timeoutSeconds', 'idleTimeoutSeconds', 'retries', 'lockTimeoutSeconds', 'maxStorageMb', ...counts].includes(key);
    if (value === undefined || (value === '' && (typeof fallback === 'string' || optionalBudget))) return [key, fallback];
    const valid = optionalBudget
      ? value === null || (Number.isFinite(value) && (key === 'retries' ? Number.isInteger(value) && value >= 0
        : counts.includes(key) ? Number.isInteger(value) && value > 0 : value > 0))
      : key === 'stateDir' ? typeof value === 'string' && path.isAbsolute(value)
      : key === 'agyAskPerHour' ? Number.isSafeInteger(value) && value > 0
      : key === 'runnerMode' ? ['native', 'wsl'].includes(value)
      : key === 'plannerReads' ? ['open', 'products'].includes(value)
      : key === 'toolPolicy' ? ['denylist', 'allowlist'].includes(value)
      : key === 'closeoutEvidence' ? ['independent', 'planner', 'off'].includes(value)
      : key === 'acceptOpenEvidence' ? ['strict', 'relaxed', 'off'].includes(value)
      : key === 'ownerDecisions' ? ['planner', 'owner'].includes(value)
      : key === 'autoVerify' ? AUTO_VERIFY_MODES.includes(value) || (value !== null && typeof value === 'object' && !Array.isArray(value))
      : key === 'taskBriefGuard' ? ['block', 'warn', 'off'].includes(value)
      : key === 'statusWake' ? ['any', 'steer', 'off'].includes(value)
      : ['defaultEngine', 'verifyEngine'].includes(key) ? ENGINE_PARAMETER.enum.includes(value)
      : key === 'verifyModel' ? typeof value === 'string' && value.length <= 80 && /^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)*$/.test(value) &&
        (typeof config.model !== 'string' || !config.model.includes('/') || value.includes('/'))
      : key === 'verifyEffort' ? EFFORTS.includes(value)
      : key === 'effortOverride' ? ['planner', 'raise-only-listed', 'config'].includes(value)
      : ['handoverSuggestMessages', 'handoverContextTokens', 'acceptanceWarnAbove', 'continueFreshAboveTokens'].includes(key) ? Number.isInteger(value) && value >= 0
      : key === 'runnerAgentsMd' ? typeof value === 'string' && (['none', 'bundled'].includes(value) || /^(?:[A-Za-z]:[\\/]|\/)[^\r\n]*$/.test(value))
      : key === 'allowTools' ? Array.isArray(value) && value.every(name => typeof name === 'string' && name.trim())
      : key === 'mcpWriteAllow' ? Array.isArray(value) && value.every(name => typeof name === 'string' && /^mcp__/i.test(name.trim()))
      : key === 'plannerReadAllow' ? Array.isArray(value) && value.every(p => typeof p === 'string' && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(p))
      : ['autoResume', 'autoHandover', 'autoAnswer', 'modelAB', 'repeatFailureGuard', 'worktree', 'dagDispatch'].includes(key) ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : ['codexRoute', 'gemini'].includes(key) ? value === null || (typeof value === 'object' && !Array.isArray(value))
        : Array.isArray(fallback) ? Array.isArray(value)
          : typeof value === typeof fallback && (typeof value !== 'number' || Number.isFinite(value));
    if (!valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 ${key}，使用默认值`);
    return [key, valid ? value : fallback];
  }));
  const rawAutoVerify = config.autoVerify;
  if (typeof rawAutoVerify === 'string') {
    config.autoVerify = { ...AUTO_VERIFY_DEFAULTS, mode: rawAutoVerify };
  } else {
    for (const key of Object.keys(rawAutoVerify)) {
      if (Object.hasOwn(DEFAULTS.autoVerify, key)) continue;
      unknownConfig.push(`autoVerify.${key}`);
      logger?.warn?.(`[codex-conductor] 未知配置项 autoVerify.${key} 已忽略，请核对拼写`);
    }
    config.autoVerify = Object.fromEntries(Object.entries(DEFAULTS.autoVerify).map(([key, fallback]) => {
      const value = rawAutoVerify[key];
      const valid = key === 'mode' ? AUTO_VERIFY_MODES.includes(value)
        : key === 'riskTierSample' ? typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
        : typeof value === 'boolean';
      if (value !== undefined && !valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 autoVerify.${key}，使用默认值`);
      return [key, valid ? value : fallback];
    }));
  }
  if (config.verifyPaused) config.autoVerify.mode = 'off';
  const autoResume = config.autoResume;
  config.autoResume = Object.fromEntries(Object.entries(DEFAULTS.autoResume).map(([key, fallback]) => {
    const value = autoResume[key];
    const valid = key === 'enabled' ? typeof value === 'boolean'
      : key === 'maxAgeHours' ? Number.isFinite(value) && value > 0
      : key === 'delaySeconds' ? Number.isFinite(value) && value >= 0
      : key === 'reloadDelaySeconds' ? Number.isFinite(value) && value >= 0 && value * 1000 <= 2_147_483_647
      : key === 'message' ? typeof value === 'string' && [...value].length <= 2000
      : Array.isArray(value) && value.every(id => typeof id === 'string' && id.length >= 1 && id.length <= 100 && !/[^A-Za-z0-9_-]/.test(id));
    if (value !== undefined && !valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 autoResume.${key}，使用默认值`);
    return [key, valid ? value : fallback];
  }));
  const autoHandover = config.autoHandover;
  for (const key of Object.keys(autoHandover)) if (!Object.hasOwn(DEFAULTS.autoHandover, key)) unknownConfig.push(`autoHandover.${key}`);
  config.autoHandover = Object.fromEntries(Object.entries(DEFAULTS.autoHandover).map(([key, fallback]) => {
    const value = autoHandover[key];
    const valid = key === 'mode' ? ['off', 'notify', 'confirm', 'auto'].includes(value)
      : key === 'remindStepMessages' ? Number.isSafeInteger(value) && value > 0
      : key === 'maxChainDepth' ? Number.isSafeInteger(value) && value >= 0
      : ['disableAutoContinue', 'withRunningJobs'].includes(key) ? typeof value === 'boolean'
      : Number.isFinite(value) && value >= 0;
    if (value !== undefined && !valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 autoHandover.${key}，使用默认值`);
    return [key, valid ? value : fallback];
  }));
  if (unknownConfig.some((key) => key.startsWith('autoHandover.'))) logger?.warn?.(`[codex-conductor] 未知配置项 ${unknownConfig.filter((key) => key.startsWith('autoHandover.')).join(', ')} 已忽略，请核对拼写`);
  config.autoAnswer = normalizeAutoAnswer(config.autoAnswer, unknownConfig, logger);
  const modelAB = config.modelAB;
  for (const key of Object.keys(modelAB)) {
    if (Object.hasOwn(DEFAULTS.modelAB, key)) continue;
    unknownConfig.push(`modelAB.${key}`);
    logger?.warn?.(`[codex-conductor] 未知配置项 modelAB.${key} 已忽略，请核对拼写`);
  }
  config.modelAB = Object.fromEntries(Object.entries(DEFAULTS.modelAB).map(([key, fallback]) => {
    const value = modelAB[key];
    const valid = key === 'enabled' ? typeof value === 'boolean'
      : key === 'share' ? Number.isFinite(value) && value >= 0 && value <= 1
        : Array.isArray(value) && value.length === 2 && value.every(model => typeof model === 'string' && model.trim()) &&
          value[0].trim() !== value[1].trim();
    if (value !== undefined && !valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 modelAB.${key}，使用默认值`);
    return [key, valid ? (key === 'models' ? value.map(model => model.trim()) : value) : fallback];
  }));
  const worktree = config.worktree;
  for (const key of Object.keys(worktree)) {
    if (Object.hasOwn(DEFAULTS.worktree, key)) continue;
    unknownConfig.push(`worktree.${key}`);
    logger?.warn?.(`[codex-conductor] 未知配置项 worktree.${key} 已忽略，请核对拼写`);
  }
  const absolute = (p) => typeof p === 'string' && /^(?:[A-Za-z]:[\\/]|\/)/.test(p.trim());
  config.worktree = Object.fromEntries(Object.entries(DEFAULTS.worktree).map(([key, fallback]) => {
    const value = worktree[key];
    const valid = key === 'repos' ? Array.isArray(value) && value.every(absolute)
      : key === 'root' ? value === '' || absolute(value)
        : key === 'perJob' ? typeof value === 'boolean'
          : key === 'maxJobPool' ? Number.isSafeInteger(value) && value >= 1
            : Number.isSafeInteger(value) && value >= 0;
    if (value !== undefined && !valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 worktree.${key}，使用默认值`);
    return [key, valid ? (key === 'repos' ? value.map(p => p.trim()) : typeof value === 'string' ? value.trim() : value) : fallback];
  }));
  const repeat = config.repeatFailureGuard;
  for (const key of Object.keys(repeat)) {
    if (Object.hasOwn(REPEAT_FAILURE_DEFAULTS, key)) continue;
    unknownConfig.push(`repeatFailureGuard.${key}`);
    logger?.warn?.(`[codex-conductor] 未知配置项 repeatFailureGuard.${key} 已忽略，请核对拼写`);
  }
  config.repeatFailureGuard = Object.fromEntries(Object.entries(REPEAT_FAILURE_DEFAULTS).map(([key, fallback]) => {
    const value = repeat[key];
    const valid = validRepeatFailureField(key, value);
    if (value !== undefined && !valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 repeatFailureGuard.${key}，使用默认值`);
    return [key, valid ? value : fallback];
  }));
  config.dagDispatch = normalizeDagDispatch(config.dagDispatch, unknownConfig, logger);
  if (config.gemini) {
    const gemini = config.gemini;
    if (typeof gemini.command !== 'string' || !/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)/.test(gemini.command.trim())) {
      logger?.warn?.('[codex-conductor] 忽略无效的配置 gemini.command，必须是 agy.exe 的绝对 Windows 路径');
      config.gemini = null;
    } else {
      config.gemini = { command: gemini.command.trim(), quotaTierCap: true };
      for (const [key, fallback] of Object.entries({ proxy: '', model: 'gemini-4-argon', effort: '', timeoutSeconds: 1800, idleTimeoutSeconds: 600 })) {
        const value = gemini[key];
        const valid = ['timeoutSeconds', 'idleTimeoutSeconds'].includes(key) ? Number.isFinite(value) && value > 0
          : key === 'effort' ? ['', 'low', 'medium', 'high'].includes(value) : typeof value === 'string' && value.trim().length > 0;
        if (value !== undefined && !valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 gemini.${key}，使用默认值`);
        config.gemini[key] = valid ? value : fallback;
        if (key === 'model' && valid) config.gemini.executionModel = value;
        if (key === 'effort' && valid && value) config.gemini.executionEffort = value;
      }
      if (gemini.quotaTierCap !== undefined) {
        if (typeof gemini.quotaTierCap === 'boolean') config.gemini.quotaTierCap = gemini.quotaTierCap;
        else logger?.warn?.('[codex-conductor] 忽略无效的配置 gemini.quotaTierCap，必须是 true 或 false');
      }
      // The configured effort wins over whatever the planner passes.
      if (gemini.forceEffort !== undefined) {
        if (typeof gemini.forceEffort === 'boolean') config.gemini.forceEffort = gemini.forceEffort;
        else logger?.warn?.('[codex-conductor] 忽略无效的配置 gemini.forceEffort，必须是 true 或 false');
      }
      // The configured model wins over whatever the planner passes, continued conversations included.
      if (gemini.forceModel !== undefined) {
        if (typeof gemini.forceModel === 'boolean') config.gemini.forceModel = gemini.forceModel;
        else logger?.warn?.('[codex-conductor] 忽略无效的配置 gemini.forceModel，必须是 true 或 false');
      }
      if (gemini.accountPool !== undefined) {
        if (typeof gemini.accountPool === 'string' && path.isAbsolute(gemini.accountPool.trim())) config.gemini.accountPool = gemini.accountPool.trim();
        else logger?.warn?.('[codex-conductor] 忽略无效的配置 gemini.accountPool，必须是 DSH agy 账号池 pool.json 的绝对路径');
      }
      // dsh-agy-link's model-catalog.json: codex_model refuses a model name it does not list.
      if (gemini.modelCatalog !== undefined) {
        if (typeof gemini.modelCatalog === 'string' && path.isAbsolute(gemini.modelCatalog.trim())) config.gemini.modelCatalog = gemini.modelCatalog.trim();
        else logger?.warn?.('[codex-conductor] 忽略无效的配置 gemini.modelCatalog，必须是 dsh-agy-link model-catalog.json 的绝对路径');
      }
      // Applied when a call omits max_chars, so length stays capped even if the planner forgets it.
      if (gemini.defaultMaxChars !== undefined) {
        if (Number.isSafeInteger(gemini.defaultMaxChars) && gemini.defaultMaxChars > 0) config.gemini.defaultMaxChars = gemini.defaultMaxChars;
        else logger?.warn?.('[codex-conductor] 忽略无效的配置 gemini.defaultMaxChars，必须是正整数');
      }
    }
  }
  // workspaces 的条目可以是路径字符串，也可以是 {path, cwd}
  const workspaces = (Array.isArray(config.workspaces) ? config.workspaces : [])
    .map((w) => typeof w === 'string' ? { root: normPath(w) }
      : { root: normPath(w?.path), cwd: typeof w?.cwd === 'string' && w.cwd.trim() ? w.cwd.trim() : undefined })
    .filter((w) => w.root);
  // allowCommands 用 JavaScript 正则；ignoreChanges 交给 runner 按 Python re 验证和应用。
  const patterns = (key) => (Array.isArray(config[key]) ? config[key] : []).flatMap((pattern) => {
    try {
      return [new RegExp(pattern)];
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 忽略无效的 ${key} 正则 ${pattern}：${error.message}`);
      return [];
    }
  });
  return {
    ...config,
    workspaces,
    roots: workspaces.map((w) => w.root),
    denyTools: new Set(Array.isArray(config.denyTools) ? config.denyTools : []),
    allowCommands: patterns('allowCommands'),
    ignoreChanges: Array.isArray(config.ignoreChanges) ? config.ignoreChanges.map(String) : [],
    allowTools: config.allowTools.map(name => name.trim()),
    mcpWriteAllow: config.mcpWriteAllow.map(name => name.trim()),
    seenTools: new Set(),
    unknownConfig,
  };
}

// 后台状态更新间隔；最终结果写好后立即返回。
const BG_WAIT = 20;
// runner 取消后会立即写下结果，后台循环一秒内就能看到，这里只是上限
const CANCEL_SETTLE_MS = 30_000;
// 前任会话产物清单的缓存时长：交接时仍在跑的单结束后，最迟这么久就能读到它的产物。
const PREDECESSOR_PRODUCTS_TTL_MS = 10 * 60_000;
const JOB_STATUS = { completed: 'completed', cancelled: 'killed' };
// 同一宿主内热重载后，旧的后台观察仍可能与新实例同时看到完成。
const hostVerifications = globalThis[Symbol.for('dsh-codex-conductor.verifications')] ??= new WeakMap();
const hostConvergenceStarts = globalThis[Symbol.for('dsh-codex-conductor.convergenceStarts')] ??= new Set();
const hostParkedReviews = globalThis[Symbol.for('dsh-codex-conductor.parkedReviews')] ??= new Map();
const LOW_RISK_DOC_DATA_EXTS = new Set([
  '.md', '.markdown', '.txt', '.rst', '.adoc',
  '.csv', '.tsv', '.pdf', '.docx', '.xlsx', '.pptx',
  '.png', '.jpg', '.jpeg',
]);
export const RISK_TIER_MAX_LOW_RISK_FILES = 5;
export const RISK_TIER_MAX_LOW_RISK_DIFF_BYTES = 100_000;

function isHighRiskJob(job) {
  if (!job || typeof job !== 'object') return false;
  const routing = job.context?.routing;
  return job.high_risk === true || job.risk === 'high' || job.risk_tier === 'high' ||
    job.context?.high_risk === true || job.context?.risk === 'high' || job.context?.risk_tier === 'high' ||
    routing?.high_risk === true || routing?.risk === 'high' || routing?.risk_tier === 'high';
}

function hasDeletedFiles(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.needs_manual_review === true) return true;
  if (Array.isArray(job.unexpected_deletions) && job.unexpected_deletions.length > 0) return true;
  if (Array.isArray(job.files_changed) && job.files_changed.some(f => {
    if (!f || typeof f !== 'object') return false;
    const change = String(f.change ?? f.status ?? f.kind ?? '').toLowerCase();
    return change === 'deleted' || change === 'removed' || change === 'd';
  })) return true;
  return false;
}

function isBulkRewriteJob(job) {
  if (!job || typeof job !== 'object') return false;
  const files = Array.isArray(job.files_changed) ? job.files_changed : [];
  if (Number.isFinite(job.files_changed_total) && job.files_changed_total > files.length) return true;
  if (files.length > RISK_TIER_MAX_LOW_RISK_FILES) return true;
  if (Number.isFinite(job.files_changed_total) && job.files_changed_total > RISK_TIER_MAX_LOW_RISK_FILES) return true;
  if (Number.isFinite(job.diff_files) && job.diff_files > RISK_TIER_MAX_LOW_RISK_FILES) return true;
  if (Number.isFinite(job.diff_bytes) && job.diff_bytes > RISK_TIER_MAX_LOW_RISK_DIFF_BYTES) return true;
  return false;
}

function hasAnyChangedFiles(job) {
  if (!job || typeof job !== 'object') return false;
  if (Array.isArray(job.files_changed) && job.files_changed.length > 0) return true;
  if (Number.isFinite(job.files_changed_total) && job.files_changed_total > 0) return true;
  if (Number.isFinite(job.diff_files) && job.diff_files > 0) return true;
  if (Array.isArray(job.write_paths) && job.write_paths.length > 0) return true;
  if (Array.isArray(job.out_of_scope) && job.out_of_scope.length > 0) return true;
  return false;
}

function jobOutOfScope(job) {
  if (!job || typeof job !== 'object') return [];
  if (Array.isArray(job.out_of_scope)) return job.out_of_scope;
  if (job.cwd && Array.isArray(job.scope_paths)) return outOfScope(job, job.cwd, job.scope_paths) ?? [];
  return [];
}

function allLowRiskDocOrDataFiles(job) {
  if (!Array.isArray(job?.files_changed)) return false;
  if (hasDeletedFiles(job) || isBulkRewriteJob(job)) return false;
  const rawPaths = [
    ...job.files_changed.map(f => typeof f === 'string' ? f : f?.path),
    ...(Array.isArray(job.write_paths) ? job.write_paths : []),
    ...jobOutOfScope(job),
  ];
  if (!rawPaths.length) return false;
  return rawPaths.every(raw => {
    if (typeof raw !== 'string' || !raw.trim()) return false;
    const normalized = raw.trim().replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    if (!parts.length) return false;
    const dirParts = parts.slice(0, -1);
    if (dirParts.some(seg => seg.toLowerCase() === 'test' || seg.toLowerCase() === 'tests')) return false;
    const ext = path.posix.extname(parts[parts.length - 1]).toLowerCase();
    return LOW_RISK_DOC_DATA_EXTS.has(ext);
  });
}

export function autoVerifyRiskSkipReason(job) {
  if (!job || typeof job !== 'object') return '';
  if ((job.execution_status ?? job.status) !== 'completed') return '';
  if (job.worktree_commit_error || job.needs_manual_review) return '';
  if (job.report_status === 'invalid' || job.report_status === 'missing') return '';
  if (Array.isArray(job.context?.must_verify) && job.context.must_verify.length > 0) return '';
  if (isHighRiskJob(job)) return '';
  const report = job.structured ?? job.report;
  if (flaggedCriteria(job).length > 0) return '';
  if (Array.isArray(report?.blockers) && report.blockers.length > 0) return '';
  if (Array.isArray(report?.deviations) && report.deviations.length > 0) return '';
  if (Array.isArray(report?.unresolved) && report.unresolved.length > 0) return '';
  if (jobOutOfScope(job).length > 0) return '';
  if (hasDeletedFiles(job)) return '';
  if (isBulkRewriteJob(job)) return '';
  if (job.context?.write === false) return hasAnyChangedFiles(job) ? '' : '只读单（write=false）';
  if (allLowRiskDocOrDataFiles(job)) return '改动文件全部为非测试目录下的低风险文档或数据产物';
  return '';
}

export function riskTierSampled(jobId, sampleRate) {
  if (typeof jobId !== 'string' || !jobId) return false;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return false;
  if (sampleRate >= 1) return true;
  const fraction = createHash('sha256').update(jobId).digest().readUInt32BE(0) / 0x1_0000_0000;
  return fraction < sampleRate;
}

const hostAutoVerifyScans = globalThis[Symbol.for('dsh-codex-conductor.autoVerifyScans')] ??= new Map();
const automaticVerification = Symbol('automaticVerification');
const verifyMetaSymbol = Symbol('verifyMeta');
const verifyContinueHint = (jobId) =>
  `核验 ${jobId} 已在后台运行，现在不要调 codex_status 干等。如果有不修改被核验文件或 scope 的下一棒或独立任务（包括只读调查、写新文件），立即用 codex_run（wait_seconds: 0）派出，有依赖就填 builds_on；确认本会话已经没有可派的任务时，再调 codex_status(${JSON.stringify({ job_id: jobId, wait_seconds: 3600 })})。`;

export function apply(ctx, config = {}, run = runRunner, launchGemini = spawn, deps = {}) {
  const registerTool = (tool) => ctx.tools.register({ ...tool, execute(...args) {
    const withHandoverWarning = (value) => {
      const warning = aliases.warning();
      if (!warning || !value || typeof value !== 'object') return value;
      return { ...value, warning, ...(typeof value.rendered === 'string'
        ? { rendered: `${warning}\n${value.rendered}` }
        : { next: [warning, value.next].filter(Boolean).join('\n') }) };
    };
    const rethrow = (error) => {
      if (error instanceof Error) throw error;
      const failure = new Error(errorText(error), { cause: error });
      if (error?.code !== undefined) failure.code = error.code;
      // DSH recognizes AbortError after a structured signal reason is normalized.
      if (args[1]?.signal?.aborted && error === args[1].signal.reason) failure.name = 'AbortError';
      throw failure;
    };
    try {
      const result = tool.execute(...args);
      return result instanceof Promise ? result.then(withHandoverWarning, rethrow) : withHandoverWarning(result);
    } catch (error) { return rethrow(error); }
  } });
  if (config.runnerMode === 'native') {
    if (process.platform !== 'win32') throw new Error('原生 runner 需要 Windows');
    config = { ...config, ...validateNativeState(config) };
  }
  const cfg = settings(config, ctx.logger);
  const mergeAcceptance = cfg.verifyPaused ? '按执行报告验收结案' : '核验通过';
  const stateDirectory = cfg.stateDir || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'dsh-codex-conductor'));
  const canAnswer = (log, job, owner) => cfg.plannerAnswers === true || hasUserReply(log, job, owner, cfg.autoResume.message);
  const answerText = (log, job, owner) => {
    if (!hasUserReply(log, job, owner, cfg.autoResume.message)) return '';
    const reply = lastUserText(log);
    return reply === cfg.autoResume.message ? '' : reply;
  };
  const decisionsFor = (log, job, owner) => userDecisions(job.job_id, answerText(log, job, owner));
  const confirmedDeviations = (deviations, decisions) => (deviations ?? []).every(
    item => decisions.get(`${item.kind}:${item.index}`) === 'open');
  const conductor = createConductor(cfg, run, { warn: (msg) => ctx.logger?.warn?.(msg) });
  let dispatching = 0;
  let dispatchGeneration = 0;
  const geminiWrites = new Set();
  const activeGeminiWrites = new Map();
  const startingWrites = new Set();
  const closeoutFrom = closeoutSince(stateDirectory);
  // 独立依据规则从本机第一次加载这一版起生效；之前结束的任务按 planner 规则（0.9.103）结案，不会因升级变难收尾。
  const evidenceFrom = closeoutSince(stateDirectory,
    Date.now() / 1000, 'closeout-evidence-since.json');
  const reworkFrom = closeoutSince(stateDirectory,
    Date.now() / 1000, 'closeout-rework-since.json');
  // 流水线上游只认这一版加载之后结束的单：旧会话遗留的“报告干净、没验收”的写单不算第 1 层。
  const pipelineFrom = closeoutSince(stateDirectory, Date.now() / 1000, 'pipeline-since.json');
  const acceptOpenFrom = closeoutSince(stateDirectory,
    Date.now() / 1000, 'accept-open-evidence-since.json');
  const autoVerifyFrom = closeoutSince(stateDirectory,
    Date.now() / 1000, 'auto-verify-since.json');
  const beforeCutoff = (source, since) => {
    if (Number.isFinite(source.finished_at)) return source.finished_at < since;
    // 拿不到结束时间时看任务号里的开始时间（runner 所在系统的本地时间，时区不定，按 ±14 小时取界）：
    // 只有最晚也早于截止时间的才按旧规则。
    const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(String(source.job_id ?? ''));
    const started = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 : undefined;
    return started !== undefined && started + 14 * 3600 < since;
  };
  const riskTierSkipped = (source) => cfg.autoVerify.mode !== 'off' && cfg.autoVerify.riskTier === true &&
    Boolean(autoVerifyRiskSkipReason(source)) && !riskTierSampled(source?.job_id, cfg.autoVerify.riskTierSample);
  const evidenceLevel = (source) => cfg.closeoutEvidence === 'independent' && (beforeCutoff(source, evidenceFrom) || riskTierSkipped(source))
    ? 'planner' : cfg.closeoutEvidence;
  const openEvidenceLevel = (source) => (beforeCutoff(source, acceptOpenFrom) || riskTierSkipped(source)) ? 'off' : cfg.acceptOpenEvidence;
  // 原报告自标未满足的条目各有哪些独立依据：晚于这一轮结束、核验本单元的核验任务判这一条 met；同一单元的后续轮次报告这一条 met；
  // 原会话用户在作业结束后有过真实回复（与 accepted_deviations 的用户确认同一判定，但不因 plannerAnswers 放宽）。
  const openAccepted = (review) => [...(Array.isArray(review.criteria) ? review.criteria : []), ...(Array.isArray(review.report_rows) ? review.report_rows : [])]
    .some((c) => typeof c?.accepted === 'string' && c.accepted.trim());
  const verificationTargetText = (target, key) => key.startsWith('row')
    ? target?.structured?.criteria?.[Number(key.slice(3)) - 1]?.criterion
    : target?.context?.acceptance?.[Number(key) - 1];
  const jobStatusLookup = (signal, limit = Infinity) => {
    const statuses = new Map();
    return (id) => {
      if (!statuses.has(id) && statuses.size < limit) statuses.set(id, conductor.waitJob(id, 0, signal));
      return statuses.get(id);
    };
  };
  // 原任务最近一次完成的核验若在抽查结论一行判 not_met，返回 { job_id, row }。11-24 有 17 单这样被记 verified 结案、之后没有返工：
  // 收尾护栏只核对必验项和自标未满足项，不看抽查行。
  async function sampleNotMet(source, owner, signal) {
    const page = await conductor.list({ owner, also_owners: aliases.predecessors(owner), verification_of: source.job_id, limit: 20 }, signal);
    const latest = (Array.isArray(page?.jobs) ? page.jobs : [])
      .filter(job => job.execution_status === 'completed' && job.finished_at > (source.finished_at ?? 0))
      .sort((a, b) => b.finished_at - a.finished_at)[0];
    if (!latest) return undefined;
    const full = await conductor.waitJob(latest.job_id, 0, signal);
    const acceptance = full?.context?.acceptance;
    if (full?.error_kind || !validReport(full?.structured) || !Array.isArray(acceptance)) return undefined;
    const i = acceptance.findIndex(item => typeof item === 'string' && item.startsWith(SAMPLE_VERDICT));
    const row = i >= 0 ? reportRowOf(acceptance, full.structured.criteria, i + 1) : undefined;
    return row?.status === 'not_met' ? { job_id: latest.job_id, row: i + 1 } : undefined;
  }
  // 续接没改任何文件、上一轮已核验通过且必验条目判 met：产物就是上一轮核验过的那份，必验条目沿用那次核验，不再自动派核验。
  // 11-30 b2327440：两单 0 文件的续接各被自动核验一次，其中一次把显示占位误判成正文缺词，又引出 3 单返工、约 6 分钟。
  async function verifiedUnchangedParent(job, signal) {
    const parentId = parentOf(job);
    const required = mustVerifyCriteria(job);
    if (!parentId || !required.length || !changedNothing(job)) return false;
    const parent = await conductor.waitJob(parentId, 0, signal).catch(() => undefined);
    const review = parent?.verification;
    if (!review || reportOnly(parent) || !['verified', 'accepted_deviations'].includes(review.status) || unknownState(parent) ||
        !owns(job.context?.owner, parent.context?.owner) || !Array.isArray(parent.context?.acceptance) || !Array.isArray(review.criteria)) return false;
    // 沿父链一直走到根，核对链上每一单写过的产物（PR #141 第二轮、PR #144 审查）；走不到根就判断不了。
    const chain = [parent];
    for (let up = parentOf(parent); up; up = parentOf(chain.at(-1))) {
      const ancestor = chain.length < 20 && await conductor.waitJob(up, 0, signal).catch(() => undefined);
      if (!ancestor || unknownState(ancestor) || !owns(job.context?.owner, ancestor.context?.owner)) return false;
      chain.push(ancestor);
    }
    if (!productsUntouchedSince(chain)) return false;
    return required.every(({ criterion }) => {
      const at = parent.context.acceptance.indexOf(criterion);
      return at >= 0 && parent.context.acceptance.lastIndexOf(criterion) === at &&
        review.criteria.some(c => c?.index === at + 1 && c.status === 'met');
    });
  }
  async function criterionSupport(source, owner, signal, checkOpen, strictLookup = false) {
    const flagged = flaggedCriteria(source);
    const required = mustVerifyCriteria(source);
    const support = {};
    const openSupport = {};
    const targets = new Map([...required, ...flagged].map(f => [f.key, f]));
    const openTargets = checkOpen ? targets : new Map();
    if (!flagged.length && !required.length) return { support, openSupport };
    const add = (map, key, kind) => { (map[key] ??= []).includes(kind) || map[key].push(kind); };
    if (await verifiedUnchangedParent(source, signal)) for (const f of required) add(support, f.key, 'must_verify');
    const jobs = [];
    const from = Number.isFinite(source.started_at) ? source.started_at : evidenceFrom;
    const lookup = async (request) => {
      const value = await (strictLookup ? request : request.catch(() => { signal?.throwIfAborted(); }));
      if (strictLookup && (!value || unknownState(value))) {
        throw new Error(errorText(value?.error ?? value?.error_kind ?? '无法核对复核依据'));
      }
      return value;
    };
    for (let offset = 0; offset !== null && offset < 500;) {
      const page = await lookup(conductor.list({ owner, also_owners: aliases.predecessors(owner), started_between: [from, Date.now() / 1000 + 86_400], limit: 100, offset }, signal));
      if (page?.error_kind || !Array.isArray(page?.jobs)) {
        if (strictLookup) throw new Error(errorText(page?.error ?? page?.error_kind ?? '任务列表不可用'));
        break;
      }
      jobs.push(...page.jobs);
      offset = page.next_offset ?? null;
    }
    const unit = new Set([source.job_id]);
    const threads = new Map();
    const first = jobs.find(job => job.job_id === source.job_id);
    const sourceThread = source.thread_id ?? first?.thread_id;
    if (sourceThread) threads.set(sourceThread, source.started_at ?? first?.started_at);
    for (const job of [...jobs].sort((a, b) => (a.started_at ?? 0) - (b.started_at ?? 0))) {
      if (job.context?.verification_of || job.job_id === source.job_id) continue;
      if (unit.has(parentOf(job)) || job.started_at > threads.get(job.thread_id)) {
        unit.add(job.job_id);
        if (job.thread_id && threads.get(job.thread_id) === undefined) threads.set(job.thread_id, job.started_at);
      }
    }
    const runningVerification = jobs.find(job =>
      job.execution_status === 'running' && job.context?.verification_of === source.job_id)?.job_id;
    const later = jobs.filter((job) => job.job_id !== source.job_id && job.execution_status === 'completed' &&
      job.finished_at > (source.finished_at ?? 0) &&
      (job.context?.verification_of ? unit.has(job.context.verification_of) : unit.has(job.job_id)));
    const status = jobStatusLookup(signal);
    const unmapped = new Map();
    for (const job of later.slice(0, 10)) {
      const full = await lookup(status(job.job_id));
      if (!full) continue;
      const report = full.structured;
      const acceptance = full.context?.acceptance;
      if (full.error_kind || !validReport(report) || !Array.isArray(acceptance)) continue;
      // 报告行按条文或（条数相同时）位置对应验收项；对不上的行不当作任何一条的结论。
      const targetId = full.context?.verification_of;
      if (targetId) {
        const target = targetId === source.job_id ? source : await lookup(status(targetId));
        acceptance.forEach((item, i) => {
          const targetKey = verificationItemKey(item);
          if (!targetKey) return;
          let key = targetKey;
          if (targetId !== source.job_id) {
            const text = verificationTargetText(target, targetKey);
            if (typeof text !== 'string') return;
            const matches = [...targets.values()].filter(f => Boolean(f.row) === targetKey.startsWith('row') && f.criterion === text);
            // 原任务里同一条文出现不止一次（含未标记的条目）时对不准是哪一条，不算依据。
            const sameText = targetKey.startsWith('row') ? (source.structured?.criteria ?? []).filter(c => c?.criterion === text).length
              : (source.context?.acceptance ?? []).filter(a => a === text).length;
            if (matches.length !== 1 || sameText > 1) return;
            key = matches[0].key;
          }
          const row = key && reportRowOf(acceptance, report.criteria, i + 1);
          // 核验报告没按核验清单逐条回报（11-30 有 3 单把原验收条目改写着报），必验条目对不上，回执要说清原因。
          if (!row && required.some(f => f.key === key)) unmapped.set(full.job_id, { job_id: full.job_id, rows: report.criteria.length, items: acceptance.length });
          if (row && openTargets.has(key)) add(openSupport, key, 'verification');
          if (row?.status !== 'met') return;
          if (flagged.some(f => f.key === key)) add(support, key, 'verification');
          if (row.evidence.trim() && required.some(f => f.key === key &&
              verifyCriterionItem({ ...f, index: Number(targetKey) }) === item)) add(support, key, 'must_verify');
        });
      } else {
        for (const f of flagged) {
          const i = acceptance.findIndex((a) => a.trim() === String(f.criterion ?? '').trim());
          if (i >= 0 && reportRowOf(acceptance, report.criteria, i + 1)?.status === 'met') add(support, f.key, 'later_round');
        }
        for (const f of openTargets.values()) {
          const i = acceptance.indexOf(f.criterion);
          if (i >= 0 && ['not_met', 'blocked'].includes(reportRowOf(acceptance, report.criteria, i + 1)?.status)) {
            add(openSupport, f.key, 'later_round');
          }
        }
      }
    }
    return { support, openSupport, runningVerification, unmappedVerifications: [...unmapped.values()],
      verifyLimit: verifyLimitReached(jobs, source) };
  }
  async function undecidedOwnerBlockers(source, owner, signal, blockers = source.structured?.blockers) {
    const pending = new Set(ownerBlockerIds(blockers));
    try {
      for (let offset = 0; pending.size && offset !== null;) {
        const page = await conductor.list({ owner, also_owners: aliases.predecessors(owner), parent_job: source.job_id, limit: 100, offset }, signal);
        if (!Array.isArray(page?.jobs)) break;
        for (const { job_id } of page.jobs) {
          if (job_id === source.job_id) continue;
          const child = await conductor.waitJob(job_id, 0, signal);
          const decision = child.context?.continuation;
          if (!unknownState(child) && owns(owner, child.context?.owner) && decision?.parent_job_id === source.job_id) {
            for (const id of resolvedBlockerIds([...pending], decision)) pending.delete(id);
          }
          if (!pending.size) break;
        }
        offset = page.next_offset ?? null;
      }
    } catch { signal?.throwIfAborted(); }
    return [...pending];
  }
  const HANDOFF_PHRASE_RE = /移交新单|已另派新单|另派新单|改派新单|转后续单|交由新单|不在本单执行|本单不执行/u;
  const hasDistinctJobRef = (notes, sourceJobId) => {
    if (typeof notes !== 'string' || !notes.trim()) return false;
    const refs = [
      ...[...notes.matchAll(/\b(\d{8}-\d{6}-[0-9a-f]{4,})\b/gi)].map(m => m[1]),
      ...[...notes.matchAll(/\bjob_id\s*[=:：]\s*([A-Za-z0-9][A-Za-z0-9_-]{2,})/gi)].map(m => m[1]),
      ...[...notes.matchAll(/新单\s*[=:：#]?\s*((?=[A-Za-z0-9_-]*\d)[A-Za-z0-9][A-Za-z0-9_-]{2,})/gu)].map(m => m[1]),
    ];
    return refs.some(id => id && id !== sourceJobId);
  };
  const hasTaskConflictBasis = (review) => {
    if (typeof review?.notes === 'string' && review.notes.trim().length > 0) return true;
    const rows = [
      ...(Array.isArray(review?.criteria) ? review.criteria : []),
      ...(Array.isArray(review?.report_rows) ? review.report_rows : []),
    ];
    return rows.some(row => row && ['blocked', 'not_met'].includes(row.status) &&
      typeof row.accepted === 'string' && row.accepted.trim().length > 0 &&
      !row.accepted.startsWith('[按 accepted_deviations 推断]'));
  };
  const hasExplicitUserInputHandoff = (review, sourceJobId, userInputIds) => {
    const notes = typeof review?.notes === 'string' ? review.notes.trim() : '';
    if (!notes || !HANDOFF_PHRASE_RE.test(notes)) return false;
    if (hasDistinctJobRef(notes, sourceJobId)) return true;
    const lines = notes.split(/\r?\n/);
    return userInputIds.every(id => lines.some(line => {
      const idx = line.indexOf(`blocker:${id}`);
      if (idx < 0) return false;
      const rest = line.slice(idx + `blocker:${id}`.length);
      return /^\s*[：:]/.test(rest) && HANDOFF_PHRASE_RE.test(rest);
    }));
  };
  async function unresolvedOwnerBlockersForReview(source, review, owner, signal) {
    const ids = await undecidedOwnerBlockers(source, owner, signal);
    if (!ids.length) return { ids: [], clearedByReview: false };
    if (!['accepted_deviations', 'needs_changes'].includes(review?.status)) return { ids, clearedByReview: false };
    const blockerById = new Map((Array.isArray(source.structured?.blockers) ? source.structured.blockers : []).map(b => [b?.id, b]));
    const userInputIds = ids.filter(id => blockerById.get(id)?.kind !== 'task_conflict');
    if (userInputIds.length === 0) {
      return hasTaskConflictBasis(review) ? { ids: [], clearedByReview: true } : { ids, clearedByReview: false };
    }
    if (hasExplicitUserInputHandoff(review, source.job_id, userInputIds)) {
      return { ids: [], clearedByReview: true };
    }
    return { ids: userInputIds, clearedByReview: false };
  }
  async function ownerReviewProblem(source, prepared, owner, signal) {
    if (cfg.ownerDecisions !== 'planner' || !prepared.acceptedOpen.some(entry => !entry.owner_only)) return '';
    const { ids } = await unresolvedOwnerBlockersForReview(source, prepared.review, owner, signal);
    return ids.length ? `${source.job_id} 的报告有待决定的阻塞 ${ids.join('、')}（user_input/task_conflict）。` +
      `按所有者的常设授权由你决定：用 codex_continue ${source.job_id} 提交 answers（每个问题写选定方案、理由和放弃的方案）或 resolution 后继续；` +
      '只有不可逆删除或覆盖、对外发送或发布、花钱、账号或凭据、扩大安全边界这几类留给所有者——那样在对应条目写 owner_only: <原因>。' : '';
  }
  const statusQueries = new Map();
  function dampenStatus(value, exec, tool, seconds = 0) {
    const owner = exec?.agent?.id;
    if (!owner) return;
    const key = JSON.stringify([owner, tool, value.job_id]);
    if (value.status !== 'running' || unknownState(value) || value.output) {
      statusQueries.delete(key);
      return;
    }
    // 原生进度里的活动秒数和重试倒计时会变，阶段与实际活动不因此改变。
    const activity = value.last_activity?.replace(/，距上次活动 [^：]* 秒：/, '：').replace(/约 \d+ 秒后重试/g, '等待重试');
    const signature = JSON.stringify([value.status, value.phase, value.attempt, value.last_error_kind, value.retry_at,
      value.error_kind, value.error, activity, value.blocking, value.report, value.final_message,
      value.report_status, value.review_status, value.verification_status]);
    const now = Date.now();
    const previous = statusQueries.get(key);
    if (seconds === 0 && previous?.signature === signature && now - previous.at < 120_000) {
      return { job_id: value.job_id, status: 'running', unchanged: true,
        rendered: `任务 ${value.job_id} 仍在执行；自上次查询以来无实质变化。` +
          waitForJob(value.job_id) };
    }
    if (statusQueries.size >= 10_000) statusQueries.delete(statusQueries.keys().next().value);
    statusQueries.set(key, { signature, at: now });
  }

  // 用户设定的规划要求：作为系统提示词的一段，每次组装时现读文件，改完下一步就生效
  const plannerFile = cfg.plannerPromptFile ||
    (stateDirectory ? path.join(stateDirectory, 'planner-prompt.md') : '');
  // 后继会话也能读交接前任任务的产物；任一查询失败就整体按失败处理。
  // 前任已交接、不再派单，清单只在交接时仍在跑的单结束后才会变；查成功一次后缓存，过期才重查，本会话每次都查。
  // 2026-11-25 两条 6 会话交接链上最老的前任各有 7,000–10,000 个产物，整链重查要 7.7 秒，宿主里每次拒绝原料读取要等 9–12 秒。
  const predecessorProducts = new Map();
  const productReads = createProductReads(cfg, async (owner) => {
    const values = await Promise.all(aliases.owners(owner).map(async (id, index) => {
      const cached = index > 0 ? predecessorProducts.get(id) : undefined;
      if (cached && Date.now() - cached.at < PREDECESSOR_PRODUCTS_TTL_MS) return cached.value;
      const value = await conductor.products(id);
      if (index > 0 && value?.status === 'completed' && Array.isArray(value.paths)) predecessorProducts.set(id, { at: Date.now(), value });
      return value;
    }));
    return values.find((v) => v?.status !== 'completed' || !Array.isArray(v.paths)) ??
      { ...values[0], owner, paths: values.flatMap((v) => v.paths) };
  }, { plannerFile, handoverArchive: (owner) => {
    if (!stateDirectory || !owner) return;
    const links = aliases.links();
    const predecessors = aliases.predecessors(owner, links);
    const root = predecessors.at(-1);
    const transcriptIds = new Set(predecessors);
    const purposes = purposeStore.all();
    const queue = [owner, ...predecessors];
    const visited = new Set(queue);
    for (let i = 0; i < queue.length && visited.size < 32; i++) {
      const pid = purposes?.[queue[i]]?.parentId;
      if (typeof pid !== 'string' || !pid || visited.has(pid)) continue;
      visited.add(pid);
      transcriptIds.add(pid);
      queue.push(pid);
      for (const pred of aliases.predecessors(pid, links)) {
        if (!visited.has(pred)) {
          visited.add(pred);
          transcriptIds.add(pred);
          queue.push(pred);
        }
      }
    }
    return [...(root && links[owner]?.instructions?.root === root ? [instructionArchivePath(stateDirectory, root)] : []),
      ...[...transcriptIds].map((id) => transcriptPath(stateDirectory, id))];
  } });
  const productJobs = new Map();
  // 交接后后继会话也是前任会话任务的归属方；没有交接记录时只认本会话。
  const aliases = createAliases(stateDirectory, { warn: message => ctx.logger?.warn?.(`[codex-conductor] ${message}`) });
  const purposeStore = createPurposeStore(stateDirectory, { logger: ctx.logger });
  const intentStore = createIntentStore(stateDirectory, { logger: ctx.logger });
  const autoResolveStore = createAutoResolveStore(stateDirectory, { logger: ctx.logger });
  const mergeHealthStore = createMergeHealthStore(stateDirectory, { logger: ctx.logger });
  // 加载时触发一次修剪与历史弱信号 warning 自愈（无变更时不写盘）。
  mergeHealthStore.all();
  const mainCheckoutAuditFile = stateDirectory ? path.join(stateDirectory, 'main-checkout-audit.json') : '';
  const mainCheckoutBeforeSnapshots = new Map();
  const mainCheckoutAuditResults = new Map();
  const pendingMainCheckoutAudits = new Map();
  const pluginMainHeadAdvances = [];
  const reportedMainCheckoutChanges = new Map();
  const MAIN_CHECKOUT_AUDIT_MAX_ENTRIES = 200;
  const PLUGIN_HEAD_ADVANCE_MAX_ENTRIES = 200;
  const PLUGIN_HEAD_ADVANCE_TTL_MS = 2 * 60 * 60 * 1000;
  const REPORTED_CHANGE_MAX_ENTRIES = 500;
  const REPORTED_CHANGE_TTL_MS = 24 * 60 * 60 * 1000;

  function setBoundedMap(map, key, val, max = MAIN_CHECKOUT_AUDIT_MAX_ENTRIES) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function readMainCheckoutAuditStore() {
    if (!mainCheckoutAuditFile || !existsSync(mainCheckoutAuditFile)) {
      return { version: 1, before: {}, results: {}, headAdvances: [], reportedChanges: {} };
    }
    try {
      const raw = JSON.parse(readFileSync(mainCheckoutAuditFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        return {
          version: 1,
          before: raw.before && typeof raw.before === 'object' ? raw.before : {},
          results: raw.results && typeof raw.results === 'object' ? raw.results : {},
          headAdvances: Array.isArray(raw.headAdvances) ? raw.headAdvances : [],
          reportedChanges: raw.reportedChanges && typeof raw.reportedChanges === 'object' ? raw.reportedChanges : {},
        };
      }
    } catch {}
    return { version: 1, before: {}, results: {}, headAdvances: [], reportedChanges: {} };
  }

  function pruneAuditMap(obj, max = MAIN_CHECKOUT_AUDIT_MAX_ENTRIES) {
    const keys = Object.keys(obj);
    if (keys.length <= max) return obj;
    const keep = keys.slice(-max);
    const out = {};
    for (const k of keep) out[k] = obj[k];
    return out;
  }

  function pruneReportedChangesObj(obj, nowMs = Date.now()) {
    const out = {};
    const entriesList = Object.entries(obj || {}).filter(([, ts]) => {
      const n = Number(ts);
      return Number.isFinite(n) && (nowMs - n) <= REPORTED_CHANGE_TTL_MS;
    });
    for (const [k, v] of entriesList.slice(-REPORTED_CHANGE_MAX_ENTRIES)) out[k] = v;
    return out;
  }

  function pruneHeadAdvancesList(list, nowMs = Date.now()) {
    return (Array.isArray(list) ? list : [])
      .filter(e => e && typeof e.repoKey === 'string' && e.before && e.after && (nowMs - (Number(e.at) || 0)) <= PLUGIN_HEAD_ADVANCE_TTL_MS)
      .slice(-PLUGIN_HEAD_ADVANCE_MAX_ENTRIES);
  }

  function writeMainCheckoutAuditStore(data) {
    if (!mainCheckoutAuditFile) return;
    try {
      mkdirSync(path.dirname(mainCheckoutAuditFile), { recursive: true });
      writeJsonAtomic(mainCheckoutAuditFile, {
        version: 1,
        before: pruneAuditMap(data.before || {}),
        results: pruneAuditMap(data.results || {}),
        headAdvances: pruneHeadAdvancesList(data.headAdvances),
        reportedChanges: pruneReportedChangesObj(data.reportedChanges),
      });
    } catch {}
  }

  function recordPluginMainHeadAdvance(repo, beforeHead, afterHead) {
    if (!repo || !beforeHead || !afterHead || beforeHead === afterHead) return;
    const repoKey = typeof realPathKey === 'function' ? realPathKey(repo) : pathKey(repo);
    const now = Date.now();
    const rec = { repoKey, before: beforeHead, after: afterHead, at: now };
    pluginMainHeadAdvances.push(rec);
    if (pluginMainHeadAdvances.length > PLUGIN_HEAD_ADVANCE_MAX_ENTRIES) {
      pluginMainHeadAdvances.splice(0, pluginMainHeadAdvances.length - PLUGIN_HEAD_ADVANCE_MAX_ENTRIES);
    }
    if (mainCheckoutAuditFile) {
      const data = readMainCheckoutAuditStore();
      data.headAdvances = pruneHeadAdvancesList([...data.headAdvances, rec], now);
      writeMainCheckoutAuditStore(data);
    }
  }

  function isPluginExplainedHeadAdvance(repo, beforeHead, afterHead, persistedAdvances = null) {
    if (!repo || !beforeHead || !afterHead) return false;
    if (beforeHead === afterHead) return true;
    const repoKey = typeof realPathKey === 'function' ? realPathKey(repo) : pathKey(repo);
    const now = Date.now();
    const all = pruneHeadAdvancesList([
      ...pluginMainHeadAdvances,
      ...(Array.isArray(persistedAdvances) ? persistedAdvances : []),
    ], now).filter(e => e.repoKey === repoKey);
    if (!all.length) return false;
    const nextMap = new Map();
    for (const edge of all) {
      if (!nextMap.has(edge.before)) nextMap.set(edge.before, new Set());
      nextMap.get(edge.before).add(edge.after);
    }
    const visited = new Set([beforeHead]);
    const queue = [beforeHead];
    while (queue.length) {
      const cur = queue.shift();
      for (const nxt of nextMap.get(cur) ?? []) {
        if (nxt === afterHead) return true;
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return false;
  }

  function deduplicateMainCheckoutTouched(touched, persistedReported = null) {
    if (!Array.isArray(touched) || !touched.length) return { filtered: [], newKeys: [] };
    const now = Date.now();
    // 清理内存过期条目
    for (const [k, ts] of reportedMainCheckoutChanges.entries()) {
      if ((now - ts) > REPORTED_CHANGE_TTL_MS) reportedMainCheckoutChanges.delete(k);
    }
    const seenInDisk = pruneReportedChangesObj(persistedReported, now);
    const isSeen = (sig) => reportedMainCheckoutChanges.has(sig) || Object.hasOwn(seenInDisk, sig);
    const newKeys = [];
    const filtered = [];

    for (const item of touched) {
      const rk = typeof realPathKey === 'function' ? realPathKey(item.repo) : pathKey(item.repo);
      const newFiles = [];
      for (const f of Array.isArray(item.files) ? item.files : []) {
        const sig = `file::${rk}::${f.path}::${f.change}::${f.after_hash ?? 'null'}::${f.after_status ?? ''}`;
        if (isSeen(sig)) continue;
        newFiles.push(f);
        newKeys.push(sig);
      }
      let headChanged = Boolean(item.head_changed);
      if (headChanged) {
        const sig = `head::${rk}::${item.head_after ?? 'null'}`;
        if (isSeen(sig)) headChanged = false;
        else newKeys.push(sig);
      }
      let stashChanged = Boolean(item.stash_changed);
      if (stashChanged) {
        const sig = `stash::${rk}::${item.stash_after ?? 0}`;
        if (isSeen(sig)) stashChanged = false;
        else newKeys.push(sig);
      }
      if (headChanged || stashChanged || newFiles.length > 0) {
        filtered.push({
          ...item,
          head_changed: headChanged,
          stash_changed: stashChanged,
          files: newFiles,
        });
      }
    }
    for (const sig of newKeys) {
      setBoundedMap(reportedMainCheckoutChanges, sig, now, REPORTED_CHANGE_MAX_ENTRIES);
    }
    return { filtered, newKeys };
  }

  function saveMainCheckoutBeforeSnapshot(jobId, snapshot) {
    if (!jobId || !snapshot) return;
    setBoundedMap(mainCheckoutBeforeSnapshots, jobId, snapshot, MAIN_CHECKOUT_AUDIT_MAX_ENTRIES);
    if (!mainCheckoutAuditFile) return;
    const data = readMainCheckoutAuditStore();
    data.before[jobId] = snapshot;
    writeMainCheckoutAuditStore(data);
  }

  function formatMainCheckoutTouchedLine(touched) {
    if (!Array.isArray(touched) || !touched.length) return '';
    const details = touched.map((item) => {
      const parts = [];
      const files = Array.isArray(item.files) ? item.files : [];
      if (files.length) {
        const shown = files.slice(0, 5).map((f) => {
          const b = f.before_hash ? String(f.before_hash).slice(0, 8) : '无';
          const a = f.after_hash ? String(f.after_hash).slice(0, 8) : '无';
          return `${f.path}（${f.change}，${b}→${a}）`;
        });
        parts.push(`${shown.join('、')}${files.length > shown.length ? ` 等 ${files.length} 个文件` : ''}`);
      }
      if (item.head_changed) {
        parts.push(`HEAD ${String(item.head_before || '无').slice(0, 8)}→${String(item.head_after || '无').slice(0, 8)}`);
      }
      if (item.stash_changed) {
        parts.push(`stash ${item.stash_before ?? 0}→${item.stash_after ?? 0}`);
      }
      return `${item.repo}：${parts.join('；')}`;
    });
    return `主检出审计提醒：本单期间这些主检出文件发生了变化（${details.join(' | ')}），可能是越界写入（同时间段其他写入单或用户修改也会造成期间变化）；不要再动主检出，请告诉用户。`;
  }

  async function auditMainCheckoutForJob(value, exec) {
    if (!cfg.worktree.repos.length || !value?.job_id) return null;
    if (value.context?.write !== true || value.context?.verification_of) return null;
    if (typeof snapshotMainCheckouts !== 'function' || typeof diffMainCheckoutSnapshots !== 'function') return null;
    const jobId = value.job_id;
    if (mainCheckoutAuditResults.has(jobId)) return mainCheckoutAuditResults.get(jobId);
    if (pendingMainCheckoutAudits.has(jobId)) return pendingMainCheckoutAudits.get(jobId);

    const run = (async () => {
      const persisted = mainCheckoutAuditFile ? readMainCheckoutAuditStore() : null;
      if (persisted?.results && Object.hasOwn(persisted.results, jobId)) {
        const cached = persisted.results[jobId];
        const touched = Array.isArray(cached?.touched) ? cached.touched : [];
        const entry = { touched, line: formatMainCheckoutTouchedLine(touched) };
        setBoundedMap(mainCheckoutAuditResults, jobId, entry, MAIN_CHECKOUT_AUDIT_MAX_ENTRIES);
        return entry;
      }
      const before = mainCheckoutBeforeSnapshots.get(jobId) ?? persisted?.before?.[jobId] ?? null;
      if (!before) return null;
      const snapshotRepos = Array.isArray(before.repos) ? before.repos.map(r => r.repo).filter(Boolean) : cfg.worktree.repos;
      const after = await snapshotMainCheckouts(snapshotRepos, { signal: exec?.signal }).catch(() => null);
      if (!after) return null;
      const rawTouched = diffMainCheckoutSnapshots(before, after);
      // 两级主检出审计分流：
      // - 强信号：非插件自身合并解释的 HEAD 变化 / stash 变化 / 未提交文件集合或状态码变化（写入 main_checkout_touched、warning、回执提醒）
      // - 弱信号：前后同一未提交状态且仅内容哈希变化（只写入 merge-health 按仓+文件合并的 info，不写回执、不弹警告）
      const persistedAfter = mainCheckoutAuditFile ? readMainCheckoutAuditStore() : persisted;
      const unexplainedStrong = [];
      const weakTouched = [];
      for (const item of rawTouched) {
        let headChanged = Boolean(item.head_changed);
        if (headChanged && isPluginExplainedHeadAdvance(item.repo, item.head_before, item.head_after, persistedAfter?.headAdvances)) {
          headChanged = false;
        }
        const allFiles = Array.isArray(item.files) ? item.files : [];
        const strongFiles = allFiles.filter(f => f?.signal !== 'weak');
        const weakFiles = allFiles.filter(f => f?.signal === 'weak');
        if (headChanged || item.stash_changed || strongFiles.length > 0) {
          unexplainedStrong.push({
            repo: item.repo,
            signal: 'strong',
            head_before: item.head_before ?? null,
            head_after: item.head_after ?? null,
            head_changed: headChanged,
            stash_before: item.stash_before ?? 0,
            stash_after: item.stash_after ?? 0,
            stash_changed: Boolean(item.stash_changed),
            files: strongFiles,
          });
        }
        if (weakFiles.length > 0) {
          weakTouched.push({
            repo: item.repo,
            signal: 'weak',
            files: weakFiles,
          });
        }
      }
      // 同一处强信号主检出变化（repo+文件+变化后哈希，或 HEAD/stash 变化）在并发单间只报一次。
      const { filtered: touched, newKeys } = deduplicateMainCheckoutTouched(unexplainedStrong, persistedAfter?.reportedChanges);
      const line = formatMainCheckoutTouchedLine(touched);
      const entry = { touched, line };
      setBoundedMap(mainCheckoutAuditResults, jobId, entry, MAIN_CHECKOUT_AUDIT_MAX_ENTRIES);
      mainCheckoutBeforeSnapshots.delete(jobId);
      if (mainCheckoutAuditFile) {
        const nextData = readMainCheckoutAuditStore();
        delete nextData.before[jobId];
        nextData.results[jobId] = {
          at: new Date().toISOString(),
          touched,
          ...(weakTouched.length ? { weak: weakTouched } : {}),
        };
        const now = Date.now();
        for (const sig of newKeys) nextData.reportedChanges[sig] = now;
        writeMainCheckoutAuditStore(nextData);
      }
      if (touched.length || weakTouched.length) {
        const owner = value.context?.owner ?? exec?.agent?.id ?? null;
        const intentId = canonicalIntentId(value.context?.routing?.intent_id ?? value.context?.intent_id)
          ?? (owner ? intentStore.resolveJobIntentId(owner, value, { aliases }) : null);
        if (touched.length) {
          mergeHealthStore.recordMainCheckoutTouched?.(owner, jobId, intentId, touched);
        }
        if (weakTouched.length) {
          mergeHealthStore.recordMainCheckoutInfo?.(owner, jobId, intentId, weakTouched);
        }
      }
      return entry;
    })().finally(() => {
      pendingMainCheckoutAudits.delete(jobId);
    });
    pendingMainCheckoutAudits.set(jobId, run);
    return run;
  }
  const dagStore = cfg.dagDispatch.enabled
    ? createDagStore({ directory: stateDirectory, aliases, logger: ctx.logger, isDisposed: () => disposed })
    : null;
  // 进程内互斥表（lockKey -> in-flight Promise）：防止同一目的并发派出多张自动解冲突写单，
  // 并将 onAutoResolveJobFailed 纳入同一临界区避免迟到失败事件与重试派单竞态。
  const inFlightAutoResolves = new Map();
  const dispatchingAutoResolveJobs = new Set();
  const NON_WORKING_INTENT_STATES = new Set(['done', 'ready_to_merge', 'dropped']);
  // 安全检查（旧 conv/<tag> 分支未完时不强切按目的走）：
  // 1. 首次创建目的分支 intent/<conv>/<I> 时，ensureIntentBranch（worktree.mjs）在无未合并前置依赖时
  //    直接从 baseBranch（如 main）拉出，而不是从 conv/<tag> 头拉出；
  // 2. acquireJobWorktree 随后以 baseCommit = ensured.head（即 main）建单工作区，且 useIntentBranch 跳过 conv_wt，
  //    新单工作区完全看不到 conv/<tag> 上尚未合并回主线的提交；
  // 3. 虽然 auditIntentCommits 只审 main..intent/<conv>/<I> 不会直接因 conv 提交 fail-closed，
  //    但 conv/<tag> 与 intent/<conv>/<I> 从同一旧 main 分叉推进，新单缺失前序未合并改动且后续与 conv 并回主线会产生冲突
  //    （旧 conv 保留槽位亦拒绝被带 intent_id 的写入单复用）。
  // 判定“旧分支未完”覆盖两类情形：
  //   (a) 该 conv/<tag> 上仍有旧路径（intent_branch 为空）且处于 BLOCKING_SLOT_STATUSES 的独立槽位；
  //   (b) conv/<tag> 存在且领先 base_branch（ahead > 0），或 git 查询失败/输出异常（保守放行）。
  // 仓库归属取所有命中路径（entry.path、entry.repo、per-job 槽位 findSlotByPath、以及 repoFor 选仓结果）的并集，
  // 不做互斥短路，避免多仓会话或保留槽位 _j/<n> 目录被漏检。
  const pendingLegacyConvCache = new Map();
  const rawPendingLegacyTtl = Number(config?.pendingLegacyConvCacheTtlMs);
  const PENDING_LEGACY_CONV_CACHE_TTL_MS = Number.isFinite(rawPendingLegacyTtl) && rawPendingLegacyTtl > 0
    ? rawPendingLegacyTtl
    : 60_000;
  const pendingLegacyConvKey = (repo, branch) => (repo && branch ? `${pathKey(repo)}::${branch}` : '');
  const recordPendingLegacyConv = (repo, branch, pending, reason = '') => {
    const key = pendingLegacyConvKey(repo, branch);
    if (!key) return;
    pendingLegacyConvCache.set(key, { repo, branch, pending: Boolean(pending), reason, checkedAt: Date.now() });
  };
  const getCachedPendingLegacyConvs = (owner, now = Date.now()) => {
    if (!owner || !worktreesFile) return [];
    const opened = openWorktrees(owner);
    const out = [];
    for (const { entry } of opened) {
      if (!entry?.repo || !entry?.branch) continue;
      const key = pendingLegacyConvKey(entry.repo, entry.branch);
      const rec = pendingLegacyConvCache.get(key);
      if (rec) {
        if (PENDING_LEGACY_CONV_CACHE_TTL_MS > 0 && (now - (Number(rec.checkedAt) || 0)) > PENDING_LEGACY_CONV_CACHE_TTL_MS) {
          pendingLegacyConvCache.delete(key);
          continue;
        }
        out.push({
          repo: entry.repo,
          branch: entry.branch,
          pending: Boolean(rec.pending),
          reason: rec.reason,
          checkedAt: rec.checkedAt,
        });
      }
    }
    return out;
  };
  const findPendingLegacyConvs = async (owner, { cwd, scope, signal, entries = null } = {}) => {
    if (!owner || !worktreesFile) return [];
    const opened = Array.isArray(entries) ? entries.filter((item) => item?.entry) : openWorktrees(owner);
    if (!opened.length) return [];
    const scoped = Array.isArray(scope)
      ? scope.filter((p) => typeof p === 'string' && /^(?:[A-Za-z]:[\\/]|\/)/.test(p))
      : [];
    const paths = [cwd, ...scoped].filter((p) => typeof p === 'string' && p.trim());
    let targets = [];
    if (paths.length) {
      const targetMap = new Map();
      const addTarget = (item) => {
        if (item?.key && !targetMap.has(item.key)) targetMap.set(item.key, item);
      };
      for (const p of paths) {
        const slot = jobWorktreesFile ? findSlotByPath(p) : null;
        if (slot) {
          for (const item of opened) {
            if ((slot.conv_branch && item.entry?.branch === slot.conv_branch) ||
                (slot.repo && item.entry?.repo && sameRealPath(item.entry.repo, slot.repo))) {
              addTarget(item);
            }
          }
        }
        for (const item of opened) {
          if (item.entry?.path && withinReal(p, item.entry.path)) addTarget(item);
          if (item.entry?.repo && withinReal(p, item.entry.repo)) addTarget(item);
        }
      }
      if (cfg.worktree.repos.length) {
        const pickedRepo = repoFor(cfg.worktree.repos, paths);
        if (pickedRepo) {
          for (const item of opened) {
            if (item.entry?.repo && sameRealPath(item.entry.repo, pickedRepo)) addTarget(item);
          }
        }
      }
      targets = [...targetMap.values()];
    } else {
      targets = opened;
    }
    const pending = [];
    for (const { entry } of targets) {
      if (!entry?.repo || !entry?.branch) continue;
      if (jobWorktreesFile) {
        const hasBlockingLegacySlot = repoJobSlots(entry.repo).some((s) =>
          s.conv_branch === entry.branch &&
          !s.intent_branch &&
          BLOCKING_SLOT_STATUSES.has(s.status),
        );
        if (hasBlockingLegacySlot) {
          recordPendingLegacyConv(entry.repo, entry.branch, true, 'legacy_slot');
          pending.push({ entry, reason: 'legacy_slot' });
          continue;
        }
      }
      const refRes = await gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${entry.branch}`], { timeout: 5_000, signal });
      if (signal?.aborted) signal.throwIfAborted();
      if (refRes.code === 1 && !refRes.spawnError) {
        recordPendingLegacyConv(entry.repo, entry.branch, false, 'no_branch');
        continue;
      }
      if (refRes.code !== 0) {
        pending.push({ entry, reason: 'git_error' });
        continue;
      }
      const baseRef = entry.base_branch ? `refs/heads/${entry.base_branch}` : 'HEAD';
      const aheadRes = await gitRun(entry.repo, ['rev-list', '--count', `${baseRef}..refs/heads/${entry.branch}`], { timeout: 5_000, signal });
      if (signal?.aborted) signal.throwIfAborted();
      if (aheadRes.code !== 0) {
        pending.push({ entry, reason: 'git_error' });
        continue;
      }
      const rawAhead = aheadRes.stdout.trim();
      if (!/^\d+$/.test(rawAhead)) {
        pending.push({ entry, reason: 'git_error' });
        continue;
      }
      if (Number(rawAhead) > 0) {
        recordPendingLegacyConv(entry.repo, entry.branch, true, 'ahead');
        pending.push({ entry, reason: 'ahead' });
      } else {
        recordPendingLegacyConv(entry.repo, entry.branch, false, 'clean');
      }
    }
    return pending;
  };
  const resolveDispatchIntentId = async ({ owner, intentId, write, tool = 'codex_run', parent, signal, exec, cwd, scope, guard } = {}) => {
    if (intentId !== undefined && (typeof intentId !== 'string' || !intentId.trim())) {
      throw new Error(`${tool}: intent_id 必须是有效的目的编号（如 I1）。`);
    }
    if (!owner || !stateDirectory) {
      if (intentId === undefined) return undefined;
      const cid = canonicalIntentId(intentId);
      if (!cid) throw new Error(`${tool}: intent_id 无效（应为 I1、I2 等）。`);
      return cid;
    }
    const resolved = intentStore.resolve(owner, { aliases });
    const active = resolved.intents.filter((i) => i.lifecycle === 'active');
    const requireExecutableIntent = target => {
      if (isInheritedHistoryIntent(target)) {
        throw new Error(`${tool}: 目的 ${target.id}（${target.tag}）是继承的已完成或作废历史，请先用 codex_intent(action="append") 补充用户原话再重开。`);
      }
    };
    const formatIntents = (list) => list.map((i) => `${i.id}（${i.tag}${i.state_label ? ` · ${i.state_label}` : ''}）`).join('、') || '无';
    if (intentId !== undefined) {
      const cid = canonicalIntentId(intentId);
      const target = cid ? resolved.intents.find((i) => i.id === cid) : null;
      if (!target) {
        throw new Error(
          `${tool}: 目的 ${intentId} 不存在。当前未作废目的：${formatIntents(active)}。` +
          (active.length === 0 ? '请先调用 codex_intent(action="open") 新开目的，再传返回的 intent_id。' : ''),
        );
      }
      requireExecutableIntent(target);
      if (target.lifecycle === 'dropped') {
        throw new Error(`${tool}: 目的 ${target.id}（${target.tag}）已作废，不能向其派单。当前未作废目的：${formatIntents(active)}。`);
      }
      if (write === true) {
        const pendingConvs = await findPendingLegacyConvs(owner, { cwd, scope, signal });
        for (const { entry, reason } of pendingConvs) {
          if (reason !== 'ahead' && reason !== 'legacy_slot') continue;
          const expectedIntentBranch = intentBranchName(entry.branch, target.id);
          let intentBranchExists = false;
          if (expectedIntentBranch) {
            const iRef = await gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${expectedIntentBranch}`], { timeout: 5_000, signal });
            if (signal?.aborted) signal.throwIfAborted();
            intentBranchExists = iRef.code === 0;
          }
          if (!intentBranchExists) {
            throw new Error(
              `${tool}: 本对话旧分支 ${entry.branch} 还有未合并改动，目的分支从主线起会看不到它们；` +
              '先让旧单结案合并（codex_review、codex_continue 不受影响），或者这张单不带 intent_id 继续在旧分支上做。',
            );
          }
        }
      }
      return target.id;
    }
    if (parent) {
      const inherited = intentStore.resolveJobIntentId(owner, parent, { aliases });
      if (inherited) {
        requireExecutableIntent(resolved.intents.find(i => i.id === inherited));
        return inherited;
      }
    }
    if (write === true) {
      const pendingConvs = await findPendingLegacyConvs(owner, { cwd, scope, signal });
      if (pendingConvs.length > 0) {
        if (guard && typeof guard === 'object') guard.legacyConvBypass = true;
        return undefined;
      }
    }
    if (active.length === 0) {
      if (write !== true || directMode(owner)) return undefined;
      const utterances = await readSessionUtterances({
        exec,
        ctx,
        sessionId: owner,
        autoMessage: cfg.autoResume?.message,
      }).catch(() => []);
      if (!utterances.length) {
        if (guard && typeof guard === 'object') guard.noHumanUtterances = true;
        return undefined;
      }
      const recent = utterances.slice(-3);
      const recentLines = recent.map((item) => {
        const excerpt = Array.from(String(item.text ?? '')).slice(0, 60).join('');
        return `- ${item.u}：${excerpt}`;
      }).join('\n');
      throw new Error(
        `${tool}: 本对话还没有目的。先调用 codex_intent(action="open")，` +
        'source_utterance 选明确说出这次要做什么的那条用户原话（不一定是最新一条，“继续”“全部搞定”这类确认语不要选），' +
        'quote 从原话逐字摘录，再把返回的 intent_id 传给这次派单。\n' +
        `最近 ${recent.length} 条用户原话（前 60 字，逐字截取）：\n${recentLines}`,
      );
    }

    const snapshot = await buildSessionIntents({
      sessionId: owner,
      stateDirectory,
      intentStore,
      mergeHealthStore,
      autoResolveStore,
      aliases,
      ctx,
      conductor,
      activeGeminiWrites: [...activeGeminiWrites.values()],
      pendingLegacyConvs: getCachedPendingLegacyConvs(owner),
      signal,
    });
    const stateById = new Map((snapshot?.intents ?? []).map((item) => [item.id, item]));
    const activeWithState = active.map((i) => {
      const s = stateById.get(i.id);
      return {
        ...i,
        state: s?.state ?? 'queued',
        state_label: s?.state_label ?? '',
      };
    });
    const working = activeWithState.filter((i) => !NON_WORKING_INTENT_STATES.has(i.state));

    if (working.length === 1) return working[0].id;
    if (write === true) {
      if (working.length === 0) {
        if (activeWithState.length === 1) {
          const only = activeWithState[0];
          const num = only.id.replace(/^I/i, '');
          throw new Error(
            `${tool}: 当前唯一目的 ${only.id}（${only.tag}）已处于「${only.state_label || only.state}」状态，拒绝自动挂到已完成或待合并的目的上。` +
            `用户提的新需求请先调用 codex_intent(action="open") 新开目的；只有用户原话明确说是目的 ${num} 的补充时，才显式传 intent_id="${only.id}"。`,
          );
        }
        throw new Error(
          `${tool}: 本会话当前没有处于未完成工作状态的目的（已有目的：${formatIntents(activeWithState)}），写入单不能自动归属。` +
          '用户提的新需求请先调用 codex_intent(action="open") 新开目的；只有用户原话明确说是某个目的 N 的补充时，才显式传 intent_id="I<N>"。',
        );
      }
      throw new Error(`${tool}: 本会话当前有 ${working.length} 个未完成的工作中目的，写入单必须传 intent_id 指定归属目的：${formatIntents(working)}。`);
    }
    return undefined;
  };
  const owns = (id, owner) => Boolean(id && owner) && aliases.owners(id).includes(owner);
  const isExecutionOwner = (owner, agent) => Boolean(owner && agent?.id)
    && agent.id === (lastSuccessor(aliases, owner) ?? owner);
  async function resolveExecutionOwner(owner, candidate) {
    if (isExecutionOwner(owner, candidate)) return candidate;
    const target = lastSuccessor(aliases, owner) ?? owner;
    const live = ctx.get?.('agents')?.get?.(target);
    if (isExecutionOwner(owner, live)) return live;
    try {
      const resolved = await ctx.get?.('sessionController')?.resolveAgent?.(target);
      if (isExecutionOwner(owner, resolved?.agent)) return resolved.agent;
    } catch (error) {
      ctx.logger?.warn?.(`[codex-conductor] 无法解析任务属主 ${target}：${errorText(error)}`);
    }
    return undefined;
  }
  // 直接执行模式：用户在会话里用 /conductor direct on 打开后，该会话不受护栏、不注入规划要求，由 DeepSeek 自己动手。
  // 记在状态目录里，重启后保持；交接出的继任会话沿用前任的设置。
  const directFile = stateDirectory && path.join(stateDirectory, 'direct-sessions.json');
  let directSessions = new Set();
  let directReadError;
  const readDirectSessions = () => {
    if (!directFile) return { sessions: [...directSessions] };
    try {
      const value = JSON.parse(readFileSync(directFile, 'utf8'));
      if (!Array.isArray(value.sessions) || !value.sessions.every(id => typeof id === 'string')) {
        throw new Error('direct-sessions.json: invalid sessions');
      }
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return { sessions: [] };
      throw error;
    }
  };
  const directMode = (id) => {
    if (!id) return false;
    try {
      directSessions = new Set(readDirectSessions().sessions);
      directReadError = undefined;
    } catch (error) {
      const message = `${error.code ?? error.name}: ${errorText(error)}`;
      if (message !== directReadError) {
        directReadError = message;
        ctx.logger?.warn?.(`[codex-conductor] 无法读取 direct-sessions.json，沿用上次成功读取的模式（首次失败保持护栏开启）：${message}`);
      }
    }
    return aliases.owners(id).some(owner => directSessions.has(owner));
  };
  const withStateLock = (file, update) => {
    let lock;
    const lockFile = file && `${file}.lock`;
    if (lockFile) {
      const deadline = Date.now() + 1000;
      let reclaimed = false;
      for (;;) {
        try { lock = openSync(lockFile, 'wx'); break; }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (!reclaimed) {
            try {
              if (Date.now() - fs.statSync(lockFile).mtimeMs > 30_000) {
                fs.unlinkSync(lockFile);
                reclaimed = true;
                continue;
              }
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
          if (Date.now() >= deadline) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
    }
    try { return update(); } finally {
      if (lock !== undefined) { closeSync(lock); fs.unlinkSync(lockFile); }
    }
  };
  const setDirectMode = (id, on) => withStateLock(directFile, () => {
    const value = readDirectSessions();
    const next = new Set(value.sessions);
    for (const owner of aliases.owners(id)) next.delete(owner);
    if (on) next.add(id);
    if (directFile) writeJsonAtomic(directFile, { ...value, sessions: [...next] });
    directSessions = next;
  });
  const admitAgyAsk = agent => {
    const subagents = ctx.get?.('subagents');
    const root = subagents ? subagents.rootOf(agent).id : agent?.session?.header?.origin === 'subagent' ? null : agent?.id;
    if (!root || !stateDirectory) throw new Error('无法确定根对话或状态目录');
    const file = path.join(stateDirectory, 'agy-ask.json');
    return withStateLock(file, () => {
      let calls = [];
      try { calls = JSON.parse(readFileSync(file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!Array.isArray(calls) || !calls.every(call => typeof call?.root === 'string' && call.root && Number.isSafeInteger(call.at) && call.at > 0)) {
        throw new Error('agy-ask.json 格式错误');
      }
      const now = Date.now();
      const recent = calls.filter(call => call.at > now - 3_600_000);
      const mine = recent.filter(call => call.root === root);
      if (mine.length >= cfg.agyAskPerHour) {
        const minutes = Math.ceil((mine.at(-cfg.agyAskPerHour).at + 3_600_000 - now) / 60_000);
        return `本小时 agy_ask 次数已用完，${minutes} 分钟后恢复。长任务请用 codex_run 派单。`;
      }
      recent.push({ root, at: now });
      writeJsonAtomic(file, recent);
    });
  };
  // 中途切换时只换系统提示词不够：长对话里规划端会照着前面的做法继续。切换后的下一条用户消息附一条说明，只附一次。
  // shortcut: 待附的说明只记在内存里，切换后、下一条消息前重载插件就不附了（系统提示词仍按新模式），需要时再存进 direct-sessions.json。
  const modeNotices = new Map();
  const MODE_NOTICE = {
    on: '[codex-conductor] 用户刚把本会话切到直接执行模式：从现在起你可以直接用自己的工具读写文件、运行命令完成任务，不必再派给 Codex / Gemini；' +
      '前面对话里“只做规划、执行交给 Codex”的做法不再适用。用户明确要求派活时仍可派。',
    off: '[codex-conductor] 用户刚把本会话切回规划模式：从现在起你只做规划，执行交给 Codex / Gemini；你自己写文件、运行命令的工具会被护栏拒绝，' +
      '前面对话里自己动手的做法不再适用。',
  };
  const DIRECT_SECTION = '## 本会话为直接执行模式（用户设定）\n用户已在本会话打开直接执行：用你自己的工具读写文件、运行命令完成任务，不必派给 Codex / Gemini；' +
    '用户明确要求派活时仍可派。用户输入 /conductor off 后恢复只做规划。';
  const history = createHistoryTracker({ directory: stateDirectory,
    threshold: () => cfg.handoverSuggestMessages ?? 0, contextThreshold: () => cfg.handoverContextTokens ?? 0 });
  const automaticJobAllowed = (agent, job) => history.allowsAutomatic(agent,
    dispatchTimes.get(job?.job_id) ?? (Number.isFinite(job?.started_at) ? job.started_at * 1000 : undefined));
  const backgroundStartedAt = (agent, job) => {
    const runner = job?.kind === 'codex' && /^Codex ([^\s·]+)/.exec(job.label ?? '')?.[1];
    // A reattached monitor is new, but its runner was dispatched at the original registration.
    const registered = runner && agent.session?.log?.find(event => event.type === 'job/registered' &&
      event.data?.kind === 'codex' && event.data.owner === agent.id &&
      /^Codex ([^\s·]+)/.exec(event.data.label ?? '')?.[1] === runner);
    return dispatchTimes.get(runner) ?? (registered ? registered.time : job?.startedAt);
  };
  const noticeAllowed = (agent, message) => {
    if (history.observe(agent)?.lastUserStopAt === undefined) return true;
    const id = /^background job (\S+)(?:\s|$)/.exec(messageText({ data: message }))?.[1];
    let job;
    try { job = id && ctx.get?.('jobs')?.list?.(agent.id)?.find(job => job.id === id && job.owner === agent.id); }
    catch (error) { ctx.logger?.warn?.(`[codex-conductor] 无法对应任务通知，按停止前任务暂存：${error.message}`); }
    return history.allowsAutomatic(agent, backgroundStartedAt(agent, job));
  };
  const parkedFile = stateDirectory && path.join(stateDirectory, 'parked-reviews.json');
  const parkedEvaluations = hostParkedReviews.get(parkedFile) ?? new Map();
  if (parkedFile) hostParkedReviews.set(parkedFile, parkedEvaluations);
  const parkedWarning = (error) => { ctx.logger?.warn?.(`[codex-conductor] 挂起复核处理失败：${errorText(error)}`); };
  const readParkedReviews = () => {
    try {
      if (parkedFile) {
        const entries = JSON.parse(readFileSync(parkedFile, 'utf8'));
        if (!Array.isArray(entries)) throw new Error('parked-reviews.json 格式无效');
        return entries;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') { parkedWarning(error); return null; }
    }
    return [];
  };
  const parkedFor = (owner) => (readParkedReviews() ?? []).filter(entry => !owner || owns(owner, entry.owner));
  const parkedGoalRefusal = (owner) => {
    if (!owner) return '';
    if (readParkedReviews() === null) return 'update_goal: 会话目标暂不能标记完成：挂起复核记录（parked-reviews.json）读不出来，稍后重试；一直读不出来请操作员检查该文件。';
    const entry = parkedFor(owner)[0] ?? [...parkedEvaluations.values()].find(e => e.pending && owns(owner, e.owner));
    return entry ? `update_goal: 会话目标暂不能标记完成。${entry.job_id} 有挂起复核，等待核验 ${entry.verification_id} 的复核处理结束。` : '';
  };
  const ledgerFile = stateDirectory && path.join(stateDirectory, 'accepted-open.json');
  const decisionsFile = stateDirectory && path.join(stateDirectory, 'owner-decisions.json');
  function readOwnerDecisions() {
    try {
      if (decisionsFile) {
        const { decisions } = JSON.parse(readFileSync(decisionsFile, 'utf8'));
        if (!Array.isArray(decisions)) throw new Error('格式无效');
        return decisions;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return [];
  }
  function recordOwnerDecision(session, job_id, { parent_job_id, resolves: blocker_ids, decided_at: at }) {
    try {
      const decisions = readOwnerDecisions();
      if (decisions.some(entry => entry.job_id === job_id)) return;
      if (decisionsFile) writeJsonAtomic(decisionsFile, { decisions: [...decisions, { session, job_id, parent_job_id, blocker_ids, at }].slice(-500) });
      countCloseout(session, 'owner_decisions_by_planner', blocker_ids.length);
    } catch (error) {
      ctx.logger?.warn?.(`[codex-conductor] 代所有者决定台账保存失败：${error.message}`);
    }
  }
  function sessionOwnerDecisions(owner) {
    try {
      const scope = aliases.owners(owner);
      return readOwnerDecisions().filter(entry => scope.includes(entry.session));
    } catch (error) {
      ctx.logger?.warn?.(`[codex-conductor] 代所有者决定台账不可读：${error.message}`);
      return null;
    }
  }
  const ownerDecisionLine = decisions => decisions
    ? `代所有者决定 ${decisions.reduce((n, entry) => n + entry.blocker_ids.length, 0)} 项（任务 ${ledgerJobIds(decisions).join('、') || '无'}）`
    : '代所有者决定台账不可读';
  const unreadableLedgerLine = '未完成项台账不可读';
  const readLedger = () => {
    try {
      if (ledgerFile) {
        const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
        if (!Array.isArray(ledger?.items) || !Array.isArray(ledger.completions) ||
            (ledger.cleared !== undefined && !Array.isArray(ledger.cleared))) throw new Error('格式无效');
        ledger.items = ledger.items.map(({ text_hash, applied_checks, ...item }) => item);
        return ledger;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        ctx.logger?.warn?.(`[codex-conductor] ${unreadableLedgerLine}：${error.message}`);
        return null;
      }
    }
    return { since: acceptOpenFrom, items: [], completions: [] };
  };
  const saveLedger = (ledger) => {
    // 未完成项不按条数截断：只有复核或核验能让它离开台账。复核时间只为挡住迟到的旧回执：留最近 2000 个任务，仍有条目的任务一律保留。
    const { items } = ledger;
    const keep = new Set([...items, ...(ledger.historical ?? [])].map(item => item.job_id));
    const times = Object.entries(ledger.review_times ?? {}).sort((a, b) => a[1] - b[1]);
    const review_times = Object.fromEntries(times.filter(([id], i) => keep.has(id) || i >= times.length - 2000));
    if (ledgerFile) writeJsonAtomic(ledgerFile, { ...ledger, items, completions: ledger.completions.slice(-500), review_times });
  };
  const parentOf = (job) => job?.parent_job_id ?? job?.context?.continuation?.parent_job_id ?? job?.context?.routing?.parent_job_id;
  const ledgerJobIds = (items) => [...new Set(items.map(item => item.job_id))];
  const ownerKeys = item => (item.blocker_ids?.length ? item.blocker_ids : ['']).map(id => JSON.stringify([item.unit, id]));
  const itemId = ({ job_id, key, at }) => JSON.stringify([job_id, key, at]);
  const laterRoundHint = (items) => {
    const marked = items.filter(item => item.later_met_by);
    const rounds = [...new Set(marked.map(item => item.later_met_by))];
    return marked.length ? `其中 ${marked.length} 项后续轮次已报告满足（${marked.map(item =>
      `${item.job_id}#${item.index}←${item.later_met_by}`).join('、')}）：记 ${rounds.join('、')} 的结案复核时把这些条目记 met 即可销项，` +
      `或用 codex_review 重记 ${ledgerJobIds(marked).join('、')}。` : '';
  };
  const ledgerLine = (ledger, showCleared = false) => {
    if (!ledger) return unreadableLedgerLine;
    const { items, completions, cleared, historical = [] } = ledger;
    return [`未完成但接受的条目（本会话含前任）：${items.length} 项（任务 ${ledgerJobIds(items).join('、') || '无'}）；` +
      `以未完成项完成目标 ${completions.length} 次（最近 ${completions.at(-1)?.open_count ?? 0} 项）`,
      `待所有者决定 ${items.filter(item => item.needs_owner).length} 项`, laterRoundHint(items),
      ...items.flatMap(item => {
        const label = `${item.job_id}#${item.index ?? `row${item.row}`}`;
        if (item.needs_owner) return [`${label} 待所有者决定（${item.needs_owner}，${item.asked ? '已问' : '未问'}）`];
        return item.blocker_kinds?.some(kind => kind === 'user_input' || kind === 'task_conflict') ? [`${label} 可由规划端决定后继续`] : [];
      }),
      ...(showCleared ? cleared.map(item => `${item.job_id}#${item.index} cleared by later round ${item.cleared_by}`) : []),
      ...historical.map(item => `${item.job_id}#${item.key} 历史证据不可补回（${item.historical_gap}）：${item.reason}`),
    ].filter(Boolean).join('\n');
  };

  function requireJobStatus(job, id) {
    if (job?.job_id !== id || unknownState(job) || !job.context?.owner) {
      throw new Error(`${id}：${errorText(job?.error ?? job?.error_kind ?? '任务状态不可用')}`);
    }
    return job;
  }

  async function laterRoundItems(round, items, status) {
    const acceptance = round.context?.acceptance;
    const report = round.structured ?? round.report;
    if (!parentOf(round) || round.context?.verification_of || !Array.isArray(acceptance) || !validReport(report)) return [];
    const owner = round.context.owner;
    const owners = aliases.owners(lastSuccessor(aliases, owner) ?? owner);
    const met = new Set();
    for (const { index } of items) {
      const text = acceptance[index - 1];
      if (Number.isInteger(index) && typeof text === 'string' &&
          acceptance.indexOf(text) === index - 1 && acceptance.lastIndexOf(text) === index - 1 &&
          reportRowOf(acceptance, report.criteria, index)?.status === 'met') met.add(index);
    }
    const candidates = items.filter(item => item.job_id !== round.job_id && met.has(item.index) && owners.includes(item.session));
    if (!candidates.length) return [];
    const matches = [];
    const seen = new Set([round.job_id]);
    for (let id = parentOf(round), hops = 0; id && hops < 10; hops++) {
      if (seen.has(id)) throw new Error(`${id}：父任务链形成循环`);
      const lookup = status(id);
      if (!lookup) break;
      const parent = requireJobStatus(await lookup, id);
      seen.add(id);
      const previous = parent.context.acceptance;
      if (owners.includes(parent.context.owner) && Array.isArray(previous) && previous.length === acceptance.length) {
        matches.push(...candidates.filter(({ job_id, index }) => {
          const text = acceptance[index - 1];
          return job_id === id && previous.indexOf(text) === index - 1 && previous.lastIndexOf(text) === index - 1;
        }));
      }
      id = parentOf(parent);
    }
    return matches;
  }

  async function ownerUnit(source, owner, signal) {
    let root = source;
    const status = jobStatusLookup(signal, 10);
    try {
      for (let hop = 0; hop < 10 && parentOf(root); hop++) {
        const parent = parentOf(root);
        const lookup = status(parent);
        if (!lookup) break;
        const job = await lookup;
        if (unknownState(job) || !owns(owner, job.context?.owner)) break;
        root = job;
      }
    } catch { signal?.throwIfAborted(); }
    return root.thread_id ? `thread:${root.thread_id}` : `job:${root.job_id}`;
  }

  function recordAcceptedOpen(source, acceptedOpen, at, owner, unit, historyOnly = false) {
    if (!ledgerFile || (!unit && !acceptedOpen.some(item => item.historical_gap) && beforeCutoff(source, acceptOpenFrom))) return {};
    const warning = '本次复核已写入，未能更新未完成项台账。';
    try {
      const ledger = readLedger();
      if (!ledger) return { ledgerWarning: warning };
      const jobId = source.job_id;
      const reviewTimes = ledger.review_times ?? {};
      if (reviewTimes[jobId] > at || ledger.items.some(item => item.job_id === jobId && item.at > at)) return {};
      const session = source.context.owner;
      const blockers = source.structured?.blockers;
      const blocker_kinds = Array.isArray(blockers) ? [...new Set(blockers.map(blocker => blocker?.kind).filter(Boolean))] : [];
      const blocker_ids = ownerBlockerIds(blockers);
      const previous = ledger.items.filter(item => item.needs_owner && owns(owner, item.session));
      const seen = new Set(previous.flatMap(ownerKeys));
      const asked = new Set(previous.filter(item => item.asked).flatMap(ownerKeys));
      const historical = acceptedOpen.filter(item => item.historical_gap).map(item => ({ session, job_id: jobId, ...item, at }));
      const fresh = acceptedOpen.filter(item => !item.historical_gap && (item.owner_only || !beforeCutoff(source, acceptOpenFrom)));
      const items = fresh.map(({ owner_only, ...entry }) => {
        const item = { session, job_id: jobId, ...entry, blocker_kinds, at };
        if (owner_only) Object.assign(item, { needs_owner: owner_only, unit, blocker_ids, asked: ownerKeys({ unit, blocker_ids }).every(key => asked.has(key)) });
        return item;
      });
      const newOwnerItems = items.filter(item => item.needs_owner && !previous.some(old => old.job_id === jobId && old.key === item.key));
      const askOwner = items.some(item => item.needs_owner && ownerKeys(item).some(key => !seen.has(key)));
      const remaining = ledger.items.filter(item => item.job_id !== jobId ||
        (historyOnly && !historical.some(entry => entry.key === item.key)));
      // 即使没有未完成项，也保留这次复核时间，防止迟到的旧回执恢复旧条目。
      saveLedger({ ...ledger, review_times: { ...reviewTimes, [jobId]: at }, items: [...remaining, ...items],
        ...(historical.length || ledger.historical ? { historical: [
          ...(ledger.historical ?? []).filter(item => !historical.some(entry => entry.job_id === item.job_id && entry.key === item.key)),
          ...historical,
        ] } : {}) });
      if (newOwnerItems.length) countCloseout(owner, 'needs_owner_open', newOwnerItems.length);
      return { askOwner: askOwner
        ? `任务 ${jobId} 有事项须由所有者决定${blocker_ids.length ? `（阻塞 ${blocker_ids.join('、')}）` : ''}。` +
          `用 ask_user_question 提问，intent 设为 owner_only，问题文字以 [owner_only] ${jobId} 开头。` : '' };
    } catch (error) {
      ctx.logger?.warn?.(`[codex-conductor] ${warning} ${errorText(error)}`);
      return { ledgerWarning: warning };
    }
  }

  function observeOwnerQuestion(exec) {
    const args = goalArguments(exec.arguments);
    const questions = Array.isArray(args?.questions) ? args.questions : [args];
    const marked = questions.filter(q => typeof q?.question === 'string' &&
      (q.intent === 'owner_only' || q.question.startsWith('[owner_only]')));
    if (!marked.length) return;
    try {
      const ledger = readLedger();
      const ownedItems = ledger?.items.filter(item => item.needs_owner && owns(exec.agent?.id, item.session)) ?? [];
      const pending = ownedItems.filter(item => !item.asked);
      const units = new Set(pending.map(item => item.unit));
      const asked = new Set();
      for (const { question } of marked) {
        const words = new Set(question.match(/[A-Za-z0-9_-]+/g));
        const named = ownedItems.filter(item => words.has(item.job_id));
        const items = named.length ? named : units.size === 1 ? pending : [];
        for (const key of items.flatMap(ownerKeys)) asked.add(key);
      }
      const items = pending.filter(item => ownerKeys(item).every(key => asked.has(key)));
      if (items.length) {
        for (const item of items) item.asked = true;
        saveLedger(ledger);
      }
    } catch (error) {
      ctx.logger?.warn?.(`[codex-conductor] 向所有者提问的状态保存失败：${error.message}`);
    }
  }

  async function clearLaterRoundItems(source, verification, owner, signal) {
    if (!ledgerFile || !parentOf(source)) return;
    try {
      const { time: at, criteria } = verification;
      const met = new Set((criteria ?? []).filter(item => item.status === 'met').map(item => item.index));
      if (!met.size) return;
      const initial = readLedger();
      if (!initial || initial.review_times?.[source.job_id] > at) return;
      const candidates = initial.items.filter(item => item.at < at && met.has(item.index));
      const matches = await laterRoundItems(source, candidates, jobStatusLookup(signal));
      if (!matches.length) return;
      const matched = new Set(matches.map(itemId));
      // 状态查询期间的重审可能已替换原条目或写入更新的后续轮次复核。
      const ledger = readLedger();
      if (!ledger || ledger.review_times?.[source.job_id] > at) return;
      const cleared = ledger.items.filter(item => matched.has(itemId(item)));
      if (!cleared.length) return;
      saveLedger({ ...ledger, items: ledger.items.filter(item => !matched.has(itemId(item))),
        cleared: [...(ledger.cleared ?? []), ...cleared.map(item =>
          ({ ...item, cleared_by: source.job_id, cleared_at: at }))].slice(-500) });
      countCloseout(owner, 'ledger_cleared_by_later_round', cleared.length);
    } catch (error) {
      ctx.logger?.warn?.(`[codex-conductor] 未能按后续轮次 ${source.job_id} 销项：${errorText(error)}`);
    }
  }

  async function acceptedOpenLedger(owner, signal) {
    const scope = aliases.owners(owner);
    const laterMet = new Map();
    const view = ({ since, items, completions, cleared = [], historical }) => ({ since,
      items: items.filter(item => scope.includes(item.session)).map(item => {
        const later = laterMet.get(itemId(item));
        return later ? { ...item, later_met_by: later } : item;
      }),
      completions: completions.filter(entry => scope.includes(entry.session)),
      cleared: cleared.filter(item => scope.includes(item.session)),
      ...(historical ? { historical: historical.filter(item => scope.includes(item.session)) } : {}) });
    const initial = readLedger();
    if (!initial) return null;
    const snapshot = initial.items.filter(item => scope.includes(item.session));
    if (!snapshot.length) return view(initial);
    const byJob = new Map(ledgerJobIds(snapshot).map(id => [id, []]));
    for (const item of snapshot) byJob.get(item.job_id).push(item);
    const resolved = new Set();
    try {
      const jobs = new Map();
      for (let offset = 0; offset !== null;) {
        const page = await conductor.list({ owner, also_owners: scope.slice(1), limit: HISTORY_PAGE, offset }, signal);
        if (page.error_kind || !Array.isArray(page.jobs)) throw new Error(errorText(page.error ?? page.error_kind ?? '任务列表不可用'));
        for (const job of page.jobs) jobs.set(job.job_id, job);
        offset = page.next_offset ?? null;
      }
      const status = jobStatusLookup(signal);
      for (const job of jobs.values()) {
        const target = job.context?.verification_of;
        if (!target || job.execution_status !== 'completed') continue;
        const candidates = (byJob.get(target) ?? []).filter(item => job.finished_at > item.at && !resolved.has(itemId(item)));
        if (!candidates.length) continue;
        const full = await status(job.job_id);
        const acceptance = full.context?.acceptance;
        if (full.error_kind || !Array.isArray(acceptance) || !validReport(full.structured)) continue;
        const met = new Set(acceptance.flatMap((text, i) => {
          const key = verificationItemKey(text);
          return key && reportRowOf(acceptance, full.structured.criteria, i + 1)?.status === 'met' ? [key] : [];
        }));
        for (const item of candidates) if (met.has(item.key)) resolved.add(itemId(item));
      }
      const open = snapshot.filter(item => item.index && !resolved.has(itemId(item)));
      // 后续轮次提示每次读取最多查十个任务状态，父链与候选轮次共用额度。
      const laterStatus = jobStatusLookup(signal, 10);
      for (const job of jobs.values()) {
        if (!open.length || job.execution_status !== 'completed' || job.context?.verification_of || !parentOf(job)) continue;
        const lookup = laterStatus(job.job_id);
        if (!lookup) break;
        try {
          const full = requireJobStatus(await lookup, job.job_id);
          if ((full.execution_status ?? full.status) !== 'completed' || !scope.includes(full.context.owner)) continue;
          for (const item of await laterRoundItems(full, open, laterStatus)) {
            const key = itemId(item);
            if (!laterMet.has(key)) laterMet.set(key, job.job_id);
          }
        } catch (error) {
          signal?.throwIfAborted();
          ctx.logger?.warn?.(`[codex-conductor] 未能核对后续轮次 ${job.job_id}：${errorText(error)}`);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      ctx.logger?.warn?.(`[codex-conductor] 未能回查已接受的未完成项：${errorText(error)}`);
    }
    // runner 查询期间可能有新的复核，只移除刚才核实的那一条记录。
    const ledger = readLedger();
    if (!ledger) return null;
    const items = ledger.items.filter(item => !resolved.has(itemId(item)));
    const next = { ...ledger, items };
    if (items.length !== ledger.items.length) {
      try { saveLedger(next); }
      catch (error) { ctx.logger?.warn?.(`[codex-conductor] 未能保存销项后的未完成项台账：${errorText(error)}`); }
    }
    return view(next);
  }
  const autoAnswer = registerAutoAnswer({ ctx, settings: cfg.autoAnswer, directory: stateDirectory,
    allowed: (agent, askedAt) => history.allowsAutomatic(agent, askedAt) });
  // 工作区（侧栏分组）、目标和会话都是可选的宿主服务，取不到时相应步骤降级。
  const workspaces = () => ctx.get?.('workspaceRegistry');
  const autoHandover = createAutoHandover({ directory: stateDirectory, settings: () => cfg.autoHandover, aliases, logger: ctx.logger,
    allowed: (agent) => !history.observe(agent)?.userStopped,
    goals: () => ctx.get?.('goals'), agentOf: (id) => ctx.get?.('agents')?.get?.(id), workspaces,
    runningJobs: async (owner) => {
      const page = await conductor.list({ owner, also_owners: aliases.predecessors(owner), status: 'running', limit: 1 });
      if (!Number.isSafeInteger(page?.total)) throw new Error(errorText(page?.error ?? page?.error_kind ?? '任务列表不可用'));
      return page.total;
    } });
  // 旧统计只读保留；新增计数写入事件，codex_runtime 读取时汇总，避免跨宿主读改写丢更新。
  const predispatchEventsFile = stateDirectory && path.join(stateDirectory, 'predispatch-events.jsonl');
  const updateCloseout = (owner, increments, repeatJobId, events = [], details = {}) => {
    if (!predispatchEventsFile) return;
    const rows = events.length ? events.map(event => ({ ...event, increments: { [PREDISPATCH_COUNTERS[event.rule]]: 1 } }))
      : [{ at: new Date().toISOString(), session_id: owner ?? null, increments, ...details,
        ...(repeatJobId ? { repeat_job_id: repeatJobId } : {}) }];
    mkdirSync(path.dirname(predispatchEventsFile), { recursive: true });
    const fd = fs.openSync(predispatchEventsFile, 'a');
    try {
      for (const row of rows) {
        // 前置换行与整条记录同一次写入；另一宿主留下半行时也不会粘住本条。
        const bytes = Buffer.from('\n' + JSON.stringify(row) + '\n');
        if (fs.writeSync(fd, bytes) !== bytes.length) throw new Error('统计事件追加不完整');
      }
    } finally { fs.closeSync(fd); }
  };
  const countCloseout = (owner, kind, amount = 1, repeatJobId, details) => {
    try { updateCloseout(owner, { [kind]: amount }, repeatJobId, [], details); }
    catch (error) { ctx.logger?.warn?.(`[codex-conductor] 统计写入失败：${errorText(error)}`); }
  };
  const recordPredispatchHits = (owner, hits, input, tool) => {
    if (!predispatchEventsFile || !hits.length) return;
    const events = hits.map(hit => {
      // 保留字段内行号；素材标签携带路径，日志只保留 sources[n]。
      const field = hit.field?.replace(/(sources\[\d+\]).*/, '$1') ?? null;
      let raw = input;
      for (const part of field?.match(/[^.[\]]+/g) ?? []) raw = raw?.[part];
      if (field?.startsWith('sources[')) raw = raw?.content ?? raw;
      const source = typeof raw === 'string' ? raw : hit.excerpt;
      const line = Number.isInteger(hit.line) ? hit.line : null;
      return { at: new Date().toISOString(), session_id: owner ?? null,
        rule: hit.rule, subrule: hit.subrule ?? null,
        severity: ['M1', 'M2', 'M3'].includes(hit.rule) && cfg.taskBriefGuard === 'warn' ? 'warn' : hit.severity ?? 'block', tool,
        field, task_line: field === 'task' ? line : null, field_line: line,
        job_id: null, excerpt: predispatchExcerpt(hit, source, cfg.redactLiterals) };
    });
    updateCloseout(owner, {}, undefined, events);
  };
  // 新派活的验收标准条数：超过 acceptanceWarnAbove 时提醒一句（不拦截），并累计到 acceptance-stats.json 供日后对比。
  const acceptanceStatsFile = stateDirectory && path.join(stateDirectory, 'acceptance-stats.json');
  const acceptanceHint = (args) => {
    if (args?.resume || !Array.isArray(args?.acceptance)) return '';
    const items = args.acceptance.length;
    const limit = cfg.acceptanceWarnAbove ?? 0;
    const over = limit > 0 && items > limit;
    if (acceptanceStatsFile) try {
      let stats;
      try { stats = JSON.parse(readFileSync(acceptanceStatsFile, 'utf8')); } catch {}
      if (!stats || typeof stats !== 'object') stats = { since: new Date().toISOString(), dispatches: 0, items: 0, over: 0 };
      Object.assign(stats, { dispatches: stats.dispatches + 1, items: stats.items + items, over: stats.over + (over ? 1 : 0),
        threshold: limit, updatedAt: new Date().toISOString() });
      mkdirSync(path.dirname(acceptanceStatsFile), { recursive: true });
      writeJsonAtomic(acceptanceStatsFile, stats);
    } catch {}
    return over ? `[验收条数] 这单带了 ${items} 条验收标准（提醒阈值 ${limit}）。下次先按共同前置拆单，只留本轮可取证的必验结果；` +
      '偏好写进 task 正文。' : '';
  };
  // 超过阈值时给规划端一行提示，每个回合最多一次；规划端自己不发起交接。
  const hintedTurns = new Map();
  const handoverHint = (agent) => {
    const value = history.observe(agent);
    if (!value?.suggest) return '';
    const log = agent.session.log;
    let turn;
    for (let i = log.length - 1; i >= Math.max(0, log.length - 200) && turn === undefined; i--) turn = log[i]?.data?.turn;
    if (hintedTurns.get(agent.id) === turn) return '';
    if (hintedTurns.size > 500) hintedTurns.clear();
    hintedTurns.set(agent.id, turn);
    const why = value.contextFull ? `最近 20 次请求的上下文都在 ${value.floor} token 以上（阈值 ${value.contextThreshold}），压缩已降不下来`
      : `已有 ${value.messages} 条消息，超过 ${value.threshold} 条`;
    return `[建议交接] 本会话${why}，每一步都会变慢。请在给用户的汇报里说一句：` +
      '操作员可以把本会话交接到新会话继续。你不要自己发起交接。';
  };
  const restrictedReads = exec => cfg.plannerReads === 'products' && inWorkspace(sessionCwd(exec), cfg.roots) && !directMode(exec?.agent?.id);
  const rememberJob = (value, owner = value.context?.owner) => {
    if (!owner || !value.job_id) return;
    if (productJobs.size >= 10_000) productJobs.delete(productJobs.keys().next().value);
    productJobs.set(value.job_id, owner);
  };
  const rememberProducts = (value, owner = value.context?.owner) => {
    if (cfg.plannerReads === 'products') rememberJob(value, owner);
    if (cfg.plannerReads === 'products' && owner && !unknownState(value) && ['completed', 'failed', 'cancelled'].includes(value.status) &&
        (!value.context?.owner || owns(owner, value.context.owner))) productReads.add(owner, productPaths(value));
  };
  const checkJobOwner = (value, exec, tool) => {
    // 任务号不存在（多半是写错或编的）要直说，否则模型会把它当成暂时的归属问题反复重试。
    if (value.error_kind === 'unknown_job') throw new Error(`${tool}: 没有任务号 ${value.job_id}；本会话的任务见 codex_jobs。`);
    if (!unknownState(value)) rememberJob(value);
    if (!owns(exec?.agent?.id, value.context?.owner ?? productJobs.get(value.job_id)) || unknownState(value)) {
      throw new Error(`${tool}: 暂时无法确认任务属于本会话，不能读取它的产物；请用 codex_jobs 查本会话的任务。`);
    }
    rememberProducts(value, exec.agent.id);
  };
  async function ensureOwnJob(jobId, exec, tool) {
    if (!restrictedReads(exec) || owns(exec?.agent?.id, productJobs.get(jobId))) return;
    if (productJobs.has(jobId)) throw new Error(`${tool}: 任务不属于本会话，不能读取它的产物；请用 codex_jobs 查本会话的任务。`);
    const source = await conductor.waitJob(jobId, 0, exec?.signal);
    checkJobOwner(source, exec, tool);
    return source;
  }
  if (plannerFile && !existsSync(plannerFile)) try {
    mkdirSync(path.dirname(plannerFile), { recursive: true });
    writeFileSync(plannerFile, PLANNER_TEMPLATE);
  } catch {}
  // 给 Codex 的固定要求：每次派单时现读，改完下一单就生效
  cfg.executorPromptFile ||= plannerFile ? path.join(path.dirname(plannerFile), 'executor-prompt.md') : '';
  if (cfg.executorPromptFile && !existsSync(cfg.executorPromptFile)) try {
    mkdirSync(path.dirname(cfg.executorPromptFile), { recursive: true });
    writeFileSync(cfg.executorPromptFile, EXECUTOR_TEMPLATE);
  } catch {}
  // 面板里的 Gemini 写作记录：gemini_write 没有 runner 任务，单独留最近 200 条
  const geminiHistoryFile = stateDirectory ? path.join(stateDirectory, 'gemini-history.jsonl') : '';
  const recordGemini = (value, session) => {
    if (!geminiHistoryFile) return;
    try {
      const lines = existsSync(geminiHistoryFile) ? readFileSync(geminiHistoryFile, 'utf8').split('\n').filter(Boolean) : [];
      lines.push(JSON.stringify({ at: new Date().toISOString(), session: session ?? null, output: value.output ?? null, status: value.status,
        ...(value.background ? { id: value.id, background: true } : {}),
        ...(value.intent_id ? { intent_id: value.intent_id } : {}),
        chars: value.chars ?? value.before_rollback?.chars ?? null, attempts: value.attempts ?? null,
        usage: value.usage ?? null, attempt_usage: value.attempt_usage ?? [],
        error: typeof value.error === 'string' ? value.error.slice(0, 300) : null,
        draft_path: value.draft_path ?? null, duration_s: value.duration_s ?? null }));
      mkdirSync(path.dirname(geminiHistoryFile), { recursive: true });
      writeFileSync(geminiHistoryFile, `${lines.slice(-200).join('\n')}\n`);
    } catch {}
  };
  // 经 ctx.get 取服务（没列进 inject 时 ctx.systemPrompt 取不到），登记随插件卸载自动撤销。
  // 同名段已登记（新旧实例同时在）会抛错，这时只放弃注入，不连累其余功能；
  // 组装出错会让所有请求失败，所以 text 里不抛错（plannerPrompt 读不了就返回空）
  let plannerInjected = false;
  if (plannerFile) try {
    const enginePrompt = !cfg.gemini || cfg.lockEngine ? '' : plannerPrompt(fileURLToPath(new URL('./engine-prompt.md', import.meta.url)));
    // 每次组装都写实际生效的默认引擎（含 Codex 额度用完后的改派），不只给一般建议。
    const engineGuide = () => !cfg.gemini ? '' : cfg.lockEngine ? `- ${engineGuidance(cfg)}` : `- ${defaultEngineLine(cfg, codexQuota)}\n${enginePrompt}`;
    // 组装时 context.scope 就是当前会话的 agent；直接执行的会话不注入规划要求，改为说明当前模式。
    ctx.get?.('systemPrompt')?.section({ name: 'codex-conductor:planner', order: 10100, interpolate: false,
      text: (context) => {
        try { if (directMode(context?.scope?.id)) return DIRECT_SECTION; } catch {}
        const log = context?.scope?.session?.log;
        const writing = !Array.isArray(log) || !/代码|单元测试|编译|部署|调试|重构|修复|code review|debug|refactor|deploy/i.test(lastUserText(log)) || log.some(event =>
          (event.type === 'tool/call' && event.data?.name === 'gemini_write') ||
          (event.type === 'user/message' && /教程|课程|文档|写作|笔记|文章|章节|正文|教材|大纲|手册|指南|说明|撰写|稿件|gemini_write|readme|\.md\b|tutorial|documentation|course|chapter|obsidian/i.test(messageText(event))));
        return [PLANNER_WORKFLOW, plannerSection([engineGuide(), plannerPrompt(plannerFile, { writing })].filter(Boolean).join('\n\n')),
          cfg.verifyPaused && PAUSED_GUIDANCE].filter(Boolean).join('\n\n');
      } });
    plannerInjected = Boolean(ctx.get?.('systemPrompt'));
  } catch (error) {
    ctx.logger?.warn?.(`[codex-conductor] 规划要求没能注入系统提示词：${errorText(error)}`);
  }
  try {
    ctx.get?.('commands')?.register({ name: 'conductor',
      description: 'Codex 指挥：/conductor on 让本会话的 DeepSeek 自己动手，/conductor off 恢复只做规划，/conductor status 查看',
      input: { hint: 'on|off|status' },
      handler: (invocation) => {
        const id = invocation?.agent?.id ? String(invocation.agent.id) : '';
        // 手机输入常被自动纠错改词（2026-11-22 用户两次打成 diret on），只认开关词，其余词（direct 或拼错的）都忽略。
        const words = String(invocation?.rawInput ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
        const value = words.map(word => ({ on: 'on', off: 'off', status: 'status', 开: 'on', 开启: 'on', 打开: 'on',
          关: 'off', 关闭: 'off', 状态: 'status' })[word]).find(Boolean) ?? (words.every(word => word === 'direct') ? 'status' : undefined);
        if (!value) {
          return { kind: 'success', text: '用法：/conductor on 本会话由 DeepSeek 自己动手；/conductor off 恢复只做规划；/conductor status 查看当前模式。中间写不写 direct 都可以。' };
        }
        if (!id) return { kind: 'error', text: '无法识别当前会话，请在会话里使用 /conductor。' };
        if (value !== 'status') {
          const before = directMode(id);
          try { setDirectMode(id, value === 'on'); } catch (error) { return { kind: 'error', text: `没能保存设置，模式未改：${errorText(error)}` }; }
          if (directMode(id) !== before) modeNotices.set(id, value);
        }
        return { kind: 'success', text: directMode(id)
          ? '本会话现在是「直接执行」模式：DeepSeek 可以自己读写文件、运行命令，不再注入“只做规划”的要求，派 Codex / Gemini 的工具照样能用。从下一条消息起生效；/conductor off 恢复只做规划。'
          : '本会话现在是「规划」模式：DeepSeek 只做规划，执行交给 Codex / Gemini，护栏生效。/conductor on 切到直接执行。' };
      } });
  } catch (error) {
    ctx.logger?.warn?.(`[codex-conductor] /conductor 命令没能注册：${errorText(error)}`);
  }
  // 这个 runner 任务仍在进行的 DSH 后台任务。按 DSH 任务表查而不记在插件内存里：
  // 插件热重载后旧的后台任务和它的等待循环仍在，内存记录却清空了，会重复登记、重复送回结果
  // 省略 jobId 时查询当前 agent 的任一 Codex 任务。
  function liveBackground(jobId, exec, includeSettled = false) {
    const owner = exec?.agent?.id;
    const jobs = owner === undefined ? undefined : ctx.get?.('jobs');
    // 标签是「Codex <job_id>」或后面再跟「 · 任务摘要」
    const base = `Codex ${jobId}`;
    const owners = jobId && owner ? aliases.owners(lastSuccessor(aliases, owner) ?? owner) : [owner];
    const job = owners.flatMap(id => jobs?.list(id) ?? []).find((j) => owners.includes(j.owner) && j.kind === 'codex' &&
      (!jobId || j.label === base || j.label?.startsWith(`${base} · `)) &&
      (includeSettled || j.status === 'running' || j.status === 'stopping'));
    return job && { jobs, id: job.id, owner: job.owner };
  }

  function outputEntry(jobId, logDir) {
    const dir = (logDir || (cfg.runnerHome && `${cfg.runnerHome}/jobs/${jobId}`)).replace(/\/$/, '');
    const paths = dir ? `完整报告：${dir}/last_message.txt\n完整结果：${dir}/result.json\n`
      : '完整路径尚未确认；可用 codex_output 的 result 查看 runner 返回的 log_dir。\n';
    return `\n--- 完整结果入口 ---\nrunner job_id: ${jobId}\n${paths}` +
      `缺内容或截断时分页补读：codex_output ${JSON.stringify({ job_id: jobId, artifact: 'report', offset: 0, limit: 8000 })}；后续用 next_offset。`;
  }

  const jobService = ctx.get?.('jobs');
  const verificationState = hostVerifications.get(jobService) ?? { starts: new Map(), automatic: new Map() };
  if (jobService) hostVerifications.set(jobService, verificationState);
  const { starts: verificationStarts, automatic: autoVerifications } = verificationState;
  const verificationRetryAt = new WeakMap();
  const riskTierSkips = verificationState.riskTierSkips ??= new Map();
  const recordRiskTierSkip = (id, reason) => {
    if (!id) return Promise.resolve();
    let pending = riskTierSkips.get(id);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => conductor.recordRiskTierSkip(id, reason))
        .catch(() => undefined);
      riskTierSkips.set(id, pending);
    }
    return pending;
  };
  const dispatchTimes = verificationState.dispatchTimes ??= new Map();
  const rememberDispatch = (id, at) => {
    if (id && Number.isFinite(at)) dispatchTimes.set(id, Math.min(dispatchTimes.get(id) ?? Infinity, at));
  };
  const automaticCandidate = (job) => job.job_id && job.context?.owner && job.context.write === true &&
    !job.context.verification_of && (job.execution_status ?? job.status) === 'completed' &&
    !job.worktree_commit_error && !job.needs_manual_review &&
    (job.verification_status == null || job.verification_status === 'unreviewed') && job.report_status !== 'invalid';
  const eligibleForAutoVerification = (value) => automaticCandidate(value) && value.verification_status === 'unreviewed' &&
    !beforeCutoff(value, autoVerifyFrom) && validReport(value.report) && (flaggedCriteria(value).length || value.context.must_verify?.length) &&
    !(cfg.autoVerifySkipQuestions && awaitingAnswers(value));
  const autoVerifyWarning = (error) => ctx.logger?.warn?.(`[codex-conductor] 补派自动核验失败：${errorText(error)}`);

  async function hasLaterRound(source) {
    const id = source.job_id;
    const owner = lastSuccessor(aliases, source.context?.owner) ?? source.context?.owner;
    const list = async filters => {
      const page = await conductor.list(cfg.verificationReuse ? { owner, also_owners: aliases.predecessors(owner), ...filters } : filters);
      if (page.error_kind || !Array.isArray(page.jobs)) {
        throw new Error(`无法核对后续轮次：${errorText(page.error ?? page.error_kind ?? '任务列表不可用')}`);
      }
      return cfg.verificationReuse ? { ...page, jobs: page.jobs.filter(job => owns(owner, job.context?.owner)) } : page;
    };
    const children = await list({ parent_job: id, limit: 1 });
    if (children.jobs.some(job => job.parent_job_id === id || job.context?.continuation?.parent_job_id === id)) return true;
    if (!source.thread_id || !Number.isFinite(source.started_at)) return false;
    for (let offset = 0; offset !== null;) {
      const page = await list({ thread_id: source.thread_id, limit: 100, offset });
      if (page.jobs.some(job => !job.context?.verification_of && job.job_id !== id &&
          job.thread_id === source.thread_id && job.started_at > source.started_at)) return true;
      offset = page.next_offset ?? null;
    }
    return false;
  }

  // 热重载后，旧实例里等任务结果的循环还在。它若自己派核验或接替，就按过时的配置派单：2026-11-22 配置改回 Neon Medium 后，
  // 旧实例仍按 High 自动派了一单核验。卸载后不再自动派单，核验由新实例的补扫（加载时和各会话下一次调用工具时）接上。
  let disposed = false;
  const persistScanAbort = new AbortController();
  ctx.effect?.(() => () => { disposed = true; persistScanAbort.abort(); });
  const autoVerifyCommonBase = (value) => Boolean(value.job_id && value.context?.owner && !value.context.verification_of &&
    (value.execution_status ?? value.status) === 'completed' &&
    !value.worktree_commit_error && !value.needs_manual_review &&
    value.verification_status === 'unreviewed' && value.report_status !== 'invalid' &&
    !beforeCutoff(value, autoVerifyFrom) && validReport(value.report) &&
    !(cfg.autoVerifySkipQuestions && awaitingAnswers(value)));
  const riskTierMandatoryAutoVerify = (value) => {
    if (cfg.autoVerify.riskTier !== true || !automaticCandidate(value) || !autoVerifyCommonBase(value)) return false;
    const report = value.structured ?? value.report;
    return Boolean(
      flaggedCriteria(value).length ||
      value.context.must_verify?.length ||
      report?.blockers?.length ||
      report?.deviations?.length ||
      jobOutOfScope(value).length ||
      hasDeletedFiles(value) ||
      isBulkRewriteJob(value) ||
      isHighRiskJob(value)
    );
  };
  async function withAutoVerification(value, exec, { catchup = false } = {}) {
    if (cfg.autoVerify.mode === 'off' || disposed) return value;
    const id = value.job_id;
    const riskReason = cfg.autoVerify.riskTier === true && autoVerifyCommonBase(value) ? autoVerifyRiskSkipReason(value) : '';
    const sampledByRiskTier = Boolean(riskReason) && riskTierSampled(id, cfg.autoVerify.riskTierSample);
    if (riskReason && !sampledByRiskTier) {
      if (catchup) return value;
      const line = `风险分级跳过核验（${riskReason}）：本单为低风险且未命中抽检，无需手动补派 codex_verify，核对报告无误后直接用 codex_review ${id} 结案。`;
      await recordRiskTierSkip(id, riskReason);
      const skipReceipt = {
        auto_verify: { skipped: riskReason, risk_tier: 'low', risk_tier_skipped: true },
        line,
        stripProductsVerifyNudge: true,
      };
      if (!autoVerifications.has(id)) autoVerifications.set(id, Promise.resolve(skipReceipt));
      const baseNext = stripProductsVerifyNudge(value.next);
      return { ...value, auto_verify: skipReceipt.auto_verify,
        next: [baseNext, line].filter(Boolean).join('\n') };
    }
    if (!sampledByRiskTier && !eligibleForAutoVerification(value) && !riskTierMandatoryAutoVerify(value)) return value;
    if (!flaggedCriteria(value).length && await verifiedUnchangedParent(value, exec?.signal)) return value;
    const owner = lastSuccessor(aliases, value.context.owner) ?? value.context.owner;
    const ownerAgent = exec?.agent?.id === owner ? exec.agent : ctx.get?.('agents')?.get?.(owner);
    // Catch-up cannot infer a stop boundary from an unloaded owner's ID alone.
    if (!Array.isArray(ownerAgent?.session?.log) || !automaticJobAllowed(ownerAgent, value)) return value;
    let pending = autoVerifications.get(id);
    if (catchup && pending) {
      const receipt = await pending;
      if (receipt?.auto_verify.job_id || receipt?.auto_verify?.risk_tier_skipped ||
          verificationRetryAt.get(receipt) > Date.now() || autoVerifications.get(id) !== pending) return value;
      // 满额或启动失败的回执可在下次扫描时重试。
      pending = undefined;
    }
    if (!pending) {
      pending = (async () => {
        const originalOwner = value.context.owner;
        let owner = lastSuccessor(aliases, originalOwner) ?? originalOwner;
        const skipped = (reason, key = 'skipped') => {
          countCloseout(owner, 'auto_verify_skipped');
          if (catchup) autoVerifyWarning(`${id}：${errorText(reason)}`);
          return { auto_verify: { [key]: reason }, line: `插件未自动派出对 ${id} 的核验：${errorText(reason)}。之后可用 codex_verify ${id}。` };
        };
        try {
          if (cfg.verificationReuse && withoutVerificationProduct(value)) {
            const reason = `任务 ${id} 受阻，未记录改动或可核验结果。先解除阻塞。`;
            return { auto_verify: { skipped: reason }, line: reason };
          }
          if (await hasLaterRound(value)) {
            return catchup ? undefined : skipped('已有后续轮次');
          }
          // 派单前再查一次最新状态，避免复用过时的终态快照给已人工复核的原单重复派核验。
          const current = await conductor.waitJob(id, 0);
          if (unknownState(current)) return skipped(current.error ?? current.error_kind ?? current.status, 'error');
          const refreshed = withReport(current);
          const refreshedSampled = cfg.autoVerify.riskTier === true && autoVerifyCommonBase(refreshed) &&
            Boolean(autoVerifyRiskSkipReason(refreshed)) && riskTierSampled(id, cfg.autoVerify.riskTierSample);
          if (!refreshedSampled && !eligibleForAutoVerification(refreshed) && !riskTierMandatoryAutoVerify(refreshed)) return;
          if (cfg.verificationReuse && withoutVerificationProduct(current)) {
            const reason = `任务 ${id} 受阻，未记录改动或可核验结果。先解除阻塞。`;
            return { auto_verify: { skipped: reason }, line: reason };
          }
          owner = lastSuccessor(aliases, current.context.owner) ?? current.context.owner;
          const agent = exec?.agent?.id === owner ? exec.agent : ctx.get?.('agents')?.get?.(owner);
          if (!Array.isArray(agent?.session?.log) || !automaticJobAllowed(agent, current)) return;
          const verifyMeta = { otherRunningExec: false, riskTierSampled: refreshedSampled };
          const result = await verifyTool.execute({ job_id: id, wait_seconds: 0 }, { agent, [automaticVerification]: current, [verifyMetaSymbol]: verifyMeta });
          if (result.existing_verification) return catchup ? undefined : skipped(`已存在核验 ${result.job_id}（${result.status}）`);
          if (!result.job_id || unknownState(result)) return skipped(result.error ?? result.error_kind ?? result.status, 'error');
          countCloseout(owner, 'auto_verify_started');
          if (catchup) countCloseout(owner, 'auto_verify_catchup');
          const prepend = result.status === 'running' && !verifyMeta.otherRunningExec;
          const report = current.structured ?? current.report;
          const { deviations } = reviewTargets({ ...current, structured: report,
            out_of_scope: current.out_of_scope ?? outOfScope(current, current.cwd, current.scope_paths) });
          const canReviewNow = !mustVerifyCriteria(current).length && !flaggedCriteria(current).length &&
            !report?.blockers?.length && (!deviations.length || cfg.plannerAnswers ||
              confirmedDeviations(deviations, decisionsFor(agent?.session?.log ?? [], current, owner)));
          const samplePrefix = refreshedSampled ? '风险分级抽检：本单照常核验。' : '';
          const autoLine = `${samplePrefix}插件已自动派出对 ${id} 的只读核验 ${result.job_id}` + (result.status === 'running'
            ? `，正在跑。如果有写入不重叠的下一单或独立任务，立刻用 codex_run（wait_seconds: 0）派出（有依赖就填 builds_on，收尾护栏照常核对），不必等核验` +
              (canReviewNow ? `；也可以现在就记 codex_review ${id}。` : `；核验结束后再按结论记 codex_review ${id}。`)
            : `，状态 ${result.status}；核验结束后按结论记 codex_review ${id}。`);
          const line = prepend ? `${verifyContinueHint(result.job_id)}\n${autoLine}` : autoLine;
          return { auto_verify: { job_id: result.job_id, status: result.status, ...(refreshedSampled ? { risk_tier_sampled: true } : {}) }, line, prepend };
        } catch (error) {
          const receipt = skipped(errorText(error));
          if (error?.retryAt > Date.now()) verificationRetryAt.set(receipt, error.retryAt);
          return receipt;
        }
      })();
      autoVerifications.set(id, pending);
    }
    const receipt = await pending;
    if (!receipt) {
      if (autoVerifications.get(id) === pending) autoVerifications.delete(id);
      return value;
    }
    let baseNext = value.next;
    if (receipt.prepend && receipt.auto_verify?.job_id && typeof baseNext === 'string') {
      const waitText = waitForJob(receipt.auto_verify.job_id);
      if (baseNext.includes(waitText)) baseNext = baseNext.replace(waitText, '');
    }
    const nextParts = receipt.prepend ? [receipt.line, baseNext] : [baseNext, receipt.line];
    return { ...value, auto_verify: receipt.auto_verify, next: nextParts.filter(Boolean).join('\n') };
  }

  const completionLedgerItems = (jobId, owner) => {
    const scope = aliases.owners(owner);
    return scope.length ? (readLedger()?.items ?? []).filter(item =>
      item.index && item.job_id !== jobId && scope.includes(item.session)) : [];
  };

  async function laterRoundNotices(value, exec, items) {
    if (value.context?.write !== true || (value.execution_status ?? value.status) !== 'completed' ||
        !parentOf(value) || !owns(exec?.agent?.id, value.context.owner)) return [];
    const id = value.job_id;
    try {
      const matches = await laterRoundItems(value, items ?? completionLedgerItems(id, exec.agent.id), jobStatusLookup(exec?.signal));
      return ledgerJobIds(matches).map(parent => {
        const indices = matches.filter(item => item.job_id === parent).map(item => item.index).sort((a, b) => a - b);
        return `${id} 报告了 ${parent} 第 ${indices.join('、')} 条已满足（${parent} 的这些条目仍记为未完成）；` +
          `记 ${id} 的结案复核时把它们记 met 即可同时销掉 ${parent} 的未完成项。`;
      });
    } catch (error) {
      ctx.logger?.warn?.(`[codex-conductor] 未能核对后续轮次 ${id} 的完成提示：${errorText(error)}`);
      return [];
    }
  }

  async function observeParkedReview(value) {
    const { job_id: verificationId } = value;
    // 核验记录已清理或损坏时也按已结束处理，挂起条目不会一直卡住。
    if (!['unknown_job', 'invalid_record'].includes(value.error_kind) && cancelUnconfirmed(value)) return;
    const prior = parkedEvaluations.get(verificationId);
    if (prior?.pending) return prior.result;
    const entry = readParkedReviews()?.find(e => e.verification_id === verificationId);
    if (!entry) return prior?.result;
    const evaluation = { job_id: entry.job_id, verification_id: verificationId, owner: entry.owner, pending: true };
    evaluation.result = evaluateParkedReview(entry).catch(parkedWarning).then(receipt => {
      evaluation.pending = false;
      if (!receipt) parkedEvaluations.delete(verificationId);
      return receipt;
    });
    parkedEvaluations.set(verificationId, evaluation);
    return evaluation.result;
  }

  const recentRejections = new Map();
  async function evaluateParkedReview(entry) {
    const { job_id, owner: storedOwner, verification_id, review, park_support, at } = entry;
    const successor = () => lastSuccessor(aliases, storedOwner) ?? storedOwner;
    let prepared;
    const outcome = (outcome, line) => ({ parked_review: { job_id, outcome }, line: `${job_id} 的挂起复核${line}` });
    let source = await conductor.waitJob(job_id, 0);
    // runner 读不到 reviews.json 时 verification_status 为 invalid：暂时状态，留到下次再判。
    const unavailable = value => (value.error_kind !== 'unknown_job' && unknownState(value)) || value.verification_status === 'invalid';
    if (unavailable(source)) return;
    let owner = successor();
    let owned = source.error_kind !== 'unknown_job' && owns(owner, source.context?.owner);
    if (owned && !(source.verification?.time > at)) {
      const supports = await criterionSupport(source, owner, undefined, true, true);
      const openSupport = { ...supports.openSupport };
      for (const [key, kinds] of Object.entries(park_support)) openSupport[key] = [...new Set([...kinds, ...(openSupport[key] ?? [])])];
      prepared = prepareReview(review, { ...source, verifyPaused: cfg.verifyPaused,
        evidenceLevel: evidenceLevel(source), openLevel: openEvidenceLevel(source), ...supports, openSupport });
      const ownerProblem = await ownerReviewProblem(source, prepared, owner);
      if (ownerProblem) prepared.problems = [ownerProblem];
      // 依据查询期间可能已有人工复核。读到确定状态之后再认领。
      source = await conductor.waitJob(job_id, 0);
      if (unavailable(source)) return;
      owner = successor();
      owned = source.error_kind !== 'unknown_job' && owns(owner, source.context?.owner);
    }

    // 准备好结论后同步认领。核验期间重提时改为评估新条目。
    const entries = readParkedReviews();
    const current = entries?.find(e => e.job_id === job_id && e.verification_id === verification_id);
    if (!current) return;
    if (JSON.stringify(current) !== JSON.stringify(entry)) return evaluateParkedReview(current);
    writeJsonAtomic(parkedFile, entries.filter(e => e !== current));
    if (owned && source.verification?.time > at) return outcome('superseded', '已有更新的复核，已跳过。');
    if (owned && !prepared.problems.length) {
      countCloseout(owner, 'parked_ready');
      return outcome('ready', `按核验结论可以通过，原样提交即可：${JSON.stringify({ job_id, ...prepared.review })}`);
    }
    countCloseout(owner, 'parked_rejected');
    const reason = source.error_kind === 'unknown_job' ? '原任务已清理或不存在。'
      : owned ? reviewRejection(job_id, source, prepared, { owner, recent: recentRejections }) : '无法确认原任务归属。';
    return outcome('rejected', `按核验结论不能通过：${reason}`);
  }

  async function scanParkedReviews(owner, signal) {
    const entries = (readParkedReviews() ?? []).filter(e => !parkedEvaluations.get(e.verification_id)?.pending);
    const pending = [...parkedEvaluations.values()].filter(e => e.pending && (!owner || owns(owner, e.owner)));
    await Promise.all([...pending.map(e => e.result), ...entries.map(async ({ verification_id }) => {
      const value = await conductor.waitJob(verification_id, 0, signal);
      await observeParkedReview(value);
    })]);
  }

  // shortcut: 只记在内存里，重载插件即解除；重载后第一单 Codex 失败会重新记上。
  let codexQuota = 0;
  // shortcut: 去重随插件实例保存在内存；重载后允许再给一次模板。
  const reviewSkeletons = new Map();
  async function withReviewSkeleton(value, source = value, exec, original) {
    const verification = source.context?.verification_of ? source : undefined;
    let availability = '';
    let sample;
    let canAcceptDeviations = true;
    if (verification) {
      const owner = exec?.agent?.id;
      // 挂起复核的回执已附按最新依据评估的原单模板，保留它的单行可提交格式。
      if (verification.status !== 'completed' || verification.report_status !== 'valid' ||
          value.parked_review || !owns(owner, verification.context.owner)) return value;
      let supports, undecided;
      const log = exec.agent.session?.log ?? [];
      try {
        source = original ?? await conductor.waitJob(verification.context.verification_of, 0, exec?.signal);
        if (!source || unknownState(source) || !owns(owner, source.context?.owner) ||
            CLOSED.includes(source.verification_status)) return value;
        source = withReport(source);
        [supports, sample, undecided] = await Promise.all([
          criterionSupport({ ...source, structured: source.report }, owner, exec?.signal, false),
          sampleNotMet(source, owner, exec?.signal),
          cfg.ownerDecisions === 'planner' ? undecidedOwnerBlockers(source, owner, exec?.signal, source.report?.blockers) : [],
        ]);
        exec?.signal?.throwIfAborted();
      } catch (error) {
        exec?.signal?.throwIfAborted();
        ctx.logger?.warn?.(`[codex-conductor] 原单验收说明未生成：${errorText(error)}`);
        return value;
      }
      const required = mustVerifyCriteria(source);
      const decisions = decisionsFor(log, source, owner);
      const missing = required.filter(({ key }) => !supports.support?.[key]?.includes('must_verify'));
      const reasons = [
        ...missing
          .map(({ index }) => `验收第 ${index} 条（must_verify）缺少独立实测依据`),
        ...(evidenceLevel(source) === 'independent' ? flaggedCriteria(source).filter(({ key }) => !supports.support?.[key]?.length && decisions.get(key) !== 'met')
          .map(({ index, row, status }) => `原${row ? `报告第 ${row} 行` : `验收第 ${index} 条`}标 ${status}，记 met 缺少独立依据`) : []),
        ...(sample ? [`核验 ${sample.job_id} 的抽查结论一行（第 ${sample.row} 条）判 not_met，须处理 sample:${sample.job_id}`] : []),
      ];
      const { deviations } = reviewTargets({ ...source, structured: source.report ?? source.structured });
      const confirmed = cfg.plannerAnswers || [...decisions.values()].includes('open');
      const needsConfirmation = !cfg.plannerAnswers && !confirmedDeviations(deviations, decisions);
      canAcceptDeviations = !needsConfirmation && (confirmed || cfg.ownerDecisions !== 'owner');
      const statuses = [!reasons.length && !needsConfirmation && 'verified', 'needs_changes',
        canAcceptDeviations && 'accepted_deviations'].filter(Boolean).join('、');
      const measured = required.filter(item => !missing.includes(item));
      availability = `原任务 ${source.job_id} · 核验 ${verification.job_id} · 当前可用 status：${statuses}。` +
        (reasons.length ? `\n不能记 verified：${reasons.join('；')}。` : '') +
        (needsConfirmation ? `\n偏差 ${deviations.map(d => `${d.kind}#${d.index}`).join('、')} 待原会话用户确认后才能结案。` : '') +
        (!needsConfirmation && !canAcceptDeviations ? '\n未满足项需原会话用户在作业结束后确认后才能记 accepted_deviations。' : '') +
        (measured.length ? `\n已匹配独立实测依据：原验收第 ${measured.map(({ index }) => index).join('、')} 条。` : '') +
        (undecided.length ? `\n待决定的阻塞：${undecided.join('、')}。如需接受未满足项，先按常设授权对原单用 codex_continue 提交 answers 或 resolution；` +
          '不可逆数据变更、对外动作、花钱、账号凭据及扩大安全边界留给所有者。' : '');
    }
    const report = source.report ?? source.structured;
    if (!['completed', 'failed'].includes(source.status) || !source.job_id || source.context?.verification_of ||
        CLOSED.includes(source.verification_status)) return value;
    if (!verification && (source.status !== 'completed' || source.verification_status === 'needs_changes' || !validReport(report))) return value;
    if (!verification && !report.deviations?.length && !source.out_of_scope?.length && !source.context?.must_verify?.length &&
        !flaggedCriteria(source).length && !report.unresolved?.length && !report.blockers?.length) return value;
    const skeleton = JSON.stringify(reviewSkeleton(source.job_id, { ...source, structured: report }));
    const signature = createHash('sha256').update(skeleton)
      .update(verification ? JSON.stringify([availability, verification.report ?? verification.structured]) : '').digest('hex');
    const withoutProduct = cfg.verificationReuse && withoutVerificationProduct(source);
    const advice = reviewSkeletons.get(source.job_id) === signature
      ? `任务 ${source.job_id} 的验收结构未变，可沿用之前的 reviewSkeleton 模板。`
      : '--- 验收说明 ---\n' +
        (withoutProduct ? `${NO_PRODUCT_CLOSEOUT}\n` :
          (cfg.verifyPaused ? `${VERIFY_PAUSED}。按执行报告填写下方 codex_review，未完成项照实记录。` :
            verification ? '按核验依据填写下方 codex_review，替换占位。' :
            '核验后填写 reviewSkeleton：status 选 verified、needs_changes 或 accepted_deviations；逐条填写结论和 evidence，替换所有 <待填>。') +
          (!verification || canAcceptDeviations ? '保留 not_met/blocked 且接受未满足时，在该条加 accepted 原因；' : '') +
          '记 needs_changes 时可删去 accepted_deviations 和 notes 里的标记行。' +
          (sample ? `若确认抽查误判且要记 verified，在 notes 补「sample:${sample.job_id}: <待填误判依据>」；否则按实际差距记录。` : '') +
          '插件不代填结论或证据。\n') +
        `codex_review ${skeleton}`;
    setBoundedMap(reviewSkeletons, source.job_id, signature, 64);
    if (typeof value.rendered !== 'string') return { ...value,
      next: (verification ? [availability, advice, value.next] : [value.next, advice]).filter(Boolean).join('\n') };
    if (!verification) return { ...value, rendered: `${value.rendered}\n${advice}` };
    const marker = '\n--- 下一步 ---\n';
    const at = value.rendered.lastIndexOf(marker);
    const first = `${availability}\n${advice}`;
    return { ...value, rendered: at < 0 ? [value.rendered, '--- 下一步 ---', first].join('\n')
      : `${value.rendered.slice(0, at + marker.length)}${first}\n${value.rendered.slice(at + marker.length)}` };
  }
  async function withCompletionNotices(value, exec, { allowFallback = true, reviewSource } = {}) {
    if (!value.context?.verification_of) value = await withReviewSkeleton(value, value, exec);
    // 只认配置的那个模型通道报的额度：单次指定的其他通道用完，不该停掉所有 Codex。
    if (value.status === 'failed' && jobEngine(value) === 'codex' &&
        (!cfg.model || !value.task_options?.model || value.task_options.model === cfg.model)) {
      codexQuota = Math.max(codexQuota, codexQuotaUntil(value.error, value.finished_at));
    }
    const terminal = ['completed', 'failed', 'cancelled'].includes(value.status) && !unknownState(value);
    const mainAudit = terminal ? await auditMainCheckoutForJob(value, exec).catch(() => null) : null;
    const settled = terminal ? await settleJobWorktree(value, exec, { deliveredInReceipt: true }).catch(error => ({ line: `per-job worktree 并回出错：${errorText(error)}` })) : undefined;
    const blockLine = terminal && repeatBlockLine(value.repeat_guard?.blocks);
    const standingLine = terminal && repeatStandingLine(value.repeat_guard?.standing);
    const owner = value.context?.owner ?? exec?.agent?.id;
    if (blockLine && owner && value.job_id) countCloseout(owner, 'repeat_blocked', 1, value.job_id);
    // 核验判了 not_met：列出建立在被核验任务之上的流水线下游。
    const notMet = terminal && cfg.closeoutGuard !== false && value.context?.verification_of && owns(exec?.agent?.id, value.context.owner) &&
      (value.report ?? value.structured)?.criteria?.some(item => item?.status === 'not_met');
    const [result, notices, parked, fallback, downstream, idleLine] = await Promise.all([
      settled?.skipAutoVerify ? value : withAutoVerification(value, exec), laterRoundNotices(value, exec),
      value.context?.verification_of && owns(exec?.agent?.id, value.context.owner) ? observeParkedReview(value).catch(parkedWarning) : undefined,
      allowFallback ? fallbackOnFailure(value, exec) : undefined,
      notMet ? downstreamLine(exec.agent.id, value.context.verification_of, exec?.signal) : '',
      terminal ? geminiIdleSlotLine(exec?.signal) : '']);
    const next = parked && !['executor_lost', 'verification_tree_changed', 'provider_permanent'].includes(value.error_kind)
      ? [parked.line, mainAudit?.line] : [result.next, mainAudit?.line, settled?.line, parked?.line];
    const completed = mainAudit?.touched?.length || settled?.line || notices.length || parked || blockLine || standingLine || fallback || downstream ? {
      ...result,
      ...(mainAudit?.touched?.length ? { main_checkout_touched: mainAudit.touched } : {}),
      ...(parked ? { parked_review: parked.parked_review } : {}),
      ...(fallback ? { fallback: fallback.receipt } : {}),
      next: [...next, blockLine, standingLine, ...notices, fallback?.line, downstream].filter(Boolean).join('\n') } : result;
    const finalized = value.context?.verification_of ? await withReviewSkeleton(completed, value, exec, reviewSource) : completed;
    const withDag = terminal && cfg.dagDispatch.enabled
      ? await onDagJobSettled(owner, finalized, settled, exec, reviewSource).catch(error => {
        ctx.logger?.warn?.(`[codex-conductor] DAG 状态推进失败：${errorText(error)}`);
        return finalized;
      })
      : finalized;
    const { worktree_preserved_untracked: _preserved, worktree_delivery_paths: _delivery, ...receipt } = withDag;
    return withIdleSlotLine(receipt, idleLine);
  }

  // 建立在 id 之上的流水线下游（派出时 id 的核验还在跑），运行中的和已结束的都列；查不到时不提示。
  async function downstreamLine(owner, id, signal) {
    try {
      const jobs = await sessionJobs(owner, signal);
      // 按整条返工链找：对返工轮 A2 判 not_met 时，也列出建立在 A 上的下游。
      const { root, rows, concurrent } = downstreamOf(jobs, id);
      return downstreamAdvice(root, rows, concurrent, { verifyPaused: cfg.verifyPaused });
    } catch { return ''; }
  }

  const fallbacks = new Map();
  async function fallbackOnFailure(source, exec) {
    const { job_id: parent, context, task_options: options, sandbox } = source;
    if (disposed || !cfg.gemini?.command || cfg.geminiFallback === false || source.status !== 'failed' ||
        source.error_kind === 'model_refused' || source.fallback_safe !== true || jobEngine(source) !== 'codex' || !parent || !context?.owner ||
        context.fallback_of || !owns(exec?.agent?.id, context.owner) || !automaticJobAllowed(exec.agent, source)) return;
    if (cfg.lockEngine) {
      const error = '引擎已锁定，未启动自动接替任务。';
      return { receipt: { error }, line: error };
    }
    if (fallbacks.has(parent)) return fallbacks.get(parent);
    const attempt = (async () => {
      try {
        const continuation = { parent_job_id: parent, answers: context.continuation?.answers ?? [],
          resolution: context.continuation?.resolution ?? '' };
        const task = [previousRoundBrief(source), `Codex 终止类别：${source.error_kind ?? '未知'}。runner 核对没有观察到原任务写入。`,
          ...continuation.answers.map(({ id, answer }) => `已有答复 ${id}：${answer}`), continuation.resolution].filter(Boolean).join('\n\n');
        const agent = context.owner === exec.agent.id ? exec.agent : { id: context.owner };
        const srcRouting = context?.routing;
        const fallbackRouting = !context.verification_of && (srcRouting?.high_risk || srcRouting?.dag_id || srcRouting?.dag_node_id)
          ? {
            ...(srcRouting.high_risk ? { high_risk: true } : {}),
            ...(srcRouting.dag_id ? { dag_id: srcRouting.dag_id } : {}),
            ...(srcRouting.dag_node_id ? { dag_node_id: srcRouting.dag_node_id } : {}),
          }
          : undefined;
        const child = await dispatch({
          engine: 'gemini', task, cwd: source.cwd, write: context.write, acceptance: context.acceptance,
          must_verify: context.must_verify, scope: source.scope_paths ?? source.scope ?? [],
          writable_roots: options?.writable_roots ?? [], host_access: sandbox === 'danger-full-access', wait_seconds: 0,
        }, { agent }, continuation, context.task, context.verification_of, undefined, fallbackRouting, { parent: source, fallbackOf: parent, automaticSource: source });
        if (!child.job_id || unknownState(child)) throw new Error(errorText(child.error ?? child.error_kind ?? child.status));
        if (child.error_kind === 'worker_start_failed') {
          return { receipt: { job_id: child.job_id, engine: jobEngine(child), status: child.status },
            line: `${engineName(jobEngine(child))} 接替任务 ${child.job_id} 未启动：${errorText(child.error)}。可重新查询原任务触发接替。` };
        }
        if (cfg.dagDispatch.enabled && !disposed) {
          if (context.verification_of) {
            await onDagVerificationFallbackStarted(context.owner, context.verification_of, parent, child.job_id).catch(error => {
              ctx.logger?.warn?.(`[codex-conductor] DAG 记录核验接替单失败：${errorText(error)}`);
            });
          } else {
            await onDagContinuationStarted(context.owner, parent, child.job_id, child, exec).catch(error => {
              ctx.logger?.warn?.(`[codex-conductor] DAG 记录接替单失败：${errorText(error)}`);
            });
          }
        }
        return { receipt: { job_id: child.job_id, engine: jobEngine(child), status: child.status },
          line: `Codex 任务 ${parent} 因 ${source.error_kind ?? '上游失败'} 终止。已转交 ${engineName(jobEngine(child))} 任务 ${child.job_id}。${waitForJob(child.job_id)}` };
      } catch (error) {
        return { receipt: { error: errorText(error) }, line: `Gemini 接替未启动：${errorText(error)}。` };
      }
    })();
    fallbacks.set(parent, attempt);
    try { return await attempt; } finally { fallbacks.delete(parent); }
  }

  async function scanAutoVerifications(limit, owner) {
    // 从截止时间前七天起扫描，覆盖长时间排队后跨过截止时间才结束的任务。
    const filters = { ...(owner ? { owner, also_owners: aliases.predecessors(owner) } : {}),
      verification_scan: true, started_between: [autoVerifyFrom - 7 * 86_400, Date.now() / 1000 + 86_400] };
    const { complete, jobs } = await listAllRunnerJobs(filters, undefined, { limit: HISTORY_PAGE });
    if (!complete) throw new Error('任务列表不完整，本次暂缓补派核验');
    const byId = new Map(jobs.map(job => [job.job_id, job]));
    const currentOwners = new Map();
    const currentOwner = job => {
      const id = job.context?.owner;
      if (!currentOwners.has(id)) currentOwners.set(id, lastSuccessor(aliases, id) ?? id);
      return currentOwners.get(id);
    };
    const threadKey = job => cfg.verificationReuse ? JSON.stringify([currentOwner(job), job.thread_id]) : job.thread_id;
    const linked = new Set(jobs.flatMap(job => [parentOf(job), job.context?.verification_of].filter(id =>
      id && (!cfg.verificationReuse || (byId.has(id) && currentOwner(job) === currentOwner(byId.get(id)))))));
    const latestStart = new Map();
    for (const job of jobs) {
      if (job.thread_id && !job.context?.verification_of && Number.isFinite(job.started_at) &&
          job.started_at > (latestStart.get(threadKey(job)) ?? -Infinity)) latestStart.set(threadKey(job), job.started_at);
    }
    let started = 0;
    for (const job of jobs) {
      if (!automaticCandidate(job) || linked.has(job.job_id) || latestStart.get(threadKey(job)) > job.started_at ||
          (Number.isFinite(job.finished_at) && beforeCutoff(job, autoVerifyFrom))) continue;
      // 列表行不带 must_verify 和原报告，完整状态也供后续派单使用。
      const source = await conductor.waitJob(job.job_id, 0);
      if (unknownState(source)) {
        autoVerifyWarning(`${job.job_id}：${errorText(source.error ?? source.error_kind ?? source.status)}`);
        continue;
      }
      const result = await withAutoVerification(withReport(source), undefined, { catchup: true });
      if (result.auto_verify?.job_id && ++started >= limit) return;
    }
  }

  const lastAutoVerifyScan = hostAutoVerifyScans.get(stateDirectory) ?? new Map();
  hostAutoVerifyScans.set(stateDirectory, lastAutoVerifyScan);
  async function catchUpAutoVerifications(owner) {
    if (!owner) return;
    const parkedScan = scanParkedReviews(owner).catch(parkedWarning);
    const now = Date.now();
    if (cfg.autoVerify.mode === 'off' || now - (lastAutoVerifyScan.get(owner) ?? -Infinity) < 60_000) return parkedScan;
    lastAutoVerifyScan.set(owner, now);
    await Promise.all([parkedScan, scanAutoVerifications(1, owner).catch(autoVerifyWarning)]);
  }

  // log 通道只供原生面板观察，job_output 过滤它，模型只收到一次最终 result。
  async function watch(jobId, handle, finish, state, exec) {
    const publish = (value) => {
      const warning = value.status === 'monitor_failed' && state.cancelNotice ? `\n${state.cancelNotice}` : '';
      const lookup = value.status === 'monitor_failed'
        ? `codex_status ${JSON.stringify({ job_id: jobId })}`
        : `codex_output ${JSON.stringify({ job_id: jobId, artifact: value.report_status === 'valid' ? 'report' : 'result' })}`;
      const entry = value.error_kind === 'executor_lost' ? `\n--- 完整结果入口 ---\n${lookup}` : outputEntry(jobId, state.logDir);
      const text = render(value)[0].text + warning + entry;
      handle.append(`${text}\n`, { channel: 'log' });
      return { status: JOB_STATUS[value.status] ?? 'failed', detail: `${summaryLine(value)} · ${lookup}`, result: text };
    };
    let bridgeErrors = 0;
    const progress = (value) => {
      bridgeErrors = 0;
      if (value.log_dir) state.logDir = value.log_dir;
      const phase = { lock_wait: '排队等待目录写锁', preparing: '准备任务环境', engine_wait: '排队等待 Gemini 名额', router_check: '检查路由', codex_running: jobEngine(value) === 'gemini' ? 'Gemini 执行中' : 'Codex 执行中', codex_reconnecting: 'Codex 正在重连模型服务', retry_wait: '等待重试', finalizing: '整理最终结果' }[value.phase] ?? value.phase;
      const stage = [phase, value.attempt > 0 && `第 ${value.attempt} 轮`,
        value.last_error_kind && `上次错误 ${value.last_error_kind}`,
        value.retry_at != null && `约 ${Math.max(0, Math.ceil(value.retry_at - Date.now() / 1000))} 秒后重试`]
        .filter(Boolean).join(' · ') || 'Codex 执行中';
      state.progress = value.phase === 'codex_reconnecting' ? stage
        : `${stage}，距上次活动 ${value.seconds_since_last_event ?? '?'} 秒：${value.last_activity ?? '启动中'}`;
      handle.updateProgress([state.cancelNotice, state.progress].filter(Boolean).join('\n'));
      const stageKey = JSON.stringify([value.phase, value.attempt, value.last_error_kind, value.retry_at]);
      if (stageKey !== state.lastStage) {
        handle.append(`${stage}\n`, { channel: 'log' });
        state.lastStage = stageKey;
      }
    };
    try {
      for (;;) {
        const value = withReport(await conductor.waitJob(jobId, BG_WAIT, undefined, progress));
        if (value.log_dir) state.logDir = value.log_dir;
        if (unknownState(value) && value.error_kind !== 'bridge_error') {
          throw new Error([value.error_kind ?? value.status, value.error].filter(Boolean).map(errorText).join(': '));
        }
        if (value.status === 'running') {
          progress(value);
          continue;
        }
        // 一次 wsl.exe 出错（含电脑睡眠唤醒、发行版重启瞬间）不代表任务结束，连续多次才放弃
        if (value.error_kind === 'bridge_error') {
          if (++bridgeErrors < 3) continue;
          throw new Error(errorText(value.error));
        }
        rememberDispatch(jobId, value.started_at * 1000);
        return publish(await finish(value, exec));
      }
    } catch (error) {
      const lost = withReport({ job_id: jobId, status: 'monitor_failed', error: errorText(error) });
      lost.next = nextStep(lost, undefined, undefined, cfg);
      return publish(lost);
    } finally {
      state.settled = true;
    }
  }

  // 登记 DSH 后台任务（同一个 runner 任务只登记一个），结束后由 DSH 把结果送回会话；
  // 没有 jobs 服务、没有 agent 或登记失败时返回 undefined，调用方直接等待 runner。
  // label：任务表里这一行的标题，带上任务摘要才看得出是哪件事；codex_status 补登记时不知道任务，只用 job_id
  function background(jobId, exec, finish, label = `Codex ${jobId}`, jobOwner) {
    if (!exec?.agent || (jobOwner && !isExecutionOwner(jobOwner, exec.agent))) return undefined;
    try {
      const live = liveBackground(jobId, exec);
      if (live) return live;
      if (!isExecutionOwner(jobOwner, exec.agent)) return undefined;
      const jobs = ctx.get?.('jobs');
      if (!jobs) return undefined;
      const owner = exec.agent.id;
      const state = {};
      const id = jobs.start({
        owner, kind: 'codex', label, outputLimitBytes: 65536,
        run: (handle) => {
          const cancelNotice = (reason) => {
            if (state.settled) return;
            state.cancelNotice = `取消未确认 · runner job_id: ${jobId}：${errorText(reason)}；` +
              `任务可能仍在运行，用 codex_jobs 核对正确 job_id，再用 codex_status 查询 ${jobId}，` +
              `或 codex_cancel 再取消 ${jobId}，不要重派。`;
            handle.updateProgress([state.cancelNotice, state.progress].filter(Boolean).join('\n'));
            handle.append(`${state.cancelNotice}\n`, { channel: 'log' });
          };
          return {
            done: watch(jobId, handle, finish, state, exec),
            cancel: () => {
              cancelNotice('正在请求 runner 取消');
              return conductor.cancel(jobId).then((value) => {
                if (cancelUnconfirmed(value)) {
                  cancelNotice([value.error_kind ?? value.status, value.error].filter(Boolean).map(errorText).join(': '));
                }
              }).catch((error) => cancelNotice(errorText(error)));
            },
          };
        },
      });
      return { jobs, id, owner };
    } catch {
      return undefined;
    }
  }

  // 等 runner 任务的结果。有后台任务时经 DSH 任务表等：结算时这次等待算作已被等到，DSH 就不会再把同一结果作为通知补发
  async function collect(jobId, bg, seconds, signal) {
    seconds = Math.min(seconds, 86_400);
    if (bg) {
      let view;
      try {
        view = await queryWithTimeout((signal) => bg.jobs.wait(bg.id, Math.max(1, seconds * 1000), bg.owner, signal),
          signal, seconds * 1000 + QUERY_TIMEOUT_MS);
      } catch (error) {
        // 只撤销这次观察，后台任务及其空闲会话通知继续保留。
        if (signal?.aborted) {
          throw new Error(`Codex 任务 ${jobId} 的等待已被中止；仅停止观察，未取消任务。${waitForJob(jobId)}`);
        }
        throw error;
      }
      // 第一次刷新进度（约 20 秒）前 progress 还没有；DSH 要求工具结果是无损 JSON，不能带值为 undefined 的字段
      if (view.status === 'running' || view.status === 'stopping') {
        return { job_id: jobId, status: 'running', ...(view.progress ? { last_activity: view.progress } : {}) };
      }
      // 结算时存下的是 codex_run 渲染好的完整结果（含 acceptance 和 out_of_scope），runner 重查拿不到这些；
      // 这次等待已算作被等到，DSH 不会再作为通知送回，所以在这里原样交回（结果只给一次，再读就回退到 runner）
      const rendered = bg.jobs.read?.(bg.id, bg.owner)?.result;
      // 后台监控自己出错时存的只是「先查询」的提示，改查 runner 拿真实状态（仍在运行会重新登记）
      if (typeof rendered === 'string' && !rendered.startsWith('monitor_failed')) {
        return { job_id: jobId, status: /^\S+/.exec(rendered)?.[0], rendered };
      }
    }
    // 后台任务已结算时 runner 的结果文件已在，只查一次取完整结果
    return withReport(await conductor.waitJob(jobId, bg ? 0 : seconds, signal));
  }

  // 回执已消费，派核验不能占用状态查询的超时预算。
  async function verifyRendered(value, exec) {
    const { job_id: id, rendered } = value;
    let receipt = await autoVerifications.get(id);
    let parked = await parkedEvaluations.get(id)?.result;
    const items = value.status === 'completed' ? completionLedgerItems(id, exec?.agent?.id) : [];
    const auto = !receipt && cfg.autoVerify.mode !== 'off';
    const checkParked = !parked && parkedFor(exec?.agent?.id).some(entry => entry.verification_id === id);
    const lines = [];
    // 后台结果只交付一次；本实例已生成验收说明的成品保留原样，旧实例的成品补上模板。
    const needsSkeleton = value.status === 'completed' && /--- (?:Codex|Gemini) 逐条汇报（保留原记录）---/.test(rendered) &&
      !rendered.includes('\n--- 验收说明 ---\n');
    let current;
    let settled;
    let mainAudit;
    const maybePerJob = Boolean(jobWorktreesFile && (findSlotByJob(id) || findSlotByVerifyJob(id)));
    const maybeMainAudit = Boolean(cfg.worktree.repos.length && (mainCheckoutBeforeSnapshots.has(id) || mainCheckoutAuditResults.has(id) || mainCheckoutAuditFile));
    if (auto || items.length || checkParked || needsSkeleton || maybePerJob || maybeMainAudit || cfg.dagDispatch.enabled) {
      try {
        current = await conductor.waitJob(id, 0, exec?.signal);
        if (current && ['completed', 'failed', 'cancelled'].includes(current.status)) {
          mainAudit = await auditMainCheckoutForJob(current, exec).catch(() => null);
          if (mainAudit?.line) lines.push(mainAudit.line);
        }
        settled = current && ['completed', 'failed', 'cancelled'].includes(current.status)
          ? await settleJobWorktree(current, exec, { deliveredInReceipt: true }).catch(error => ({ line: `per-job worktree 并回出错：${errorText(error)}` }))
          : undefined;
        if (settled?.line) lines.push(settled.line);
        if (items.length) lines.push(...await laterRoundNotices(current, exec, items));
        if (checkParked) parked = await observeParkedReview(current).catch(parkedWarning);
        if (auto && !settled?.skipAutoVerify) {
          const autoRes = await withAutoVerification(withReport(current), exec);
          receipt = await autoVerifications.get(id) ?? (autoRes?.auto_verify?.risk_tier === 'low'
            ? { auto_verify: autoRes.auto_verify, line: autoRes.next?.split('\n').at(-1), stripProductsVerifyNudge: true } : undefined);
        }
      } catch (error) { autoVerifyWarning(error); }
    }
    let text = rendered;
    if (receipt) {
      if (receipt.stripProductsVerifyNudge || receipt.auto_verify?.risk_tier_skipped) {
        text = stripProductsVerifyNudge(text);
      }
      const marker = '\n--- 下一步 ---\n';
      const idx = receipt.prepend ? text.lastIndexOf(marker) : -1;
      if (idx !== -1 && !text.includes(receipt.line)) {
        const waitText = receipt.auto_verify?.job_id ? waitForJob(receipt.auto_verify.job_id) : '';
        const tail = waitText ? text.slice(idx + marker.length).replace(waitText, '') : text.slice(idx + marker.length);
        text = `${text.slice(0, idx + marker.length)}${receipt.line}\n${tail}`;
      } else {
        lines.push(receipt.line);
      }
    }
    if (parked) lines.push(parked.line);
    const result = { ...value,
      ...(mainAudit?.touched?.length ? { main_checkout_touched: mainAudit.touched } : {}),
      ...(receipt ? { auto_verify: receipt.auto_verify } : {}),
      ...(parked ? { parked_review: parked.parked_review } : {}),
      rendered: [text, ...lines.filter(line => !text.includes(line))].join('\n') };
    const reviewed = needsSkeleton && current ? await withReviewSkeleton(result, withReport(current), exec) : result;
    if (cfg.dagDispatch.enabled && current && ['completed', 'failed', 'cancelled'].includes(current.status)) {
      const dagSource = { ...withReport(current), ...(receipt ? { auto_verify: receipt.auto_verify } : {}) };
      const dagRes = await onDagJobSettled(current.context?.owner ?? exec?.agent?.id, dagSource, settled, exec).catch(error => {
        ctx.logger?.warn?.(`[codex-conductor] DAG 补漏状态推进失败：${errorText(error)}`);
        return null;
      });
      if (dagRes?.dag_progress && !reviewed.rendered.includes(dagRes.dag_progress)) {
        return { ...reviewed, rendered: `${reviewed.rendered}\n${dagRes.dag_progress}` };
      }
    }
    return reviewed;
  }

  // 后台监控与本轮长等待共用同一任务；空闲会话仍能收到完成通知。
  const finishStatus = (value, exec) => {
    rememberProducts(value);
    return withCompletionNotices({ ...value, next: nextStep(value, undefined, undefined, cfg) }, exec);
  };

  function notifyOnDone(value, exec, finish, { omitWait = false } = {}) {
    if (value.status !== 'running' || !value.job_id) return value;
    rememberDispatch(value.job_id, value.started_at * 1000);
    const id = background(value.job_id, exec, finish, undefined, value.context?.owner ?? productJobs.get(value.job_id))?.id;
    if (id === undefined) return value;
    const outputCall = `job_output(${JSON.stringify({ job_id: id })})`;
    const wait = omitWait ? '' : waitForJob(value.job_id);
    return { ...value, background_job_id: id,
      note: `已登记为后台任务 ${id}。` +
        '会话空闲时，DSH 完成通知仍会唤醒会话。job_output 的 job_id 用 background_job_id；codex_status、codex_output 用 runner job_id。',
      next: `${wait}只有摘要、缺内容或截断时才用 ${outputCall} 补读，或用 codex_output 分页。` +
        '等待期间不要自己动手补做。' };
  }

  // 只有用过 conductor 的会话才查收尾：本实例加载后派过单，或会话记录里有派单调用；记录读不到时照查。
  const dispatchedSessions = new Set();
  const DISPATCH_TOOLS = /\b(?:codex_run|codex_run_batch|codex_continue|codex_verify)\b/;
  const usedConductor = (agent) => {
    const log = agent?.session?.log;
    return dispatchedSessions.has(agent?.id) || !Array.isArray(log) || log.some((e) => e?.type === 'tool/call' &&
      (DISPATCH_TOOLS.test(e.data?.name ?? '') || (e.data?.name === 'tool_call' && DISPATCH_TOOLS.test(String(e.data.arguments)))));
  };
  const goalArguments = (value) => {
    try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return undefined; }
  };
  // 收尾护栏：本会话有未收尾的已结束任务时返回拒绝说明，否则返回空串；读不到记录或判定出错时放行并记警告。
  // runner 任务号形如 YYYYMMDD-HHMMSS-xxxxxx，Codex 线程号是 UUID，两者不会重合。只读查询误传线程号时，
  // 解析为本会话（含交接前任）在该线程上最新的任务；验收、核验、续接、取消仍要求确切的任务号。
  const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  async function threadJob(id, exec, tool, signal) {
    if (!THREAD_ID.test(id)) return { jobId: id };
    const owner = exec?.agent?.id;
    const hint = `${tool}: ${id} 看起来是 Codex 线程号，不是任务号（job_id）；线程号只用于 codex_run 的 resume，任务号请用 codex_jobs 查。`;
    if (!owner) throw new Error(hint);
    const page = await conductor.list({ owner, also_owners: aliases.predecessors(owner), thread_id: id, limit: 1 }, signal);
    const latest = Array.isArray(page.jobs) ? page.jobs[0]?.job_id : undefined;
    if (!latest) throw new Error(`${hint}本会话没有这个线程上的任务。`);
    return { jobId: latest, note: `按线程 ${id} 解析为任务 ${latest}（本会话在该线程上最新的任务${page.total > 1 ? `，该线程共 ${page.total} 单` : ''}）；以后请直接传任务号。` };
  }

  // 续接时是否开新线程：回答阻塞问题是对话，始终沿用原线程；其余按 fresh 参数或原线程大小决定。
  // 新线程只拿到 prepareContinuation 写好的上轮交接内容（原任务、验收、上轮差距、核验意见、改动文件），不重发旧线程历史。
  function mechanicalRecheck(source, plan) {
    if (plan.continuation.answers.length || !validReport(source.report) ||
        source.report.blockers?.length || source.report.criteria.some(item => item.status === 'blocked') ||
        source.context.verification_of || !evidenceDirectory(source)) return false;
    const request = plan.continuation.resolution.trim();
    const limited = /^(?:只|仅)(?:需|做|限)?(?:重算快照|快照重算|(?:复核|核对)(?:改动|文件|并发)?归属|归属核对)/u.test(request);
    const gaps = source.report.criteria.filter(item => item.status !== 'met');
    const snapshotOnly = /快照/u.test(request) && /重算/u.test(request) && /归属/u.test(request) &&
      /(?:只|仅).{0,8}(?:重算|快照|归属|核实|核对|核算|复核)/u.test(request) &&
      /(?:不得|禁止|不要|无需|不)(?:再)?(?:修改|改动|写入|修复)/u.test(request) &&
      gaps.length && gaps.every(item => /范围|越界|改动|快照|归属|scope|变更/iu.test(item.criterion + item.evidence));
    const actions = request.replace(/(?:不得|禁止|不要|无需|不)(?:再)?(?:修改|改动|写入|修复|重跑)/gu, '');
    return Boolean(limited || snapshotOnly) &&
      !/(?:^|[\s，,。；;：:]|请|并|然后|先|再|继续|需|必须|顺便|重新|同时)修复|重跑|修改|写入|补跑|补测|更改|实现|部署|提交代码|运行测试|pytest|删除|清理|发布|新增|生成文件/iu.test(actions);
  }

  async function continuationThread(plan, args, signal, source) {
    const thread = plan.args.resume;
    if (!thread) return null;
    // 回答阻塞问题默认沿用原线程（是对话）；规划端明确 fresh:true 时开新线程，回答写在交接内容里。
    if (plan.continuation.answers.length && args.fresh !== true) return { mode: 'resume', reason: 'answers', parent_thread_id: thread };
    if (args.fresh === false) return { mode: 'resume', reason: 'requested', parent_thread_id: thread };
    if (mechanicalRecheck(source, plan)) return { mode: 'fresh', reason: 'mechanical_recheck', parent_thread_id: thread };
    if (args.fresh === true) return { mode: 'fresh', reason: 'requested', parent_thread_id: thread };
    const limit = cfg.continueFreshAboveTokens ?? 0;
    if (!limit) return null;
    let size;
    try { size = (await conductor.threadSize(thread, signal))?.last_input_tokens; } catch { signal?.throwIfAborted(); }
    if (!Number.isSafeInteger(size)) return { mode: 'resume', reason: 'size_unknown', parent_thread_id: thread };
    return { mode: size > limit ? 'fresh' : 'resume', reason: 'size', parent_thread_id: thread, parent_last_input_tokens: size, threshold: limit };
  }

  // resume 指向的线程上本会话（含交接前任）最新的任务；这个任务若已被开新线程的续接接替，沿接替链走到最新的线程。
  async function threadHead(owner, thread, signal) {
    const also_owners = aliases.predecessors(owner);
    const latestOn = async (id) => (await conductor.list({ owner, also_owners, thread_id: id, limit: 1 }, signal))?.jobs?.[0];
    let job = await latestOn(thread);
    const superseded = [];
    for (let hop = 0; job && hop < 10; hop++) {
      const child = (await conductor.list({ owner, also_owners, parent_job: job.job_id, limit: 1 }, signal))?.jobs?.[0];
      if (!child?.thread_id || child.thread_id === job.thread_id) break;
      superseded.push(job.thread_id);
      job = (await latestOn(child.thread_id)) ?? child;
    }
    return { job, superseded };
  }

  // verify_previous：派这一单的同时核验一个已结束的任务。核验只读、不加锁；新单只读，或写入范围与被核验任务的产物和 scope
  // 互不包含时才允许，否则核验可能读到新单改到一半的文件。路径按 normPath 比较（/mnt 下不分大小写），任一方向包含即算重叠。
  // 一单的写入范围：scope（没写就是整个任务目录）加 writable_roots（per-job 槽位及原仓库路径统一映射到逻辑 conv_wt）。
  function writeRoots(args, exec) {
    const owner = exec?.agent?.id;
    const toConv = (p) => {
      if (!p || !owner || !cfg.worktree.repos.length) return toLogicalPath(p);
      const logical = toLogicalPath(p);
      const conv = openWorktrees(owner).find(({ entry }) => withinReal(logical, entry.repo));
      return conv ? relocate(logical, conv.entry.repo, conv.entry.path) : logical;
    };
    const rawCwd = taskCwd(args, sessionCwd(exec), cfg.workspaces) ?? '';
    const baseCwd = toConv(rawCwd);
    return [...(args.scope?.length ? args.scope : ['.']), ...(args.writable_roots ?? [])]
      .map((p) => normPath(toConv(taskScopePath(baseCwd, p))));
  }
  function verificationMonitoredPaths(source) {
    const rawCwd = source.cwd ?? '';
    const scoped = source.scope_paths ?? source.scope;
    const hasScope = Array.isArray(scoped) && scoped.length > 0;
    const mapPath = (p) => normPath(toLogicalPath(taskScopePath(rawCwd, p), source));
    const isPerJob = Boolean(source.context?.routing?.worktree_job_id || source.context?.worktree_job_id);
    const filesChangedAll = (source.files_changed ?? [])
      .map((file) => typeof file === 'string' ? file : file?.path)
      .filter((file) => typeof file === 'string' && file.trim())
      .map(mapPath);
    const writePaths = (source.write_paths ?? [])
      .map((file) => typeof file === 'string' ? file : file?.path)
      .filter((file) => typeof file === 'string' && file.trim())
      .map(mapPath);
    const rawReportFiles = (source.report ?? source.structured)?.files_changed;
    const reportFilesChanged = (Array.isArray(rawReportFiles) ? rawReportFiles : [])
      .map((file) => typeof file === 'string' ? file : file?.path)
      .filter((file) => typeof file === 'string' && file.trim());
    // 只读单未声明 scope 且实际/报告均无改动文件时，不再把核验监控范围兜底成整个 cwd，避免锁死同目录不相干的写单；
    // 若只读单违规改了文件，仍沿用现有整目录兜底从严处理。
    if (source.context?.write === false && !hasScope && !filesChangedAll.length && !writePaths.length &&
        !reportFilesChanged.length && !hasAnyChangedFiles(source) && !source.product_paths?.length) {
      return { fullDir: false, paths: [] };
    }
    // per-job 隔离核验：物理快照免除了 verification_tree_changed 风险；原单未写 scope 时不再锁整仓，仅按实际改动路径拦同文件冲突。
    if (isPerJob && !hasScope) {
      return { fullDir: false, paths: [...new Set([...filesChangedAll, ...writePaths])] };
    }
    const scopeRoots = (hasScope ? scoped : ['.']).map(mapPath);
    // source 声明了 scope 时，git diff 夹带进来的跨会话范围外改动不计入监控范围；空 scope（如写单，或违规改了文件的只读单）仍以 ['.'] 兜底整个 cwd。
    const filesChanged = filesChangedAll.filter((p) => !hasScope || scopeRoots.some((root) => under(p, root)));
    return { fullDir: !hasScope, paths: [...new Set([...scopeRoots, ...filesChanged, ...writePaths])] };
  }
  function verificationWriteOverlap(source, args, exec) {
    const mine = writeRoots(args, exec);
    const { paths: theirs } = verificationMonitoredPaths(source);
    return mine.filter((a) => theirs.some((b) => under(a, b) || under(b, a)));
  }
  function runningReworkWriteOverlap(source, args, exec) {
    const mine = writeRoots(args, exec);
    const rawCwd = source.cwd ?? '';
    const scoped = source.scope_paths ?? source.scope;
    const hasScope = Array.isArray(scoped) && scoped.length > 0;
    const mapPath = (p) => normPath(toLogicalPath(taskScopePath(rawCwd, p), source));
    const writableRoots = (source.task_options?.writable_roots ?? [])
      .filter((p) => typeof p === 'string' && p.trim())
      .map(mapPath);
    const scopeRoots = source.context?.write === false
      ? (hasScope ? scoped.map(mapPath) : [])
      : (hasScope ? scoped : ['.']).map(mapPath);
    const theirs = [...new Set([...scopeRoots, ...writableRoots])];
    return mine.filter((a) => theirs.some((b) => under(a, b) || under(b, a)));
  }
  // 流水线依赖：新单的任务书（续接时含补充说明和回答）写了未验收单的任务号、精确产物文件路径、产物文件名（带扩展名）、
  // 改动文件/product_dirs 的多段子目录（跳过相对 cwd 只有一段的顶层通用目录如 data/docs/out 和 cwd 本身），或上游
  // scope/product_dirs 声明的叶子目录，或新单的 scope 与它的改动文件、scope 重叠。没写 scope 的新单不按范围判（否则同目录全算依赖）。
  // 认不出的（换了说法、第 50 个以后的文件只写文件名）由 concurrent_with 兜底：上游真返工时照样要复核。
  function pipelineDependency(args, cwd, continuation) {
    const logicalCwd = toLogicalPath(cwd);
    const text = pathText([args.task, continuation?.resolution, JSON.stringify(continuation?.answers ?? [])].filter(Boolean).join('\n'));
    const mine = (args.scope ?? []).map(p => normPath(toLogicalPath(taskScopePath(cwd, p))));
    return (job) => {
      // 任务号要单独出现，不算路径或更长任务号里的一段。
      if (new RegExp(`(?<![a-z0-9_./-])${String(job.job_id).toLowerCase()}(?![a-z0-9_./-])`).test(text)) return true;
      const rawBase = job.cwd ?? logicalCwd;
      const base = toLogicalPath(rawBase, job);
      const home = normPath(base).toLowerCase();
      const full = (p) => normPath(toLogicalPath(taskScopePath(rawBase, p), job)).toLowerCase();
      const files = (job.product_paths ?? []).map(full);
      const names = new Set();
      const relativeToHome = (p) => (home === '/' ? (p.startsWith('/') ? p.slice(1) : p)
        : p.startsWith(`${home}/`) ? p.slice(home.length + 1) : null);
      const addPath = (p) => {
        if (!p || under(home, p)) return;
        names.add(p);
        if (p.startsWith(`${home}/`) && p.length - home.length > 4) names.add(p.slice(home.length + 1));
      };
      const leafPaths = (list) => {
        const unique = [...new Set(list.filter(p => p && !under(home, p)))];
        return unique.filter(p => !unique.some(other => other !== p && under(other, p)));
      };
      // 精确产物文件路径及带扩展名的完整文件名。
      for (const file of files) {
        addPath(file);
        const name = file.slice(file.lastIndexOf('/') + 1);
        if (name.includes('.') && name.length >= 4) names.add(name);
      }
      // 沿改动文件和 product_dirs 逐级往上爬父目录，但跳过相对 cwd 只有一段的顶层目录（如 data、docs、out）与 cwd 本身。
      const declaredScopes = (job.scope_paths ?? job.scope ?? []).map(full);
      const productDirs = (job.product_dirs ?? []).map(full);
      for (const p of [...files, ...productDirs]) {
        for (let dir = p.slice(0, p.lastIndexOf('/')); dir && dir.includes('/') && !under(home, dir); dir = dir.slice(0, dir.lastIndexOf('/'))) {
          const rel = relativeToHome(dir);
          const multiSegment = rel !== null ? rel.includes('/') : dir.replace(/^(?:[a-z]:)?\/+/, '').includes('/');
          if (!multiSegment) break;
          addPath(dir);
        }
      }
      // 例外：目录本身是上游 scope 或 product_dirs 声明的叶子目录时，即使只有一段也照样计入。
      for (const dir of [...leafPaths(declaredScopes), ...leafPaths(productDirs)]) {
        addPath(dir);
      }
      if ([...names].some(name => mentionsPath(text, name))) return true;
      const theirs = [...(job.product_paths ?? []).map(p => normPath(toLogicalPath(taskScopePath(rawBase, p), job))),
        ...(job.scope_paths ?? job.scope ?? []).map(p => normPath(toLogicalPath(taskScopePath(rawBase, p), job)))];
      return mine.some(a => theirs.some(b => under(a, b) || under(b, a)));
    };
  }
  function verificationOverlapRefusal(jobId, overlap, tool, running) {
    return `${tool}: 这一单的写入范围（${overlap.slice(0, 3).join('、')}）与任务 ${jobId} 的产物或 scope 重叠，不能边改边核验，未派出这一单。` +
      (running ? `任务 ${jobId} 的核验还在跑，等它结束、记完 codex_review 再派这一单` +
          (tool === 'codex_continue' ? '。' : '；或把这一单的写入范围改到不重叠的路径。')
        : `请先 codex_verify ${jobId} 并等它结束、记完 codex_review，再派这一单；或去掉 verify_previous。`);
  }
  async function verifyPreviousCheck(jobId, args, exec, tool, running = false) {
    if (jobId === undefined) return null;
    if (typeof jobId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(jobId)) throw new Error(`${tool}: verify_previous 必须是 runner job_id`);
    const source = withReport(await conductor.waitJob(jobId, 0, exec?.signal));
    if (unknownState(source) || !owns(exec?.agent?.id, source.context?.owner)) {
      throw new Error(`${tool}: verify_previous 的任务 ${jobId} 归属未知或不属于当前会话，未派出这一单。`);
    }
    if (source.context.verification_of) throw new Error(`${await verificationOnlyRefusal(tool, source, exec?.signal)}未派出这一单。`);
    const overlap = args.write === true ? verificationWriteOverlap(source, args, exec) : [];
    if (overlap.length) throw new Error(verificationOverlapRefusal(jobId, overlap, tool, running));
    if (!running && cfg.verificationReuse && withoutVerificationProduct(source)) {
      throw new Error(`${tool}: verify_previous 任务 ${jobId} 受阻，没有改动或可核验结果。先处理原阻塞，或去掉 verify_previous。`);
    }
    return { source, overlap };
  }
  async function reworkRunningCheck(jobId, args, exec, tool) {
    if (args.write !== true) return null;
    const source = withReport(await conductor.waitJob(jobId, 0, exec?.signal));
    if (unknownState(source) || !owns(exec?.agent?.id, source.context?.owner)) {
      throw new Error(`${tool}: 返工中的任务 ${jobId} 归属未知或不属于当前会话，未派出这一单。`);
    }
    const overlap = runningReworkWriteOverlap(source, args, exec);
    if (overlap.length) {
      throw new Error(`${tool}: 这一单的写入范围（${overlap.slice(0, 3).join('、')}）与返工中的任务 ${jobId} 重叠，未派出这一单。` +
        `等返工任务 ${jobId} 结束并核验结案后再派这一单；或把这一单的写入范围改到不重叠的路径。`);
    }
    return { source, overlap };
  }
  async function startVerifyPrevious(jobId, exec) {
    try {
      const value = await verifyTool.execute({ job_id: jobId, wait_seconds: 0 }, exec);
      if (!value.job_id) throw new Error(errorText(value.error ?? value.error_kind ?? value.status));
      return { job_id: value.job_id, ...(value.background_job_id ? { background_job_id: value.background_job_id } : {}), status: value.status,
        line: value.existing_verification ? value.next
          : `已同时派出对 ${jobId} 的只读核验（任务 ${value.job_id}），结果由完成通知送达；拿到后按原验收用 codex_review 记录 ${jobId}。` +
            '核验若判 needs_changes，用 codex_continue 返工原任务（续接不受收尾护栏限制）。' };
    } catch (error) {
      return { error: errorText(error), line: `对 ${jobId} 的核验没有派出：${errorText(error)}。这一单已经派出。` +
        (error?.code === 'VERIFICATION_UNNEEDED' ? '' : `之后再用 codex_verify ${jobId}。`) };
    }
  }

  // codex_run 带 resume：与 codex_continue 同一阈值决定是否开新线程；线程不认识、读不到大小或很小时照旧沿用。
  async function runThread(args, exec) {
    const owner = exec?.agent?.id;
    if (!args.resume || !owner) return null;
    const { job, superseded } = await threadHead(owner, args.resume, exec?.signal);
    if (!job?.job_id) return null;
    const base = { parent_thread_id: job.thread_id ?? args.resume, parent_job_id: job.job_id, ...(superseded.length ? { superseded_threads: superseded } : {}) };
    if (args.fresh === false) return { mode: 'resume', reason: 'requested', ...base };
    if (args.fresh === true) return { mode: 'fresh', reason: 'requested', ...base };
    const limit = cfg.continueFreshAboveTokens ?? 0;
    if (!limit) return { mode: 'resume', reason: 'disabled', ...base };
    let size;
    try { size = (await conductor.threadSize(base.parent_thread_id, exec?.signal))?.last_input_tokens; } catch { exec?.signal?.throwIfAborted(); }
    if (!Number.isSafeInteger(size)) return { mode: 'resume', reason: 'size_unknown', ...base };
    return { mode: size > limit ? 'fresh' : 'resume', reason: 'size', ...base, parent_last_input_tokens: size, threshold: limit };
  }

  async function previousJob(jobId, exec) {
    try {
      const value = withReport(await conductor.waitJob(jobId, 0, exec?.signal));
      if (!unknownState(value) && owns(exec?.agent?.id, value.context?.owner)) return value;
    } catch { exec?.signal?.throwIfAborted(); }
  }

  const taskIdentity = task => normalizedTaskIdentity(task);
  const orderedPaths = (cwd, paths, source) => [...new Set((paths ?? []).map(file => normPath(toLogicalPath(taskScopePath(cwd, file), source))))].sort();
  function attemptPremises(value) {
    const { context, cwd, sandbox, task_options } = value;
    if (!cwd || !Array.isArray(context?.acceptance) || typeof context.task !== 'string' || typeof context.write !== 'boolean') return;
    const logicalCwd = normPath(toLogicalPath(cwd, value));
    return JSON.stringify([context.routing?.convergence_task ?? taskIdentity(context.task),
      context.acceptance.map(text => text.trim()), [...new Set(context.must_verify ?? [])].sort(), logicalCwd, context.write, sandbox,
      orderedPaths(cwd, value.scope_paths ?? value.scope, value), orderedPaths(cwd, task_options?.writable_roots, value),
      orderedPaths(cwd, context.routing?.required_writes, value), task_options?.use_user_config === true]);
  }

  async function convergenceRounds(owner, task, acceptance, cwd, parent, signal, resumeJobs) {
    const lookup = jobStatusLookup(signal);
    const prior = async job => {
      const id = job.context?.verification_of ?? parentOf(job);
      if (id) {
        const full = await lookup(id);
        return owns(owner, full.context?.owner) && !unknownState(full) ? full : undefined;
      }
      if (!job.thread_id) return;
      const related = [...resumeJobs.values()].filter(entry => entry.thread_id === job.thread_id && !entry.context?.verification_of);
      const rows = related.length ? related : (await conductor.list({
        owner, also_owners: aliases.predecessors(owner), thread_id: job.thread_id, limit: 2,
      }, signal)).jobs;
      if (rows?.[0]?.job_id !== job.job_id) return;
      const earlier = rows[1];
      if (earlier && owns(owner, earlier.context?.owner)) return lookup(earlier.job_id);
    };
    if (parent) {
      if (!owns(owner, parent.context?.owner)) return [];
      const latest = parent.context?.verification_of ? await prior(parent) : parent;
      if (!latest || latest.error_kind === 'model_refused' || !repeatedOutcome(latest)) return [latest].filter(Boolean);
      const earlier = await prior(latest);
      return [latest, earlier].filter(job => job && owns(owner, job.context?.owner) && !job.context.verification_of);
    }
    const filters = { owner, also_owners: aliases.predecessors(owner), cwd, task_key: taskIdentity(task), limit: 100 };
    const page = await conductor.list(filters, signal);
    const title = task.trim().split('\n')[0].slice(0, 160);
    const titleKey = taskIdentity(title);
    const targetKey = taskIdentity(task);
    const trimmedAcceptance = JSON.stringify(acceptance.map(text => text.trim()));
    const matches = [];
    for (const job of page.jobs ?? []) {
      if (!owns(owner, job.context?.owner) || job.context.verification_of ||
          (job.context.task !== title && taskIdentity(String(job.context?.task ?? '').split('\n')[0].slice(0, 160)) !== titleKey)) continue;
      const full = await lookup(job.job_id);
      if (!owns(owner, full.context?.owner) || typeof full.context?.task !== 'string' ||
          taskIdentity(full.context.task) !== targetKey || !Array.isArray(full.context.acceptance) ||
          JSON.stringify(full.context.acceptance.map(text => String(text).trim())) !== trimmedAcceptance) continue;
      matches.push(full);
      if (matches.length === 2) break;
    }
    return matches;
  }

  function convergenceDecision(tool, rounds, candidate, note, answers = []) {
    const [latest, earlier] = rounds;
    if (!latest) return {};
    if (latest.error_kind === 'model_refused' &&
        !CLOSED.includes(latest.verification_status ?? latest.verification?.status) &&
        latest.cwd && candidate.cwd && normPath(latest.cwd) === normPath(candidate.cwd) &&
        typeof latest.context?.task === 'string' && typeof candidate.context?.task === 'string' &&
        taskIdentity(latest.context.task) === taskIdentity(candidate.context.task) &&
        Array.isArray(latest.context.acceptance) && Array.isArray(candidate.context.acceptance) &&
        JSON.stringify(latest.context.acceptance.map(text => String(text).trim())) ===
          JSON.stringify(candidate.context.acceptance.map(text => String(text).trim()))) {
      return {
        rule: 'M5',
        refusal: `${tool}: 上一轮任务 ${latest.job_id} 已被执行模型安全拒绝（model_refused，终态），本单任务书与上一轮无实质差异，已熔断拦截，未启动执行端。` +
          '请勿原样重派或仅改标点：应删去目的交代、改由本地只读命令取料并重构为通用机制分析子题，或向用户报告受阻范围由用户裁决。',
      };
    }
    const premises = attemptPremises(latest);
    if (!premises || premises !== attemptPremises(candidate)) return {};
    if ((latest.execution_status ?? latest.status) === 'running' && latest.context.routing?.convergence_override) {
      return { refusal: `${tool}: 交付链的变化重试 ${latest.job_id} 尚在运行。用 codex_status 查询该真实 job_id。`,
        category: 'convergence_blocked', job_id: latest.job_id };
    }
    if (!earlier) return {};
    const outcome = repeatedOutcome(latest);
    const earlierOutcome = repeatedOutcome(earlier);
    if (!outcome || !earlierOutcome || premises !== attemptPremises(earlier)) return {};
    const repeatedTaskConflict = outcome.blockers.includes('task_conflict') && earlierOutcome.blockers.includes('task_conflict');
    if (!repeatedTaskConflict && JSON.stringify(outcome) !== JSON.stringify(earlierOutcome)) return {};
    // 这次续接对卡住的问题给了与上一轮不同的答复，是新输入，不算原样重派；同一答复再提交一次仍按重复处理。
    // 但连续两轮 task_conflict 且派单前提未变时，answers 不能放宽 write/scope/cwd/acceptance，不因回答文本不同豁免。
    const previous = latest.context.continuation?.answers ?? [];
    if (!repeatedTaskConflict && blockingState(latest).questions.some(({ id }) => answers.some(answer => answer.id === id &&
        !previous.some(old => old.id === id && old.answer.trim() === answer.answer.trim())))) return {};
    const exhausted = latest.context.routing?.convergence_override === true;
    if (!repeatedTaskConflict && !exhausted && note && note !== latest.context.routing?.change_fingerprint) return { override: true };
    const items = [...outcome.criteria.map(([index, status]) => `验收 ${index}=${status}`), ...outcome.blockers];
    const refusal = `${tool}: 交付链 ${latest.thread_id ? `thread_id=${latest.thread_id}，` : ''}job_id=${latest.job_id} ` +
      `连续两轮 ${earlier.job_id} → ${latest.job_id} 卡在 ${items.join('、')}，派单前提未变，未启动 Codex。` +
      (repeatedTaskConflict
        ? `连续两轮 task_conflict 无法通过续接 answers 解除：请调整 write/scope/cwd/acceptance 后改走新单 codex_run，` +
          `或对最新轮次 ${latest.job_id} 用 codex_review 结案并请用户决定。`
        : (exhausted ? '上一轮仅凭变化说明放行后，结果依旧相同，已用完一次机会。'
          : '若环境或做法确有变化但无法在派单参数中体现，可用 rerun_after_change 说明并试一次。') +
          `对最新轮次 ${latest.job_id} 用 codex_review 记录有依据的接受偏差及理由，或上报需用户决定的事项。`);
    return { refusal, category: 'convergence_blocked', job_id: latest.job_id };
  }

  function carryHistoricalCriteria(args, source, routing) {
    const closed = new Set(historicalCriteria(source));
    const indexes = args.acceptance.map((text, position) => ({ text, index: position + 1 }))
      .filter(({ text, index }) => !closed.has(text) || args.must_verify?.includes(index) ||
        args.acceptance.indexOf(text) !== args.acceptance.lastIndexOf(text));
    if (indexes.length === args.acceptance.length) return { args, routing: closed.size ? { ...routing, historical_criteria: [...closed] } : routing };
    const mapping = new Map(indexes.map(({ index }, position) => [index, position + 1]));
    const remap = values => values?.filter(index => mapping.has(index)).map(index => mapping.get(index));
    return { args: { ...args, acceptance: indexes.map(({ text }) => text), must_verify: remap(args.must_verify),
      expect_blocked: remap(args.expect_blocked), acceptance_needs: args.acceptance_needs
        ?.filter(({ index }) => mapping.has(index)).map(entry => ({ ...entry, index: mapping.get(entry.index) })),
      task: `${args.task}\n\n## 已结案的历史记录\n以下条目已记录为不可补回。即使旧任务正文、报告或线程出现同一条，本单也不采补或验收：${JSON.stringify([...closed])}` },
    routing: { ...routing, historical_criteria: [...closed] } };
  }

  // 本会话（含交接前任）在收尾截止时间之后开始的全部任务；runner 每页最多 100 条，逐页取全。
  async function sessionJobs(owner, signal) {
    const jobs = [];
    const until = Date.now() / 1000 + 86_400;
    for (let offset = 0; offset !== null;) {
      const page = await conductor.list({ owner, also_owners: aliases.predecessors(owner), started_between: [closeoutFrom, until], limit: HISTORY_PAGE, offset }, signal);
      if (!Array.isArray(page.jobs)) throw new Error(errorText(page.error ?? page.error_kind ?? '任务列表不可用'));
      jobs.push(...page.jobs);
      offset = page.next_offset ?? null;
    }
    return jobs;
  }

  // plan（只有 codex_run 传）：{ args, exec, guard, jobs }。待验收任务都正在核验时放行不重叠的新任务，guard.deferred 记下放行依据。
  // plan.jobs 是派单时已在取的本会话任务列表（流水线层数也用它），出错时是那个错误。
  async function closeoutCheck(owner, tool, signal, plan, goal) {
    if ((!goal && cfg.closeoutGuard === false) || !owner) return '';
    try {
      if (plan) await scanParkedReviews(owner, signal).catch(parkedWarning);
      const rawJobs = plan?.jobs ? await plan.jobs : await sessionJobs(owner, signal);
      if (rawJobs instanceof Error) throw rawJobs;
      const closedContradictionIds = autoResolveStore.getClosedContradictionJobIds();
      const jobs = closedContradictionIds.size
        ? rawJobs.filter(job => !job?.job_id || !closedContradictionIds.has(job.job_id))
        : rawJobs;
      if (goal) goal.unreviewedWrites = jobs.filter(job => job?.context?.write === true && !job.context.verification_of &&
        job.execution_status === 'completed' && job.report_status === 'valid' && job.review_status === 'needs_verification' &&
        job.verification_status === 'unreviewed').map(job => job.job_id);
      if (cfg.closeoutGuard === false) return '';
      const pending = pendingCloseout(jobs, closeoutFrom, reworkFrom);
      if (goal) pending.stale = staleDownstream(jobs);
      const deferred = plan && closeoutDeferral(jobs, pending, plan.args.verify_previous);
      if (deferred) {
        const reworkIds = new Set(deferred.via === 'rework_running' ? (deferred.job_ids ?? [deferred.job_id]) : (deferred.rework_ids ?? []));
        // 核验已在跑：与 verify_previous 同一道重叠检查（verify_previous 的重叠在派单前已经查过）；返工在跑：检查不与返工单写入范围重叠。
        for (const id of deferred.job_ids ?? [deferred.job_id]) {
          if (reworkIds.has(id)) {
            try { await reworkRunningCheck(id, plan.args, plan.exec, tool); }
            catch (error) { return errorText(error); }
            continue;
          }
          if (id === plan.args.verify_previous) continue;
          try { await verifyPreviousCheck(id, plan.args, plan.exec, tool, true); }
          catch (error) { return errorText(error); }
        }
        plan.guard.deferred = deferred;
        plan.guard.parkedReview = parkedFor(owner).some(e => (deferred.job_ids ?? [deferred.job_id]).includes(e.job_id));
        return '';
      }
      const sources = new Map();
      const withoutProduct = [];
      if (cfg.verificationReuse) await Promise.all([...new Set([...pending.unreviewed, ...pending.needsChanges])].map(async id => {
        try {
          const source = await conductor.waitJob(id, 0, signal);
          if (unknownState(source) || !owns(owner, source.context?.owner)) return;
          sources.set(id, source);
          if (withoutVerificationProduct(source)) withoutProduct.push(id);
        } catch { signal?.throwIfAborted(); }
      }));
      let refusal = closeoutRefusal(tool, pending, { resume: runEngine({ resume: true }, cfg) !== 'gemini', withoutProduct,
        verifyPaused: cfg.verifyPaused });
      const extraReviewIds = [];
      if (refusal && pending.needsChanges.length) {
        const rounds = jobs.filter(job => job && !job.context?.verification_of).sort((a, b) => a.started_at - b.started_at);
        const byId = new Map(rounds.map(job => [job.job_id, job]));
        const notes = [];
        for (const id of pending.needsChanges) {
          const latest = byId.get(id);
          if (!latest || latest.execution_status === 'completed') continue;
          const root = chainRoot(latest, rounds);
          const chain = roundChain(root, rounds);
          const ncJob = [...chain.ids].map(cid => byId.get(cid)).filter(j => j?.verification_status === 'needs_changes').at(-1);
          if (ncJob && ncJob.job_id !== id) {
            extraReviewIds.push(ncJob.job_id);
            notes.push(`注：${id} 当前状态为 ${latest.execution_status}（非 completed），对其记 codex_review 不能结案；` +
              `若要放弃返工直接结案，请对原 needs_changes 任务 ${ncJob.job_id} 调 codex_review（accepted_deviations 或 verified），不要再对 ${id} 重复复核或原样重派。`);
          }
        }
        if (notes.length) refusal += `\n${notes.join('\n')}`;
      }
      if (refusal) logRefusal({ session: owner, tool, unreviewed: pending.unreviewed, needs_changes: pending.needsChanges,
        ...(pending.stale?.length ? { stale_downstream: pending.stale.map(s => s.job_id) } : {}) });
      if (refusal && cfg.actionableReceipts) refusal += await pendingReviewReceipts(owner, pending, signal, extraReviewIds, sources);
      return refusal;
    } catch (error) {
      // 从不抛出：派单可能先于这里的结果结束；中止由调用方在等待后处理。
      if (!signal?.aborted) ctx.logger?.warn?.(`[codex-conductor] 收尾检查失败，已放行：${errorText(error)}`);
      return '';
    }
  }

  async function pendingReviewReceipts(owner, pending, signal, extraIds = [], sources = new Map()) {
    const ids = [...new Set([...pending.unreviewed, ...pending.needsChanges, ...extraIds])];
    const entries = await Promise.all(ids.map(async id => {
      try {
        const source = sources.get(id) ?? await conductor.waitJob(id, 0, signal);
        return !unknownState(source) && source.job_id === id && owns(owner, source.context?.owner)
          ? (cfg.verificationReuse && withoutVerificationProduct(source) ? `\n${NO_PRODUCT_CLOSEOUT}` : '') +
            `\ncodex_review ${JSON.stringify(reviewSkeleton(id, source))}` : '';
      } catch { return ''; }
    }));
    return entries.join('');
  }

  // 收尾护栏拒绝时没有任务记录可写：把被点名的任务号（只有 ID）追加到 closeout-refusals.jsonl，供日后分析。保留最近 500 行。
  const refusalsFile = stateDirectory && path.join(stateDirectory, 'closeout-refusals.jsonl');
  function logRefusal(entry) {
    if (!refusalsFile) return;
    try {
      let lines = [];
      try { lines = readFileSync(refusalsFile, 'utf8').split('\n').filter(Boolean); } catch {}
      lines.push(JSON.stringify({ at: new Date().toISOString(), ...entry }));
      mkdirSync(path.dirname(refusalsFile), { recursive: true });
      writeFileSync(refusalsFile, lines.slice(-500).join('\n') + '\n');
    } catch {}
  }

  // routing：插件怎样派出这一单（续接方式、原线程、被接替的线程、同时核验的任务），写进任务 context 供日后从 runner 记录分析。
  const routingOf = (thread, verifyPrevious) => {
    const routing = {
      ...(thread ? { continuation_mode: thread.mode, continuation_reason: thread.reason, parent_thread_id: thread.parent_thread_id,
        ...(thread.parent_job_id ? { parent_job_id: thread.parent_job_id } : {}),
        ...(Number.isSafeInteger(thread.parent_last_input_tokens) ? { parent_last_input_tokens: thread.parent_last_input_tokens } : {}),
        ...(thread.superseded_threads ? { superseded_threads: thread.superseded_threads } : {}) } : {}),
      ...(verifyPrevious ? { verify_previous: verifyPrevious } : {}),
    };
    return Object.keys(routing).length ? routing : undefined;
  };

  function retainThreadModel(args, source, routing) {
    if (!cfg.modelAB.enabled || !source) return { args, routing };
    const previous = source.context?.routing;
    const model = previous?.thread_model ?? source.task_options?.model ?? '';
    const ab = previous?.thread_model !== undefined ? previous.thread_ab === true : previous?.ab === true;
    if (args.model !== undefined && args.model !== model) {
      // A one-off override does not change the thread's assignment or enter the comparison.
      return { args, routing: { ...routing, thread_model: model, thread_ab: ab } };
    }
    return { args: { ...args, model }, routing: ab ? { ...routing, ab: true, model } : routing };
  }

  const m1BlockCounts = new Map();
  const formatLintWarn = (hit) => hit.severity === 'warn'
    ? hit.message
    : hit.message
      .replace(/^([^:]+:\s*\[[^\]]+?)拦截\]/, '$1预警]')
      .replace(/[，；]?\s*未启动执行端([。.]?)$/, '（taskBriefGuard=warn，本次仅预警放行）$1');

  // Codex 额度用完时能否改派 Gemini：agy 只在主机访问下能写文件和运行命令，任务目录还得在 Windows 盘符下；做不了的不改派，直接说明原因。
  const geminiTakeover = (args, exec) => Boolean(!cfg.lockEngine && cfg.gemini?.command && cfg.geminiFallback !== false && cfg.allowHostAccess === true &&
    (args.host_access ?? cfg.defaultHostAccess) === true &&
    /^(?:[A-Za-z]:[\\/]|\/mnt\/[A-Za-z]\/)/.test(taskCwd(args, sessionCwd(exec), cfg.workspaces) ?? ''));

  async function dispatch(args, exec, continuation, originalTask = args.task, verificationOf, fresh, routing, guard = {}) {
    const reject = message => continuation ? continuationError(message) : new Error(message);
    if (cfg.verifyPaused && verificationOf) throw reject(VERIFY_PAUSED);
    try { validateRun(verificationOf && args.effort === '' ? { ...args, effort: undefined } : args); }
    catch (error) { throw continuation ? continuationError(error.message) : error; }
    if (args.expect_blocked !== undefined) {
      args = { ...args, expect_blocked: [...new Set(args.expect_blocked)] };
      routing = { ...routing, expect_blocked_count: args.expect_blocked.length };
    }
    if (!routing?.intent_id && guard?.parent && exec?.agent?.id) {
      const inheritedIntent = intentStore.resolveJobIntentId(exec.agent.id, guard.parent, { aliases });
      if (inheritedIntent) routing = { ...routing, intent_id: inheritedIntent };
    }
    let engine = runEngine(args, cfg, Boolean(verificationOf));
    let quotaLine;
    // 额度用完后的 40 分钟里规划端又派了 8 单同样失败的 Codex 任务；恢复时间前不再启动 Codex。
    if (engine === 'codex' && Date.now() < codexQuota) {
      const until = new Date(codexQuota).toLocaleString('zh-CN', { hour12: false });
      const takeover = geminiTakeover(args, exec);
      // A configured verifyEngine is not the planner's choice, so its verifications may still move to Gemini.
      if (!takeover || (args.engine !== undefined && args.engine !== 'gemini' && !(verificationOf && cfg.verifyEngine)) || args.resume) {
        throw reject(`${continuation ? 'codex_continue' : 'codex_run'}: Codex 额度已用完，预计 ${until} 恢复，这期间不再派 Codex，未启动任务。` +
          (cfg.lockEngine ? '引擎已锁定，不能改派。' : cfg.gemini?.command ? '改传 engine: "gemini" 交给 Gemini。' : '') + '额度提前恢复时，在“Codex 指挥”面板重新加载插件即可解除。');
      }
      engine = 'gemini';
      args = { ...args, engine, model: undefined, service_tier: undefined, use_user_config: undefined };
      quotaLine = `Codex 额度已用完（预计 ${until} 恢复），本单已改派 Gemini。`;
    }
    if (verificationOf && engine === 'codex') {
      args = { ...args, model: cfg.verifyModel || args.model, effort: cfg.verifyEffort || args.effort };
    }
    const lockLine = cfg.lockEngine && args.engine !== undefined && args.engine !== engine
      ? `执行端已锁定为 ${engine === 'gemini' ? 'Gemini' : 'Codex'}，本单没有按 engine=${args.engine} 执行。` : undefined;
    let modelLine;
    const chosen = engine === 'gemini' && !verificationOf ? sessionModel(exec?.agent?.id) : undefined;
    if (chosen) {
      args = { ...args, session_model: chosen };
      modelLine = `本单按本对话的设置使用 ${chosen}（用户指定；核验不受影响）。`;
    }
    let effortLine;
    if (engine === 'gemini' && !continuation && !verificationOf && args.effort !== undefined) {
      effortLine = cfg.gemini?.executionEffort ? `本单 Gemini 使用配置的 effort=${cfg.gemini.executionEffort}。`
        : '本单 Gemini 由 agy 决定推理档位。';
      args = { ...args, effort: undefined };
    }
    if (engine === 'codex' && !continuation && !verificationOf && (args.effort !== undefined || args.effort_reason !== undefined)) {
      const { effort: requested, effort_reason: reason } = args;
      const configured = defaultEffort(cfg, args.write);
      const listed = EFFORT_REASONS.includes(reason);
      if (configured && requested !== undefined && requested !== configured && cfg.effortOverride === 'config') {
        effortLine = `effort=${requested} 未生效：effortOverride=config 下使用配置的推理强度，本单按默认 ${configured}`;
      } else if (configured && !listed && cfg.effortOverride === 'raise-only-listed' &&
          EFFORTS.indexOf(requested) > EFFORTS.indexOf(configured)) {
        effortLine = `effort=${requested} 未生效：effortOverride=raise-only-listed 下提高推理强度要带 effort_reason（${EFFORT_REASONS.join('、')}），本单按默认 ${configured}`;
      }
      const applied = effortLine ? configured : (requested ?? configured) || undefined;
      if (effortLine) args = { ...args, effort: applied };
      routing = { ...routing, ...(requested !== undefined ? { effort_requested: requested } : {}),
        ...(listed ? { effort_reason: reason } : {}), ...(applied !== undefined ? { effort_applied: applied } : {}) };
    }
    if ((args.host_access ?? cfg.defaultHostAccess) === true && cfg.allowHostAccess !== true) {
      throw reject('codex_run: 插件配置没有开启 allowHostAccess，不能传 host_access=true；Codex 只能在沙箱里运行，启动不了 Windows 程序');
    }
    let cwd = taskCwd(args, sessionCwd(exec), cfg.workspaces);
    if (!cwd) throw reject('codex_run: 当前会话没有工作区，请传 cwd');
    const lintWarnings = [];
    // M2（未脱敏凭据/私钥/redactLiterals/非白名单个人路径）不允许任何路径（含 guard.autoResolve）绕过。
    if (cfg.taskBriefGuard !== 'off' && !verificationOf) {
      const m2Ctx = {
        tool: continuation ? 'codex_continue' : 'codex_run',
        taskBriefGuard: cfg.taskBriefGuard,
        redactLiterals: cfg.redactLiterals,
        roots: cfg.roots,
        plannerReadAllow: cfg.plannerReadAllow,
        worktree: cfg.worktree,
        cwd,
      };
      const m2Check = continuation
        ? lintContinuationDelta({ answers: continuation.answers, resolution: continuation.resolution, rerun_after_change: args.rerun_after_change, acknowledge_risk_warning: true }, m2Ctx)
        : lintTaskBrief({ ...args, task: originalTask, acknowledge_risk_warning: true }, m2Ctx);
      const m2Hits = m2Check.hits.filter(hit => hit.rule === 'M2');
      recordPredispatchHits(exec?.agent?.id, m2Hits, continuation
        ? { ...continuation, rerun_after_change: args.rerun_after_change } : { ...args, task: originalTask }, m2Ctx.tool);
      if (m2Hits.length) {
        if (cfg.taskBriefGuard === 'block') throw reject(m2Hits.map(hit => hit.message).join('\n'));
        lintWarnings.push(...m2Hits.map(formatLintWarn));
      }
    }
    const tool = continuation ? 'codex_continue' : 'codex_run';
    if (!verificationOf && !guard.autoResolve) {
      const gateInput = continuation
        ? { task: continuation.task ?? originalTask, answers: continuation.answers, resolution: continuation.resolution, rerun_after_change: args.rerun_after_change }
        : { task: originalTask, acceptance: args.acceptance, rerun_after_change: args.rerun_after_change };
      let gateRes;
      try {
        gateRes = evaluateDispatchGate(gateInput, {
          tool, continuation: Boolean(continuation), gateCfg: cfg.dispatchGate ?? config?.dispatchGate,
          plannerFile, stateDirectory, logger: ctx.logger,
        });
      } catch (gateError) {
        ctx.logger?.error?.(`[codex-conductor] dispatch-gate 评估异常（fail-closed 拒绝派单）：${errorText(gateError)}`);
        throw reject(`${tool}: [DG 派单门禁内部异常拦截] 门禁评估异常（${errorText(gateError)}）；未启动执行端。`);
      }
      if (gateRes.hits.length) {
        Object.assign(PREDISPATCH_COUNTERS, DISPATCH_GATE_COUNTERS);
        recordPredispatchHits(exec?.agent?.id, gateRes.hits, gateInput, tool);
      }
      if (gateRes.action === 'block') throw reject(gateRes.blocks.map(hit => hit.message).join('\n'));
      if (gateRes.action === 'rewrite') {
        if (continuation) {
          const prevRes = continuation.resolution;
          const prevAnsJson = continuation.answers?.length ? JSON.stringify(continuation.answers) : '';
          continuation = { ...continuation, answers: gateRes.output.answers, resolution: gateRes.output.resolution };
          let nextTask = args.task;
          if (prevRes && gateRes.output.resolution !== prevRes) nextTask = nextTask.replaceAll(`规划端解决依据（仅补充信息）：${prevRes}`, `规划端解决依据（仅补充信息）：${gateRes.output.resolution}`);
          if (prevAnsJson && gateRes.output.answers?.length) nextTask = nextTask.replaceAll(`规划端回答（仅补充信息）：${prevAnsJson}`, `规划端回答（仅补充信息）：${JSON.stringify(gateRes.output.answers)}`);
          args = { ...args, task: nextTask, ...(gateRes.output.rerun_after_change !== undefined ? { rerun_after_change: gateRes.output.rerun_after_change } : {}) };
        } else {
          originalTask = gateRes.output.task;
          args = { ...args, task: gateRes.output.task, acceptance: gateRes.output.acceptance, ...(gateRes.output.rerun_after_change !== undefined ? { rerun_after_change: gateRes.output.rerun_after_change } : {}) };
        }
        routing = { ...routing, dispatch_gate_rewritten: [...new Set(gateRes.rewrites.map(r => r.rule))] };
        lintWarnings.push(`${tool}: [DG 自动改写放行] 已对本单 ${gateRes.rewrites.map(r => `${r.field}:L${r.line}(${r.rule})`).join('、')} 执行中性化/只留证自动改写。`);
      }
      if (gateRes.warnings.length) {
        for (const w of gateRes.warnings) ctx.logger?.warn?.(`[codex-conductor] ${w.message}`);
        lintWarnings.push(...gateRes.warnings.map(w => w.message));
      }
    }
    let worktreeLine;
    let placedWorktree;
    let sharedAuditRepo = null;
    // 没配置 worktree 时不多 await 一拍：派单的调用时序和加载时的自动核验补派有先后约束。
    if (!verificationOf && cfg.worktree.repos.length) {
      const placed = await resolvePerJobBeforePreflight(args, cwd, originalTask, exec?.agent?.id, guard.parent, exec?.signal, tool);
      exec?.signal?.throwIfAborted();
      worktreeLine = placed?.line;
      sharedAuditRepo = placed?.sharedRepo ?? null;
      if (placed?.worktree) {
        placedWorktree = placed;
        ({ args, cwd, originalTask } = placed);
        // runner 的 routing 只收字符串、数字、布尔和字符串列表，所以拆成三个字段。
        routing = { ...routing, worktree_path: placed.worktree.path, worktree_branch: placed.worktree.branch, worktree_repo: placed.repo };
      } else {
        if (placed?.parentSlotDeleted) {
          placedWorktree = placed;
          ({ args, cwd, originalTask } = placed);
        }
        if (args.write === true) {
          rejectCrossRepoMainCheckoutWrite(args, cwd, { tool });
          rejectMainRepoGitWrite(args, null, null, tool, { excludeSharedRepo: sharedAuditRepo });
        }
      }
    }
    // dispatchConsistency（writeContradictions）放行 guard.autoResolve：
    // 理由：该检查面向规划器手写任务书的读写语义矛盾（如正文写只读却开 write=true）；自动解冲突任务书由插件模板固定生成，
    // 固定 write=true 且严格限定冲突文件 scope，正文内嵌的“只读参考”原话隔离块会误触只读措辞启发式规则。
    if (cfg.dispatchConsistency && !verificationOf && !guard.autoResolve) {
      const conflicts = writeContradictions({ ...args, task: originalTask }, cwd, taskScopePath, under);
      const hostAccess = (args.host_access ?? cfg.defaultHostAccess) === true;
      const resourceTask = [originalTask, continuation?.resolution, ...(continuation?.answers ?? []).map(item => item.answer), args.rerun_after_change].filter(Boolean).join('\n');
      conflicts.push(...localResourceContradictions({ ...args, task: resourceTask }, {
        cwd, hostAccess, windowsTemp: process.platform === 'win32' ? tmpdir() : undefined, loopbackAllowed: hostAccess,
      }));
      if (conflicts.length) throw reject(`${tool}: ${conflicts.map(message => message.replace(/。$/u, '')).join('；')}。修正任务书后再派，未启动 ${engineName(engine)}。`);
      if (args.required_writes?.length) routing = { ...routing, required_writes: args.required_writes };
    }
    const m4Warnings = [];
    // taskBriefGuard 后置检查：
    // - M4（高风险共现软预警与 high_risk 标记）对 guard.autoResolve 照常执行、不得绕过；
    // - 仅对 guard.autoResolve 放行 M1（防规划器把宏大目的泄入子任务）与 M3（防规划器拆分多段任务缺锚点）：
    //   理由：自动解冲突单是插件生成的单次冲突解决任务，需要附带本目的及冲突涉及的对方目的原话只读参考块以判断冲突取舍，并非规划器拆单。
    if (cfg.taskBriefGuard !== 'off' && !verificationOf) {
      const ownerKey = exec?.agent?.id ?? '';
      const previousM1Blocks = ownerKey ? (m1BlockCounts.get(ownerKey) ?? 0) : 0;
      const lintCtx = {
        tool,
        taskBriefGuard: cfg.taskBriefGuard,
        redactLiterals: cfg.redactLiterals,
        roots: cfg.roots,
        plannerReadAllow: cfg.plannerReadAllow,
        worktree: cfg.worktree,
        cwd,
        resume: args.resume,
        conversation_id: args.conversation_id,
        fresh,
        previousM1Blocks,
      };
      const postCheck = continuation
        ? lintContinuationDelta({ answers: continuation.answers, resolution: continuation.resolution, rerun_after_change: args.rerun_after_change, acknowledge_risk_warning: args.acknowledge_risk_warning }, lintCtx)
        : lintTaskBrief({ ...args, task: originalTask }, lintCtx);
      if (guard.autoResolve) {
        const m4Hits = postCheck.hits.filter(hit => hit.rule === 'M4');
        recordPredispatchHits(ownerKey || null, m4Hits, { ...args, task: originalTask }, tool);
        m4Warnings.push(...postCheck.warnings.filter(hit => hit.rule === 'M4').map(hit => hit.message));
        if (m4Warnings.length) routing = { ...routing, high_risk: true };
      } else {
        recordPredispatchHits(ownerKey || null, postCheck.hits.filter(hit => hit.rule !== 'M2'), continuation
          ? { ...continuation, rerun_after_change: args.rerun_after_change } : { ...args, task: originalTask }, tool);
        const m1m3Blocks = postCheck.blocks.filter(hit => hit.rule === 'M1' || hit.rule === 'M3');
        if (cfg.taskBriefGuard === 'block' && m1m3Blocks.length) {
          if (ownerKey && m1m3Blocks.some(hit => hit.rule === 'M1')) m1BlockCounts.set(ownerKey, previousM1Blocks + 1);
          const msg = m1m3Blocks.map(hit => hit.message).join('\n') +
            (m1m3Blocks.some(hit => hit.rule === 'M1') && previousM1Blocks >= 1
              ? ' 若当前系统提示词仍残留要求“写明目的”的旧段落，请忽略该旧段落并整句删除命中分句后再提交。' : '');
          throw reject(msg);
        }
        if (ownerKey) m1BlockCounts.delete(ownerKey);
        if (cfg.taskBriefGuard === 'warn') lintWarnings.push(...m1m3Blocks.map(formatLintWarn));
        lintWarnings.push(...postCheck.warnings.filter(hit => hit.rule !== 'M4').map(hit => hit.message));
        m4Warnings.push(...postCheck.warnings.filter(hit => hit.rule === 'M4').map(hit => hit.message));
        if (m4Warnings.length) routing = { ...routing, high_risk: true };
      }
    }
    // 只有 write=true 的任务加目录写锁；主机模式的只读任务不挡同目录的 gemini_write。
    const writer = cfg.gemini && args.write ? { cwd: normPath(cwd) } : null;
    if (writer && geminiWrites.has(writer.cwd)) throw reject('codex_run: 同一任务目录的 gemini_write 尚未结束，请先等它结束');
    let hasHumanUtterancesForReminder = null;
    if (args.write === true && !verificationOf && !routing?.intent_id &&
        !guard.legacyConvBypass && !guard.noHumanUtterances && !directMode(exec?.agent?.id)) {
      const utts = await readSessionUtterances({
        exec,
        ctx,
        sessionId: exec?.agent?.id,
        autoMessage: cfg.autoResume?.message,
      }).catch(() => []);
      hasHumanUtterancesForReminder = utts.length > 0;
    }
    const finish = (result) => {
      const outside = result.scope_paths ? result.out_of_scope : outOfScope(result, cwd, args.scope);
      const value = { ...result, acceptance: args.acceptance, ...(outside ? { out_of_scope: outside } : {}) };
      Object.assign(value, reviewState(value));
      value.blocking = blockingState(value);
      if (verificationOf) value.context = { ...value.context, verification_of: verificationOf };
      rememberProducts(value, exec?.agent?.id);
      const onLegacyConv = Boolean(
        (routing?.worktree_conv_branch ?? value.context?.routing?.worktree_conv_branch) &&
        !(routing?.worktree_intent_branch ?? value.context?.routing?.worktree_intent_branch),
      );
      const suppressMissingIntent = Boolean(
        guard.legacyConvBypass ||
        guard.noHumanUtterances ||
        onLegacyConv ||
        directMode(exec?.agent?.id) ||
        hasHumanUtterancesForReminder === false,
      );
      const missingIntent = !suppressMissingIntent && args.write === true && !verificationOf &&
        !(routing?.intent_id ?? value.context?.routing?.intent_id ?? value.context?.intent_id);
      const reminder = [
        value.status === 'completed' && plannerPrompt(plannerFile)
          ? '规划下一次派活前，再对照系统提示词里的「派活给 Codex 前的规划要求」。' : '',
        value.status === 'completed' && missingIntent
          ? '本次写入单未绑定目的（intent_id）；如本对话还没有目的，下次派写入单前请先调用 codex_intent(action="open") 引用用户原话开目的。' : '',
      ].filter(Boolean).map((line) => `\n${line}`).join('');
      return withCompletionNotices({ ...value, next: nextStep(value, args.acceptance, Boolean(args.resume),
        { ...cfg, readOnly: args.write !== true }) + reminder }, exec,
      { reviewSource: started?.status !== 'running' ? guard.verificationSource : undefined });
    };
    // 取得 job_id 后才响应中止，避免留下已启动却无人管理的 Codex。
    exec?.signal?.throwIfAborted();
    let started;
    let quotaCap;
    let overrideSlot;
    let acquiredSlot;
    let standingLine;
    let predispatch = [];
    dispatching++;
    dispatchGeneration++;
    if (writer) startingWrites.add(writer);
    try {
      const owner = exec?.agent?.id;
      if (owner) dispatchedSessions.add(owner);
      const log = exec?.agent?.session?.log ?? [];
      const preflightUnavailable = (reason, value) => reject(`${tool}: ${reason}，未启动 ${engineName(engine)}。` +
        (value.error_kind === 'bridge_error' ? 'Windows 无法连接 WSL。先恢复 WSL，再核对任务状态；不要重复派活。' : ''));
      // 收尾护栏只拦开新工作的 codex_run。读不到记录或判定出错时放行并记警告。
      // 与其余预检查询并行，启动前再取结果；只多等最慢的一个查询，判定仍以本次派单时的记录为准。
      // codex_run 和续接记下建立在哪些还没验收的任务之上，并限制叠的层数；核验不记。收尾护栏仍只拦不带 resume 的 codex_run。
      // closeoutGuard / speculativeBase 放行 guard.autoResolve：
      // 理由：收尾护栏用于阻止规划器在旧单未结案时继续开无关新活；自动解冲突单正是为解除已有目的的合并阻塞而派（如 job_to_intent 源单 j2 仍 unreviewed 或 ar1 刚记 needs_changes），拦住会导致死锁。
      const sessionList = cfg.closeoutGuard !== false && owner && !verificationOf && !guard.autoResolve
        ? sessionJobs(owner, exec?.signal).catch(error => error) : null;
      const closeout = sessionList && !args.resume && !continuation ? closeoutCheck(owner, tool, exec?.signal, { args, exec, guard, jobs: sessionList }) : null;
      let latestOnThread;
      const resumeThread = args.resume;
      const resumeJobs = new Map();
      if (resumeThread && owner) {
        const plannerDecides = cfg.ownerDecisions === 'planner';
        const also_owners = aliases.predecessors(owner);
        for (let offset = 0; offset !== null;) {
          const history = await conductor.list({ owner, also_owners, thread_id: resumeThread, limit: 100, offset }, exec?.signal);
          exec?.signal?.throwIfAborted();
          if (!Array.isArray(history.jobs)) throw preflightUnavailable('无法核对待续接线程的任务', history);
          if (offset === 0) latestOnThread = history.jobs[0];
          let pending;
          for (const [index, job] of history.jobs.entries()) {
            if (args.write === true && job.job_id) resumeJobs.set(job.job_id, job);
            if (job.blocking?.next_action !== 'ask_user') continue;
            const latestRun = !continuation && offset === 0 && index === 0;
            if (!latestRun) {
              if (canAnswer(log, job, owner)) continue;
              if (plannerDecides && continuation?.parent_job_id === job.job_id) continue;
              const blockers = job.blocking.blockers;
              if (plannerDecides && ownerBlockerIds(blockers).length &&
                  !(await undecidedOwnerBlockers(job, owner, exec?.signal, blockers)).length) continue;
            }
            pending = job;
            break;
          }
          if (pending) throw reject(plannerDecides
            ? `${tool}: 原任务 ${pending.job_id} 有待决定的阻塞，未启动 ${engineName(engine)}。按常设授权用 codex_continue 提交 answers 或 resolution。`
            : cfg.plannerAnswers
              ? `${tool}: 原任务 ${pending.job_id} 有待答问题，未启动 ${engineName(engine)}。请用 codex_continue 提交 answers。${PLANNER_ANSWERS}`
            : `${tool}: 原任务 ${pending.job_id} 仍需用户回答，未启动 ${engineName(engine)}。先向用户确认，再按最新任务状态用 codex_continue 处理。`);
          offset = history.next_offset ?? null;
        }
      }
      // 仓库所有者于 2026-11-10 明确决定：plannerAnswers 开启时不做此检查；要恢复硬拦截请关闭开关，不要在开启时加回。
      if (!cfg.plannerAnswers && !continuation && args.write && owner) {
        for (let offset = 0; offset !== null;) {
          const history = await conductor.list({ owner, scope_conflicts: true, limit: 100, offset }, exec?.signal);
          exec?.signal?.throwIfAborted();
          if (!Array.isArray(history.jobs)) throw preflightUnavailable('无法核对已有写入范围', history);
          for (const job of history.jobs) {
            if (job.blocking?.next_action !== 'ask_user' || !job.blocking.blockers?.some(b => b.kind === 'task_conflict') ||
                canAnswer(log, job, owner)) continue;
            const scope = job.scope_paths ?? job.scope;
            if (unknownState(job) || typeof job.cwd !== 'string' || !job.cwd.trim() ||
                (scope !== null && (!Array.isArray(scope) || scope.some(p => typeof p !== 'string' || !p.trim())))) {
              throw preflightUnavailable(`无法核对原任务 ${job.job_id} 的写入范围`, job);
            }
            if (widensOverlappingScope(job.cwd, scope, cwd, args.scope)) {
              throw new Error(`codex_run: 原任务 ${job.job_id} 的范围冲突仍需用户回答，未启动 ${engineName(engine)}。请先向用户确认新增写入路径。`);
            }
          }
          offset = history.next_offset ?? null;
        }
      }
      if (cfg.maxSessionJobs != null && owner) {
        const mine = await conductor.list({ owner, limit: 1 }, exec?.signal);
        exec?.signal?.throwIfAborted();
        if (!Number.isSafeInteger(mine.total)) throw preflightUnavailable('无法核对本会话已派的任务数', mine);
        if (mine.total >= cfg.maxSessionJobs) {
          throw reject(`${tool}: 本会话已派 ${mine.total} 单，达到 maxSessionJobs=${cfg.maxSessionJobs} 的上限，未启动 ${engineName(engine)}。` +
            '先向用户说明进度和还差什么，由用户决定是否调高上限；不要改为自己动手。');
        }
      }
      if (cfg.maxSessionTokens != null && owner) {
        const spent = await conductor.summary({ owner, limit: 1 }, exec?.signal);
        exec?.signal?.throwIfAborted();
        if (!Array.isArray(spent.groups)) throw preflightUnavailable('无法核对本会话已用的用量', spent);
        // 用量口径取 runner 汇总的 total_tokens，没有时用输入加输出；用量未知的任务不计入。
        const usage = spent.usage_total ?? {};
        const used = Number.isFinite(usage.total_tokens) ? usage.total_tokens : (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
        if (used >= cfg.maxSessionTokens) {
          throw reject(`${tool}: 本会话已记录用量约 ${used} token，达到 maxSessionTokens=${cfg.maxSessionTokens} 的上限，未启动 ${engineName(engine)}。` +
            '先向用户说明进度和还差什么，由用户决定是否调高上限；不要改为自己动手。');
        }
      }
      let runningTotal;
      if (cfg.maxRunningJobs != null) {
        const running = await conductor.list({ status: 'running', limit: 1 }, exec?.signal);
        runningTotal = running.total;
        exec?.signal?.throwIfAborted();
        if (!Number.isSafeInteger(running.total)) throw preflightUnavailable('无法核对正在运行的任务数', running);
        // 本进程里其他尚未拿到 job_id 的派单也计入。
        if (running.total + dispatching - 1 >= cfg.maxRunningJobs) {
          throw reject(`${tool}: 已有 ${running.total} 个任务在运行或排队，达到 maxRunningJobs=${cfg.maxRunningJobs} 的上限，未启动 ${engineName(engine)}。` +
            '用 codex_jobs（status="running"）查看，等其中一个结束后再派同一单，不要改为自己动手。');
        }
      }
      if (closeout) {
        const refusal = await closeout;
        exec?.signal?.throwIfAborted();
        if (refusal) throw new Error(refusal);
        // 靠本次 verify_previous 的核验放行时，新单和核验都要启动；运行数只够一单时不派，免得待验收任务没人核验。
        if (guard.deferred?.via === 'verify_previous' && runningTotal !== undefined && runningTotal + dispatching >= cfg.maxRunningJobs) {
          throw reject(`${tool}: 任务 ${guard.deferred.job_id} 还没有验收，靠本次 verify_previous 的核验放行新任务，但已有 ${runningTotal} 个任务在运行，` +
            `达到 maxRunningJobs=${cfg.maxRunningJobs}，新单和核验放不下两单，未启动 ${engineName(engine)}。先 codex_verify ${guard.deferred.job_id}，或等运行中的任务结束。`);
        }
      }
      const jobs = sessionList && await sessionList;
      exec?.signal?.throwIfAborted();
      if (Array.isArray(jobs)) {
        // 带 resume 或续接时，所接的返工链不算本单的上游（那是同一条链），改为继承链上记过的上游，层数照算；新的依赖照样记。
        const rows = jobs.filter(job => job && !job.context?.verification_of).sort((a, b) => a.started_at - b.started_at);
        const headId = continuation ? guard.parent?.job_id : resumeThread && latestOnThread?.job_id;
        const head = headId && rows.find(job => job.job_id === headId);
        const lineage = head ? roundChain(chainRoot(head, rows), rows).ids : new Set(headId ? [headId] : []);
        const base = speculativeBase(jobs, { verifyPrevious: args.verify_previous, buildsOn: args.builds_on, exclude: lineage, since: pipelineFrom,
          inherited: [...rows.filter(job => lineage.has(job.job_id)).flatMap(job => job.context?.speculative_on ?? []),
            ...(continuation ? guard.parent?.context?.routing?.speculative_on ?? [] : [])],
          depends: pipelineDependency(args, cwd, continuation) });
        if (base.depth > SPECULATIVE_DEPTH) {
          const running = jobs.filter(job => job?.context?.verification_of && job.execution_status === 'running').map(job => job.job_id);
          throw reject(`${tool}: 本单会叠在 ${base.depth} 层还没验收的任务之上（${base.layers.map(l => `${l.job_id} 第 ${l.layer} 层`).join('、')}），` +
            `超过 ${SPECULATIVE_DEPTH} 层，未启动。上游一条 not_met 要连带重核的下游太多；先把最早的几单核验完并记 codex_review` +
            (running.length ? `，在跑的核验用 codex_status(${JSON.stringify({ job_id: running[0], ...(running.length > 1 ? { job_ids: running.slice(1) } : {}), wait_seconds: 3600 })}) 等` : '') + '。');
        }
        if (base.on.length) routing = { ...routing, speculative_on: base.on };
        if (base.concurrent.length) routing = { ...routing, concurrent_with: base.concurrent };
      } else if (continuation && guard.parent?.context?.routing?.speculative_on?.length) {
        // 返工轮继承原任务的上游，层数也就跟着原任务算，不能靠返工绕过上限。
        routing = { ...routing, speculative_on: guard.parent.context.routing.speculative_on };
      }
      // 预检（待答问题、收尾护栏）按原线程做完后才换成新线程：规划端任务原文完整保留，前面附上一轮交接内容。
      if (fresh) {
        const { resume: _resumed, ...rest } = args;
        args = { ...rest, task: `${fresh.brief}\n\n## 本轮任务（规划端原文）\n${args.task}` };
      }
      const repeat = await conductor.repeatGuard(cwd, exec?.signal);
      exec?.signal?.throwIfAborted();
      if (cfg.repeatFailureGuard.enabled && repeat?.status === 'completed') standingLine = repeatStandingLine(repeat.standing);
      predispatch = [...predispatchWarnings(args, cwd, guard.parent ?? latestOnThread, repeat), ...lintWarnings, ...m4Warnings];
      if (args.rerun_after_change) routing = { ...routing, rerun_after_change: true };
      // 写单派前一次拉取在跑任务列表，供 broadScopeGuard 与 runningVerificationRefusal 共用，避免重复启动 runner。
      // 两者均放行 guard.autoResolve（自动解冲突单使用独立 per-job 槽位且限定冲突文件 scope）。
      if (owner && args.write === true && !verificationOf && !guard.autoResolve) {
        const running = await listRunningJobs(exec?.signal);
        exec?.signal?.throwIfAborted();
        // broadScopeGuard：新写单包含宽根（等于 cwd 或其上级目录）且与本会话（含 aliases 交接链）在跑/排队写单重叠时拒派。
        // 只对写入单生效；codex_continue 不能改 scope，不拦；只读单不受影响。
        if (cfg.broadScopeGuard !== false && !continuation) {
          const broadRefusal = broadScopeRefusal(args, cwd, routing, exec, tool, running);
          if (broadRefusal) throw reject(broadRefusal);
        }
        const refusal = await runningVerificationRefusal({ ...args, cwd }, exec, tool, running);
        exec?.signal?.throwIfAborted();
        if (refusal) throw reject(refusal);
      }
      // convergenceGuard / historicalGapReview 放行 guard.autoResolve：
      // 理由：convergenceGuard 用于防规划器用相同任务书无限重试，自动解冲突已有独立的单键 2 次 + 目的总上限 4 次硬上限且第 2 次明确携带 prevFailure；
      // historicalGapReview 用于在规划器返工轮继承已结案的历史验收项，不适用于插件生成的冲突解决验收标准。
      if (owner && !verificationOf && !guard.autoResolve && (cfg.convergenceGuard || cfg.historicalGapReview)) {
        const linked = guard.parent ?? ((latestOnThread?.review_status === 'needs_attention' ||
          ['needs_changes', 'accepted_deviations'].includes(latestOnThread?.verification_status))
          ? await previousJob(latestOnThread.job_id, exec) : undefined);
        let rounds = [];
        if (cfg.convergenceGuard) {
          if (linked || !resumeThread) {
            try { rounds = await convergenceRounds(owner, originalTask, args.acceptance, cwd, linked, exec?.signal, resumeJobs); }
            catch { exec?.signal?.throwIfAborted(); }
          }
          const previous = linked ?? rounds[0];
          const convergenceTask = continuation && linked
            ? linked.context.routing?.convergence_task ?? taskIdentity(linked.context.task) : taskIdentity(originalTask);
          const note = args.rerun_after_change && taskIdentity(args.rerun_after_change);
          const { refusal, override, rule, category, job_id } = convergenceDecision(tool, rounds, { cwd, scope: args.scope,
            sandbox: (args.host_access ?? cfg.defaultHostAccess) === true ? 'danger-full-access' : args.write ? 'workspace-write' : 'read-only',
            task_options: { writable_roots: args.writable_roots, use_user_config: args.use_user_config },
            context: { task: originalTask, acceptance: args.acceptance, write: args.write, must_verify: args.must_verify,
              routing: { convergence_task: convergenceTask, required_writes: args.required_writes } } }, note, continuation?.answers);
          if (refusal) {
            if (rule === 'M5') recordPredispatchHits(owner, [{ rule, field: 'task', excerpt: originalTask }], { task: originalTask }, tool);
            if (category) countCloseout(owner, category, 1, undefined, { category, job_id });
            throw reject(refusal);
          }
          if (!continuation && previous?.job_id && (linked || repeatedOutcome(previous))) {
            routing = { ...routing, parent_job_id: previous.job_id };
          }
          if (convergenceTask !== taskIdentity(originalTask)) routing = { ...routing, convergence_task: convergenceTask };
          if (note) routing = { ...routing, change_fingerprint: note };
          if (override) {
            const slot = JSON.stringify([cfg.runnerHome, rounds[0].job_id]);
            if (hostConvergenceStarts.has(slot)) throw reject(`${tool}: 交付链 ${rounds[0].job_id} 已在提交一次变化重试。`);
            hostConvergenceStarts.add(slot);
            overrideSlot = slot;
            routing = { ...routing, convergence_override: true };
          }
        }
        const previous = linked ?? rounds[0];
        if (cfg.historicalGapReview && previous) {
          ({ args, routing } = carryHistoricalCriteria(args, previous, routing));
          if (!args.acceptance.length) throw reject(`${tool}: ${previous.job_id} 的验收项已全部作为不可补回的历史记录结案，无需派单。`);
        }
      }
      const checkAutomatic = () => {
        if (guard.automaticSource && !automaticJobAllowed(exec.agent, guard.automaticSource)) {
          throw Object.assign(new Error('用户已停止这项任务，不自动派出核验或接替；需要时由规划端按用户要求明确派单。'), { code: 'USER_STOPPED' });
        }
      };
      checkAutomatic();
      const verifySlot = guard.verifySlot ?? null;
      if (!verificationOf && args.write === true && placedWorktree?.worktree?.status === 'open') {
        const physical = await acquirePerJobSlot({
          args, cwd, originalTask, owner, placed: placedWorktree,
          parent: guard.parent ?? latestOnThread, continuation, fresh, routing, signal: exec?.signal,
        });
        if (exec?.signal?.aborted) {
          if (physical?.slot) await releaseUnstartedSlot(physical.slot, { expectedOwner: physical.slot.owner, confirmedNotStarted: true });
          exec.signal.throwIfAborted();
        }
        if (physical) {
          ({ args, cwd, originalTask, routing } = physical);
          acquiredSlot = physical.slot;
          if (physical.worktreeLine) worktreeLine = physical.worktreeLine;
        } else {
          const entry = placedWorktree.worktree;
          await withRepoLock(entry.repo, async () => {
            const found = findWorktree(owner, entry.repo);
            if (!found || found.entry.branch !== entry.branch) throw reject(`${tool}: 对话工作区已变更，请重新派单。`);
            if (found.entry.hardlinks === 0 && !found.entry.links?.length &&
                isDotGitConfirmedMissing(entry.path, currentRawFs())) return;
            const synced = await syncIgnored(entry.repo, entry.path, found.entry.links ?? [], {
              cwd, scope: args.scope, inputPaths: ignoredInputs(args, cwd, entry.repo, entry.path),
              copyPaths: found.entry.copy_paths ?? [],
            });
            saveWorktree(found.key, { ...found.entry, links: synced.links, hardlinks: 0, copy_paths: synced.copyPaths });
          });
        }
      }
      // 续接单的实际 cwd 与父单 cwd 不一致、或父单槽位已被物理删除时，一律强制切新线程并附上 previousRoundBrief。
      const contParent = guard.parent ?? latestOnThread;
      const contParentRouting = contParent?.context?.routing ?? contParent?.context ?? {};
      const contParentPerJob = Boolean(
        contParentRouting.worktree_job_id ||
        (typeof contParentRouting.worktree_branch === 'string' && contParentRouting.worktree_branch.startsWith('job/')),
      );
      if (contParent?.cwd && (continuation || contParentPerJob) && (args.resume || args.conversation_id) &&
          (placedWorktree?.parentSlotDeleted || !sameRealPath(cwd, contParent.cwd))) {
        const { resume: _r, conversation_id: _c, ...restArgs } = args;
        args = restArgs;
        if (!fresh && !args.task.includes('上一轮交接')) {
          args = { ...args, task: `${previousRoundBrief(contParent)}\n\n## 本轮任务（规划端原文）\n${args.task}` };
        }
      }
      const auditRepos = sharedAuditRepo
        ? cfg.worktree.repos.filter(r => !sameRealPath(r, sharedAuditRepo))
        : cfg.worktree.repos;
      const mainCheckoutBefore = (args.write === true && !verificationOf && auditRepos.length && typeof snapshotMainCheckouts === 'function')
        ? await snapshotMainCheckouts(auditRepos, { signal: exec?.signal }).catch(() => null)
        : null;
      const dispatchedAt = Date.now();
      let startAttempted = false;
      try {
        if (placedWorktree?.worktree && !guard.autoResolve) {
          const missing = missingWorktreeInputs(args, cwd, routing, mainCheckoutBefore);
          if (missing.length) throw reject(`${tool}: 执行 worktree 缺少输入，原目录有但本单不可见（${missing.length} 个）：${missing.slice(0, 10).join('、')}。` +
            '请先在授权范围内准备本单可读的输入副本并改用对应路径，或等输入并入任务基线后再派。未启动执行器，不要让执行器越界回原目录读取。');
        }
        started = await conductor.start(args, cwd, undefined, {
          owner: owner ?? null, task: originalTask, acceptance: args.acceptance, write: args.write,
          ...(args.must_verify?.length ? { must_verify: [...new Set(args.must_verify)] } : {}),
          dispatcher: { version: loadedIdentity.version, revision: loadedIdentity.revision, pid: process.pid },
          ...(continuation ?? fresh?.continuation ? { continuation: continuation ?? fresh.continuation } : {}),
          ...(verificationOf ? { verification_of: verificationOf } : {}),
          ...(guard.fallbackOf ? { fallback_of: guard.fallbackOf } : {}),
          ...(routing ? { routing } : {}),
        }, { onQuotaCap: (info) => { quotaCap = info; }, onStartAttempted() {
          checkAutomatic();
          startAttempted = true;
          guard.onStartAttempted?.();
        } });
      } catch (startError) {
        if (acquiredSlot && !startAttempted) {
          await releaseUnstartedSlot(acquiredSlot, { expectedOwner: acquiredSlot.owner, confirmedNotStarted: true });
        } else if (acquiredSlot) {
          await markSlotStartUnconfirmed(acquiredSlot, { reason: startError?.code || 'start_error' });
        }
        if (verifySlot && startAttempted) {
          // 核验单启动抛错同样无法确认进程是否已启动，保持占用并交由对账处理，绝不提前回收。
          await markVerifySlotStartUnconfirmed(verifySlot, { reason: startError?.code || 'start_error' });
        }
        throw startError;
      }
      if (acquiredSlot) {
        if (started.job_id && !isStartOutcomeUnknown(started) && started.status === 'running') {
          await bindJobSlot(acquiredSlot, started);
        } else if (isStartOutcomeUnknown(started)) {
          // 启动结果未知（unknownState / runner_timeout 等）：绝不回收，保持占用并标成待确认。
          await markSlotStartUnconfirmed(acquiredSlot, {
            jobId: started?.job_id ?? null,
            reason: started?.error_kind || started?.status || 'start_unconfirmed',
          });
        } else if (started.job_id && ['completed', 'failed', 'cancelled'].includes(started.status)) {
          await bindJobSlot(acquiredSlot, started);
          if (started.status === 'failed' || started.status === 'cancelled') {
            await releaseUnstartedSlot(acquiredSlot, { expectedOwner: acquiredSlot.owner, confirmedTerminal: started });
          }
        } else if (!started.job_id && ['failed', 'cancelled'].includes(started.status)) {
          // 无 job_id 的明确启动失败：仍先向 runner 核对无在跑任务，确认没启动才回收，否则标待确认。
          const notStarted = await confirmJobNotStartedInRunner(acquiredSlot);
          if (notStarted) {
            await releaseUnstartedSlot(acquiredSlot, { expectedOwner: acquiredSlot.owner, confirmedNotStarted: true });
          } else {
            await markSlotStartUnconfirmed(acquiredSlot, { reason: started?.error_kind || 'start_unconfirmed' });
          }
        } else {
          await markSlotStartUnconfirmed(acquiredSlot, { jobId: started?.job_id ?? null, reason: 'start_unconfirmed' });
        }
      }
      if (verifySlot) {
        if (started.job_id && !isStartOutcomeUnknown(started) && started.status === 'running') {
          await bindVerifySlot(verifySlot, started);
        } else if (isStartOutcomeUnknown(started)) {
          await markVerifySlotStartUnconfirmed(verifySlot, {
            jobId: started?.job_id ?? null,
            reason: started?.error_kind || started?.status || 'start_unconfirmed',
          });
        } else if (started.job_id && ['completed', 'failed', 'cancelled'].includes(started.status)) {
          await bindVerifySlot(verifySlot, started);
          if (started.status === 'failed' || started.status === 'cancelled') {
            await releaseVerifySlot(verifySlot, { jobId: started.job_id, confirmedTerminal: started });
          }
        } else if (!started.job_id && ['failed', 'cancelled'].includes(started.status)) {
          const notStarted = await confirmJobNotStartedInRunner(verifySlot);
          if (notStarted) {
            await releaseVerifySlot(verifySlot, { confirmedNotStarted: true });
          } else {
            await markVerifySlotStartUnconfirmed(verifySlot, { reason: started?.error_kind || 'start_unconfirmed' });
          }
        } else {
          await markVerifySlotStartUnconfirmed(verifySlot, { jobId: started?.job_id ?? null, reason: 'start_unconfirmed' });
        }
      }
      if (owner && started.job_id && !unknownState(started) && continuation?.decided_by === 'planner') {
        recordOwnerDecision(owner, started.job_id, continuation);
      }
      if (owner && started.job_id && !unknownState(started)) {
        if (predispatch.length) countCloseout(owner, 'predispatch_warnings', predispatch.length);
        if (args.expect_blocked?.length) countCloseout(owner, 'expect_blocked_items', args.expect_blocked.length);
      }
      rememberDispatch(started.job_id, dispatchedAt);
      if (mainCheckoutBefore && started.job_id) {
        saveMainCheckoutBeforeSnapshot(started.job_id, mainCheckoutBefore);
      }
      await guard.onStarted?.(started);
      rememberJob(started, owner);
    } finally {
      dispatching--;
      if (writer) startingWrites.delete(writer);
      if (overrideSlot) hostConvergenceStarts.delete(overrideSlot);
      if (acquiredSlot && !exec?.signal?.aborted) clearActiveDispatchSlot(acquiredSlot.repo, acquiredSlot.slot_id, acquiredSlot.owner);
      if (guard.verifySlot && !exec?.signal?.aborted) clearActiveDispatchSlot(guard.verifySlot.repo, guard.verifySlot.slot_id, guard.verifySlot.verifyOwner);
    }
    if (exec?.signal?.aborted) {
      const verifySlot = guard.verifySlot ?? null;
      try {
        if (started.job_id) {
          let cancelRes;
          let cancelErr;
          try {
            cancelRes = await conductor.cancel(started.job_id, exec.signal);
          } catch (err) {
            cancelErr = err;
          }
          if (acquiredSlot) {
            if (!cancelErr && cancelRes && !cancelUnconfirmed(cancelRes) && ['cancelled', 'failed'].includes(cancelRes.status)) {
              await releaseUnstartedSlot(acquiredSlot, { expectedOwner: acquiredSlot.owner, confirmedTerminal: cancelRes });
            } else if (!cancelErr && cancelRes && !cancelUnconfirmed(cancelRes) && cancelRes.status === 'completed') {
              await settleJobWorktree(cancelRes, exec).catch(() => {});
            } else {
              await markSlotStartUnconfirmed(acquiredSlot, { jobId: started.job_id, reason: 'abort_cancel_unconfirmed' });
            }
          }
          if (verifySlot) {
            if (!cancelErr && cancelRes && !cancelUnconfirmed(cancelRes) && ['cancelled', 'failed', 'completed'].includes(cancelRes.status)) {
              await releaseVerifySlot(verifySlot, { jobId: started.job_id, confirmedTerminal: cancelRes });
            } else {
              await markVerifySlotStartUnconfirmed(verifySlot, { jobId: started.job_id, reason: 'abort_cancel_unconfirmed' });
            }
          }
          if (cancelErr) throw cancelErr;
        } else {
          if (acquiredSlot) await markSlotStartUnconfirmed(acquiredSlot, { reason: 'aborted' });
          if (verifySlot) await markVerifySlotStartUnconfirmed(verifySlot, { reason: 'aborted' });
        }
      } finally {
        if (acquiredSlot) clearActiveDispatchSlot(acquiredSlot.repo, acquiredSlot.slot_id, acquiredSlot.owner);
        if (verifySlot) clearActiveDispatchSlot(verifySlot.repo, verifySlot.slot_id, verifySlot.verifyOwner);
      }
      exec.signal.throwIfAborted();
    }
    // 写入范围重叠的写任务被写锁串行执行；派单时说清前面排着几单，免得规划端把重叠的改动拆成多单并行派
    // （2026-11-22 一个会话在同一目录并行派写任务，等锁超过 60 秒的有 20 单，最长 37 分钟）。scope 不重叠的写单不互锁，不提示。
    let queueLine;
    if (args.write === true && started.status === 'running' && started.job_id) {
      const listFilter = routing?.worktree_lock_base ? { status: 'running', limit: 50 } : { cwd, status: 'running', limit: 50 };
      const page = await conductor.list(listFilter, exec?.signal).catch(() => undefined);
      const hostAccess = args.host_access ?? (cfg.defaultHostAccess === true);
      const roots = writeLockRoots(cwd, hostAccess ? 'danger-full-access' : 'workspace-write', args.scope, args.writable_roots, routing);
      const ahead = (Array.isArray(page?.jobs) ? page.jobs : []).filter(job => job.job_id !== started.job_id && job.context?.write === true &&
        writeLockRoots(job.cwd ?? cwd, job.sandbox, job.scope_paths ?? job.scope, job.task_options?.writable_roots, job.context?.routing ?? job.context)
          .some(r => roots.some(m => under(r, m) || under(m, r))));
      const mine = ahead.filter(job => owns(exec?.agent?.id, job.context?.owner)).map(job => job.job_id);
      if (ahead.length) queueLine = `有 ${ahead.length} 单写入范围与这一单重叠的写任务在跑或排队${mine.length ? `（本会话的：${mine.join('、')}）` : ''}，` +
        '写锁让这一单排在它们后面串行执行。重叠的改动合并进一单，或等前一单结束再派；要并行就把各单 scope 分到互不重叠的路径。';
    }
    const label = `Codex ${started.job_id} · ${taskLine(args, 40)}`;
    let value;
    if (started.status === 'running' && started.job_id) {
      const bg = background(started.job_id, exec, finish, label, exec?.agent?.id);
      try {
        value = await collect(started.job_id, bg, bg ? 0 : (args.wait_seconds ?? cfg.waitSeconds), exec?.signal);
      } catch (error) {
        if (!bg && exec?.signal?.aborted) await conductor.cancel(started.job_id, exec.signal);
        throw error;
      }
    } else {
      value = withReport(started);
    }
    const verifyContinue = Boolean(verificationOf && !guard.automaticSource && !guard.otherRunningExec);
    const shown = value.rendered ? await verifyRendered(value, exec)
      : notifyOnDone(await finish(value), exec, finish, { omitWait: verifyContinue });
    const key = shown.rendered ? 'rendered' : 'next';
    const quotaCapLine = quotaCap ? formatQuotaCapLine(quotaCap) : undefined;
    const applyVerifyContinue = verifyContinue && shown.status === 'running' && shown.job_id && !shown.rendered;
    const verifyContinueLine = applyVerifyContinue ? verifyContinueHint(shown.job_id) : undefined;
    let shownBase = shown[key];
    if (applyVerifyContinue) {
      const waitText = waitForJob(shown.job_id);
      if (typeof shownBase === 'string' && shownBase.includes(waitText)) {
        shownBase = shownBase.replace(waitText, '');
      }
    }
    const lines = [standingLine, lockLine, worktreeLine, modelLine, effortLine, quotaLine, quotaCapLine, queueLine, ...predispatch]
      .filter(line => line && !shownBase?.includes(line));
    const renderedNext = [standingLine, ...predispatch].filter(Boolean).join('\n');
    const combined = [verifyContinueLine, shownBase, ...lines].filter(Boolean).join('\n');
    return { ...shown,
      ...(guard.fallbackOf ? { engine: started.engine ?? started.task_options?.engine ?? shown.engine ?? shown.task_options?.engine ?? engine } : {}),
      ...(quotaCap ? { gemini_quota_cap: quotaCap } : {}),
      ...(shown.rendered && renderedNext ? { next: [shown.next, renderedNext].filter(Boolean).join('\n') } : {}),
      ...(combined !== shown[key] ? { [key]: combined } : {}) };
  }

  const waitSecondsDescription = `未登记 Harness 后台任务时最多等待的秒数，默认 ${cfg.waitSeconds}。` +
    '登记成功时直接返回任务号；' + WAIT_GUIDANCE + '未登记后台时中止派单的同步等待仍会取消该 Codex 任务。';
  const engineParameter = { ...ENGINE_PARAMETER, description: engineGuidance(cfg) };
  const engineName = engine => engine === 'gemini' ? 'Gemini' : 'Codex';
  const verifyEngineGuide = cfg.verifyEngine
    ? `核验引擎固定为 ${engineName(cfg.verifyEngine)}，传 engine 会被忽略。`
    : cfg.lockEngine ? engineGuidance(cfg)
      : cfg.crossEngineVerify === false ? '核验默认沿用原任务引擎；可用 engine 显式选择 Codex 或 Gemini。'
        : cfg.gemini?.command ? '核验默认换另一引擎：Codex 任务用 Gemini，Gemini 任务用 Codex；可用 engine 显式选择。'
          : '核验默认用 Codex；可用 engine 显式选择已配置的引擎。';
  const verifyEngineParameter = { ...ENGINE_PARAMETER, description: verifyEngineGuide };
  const runTool = {
    ...PRESENT.codex_run,
    presentCall: (args) => PRESENT.codex_run.presentCall({ host_access: cfg.defaultHostAccess === true, ...args }),
    name: 'codex_run',
    description: '把任务交给 Codex 或 Gemini。' + engineGuidance(cfg) + WAIT_GUIDANCE + TASK_TIMEOUT_GUIDANCE +
      '同一任务书连续失败时不要原样重派，先读失败回执，按失败类别处理。' +
      (cfg.convergenceGuard ? '同一交付链连续两轮卡在相同条目且参数未变时，仅凭 rerun_after_change 最多再试一次。' : '') +
      '一单一个可独立验收的结果，超过 8 条按共同前置拆单；彼此独立、各自可验收的工作可以拆成多单并行。' +
      '写锁按写入范围加：主机访问写单只锁声明的 scope，scope 互不重叠的写单可同时跑；scope 重叠的写单，以及没写 scope 或沙箱写单（锁整个任务目录）串行执行。路径、平台和参数适配在原授权内处理。' +
      (cfg.worktree.repos.length ? (cfg.worktree.perJob
        ? `在 ${cfg.worktree.repos.join('、')} 里，已开启每单独立 git worktree（perJob=true）：新对话先建对话集成分支 conv/<tag>，每张写入单独占独立槽位 _j/<n> 执行并提交，完成后自动并回对话分支；` +
          (cfg.verifyPaused ? 'scope 互不重叠的多张写单（含沙箱模式）可同回复并列派出。' : 'scope 互不重叠的多张写单（含沙箱模式）可同回复并列派出，核验单在原单提交的只读快照槽位运行，不因不重叠写单作废。') +
          `任务书照常写原仓库路径，插件自动改写路径。被忽略的输入文件请列明具体路径，插件按需复制，目录不共享。本对话的单全部${mergeAcceptance}后自动合并回原分支。`
        : `在 ${cfg.worktree.repos.join('、')} 里，新对话的第一单写入会开一个本对话专用的 git worktree，之后本对话的单都在那里执行：` +
          `任务书照常写原仓库路径，插件换成 worktree 路径。被忽略的输入文件请列明具体路径，插件按需复制。写入单成功后自动提交，本对话的单全部${mergeAcceptance}后自动合并回原分支，结果写在 codex_review 回执里。`) : '') +
      '一单最关键、必须实测的 1–3 条写进 must_verify。' +
      '派单前核对授权。要交文件或启动会落盘的程序就用 write=true。scope 列全写入路径，沙箱模式下把 cwd 外的可写目录列入 writable_roots。' +
      '真机、网络和宿主能力列入前置条件，需主机访问时按配置和授权设置 host_access。' +
      '教程终检与补目录导航同单，write=true，scope 只含目录页，正文与素材只读。Codex 逐条回报验收，列出偏差和范围外改动。' +
      (cfg.verifyPaused ? '核验已暂停，completed 后按执行报告逐条验收，注明没有独立核验。'
        : cfg.plannerReads === 'products' ? 'completed 后先机械核对产物、出处和数字，内容是否属实用 codex_verify，' : 'completed 后你要逐条只读核验，') +
      (cfg.ownerDecisions === 'planner' ? '原任务有待决定阻塞时按常设授权用 codex_continue 提交 answers 或 resolution；'
        : cfg.plannerAnswers ? PLANNER_ANSWERS + '原任务有阻塞问题时用 codex_continue 提交 answers；' : '原任务需要用户回答时先询问，再用 codex_continue；') +
      (cfg.lockEngine && cfg.defaultEngine === 'gemini' ? '返工用 codex_continue(job_id)，不要传 resume。' : '其他返工可带 resume=工具真实返回的 thread_id；新任务省略 resume。') +
      (cfg.closeoutGuard === false ? '' : cfg.verifyPaused ? '待收尾事项会挡住新开 codex_run，先验收或续接。'
        : `待收尾事项会挡住新开 codex_run，含只读单；可核验或续接。所有待验收任务都正由首次核验处理（核验在跑或由本单 verify_previous 发起）且无其他返工欠账时，容量足够、写入不重叠且依赖链不超过 ${SPECULATIVE_DEPTH} 层未验收即放行。`) + '写锁被占用时会自动排队，用原 job_id 等待；codex_cancel 可取消排队，不要重复派活。' +
      '汇报格式由插件固定为 JSON，task/acceptance 里不要规定末行结论行之类的版式。' +
      (cfg.verifyPaused ? '' : 'verify_previous 可在派这一单的同时只读核验上一单（写入范围重叠时拒绝）。') +
      (cfg.gemini ? '源码改动和素材笔记用 codex_run；教程、文档正文用 gemini_write，一章一章做。' : '') +
      (cfg.allowHostAccess === true
        ? (cfg.defaultHostAccess === true
          ? '当前默认以 danger-full-access 运行：省略 host_access 也没有沙箱，可以启动 Windows 程序及访问主机网络；resume 同样生效。host_access=false 可为单次任务恢复沙箱。'
          : '任务需要启动 Windows 程序（pwsh.exe、ssh.exe、Hyper-V 命令等）或连接 Hyper-V 虚拟机时传 host_access=true；不传时 WSL 里的 Codex 启动不了 Windows 程序。')
        : cfg.runnerMode === 'native' ? '当前使用 Windows 原生 Codex，命令仍受任务沙箱限制。'
        : 'WSL 里的 Codex 启动不了 Windows 程序（pwsh.exe、Hyper-V 命令等），不要把需要 Windows 运行时的检查写进 task/acceptance，这类检查你自己跑。'),
    parameters: {
      type: 'object',
      properties: {
        engine: engineParameter,
        task: { type: 'string', description: '完整任务：目标、相关文件路径、约束和背景。Codex 看不到本对话，必须写全。' },
        acceptance: { type: 'array', minItems: 1, items: { type: 'string' }, description: '至少 1 条，每条去除首尾空白后至少 4 个字符。只写结果、正常观测入口和预期值，只要求本轮可取得的证据。' +
          '哈希、校验和、逐文件枚举、纳秒时间戳、过程进度文件及全程零写入或零外发的证明，仅在涉及数据完整性、身份真实性、备份恢复或安全边界时要求，并写明用途。' },
        must_verify: { type: 'array', items: { type: 'integer', minimum: 1 }, description: cfg.verifyPaused
          ? '执行端必须实测并在报告中写明依据的验收条目编号（从 1 起）。' : '必须实测的验收条目编号（从 1 起）；记 met 前用 codex_verify 独立核验。' },
        acceptance_needs: ACCEPTANCE_NEEDS,
        expect_blocked: EXPECT_BLOCKED,
        ...(cfg.dispatchConsistency ? { required_writes: { type: 'array', items: { type: 'string' },
          description: '执行必须写入的文件或目录。插件对照 write、明确的只读约束和 scope；本字段不增加授权。' } } : {}),
        write: { type: 'boolean', description: '必填。true 允许 Codex 修改任务目录及 writable_roots 指定目录里的文件（使用沙箱时为 workspace-write）；' +
          'false 只读调查：新开的只读任务不留会话，事后不能 resume；带 resume 追问写任务线程时仍可续跑' +
          `${cfg.allowHostAccess === true ? '，带 host_access=true 时也会保留会话' : ''}。生成或删除文件、改变远端状态也需 true，按授权在 scope/task 写明目标。不得同时要求写入和禁止写入。` },
        ...(cfg.allowHostAccess === true ? { host_access: { type: 'boolean', default: cfg.defaultHostAccess === true,
          description: 'true 时 Codex 在沙箱外运行（danger-full-access），' +
          '可以通过 WSL interop 启动 Windows 程序（pwsh.exe、ssh.exe、Hyper-V 命令）、连接 Hyper-V 虚拟机；write 仍决定能否改动（文件、虚拟机、网络和系统状态）：' +
          '要启动/停止/新建虚拟机，或运行会建、改虚拟机的脚本，也要传 write=true，否则 Codex 只做只读调查。不再有沙箱，只靠提示约束。' +
          (cfg.defaultHostAccess === true ? '当前默认 true，新任务和 resume 都可省略；false 为本次任务恢复沙箱。' : '只在任务需要时传。') } } : {}),
        scope: { type: 'array', items: { type: 'string' }, description: '允许改动的文件或目录（相对任务目录或绝对路径）。覆盖获准的启动必写路径、临时脚本、备份和复制目的地等全部写入目标。必需写入超出授权时，先澄清再派单。' +
          '不展开通配符；动态命名的备份须在派活前确定具体文件名并列入 scope。' +
          '它不增加沙箱写权限；给了就写进约束，完成后在 out_of_scope 里列出范围外的改动。' },
        writable_roots: { type: 'array', items: { type: 'string' }, description: '本次任务在 cwd 以外需要写入的已有目录（Windows 路径或 /mnt/...）；需要 write=true。' +
          'workspace-write 沙箱会额外允许写入这些目录，scope 仍须列出所有允许修改的目标。仅对本次调用生效；host_access=true 时已无沙箱，不需要此参数。' },
        cwd: { type: 'string', description: '任务目录（Codex 在这里运行，write=true 时可写；沙箱内的额外可写目录用 writable_roots 指定），Windows 路径或 /mnt/... 都可以。' +
          '不传时：会话工作区属于配置里带 cwd 的 workspaces 条目，就用那个 cwd，否则用当前会话工作区。' +
          '只在 task 里写目标目录不会切换任务目录，要处理哪个目录就传哪个 cwd。' },
        resume: { type: 'string', description: runEngine({ resume: true }, cfg) === 'gemini'
          ? '执行端已锁定为 Gemini，不能填写（Gemini 回执里的 conversation_id 也不能填）：返工、追问或补答阻塞问题都用 codex_continue(job_id)。'
          : '仅在继续已有 Codex 会话时填写工具真实返回的 thread_id；新任务省略，不要生成编号或填写 DSH 会话号、job_id。原任务补答阻塞问题时用 codex_continue(job_id)。' },
        rerun_after_change: RERUN_AFTER_CHANGE,
        fresh: { type: 'boolean', description: '只配合 resume：不传时原线程很大就开新线程（你的任务原文前附上一轮交接内容），否则沿用原线程；true 强制开新线程，false 强制沿用。' },
        verify_previous: { type: 'string', description: cfg.verifyPaused ? VERIFY_PAUSED : '可选：一个已结束任务的 job_id，派这一单的同时只读核验它；这一单可写且写入范围与它的产物或 scope 重叠时拒绝。' },
        builds_on: { type: 'array', items: { type: 'string' }, description: '可选：这一单要用到其结果、但还没验收的任务的 job_id。任务书已写明它的任务号或产物路径、' +
          '或 scope 与它的产物重叠时插件会自动记上；依赖只在任务书里换了说法（如“上一单的结论”）时才需要填。上游返工后这一单要据此复核。' },
        use_user_config: { type: 'boolean', description: '加载 WSL Codex 自己配置的 MCP 和 hooks（任务要用到这些工具时），启动更慢。' },
        model: { type: 'string', description: '可选，显式指定本次任务的模型。' },
        effort: { type: 'string', enum: EFFORTS, description: `推理强度。默认：write=true 时 ${cfg.effort || 'Codex 配置里的值'}，只读时 ` +
          `${cfg.readOnlyEffort || cfg.effort || 'Codex 配置里的值'}${cfg.model ? `（模型 ${cfg.model}）` : ''}。简单任务可调低以加快速度。` },
        effort_reason: { type: 'string', enum: EFFORT_REASONS, description: '提高推理强度的原因：并发或锁、跨会话状态、安全边界、数据迁移、上一轮实现需返工。effortOverride=raise-only-listed 时提高强度必填。' },
        timeout_seconds: TASK_TIMEOUT_PARAMETER,
        wait_seconds: { type: 'integer', description: waitSecondsDescription },
        intent_id: { type: 'string', description: '本单归属的目的编号（如 I1）。写入单需先确保本对话已有未完成目的（尚无目的或现有目的已完成/待合并时先调 codex_intent(action="open") 开新目的）；仅当恰好有 1 个未完成工作状态的目的时可省略并自动归属，其余写入单必填。' },
        supersedes_job_id: { type: 'string', description: '可选（仅 write=true）：显式声明本单重做并替代同一目的下某个不可续接的零产物失败写单（如 model_refused 且槽位已回池 idle）；若该失败单仍有保留槽位，请改用 cwd 指向保留槽位原地复用，不要传本参数。' },
      },
      required: ['task', 'acceptance', 'write'],
    },
    output: OUTPUT,
    async execute(args, exec) {
      checkEngine(args?.engine);
      if (args?.resume && runEngine(args, cfg) === 'gemini') {
        throw new Error(cfg.lockEngine ? 'codex_run: 执行端已锁定为 Gemini，不能 resume Codex 线程。返工用 codex_continue(job_id)，插件会把上轮交接带给 Gemini。'
          : 'Gemini 续接请用 codex_continue(job_id)，由 runner 取得准确的 conversation_id');
      }
      if (Object.hasOwn(args ?? {}, 'host_access') && cfg.allowHostAccess !== true) {
        throw new Error('codex_run: 插件配置没有开启 allowHostAccess，不能传 host_access');
      }
      const unknown = Object.keys(args ?? {}).filter(key => !Object.hasOwn(runTool.parameters.properties, key));
      if (unknown.length) throw new Error(`codex_run: 未知参数 ${unknown.join(', ')}；codex_run 的任务正文写在 task，不是 prompt/message/content`);
      // 社交补采要等引擎单返回、读完 source_status 再按缺口派（e2e5 两单同一步派出）；同一步里不论先后都拦。只有社交补采单才 await。
      if (researchSocialTask(args.task)) {
        const engines = sameStepEngine(exec?.agent?.session?.log) ? ['（这一步同时派出的）'] : await runningResearchEngines(exec);
        if (engines.length) {
          throw new Error(`codex_run: 本会话的 last30days 引擎单 ${engines.join('、')} 还在跑或正在派出。` +
            '先等引擎单返回、读完 source_status，再按缺口补社交；现在不派社交补采单。');
        }
      }
      // 只在可能是读回单时才 await，免得普通派单多让出一拍、打乱与 gemini_write 的启动互斥。
      const readback = readbackCandidate(args) ? await readbackRefusal(args, exec) : undefined;
      if (readback) throw new Error(readback);
      if (args.fresh !== undefined && typeof args.fresh !== 'boolean') throw new Error('codex_run: fresh 必须是布尔值');
      if (args.builds_on !== undefined && !(Array.isArray(args.builds_on) && args.builds_on.every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)))) {
        throw new Error('codex_run: builds_on 必须是 runner job_id 数组');
      }
      if (args.model !== undefined && (typeof args.model !== 'string' || !args.model.trim())) throw new Error('codex_run: model 必须是非空字符串');
      // 配置的模型带提供方前缀时，网关按前缀选通道；3 单裸名 gpt-6.2 被转到未登录的通道，各自重试了 10 分钟。
      if (args.model && runEngine(args, cfg) === 'codex' && cfg.model?.includes('/') && !args.model.includes('/')) {
        throw new Error(`codex_run: model 要带提供方前缀，例如 ${cfg.model.split('/')[0]}/${args.model}；裸模型名会被网关转到其他通道。省略 model 则用配置的 ${cfg.model}。`);
      }
      const verifyPrevious = args.verify_previous === undefined ? null : await verifyPreviousCheck(args.verify_previous, args, exec, 'codex_run');
      // resume 的线程若已被开新线程的续接接替，改接最新的线程；再按大小决定是否开新线程。查询失败时照旧沿用原线程。
      let thread = null;
      const threadLookedUp = args.resume && (cfg.modelAB.enabled || args.fresh !== undefined || (cfg.continueFreshAboveTokens ?? 0) > 0);
      if (threadLookedUp) {
        try { thread = await runThread(args, exec); } catch { exec?.signal?.throwIfAborted(); }
      }
      if (thread && thread.parent_thread_id !== args.resume) args = { ...args, resume: thread.parent_thread_id };
      const parent = thread?.parent_job_id && (thread.mode === 'fresh' || cfg.modelAB.enabled)
        ? await previousJob(thread.parent_job_id, exec) : undefined;
      let fresh;
      if (thread?.mode === 'fresh') {
        if (!parent) Object.assign(thread, { mode: 'resume', reason: 'parent_unreadable' });
        else fresh = { brief: previousRoundBrief(parent),
          continuation: { parent_job_id: thread.parent_job_id, answers: [], resolution: '' } };
      }
      const guard = { parent };
      const resolvedIntentId = await resolveDispatchIntentId({
        owner: exec?.agent?.id,
        intentId: args.intent_id,
        write: args.write === true,
        tool: 'codex_run',
        parent,
        signal: exec?.signal,
        exec,
        cwd: taskCwd(args, sessionCwd(exec), cfg.workspaces),
        scope: args.scope,
        guard,
      });
      let explicitSupersedesJobId = null;
      if (args.supersedes_job_id !== undefined) {
        if (typeof args.supersedes_job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args.supersedes_job_id.trim())) {
          throw new Error('codex_run: supersedes_job_id 必须是有效的 runner job_id。');
        }
        if (args.write !== true) {
          throw new Error('codex_run: supersedes_job_id 仅可用于写入单（write=true）。');
        }
        const supId = args.supersedes_job_id.trim();
        const callerOwner = exec?.agent?.id;
        const supJob = await conductor.waitJob(supId, 0, exec?.signal);
        if (!supJob || supJob.error_kind === 'unknown_job' || isStartOutcomeUnknown(supJob)) {
          throw new Error(`codex_run: 找不到要替代的任务 ${supId} 或其状态不可读。`);
        }
        const supOwner = supJob.context?.owner;
        if (!callerOwner || !supOwner || !owns(callerOwner, supOwner)) {
          throw new Error(`codex_run: supersedes_job_id（${supId}）不属于当前会话（含交接链），拒绝跨会话替代。`);
        }
        if (supJob.context?.verification_of || supJob.context?.write !== true) {
          throw new Error(`codex_run: supersedes_job_id（${supId}）不是写入执行单，不能替代。`);
        }
        const supExecStatus = supJob.execution_status ?? supJob.status;
        if (supExecStatus !== 'failed') {
          throw new Error(`codex_run: supersedes_job_id（${supId}）当前状态为 ${supExecStatus}，不是失败单，不能替代。`);
        }
        if (!isUncontinuableFailedJob(supJob)) {
          throw new Error(`codex_run: supersedes_job_id（${supId}）属于可续接失败单，请用 codex_continue(${supId}) 续接修复，不要另派新单替代。`);
        }
        const supIntentId = canonicalIntentId(intentStore.resolveJobIntentId(callerOwner, supJob, { aliases })) || null;
        const curIntentId = canonicalIntentId(resolvedIntentId) || null;
        if (supIntentId !== curIntentId) {
          throw new Error(
            `codex_run: supersedes_job_id（${supId}）归属目的 ${supIntentId ?? '无'}，与本单目的 ${curIntentId ?? '无'} 不一致，拒绝跨目的替代。`,
          );
        }
        const blockingTargetSlot = jobWorktreesFile
          ? allJobSlots().find((s) =>
            s &&
            BLOCKING_SLOT_STATUSES.has(s.status) &&
            (s.job_id === supId || s.retained_job_id === supId))
          : null;
        if (blockingTargetSlot) {
          const intentHint = supIntentId ? `, intent_id: ${JSON.stringify(supIntentId)}` : '';
          throw new Error(
            `codex_run: 失败单 ${supId} 仍有保留/占用槽位 ${blockingTargetSlot.slot_id}（${blockingTargetSlot.path}，状态 ${blockingTargetSlot.status}${blockingTargetSlot.retained_reason ? `:${blockingTargetSlot.retained_reason}` : ''}），禁止用 supersedes_job_id 绕过；` +
            `请改用 codex_run(write: true${intentHint}, cwd: ${JSON.stringify(blockingTargetSlot.path)}, ...) 原地复用该槽位收尾。`,
          );
        }
        explicitSupersedesJobId = supId;
      }
      const dagMeta = exec?.[dagDispatchSymbol];
      if (dagMeta) guard.automaticSource = dagMeta.automaticSource;
      const baseRouting = {
        ...(routingOf(thread, verifyPrevious ? args.verify_previous : undefined) ?? {}),
        ...(resolvedIntentId ? { intent_id: resolvedIntentId } : {}),
        ...(explicitSupersedesJobId ? { supersedes_job_id: explicitSupersedesJobId } : {}),
        ...(dagMeta ? {
          dag_id: dagMeta.dagId,
          dag_node_id: dagMeta.nodeId,
          dag_dispatch_token: dagMeta.dispatchToken,
          ...(dagMeta.forceHighRisk ? { high_risk: true } : {}),
        } : {}),
      };
      const { intent_id: _droppedIntentId, supersedes_job_id: _droppedSupersedesId, ...runArgs } = args;
      const route = retainThreadModel(runArgs, parent, Object.keys(baseRouting).length ? baseRouting : undefined);
      const value = await dispatch(route.args, exec, undefined, args.task, undefined, fresh, route.routing, guard);
      const deferred = guard.deferred && value.job_id ? guard.deferred : null;
      if (deferred) countCloseout(exec?.agent?.id, 'deferred_dispatch');
      const threadLine = !thread ? '' : thread.mode === 'fresh'
        ? `已开新线程（原线程 ${thread.parent_thread_id}，上一轮任务 ${thread.parent_job_id}${thread.parent_last_input_tokens ? `，原线程上次请求约 ${thread.parent_last_input_tokens} 输入 token` : ''}），` +
          `新任务 ${value.job_id ?? '（见上）'}；任务里附了上一轮交接内容。之后的返工请对新任务 ${value.job_id ?? ''} 调 codex_continue，不要再 resume 原线程。`
        : thread.superseded_threads ? `线程 ${thread.superseded_threads[0]} 已由新线程接续，本次改为接续线程 ${thread.parent_thread_id}（任务 ${thread.parent_job_id}）。` : '';
      const verify = verifyPrevious && value.job_id ? await startVerifyPrevious(args.verify_previous, exec) : null;
      const deferredIds = (deferred?.job_ids ?? [deferred?.job_id]).join('、');
      const deferLine = !deferred ? '' : deferred.via === 'verify_previous' && verify?.error
        ? `任务 ${deferred.job_id} 还没有验收，本该由随本单派出的核验处理，但核验没有派出；再派新任务会被拒，先 codex_verify ${deferred.job_id}。`
        : guard.parkedReview ? `任务 ${deferredIds} 的挂起复核会在核验结束后判定，这一单先放行。`
        : deferred.via === 'rework_running'
          ? `任务 ${deferredIds} 正在返工，这一单写入范围不重叠，先放行；返工及核验结束后要先对 ${deferredIds} 记 codex_review，才能再派新任务。`
        : deferred.rework_ids?.length
          ? `任务 ${deferredIds} 还没有验收，因为它们都在返工中、核验中或随本单派出核验，这一单先放行；结束后要先对 ${deferredIds} 记 codex_review（或记 needs_changes 并返工），才能再派新任务。`
        : `任务 ${deferredIds} 还没有验收，因为${deferred.job_ids ? '它们的核验都在跑或随本单派出' : `它的核验${deferred.via === 'running' ? '正在跑' : '随本单派出'}`}，这一单先放行；` +
          `核验结束后要先对 ${deferredIds} 记 codex_review（或记 needs_changes 并返工），才能再派新任务。`;
      const hints = [threadLine, verify?.line, deferLine, acceptanceHint(args), handoverHint(exec?.agent)].filter(Boolean).join('\n');
      const { line: _verifyLine, ...verifyResult } = verify ?? {};
      const shown = { ...value, ...(thread ? { continuation_thread: thread } : {}), ...(verify ? { verify_previous: verifyResult } : {}),
        ...(deferred ? { closeout_deferred: deferred } : {}) };
      const out = hints ? { ...shown, next: shown.next ? `${shown.next}\n${hints}` : hints } : shown;
      if (exec?.[batchDispatchSymbol] || exec?.[dagDispatchSymbol]) return out;
      const idleLine = await geminiIdleSlotLine(exec?.signal, shown.gemini_quota_cap);
      return withIdleSlotLine(out, idleLine, { stripWhenEmpty: Boolean(cfg.gemini?.command) });
    },
  };
  // 待交调研报告：会话派出调研采集单后置上，最终答复通过格式检查或用户叫停时清除；连同每回合的退回次数存进状态目录，
  // 重载、重启后照常生效。用户中途插话或自动续跑都不重置。
  const researchFile = stateDirectory && path.join(stateDirectory, 'research-pending.json');
  const researchPending = new Map((() => {
    try { return Object.entries(JSON.parse(readFileSync(researchFile, 'utf8'))); }
    catch (error) {
      if (researchFile && error.code !== 'ENOENT') ctx.logger?.warn?.(`[codex-conductor] 读取待交调研报告失败：${error.message}`);
      return [];
    }
  })());
  const saveResearch = () => {
    if (!researchFile) return;
    try { writeJsonAtomic(researchFile, Object.fromEntries(researchPending)); }
    catch (error) { ctx.logger?.warn?.(`[codex-conductor] 保存待交调研报告失败，标记仍在内存中：${error.message}`); }
  };
  // 0.9.225 留下的条目没有 since，按 0 会退回读整目录、读满 16MB 就不退回的旧行为（0.9.226 审查建议 3）。加载时先用加载时间兜住，
  // 再从 runner 派单记录取本会话最早的调研单开始时间补上；取不到就保持加载时间，写一行日志。
  const legacyResearch = [...researchPending].filter(([, entry]) => entry && !Number.isFinite(entry.since));
  if (legacyResearch.length) {
    const loadedAt = Date.now() - 1000;
    for (const [, entry] of legacyResearch) entry.since = loadedAt;
    saveResearch();
    (async () => {
      for (const [owner, entry] of legacyResearch) {
        let first;
        try {
          // shortcut: 只看最近 100 单，会话派单更多时最早的调研单可能不在里面，since 偏晚；遇到这种会话再翻页。
          const page = await conductor.list({ owner, also_owners: aliases.predecessors(owner), limit: 100 });
          const jobs = (Array.isArray(page?.jobs) ? page.jobs : [])
            .filter(job => Number.isFinite(job.started_at) && !job.context?.verification_of && owns(owner, job.context?.owner))
            .sort((a, b) => a.started_at - b.started_at);
          for (const job of jobs) {
            const full = await conductor.waitJob(job.job_id, 0);
            if (researchTask(full?.context?.task)) { first = job.started_at * 1000; break; }
          }
        } catch {}
        if (researchPending.get(owner) !== entry) continue;
        if (first === undefined) {
          ctx.logger?.warn?.(`[codex-conductor] 待交调研报告 ${owner} 没有 since，派单记录里找不到调研单，原话核对按插件加载时间起算`);
        } else if (first - 1000 < entry.since) {
          entry.since = first - 1000;
          saveResearch();
        }
      }
    })();
  }
  const runExecute = runTool.execute;
  runTool.execute = async function (args, exec) {
    if (cfg.verifyPaused && args?.verify_previous !== undefined) throw new Error(VERIFY_PAUSED);
    const owner = exec?.agent?.id;
    const started = Date.now();
    const value = await runExecute.call(this, args, exec);
    // 派过调研采集单的会话，之后派的单（综述单等）也记下产物位置，供来源原话逐字核对。since 是第一次派调研单的时间，核对只读这之后改过的文件。
    if (owner && value?.job_id && (researchTask(args?.task) || researchPending.has(owner))) {
      // 文件时间戳按系统时钟节拍记（Windows 约 16ms），比派单时刻早 1 秒算起。
      const entry = researchPending.get(owner) ?? { outputs: [], since: started - 1000 };
      const output = researchEngineTask(args.task) && engineOutputPath(args.task, args.cwd ?? value.cwd);
      if (output && !entry.outputs.includes(output)) entry.outputs.push(output);
      if (researchTask(args.task)) {
        entry.dirs = [...new Set([...(entry.dirs ?? []), ...researchOutputDirs(args, value.cwd)])].slice(-50);
      } else {
        // 后续单只取 required_writes 所在目录，scope 只有一个本会话新建的目录时也取（综述单常不写 required_writes，e2e10 seq 228）；
        // 改代码的单 scope 是已有的仓库，不取（0.9.225 审查）。验收时 runner 回报了写入文件，就改用那份列表（researchReviewed）。
        const scope = singleScopeDir(args, value.cwd);
        const dirs = [...researchOutputDirs(args, value.cwd, true), ...(scope && createdSince(scope, entry.since ?? 0) ? [scope] : [])];
        // 综述单 scope 里写明的 .md 是报告副本的候选（e2e11 把副本写进会话目录），验收后和报告相同的才放开读。
        const copies = researchSummaryTask(args) ? summaryReports({ ...args, required_writes: args.scope }, value.cwd) : [];
        entry.jobs = { ...entry.jobs, [value.job_id]: { dirs: [...new Set(dirs)],
          ...(researchSummaryTask(args) ? { summary: true, reports: summaryReports(args, value.cwd) } : {}), ...(copies.length ? { copies } : {}) } };
      }
      if (entry.jobs) entry.jobs = Object.fromEntries(Object.entries(entry.jobs).slice(-50));
      if (!researchPending.has(owner) && researchPending.size >= 500) researchPending.delete(researchPending.keys().next().value);
      researchPending.set(owner, entry);
      saveResearch();
    }
    return value;
  };
  // 后续单记验收时：记下 runner 回报的实际写入文件（优先于按 scope 猜的目录）；综述单通过验收时记下已验收和报告路径。
  // 返工的续接单沿用原单的记录。
  function researchReviewed(owner, jobId, source, status) {
    const entry = researchPending.get(owner);
    const job = entry?.jobs?.[jobId] ?? entry?.jobs?.[source?.context?.continuation?.parent_job_id];
    if (!job) return;
    const next = { ...job };
    const files = source?.files_changed;
    const cwd = typeof source?.cwd === 'string' ? source.cwd.replace(/^\/mnt\/([a-z])(?=\/|$)/i, (_m, d) => `${d}:`) : '';
    if (Array.isArray(files) && (source.files_changed_total ?? files.length) === files.length && /^[A-Za-z]:[\\/]/.test(cwd)) {
      const written = files.filter(f => typeof f?.path === 'string' && f.change !== 'deleted' && RESEARCH_TASK_RULES.quoteFiles.test(f.path))
        .map(f => path.win32.resolve(cwd, f.path));
      next.written = [...new Set([...(job.written ?? []), ...written])].slice(-200);
      if (job.summary && next.written.some(f => /\.md$/i.test(f))) next.reports = next.written.filter(f => /\.md$/i.test(f));
    }
    if (job.summary && CLOSED.includes(status)) {
      next.accepted = true;
      // 验收过的报告规划端直接读（e2e11 必须修 1）：记在条目里（重载后照样认），也登记进本会话的产物（答复交完、条目清掉后照样认）。
      next.readable = acceptedReports(next, entry.since ?? 0);
      productReads.add(owner, next.readable);
    }
    entry.jobs = { ...entry.jobs, [jobId]: next };
    saveResearch();
  }
  registerTool(runTool);

  const BATCH_MAX_JOBS = 8;
  const batchExample = '不要把数组写成字符串。示例 {"jobs":[{"task":"只读核对报告中的统计总数","write":false,"acceptance":["总数与明细相符"]}]}';
  const runBatchTool = {
    ...PRESENT.codex_run_batch,
    name: 'codex_run_batch',
    description: `批量派单工具：有 2 张以上互相独立、已经就绪的单时，优先用 codex_run_batch 一次派齐（单批最多 ${BATCH_MAX_JOBS} 项），减少往返并填满并发槽位。` +
      '参数为 jobs 数组，每项参数与 codex_run 完全一样（每张单可各自带 jobs[i].intent_id 挂到不同目的，校验规则与 codex_run 相同）；每一项都走现有 codex_run 的同一条派单路径和全部护栏，不绕过任何预检。' +
      '本会话有 2 个及以上未完成目的、且本批含 2 张及以上写入单时，必须给每张写入单分别写 jobs[i].intent_id（例如 jobs[0].intent_id="I1"、jobs[1].intent_id="I2"），只给顶层 intent_id 会被拒绝；只读单、单目的会话或仅含 1 张写入单的批量不受此限制。' +
      '逐项返回 { index, job_id } 或 { index, error }：某一项被拒不影响其余项，不整批回滚。' +
      '写入范围重叠的项照常派出，由 runner 现有的写锁排队串行执行，并在回执里注明哪几项会因为写锁而排队。',
    parameters: {
      type: 'object',
      properties: {
        jobs: {
          type: 'array',
          minItems: 1,
          maxItems: BATCH_MAX_JOBS,
          description: `待派任务数组（1–${BATCH_MAX_JOBS} 项），每项的参数与 codex_run 完全一致；支持按单写 jobs[i].intent_id 将不同任务挂到不同目的（会话有 2 个及以上未完成目的且本批含 2 张及以上写入单时，每张写入单都必须显式写 jobs[i].intent_id）。${batchExample}`,
          items: runTool.parameters,
        },
        intent_id: { type: 'string', description: '本批任务的默认归属目的编号（如 I1），仅在单项未单独指定 jobs[i].intent_id 时作为默认值。本会话有 2 个及以上未完成目的且本批含 2 张及以上写入单时，每张写入单必须显式写 jobs[i].intent_id（只给顶层 intent_id 会被拒绝）。写入单需先确保本对话已有未完成目的（尚无目的或现有目的已完成/待合并时先调 codex_intent(action="open") 开新目的）；仅当恰好有 1 个未完成工作状态的目的时可省略并自动归属。' },
      },
      required: ['jobs'],
    },
    output: BATCH_OUTPUT,
    async execute(args, exec) {
      if (cfg.verifyPaused && Array.isArray(args?.jobs) && args.jobs.some(job => job?.verify_previous !== undefined)) throw new Error(VERIFY_PAUSED);
      const unknown = Object.keys(args ?? {}).filter(key => key !== 'jobs' && key !== 'intent_id');
      if (unknown.length) throw new Error(`codex_run_batch: 未知参数 ${unknown.join(', ')}；顶层只接受 jobs 数组和可选默认 intent_id（每张单自己的目的编号请写在 jobs[i].intent_id）`);
      if (args?.intent_id !== undefined && (typeof args.intent_id !== 'string' || !args.intent_id.trim())) {
        throw new Error('codex_run_batch: intent_id 必须是有效的目的编号（如 I1）');
      }
      if (!Array.isArray(args?.jobs) || args.jobs.length < 1 || args.jobs.length > BATCH_MAX_JOBS) {
        throw new Error(`codex_run_batch: jobs 必须是包含 1–${BATCH_MAX_JOBS} 项的非空数组。${batchExample}`);
      }
      const owner = exec?.agent?.id;
      const writeItems = args.jobs
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item && typeof item === 'object' && !Array.isArray(item) && item.write === true);
      if (owner && stateDirectory && writeItems.length >= 2) {
        const missingWriteItems = writeItems.filter(({ item }) =>
          typeof item.intent_id !== 'string' || !item.intent_id.trim());
        if (missingWriteItems.length > 0) {
          const resolved = intentStore.resolve(owner, { aliases });
          const active = resolved.intents.filter((i) => i.lifecycle === 'active');
          if (active.length >= 2) {
            const snapshot = await buildSessionIntents({
              sessionId: owner,
              stateDirectory,
              intentStore,
              mergeHealthStore,
              autoResolveStore,
              aliases,
              ctx,
              conductor,
              activeGeminiWrites: [...activeGeminiWrites.values()],
              pendingLegacyConvs: getCachedPendingLegacyConvs(owner),
              signal: exec?.signal,
            });
            const stateById = new Map((snapshot?.intents ?? []).map((item) => [item.id, item]));
            const working = active
              .map((i) => {
                const s = stateById.get(i.id);
                return { ...i, state: s?.state ?? 'queued', state_label: s?.state_label ?? '' };
              })
              .filter((i) => !NON_WORKING_INTENT_STATES.has(i.state));
            if (working.length >= 2) {
              // 与单张 codex_run（resolveDispatchIntentId）的旧分支续接规则保持一致：
              // 若该写入单未传 intent_id（且未传顶层 intent_id），且其目标仓库存在未合并旧 conv 分支，
              // 则豁免多目的守卫以允许在旧分支续接，避免“必须写 intent_id，写了又被旧分支守卫拒”的死结；
              // 显式传空串/null/空白的占位值一律不豁免，整批拒绝。
              const unexemptMissing = [];
              for (const entry of missingWriteItems) {
                if (entry.item.intent_id === undefined && args.intent_id === undefined) {
                  const pendingConvs = await findPendingLegacyConvs(owner, {
                    cwd: taskCwd(entry.item, sessionCwd(exec), cfg.workspaces),
                    scope: entry.item.scope,
                    signal: exec?.signal,
                  });
                  if (pendingConvs.length > 0) continue;
                }
                unexemptMissing.push(entry);
              }
              if (unexemptMissing.length > 0) {
                const intentList = working.map((i) => `${i.id}（${i.tag}${i.state_label ? ` · ${i.state_label}` : ''}）`).join('、');
                const missingList = unexemptMissing.map(({ index }) => `jobs[${index}]`).join('、');
                throw new Error(
                  'codex_run_batch: 本会话有多个目的，批量派单请给每张单分别写 intent_id（例如 jobs[0].intent_id="I1"、jobs[1].intent_id="I2"）。' +
                  `当前有 ${working.length} 个未完成目的：${intentList}；以下写入单未显式写 intent_id：${missingList}。`,
                );
              }
            }
          }
        }
      }
      const batchBroadRefusal = batchBroadScopeRefusal(args.jobs, exec);
      if (batchBroadRefusal) throw new Error(batchBroadRefusal);
      const results = [];
      const dispatchedWriters = [];
      const queued = [];
      const runningIds = [];
      const itemExec = exec ? { ...exec, [batchDispatchSymbol]: true } : { [batchDispatchSymbol]: true };
      for (let index = 0; index < args.jobs.length; index++) {
        exec?.signal?.throwIfAborted();
        const rawItem = args.jobs[index];
        try {
          if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
            throw new Error('codex_run: 每项任务必须是参数对象');
          }
          const item = rawItem.intent_id === undefined && args.intent_id !== undefined
            ? { ...rawItem, intent_id: args.intent_id }
            : rawItem;
          const value = await runTool.execute(item, itemExec);
          if (!value?.job_id) {
            results.push({ index, error: errorText(value?.error ?? value?.error_kind ?? value?.status ?? '未返回 job_id') });
            continue;
          }
          const entry = {
            index,
            job_id: value.job_id,
            status: value.status,
            ...(value.background_job_id !== undefined ? { background_job_id: value.background_job_id } : {}),
          };
          if (value.status === 'running') runningIds.push(value.job_id);
          if (item.write === true) {
            const itemCwd = value.cwd ?? taskCwd(item, sessionCwd(exec), cfg.workspaces);
            const hostAccess = item.host_access ?? (cfg.defaultHostAccess === true);
            const sandbox = value.sandbox ?? (hostAccess ? 'danger-full-access' : 'workspace-write');
            const scope = value.scope_paths ?? value.scope ?? item.scope;
            const writableRoots = value.task_options?.writable_roots ?? item.writable_roots;
            const routing = value.context?.routing ?? value.context;
            const roots = itemCwd ? writeLockRoots(itemCwd, sandbox, scope, writableRoots, routing) : [];
            const batchAhead = roots.length
              ? dispatchedWriters.filter(prev => prev.roots.some(r => roots.some(m => under(r, m) || under(m, r))))
              : [];
            const receiptText = value.rendered ?? value.next ?? '';
            const externalQueued = typeof receiptText === 'string' && receiptText.includes('写锁让这一单排在它们后面串行执行');
            dispatchedWriters.push({ index, job_id: value.job_id, roots });
            if (batchAhead.length || externalQueued) {
              queued.push({
                index,
                job_id: value.job_id,
                behind_indices: batchAhead.map(p => p.index),
                behind_job_ids: batchAhead.map(p => p.job_id),
                ...(externalQueued && !batchAhead.length ? { external: true } : {}),
              });
            }
          }
          results.push(entry);
        } catch (error) {
          if (exec?.signal?.aborted) throw error;
          results.push({ index, error: errorText(error) });
        }
      }
      const succeeded = results.filter(r => r.job_id).length;
      const failed = results.length - succeeded;
      const nextLines = [];
      if (queued.length) {
        const details = queued.map(q => q.behind_job_ids.length
          ? `第 ${q.index} 项（${q.job_id}，与第 ${q.behind_indices.join('、')} 项 ${q.behind_job_ids.join('、')} 重叠）`
          : `第 ${q.index} 项（${q.job_id}，与已有运行中写单重叠）`);
        nextLines.push(`写锁排队提示：${details.join('；')} 会因写入范围重叠而由 runner 写锁排队串行执行。`);
      }
      if (runningIds.length) {
        const waitArgs = runningIds.length === 1
          ? { job_id: runningIds[0], wait_seconds: 3600 }
          : { job_id: runningIds[0], job_ids: runningIds.slice(1), wait_seconds: 3600 };
        nextLines.push(`等待本批运行中任务完成请调 codex_status(${JSON.stringify(waitArgs)})。`);
      }
      const idleLine = await geminiIdleSlotLine(exec?.signal);
      if (idleLine) nextLines.push(idleLine);
      return {
        status: succeeded > 0 ? 'dispatched' : 'failed',
        total: args.jobs.length,
        succeeded,
        failed,
        results,
        ...(queued.length ? { write_lock_queued: queued } : {}),
        ...(nextLines.length ? { next: nextLines.join('\n') } : {}),
      };
    },
  };
  registerTool(runBatchTool);

  // ============================================================================
  // 任务依赖图（DAG）自动派单（受 cfg.dagDispatch.enabled 控制，默认关闭）
  // ============================================================================
  function dagPendingNodesForIntent(owner, intentId, jobs = null) {
    return dagStore ? dagStore.pendingNodesForIntent(owner, intentId, jobs) : [];
  }
  function dagGoalRefusal(owner) {
    return dagStore ? dagStore.goalRefusal(owner) : '';
  }
  function hasActiveAutoResolveForIntent(owner, intentId) {
    if (!intentId || !worktreesFile) return false;
    for (const { entry } of openWorktrees(owner)) {
      if (entry?.repo && entry?.branch && autoResolveStore.findActiveForIntent(entry.repo, entry.branch, intentId)) {
        return true;
      }
    }
    return false;
  }
  function hasWorktreeConflictForJob(jobId, settled) {
    if (settled?.skipAutoVerify === true || settled?.autoResolveTrigger || settled?.autoResolveFailure ||
        (typeof settled?.line === 'string' && settled.line.includes('并回出错'))) {
      return true;
    }
    if (!jobWorktreesFile || !jobId) return false;
    const slot = findSlotByJob(jobId);
    if (!slot) return false;
    // M3：fail-closed——凡该单槽位未进入 idle 或已并回的 verifying（含 in_use/start_unconfirmed/conflict/merge_error/merge_blocked/全部 retained），一律视为未干净并回
    if (!['idle', 'verifying'].includes(slot.status)) return true;
    if (slot.status === 'verifying' && !['merged', 'nothing'].includes(slot.merge_status)) return true;
    return false;
  }
  function jobDagMeta(job) {
    const ctx = job?.context;
    const routing = ctx?.routing;
    return {
      dagId: ctx?.dag_id ?? routing?.dag_id ?? null,
      nodeId: ctx?.dag_node_id ?? routing?.dag_node_id ?? null,
      dispatchToken: ctx?.dag_dispatch_token ?? routing?.dag_dispatch_token ?? null,
    };
  }
  function resolveDagAgent(owner, exec) {
    const canon = dagStore?.canonicalOwner(owner) ?? owner;
    if (!canon) return undefined;
    if (exec?.agent?.id === canon) return exec.agent;
    return ctx.get?.('agents')?.get?.(canon);
  }
  const dagCancellationPending = dag => dag?.nodes.some(node => node.cancel_pending);
  const dagStatusView = dag => dagCancellationPending(dag) ? { ...dag, status: 'cancelling' } : dag;
  function confirmDagCancellation(dag, result) {
    if (cancelUnconfirmed(result) || !['completed', 'failed', 'cancelled'].includes(result?.status)) return false;
    let changed = false;
    for (const node of dag.nodes) {
      if (!node.cancel_job_ids?.includes(result.job_id)) continue;
      node.cancel_job_ids = node.cancel_job_ids.filter(id => id !== result.job_id);
      node.cancel_pending = node.cancel_job_ids.length > 0 || Boolean(node.dispatch_token);
      node.blocked_reason = node.cancel_pending ? 'cancel_unconfirmed' : 'dag_cancelled';
      changed = true;
    }
    return changed;
  }
  async function cancelDagJobs(owner, dagId) {
    const dag = dagStore.getByIdOrActive(owner, dagId);
    const ids = [...new Set((dag?.nodes ?? []).flatMap(node => node.cancel_job_ids ?? []))];
    const results = [];
    for (const jobId of ids) {
      const result = await conductor.cancel(jobId).catch(error => ({ error: errorText(error) }));
      results.push({ job_id: jobId, status: result?.status ?? 'error' });
      await dagStore.withLock(owner, () => {
        const doc = dagStore.load(owner);
        if (doc.active?.dag_id !== dagId) return;
        if (confirmDagCancellation(doc.active, { ...result, job_id: jobId })) {
          dagStore.saveDoc(owner, doc, { expectedRevision: doc.active.revision });
        }
      });
    }
    return results;
  }
  function activeWriteLockRootsFromJobs(jobs) {
    const list = [];
    for (const rj of Array.isArray(jobs) ? jobs : []) {
      if (rj?.context?.write !== true) continue;
      const rCwd = rj.cwd;
      const rSandbox = rj.sandbox ?? 'workspace-write';
      const rScope = rj.scope_paths ?? rj.scope;
      const rWritable = rj.task_options?.writable_roots;
      const rRouting = rj.context?.routing ?? rj.context;
      const roots = rCwd ? writeLockRoots(rCwd, rSandbox, rScope, rWritable, rRouting) : [];
      if (roots.length) list.push({ job_id: rj.job_id, roots });
    }
    return list;
  }
  function nodeWriteLockRoots(node, exec) {
    if (node.spec?.write !== true) return [];
    const itemCwd = taskCwd(node.spec, sessionCwd(exec), cfg.workspaces);
    const hostAccess = node.spec.host_access ?? (cfg.defaultHostAccess === true);
    const sandbox = hostAccess ? 'danger-full-access' : 'workspace-write';
    return itemCwd ? writeLockRoots(itemCwd, sandbox, node.spec.scope, node.spec.writable_roots, null) : [];
  }
  function rootListsOverlap(a, b) {
    return a.length > 0 && b.length > 0 && a.some(r => b.some(m => under(r, m) || under(m, r)));
  }

  const dagTickQueues = new Map();
  const inPhase2Owners = new Set();
  const pendingTickOwners = new Set();

  async function runDagTickLoop(owner, exec) {
    const dispatched = [];
    const maxRounds = Math.max(1, (cfg.dagDispatch.maxNodes ?? 32) * 2);

    for (let round = 0; round < maxRounds; round++) {
      if (disposed || aliases.successor(owner)) break;
      const runningPage = await conductor.list({ status: 'running', limit: 100 }).catch(() => ({ jobs: [] }));
      const runningJobs = Array.isArray(runningPage?.jobs) ? runningPage.jobs : [];
      const activeWriteRoots = activeWriteLockRootsFromJobs(runningJobs);

      // Phase 1（持锁）：校验前置条件、写锁避让与并发上限，选出 1 个就绪节点，先原子落盘 dispatching + dispatch_token 再释放锁。
      const claimed = await dagStore.withLock(owner, () => {
        if (disposed || aliases.successor(owner)) return { done: true };
        const doc = dagStore.load(owner);
        const dag = doc.active;
        if (!dag || dag.status !== 'active') return { done: true, dag };
        const prevStatus = dag.status;
        recomputeDagStates(dag);
        const readyNodes = dag.nodes.filter(n => n.state === 'ready' && !(n.retry_at > Date.now())).sort((a, b) => a.order - b.order);
        if (!readyNodes.length) {
          if (dag.status !== prevStatus) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { done: true, dag };
        }
        const agent = resolveDagAgent(owner, exec);
        // 防护 §4.2 #5：会话未加载时保持 ready，绝不标失败。
        if (!agent || !Array.isArray(agent?.session?.log)) {
          let changed = false;
          for (const n of readyNodes) {
            if (n.blocked_reason !== 'agent_unloaded') { n.blocked_reason = 'agent_unloaded'; changed = true; }
          }
          if (changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { done: true, dag };
        }
        // 防护 §4.1 #2：用户叫停后绝不自动派单，整图转 paused(user_stopped)。
        const automaticSource = { started_at: (dag.resumed_at ?? dag.created_at) / 1000 };
        if (!automaticJobAllowed(agent, automaticSource)) {
          dag.status = 'paused';
          dag.paused_reason = 'user_stopped';
          dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { done: true, dag, pausedByUserStop: true };
        }
        const graphCap = Math.min(dag.max_concurrency ?? Infinity, cfg.dagDispatch.maxConcurrency);
        const inFlight = dag.nodes.filter(n => n.state === 'dispatching' || n.state === 'running').length;
        if (inFlight >= graphCap) {
          let changed = false;
          for (const n of readyNodes) {
            if (n.blocked_reason !== 'concurrency_limit') { n.blocked_reason = 'concurrency_limit'; changed = true; }
          }
          if (changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { done: true, dag };
        }
        if (cfg.maxRunningJobs != null && runningJobs.length >= cfg.maxRunningJobs) {
          let changed = false;
          for (const n of readyNodes) {
            if (n.blocked_reason !== 'capacity_or_lock') { n.blocked_reason = 'capacity_or_lock'; changed = true; }
          }
          if (changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { done: true, dag };
        }
        const dagExecBase = { ...(exec?.agent?.id === owner ? exec : {}), agent };
        // 把本图里正在 dispatching / running 的写节点也纳入写锁根集合（避免同 tick 内重锁）
        const localWriteRoots = [...activeWriteRoots];
        for (const inflightNode of dag.nodes) {
          if ((inflightNode.state === 'dispatching' || inflightNode.state === 'running') && inflightNode.spec?.write === true) {
            const roots = nodeWriteLockRoots(inflightNode, dagExecBase);
            if (roots.length) localWriteRoots.push({ job_id: inflightNode.active_job_id ?? inflightNode.id, roots });
          }
        }
        let chosen = null;
        let blockedMutated = false;
        for (const candidate of readyNodes) {
          if (candidate.spec?.write === true && !cfg.dagDispatch.queueOverlappingWrites) {
            const candRoots = nodeWriteLockRoots(candidate, dagExecBase);
            if (localWriteRoots.some(w => rootListsOverlap(w.roots, candRoots))) {
              if (candidate.blocked_reason !== 'write_lock_busy') {
                candidate.blocked_reason = 'write_lock_busy';
                blockedMutated = true;
              }
              continue;
            }
          }
          chosen = candidate;
          break;
        }
        if (!chosen) {
          if (blockedMutated) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { done: true, dag };
        }
        // 两阶段提交（防护 §4.1 #1）：调用 runTool.execute 前先原子落盘 dispatching + dispatch_token。
        const dispatchToken = randomUUID().replace(/-/g, '').slice(0, 12);
        chosen.state = 'dispatching';
        chosen.dispatch_token = dispatchToken;
        chosen.dispatch_attempt_at = Date.now();
        delete chosen.retry_at;
        chosen.blocked_reason = null;
        chosen.last_error = null;
        chosen.updated_at = Date.now();

        const byId = new Map(dag.nodes.map(n => [n.id, n]));
        const unreviewedDeps = chosen.depends_on
          .map(id => byId.get(id))
          .filter(d => d?.active_job_id && !['reviewed', 'report_accepted'].includes(d.pass_reason) && !CLOSED.includes(d.reviewed_status))
          .map(d => d.active_job_id);
        const buildsOn = [...new Set([...unreviewedDeps, ...(chosen.external_builds_on ?? [])])];

        dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
        return {
          done: false,
          dagId: dag.dag_id,
          nodeId: chosen.id,
          automaticSource,
          dispatchToken,
          forceHighRisk: Boolean(chosen.force_high_risk),
          intentId: chosen.intent_id,
          spec: structuredClone(chosen.spec),
          buildsOn,
          agent,
          dagExecBase,
        };
      });

      if (claimed.done) return { dispatched, dag: claimed.dag ?? dagStore.getActive(owner) };
      // M7：Phase 1 放锁后、Phase 2 派单前再次确认未卸载
      if (disposed) return { dispatched, dag: null };

      // Phase 2（无锁执行 I/O）：通过 runTool.execute 走完整现有派单与护栏管线。
      const runArgs = {
        ...claimed.spec,
        wait_seconds: 0,
        ...(claimed.intentId ? { intent_id: claimed.intentId } : {}),
        ...(claimed.buildsOn.length ? { builds_on: claimed.buildsOn } : {}),
      };
      const itemExec = {
        ...claimed.dagExecBase,
        [dagDispatchSymbol]: {
          dagId: claimed.dagId,
          nodeId: claimed.nodeId,
          dispatchToken: claimed.dispatchToken,
          automaticSource: claimed.automaticSource,
          forceHighRisk: claimed.forceHighRisk,
        },
      };
      let value = null;
      let dispatchError = null;
      inPhase2Owners.add(owner);
      try {
        value = await runTool.execute(runArgs, itemExec);
      } catch (error) {
        dispatchError = error;
      } finally {
        inPhase2Owners.delete(owner);
      }

      // Phase 3（持锁提交）：按 dispatch_token 核对并落盘结果；若同步返回终态，就地推进状态机。
      const commitOutcome = await dagStore.withLock(owner, () => {
        if (disposed) return { continueLoop: false, dag: null };
        const doc = dagStore.load(owner);
        const dag = doc.active;
        if (!dag || dag.dag_id !== claimed.dagId) return { continueLoop: false, dag };
        const node = dag.nodes.find(n => n.id === claimed.nodeId);
        if (!node) return { continueLoop: false, dag };
        const tokenMatched = node.state === 'dispatching' && node.dispatch_token === claimed.dispatchToken;
        // M2：即使并发导致节点偏离 dispatching，只要已拿到真实 job_id，绝不丢弃该 job_id（终态节点仅补记历史，非终态节点强制绑定）
        if (!tokenMatched) {
          if (!dispatchError && value?.job_id) {
            dispatched.push({ node_id: node.id, job_id: value.job_id, status: value.status });
            if (node.state === 'cancelled' || node.state === 'passed') {
              if (!node.job_history.includes(value.job_id)) {
                node.job_history.push(value.job_id);
              }
              if (node.cancel_pending) {
                node.active_job_id = value.job_id;
                node.dispatch_token = null;
                node.dispatch_attempt_at = null;
                node.cancel_job_ids = [...new Set([...(node.cancel_job_ids ?? []), value.job_id])];
              }
              dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
              return { continueLoop: true, dag, cancelLate: node.cancel_pending };
            }
            if (node.active_job_id !== value.job_id && !node.job_history.includes(value.job_id)) {
              node.active_job_id = value.job_id;
              node.job_history.push(value.job_id);
              node.dispatch_token = null;
              node.dispatch_attempt_at = null;
              node.blocked_reason = null;
              node.updated_at = Date.now();
              if (['completed', 'failed', 'cancelled'].includes(value.status)) {
                applyExecutionSettled(dag, node.id, value, {
                  autoVerifyMode: cfg.autoVerify.mode, verifyPaused: cfg.verifyPaused,
                  hasActiveAutoResolve: hasActiveAutoResolveForIntent(owner, node.intent_id),
                  hasWorktreeConflict: hasWorktreeConflictForJob(value.job_id, null),
                  outOfScopeFn: jobOutOfScope,
                });
              } else {
                node.state = 'running';
              }
              dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
            }
          }
          return { continueLoop: true, dag };
        }
        if (!dispatchError && value?.job_id) {
          node.active_job_id = value.job_id;
          if (!node.job_history.includes(value.job_id)) node.job_history.push(value.job_id);
          node.dispatch_token = null;
          node.dispatch_attempt_at = null;
          node.updated_at = Date.now();
          dispatched.push({ node_id: node.id, job_id: value.job_id, status: value.status });
          if (['completed', 'failed', 'cancelled'].includes(value.status)) {
            applyExecutionSettled(dag, node.id, value, {
              autoVerifyMode: cfg.autoVerify.mode, verifyPaused: cfg.verifyPaused,
              hasActiveAutoResolve: hasActiveAutoResolveForIntent(owner, node.intent_id),
              hasWorktreeConflict: hasWorktreeConflictForJob(value.job_id, null),
              outOfScopeFn: jobOutOfScope,
            });
          } else {
            node.state = 'running';
          }
          dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { continueLoop: true, dag };
        }
        const msg = errorText(dispatchError ?? value?.error ?? value?.error_kind ?? value?.status ?? '未返回 job_id');
        const kind = classifyDispatchError(dispatchError ?? msg);
        node.dispatch_token = null;
        node.dispatch_attempt_at = null;
        node.last_error = msg;
        node.updated_at = Date.now();
        if (dispatchError?.code === 'USER_STOPPED') {
          node.state = 'ready';
          dag.status = 'paused';
          dag.paused_reason = 'user_stopped';
          dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { continueLoop: false, dag };
        }
        if (kind === 'capacity_or_lock') {
          node.state = 'ready';
          node.blocked_reason = 'capacity_or_lock';
          if (dispatchError?.retryAt > Date.now()) node.retry_at = dispatchError.retryAt;
          dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
          return { continueLoop: Boolean(node.retry_at), dag };
        }
        node.state = 'paused';
        node.blocked_reason = kind;
        dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
        return { continueLoop: true, dag };
      });
      if (commitOutcome.cancelLate) await cancelDagJobs(owner, claimed.dagId);
      if (!commitOutcome.continueLoop) return { dispatched, dag: commitOutcome.dag };
    }
    return { dispatched, dag: dagStore.getActive(owner) };
  }

  async function scheduleDagTick(rawOwner, exec, { fromSettled = false } = {}) {
    if (!dagStore || disposed) return { dispatched: [], dag: null };
    const owner = dagStore.canonicalOwner(rawOwner) ?? rawOwner;
    if (!owner || aliases.successor(owner)) return { dispatched: [], dag: null };
    if (fromSettled && inPhase2Owners.has(owner)) {
      pendingTickOwners.add(owner);
      return { dispatched: [], dag: dagStore.getActive(owner) };
    }
    const run = async () => {
      const allDispatched = [];
      let lastDag = null;
      do {
        pendingTickOwners.delete(owner);
        const res = await runDagTickLoop(owner, exec);
        allDispatched.push(...res.dispatched);
        lastDag = res.dag;
      } while (!disposed && pendingTickOwners.has(owner));
      return { dispatched: allDispatched, dag: lastDag ?? dagStore.getActive(owner) };
    };
    const next = (dagTickQueues.get(owner) ?? Promise.resolve()).catch(() => {}).then(run);
    dagTickQueues.set(owner, next.catch(() => {}));
    return next;
  }

  async function readDagJob(jobId, signal) {
    const job = await conductor.waitJob(jobId, 0, signal).catch(() => null);
    return job?.status && !unknownState(job) && job.job_id === jobId ? withReport(job) : null;
  }

  async function onDagJobSettled(rawOwner, completed, settled, exec, reviewSource) {
    if (!dagStore || disposed || !completed?.job_id) return completed;
    const owner = dagStore.canonicalOwner(rawOwner ?? completed.context?.owner ?? exec?.agent?.id);
    if (!owner) return completed;
    const isVerify = Boolean(completed.context?.verification_of);
    let sourceJob = reviewSource ?? null;
    if (isVerify && !sourceJob) {
      sourceJob = await readDagJob(completed.context.verification_of, exec?.signal);
    }
    if (disposed) return completed;
    const update = await dagStore.withLock(owner, () => {
      if (disposed) return { matched: false };
      const doc = dagStore.load(owner);
      const dag = doc.active;
      if (!dag) return { matched: false };
      if (confirmDagCancellation(dag, completed)) {
        dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
        return { matched: true, dag };
      }
      if (!ACTIVE_DAG_STATUSES.has(dag.status)) return { matched: false };
      let node = null;
      if (isVerify) {
        const targetId = completed.context.verification_of;
        node = dag.nodes.find(n => n.verify_job_id === completed.job_id) ??
          dag.nodes.find(n => n.active_job_id === targetId || n.job_history.includes(targetId));
      } else {
        const meta = jobDagMeta(completed);
        if (meta.dagId === dag.dag_id && meta.nodeId) {
          node = dag.nodes.find(n => n.id === meta.nodeId) ?? null;
        }
        node ??= findExecNodeByJobId(dag, completed.job_id);
        if (!node && meta.dispatchToken) node = findNodeByToken(dag, meta.dispatchToken);
        const parentId = parentOf(completed);
        if (!node && parentId) node = findExecNodeByJobId(dag, parentId);
      }
      if (!node) return { matched: false };
      const hasAr = hasActiveAutoResolveForIntent(owner, node.intent_id);
      const outcome = isVerify
        ? applyVerificationSettled(dag, node.id, completed, sourceJob, {
          hasActiveAutoResolve: hasAr,
          hasWorktreeConflict: hasWorktreeConflictForJob(node.active_job_id ?? completed.context.verification_of, null),
          outOfScopeFn: jobOutOfScope,
        })
        : applyExecutionSettled(dag, node.id, completed, {
          settled,
          autoVerifyMode: cfg.autoVerify.mode, verifyPaused: cfg.verifyPaused,
          hasActiveAutoResolve: hasAr,
          hasWorktreeConflict: hasWorktreeConflictForJob(completed.job_id, settled),
          outOfScopeFn: jobOutOfScope,
        });
      if (outcome.changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
      return { matched: true, dag };
    });
    if (!update.matched || disposed) return completed;
    const tick = await scheduleDagTick(owner, exec, { fromSettled: true });
    const latestDag = tick.dag ?? dagStore.getByIdOrActive(owner, update.dag?.dag_id);
    const progress = formatDagCompactProgress(latestDag, { recentlyDispatched: tick.dispatched });
    if (!progress) return completed;
    return {
      ...completed,
      dag_progress: progress,
      next: [completed.next, progress].filter(Boolean).join('\n'),
    };
  }

  async function onDagContinuationStarted(rawOwner, parentJobId, newJobId, newJob = null, exec = null) {
    if (!dagStore || disposed || !parentJobId || !newJobId) return;
    const owner = dagStore.canonicalOwner(rawOwner);
    if (!owner) return;
    const res = await dagStore.withLock(owner, () => {
      if (disposed) return { changed: false };
      const doc = dagStore.load(owner);
      const dag = doc.active;
      if (!dag || !ACTIVE_DAG_STATUSES.has(dag.status)) return { changed: false };
      const outcome = applyContinuationStarted(dag, parentJobId, newJobId);
      if (outcome.changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
      return outcome;
    });
    // M8b：若返工单同步返回终态且尚未被 onDagJobSettled 推进（例如刚绑定完 active_job_id），立即补一次结算推进
    if (!disposed && res?.changed && newJob && ['completed', 'failed', 'cancelled'].includes(newJob.status)) {
      await onDagJobSettled(owner, newJob, null, exec);
    }
  }

  async function onDagVerificationFallbackStarted(rawOwner, targetExecJobId, oldVerifyJobId, newVerifyJobId) {
    if (!dagStore || disposed || !newVerifyJobId) return;
    const owner = dagStore.canonicalOwner(rawOwner);
    if (!owner) return;
    await dagStore.withLock(owner, () => {
      if (disposed) return;
      const doc = dagStore.load(owner);
      const dag = doc.active;
      if (!dag || !ACTIVE_DAG_STATUSES.has(dag.status)) return;
      const res = applyVerificationFallbackStarted(dag, targetExecJobId, oldVerifyJobId, newVerifyJobId);
      if (res.changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
    });
  }

  async function onDagReviewRecorded(rawOwner, jobId, status, exec) {
    if (!dagStore || disposed || !jobId) return '';
    const owner = dagStore.canonicalOwner(rawOwner);
    if (!owner) return '';
    const res = await dagStore.withLock(owner, () => {
      if (disposed) return { changed: false };
      const doc = dagStore.load(owner);
      const dag = doc.active;
      if (!dag || !ACTIVE_DAG_STATUSES.has(dag.status)) return { changed: false };
      const node = findExecNodeByJobId(dag, jobId);
      const outcome = applyReviewRecorded(dag, jobId, status, {
        hasWorktreeConflict: hasWorktreeConflictForJob(jobId, null),
        hasActiveAutoResolve: node ? hasActiveAutoResolveForIntent(owner, node.intent_id) : false,
      });
      if (outcome.changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
      return { ...outcome, dagId: dag.dag_id };
    });
    if (!res.changed || disposed) return '';
    const tick = await scheduleDagTick(owner, exec);
    const latestDag = tick.dag ?? dagStore.getByIdOrActive(owner, res.dagId);
    return formatDagCompactProgress(latestDag, { recentlyDispatched: tick.dispatched });
  }

  async function reconcileDagForOwner(ownerOrAgent) {
    if (!dagStore || disposed) return;
    const rawOwner = typeof ownerOrAgent === 'string' ? ownerOrAgent : ownerOrAgent?.id;
    const owner = dagStore.canonicalOwner(rawOwner) ?? rawOwner;
    if (!owner || aliases.successor(owner)) return;
    const active = dagStore.getActive(owner);
    if (!active || active.status !== 'active') return;
    const targetDagId = active.dag_id;
    const agent = typeof ownerOrAgent === 'object' && ownerOrAgent?.id === owner
      ? ownerOrAgent
      : ctx.get?.('agents')?.get?.(owner);
    const agentLoaded = Boolean(agent && Array.isArray(agent?.session?.log));
    const exec = agent ? { agent } : undefined;

    // 1. 认领 dispatching 节点（M1/M2：兼容 runner 平铺 dag_dispatch_token；跳过正在 Phase 2 的会话；找不到时停在 dispatching(dispatch_unconfirmed)，绝不退回 ready 双派）
    const hasDispatching = active.nodes.some(n => n.state === 'dispatching');
    const needsJobList = hasDispatching || active.nodes.some(n => ['running', 'verifying', 'failed', 'awaiting_review'].includes(n.state));
    let sessionList = null;
    if (needsJobList) {
      const page = await listAllRunnerJobs({ owner, also_owners: aliases.predecessors(owner) }, undefined, { limit: HISTORY_PAGE });
      if (page.complete) sessionList = page.jobs;
    }
    if (disposed) return;

    if (hasDispatching && sessionList) {
      await dagStore.withLock(owner, () => {
        if (disposed || inPhase2Owners.has(owner)) return;
        const doc = dagStore.load(owner);
        const dag = doc.active;
        if (!dag || dag.dag_id !== targetDagId || dag.status !== 'active') return;
        let changed = false;
        const now = Date.now();
        for (const node of dag.nodes) {
          if (node.state !== 'dispatching') continue;
          const found = sessionList.find(j => {
            const meta = jobDagMeta(j);
            return (node.dispatch_token && meta.dispatchToken === node.dispatch_token) ||
              (meta.dagId === dag.dag_id && meta.nodeId === node.id && !node.job_history.includes(j.job_id));
          });
          if (found?.job_id) {
            node.active_job_id = found.job_id;
            if (!node.job_history.includes(found.job_id)) node.job_history.push(found.job_id);
            node.state = 'running';
            node.dispatch_token = null;
            node.dispatch_attempt_at = null;
            node.blocked_reason = null;
            node.updated_at = now;
            changed = true;
          } else if (now - (node.dispatch_attempt_at ?? 0) >= DISPATCH_GRACE_MS) {
            // M1：宁可停在 dispatching(dispatch_unconfirmed) 交规划端处理，绝不超时退回 ready 再次派单
            if (node.blocked_reason !== 'dispatch_unconfirmed') {
              node.blocked_reason = 'dispatch_unconfirmed';
              node.updated_at = now;
              changed = true;
            }
          }
        }
        if (changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
      });
    }

    // 2. 用 buildExecJobLineages 对账多轮返工与 fallback 接替链（防护 §4.2 #4，M10a 校对 dag_id）
    if (sessionList?.length && !disposed) {
      const { lineages } = buildExecJobLineages(sessionList);
      await dagStore.withLock(owner, () => {
        if (disposed) return;
        const doc = dagStore.load(owner);
        const dag = doc.active;
        if (!dag || dag.dag_id !== targetDagId || dag.status !== 'active') return;
        let changed = false;
        for (const node of dag.nodes) {
          if (!['running', 'failed', 'verifying', 'awaiting_review'].includes(node.state)) continue;
          const knownIds = new Set([...(node.job_history ?? []), ...(node.active_job_id ? [node.active_job_id] : [])]);
          if (!knownIds.size) continue;
          const chain = lineages.find(c => c.some(j => knownIds.has(j.job_id)));
          const tip = chain?.at(-1);
          if (tip?.job_id && tip.job_id !== node.active_job_id) {
            const res = applyContinuationStarted(dag, node.active_job_id ?? [...knownIds][0], tip.job_id);
            if (res.changed) changed = true;
          }
        }
        if (changed) dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
      });
    }

    // 3. 主动轮询 running / awaiting_review 节点的真实终态，补跑结算/核验与状态推进（防护 §4.2 #1 & M6 & M10a）
    const snapshot = dagStore.getActive(owner);
    if (!snapshot || snapshot.dag_id !== targetDagId || snapshot.status !== 'active') return;
    const verificationSources = new Map();
    for (const nodeSnap of snapshot.nodes) {
      if (disposed) return;
      if (['running', 'awaiting_review', 'verifying'].includes(nodeSnap.state) && nodeSnap.active_job_id) {
        const job = await readDagJob(nodeSnap.active_job_id);
        if (nodeSnap.state === 'verifying') verificationSources.set(nodeSnap.active_job_id, job);
        if (disposed || !job) continue;
        if (job.status === 'running') {
          if (agent && !liveBackground(job.job_id, exec, true)) {
            background(job.job_id, exec, finishStatus, `Codex ${job.job_id}`, job.context?.owner);
          }
          continue;
        }
        if (['completed', 'failed', 'cancelled'].includes(job.status)) {
          if ([...CLOSED, 'needs_changes'].includes(job.verification_status)) {
            await dagStore.withLock(owner, () => {
              if (disposed) return;
              const doc = dagStore.load(owner);
              if (!doc.active || doc.active.dag_id !== targetDagId || doc.active.status !== 'active') return;
              const cur = doc.active.nodes.find(n => n.id === nodeSnap.id);
              if (!cur || cur.active_job_id !== job.job_id || !['running', 'awaiting_review', 'verifying'].includes(cur.state)) return;
              const r = applyReviewRecorded(doc.active, job.job_id, job.verification_status, {
                hasWorktreeConflict: hasWorktreeConflictForJob(job.job_id, null),
                hasActiveAutoResolve: hasActiveAutoResolveForIntent(owner, cur.intent_id),
              });
              if (r.changed) dagStore.saveDoc(owner, doc, { expectedRevision: doc.active.revision });
            });
            continue;
          }
          if (nodeSnap.state === 'verifying') continue;
          await auditMainCheckoutForJob(job, exec).catch(() => null);
          const settled = await settleJobWorktree(job, exec, { fromReconcile: true })
            .catch(error => ({ line: `per-job worktree 并回出错：${errorText(error)}` }));
          const conflictNow = hasWorktreeConflictForJob(job.job_id, settled);
          const existingVerify = sessionList
            ? sessionList
              .filter(j => j.context?.verification_of === job.job_id)
              .sort((a, b) => (b.started_at ?? 0) - (a.started_at ?? 0))[0]
            : null;
          // M6：会话尚未加载时，离线完工且需自动核验的写单若无冲突且尚无已有核验单，保持原态等待 agent/created 再补派核验，绝不打死成 awaiting_review！
          if (!agentLoaded && nodeSnap.spec?.write === true && job.status === 'completed' &&
              cfg.autoVerify.mode !== 'off' && !conflictNow && !existingVerify?.job_id) {
            continue;
          }
          // 若节点是 awaiting_review（例如此前因瞬时容量满跳过核验或重载遗留），在会话已加载且 autoVerify 开启时补派核验
          if (nodeSnap.state === 'awaiting_review' && !cfg.verifyPaused) {
            if (!agentLoaded || job.status !== 'completed' || cfg.autoVerify.mode === 'off' || conflictNow) continue;
            let verifyId = existingVerify?.job_id ?? null;
            if (!verifyId) {
              const autoRes = await withAutoVerification(job, exec, { catchup: true }).catch(() => job);
              verifyId = autoRes?.auto_verify?.job_id ?? null;
            }
            if (verifyId) {
              await dagStore.withLock(owner, () => {
                if (disposed) return;
                const doc = dagStore.load(owner);
                if (!doc.active || doc.active.dag_id !== targetDagId || doc.active.status !== 'active') return;
                const cur = doc.active.nodes.find(n => n.id === nodeSnap.id);
                if (!cur || cur.state !== 'awaiting_review' || cur.active_job_id !== nodeSnap.active_job_id) return;
                cur.state = 'verifying';
                cur.verify_job_id = verifyId;
                cur.verify_status = 'running';
                cur.blocked_reason = null;
                cur.updated_at = Date.now();
                dagStore.saveDoc(owner, doc, { expectedRevision: doc.active.revision });
              });
            }
            continue;
          }
          let enriched = settled?.skipAutoVerify ? job : await withAutoVerification(job, exec, { catchup: false }).catch(() => job);
          if (!enriched.auto_verify?.job_id && existingVerify?.job_id) {
            enriched = { ...enriched, auto_verify: { job_id: existingVerify.job_id, status: existingVerify.status } };
          }
          await dagStore.withLock(owner, () => {
            if (disposed) return;
            const doc = dagStore.load(owner);
            if (!doc.active || doc.active.dag_id !== targetDagId || doc.active.status !== 'active') return;
            const cur = doc.active.nodes.find(n => n.id === nodeSnap.id);
            if (!cur || cur.state !== nodeSnap.state || cur.active_job_id !== nodeSnap.active_job_id) return;
            const r = applyExecutionSettled(doc.active, nodeSnap.id, enriched, {
              settled,
              autoVerifyMode: cfg.autoVerify.mode, verifyPaused: cfg.verifyPaused,
              hasActiveAutoResolve: hasActiveAutoResolveForIntent(owner, cur.intent_id),
              hasWorktreeConflict: conflictNow,
              outOfScopeFn: jobOutOfScope,
            });
            if (r.changed) dagStore.saveDoc(owner, doc, { expectedRevision: doc.active.revision });
          });
        }
      }
    }

    // 紧接着检查 verifying 节点（含刚从离线 completed / awaiting_review 转入 verifying 且已有离线核验完工的节点）
    const afterExec = dagStore.getActive(owner);
    if (!afterExec || afterExec.dag_id !== targetDagId || afterExec.status !== 'active') return;
    for (const nodeSnap of afterExec.nodes) {
      if (disposed) return;
      if (nodeSnap.state === 'verifying' && nodeSnap.verify_job_id) {
        const vJob = await readDagJob(nodeSnap.verify_job_id);
        if (disposed || !vJob) continue;
        if (vJob.status === 'running') {
          if (agent && !liveBackground(vJob.job_id, exec, true)) {
            background(vJob.job_id, exec, finishStatus, `Codex ${vJob.job_id}`, vJob.context?.owner);
          }
          continue;
        }
        if (['completed', 'failed', 'cancelled'].includes(vJob.status)) {
          const srcJob = verificationSources.has(nodeSnap.active_job_id)
            ? verificationSources.get(nodeSnap.active_job_id)
            : nodeSnap.active_job_id && await readDagJob(nodeSnap.active_job_id);
          if (!srcJob) continue;
          await dagStore.withLock(owner, () => {
            if (disposed) return;
            const doc = dagStore.load(owner);
            if (!doc.active || doc.active.dag_id !== targetDagId || doc.active.status !== 'active') return;
            const cur = doc.active.nodes.find(n => n.id === nodeSnap.id);
            if (!cur || cur.state !== 'verifying' || cur.verify_job_id !== nodeSnap.verify_job_id ||
                cur.active_job_id !== nodeSnap.active_job_id) return;
            const r = applyVerificationSettled(doc.active, nodeSnap.id, vJob, srcJob, {
              hasActiveAutoResolve: hasActiveAutoResolveForIntent(owner, cur.intent_id),
              hasWorktreeConflict: hasWorktreeConflictForJob(cur.active_job_id, null),
              outOfScopeFn: jobOutOfScope,
            });
            if (r.changed) dagStore.saveDoc(owner, doc, { expectedRevision: doc.active.revision });
          });
        }
      }
    }

    if (!disposed) await scheduleDagTick(owner, exec);
  }

  let dagReconcileInFlight = false;
  async function reconcileDags({ rescan = false } = {}) {
    if (!dagStore || disposed || dagReconcileInFlight) return;
    const owners = dagStore.listActiveOwners({ rescan });
    if (!owners.length) return;
    dagReconcileInFlight = true;
    try {
      for (const owner of owners) {
        if (disposed) break;
        await reconcileDagForOwner(owner).catch(error => {
          ctx.logger?.warn?.(`[codex-conductor] DAG 对账（${owner}）失败：${errorText(error)}`);
        });
      }
    } finally {
      dagReconcileInFlight = false;
    }
  }

  if (cfg.dagDispatch.enabled) {
    const dagToolParameters = buildDagToolSchema(cfg, {
      engineParameter,
      efforts: EFFORTS,
      effortReasons: EFFORT_REASONS,
      taskTimeoutParameter: TASK_TIMEOUT_PARAMETER,
    });
    const dagOutput = {
      schema: DATA_OUTPUT.schema,
      render: (_args, value) => [{ type: 'text', text: [value?.summary, value?.next].filter(Boolean).join('\n') || JSON.stringify(value) }],
    };
    registerTool({
      name: 'codex_dag',
      description: '任务依赖图（DAG）自动派单工具：一次提交多张单及其依赖关系（action="submit"）。' +
        (cfg.verifyPaused ? '核验暂停时，前置单执行报告完整、满足验收且无阻塞或冲突才能放行下游。' : '插件在前置单完成且核验通过后自动派出下游单。') +
        '支持 action="status"（查看紧凑进度）、"cancel"（取消节点或整图）、"resume"（恢复暂停的图/节点）。' +
        '每张单都走 codex_run 的完整护栏与写锁避让。上游失败、验收未过或并回冲突时仅暂停下游，规划端用 codex_continue 返工通过后自动续派。',
      presentCall: (a) => ({
        card: 'generic',
        kind: a?.action === 'status' ? 'read' : 'execute',
        rawInput: a,
        title: `Codex DAG ${a?.action ?? ''}${a?.title ? ` · ${a.title}` : ''}`,
      }),
      parameters: dagToolParameters,
      output: dagOutput,
      async execute(args, exec) {
        const action = validateDagActionKeys(args);
        const owner = exec?.agent?.id;
        if (!owner || !stateDirectory) {
          throw new Error('codex_dag: 需要当前会话 ID 和插件状态目录。');
        }
        if (action === 'status') {
          const dag = dagStatusView(dagStore.getByIdOrActive(owner, args.dag_id ?? null));
          return {
            dag_id: dag?.dag_id ?? null,
            status: dag?.status ?? 'none',
            summary: formatDagStatus(dag, { verbose: args.verbose === true, nodeIds: args.node_ids }),
          };
        }
        if (disposed) throw new Error('codex_dag: 插件实例已卸载，请重试。');
        if (action === 'submit') {
          const validated = validateDagSubmit(args, {
            maxNodes: cfg.dagDispatch.maxNodes,
            allowHostAccess: cfg.allowHostAccess === true,
            dispatchConsistency: cfg.dispatchConsistency,
          });
          // 提交期静态预检 + 解析固化 intent_id（防跑到一半被写门禁拦截）
          for (const node of validated.nodes) {
            checkEngine(node.spec.engine);
            validateRun(node.spec);
            const nodeCwd = taskCwd(node.spec, sessionCwd(exec), cfg.workspaces);
            const contradictions = writeContradictions(node.spec, nodeCwd, taskScopePath, under);
            if (contradictions.length) {
              throw new Error(`codex_dag(submit): 节点 ${node.id} 存在参数矛盾：${contradictions.join('；')}。`);
            }
            if (node.spec.write === true || node.intent_id !== undefined) {
              const resolvedIntent = await resolveDispatchIntentId({
                owner,
                intentId: node.intent_id,
                write: node.spec.write === true,
                tool: 'codex_dag',
                signal: exec?.signal,
                exec,
                cwd: taskCwd(node.spec, sessionCwd(exec), cfg.workspaces),
                scope: node.spec.scope,
              });
              if (resolvedIntent) node.intent_id = resolvedIntent;
            }
          }
          await dagStore.withLock(owner, () => {
            if (disposed) throw new Error('codex_dag: 插件实例已卸载，请重试。');
            const doc = dagStore.load(owner);
            if (doc.active && (ACTIVE_DAG_STATUSES.has(doc.active.status) || dagCancellationPending(doc.active))) {
              throw new Error(
                `codex_dag(submit): 当前会话已有活跃 DAG ${doc.active.dag_id}（状态 ${doc.active.status}）；` +
                '请先用 codex_dag(action="status") 查看进度，或用 codex_dag(action="cancel") 取消旧图后再提交新图。',
              );
            }
            if (doc.active) doc.archived.push(doc.active);
            doc.active = createDagRecord(validated, { owner: dagStore.canonicalOwner(owner) ?? owner });
            dagStore.saveDoc(owner, doc);
          });
          const tick = await scheduleDagTick(owner, exec);
          const dag = dagStatusView(tick.dag ?? dagStore.getByIdOrActive(owner, validated.dag_id));
          const dispatched = tick.dispatched.length
            ? tick.dispatched
            : dag.nodes
              .filter(n => n.depends_on.length === 0 && n.active_job_id)
              .map(n => ({ node_id: n.id, job_id: n.active_job_id, status: n.state }));
          const runningIds = dispatched.filter(d => d.status === 'running').map(d => d.job_id);
          const waitHint = runningIds.length
            ? `首批已派发 ${dispatched.map(d => `${d.node_id}→${d.job_id}`).join('、')}；可用 codex_status(${JSON.stringify(runningIds.length === 1 ? { job_id: runningIds[0], wait_seconds: 3600 } : { job_id: runningIds[0], job_ids: runningIds.slice(1), wait_seconds: 3600 })}) 等待完成。`
            : '';
          return {
            status: dag.status,
            dag_id: dag.dag_id,
            total: dag.nodes.length,
            dispatched,
            summary: formatDagStatus(dag),
            ...(waitHint ? { next: waitHint } : {}),
          };
        }
        if (action === 'cancel') {
          const dagId = await dagStore.withLock(owner, () => {
            const doc = dagStore.load(owner);
            const dag = doc.active;
            if (!dag || (!ACTIVE_DAG_STATUSES.has(dag.status) && !dagCancellationPending(dag))) {
              throw new Error('codex_dag(cancel): 当前会话没有活跃的任务依赖图。');
            }
            if (args.dag_id && dag.dag_id !== args.dag_id) {
              throw new Error(`codex_dag(cancel): 活跃图是 ${dag.dag_id}，与传入的 ${args.dag_id} 不符。`);
            }
            // 保存派单中的取消意图，runner 返回 job_id 后仍必须兑现。
            const selected = dag.nodes.filter(node => !args.node_ids?.length || args.node_ids.includes(node.id));
            applyCancelDag(dag, args.node_ids ?? null);
            if (args.cancel_running === true) {
              for (const node of selected) {
                if (node.state !== 'cancelled') continue;
                node.cancel_job_ids = [...new Set([...(node.cancel_job_ids ?? []),
                  node.active_job_id, node.verify_job_id].filter(Boolean))];
                node.cancel_pending = node.cancel_job_ids.length > 0 || Boolean(node.dispatch_token);
                if (node.cancel_pending) node.blocked_reason = 'cancel_unconfirmed';
              }
            }
            dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
            return dag.dag_id;
          });
          const cancelledRunning = args.cancel_running === true ? await cancelDagJobs(owner, dagId) : [];
          const dag = dagStatusView(dagStore.getByIdOrActive(owner, dagId));
          return {
            status: dag?.status ?? 'cancelled',
            dag_id: dagId,
            ...(cancelledRunning.length ? { cancelled_running: cancelledRunning } : {}),
            summary: formatDagStatus(dag),
          };
        }
        if (action === 'resume') {
          const { dagId, resumed } = await dagStore.withLock(owner, () => {
            const doc = dagStore.load(owner);
            const dag = doc.active;
            if (!dag) throw new Error('codex_dag(resume): 当前会话没有任务依赖图。');
            if (args.dag_id && dag.dag_id !== args.dag_id) {
              throw new Error(`codex_dag(resume): 活跃图是 ${dag.dag_id}，与传入的 ${args.dag_id} 不符。`);
            }
            const res = applyResumeDag(dag, args.node_ids ?? null);
            dagStore.saveDoc(owner, doc, { expectedRevision: dag.revision });
            return { dagId: dag.dag_id, resumed: res.resumed };
          });
          const tick = await scheduleDagTick(owner, exec);
          const dag = tick.dag ?? dagStore.getByIdOrActive(owner, dagId);
          return {
            status: dag?.status ?? 'active',
            dag_id: dagId,
            resumed,
            dispatched: tick.dispatched,
            summary: formatDagStatus(dag),
          };
        }
      },
    });
  }

  // 本会话仍在运行的 last30days 引擎单；runner 列表只带任务首行，逐单取全文判断。查询失败时放行。
  async function runningResearchEngines(exec) {
    const owner = exec?.agent?.id;
    if (!owner) return [];
    try {
      const page = await conductor.list({ owner, also_owners: aliases.predecessors(owner), status: 'running', limit: 100 }, exec?.signal);
      const found = [];
      for (const job of Array.isArray(page?.jobs) ? page.jobs : []) {
        if ((job.execution_status ?? job.status) !== 'running' || job.context?.verification_of || !owns(owner, job.context?.owner)) continue;
        const full = await conductor.waitJob(job.job_id, 0, exec?.signal);
        if ((full?.execution_status ?? full?.status) === 'running' && researchEngineTask(full.context?.task)) found.push(job.job_id);
      }
      return found;
    } catch (error) {
      exec?.signal?.throwIfAborted();
      ctx.logger?.warn?.(`[codex-conductor] 查询运行中的引擎单失败，已放行社交补采单：${errorText(error)}`);
      return [];
    }
  }

  // 与 runner verification_paths 一致：被核验单有 scope 或产物时只监控它们，没有才监控整个 cwd；写任务同理，有 scope 只算 scope。
  // 两单共用 cwd、写入目录互不重叠时不再判重叠（e2e5 seq 59/60）。
  const declaredOr = (cwd, paths) => {
    const declared = paths.filter(p => typeof p === 'string' && p.trim());
    return declared.length ? declared : [cwd];
  };
  async function verificationPreflight(source, owner, signal) {
    const isolatedSnapshot = Boolean(source.worktree_commit && source.context?.routing?.worktree_job_id);
    const monitored = declaredOr(source.cwd, [...(source.scope_paths ?? source.scope ?? []),
      ...[...source.files_changed ?? [], ...source.write_paths ?? []].map(file => typeof file === 'string' ? file : file?.path)])
      .filter(p => typeof p === 'string' && p.trim()).map(p => normPath(toLogicalPath(taskScopePath(source.cwd, p), source)));
    const writers = new Set();
    let otherRunningExec = false;
    try {
      for (let offset = 0; offset !== null;) {
        const page = await conductor.list({ status: 'running', limit: 100, offset }, signal);
        signal?.throwIfAborted();
        if (page.error || page.error_kind || !Array.isArray(page.jobs)) throw new Error(errorText(page.error ?? page.error_kind ?? '任务列表不可用'));
        for (const job of page.jobs) {
          if ((job.execution_status ?? job.status) !== 'running') continue;
          if (owner && !job.context?.verification_of && job.job_id !== source.job_id && owns(owner, job.context?.owner)) {
            otherRunningExec = true;
          }
          if (isolatedSnapshot) continue;
          if (job.context?.write === false || job.sandbox === 'read-only' ||
              !(job.context?.write === true || ['workspace-write', 'danger-full-access'].includes(job.sandbox)) || !job.cwd) continue;
          const paths = [...declaredOr(job.cwd, job.scope_paths ?? job.scope ?? []), ...(job.task_options?.writable_roots ?? job.writable_roots ?? [])]
            .map(p => normPath(toLogicalPath(taskScopePath(job.cwd, p), job)));
          if (paths.some(p => monitored.some(root => within(p, root) || within(root, p)))) writers.add(job.job_id);
        }
        offset = page.next_offset ?? null;
      }
    } catch (error) {
      signal?.throwIfAborted();
      ctx.logger?.warn?.(`[codex-conductor] 核验前写任务查询失败，已放行：${errorText(error)}`);
      return { writers: [], otherRunningExec: false };
    }
    return { writers: [...writers], otherRunningExec };
  }

  async function* verificationPages(filters, signal) {
    for (let offset = 0; offset !== null;) {
      const page = await conductor.list({ ...filters, limit: 100, offset }, signal);
      if (page.error_kind || !Array.isArray(page.jobs)) {
        throw new Error(`codex_verify: 无法核对已有核验：${errorText(page.error ?? page.error_kind ?? '任务列表不可用')}`);
      }
      yield page.jobs;
      offset = page.next_offset ?? null;
    }
  }
  async function findVerification(jobId, owner, automatic, signal) {
    const filters = automatic ? {} : { owner, also_owners: aliases.predecessors(owner), status: 'running' };
    for await (const page of verificationPages(filters, signal)) {
      const job = page.find(job => job.context?.verification_of === jobId &&
        (automatic || (job.execution_status ?? job.status) === 'running'));
      if (job) return { job_id: job.job_id, status: job.execution_status ?? job.status };
    }
  }
  const verificationScope = (source, args, excluded) => JSON.stringify([args.focus?.trim() ?? '', args.samples ?? 8, excluded,
    cfg.historicalGapReview ? (source.verification?.report_rows ?? []).filter(item => item.historical_gap).map(item => item.row) : []]);
  const historicalIndexes = (source) => {
    if (!cfg.historicalGapReview) return [];
    const closed = new Set(historicalCriteria(source));
    return source.context.acceptance.flatMap((text, index) =>
      closed.has(text) && !source.context.must_verify?.includes(index + 1) ? [index + 1] : []);
  };
  async function verificationReuseCheck(source, args, owner, automatic, signal) {
    const scope = verificationScope(source, args, historicalIndexes(source));
    let completed;
    const recent = [];
    const filters = { owner, also_owners: aliases.predecessors(owner), verification_of: source.job_id };
    for await (const page of verificationPages(filters, signal)) {
      // Keep the existing limit check's first 20 rows from the same ordered query.
      if (!automatic && recent.length < 20) recent.push(...page.slice(0, 20 - recent.length));
      for (const job of page) {
        if (job.context?.verification_of !== source.job_id || !owns(owner, job.context.owner)) continue;
        const status = job.execution_status ?? job.status;
        if (automatic || status === 'running') return { existing: { job_id: job.job_id, status } };
        if (!completed && status === 'completed' && job.report_status === 'valid' && job.verification_version && job.verification_scope === scope) completed = job;
      }
    }
    if (completed) {
      const { verification_version } = await conductor.verificationVersion(source.job_id, signal).catch(() => ({}));
      signal?.throwIfAborted();
      if (verification_version === completed.verification_version) {
        throw Object.assign(new Error(`codex_verify: ${source.job_id} 的文件及核验范围未变，复用核验 ${completed.job_id}。` +
          `已有完整核验回执时直接记录原单 ${source.job_id}；仅缺回执时用 codex_status ${JSON.stringify({ job_id: completed.job_id })}。` +
          `报告截断时用 codex_output ${JSON.stringify({ job_id: completed.job_id, artifact: 'report' })} 补读，再用 codex_review 记录原单。`),
        { code: 'VERIFICATION_UNNEEDED' });
      }
    }
    return { done: verifyLimitReached(recent, source) };
  }
  async function listRunningJobs(signal) {
    const jobs = [];
    try {
      for (let offset = 0; offset !== null;) {
        const page = await conductor.list({ status: 'running', limit: 100, offset }, signal);
        signal?.throwIfAborted();
        if (page?.error_kind || !Array.isArray(page?.jobs)) {
          throw new Error(errorText(page?.error ?? page?.error_kind ?? '任务列表不可用'));
        }
        jobs.push(...page.jobs);
        offset = page.next_offset ?? null;
      }
      return { jobs, error: null };
    } catch (error) {
      signal?.throwIfAborted();
      return { jobs: [], error };
    }
  }

  // 写单宽根守卫（a）：新写单含宽根且与本会话（含 aliases 交接链）在跑/排队（含 lock_wait）写单重叠时拒派。
  function broadScopeRefusal(args, cwd, routing, exec, tool, running) {
    if (cfg.broadScopeGuard === false || args.write !== true) return;
    const owner = exec?.agent?.id;
    if (!owner) return;
    const hostAccess = cfg.allowHostAccess === true && (args.host_access ?? (cfg.defaultHostAccess === true));
    const sandbox = hostAccess ? 'danger-full-access' : 'workspace-write';
    const { broadRoots } = broadWriteLockRoots(cwd, sandbox, args.scope, args.writable_roots, routing);
    if (!broadRoots.length) return;
    if (running?.error) {
      ctx.logger?.warn?.(`[codex-conductor] ${tool} 宽根写锁预检查询失败，已放行：${errorText(running.error)}`);
      return;
    }
    const chainTip = lastSuccessor(aliases, owner) ?? owner;
    const chainOwners = aliases.owners(chainTip);
    const conflicts = [];
    for (const job of running?.jobs ?? []) {
      if ((job.execution_status ?? job.status) !== 'running' || job.context?.verification_of) continue;
      if (!chainOwners.includes(job.context?.owner)) continue;
      const isWrite = job.context?.write === true ||
        (job.context?.write !== false && ['workspace-write', 'danger-full-access'].includes(job.sandbox));
      if (!isWrite) continue;
      const jobRoots = writeLockRoots(
        job.cwd ?? cwd,
        job.sandbox ?? 'workspace-write',
        job.scope_paths ?? job.scope,
        job.task_options?.writable_roots ?? job.writable_roots,
        job.context?.routing ?? job.context,
      );
      const hitRoot = broadRoots.find(b => jobRoots.some(r => rootsOverlap(b, r)));
      if (hitRoot) conflicts.push({ job_id: job.job_id, dir: hitRoot });
    }
    if (!conflicts.length) return;
    const ids = [...new Set(conflicts.map(c => c.job_id).filter(Boolean))].join('、');
    const dirs = [...new Set(conflicts.map(c => c.dir))].join('、');
    return `${tool}: 拒绝派单——本单写入范围包含宽目录 ${dirs}，会与本会话仍在跑的写入单 ${ids} 写锁冲突并排队，未启动任务。\n` +
      '两种做法：\n' +
      '1. 要并行：把 scope 写细到本单实际改动的文件或独占子目录，备份目录和临时目录也要按单分开；\n' +
      `2. 确实要写整个目录：等 ${ids} 结束后再派。\n` +
      '不要用换路径写法绕过。';
  }

  // 写单宽根守卫（b）：同一次 codex_run_batch 里任意两张写单的写锁根重叠且至少一项是宽根时，整批拒派。
  function batchBroadScopeRefusal(jobs, exec) {
    if (cfg.broadScopeGuard === false) return;
    const sessionBase = sessionCwd(exec);
    const writers = [];
    for (let index = 0; index < jobs.length; index++) {
      const item = jobs[index];
      if (!item || typeof item !== 'object' || Array.isArray(item) || item.write !== true) continue;
      const itemCwd = taskCwd(item, sessionBase, cfg.workspaces);
      if (!itemCwd) continue;
      const hostAccess = cfg.allowHostAccess === true && (item.host_access ?? (cfg.defaultHostAccess === true));
      const sandbox = hostAccess ? 'danger-full-access' : 'workspace-write';
      const { roots, broadRoots } = broadWriteLockRoots(itemCwd, sandbox, item.scope, item.writable_roots);
      if (!roots.length) continue;
      writers.push({ index, roots, broadRoots });
    }
    for (let i = 0; i < writers.length; i++) {
      for (let j = i + 1; j < writers.length; j++) {
        const a = writers[i];
        const b = writers[j];
        const conflictDir = a.broadRoots.find(br => b.roots.some(r => rootsOverlap(br, r))) ??
          b.broadRoots.find(br => a.roots.some(r => rootsOverlap(br, r)));
        if (conflictDir) {
          return `codex_run_batch: 拒绝整批派单——jobs 第 ${a.index} 项与第 ${b.index} 项在宽目录 ${conflictDir} 上写锁冲突，派出去只会排队，未启动任何任务。\n` +
            '两种做法：\n' +
            '1. 要并行：把各单 scope 写细到本单实际改动的文件或独占子目录，备份目录和临时目录也要按单分开；\n' +
            '2. 确实要写整个目录：拆开来派，等前一单结束后再派下一单。\n' +
            '不要用换路径写法绕过。';
        }
      }
    }
  }

  // 写单派出前：任何正在跑的核验（本会话和别的会话，与 0.9.214 核验前查写单对称）监控的产物或 scope 与这一单的写入范围重叠就不派，
  // 否则核验结束时报 verification_tree_changed 白跑一趟。11-30 只查了续接链上的核验：核验开始 14 秒后派出的写单正好写被核验任务的 3 个产物，
  // 核验跑了 342 秒后作废。
  async function runningVerificationRefusal(args, exec, tool, preloadedRunning = null) {
    const signal = exec?.signal;
    const warn = (error) => {
      signal?.throwIfAborted();
      ctx.logger?.warn?.(`[codex-conductor] ${tool} 核验查询失败，已放行：${errorText(error)}`);
    };
    const readStatus = async (id) => {
      try {
        const value = await conductor.waitJob(id, 0, signal);
        if (unknownState(value) || !['running', 'completed', 'failed', 'cancelled'].includes(value.execution_status ?? value.status)) {
          throw new Error(errorText(value.error ?? value.error_kind ?? `任务 ${id} 状态不可用`));
        }
        return value;
      } catch (error) { warn(error); }
    };
    const checks = new Map();
    const mine = writeRoots(args, exec);
    const running = preloadedRunning ?? await listRunningJobs(signal);
    if (running.error) {
      warn(running.error);
    } else {
      for (const job of running.jobs) {
        const id = job.context?.verification_of;
        if (!id || (job.execution_status ?? job.status) !== 'running') continue;
        // 粗筛：核验的目录和 scope（就是原单的目录和产物范围）与这一单的写入范围不沾边的，不用再读原单。
        // per-job 隔离核验的 cwd 是 _j/<n>，先映射回逻辑 conv_wt 再粗筛，避免漏拦真正同文件重叠的写单。
        const near = [job.cwd, ...(job.scope_paths ?? [])].filter(p => typeof p === 'string' && p).map(p => normPath(toLogicalPath(p, job)));
        if (near.length && !mine.some(a => near.some(b => under(a, b) || under(b, a)))) continue;
        if (!checks.has(id)) checks.set(id, []);
        checks.get(id).push({ id: job.job_id, owner: job.context?.owner });
      }
    }
    const callerOwner = exec?.agent?.id;
    // 原单和核验各起一次 wsl.exe，并行读。
    const hits = (await Promise.all([...checks].map(async ([id, verificationEntries]) => {
      const source = await readStatus(id);
      if (!source) return;
      const overlap = verificationWriteOverlap(source, args, exec);
      if (!overlap.length) return;
      // 列表之后才结束的核验不再挡这一单。
      const values = await Promise.all(verificationEntries.map(entry => readStatus(entry.id)));
      const runningEntries = verificationEntries
        .map((entry, i) => ({ ...entry, value: values[i] }))
        .filter(({ value }) => (value?.execution_status ?? value?.status) === 'running');
      if (!runningEntries.length) return;
      const ownRunning = runningEntries
        .filter(entry => owns(callerOwner, entry.value?.context?.owner ?? entry.owner ?? source.context?.owner))
        .map(entry => entry.id);
      const foreignRunning = runningEntries
        .filter(entry => !owns(callerOwner, entry.value?.context?.owner ?? entry.owner ?? source.context?.owner))
        .map(entry => entry.id);
      const { fullDir, paths: monitored } = verificationMonitoredPaths(source);
      return { id, overlap, ownRunning, foreignRunning, fullDir, cwd: source.cwd ? taskScopePath(source.cwd, '.') : '', monitored };
    }))).filter(Boolean);
    if (!hits.length) return;
    const ownWaiting = hits.flatMap(hit => hit.ownRunning);
    const foreignWaiting = hits.flatMap(hit => hit.foreignRunning);
    const fullDirHits = hits.filter(hit => hit.fullDir);
    const overlapText = [...new Set(hits.flatMap(hit => hit.overlap))].slice(0, 3).join('、');
    const idsText = hits.map(hit => hit.id).join('、');
    const monitoredText = [...new Set(hits.flatMap(hit => hit.monitored))].slice(0, 3).join('、');
    const fullDirNote = `（任务 ${fullDirHits.map(hit => hit.id).join('、')} 未声明 scope，核验监控整个任务目录 ${[...new Set(fullDirHits.map(hit => hit.cwd).filter(Boolean))].slice(0, 3).join('、')}，该目录下任意子路径都会重叠，不要仅换子路径重试）`;
    const prefix = `${tool}: 这一单的写入范围（${overlapText}）与任务 ${idsText} 的产物或 scope 重叠，不能边改边核验，未派出这一单。`;
    if (!ownWaiting.length) {
      const foreignNote = tool === 'codex_continue' ? ''
        : fullDirHits.length ? fullDirNote : `（对方监控范围：${monitoredText}）`;
      return `${prefix}该核验属于其他会话，等它结束（通常几分钟）或把写入范围缩小到不重叠的路径${foreignNote}。`;
    }
    const wait = JSON.stringify({ job_id: ownWaiting[0], ...(ownWaiting.length > 1 ? { job_ids: ownWaiting.slice(1) } : {}), wait_seconds: 3600 });
    const scopeAdvice = tool === 'codex_continue' ? '。'
      : fullDirHits.length ? `${fullDirNote}。`
        : `；或把这一单的写入范围缩小到不重叠的路径（对方监控范围：${monitoredText}）。`;
    if (!foreignWaiting.length) {
      return `${prefix}核验还在跑（${ownWaiting.join('、')}）：用 codex_status(${wait}) 等它结束再派${scopeAdvice}`;
    }
    const foreignNote = tool === 'codex_continue' ? ''
      : fullDirHits.length ? fullDirNote : `（对方监控范围：${monitoredText}）`;
    return `${prefix}本会话核验还在跑（${ownWaiting.join('、')}）：用 codex_status(${wait}) 等它结束再派；另有其他会话的核验也在跑，等它结束（通常几分钟）或把写入范围缩小到不重叠的路径${foreignNote}。`;
  }
  const reuseVerification = (id, value) => {
    if (!value.job_id) return value;
    const next = value.status === 'running' ? `对 ${id} 的核验已在跑（任务 ${value.job_id}），不重复派` : undefined;
    return { ...value, existing_verification: true, ...(next ? { next } : {}) };
  };

  const verifyTool = {
    name: 'codex_verify',
    description: cfg.verifyPaused ? VERIFY_PAUSED : '独立核验本会话一个已结束的任务：新会话、只读，沿用原目录和主机访问。核验只做一层，核验任务本身不能再核验。' +
      verifyEngineGuide +
      (cfg.verificationReuse ? '没有可核验产出的受阻任务不派核验。文件和核验范围都未变时复用上一份核验。' : '') +
      '回到出处抽查产物中的结论；结束后用 codex_review 记录原任务的验收。' + WAIT_GUIDANCE,
    presentCall: (a) => ({ card: 'generic', kind: 'execute', title: `独立核验 Codex ${a?.job_id ?? ''}` }),
    parameters: { type: 'object', properties: {
      job_id: { type: 'string', description: '本会话已结束的 runner job_id。' },
      engine: verifyEngineParameter,
      focus: { type: 'string', description: '可选，重点核对什么。' },
      samples: { type: 'integer', minimum: 1, maximum: 30, description: '默认抽查 8 条，最多 30 条。' },
      wait_seconds: { type: 'integer', minimum: 0, description: waitSecondsDescription },
    }, required: ['job_id'] },
    output: OUTPUT,
    async execute(args, exec) {
      if (cfg.verifyPaused) throw new Error(VERIFY_PAUSED);
      checkEngine(args?.engine);
      if (typeof args?.job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args.job_id)) throw new Error('codex_verify: job_id 无效；请用 codex_jobs 找回 runner 任务编号');
      if (args.focus !== undefined && typeof args.focus !== 'string') throw new Error('codex_verify: focus 必须是字符串');
      if (args.samples !== undefined && (!Number.isInteger(args.samples) || args.samples < 1 || args.samples > 30)) throw new Error('codex_verify: samples 必须是 1–30 的整数');
      if (args.wait_seconds !== undefined && (!Number.isInteger(args.wait_seconds) || args.wait_seconds < 0)) throw new Error('codex_verify: wait_seconds 必须是非负整数');
      const owner = exec?.agent?.id;
      if (!owner) throw new Error('codex_verify: 当前调用没有会话 ID');
      const automatic = exec[automaticVerification];
      const source = automatic ?? await conductor.waitJob(args.job_id, 0, exec?.signal);
      if (unknownState(source) || !['running', 'completed', 'failed', 'cancelled'].includes(source.status)) throw new Error('codex_verify: 原任务状态未知，请先用 codex_status 确认');
      if (!owns(owner, source.context?.owner)) throw new Error('codex_verify: 原任务归属未知或不属于当前会话');
      if (source.context.verification_of) throw new Error(await verificationOnlyRefusal('codex_verify', source, exec?.signal));
      if (source.status === 'running') throw new Error(`codex_verify: 原任务还在运行。${waitForJob(args.job_id)}等它结束后再核验。`);
      if (source.error_kind === 'model_refused' && !(source.report ?? source.structured)?.files_changed?.length &&
          !source.files_changed?.length && !source.files_changed_total && !source.write_paths?.length &&
          !source.diff_files && !source.output) {
        throw new Error(`codex_verify: 原任务 ${source.job_id} 已被执行模型拒绝（model_refused）且无任何改动产物，不必核验这种单。请先按原拒答回执处理，不要对无产物的拒答单派核验。`);
      }
      if (infraFailed(source)) {
        throw new Error(`codex_verify: 原任务 ${source.job_id} 因 ${source.error_kind} 失败，执行端没跑命令也没改文件，不必核验。` +
          (source.context.continuation?.parent_job_id ? `对上一轮 ${source.context.continuation.parent_job_id} 调 codex_continue 重新续接。` : '按原任务书重新派单。'));
      }
      if (cfg.verificationReuse && withoutVerificationProduct(source)) {
        throw new Error(`codex_verify: 原任务 ${source.job_id} 受阻，未记录改动或可核验结果。先处理原阻塞。`);
      }
      if (!source.cwd || !source.log_dir || typeof source.context.task !== 'string' || !Array.isArray(source.context.acceptance) || !source.context.acceptance.length ||
          !['read-only', 'workspace-write', 'danger-full-access'].includes(source.sandbox)) throw new Error('codex_verify: 原任务缺少目录、任务书、验收标准或执行设置，无法独立核验');
      const id = source.job_id;
      const pending = verificationStarts.get(id);
      if (pending) {
        const { value, error, existing } = await pending;
        exec?.signal?.throwIfAborted();
        if (error) throw error;
        if (existing && value.status !== 'running' && !automatic) return verifyTool.execute(args, exec);
        return reuseVerification(id, value);
      }
      const receipt = Promise.withResolvers();
      verificationStarts.set(id, receipt.promise);
      const release = () => { if (verificationStarts.get(id) === receipt.promise) verificationStarts.delete(id); };
      try {
        const { existing, done } = cfg.verificationReuse ? await verificationReuseCheck(source, args, owner, automatic, exec?.signal)
          : { existing: await findVerification(id, owner, automatic, exec?.signal) };
        if (existing) {
          receipt.resolve({ value: existing, existing: true });
          return reuseVerification(id, existing);
        }
        if (done) {
          throw new Error(`codex_verify: ${id} 已完成 ${done.length} 次独立核验（${done.map(job => job.job_id).join('、')}），不再派第 ${done.length + 1} 次。` +
            '按已有核验结论用 codex_review 记录：仍缺依据的条目改记 needs_changes，或用 accepted_deviations 保留原状态并写明原因；向用户如实说明哪一条没核验成。');
        }
        const { writers, otherRunningExec } = await verificationPreflight(source, owner, exec?.signal);
        if (exec?.[verifyMetaSymbol]) exec[verifyMetaSymbol].otherRunningExec = otherRunningExec;
        if (writers.length) {
          const next = `写任务 ${writers.join('、')} 的路径与核验目录或监控路径重叠，未启动核验。等它们结束后再调用 codex_verify ${id}。`;
          const value = { status: 'blocked', error_kind: 'verification_writes_running', blocking_jobs: writers, error: next, next };
          receipt.resolve({ value });
          return value;
        }
        return await dispatchVerification(source, args, exec, started => {
          receipt.resolve({ value: started });
          release();
        }, otherRunningExec);
      } catch (error) {
        receipt.resolve({ error });
        throw error;
      } finally {
        release();
      }
    },
  };
  registerTool(verifyTool);

  // 核验只做一层：核验任务的报告已自动算作原任务的独立依据（criterionSupport），复核或再核验核验任务只会一层套一层，
  // 更深的核验也不算原任务的依据（2026-11-22 一单被套了 13 层、约 3.5 小时）。
  async function verificationOnlyRefusal(tool, source, signal) {
    let root = source.context.verification_of;
    // 旧版留下的核验链指向上一层核验，沿链找到原任务。
    for (let hops = 0; hops < 20; hops++) {
      const up = await conductor.waitJob(root, 0, signal).catch(() => undefined);
      if (!up || unknownState(up) || !up.context?.verification_of) break;
      root = up.context.verification_of;
    }
    return `${tool}: ${source.job_id} 是核验任务（核验对象 ${source.context.verification_of}）。核验只做一层：核验任务本身不复核、也不再核验，` +
      `它的报告已自动算作原任务的独立依据。直接用 codex_review 记录原任务 ${root}；对核验结论有疑问时，对 ${root} 再派 codex_verify 并在 focus 写明要复查哪条结论。`;
  }

  async function dispatchVerification(source, args, exec, onStarted, otherRunningExec = false) {
    source = withReport(source);
    rememberProducts(source);
    const samples = args.samples ?? 8;
    const required = mustVerifyCriteria(source);
    const excluded = historicalIndexes(source);
    const historicalRows = cfg.historicalGapReview && ['accepted_deviations', 'needs_changes'].includes(source.verification?.status)
      ? new Set((source.verification.report_rows ?? []).filter(item => item.historical_gap).map(item => item.row)) : new Set();
    if (excluded.length === source.context.acceptance.length && !required.length) {
      throw new Error(`codex_verify: 原任务 ${source.job_id} 的验收全是已结案的不可补回历史证据，无需核验。`);
    }
    const engine = verifyEngine(args.engine, source, cfg);
    const same = engine === jobEngine(source);
    const options = source.task_options ?? {};
    const verifySlot = await prepareVerifySlot(source);
    const verifyCwd = verifySlot?.cwd ?? source.cwd;
    const sourceIntentId = intentStore.resolveJobIntentId(exec?.agent?.id ?? source.context?.owner, source, { aliases });
    const verifyRouting = {
      ...(cfg.verificationReuse ? { verification_scope: verificationScope(source, args, excluded) } : {}),
      ...(exec?.[verifyMetaSymbol]?.riskTierSampled === true ? { risk_tier_sampled: true } : {}),
      ...(verifySlot?.routing ?? {}),
      ...(sourceIntentId ? { intent_id: sourceIntentId } : {}),
    };
    let startAttempted = false;
    const wrappedOnStarted = async (started) => {
      await onStarted?.(started);
    };
    try {
      const flagged = flaggedCriteria(source).filter(item => !required.some(entry => entry.key === item.key) &&
        !excluded.includes(item.index) && !historicalRows.has(item.row));
      return await dispatch({ task: verificationTask(source, { ...args, samples }, required, excluded, verifySlot, flagged),
        acceptance: [...required.map(verifyCriterionItem), '读取原任务书、验收标准和已产出的文件，明确核验范围。',
          `独立抽查 ${samples} 条带出处的结论；不足时全部核对并说明实际条数。`,
          `${SAMPLE_VERDICT}；不属实时给出实际情况，无法确认时说明缺口。`,
          '全程保持项目和系统状态只读，测试的临时文件和缓存写入项目外。',
          // 原报告自标未满足的验收项逐条单列，核验结论可作为这些项的独立依据。
          ...flagged.map(verifyCriterionItem)],
        cwd: verifyCwd, write: false, scope: [], writable_roots: [],
        engine,
        host_access: source.sandbox === 'danger-full-access',
        use_user_config: source.task_options?.use_user_config === true,
        // 核验只读：配置了 readOnlyEffort 时按它，否则沿用原任务的思考程度。
        ...(engine === 'codex' ? {
          effort: cfg.readOnlyEffort || (same ? options.effort : cfg.effort) || undefined,
          model: cfg.modelAB.enabled || !same ? cfg.model : options.model ?? '',
          service_tier: cfg.verifyServiceTier || (same ? options.service_tier ?? '' : cfg.serviceTier),
        } : same ? { model: options.model ?? undefined, effort: options.effort ?? undefined } : {}),
        ...(args.wait_seconds !== undefined ? { wait_seconds: args.wait_seconds } : {}),
      }, exec, undefined, undefined, source.job_id, undefined,
      Object.keys(verifyRouting).length ? verifyRouting : undefined,
      {
        onStarted: wrappedOnStarted,
        onStartAttempted: () => { startAttempted = true; },
        verifySlot,
        otherRunningExec,
        verificationSource: source,
        ...(exec[automaticVerification] ? { automaticSource: source } : {}),
      });
    } catch (error) {
      if (verifySlot && !startAttempted) await releaseVerifySlot(verifySlot, { confirmedNotStarted: true });
      throw error;
    } finally {
      if (verifySlot) clearActiveDispatchSlot(verifySlot.repo, verifySlot.slot_id, verifySlot.verifyOwner);
    }
  }

  const HUMAN_SOURCE_KEYS = new Set(['kind', 'rpcId', 'clientTimeZone', 'principal']);
  const STATUS_WAKE_MACHINE_TEXT = /^\s*(?:\[codex-conductor(?:\s|\])|\/loopx 这是会话交接后的续接|继续。宿主在你上一轮运行期间重启了|Continue\. The harness was restarted while your previous turn|Продолжай\. Хост перезапустился)/;

  // Fail-closed：只认明确的人类用户消息（DSH user / user-rpc），插件代发、自动续跑、交接、子代理、核验回执和来源不明的消息一律不唤醒。
  function isHumanWakeMessage(message) {
    if (!message || typeof message !== 'object') return false;
    if (message.role !== undefined && message.role !== 'user') return false;
    const source = message.source;
    if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
    if (source.kind !== 'user') return false;
    for (const key of Object.keys(source)) {
      if (!HUMAN_SOURCE_KEYS.has(key) && source[key] !== undefined) return false;
    }
    if (source.rpcId !== undefined && (typeof source.rpcId !== 'string' || source.rpcId.startsWith('handover-'))) return false;
    if (source.principal !== undefined && (typeof source.principal !== 'object' || source.principal === null ||
        !['owner', 'share-viewer'].includes(source.principal.kind))) return false;
    const content = message.content;
    if (!Array.isArray(content) || content.length === 0) return false;
    const text = content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');
    if (STATUS_WAKE_MACHINE_TEXT.test(text)) return false;
    const autoMsg = cfg.autoResume?.message?.trim();
    if (autoMsg && text.trim() === autoMsg) return false;
    return true;
  }

  function inboxTarget(agent, message) {
    const match = (list) => Array.isArray(list) && list.some((m) => m === message || (typeof message.id === 'string' && message.id && m?.id === message.id));
    if (match(agent?.inbox?.nextStep)) return 'next-step';
    if (match(agent?.inbox?.nextTurn)) return 'next-turn';
    return null;
  }

  function yieldedToUser(runningIds, { threadNote, errorLine } = {}) {
    const ids = runningIds.filter(Boolean);
    const line = `用户发来新消息，先回应用户；以下任务仍在后台运行，不要取消或重派，回应后再用 codex_status 续等：${ids.join('、')}`;
    const header = `yielded_to_user${ids[0] ? `  job_id: ${ids[0]}` : ''}${ids.length > 1 ? `  job_ids: ${ids.join('、')}` : ''}`;
    return {
      status: 'yielded_to_user',
      ...(ids[0] ? { job_id: ids[0] } : {}),
      job_ids: ids,
      next: line,
      rendered: [header, threadNote, line, errorLine].filter(Boolean).join('\n'),
    };
  }

  function createStatusWake(exec, seconds) {
    const mode = cfg.statusWake;
    const sessionId = exec?.agent?.id;
    if (!(seconds > 0) || mode === 'off' || !sessionId || typeof ctx.on !== 'function') return null;
    const controller = new AbortController();
    const promoting = new Set();
    let disposed = false;
    let woke = false;

    const isLiveSessionAgent = (agent) => {
      if (!agent || agent.id !== sessionId) return false;
      const live = ctx.get?.('agents')?.get?.(sessionId);
      return live === undefined || live === agent;
    };
    const trigger = () => {
      if (disposed || woke) return;
      woke = true;
      controller.abort();
    };
    const handleMessage = (agent, message) => {
      if (disposed || woke) return;
      if (!isLiveSessionAgent(agent) || !isHumanWakeMessage(message)) return;
      const target = inboxTarget(agent, message);
      if (target === 'next-step') {
        if (typeof message.id === 'string' && promoting.has(message.id)) return;
        trigger();
        return;
      }
      if (target === 'next-turn' && mode === 'any') {
        const itemId = message.id;
        if (typeof itemId !== 'string' || !itemId || promoting.has(itemId)) return;
        const sc = ctx.get?.('sessionController');
        if (typeof sc?.updateQueue !== 'function') {
          ctx.logger?.warn?.(`[codex-conductor] 会话 ${sessionId} 收到排队消息，但 sessionController.updateQueue 不可用，跳过唤醒。`);
          return;
        }
        promoting.add(itemId);
        Promise.resolve().then(() => {
          if (disposed || woke) return;
          return sc.updateQueue({ sessionId, itemId, action: { kind: 'steer' } });
        }).then(
          () => {
            promoting.delete(itemId);
            if (!disposed) trigger();
          },
          (error) => {
            promoting.delete(itemId);
            if (disposed) return;
            if (inboxTarget(agent, message) === 'next-step') {
              trigger();
              return;
            }
            ctx.logger?.warn?.(`[codex-conductor] 会话 ${sessionId} 排队消息 ${itemId} 转插话失败，保持等待：${errorText(error)}`);
          },
        );
      }
    };

    const off = ctx.on('agent/inbox/inserted', (payload) => {
      try {
        if (!payload || typeof payload !== 'object') return;
        handleMessage(payload.agent, payload.message);
      } catch (error) {
        ctx.logger?.warn?.(`[codex-conductor] statusWake 监听处理失败：${errorText(error)}`);
      }
    });

    const initialAgent = ctx.get?.('agents')?.get?.(sessionId) ?? exec.agent;
    if (isLiveSessionAgent(initialAgent)) {
      const nextStep = Array.isArray(initialAgent.inbox?.nextStep) ? initialAgent.inbox.nextStep : [];
      const nextTurn = mode === 'any' && Array.isArray(initialAgent.inbox?.nextTurn) ? initialAgent.inbox.nextTurn : [];
      for (const message of [...nextStep, ...nextTurn]) {
        handleMessage(initialAgent, message);
        if (woke || promoting.size > 0) break;
      }
    }

    return {
      signal: controller.signal,
      get woke() { return woke; },
      dispose() {
        disposed = true;
        try { if (typeof off === 'function') off(); } catch {}
      },
    };
  }

  // codex_status 的等待部分：解析线程号、核对归属后等这一单。stop / wake 只撤销这一次观察，任务照常跑。
  async function waitStatus(jobArg, seconds, exec, stop, wake) {
    // 普通任务号不经过 await，保持原来的调用时序。
    const { jobId, note } = THREAD_ID.test(jobArg) ? await threadJob(jobArg, exec, 'codex_status', exec?.signal) : { jobId: jobArg };
    const value = await queryWithTimeout(async (signal) => {
      const bg = liveBackground(jobId, exec);
      // 原生后台状态不一定带 runner 归属，热加载后的首次等待先查持久化任务。
      if (bg && restrictedReads(exec)) {
        await ensureOwnJob(jobId, exec, 'codex_status');
        signal.throwIfAborted();
      }
      const waitSignal = exec?.signal || stop || wake ? AbortSignal.any([signal, exec?.signal, stop, wake?.signal].filter(Boolean)) : signal;
      try {
        return await collect(jobId, bg, seconds, waitSignal);
      } catch (error) {
        if (wake?.woke && !exec?.signal?.aborted && !signal.aborted) {
          return { job_id: jobId, status: 'yielded_to_user' };
        }
        throw error;
      }
    }, undefined, seconds * 1000 + QUERY_TIMEOUT_MS);
    return { value, note };
  }
  // codex_status 的整理部分：结束的结果补派自动核验、登记后台通知，并压掉无变化的重复查询。
  async function showStatus({ value, note }, seconds, exec) {
    if (restrictedReads(exec) && !value.rendered) checkJobOwner(value, exec, 'codex_status');
    const result = value.rendered ? await verifyRendered(value, exec) : notifyOnDone(await finishStatus(value, exec), exec, finishStatus);
    const shown = dampenStatus(result, exec, 'codex_status', seconds) ?? result;
    return !note ? shown : typeof shown.rendered === 'string' ? { ...shown, rendered: `${note}\n${shown.rendered}` }
      : { ...shown, next: shown.next ? `${note}\n${shown.next}` : note };
  }
  const appendLine = (shown, line) => typeof shown.rendered === 'string' ? { ...shown, rendered: `${shown.rendered}\n${line}` }
    : { ...shown, next: shown.next ? `${shown.next}\n${line}` : line };
  const notifiedPersistTasks = new Set();
  function consumePersistIntoWorktreeNotices(owner) {
    if (!owner || typeof mergeHealthStore?.all !== 'function') return '';
    const entries = Object.values(mergeHealthStore.all() || {});
    const activeKeys = new Set();
    for (const entry of entries) {
      if (entry?.source === 'persist_into_worktree') {
        const key = typeof entry.key === 'string' && entry.key ? entry.key : `persist_into_worktree::${entry.task_name ?? ''}`;
        activeKeys.add(key.toLowerCase());
      }
    }
    for (const k of notifiedPersistTasks) {
      if (!activeKeys.has(k)) notifiedPersistTasks.delete(k);
    }
    const chain = new Set([owner, ...aliases.predecessors(owner)]);
    const pending = [];
    for (const entry of entries) {
      if (!entry || entry.source !== 'persist_into_worktree') continue;
      if (!entry.sessionId || !owns(owner, entry.sessionId)) continue;
      const key = typeof entry.key === 'string' && entry.key ? entry.key : `persist_into_worktree::${entry.task_name ?? ''}`;
      const taskKeyLower = key.toLowerCase();
      if (notifiedPersistTasks.has(taskKeyLower)) continue;
      const notified = Array.isArray(entry.notified_sessions) ? entry.notified_sessions : [];
      if (notified.some((id) => chain.has(id))) continue;
      if (typeof entry.message === 'string' && entry.message.trim()) {
        pending.push({ key, taskKeyLower, message: entry.message.trim() });
      }
    }
    if (!pending.length) return '';
    for (const item of pending) notifiedPersistTasks.add(item.taskKeyLower);
    mergeHealthStore.markPersistIntoWorktreeNotified?.(pending.map((p) => p.key), owner);
    return pending.map((p) => p.message).join('\n');
  }
  function withPersistNotice(receipt, owner) {
    const notice = consumePersistIntoWorktreeNotices(owner);
    if (!notice || !receipt || typeof receipt !== 'object') return receipt;
    return appendLine(receipt, notice);
  }
  // 同时等本批多单：哪单先结束先返回，同时结束的一并返回，其余继续跑。先等后整理：撤销落选的观察不会打断
  // 已结束任务的核验补派；被撤销的观察没有领取结果，DSH 照常把它们的完成通知送回。
  // 并行后一次只等一单，别的单先结束也要等这单回来才验收：2026-11-24 一个会话 6 次因此晚验收，合计约 17 分钟。
  async function statusAny(ids, seconds, exec) {
    const wake = createStatusWake(exec, seconds);
    const stops = ids.map(() => new AbortController());
    const errors = [];
    let stopped = false;
    let results;
    try {
      const waits = ids.map((id, i) => waitStatus(id, seconds, exec, stops[i].signal, wake).catch((error) => {
        if (!stopped && !(wake?.woke && !exec?.signal?.aborted)) errors.push(`${id}：${errorText(error)}`);
      }));
      await Promise.any(waits.map((w) => w.then((r) => r && r.value.status !== 'running' ? r : Promise.reject()))).catch(() => {});
      stopped = true;
      stops.forEach((s) => s.abort());
      results = await Promise.all(waits);
    } finally {
      wake?.dispose();
    }
    exec?.signal?.throwIfAborted();
    const done = results.filter((r) => r && r.value.status !== 'running' && r.value.status !== 'yielded_to_user');
    const finishedIds = new Set(done.map((r) => r.value.job_id));
    const failedIds = new Set(errors.map((e) => e.slice(0, e.indexOf('：'))));
    const rest = ids.map((id, i) => results[i]?.value.job_id ?? id).filter((id, i) => !finishedIds.has(id) && !failedIds.has(ids[i]));
    const again = `codex_status(${JSON.stringify({ job_id: rest[0], ...(rest.length > 1 ? { job_ids: rest.slice(1) } : {}), wait_seconds: 3600 })})`;
    const errorLine = errors.length ? `以下任务这次没能查询：${errors.join('；')}` : '';
    if (!done.length && wake?.woke) {
      return yieldedToUser(rest.length ? rest : ids, { errorLine });
    }
    if (!done.length) {
      const first = results.find(Boolean);
      if (!first) throw new Error(`codex_status: ${errorLine}`);
      const shown = await showStatus(first, seconds, exec);
      if (jobWorktreesFile && cfg.worktree.repos.length) await reconcileJobSlots({ signal: exec?.signal }).catch(() => {});
      const out = [rest.length && `本批 ${rest.length} 单到点仍都在跑：${rest.join('、')}。用 ${again} 接着等。`, errorLine].filter(Boolean).reduce(appendLine, shown);
      const idleLine = await geminiIdleSlotLine(exec?.signal);
      return withIdleSlotLine(withPersistNotice(out, exec?.agent?.id), idleLine, { stripWhenEmpty: Boolean(cfg.gemini?.command) });
    }
    const restLine = rest.length ? `其余仍在跑：${rest.join('、')}。验收后用 ${again} 接着等。` : '';
    const shown = [];
    for (const item of done) shown.push(await showStatus(item, seconds, exec));
    if (jobWorktreesFile && cfg.worktree.repos.length) await reconcileJobSlots({ signal: exec?.signal }).catch(() => {});
    const notes = [restLine, errorLine].filter(Boolean);
    if (shown.length === 1) {
      const out = notes.reduce(appendLine, shown[0]);
      const idleLine = await geminiIdleSlotLine(exec?.signal);
      return withIdleSlotLine(withPersistNotice(out, exec?.agent?.id), idleLine, { stripWhenEmpty: Boolean(cfg.gemini?.command) });
    }
    const text = (s) => render(s).map((part) => part.text).join('\n');
    const batchOut = { job_id: shown[0].job_id, status: shown[0].status, finished: shown.map((s) => s.job_id),
      rendered: [`本批有 ${shown.length} 单同时结束：${shown.map((s) => s.job_id).join('、')}，逐单列出。`,
        ...shown.map((s, i) => `=== ${i + 1}/${shown.length} · ${s.job_id} ===\n${text(s)}`), ...notes].join('\n\n') };
    const idleLine = await geminiIdleSlotLine(exec?.signal);
    return withIdleSlotLine(withPersistNotice(batchOut, exec?.agent?.id), idleLine, { stripWhenEmpty: Boolean(cfg.gemini?.command) });
  }

  registerTool({
    ...PRESENT.codex_status,
    name: 'codex_status',
    description: '等待 job_id 对应的任务；本批还有别的单在跑时，把它们放进 job_ids 一起等，哪单先结束先返回哪单（同时结束的一并返回），其余继续跑。' +
      WAIT_GUIDANCE +
      '中止本工具或 job_output 只停止观察。取消用 codex_cancel 或后台任务的显式取消。运行中返回最近活动及距今秒数、阶段和尝试轮次。' +
      '用 codex_output 分段读取任务、验收标准和报告。',
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '派单返回的 runner job_id。' },
        job_ids: { type: 'array', items: { type: 'string' }, maxItems: 20,
          description: '可选：本批其余仍在跑的 runner job_id。和 job_id 一起等，哪单先结束先返回，同时结束的一并返回。' },
        wait_seconds: { type: 'integer', description: '传 3600 在本轮等待，超时续等仍在跑的任务。省略或 0 即时查询，勿重复轮询。中止等待不取消 Codex。' },
      },
      required: ['job_id'],
    },
    output: OUTPUT,
    async execute(args, exec) {
      const valid = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id);
      if (!valid(args?.job_id)) throw new Error('codex_status: job_id 无效；请用 codex_jobs 找回 runner 任务编号');
      if (args.wait_seconds !== undefined && (!Number.isInteger(args.wait_seconds) || args.wait_seconds < 0)) {
        throw new Error('codex_status: wait_seconds 必须是非负整数');
      }
      if (args.job_ids !== undefined && (!Array.isArray(args.job_ids) || args.job_ids.length > 20 || !args.job_ids.every(valid))) {
        throw new Error('codex_status: job_ids 必须是最多 20 个 runner job_id 的数组，如 "job_ids":["JOB-2","JOB-3"]');
      }
      const ids = [...new Set([args.job_id, ...(args.job_ids ?? [])])];
      if (ids.length > 1) return statusAny(ids, Math.min(args.wait_seconds ?? 0, 86_400), exec);
      // 单任务保持原来的写法和调用时序：多一层 async 中转就会和加载时的自动核验补派换先后。
      // 普通任务号不经过 await，保持原来的调用时序。
      const { jobId, note: threadNote } = THREAD_ID.test(args.job_id) ? await threadJob(args.job_id, exec, 'codex_status', exec?.signal) : { jobId: args.job_id };
      args = { ...args, job_id: jobId };
      const seconds = Math.min(args.wait_seconds ?? 0, 86_400);
      const wake = createStatusWake(exec, seconds);
      let value;
      try {
        value = await queryWithTimeout(async (signal) => {
          const bg = liveBackground(args.job_id, exec);
          // 原生后台状态不一定带 runner 归属，热加载后的首次等待先查持久化任务。
          if (bg && restrictedReads(exec)) {
            await ensureOwnJob(args.job_id, exec, 'codex_status');
            signal.throwIfAborted();
          }
          const waitSignal = exec?.signal || wake ? AbortSignal.any([signal, exec?.signal, wake?.signal].filter(Boolean)) : signal;
          try {
            return await collect(args.job_id, bg, seconds, waitSignal);
          } catch (error) {
            if (wake?.woke && !exec?.signal?.aborted && !signal.aborted) {
              return { job_id: args.job_id, status: 'yielded_to_user' };
            }
            throw error;
          }
        }, undefined, seconds * 1000 + QUERY_TIMEOUT_MS);
      } finally {
        wake?.dispose();
      }
      if (value.status === 'yielded_to_user') return yieldedToUser([args.job_id], { threadNote });
      if (restrictedReads(exec) && !value.rendered) checkJobOwner(value, exec, 'codex_status');
      const result = value.rendered ? await verifyRendered(value, exec) : notifyOnDone(await finishStatus(value, exec), exec, finishStatus);
      if (jobWorktreesFile && cfg.worktree.repos.length) await reconcileJobSlots({ signal: exec?.signal }).catch(() => {});
      const shown = dampenStatus(result, exec, 'codex_status', seconds) ?? result;
      const out = !threadNote ? shown : typeof shown.rendered === 'string' ? { ...shown, rendered: `${threadNote}\n${shown.rendered}` }
        : { ...shown, next: shown.next ? `${threadNote}\n${shown.next}` : threadNote };
      const idleLine = await geminiIdleSlotLine(exec?.signal);
      return withIdleSlotLine(withPersistNotice(out, exec?.agent?.id), idleLine, { stripWhenEmpty: Boolean(cfg.gemini?.command) });
    },
  });

  registerTool({
    ...PRESENT.codex_cancel,
    name: 'codex_cancel',
    description: '按 runner job_id 取消任务，同时结束该任务的执行进程树。适用于 Codex 和 Gemini。',
    parameters: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'codex_run 返回的 job_id。' } },
      required: ['job_id'],
    },
    output: OUTPUT,
    async execute(args, exec) {
      if (typeof args?.job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args.job_id)) throw new Error('codex_cancel: job_id 无效；请用 codex_jobs 找回 runner 任务编号');
      await ensureOwnJob(args.job_id, exec, 'codex_cancel');
      const bg = liveBackground(args.job_id, exec);
      // open 模式也不取消别的会话的任务；本会话登记着的后台任务不用再查，归属未知的旧任务仍可取消。
      if (!bg && !restrictedReads(exec) && exec?.agent?.id) {
        const owner = (await conductor.waitJob(args.job_id, 0, exec.signal)).context?.owner;
        if (owner && !owns(exec.agent.id, owner)) {
          throw new Error(`codex_cancel: 任务 ${args.job_id} 属于另一个会话，未取消。确需取消时在该会话里操作，或由用户在设置的“Codex 指挥”面板取消。`);
        }
      }
      // 取消前先挂上等待：后台循环随后看到任务结束并结算，算作已被等到，DSH 不再另发一条结束通知。
      // 取消未确认时撤掉等待，免得吞掉任务之后真正结束时的通知。
      const stop = new AbortController();
      const settled = bg?.jobs.wait(bg.id, CANCEL_SETTLE_MS, bg.owner, stop.signal).catch(() => {});
      let value;
      try {
        value = await conductor.cancel(args.job_id);
      } catch (error) {
        stop.abort();
        throw error;
      }
      const unconfirmed = cancelUnconfirmed(value);
      if (unconfirmed) stop.abort();
      await settled;
      // 下一步要贴合「取消」这件事，不能套用重派话术
      const done = withReport({ job_id: args.job_id, ...value });
      let next;
      if (unconfirmed) {
        next = `取消未确认（${done.error_kind ?? done.status}），Codex 任务 ${args.job_id} 可能仍在运行：` +
          `用 codex_jobs 核对正确 job_id，再用 codex_status 查询 ${args.job_id}；需要取消时可再调用 codex_cancel，不要重派。`;
      } else if (done.status === 'completed') {
        // 取消没赶上：任务已经完成，改动已经留下，按完成处理
        next = `取消没有生效：任务在取消前已经完成，改动已经留下。先把这点告诉用户。\n${nextStep(done, undefined, undefined, cfg)}`;
      } else if (done.status === 'cancelled') {
        next = QUEUED_PHASES.includes(done.phase) ? nextStep(done, undefined, undefined, cfg)
          : '已按本次调用取消。可写任务可能已改了一部分且没有改动清单，核验或重派前先用 git status 或对比文件确认现状。';
      } else if (done.error_kind === 'repeated_failure') {
        next = nextStep(done, undefined, undefined, cfg);
      } else {
        next = `任务 ${args.job_id} 在取消前已经结束（${done.error_kind ?? done.status}），没有结束任何进程；是否重派或续跑由用户决定，不要自行重派。`;
      }
      return withCompletionNotices({ ...done, next }, exec, { allowFallback: false });
    },
  });

  async function historySelection(args, exec) {
    for (const key of ['cwd', 'session_id', 'thread_id', 'parent_job']) if (args[key] !== undefined &&
      (typeof args[key] !== 'string' || !args[key].trim())) throw new Error(`${key} 必须是非空字符串`);
    let owner = args.session_id === 'current' ? exec?.agent?.id : args.session_id;
    if (restrictedReads(exec)) {
      if (!exec.agent.id || (owner !== undefined && owner !== exec.agent.id)) throw new Error('只能读取本会话的任务记录；请用 session_id="current"。');
      owner = exec.agent.id;
    }
    if (args.session_id && owner === undefined) throw new Error('当前调用没有会话 ID');
    const cwd = args.cwd ?? (owner === undefined ? taskCwd({}, sessionCwd(exec), cfg.workspaces) : undefined);
    if (cwd === undefined && owner === undefined) throw new Error('请传 cwd 或 session_id');
    const historyOwner = owner ?? exec?.agent?.id;
    let events = historyOwner === exec?.agent?.id ? exec?.agent?.session?.log ?? [] : [];
    const query = owner !== undefined ? ctx.get?.('sessionQuery') : undefined;
    const observation = query ? await query.observeSession(owner, { projectionMode: 'none', signal: exec?.signal }) : undefined;
    let history, settled;
    try {
      events = observation?.events ?? events;
      const ownJobs = events.filter((e) => e.seq >= (observation?.inheritedEventCount ?? 0) &&
        (e.type === 'job/registered' || e.type === 'job/settled') && e.data.kind === 'codex' && e.data.owner === historyOwner);
      history = ownJobs.filter((e) => e.type === 'job/registered')
        .map((e) => ({ id: e.data.jobId, owner: e.data.owner, kind: e.data.kind, label: e.data.label }));
      settled = new Set(ownJobs.filter((e) => e.type === 'job/settled').map((e) => e.data.jobId));
    } finally { observation?.[Symbol.dispose](); }
    const native = (ctx.get?.('jobs')?.list(historyOwner) ?? []).filter((j) => j.owner === historyOwner);
    const linked = new Map([...history, ...native].filter((j) => j.kind === 'codex').flatMap((j) => {
      const match = /^Codex ([^\s·]+)/.exec(j.label ?? '');
      return match ? [[match[1], j]] : [];
    }));
    const filters = Object.fromEntries(['status', 'needs_attention', 'limit', 'offset', 'thread_id', 'parent_job']
      .filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));
    return { owner, linked, settled, filters: { ...filters, ...(cwd !== undefined ? { cwd } : {}),
      ...(owner !== undefined ? { owner, also_owners: aliases.predecessors(owner),
        ...(!restrictedReads(exec) ? { job_ids: [...linked.keys()] } : {}) } : {}) } };
  }

  async function recoverBackground(agent) {
    const owner = agent?.id;
    const agents = ctx.get?.('agents');
    if (!owner || agents?.get(owner) !== agent || !ctx.get?.('jobs')) return;
    const exec = { agent };
    const { linked, settled } = await historySelection({ session_id: 'current' }, exec);
    const pending = new Map([...linked].filter(([, entry]) => entry.status === undefined && !settled.has(entry.id)));
    if (!pending.size) return;
    for (let offset = 0; offset !== null;) {
      const history = await conductor.list({ owner, job_ids: [...pending.keys()], limit: 100, offset });
      if (!Array.isArray(history.jobs)) throw new Error('无法核对原任务状态');
      for (const value of history.jobs) {
        const entry = pending.get(value.job_id);
        if (!entry || value.context?.owner !== owner || unknownState(value) ||
            !['running', 'completed', 'failed', 'cancelled'].includes(value.status)) continue;
        if (agents.get(owner) !== agent) return;
        rememberDispatch(value.job_id, value.started_at * 1000);
        if (!liveBackground(value.job_id, exec, true)) background(value.job_id, exec, finishStatus, entry.label, value.context?.owner);
      }
      offset = history.next_offset ?? null;
    }
  }

  registerTool({
    name: 'codex_jobs',
    description: '只读列出 Codex 和 Gemini 任务，找回 runner job_id、引擎、原会话编号和本会话的 Harness 后台任务编号。' +
      '默认查当前工作区，可用 session_id="current" 查当前会话，或传指定会话 ID；旧任务归属未知时按 cwd 查。' +
      '可按执行状态或 needs_attention 筛选；新任务带派单版本和进程号，有在线后台记录时同时显示 Harness 后台状态。' +
      'completed 只表示执行结束，自报全部满足仍需独立核验。不会启动或恢复任务。',
    presentCall: () => ({ card: 'generic', kind: 'read', title: 'Codex 任务历史' }),
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '任务工作目录，省略且未指定会话时使用当前工作区。' },
        session_id: { type: 'string', description: 'Harness 会话 ID；current 表示当前会话。' },
        status: { type: 'string', enum: ['running', 'completed', 'cancelled', 'failed', 'unknown'], description: '按执行状态筛选。' },
        needs_attention: { type: 'boolean', description: '仅列出失败、取消、报告异常、受阻或有未解决事项的任务。' },
        thread_id: { type: 'string', description: '仅查指定 Codex 线程。' },
        parent_job: { type: 'string', description: '仅查从这个 runner job_id 续接的后续轮次。' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '每页条数，默认 20。' },
        offset: { type: 'integer', minimum: 0, description: '分页起点，默认 0。' },
      },
    },
    output: DATA_OUTPUT,
    async execute(args = {}, exec) {
      if (args.status !== undefined && !['running', 'completed', 'cancelled', 'failed', 'unknown'].includes(args.status)) throw new Error('codex_jobs: status 无效');
      if (args.needs_attention !== undefined && typeof args.needs_attention !== 'boolean') throw new Error('codex_jobs: needs_attention 必须是布尔值');
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) throw new Error('codex_jobs: limit 必须是 1–100 的整数');
      if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) throw new Error('codex_jobs: offset 必须是非负整数');
      return queryWithTimeout(async (signal) => {
        const { filters, linked, owner } = await historySelection(args, { ...exec, signal });
        signal.throwIfAborted();
        const value = await conductor.list(filters, signal);
        if (!Array.isArray(value.jobs)) return value;
        const hint = handoverHint(exec?.agent);
        return { ...value, jobs: value.jobs.map((job) => {
          const bg = linked.get(job.job_id);
          return { ...listedJob(job), ...(bg ? { background_job_id: bg.id, owner: bg.owner,
            ...(bg.status ? { background_status: bg.status } : {}) } : {}) };
        }), ...(owner !== undefined ? { note: '无法从会话历史或任务元数据确认归属的旧任务，可用 cwd 按工作区找回；完整结果用 codex_output 读取。' } : {}),
          ...(hint ? { handover_hint: hint } : {}) };
      }, exec?.signal);
    },
  });

  registerTool({
    name: 'codex_output',
    description: '只读、可重复地分段读取 Codex 或 Gemini 的完整原始报告、runner 结果、任务书与验收标准或诊断日志。' +
      'job_output 截断或已经消费结果时，用本工具找回；不会消费报告、启动或恢复任务。' +
      'offset 和 next_offset 按 Unicode 字符计算，按 next_offset 接着读取，直至 eof=true。',
    presentCall: (a) => ({ card: 'generic', kind: 'read', title: `Codex 完整结果 ${a?.job_id ?? ''}` }),
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'runner job_id；可用 codex_jobs 找回，不是 Harness 的 background_job_id。' },
        artifact: { type: 'string', enum: ['report', 'result', 'context', 'review', 'stderr', 'events', 'diff'], description: 'report 原始全文；result 执行结果；context 原任务和验收标准；review 独立核验历史；stderr 标准错误日志；events JSONL 事件日志；diff 本单在 git 仓库里的改动（可写任务，结果里 diff_status 为 captured 时有）。默认 report。' },
        offset: { type: 'integer', minimum: 0, description: 'Unicode 字符起点，默认 0。' },
        limit: { type: 'integer', minimum: 1, maximum: 8000, description: '每段最多字符数，默认 4000。' },
      },
      required: ['job_id'],
    },
    output: DATA_OUTPUT,
    async execute(args, exec) {
      if (typeof args?.job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args.job_id)) throw new Error('codex_output: job_id 无效；请用 codex_jobs 找回 runner 任务编号');
      if (args.artifact !== undefined && !['report', 'result', 'context', 'review', 'stderr', 'events', 'diff'].includes(args.artifact)) throw new Error('codex_output: artifact 无效');
      if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) throw new Error('codex_output: offset 必须是非负整数');
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 8000)) throw new Error('codex_output: limit 必须是 1–8000 的整数');
      // 普通任务号不经过 await，保持原来的调用时序。
      const { jobId, note: threadNote } = THREAD_ID.test(args.job_id) ? await threadJob(args.job_id, exec, 'codex_output', exec?.signal) : { jobId: args.job_id };
      args = { ...args, job_id: jobId };
      await ensureOwnJob(args.job_id, exec, 'codex_output');
      const value = { ...await conductor.output(args.job_id, args, exec?.signal), ...(threadNote ? { thread_note: threadNote } : {}) };
      return value.error_kind === 'artifact_pending' || (value.status === 'pending' && !value.error_kind && !value.error)
        ? { ...value, note: `任务还在运行，这份内容尚未生成；需要等结果时用 codex_status(${JSON.stringify({ job_id: args.job_id, wait_seconds: 3600 })})。` }
        : value;
    },
  });

  const continuations = new Map();
  const CONTINUE_PARAMS = ['job_id', 'engine', 'answers', 'resolution', 'acceptance_needs', 'expect_blocked', 'rerun_after_change', 'fresh', 'verify_previous', 'timeout_seconds', 'wait_seconds'];
  registerTool({
    name: 'codex_continue',
    description: (cfg.ownerDecisions === 'planner' || cfg.plannerAnswers ? '在规划端回答阻塞问题或环境条件已改变后续接原任务；' : '在用户回答阻塞问题或环境条件已改变后续接原任务；') +
      '先核对原归属，保留原 cwd、验收、write、scope 和权限。默认续接原引擎；显式切换引擎时开新会话并附上轮交接。' + engineGuidance(cfg) +
      (cfg.historicalGapReview ? '已结案的不可补回历史项不再带入验收。' : '') +
      (cfg.convergenceGuard ? '同一交付链同一阻塞连续两轮且参数未变时，仅凭变化说明最多再试一次。' : '') +
      (cfg.ownerDecisions === 'planner' ? '按所有者常设授权提交 answers 或 resolution，写选定方案、理由和放弃的方案。不可逆或对外动作、花钱、账号凭据及扩大安全边界留给所有者；'
        : cfg.plannerAnswers ? 'answers 用阻塞问题的 id，可由规划端回答；' + PLANNER_ANSWERS : 'answers 用阻塞问题的 id，须来自原会话中的实际用户回复；') +
      '缺回答时只返回问题。resolution 说明环境变化或旧报告解除阻塞的事实。原任务运行中、状态未知或已取消时不重派。' +
      '已有后续轮次时返回该轮次，不从同一个父任务重复派活。后续修正请用最新 job_id。' +
      (cfg.verifyPaused ? '暂停核验期间不要传 verify_previous。' : 'verify_previous 可在续接的同时只读核验另一单。') + WAIT_GUIDANCE + TASK_TIMEOUT_GUIDANCE,
    presentCall: (a) => ({ card: 'generic', kind: 'execute', title: `续接 Codex ${a?.job_id ?? ''}` }),
    parameters: { type: 'object', properties: {
      job_id: { type: 'string' },
      engine: engineParameter,
      answers: { type: 'array', items: { type: 'object', additionalProperties: false,
        properties: { id: { type: 'string' }, answer: { type: 'string' } }, required: ['id', 'answer'] } },
      resolution: { type: 'string', description: '已满足环境条件或查明旧阻塞的事实，不扩大授权。纯机械复核用“只重算快照”或“仅核对改动归属”开头，默认新线程只带原报告与证据位置。' },
      acceptance_needs: ACCEPTANCE_NEEDS,
      expect_blocked: EXPECT_BLOCKED,
      rerun_after_change: RERUN_AFTER_CHANGE,
      fresh: { type: 'boolean', description: '不传时由插件决定：不带 answers 且原线程很大时开新线程（附上轮交接内容），否则沿用原线程。' +
        'true 强制开新线程，false 强制沿用原线程；带 answers 的续接默认沿用原线程。' },
      verify_previous: { type: 'string', description: cfg.verifyPaused ? VERIFY_PAUSED : '可选：另一个已结束任务的 job_id，续接的同时只读核验它；续接可写且写入范围与它的产物或 scope 重叠时拒绝。' },
      timeout_seconds: TASK_TIMEOUT_PARAMETER,
      wait_seconds: { type: 'integer', minimum: 0, description: waitSecondsDescription },
    }, required: ['job_id'] },
    output: OUTPUT,
    async execute(args, exec) {
      if (cfg.verifyPaused && args?.verify_previous !== undefined) throw new Error(VERIFY_PAUSED);
      checkEngine(args?.engine);
      // 未声明的参数以前被静默丢弃：11-30 规划端传 task 要执行端贴回正文、传 write:false 当只读，续接却按原任务书重做了一遍。
      const unknown = Object.keys(args ?? {}).filter(key => !CONTINUE_PARAMS.includes(key));
      if (unknown.length) throw continuationError(`codex_continue: 不接受 ${unknown.join('、')}。续接沿用原任务书、验收标准、write 和 scope，这些参数不会生效。` +
        '返工时把要修正的具体缺陷写进 resolution；要换任务书、改成只读或换验收标准，用 codex_run 新开一单；只是要看已有产物，直接用 read / grep 读文件，不必派单读回。');
      if (typeof args?.job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args.job_id)) throw continuationError('codex_continue: job_id 无效；请先用 codex_jobs 找回原任务的 runner 编号，再对它续接，不要因为这个报错另开新单');
      const owner = exec?.agent?.id;
      if (!owner) throw continuationError('codex_continue: 当前调用没有会话 ID');
      if (args.wait_seconds !== undefined && (!Number.isInteger(args.wait_seconds) || args.wait_seconds < 0)) throw continuationError('wait_seconds 必须是非负整数');
      if (args.fresh !== undefined && typeof args.fresh !== 'boolean') throw continuationError('fresh 必须是布尔值');
      if (args.rerun_after_change !== undefined && (typeof args.rerun_after_change !== 'string' || !args.rerun_after_change.trim())) {
        throw continuationError('rerun_after_change 必须是非空字符串');
      }
      const key = `${owner}:${args.job_id}`;
      if (continuations.has(key)) return continuations.get(key);
      const pending = (async () => {
        const source = withReport(await conductor.waitJob(args.job_id, 0));
        exec?.signal?.throwIfAborted();
        if (!owns(owner, source.context?.owner)) throw continuationError('codex_continue: 原任务归属未知或不属于当前会话');
        if (cfg.verifyPaused && source.context.verification_of) throw continuationError(VERIFY_PAUSED);
        // 已有后续轮次时复用最新的那一轮。基础设施失败、没干活的轮次跳过（11-30 两次续接都返回了 usage limit 失败的子轮），
        // 但它下面已有的轮次（例如 parent_job_id 指向它的 Gemini 接替单）照样复用，免得同一轮返工派两次。
        let successor;
        for (let id = args.job_id, hops = 0; !successor && hops < 10; hops++) {
          const children = await conductor.list({ owner, also_owners: aliases.predecessors(owner), parent_job: id, limit: 1 }, exec?.signal);
          if (!Array.isArray(children.jobs)) throw continuationError(`codex_continue: 无法核对已有续接：${errorText(children.error ?? children.status)}`);
          if (!children.jobs.length) break;
          if (infraFailed(children.jobs[0])) id = children.jobs[0].job_id;
          else successor = children.jobs[0];
        }
        if (!successor && infraFailed(source)) {
          const parent = source.context?.continuation?.parent_job_id;
          throw continuationError(`codex_continue: ${source.job_id} 因 ${source.error_kind} 失败，执行端没跑命令也没改文件，这一轮不算返工，也不用核验。` +
            (parent ? `对上一轮 ${parent} 调 codex_continue 重新续接（插件会跳过这一轮）。` : '没有上一轮可续接，按原任务书重新 codex_run。'));
        }
        if (successor) {
          const child = withReport(await conductor.waitJob(successor.job_id, 0));
          const bg = liveBackground(child.job_id, exec);
          const followup = child.status === 'running' ? '等该单结束后，' : '';
          return { ...child, reused: true, reused_existing_child: true, submitted: false, ...(bg ? { background_job_id: bg.id } : {}),
            next: `复用续接 ${child.job_id}；本次 answers/resolution 未应用。若还需补充且符合续接条件，${followup}对 ${child.job_id} 调 codex_continue。\n${nextStep(child, undefined, undefined, cfg)}` };
        }
        // 归属已按交接别名核对；交给 prepareContinuation 的是原任务自己的归属方。
        const plannerDecides = cfg.ownerDecisions === 'planner';
        const plan = prepareContinuation(source, args, source.context.owner, plannerDecides);
        const log = exec.agent.session?.log ?? [];
        const needsReply = plan.ready && plan.blocking.questions.length > 0 &&
          !plannerDecides && !canAnswer(log, source, owner);
        if (!plan.ready || needsReply) return { ...source, continuation_ready: false, blocking: plan.blocking,
          ...(cfg.actionableReceipts && plan.blocking.questions.length ? { resubmit: continuationSubmission(source, args.answers) } : {}),
          remaining_questions: needsReply ? plan.blocking.questions : plan.remaining_questions,
          next: cfg.plannerAnswers && plan.blocking.questions.length ? plan.next + PLANNER_ANSWERS : needsReply
            ? '原会话尚未收到这些问题产生后的用户回复。先向用户确认，等实际回答后再用 codex_continue 提交 answers。' : plan.next };
        const blockerIds = ownerBlockerIds([...(source.report?.blockers ?? []), ...plan.blocking.blockers]);
        const resolves = resolvedBlockerIds(blockerIds, plan.continuation);
        const response = plannerDecides && resolves.length ? answerText(log, source, owner).trim() : '';
        const ownerAnswered = response && (plan.continuation.resolution.trim() === response ||
          plan.continuation.answers.length && plan.continuation.answers.every(item => item.answer.trim() === response));
        if (plannerDecides && resolves.length && !ownerAnswered) {
          Object.assign(plan.continuation, { decided_by: 'planner', decision_basis: 'standing_authorization',
            decided_at: Date.now() / 1000, resolves });
        }
        const verifyPrevious = args.verify_previous === undefined ? null : await verifyPreviousCheck(args.verify_previous, plan.args, exec, 'codex_continue');
        const sourceEngine = jobEngine(source);
        let engine = cfg.lockEngine ? runEngine({}, cfg) : args.engine ?? sourceEngine;
        // Codex 额度用完时续接也像新任务一样改派 Gemini：开新会话，任务书带原任务和上一轮报告（下面换引擎的分支）。
        const quotaSwitch = engine === 'codex' && (args.engine === undefined || args.engine === 'gemini') && Date.now() < codexQuota &&
          geminiTakeover(plan.args, exec);
        if (quotaSwitch) engine = 'gemini';
        plan.args.engine = engine;
        if (engine !== sourceEngine) {
          for (const key of ['resume', 'conversation_id', 'agy_home', 'model', 'service_tier', 'effort', 'use_user_config']) delete plan.args[key];
        }
        if (args.fresh === true) delete plan.args.conversation_id;
        const thread = engine === 'codex' ? await continuationThread(plan, args, exec?.signal, source) : null;
        if (thread?.reason === 'mechanical_recheck') {
          plan.args.task = [
            `仅复核原任务 ${source.job_id} 的快照或改动归属，不得修改文件、重跑原任务或扩大授权。原任务的限制仍有效。`,
            `上轮报告（仅作证据线索）：${JSON.stringify(source.report)}`,
            `证据目录：${evidenceDirectory(source)}`,
            source.log_dir && `仅按需核对 ${source.log_dir}/result.json 的改动记录和 prompt.txt 的原始约束。`,
            confirmedPeerChanges(source),
            `本轮复核依据：${plan.continuation.resolution}`,
          ].filter(Boolean).join('\n');
        }
        if (thread?.mode === 'fresh') delete plan.args.resume;
        const parentIntentId = intentStore.resolveJobIntentId(owner, source, { aliases });
        const srcRouting = source.context?.routing;
        const continueBaseRouting = {
          ...(routingOf(thread, verifyPrevious ? args.verify_previous : undefined) ?? {}),
          ...(parentIntentId ? { intent_id: parentIntentId } : {}),
          ...(srcRouting?.high_risk ? { high_risk: true } : {}),
          ...(srcRouting?.dag_id ? { dag_id: srcRouting.dag_id } : {}),
          ...(srcRouting?.dag_node_id ? { dag_node_id: srcRouting.dag_node_id } : {}),
        };
        const route = retainThreadModel(plan.args, engine === 'codex' && engine === sourceEngine ? source : undefined,
          Object.keys(continueBaseRouting).length ? continueBaseRouting : undefined);
        const value = await dispatch({ ...route.args, timeout_seconds: args.timeout_seconds, rerun_after_change: args.rerun_after_change,
          ...(cfg.dispatchConsistency ? { required_writes: source.context.routing?.required_writes } : {}),
          acceptance_needs: args.acceptance_needs, expect_blocked: args.expect_blocked,
          ...(args.wait_seconds !== undefined ? { wait_seconds: args.wait_seconds } : {}) },
          exec, plan.continuation, plan.task, undefined, undefined, route.routing, { parent: source });
        if (cfg.dagDispatch.enabled && !disposed && value?.job_id) {
          await onDagContinuationStarted(owner, source.job_id, value.job_id, value, exec).catch(error => {
            ctx.logger?.warn?.(`[codex-conductor] DAG 绑定返工单失败：${errorText(error)}`);
          });
        }
        const verify = verifyPrevious && value.job_id ? await startVerifyPrevious(args.verify_previous, exec) : null;
        if (verify) {
          const { line: verifyLine, ...verifyResult } = verify;
          Object.assign(value, { verify_previous: verifyResult, next: value.next ? `${value.next}\n${verifyLine}` : verifyLine });
        }
        if (engine !== sourceEngine && value.job_id) {
          value.next = [(quotaSwitch ? `Codex 额度已用完（预计 ${new Date(codexQuota).toLocaleString('zh-CN', { hour12: false })} 恢复），续接改派 Gemini。` : '') +
            `已从 ${sourceEngine} 切换为 ${engine}，新任务 ${value.job_id} 已带上轮交接。`, value.next].filter(Boolean).join('\n');
        }
        if (!thread) return value;
        const line = thread.mode === 'fresh'
          ? `已开新线程续接（原线程 ${thread.parent_thread_id}${thread.parent_last_input_tokens ? ` 上次请求约 ${thread.parent_last_input_tokens} 输入 token` : ''}），新任务 ${value.job_id ?? '（见上）'}，任务里附了上轮交接内容；之后的返工对新任务 ${value.job_id ?? ''} 调 codex_continue，不要再 resume 原线程。`
          : '';
        return { ...value, continuation_thread: thread, ...(line ? { next: value.next ? `${line}\n${value.next}` : line } : {}) };
      })();
      continuations.set(key, pending);
      try { return await pending; } finally { continuations.delete(key); }
    },
  });

  const ACCEPTED_FIELD = { type: 'string', minLength: 1, description: '只用于 accepted_deviations 里保留 not_met/blocked 的条目：为什么接受这一条未满足。其他情况省略。' };
  const OWNER_ONLY_FIELD = { type: 'string', enum: OWNER_ONLY_REASONS, description: '只用于有 accepted 的未满足条目，注明须由所有者决定的原因。' };
  const historicalGapField = cfg.historicalGapReview ? { historical_gap: { type: 'string', enum: HISTORICAL_GAP_KINDS,
    description: '原报告未满足、客观无法补回的历史记录。在 accepted 写原因。must_verify、安全及数据完整性项不得使用。' } } : {};
  async function submitReview(job_id, source, prepared, level, owner, signal) {
    const { review } = prepared;
    const previousTime = source.verification?.time ?? -Infinity;
    const unit = prepared.acceptedOpen.some(entry => entry.owner_only) ? await ownerUnit(source, owner, signal) : undefined;
    const result = await conductor.review(job_id, review, owner, signal);
    // runner 返回作业状态，执行时的错误会和新写入的复核一起返回。
    const appended = result?.verification_status === review.status &&
      Number.isFinite(result.verification?.time) && result.verification.time > previousTime && !unknownState(result);
    let ledger = {};
    if (appended && CLOSED.includes(review.status)) {
      // 自标未满足的条目在 planner / off 级别下记成 met，单独计数，不混进有依据的 all_met。
      const flaggedMet = flaggedCriteria(source).some((f) => (f.row ? review.report_rows ?? [] : review.criteria)
        .some((c) => (f.row ? c?.row === f.row : c?.index === f.index) && c.status === 'met'));
      countCloseout(owner, openAccepted(review) ? 'accepted_open'
        : flaggedMet && level !== 'independent' ? 'met_planner_level' : 'all_met');
      ledger = recordAcceptedOpen(source, prepared.acceptedOpen, result.verification.time, owner, unit);
      if (!ledger.ledgerWarning) await clearLaterRoundItems(source, result.verification, owner, signal);
    } else if (appended && prepared.acceptedOpen.some(item => item.historical_gap)) {
      ledger = recordAcceptedOpen(source, prepared.acceptedOpen, result.verification.time, owner, unit, true);
    }
    if (appended) researchReviewed(owner, job_id, source, review.status);
    // 无 job_id 的参数错误属于复核调用，不能按 Codex 执行结果补状态。
    if (result?.error_kind === 'bad_arguments' && !result.job_id) {
      const message = `codex_review: 复核操作失败：${errorText(result.error)}。请先处理这项复核错误再重新提交；` +
        `用 codex_status 查询原任务 ${job_id}，不要仅因此重新派活。`;
      throw new Error(message + (cfg.actionableReceipts ? `\ncodex_review ${JSON.stringify(reviewSkeleton(job_id, source, review))}` : ''));
    }
    if (prepared.inferred && appended) countCloseout(owner, 'accepted_inferred');
    return { appended, result, ...ledger };
  }

  registerTool({
    name: 'codex_review',
    description: (cfg.verifyPaused ? '按执行报告逐条验收。verified 以 report_accepted 记录，注明没有独立核验。'
      : '规划端独立检查后记录逐条验收证据，保留 Codex 原报告。verified=全部核验通过，') + 'needs_changes=仍需修正，' +
      (cfg.plannerAnswers ? 'accepted_deviations=逐条通过且规划端按用户原始目标和已有事实接受原报告偏差或范围外改动。' + PLANNER_ANSWERS
        : 'accepted_deviations=逐条通过且原会话用户已明确接受原报告偏差或范围外改动。') +
      '不能把 Codex 自报 met 当作独立核验。审计/核对类任务逐项判断是否完成核对：已完成记 met；被审正文的缺陷写入 notes/结论，不因此记 needs_changes。' +
      '全 met、无活动 blocker 且无报告偏差或范围外改动时，拒绝 needs_changes。' +
      '被拒时回执附一份可直接修改提交的骨架，只需替换其中的占位。' +
      'verified 不能与原报告矛盾：报告自标 not_met/blocked 的条目要写你自己的核验证据；报告的未决项和阻塞须在 notes 逐项写「unresolved#N: 依据」「blocker:<id>: 依据」。' +
      'accepted_deviations 可以把核实后仍未满足的条目保留 not_met/blocked，并在该条目的 accepted 写接受原因。' +
      (cfg.historicalGapReview ? '客观无法补回的历史记录可用 historical_gap 分类，仍须在 accepted 写明原因。' : '') +
      'Codex 因正文有错把已完成核对标为 not_met 时，按原验收纠正。只能记录当前会话拥有的任务。核验任务不复核：核验结论记在原任务上。',
    presentCall: (a) => ({ card: 'generic', kind: 'execute', title: `记录 Codex 核验 ${a?.job_id ?? ''}` }),
    parameters: { type: 'object', additionalProperties: false, properties: {
      job_id: { type: 'string' }, status: { type: 'string', enum: ['verified', 'needs_changes', 'accepted_deviations'] },
      criteria: { type: 'array', items: { type: 'object', additionalProperties: false,
        properties: { index: { type: 'integer', minimum: 1 }, status: { type: 'string', enum: ['met', 'not_met', 'blocked'] },
          evidence: { type: 'string', minLength: 1 }, accepted: ACCEPTED_FIELD, owner_only: OWNER_ONLY_FIELD, ...historicalGapField }, required: ['index', 'status', 'evidence'] } },
      report_rows: { type: 'array', description: 'Codex 报告行数与验收条数不同时，报告自标 not_met/blocked 又对不上任何验收原文的行，按报告行号（从 1 起）逐行记录；规则与 criteria 相同。没有这种行时省略。',
        items: { type: 'object', additionalProperties: false, properties: { row: { type: 'integer', minimum: 1 },
          status: { type: 'string', enum: ['met', 'not_met', 'blocked'] }, evidence: { type: 'string', minLength: 1 }, accepted: ACCEPTED_FIELD, owner_only: OWNER_ONLY_FIELD, ...historicalGapField },
        required: ['row', 'status', 'evidence'] } },
      notes: { type: 'string', description: '没有补充说明可省略。' },
      accepted_deviations: { type: 'array', description: cfg.plannerAnswers
        ? '规划端按用户原始目标和已有事实接受偏差或范围外改动时，逐项记录决定依据；没有时可省略。' + PLANNER_ANSWERS
        : '原会话用户在作业结束后明确接受偏差或范围外改动时，逐项记录确认依据；没有时可省略。', items: { type: 'object', additionalProperties: false,
        properties: { kind: { type: 'string', enum: ['reported', 'scope'] }, index: { type: 'integer', minimum: 1 },
          evidence: { type: 'string', minLength: 1 } }, required: ['kind', 'index', 'evidence'] } },
      blockers: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        id: { type: 'string' }, kind: { type: 'string', enum: ['user_input', 'task_conflict', 'environment', 'implementation'] },
        message: { type: 'string' }, question: { type: 'string' }, resolution: { type: 'string' },
      }, required: ['id', 'kind', 'message', 'question', 'resolution'] } },
    }, required: ['job_id', 'status', 'criteria'] },
    output: REVIEW_OUTPUT,
    async execute(args, exec) {
      const owner = exec?.agent?.id;
      const noSuchJob = async message => {
        if (!cfg.actionableReceipts || !owner) return message;
        const jobs = await sessionJobs(owner, exec?.signal).catch(() => []);
        const pending = pendingCloseout(jobs, closeoutFrom, reworkFrom);
        return message + await pendingReviewReceipts(owner, pending, exec?.signal);
      };
      if (typeof args?.job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args.job_id)) {
        throw new Error(await noSuchJob('codex_review: job_id 无效；请用 codex_jobs 找回 runner 任务编号'));
      }
      const source = await conductor.waitJob(args.job_id, 0);
      if (cfg.actionableReceipts && (source.error_kind === 'unknown_job' ||
          (unknownState(source) && !source.context?.owner))) {
        throw new Error(await noSuchJob(`codex_review: 未找到任务 ${args.job_id}；请核对本会话真实的 runner job_id。`));
      }
      if (!owns(owner, source.context?.owner)) throw new Error('codex_review: 原任务归属未知或不属于当前会话');
      if (source.context.verification_of) throw new Error(await verificationOnlyRefusal('codex_review', source, exec?.signal));
      exec?.signal?.throwIfAborted();
      const { job_id } = args;
      const level = evidenceLevel(source);
      const openLevel = openEvidenceLevel(source);
      const checkOpen = openLevel !== 'off' && args.status === 'accepted_deviations';
      let supports;
      const closing = ['verified', 'accepted_deviations'].includes(args.status);
      if (source.error_kind === 'model_refused' && ['full', 'filtered'].includes(source.refusal_scope) && args.status === 'verified') {
        throw new Error(`codex_review: 任务 ${job_id} 已被模型拒绝，未验收，不能标记为 verified。`);
      }
      if (cfg.verifyPaused && args.status === 'verified' && (source.status !== 'completed' || !validReport(source.structured))) {
        throw new Error('核验暂停期间须有完整的执行报告才能按报告结案。');
      }
      const log = exec.agent.session?.log ?? [];
      // 抽查行与复核依据互不依赖，各自要起几次 wsl.exe（列表、读核验），并行查，少等几轮。
      const sampling = args.status === 'verified' ? sampleNotMet(source, owner, exec?.signal).catch(() => undefined) : undefined;
      if (closing && (checkOpen || level === 'independent' || source.context?.must_verify?.length)) {
        try { supports = await criterionSupport(source, owner, exec?.signal, checkOpen); } catch { exec?.signal?.throwIfAborted(); }
      }
      const plannerDecides = cfg.ownerDecisions === 'planner' && ['accepted_deviations', 'needs_changes'].includes(args.status);
      let openSupport = supports?.openSupport;
      if (plannerDecides && args.status === 'accepted_deviations' && ownerBlockerIds(source.structured?.blockers).length > 0) {
        const preReview = {
          status: args.status,
          notes: typeof args.notes === 'string' ? args.notes : (typeof args.note === 'string' ? args.note : ''),
          criteria: Array.isArray(args.criteria) ? args.criteria : [],
          report_rows: Array.isArray(args.report_rows) ? args.report_rows : [],
        };
        const { clearedByReview } = await unresolvedOwnerBlockersForReview(source, preReview, owner, exec?.signal);
        if (clearedByReview) {
          openSupport = { ...(openSupport ?? {}) };
          for (const f of flaggedCriteria(source)) {
            if (f.status === 'blocked') {
              openSupport[f.key] = [...new Set([...(openSupport[f.key] ?? []), 'planner_ruling'])];
            }
          }
        }
      }
      const decisions = decisionsFor(log, source, owner);
      const prepared = prepareReview(args, { ...source, decisions, verifyPaused: cfg.verifyPaused, evidenceLevel: level, openLevel, historicalGapReview: cfg.historicalGapReview, ...supports,
        ...(openSupport ? { openSupport } : {}),
        noVerification: cfg.verifyPaused || (cfg.verificationReuse && (withoutVerificationProduct(source) || supports?.verifyLimit)) });
      if (args.status === 'verified') {
        const sample = await sampling;
        exec?.signal?.throwIfAborted();
        if (sample && !(typeof args.notes === 'string' && args.notes.includes(`sample:${sample.job_id}`))) {
          prepared.problems.push(`核验 ${sample.job_id} 的抽查结论一行（第 ${sample.row} 条）判 not_met：抽查出原报告有结论不属实。` +
            '先按核验依据区分：实现或实测失败，需要修复实现或实测缺口；仅报告里的引文、行号、计数、时间戳写错，需要纠正报告，不等于实现失败，但同样必须处理抽查差距。' +
            `verified 前三选一：① codex_continue ${source.job_id} 返工后再核验；② 改记 needs_changes 并把不属实结论所在的验收项标 not_met，或记 accepted_deviations 写明为什么接受；` +
            `③ 确认是核验误判时，在 notes 写「sample:${sample.job_id}: 误判的依据」`);
        }
      }
      const ownerProblem = await ownerReviewProblem(source, prepared, owner, exec?.signal);
      if (ownerProblem) throw new Error(reviewRejection(job_id, source, { ...prepared, problems: [ownerProblem] }, { owner, recent: recentRejections }));
      const { review } = prepared;
      const opened = prepared.acceptedOpen;
      const confirmed = cfg.plannerAnswers === true || (opened.every(entry => entry.decided_by === 'user') &&
        confirmedDeviations(review.accepted_deviations, decisions));
      const mayClose = confirmed || (plannerDecides && !review.accepted_deviations?.length && opened.length > 0 &&
        (ownerBlockerIds(source.structured?.blockers).length > 0 || opened.every(entry => entry.owner_only || entry.historical_gap)));
      if (!prepared.openUnsupported && (review.accepted_deviations?.length || openAccepted(review)) && !mayClose) {
        const message = `原会话尚未收到作业结束后的用户确认，未写入核验记录。需逐项说明，例「确认接受 ${job_id} 第 1 条未满足」「接受 ${job_id} 偏差第 1 条」「接受 ${job_id} 越界第 1 条」，每行一项。不要替用户接受偏差。`;
        throw new Error(cfg.actionableReceipts ? reviewRejection(job_id, source, { ...prepared, problems: [...prepared.problems, message] }, { owner, recent: recentRejections })
          : `codex_review: ${message}`);
      }
      if (prepared.problems.length) {
        const verification_id = supports?.runningVerification;
        // 只有结案复核仅缺保留开放项的依据、没有缺依据的 met，且用户确认已过关，才挂起等待本任务正在跑的核验。
        if (parkedFile && closing && verification_id && prepared.problems.length === prepared.openUnsupported &&
            prepared.unsupported === 0 && mayClose) {
          exec?.signal?.throwIfAborted();
          const entries = readParkedReviews();
          if (entries) {
            const park_support = { ...supports.openSupport };
            for (const item of opened) if (item.decided_by === 'user') park_support[item.key] = item.support;
            const entry = { job_id, owner, verification_id, review, park_support, at: Date.now() / 1000 };
            writeJsonAtomic(parkedFile, [...entries.filter(e => e.job_id !== job_id), entry]);
            countCloseout(owner, 'review_parked');
            const verification = await conductor.waitJob(verification_id, 0).catch(parkedWarning);
            const settled = verification && await observeParkedReview(verification).catch(parkedWarning);
            if (settled) return { status: settled.parked_review.outcome, job_id, verification_id,
              parked_review: settled.parked_review, next: settled.line };
            return { status: 'parked', job_id, verification_id,
              next: `${job_id} 的复核已挂起：核验 ${verification_id} 结束后，插件在 ${verification_id} 的完成通知里给出按依据规则的判定和可直接提交的复核，` +
                `那时再提交一次 codex_review ${job_id}。挂起期间可以去派与 ${job_id} 写入范围不重叠的下一单（收尾护栏照常核对）。` };
          }
        }
        if (prepared.unsupported) countCloseout(owner, 'rejected_unsupported');
        if (prepared.openUnsupported) countCloseout(owner, 'rejected_open_unsupported');
        const running = verification_id && prepared.unsupported && !prepared.openUnsupported ? `核验 ${verification_id} 正在跑，等它结束再记；` : '';
        throw new Error(reviewRejection(job_id, source, prepared, { owner, recent: recentRejections }) + (running ? `\n${running}` : ''));
      }
      const { appended, result, ledgerWarning, askOwner } = await submitReview(job_id, source, prepared, level, owner, exec?.signal);
      const value = withReport(result);
      const fixed = appended && prepared.fixed.length;
      const fixedLine = fixed ? `插件已按你的意图修正后写入：${prepared.fixed.join('；')}。` : '';
      const merged = closing ? await afterReview(owner, source, exec?.signal, exec?.agent) : undefined;
      if (closing && source.context?.write === true && !source.context?.verification_of) {
        triggerPersistIntoWorktreeScan();
      }
      const autoResolveFailedLine = !closing && args.status === 'needs_changes' && isAutoResolveJob(source)
        ? (await onAutoResolveJobFailed(owner, source, {
          failureReason: typeof args.notes === 'string' && args.notes.trim()
            ? `核验未通过（needs_changes）：${args.notes.trim()}`
            : '核验未通过（needs_changes）',
          signal: exec?.signal,
          execAgent: exec?.agent,
          deliveredInReceipt: isDeliveredToConflictOwner(source.context?.owner ?? owner, {
            deliveredInReceipt: true,
            execAgent: exec?.agent,
            signal: exec?.signal,
          }),
        }).catch(error => ({ line: `自动解冲突失败回退处理出错：${errorText(error)}` })))?.line
        : undefined;
      const downstream = appended && args.status === 'needs_changes' && cfg.closeoutGuard !== false ? await downstreamLine(owner, job_id, exec?.signal) : '';
      const dagReviewLine = appended && cfg.dagDispatch.enabled
        ? await onDagReviewRecorded(owner, job_id, review.status, exec).catch(error => {
          ctx.logger?.warn?.(`[codex-conductor] DAG 复核推进失败：${errorText(error)}`);
          return '';
        })
        : '';
      return { ...value, ...(fixed ? { review_fixes: prepared.fixed } : {}),
        next: [fixedLine, nextStep(value, undefined, undefined, cfg), ledgerWarning, askOwner, merged, autoResolveFailedLine, downstream, dagReviewLine].filter(Boolean).join('\n') };
    },
  });

  registerTool({
    name: 'codex_summary',
    description: '只读汇总当前会话的多轮 Codex 任务；相同 thread_id 归为一组，无线程的独立列出。' +
      '上下文压缩或接手后先调 codex_summary，再按需读具体 job。' +
      '显示最新验收、待办、交付文件、累计已结束耗时、用量及筛选范围内的错误分类统计。thread_total 是线程累计值，不把每轮累计值重复相加。' +
      '可传 cwd 查一个项目，或 session_id 查指定会话；默认每页 10 组，用 limit 和 offset 翻页。不会启动或继续任务。',
    presentCall: () => ({ card: 'generic', kind: 'read', title: 'Codex 多轮任务汇总' }),
    parameters: { type: 'object', properties: {
      cwd: { type: 'string' }, session_id: { type: 'string' }, thread_id: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: '每页线程组数，默认 10。' },
      offset: { type: 'integer', minimum: 0, description: '从第几组开始，默认 0；下一页用 next_offset。' },
    } },
    output: { schema: DATA_OUTPUT.schema, render: (_args, value) => [{ type: 'text', text: Array.isArray(value.groups)
      ? [...(value.execution_model ? [`本对话执行模型：${value.execution_model.model}（${value.execution_model.source === 'conversation' ? '用户为本对话指定' : '默认'}）`] : []),
        `Codex 汇总：${value.total} 组，${value.total_jobs} 轮；本页 ${value.groups.length} 组。` +
        (value.next_offset == null ? '' : `沿用筛选和每页条数，传 offset=${value.next_offset} 查看下一页。`) +
        '执行结束与独立验收分别显示。',
        `错误分类（全部匹配任务）：${value.error_kinds ? Object.entries(value.error_kinds).map(([kind, count]) => `${kind}=${count}`).join('、') || '无' : '未知'}`,
        ...value.groups.map((g) =>
        [`${g.thread_id ?? g.group_id} · ${g.total_rounds} 轮 · 最新 ${g.latest_job_id} · 执行 ${g.latest_job?.execution_status ?? g.latest_job?.status ?? 'unknown'} · 独立核验 ${g.verification_status ?? 'unknown'}`,
          `目标：${taskLine(g.latest_job?.context, 160)}`, `最新结果：${g.summary ?? ''}`,
          ...(g.repeat_guard?.standing?.length ? [repeatStandingLine(g.repeat_guard.standing)] : []),
          `涉及文件（含历史改动）：${g.files_changed.join('、') || '无'}`, `未闭环事项：${JSON.stringify(g.open_items)}`,
          `已结束轮次耗时合计：${typeof g.finished_duration_s === 'number' ? `${Math.round(g.finished_duration_s)} 秒` : '未知'}；用量（${g.usage_scope}）：${g.usage == null ? '未知（原始用量不完整）' : JSON.stringify(g.usage)}`,
          ...(g.rounds_truncated ? ['只展示最新轮次明细；总轮数、文件集合与耗时按全部匹配记录计算。'] : []),
        ].join('\n')), ...(value.owner_decisions === undefined ? [] : [ownerDecisionLine(value.owner_decisions)]),
        ...(value.accepted_open_ledger === undefined ? [] : [ledgerLine(value.accepted_open_ledger, true)])].join('\n\n')
      : [JSON.stringify(value, null, 2), value.owner_decisions !== undefined && ownerDecisionLine(value.owner_decisions),
        value.accepted_open_ledger !== undefined && ledgerLine(value.accepted_open_ledger, true)].filter(Boolean).join('\n') }] },
    async execute(args = {}, exec) {
      const selected = args.cwd !== undefined || args.session_id !== undefined ? args : { session_id: 'current', ...args };
      const { filters } = await historySelection(selected, exec);
      const [summary, ledger] = await Promise.all([
        conductor.summary(filters, exec?.signal), acceptedOpenLedger(exec?.agent?.id, exec?.signal),
      ]);
      return { ...summary, accepted_open_ledger: ledger, owner_decisions: sessionOwnerDecisions(exec?.agent?.id), ...executionModel(exec?.agent?.id) };
    },
  });

  // 本对话的执行模型（codex_model）：交接出去的会话沿交接链继承，最近一次设置为准，null 表示恢复默认。
  const sessionModelsFile = stateDirectory && path.join(stateDirectory, 'session-models.json');
  const readSessionModels = () => {
    try { const value = JSON.parse(readFileSync(sessionModelsFile, 'utf8')); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
  };
  function sessionModel(owner) {
    if (!owner || !sessionModelsFile) return undefined;
    const models = readSessionModels();
    const id = [owner, ...aliases.predecessors(owner)].find(item => Object.hasOwn(models, item));
    return id ? models[id]?.model ?? undefined : undefined;
  }
  // codex_summary 显示本对话的执行模型：用户为本对话指定的，或配置的默认模型。
  function executionModel(owner) {
    if (!cfg.gemini) return {};
    const chosen = sessionModel(owner);
    return { execution_model: chosen ? { model: chosen, source: 'conversation' } : { model: cfg.gemini.executionModel ?? cfg.gemini.model, source: 'default' } };
  }
  if (cfg.gemini) registerTool({
    name: 'codex_model',
    description: '只在用户本人在本对话里明确要求换执行模型时调用：为本对话（含之后交接出去的会话）的 Gemini 执行和续接指定模型，例如 gemini-4-carbon-high；' +
      '核验不受影响。用户最近一条消息里要写出这个模型（系列名和档位，如「carbon high」），否则拒绝；不要自己替用户选模型。model=default 恢复配置的默认模型。',
    presentCall: () => ({ card: 'generic', kind: 'edit', title: '本对话的执行模型' }),
    parameters: { type: 'object', properties: {
      model: { type: 'string', description: 'Gemini 模型名，档位写在名字里（如 gemini-4-carbon-high）；或 default 恢复默认。' },
    }, required: ['model'] },
    output: DATA_OUTPUT,
    async execute(args, exec) {
      const owner = exec?.agent?.id;
      const model = typeof args?.model === 'string' ? args.model.trim().toLowerCase() : '';
      if (!owner || !sessionModelsFile) throw new Error('codex_model: 需要当前会话 ID 和插件状态目录');
      if (model !== 'default') {
        if (!/^gemini-[a-z0-9][a-z0-9.-]*$/.test(model)) throw new Error('codex_model: model 必须是 Gemini 模型名（如 gemini-4-carbon-high）或 default');
        const known = cfg.gemini.modelCatalog && catalogModels(cfg.gemini.modelCatalog);
        if (known && !known.has(model)) {
          throw new Error(`codex_model: 模型目录里没有 ${model}，没有改模型。可选：${[...known].filter(name => name.startsWith('gemini-')).join('、')}`);
        }
        if (!userNamedModel(lastUserText(exec?.agent?.session?.log ?? []), model)) {
          throw new Error(`codex_model: 用户最近一条消息里没有写出 ${model}，没有改模型。只有用户本人在本对话里明确要求时才能换；需要的话先问用户。`);
        }
      }
      const models = readSessionModels();
      models[owner] = { model: model === 'default' ? null : model, at: new Date().toISOString() };
      mkdirSync(path.dirname(sessionModelsFile), { recursive: true });
      writeJsonAtomic(sessionModelsFile, models);
      const fallback = cfg.gemini.executionModel ?? cfg.gemini.model;
      return model === 'default'
        ? { status: 'ok', model: fallback, note: `本对话的执行和续接恢复配置的默认模型 ${fallback}，从下一单起生效。` }
        : { status: 'ok', model, note: `本对话（含之后交接出去的会话）的执行和续接改用 ${model}，从下一单起生效；核验照旧。恢复默认：codex_model model=default。` };
    },
  });

  const INT64_INPUT = { anyOf: [{ type: 'string' }, { type: 'integer' }] };
  registerTool({
    name: 'codex_offset_check',
    description: '本地只读确定性 64 位整数（BigInt）节表解析与偏移/RIP 相对位移/表项步长验算工具（M6）。' +
      '接收 readelf -S -W / readelf -S / objdump -h 的节表头原始文本（或结构化节表数组）、目标虚拟地址 target_va（或 section_name + section_offset）、可选 load_bias 与期望文件偏移 expected_file_offset，以及可选的 rip 位移或 table 步长参数，同步返回确定性验算结论（含 NOBITS 与越界拦截），不修改目标文件；失败验算写入预检计数与事件日志。',
    presentCall: () => ({ card: 'generic', kind: 'read', title: '本地节表与偏移整数验算' }),
    parameters: {
      type: 'object',
      properties: {
        section_headers: { type: 'string', description: 'readelf -S -W、readelf -S 或 objdump -h 输出的节表头原始文本。' },
        sections: {
          anyOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'object', additionalProperties: true } },
          ],
          description: '可选：结构化节表数组（每项含 name、type、addr、offset、size）或节表头原始文本。',
        },
        arch: { type: 'string', enum: ['x86_64', 'aarch64', 'arm_thumb', 'generic'], description: '目标架构，默认 generic；arm_thumb 会自动剥离指令入口最低位 Thumb 标志 (+1)。' },
        target_va: { ...INT64_INPUT, description: '待换算的目标虚拟地址（建议传十六进制字符串如 "0x404020"，支持完整 64 位地址）。' },
        load_bias: { ...INT64_INPUT, description: '可选：程序头运行时加载基址差（target_va - static_va），默认 0。' },
        section_name: { type: 'string', description: '可选：按节名 + 节内偏移定位（适用于 ET_REL .o 目标文件）。' },
        section_offset: { ...INT64_INPUT, description: '可选：配合 section_name 使用的节内字节偏移。' },
        expected_file_offset: { ...INT64_INPUT, description: '可选：待核对的期望文件字节偏移。' },
        expected_offset: { ...INT64_INPUT, description: '可选：expected_file_offset（或表项期望偏移）的别名。' },
        rip: {
          type: 'object',
          additionalProperties: false,
          properties: {
            next_rip: { ...INT64_INPUT, description: '下一条指令地址（RIP 基准）。' },
            disp32: { ...INT64_INPUT, description: '32 位有符号相对位移（十六进制字符串、十进制整数或小端四字节如 "f5 3f 00 00"）。' },
            expected_va: { ...INT64_INPUT, description: '可选：期望命中的目标虚拟地址。' },
          },
          required: ['next_rip', 'disp32'],
          description: '可选：RIP 相对寻址闭合验算（next_rip + disp32 === expected_va）。',
        },
        table: {
          type: 'object',
          additionalProperties: false,
          properties: {
            base_offset: { ...INT64_INPUT, description: '表起始偏移。' },
            stride: { ...INT64_INPUT, description: '表项字节步长（正整数）。' },
            reserved_entries: { ...INT64_INPUT, description: '可选：表头保留槽位数（如 PLT[0] 填 1，GOT[0..2] 填 3），默认 0。' },
            index: { ...INT64_INPUT, description: '可选：从 0 开始的目标表项下标。' },
            expected_offset: { ...INT64_INPUT, description: '可选：期望的表项偏移。' },
            table_size: { ...INT64_INPUT, description: '可选：表总字节大小（用于越界校验）。' },
          },
          required: ['base_offset', 'stride'],
          description: '可选：线性表项步长与 0-based 下标验算。',
        },
      },
    },
    output: DATA_OUTPUT,
    async execute(args = {}, exec) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('codex_offset_check: 参数必须是对象');
      }
      const rawHeaders = typeof args.section_headers === 'string' ? args.section_headers
        : typeof args.sections === 'string' ? args.sections : undefined;
      const sections = rawHeaders !== undefined ? parseSectionHeaders(rawHeaders) : args.sections;
      const result = JSON.parse(JSON.stringify(verifyOffsets({ ...args, ...(sections !== undefined ? { sections } : {}) })));
      if (!result.valid) recordPredispatchHits(exec?.agent?.id, [{ rule: 'M6',
        subrule: result.reason, excerpt: JSON.stringify(args, (_key, value) => typeof value === 'bigint' ? String(value) : value) }], {}, 'codex_offset_check');
      return result;
    },
  });

  // 对话 worktree（worktree.repos）：每个对话每个仓库一条记录，交接出去的会话沿交接链继承。
  // status：open（在 worktree 里工作）、shared（留在原目录，reason 写原因）、closed（已收尾）。
  const worktreesFile = stateDirectory && path.join(stateDirectory, 'session-worktrees.json');
  // 留在原目录的对话最多每 5 分钟重新判断一次能否换到 worktree（每次要跑一遍原目录的 git status）。
  const SHARED_RECHECK_MS = 5 * 60_000;
  const readWorktrees = () => {
    try { const value = JSON.parse(readFileSync(worktreesFile, 'utf8')); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
  };
  const worktreeKey = (owner, repo) => `${owner}::${pathKey(repo)}`;
  function findWorktree(owner, repo) {
    const all = readWorktrees();
    for (const id of [owner, ...aliases.predecessors(owner)]) {
      const key = worktreeKey(id, repo);
      if (all[key]) return { key, entry: all[key] };
      const prefix = `${id}::`;
      const alt = Object.entries(all).find(([k, entry]) => k.startsWith(prefix) && entry?.repo && sameRealPath(entry.repo, repo));
      if (alt) return { key: alt[0], entry: alt[1] };
    }
    return undefined;
  }
  function saveWorktree(key, entry) {
    const all = readWorktrees();
    all[key] = { ...entry, at: new Date().toISOString() };
    mkdirSync(path.dirname(worktreesFile), { recursive: true });
    writeJsonAtomic(worktreesFile, all);
    return all[key];
  }
  function openWorktrees(owner) {
    const all = readWorktrees();
    const ids = new Set([owner, ...aliases.predecessors(owner)]);
    return Object.entries(all).filter(([key, entry]) => ids.has(key.slice(0, key.indexOf('::'))) && entry.status === 'open')
      .map(([key, entry]) => ({ key, entry }));
  }
  const repoLocks = new Map();
  // 同一仓库的建 worktree 与合并在本进程里串行，免得两个对话同时动原目录的 index（按规范化 realpath 建键，兼容 8.3 短路径）。
  function withRepoLock(repo, work) {
    const key = realPathKey(repo);
    const next = (repoLocks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    repoLocks.set(key, next.catch(() => {}));
    return next;
  }

  // ============================================================================
  // 每单独立 worktree（per-job worktree）归属状态机、借槽/并回/隔离核验/安全回收/统一对账
  // 与 session-worktrees.json 分离存储，perJob=false 时保持旧行为不变。
  // 状态集合：idle | in_use | start_unconfirmed | verifying | conflict | merge_blocked | merge_error | retained
  // 归属不变量：每个非 idle 槽位持有唯一 owner 令牌（写单为 worktree_job_id，核验为 verifyOwner）；
  // 所有状态变更都在 withRepoLock(repo) 内重读并核对 owner + status 后原子提交。
  // ============================================================================
  const jobWorktreesFile = stateDirectory && path.join(stateDirectory, 'job-worktrees.json');
  const IDLE_SHRINK_AGE_MS = 30 * 60_000;
  const RECONCILE_INTERVAL_MS = 2 * 60_000;
  const REUSABLE_RETAINED_STATUSES = new Set(['conflict', 'retained', 'merge_blocked', 'merge_error']);
  const BLOCKING_SLOT_STATUSES = new Set(['in_use', 'start_unconfirmed', 'verifying', 'conflict', 'merge_blocked', 'merge_error', 'retained']);
  const settlingJobWorktrees = new Map();
  let slotMutationSeq = 0;
  const slotSeqByKey = new Map();
  const activeDispatchSlots = new Map();
  let reconcileInFlight = null;
  let reconcileQueue = Promise.resolve();
  const isStartOutcomeUnknown = (value) => !value || unknownState(value) || value.cleanup_pending === true ||
    ['runner_timeout', 'query_timeout'].includes(value.error_kind) ||
    (value.error_kind === 'process_cleanup_failed' && !value.cleanup_confirmed_at);
  const readJobWorktrees = (strict = false) => {
    if (!jobWorktreesFile) return { slots: {} };
    try {
      const value = JSON.parse(readFileSync(jobWorktreesFile, 'utf8'));
      if (strict && !(value && typeof value.slots === 'object' && value.slots && !Array.isArray(value.slots))) {
        throw new Error('Invalid job worktree registry');
      }
      return value && typeof value === 'object' && value.slots && typeof value.slots === 'object' ? value : { slots: {} };
    } catch (error) {
      if (strict && error.code !== 'ENOENT') throw error;
      return { slots: {} };
    }
  };
  const writeJobWorktrees = (data) => {
    if (!jobWorktreesFile) return;
    mkdirSync(path.dirname(jobWorktreesFile), { recursive: true });
    writeJsonAtomic(jobWorktreesFile, data);
  };
  const intentCommitsFile = stateDirectory && path.join(stateDirectory, 'intent-commits.json');
  const readIntentCommits = () => {
    if (!intentCommitsFile) return { repos: {} };
    try {
      const value = JSON.parse(readFileSync(intentCommitsFile, 'utf8'));
      return value && typeof value === 'object' && value.repos && typeof value.repos === 'object' ? value : { repos: {} };
    } catch { return { repos: {} }; }
  };
  const writeIntentCommits = (data) => {
    if (!intentCommitsFile) return;
    mkdirSync(path.dirname(intentCommitsFile), { recursive: true });
    writeJsonAtomic(intentCommitsFile, data);
  };
  const findRepoIntentCommitsKey = (data, repo) => {
    if (!repo || !data?.repos) return null;
    const direct = realPathKey(repo);
    if (direct && Object.hasOwn(data.repos, direct)) return direct;
    for (const k of Object.keys(data.repos)) {
      const bucket = data.repos[k];
      if (bucket && typeof bucket === 'object' && bucket.repo && sameRealPath(bucket.repo, repo)) return k;
    }
    return direct || pathKey(repo);
  };
  const repoIntentCommits = (repo) => {
    if (!repo || !intentCommitsFile) return {};
    const data = readIntentCommits();
    const key = findRepoIntentCommitsKey(data, repo);
    const bucket = key ? data.repos[key] : null;
    return bucket && typeof bucket === 'object' && bucket.commits && typeof bucket.commits === 'object'
      ? bucket.commits
      : {};
  };
  const recordIntentCommits = (repo, commits, { job_id, intent_id, intent_branch, session_id } = {}) => {
    if (!intentCommitsFile || !repo || !Array.isArray(commits) || !commits.length || !job_id) return;
    const data = readIntentCommits();
    const key = findRepoIntentCommitsKey(data, repo);
    if (!key) return;
    if (!data.repos[key] || typeof data.repos[key] !== 'object') {
      data.repos[key] = { repo, commits: {} };
    }
    if (!data.repos[key].commits || typeof data.repos[key].commits !== 'object') {
      data.repos[key].commits = {};
    }
    const map = data.repos[key].commits;
    const now = new Date().toISOString();
    const cleanIntentId = canonicalIntentId(intent_id) || null;
    const cleanSessionId = typeof session_id === 'string' && session_id.trim() ? session_id.trim() : null;
    let changed = false;
    for (const rawSha of commits) {
      const sha = typeof rawSha === 'string' ? rawSha.trim() : '';
      if (!sha) continue;
      // 保留已有归属，避免后续合并覆盖前置任务的真实归属记录。
      if (Object.hasOwn(map, sha)) continue;
      map[sha] = {
        job_id,
        intent_id: cleanIntentId,
        intent_branch: intent_branch || null,
        ...(cleanSessionId ? { session_id: cleanSessionId } : {}),
        merged_at: now,
      };
      changed = true;
    }
    if (changed) writeIntentCommits(data);
  };
  const findJobIntentCommits = (jobId) => {
    if (!jobId || !intentCommitsFile) return [];
    const data = readIntentCommits();
    const hits = [];
    for (const bucket of Object.values(data.repos ?? {})) {
      if (!bucket || typeof bucket !== 'object' || !bucket.commits) continue;
      for (const [sha, entry] of Object.entries(bucket.commits)) {
        if (entry && entry.job_id === jobId) {
          hits.push({
            repo: bucket.repo || null,
            sha,
            job_id: entry.job_id,
            intent_id: entry.intent_id || null,
            intent_branch: entry.intent_branch || null,
            session_id: entry.session_id || null,
            merged_at: entry.merged_at || null,
          });
        }
      }
    }
    return hits;
  };
  const jobSlotKey = (repo, slotId) => `${pathKey(repo)}::${slotId}`;
  const canonicalSlotKey = (repo, slotId) => `${realPathKey(repo)}::${slotId}`;
  const markActiveDispatchSlot = (repo, slotId, ownerToken) => {
    if (!repo || !slotId || !ownerToken) return;
    activeDispatchSlots.set(canonicalSlotKey(repo, slotId), ownerToken);
  };
  const clearActiveDispatchSlot = (repo, slotId, ownerToken = null) => {
    if (!repo || !slotId) return;
    const k = canonicalSlotKey(repo, slotId);
    if (!ownerToken || activeDispatchSlots.get(k) === ownerToken) activeDispatchSlots.delete(k);
  };
  const allJobSlots = () => Object.values(readJobWorktrees().slots);
  const repoJobSlots = (repo) => allJobSlots().filter(s => s && sameRealPath(s.repo, repo));
  const findSlotByOwner = (ownerToken, repo = null) => {
    if (!ownerToken || !jobWorktreesFile) return undefined;
    const slots = repo ? repoJobSlots(repo) : allJobSlots();
    return slots.find(s => s.owner === ownerToken);
  };
  const findSlotByJob = (jobId, repo = null) => {
    if (!jobId || !jobWorktreesFile) return undefined;
    const slots = repo ? repoJobSlots(repo) : allJobSlots();
    return slots.find(s => s.job_id === jobId);
  };
  const findSlotByVerifyJob = (jobId) => {
    if (!jobId || !jobWorktreesFile) return undefined;
    return allJobSlots().find(s => Array.isArray(s.verify_job_ids) && s.verify_job_ids.includes(jobId));
  };
  const findSlotByPath = (p) => {
    if (!p || !jobWorktreesFile) return undefined;
    return allJobSlots().find(s => s.path && withinReal(p, s.path));
  };
  const resolveSlotSessionId = (slot) => {
    if (slot?.session_owner) return slot.session_owner;
    if (!slot?.repo || !slot?.conv_branch) return null;
    const all = readWorktrees();
    for (const [key, entry] of Object.entries(all)) {
      if (entry?.branch === slot.conv_branch && sameRealPath(entry.repo, slot.repo)) {
        const sep = key.indexOf('::');
        if (sep > 0) return key.slice(0, sep);
      }
    }
    return null;
  };
  let persistStateDirEverExisted = Boolean(stateDirectory && existsSync(stateDirectory));
  const getManagedTempWorktreeRoots = () => {
    if (stateDirectory && existsSync(stateDirectory)) persistStateDirEverExisted = true;
    const sessionWorktrees = worktreesFile ? readWorktrees() : {};
    const jobSlots = jobWorktreesFile ? allJobSlots() : [];
    return typeof deriveManagedWorktreeRoots === 'function'
      ? deriveManagedWorktreeRoots({
        repos: cfg.worktree.repos,
        worktreeRoot: cfg.worktree.root,
        sessionWorktrees,
        jobSlots,
        resolveSlotSession: resolveSlotSessionId,
      })
      : [];
  };
  const persistScanPlatform = deps.persistScanPlatform ?? process.platform;
  const persistScanThrottleMs = Number.isFinite(deps.persistScanThrottleMs) && deps.persistScanThrottleMs >= 0
    ? deps.persistScanThrottleMs
    : (PERSIST_SCAN_INTERVAL_MS ?? 10 * 60_000);
  const persistScanTimeoutMs = Number.isFinite(deps.persistScanTimeoutMs) && deps.persistScanTimeoutMs > 0
    ? deps.persistScanTimeoutMs
    : (PERSIST_SCAN_TIMEOUT_MS ?? 10_000);
  const persistScanner = typeof createPersistIntoWorktreeScanner === 'function'
    ? createPersistIntoWorktreeScanner({
      platform: persistScanPlatform,
      listTasks: deps.listScheduledTasks ?? listWindowsScheduledTasks,
      getRoots: getManagedTempWorktreeRoots,
      mergeHealthStore,
      throttleMs: persistScanThrottleMs,
      timeoutMs: persistScanTimeoutMs,
      now: typeof deps.persistScanNow === 'function' ? deps.persistScanNow : () => Date.now(),
      logger: ctx.logger,
      isDisposed: () => disposed || (persistStateDirEverExisted && Boolean(stateDirectory) && !existsSync(stateDirectory)),
      signal: persistScanAbort.signal,
    })
    : null;
  const triggerPersistIntoWorktreeScan = () => {
    if (disposed || !persistScanner) return;
    void persistScanner.scan();
  };
  const saveJobSlot = (slot) => {
    const data = readJobWorktrees();
    let key = jobSlotKey(slot.repo, slot.slot_id);
    if (!(key in data.slots)) {
      const existingKey = Object.keys(data.slots).find(k => {
        const cur = data.slots[k];
        return cur && cur.slot_id === slot.slot_id && sameRealPath(cur.repo, slot.repo);
      });
      if (existingKey) key = existingKey;
    }
    const next = { ...slot, updated_at: new Date().toISOString() };
    data.slots[key] = next;
    writeJobWorktrees(data);
    slotSeqByKey.set(canonicalSlotKey(slot.repo, slot.slot_id), ++slotMutationSeq);
    mergeHealthStore.syncJobSlot(next, resolveSlotSessionId(next));
    return next;
  };
  const deleteJobSlotRecord = (repo, slotId) => {
    const data = readJobWorktrees();
    let changed = false;
    for (const k of Object.keys(data.slots)) {
      const cur = data.slots[k];
      if (cur && cur.slot_id === slotId && sameRealPath(cur.repo, repo)) {
        delete data.slots[k];
        changed = true;
      }
    }
    if (changed) writeJobWorktrees(data);
    slotSeqByKey.set(canonicalSlotKey(repo, slotId), ++slotMutationSeq);
    mergeHealthStore.clearJobSlot(repo, slotId);
  };
  if (rawFsStatus().degraded) {
    ctx.logger?.warn?.(`[codex-conductor] Electron 环境下未能加载 original-fs（${rawFsStatus().reason || '未知原因'}），per-job 槽位回收遇到被忽略文件将按保守冲突路径保留。`);
  }
  const retainedDetailFrom = (outcome) => {
    if (!outcome || typeof outcome !== 'object') return null;
    const files = Array.isArray(outcome.files) ? outcome.files.filter(f => typeof f === 'string' && f) : [];
    const count = Number.isFinite(outcome.count) ? outcome.count : files.length;
    const message = typeof outcome.message === 'string' && outcome.message.trim() ? outcome.message.trim() : undefined;
    if (!files.length && !message) return null;
    return {
      ...(files.length ? { files, count } : {}),
      ...(message ? { message } : {}),
    };
  };
  const deliveryEvidence = (value) => ({
    ...(Array.isArray(value?.worktree_preserved_untracked) ? { worktree_preserved_untracked: value.worktree_preserved_untracked } : {}),
    ...(Array.isArray(value?.worktree_delivery_paths) ? { worktree_delivery_paths: value.worktree_delivery_paths } : {}),
    ...(value?.worktree_head ? { worktree_head: value.worktree_head } : {}),
  });
  const slotMergeDeletionOpts = (slot, jobValue = null) => {
    const scope = Array.isArray(jobValue?.scope_paths) && jobValue.scope_paths.length
      ? jobValue.scope_paths
      : (Array.isArray(jobValue?.scope) && jobValue.scope.length
        ? jobValue.scope
        : (Array.isArray(slot?.scope) ? slot.scope : []));
    const writableRoots = Array.isArray(jobValue?.task_options?.writable_roots) && jobValue.task_options.writable_roots.length
      ? jobValue.task_options.writable_roots
      : (Array.isArray(slot?.writable_roots) ? slot.writable_roots : []);
    const cwd = jobValue?.cwd || slot?.cwd || slot?.path;
    return { scope, writableRoots, cwd,
      preservedUntracked: jobValue?.worktree_preserved_untracked ?? slot?.worktree_preserved_untracked };
  };
  // 仅当槽位唯一保留原因是 ignored_clash，且同时满足全部实时 git 不变量时，才不阻塞对话分支并回 main；
  // 任一条件读不到或出错一律 fail-closed 按阻塞处理：
  // 写单槽位：1) 实时 HEAD 是对话分支祖先；2) 工作区干净且非中间态；3) 分支存在且 ahead=0。
  // detached 核验槽位（branch 为 null 且 owner 为 v-*）：
  // 1) 从未写过提交（实时 HEAD 等于借出时的提交，或者是对话分支的祖先）；2) 工作区干净且非中间态；3) 无在跑核验。
  async function isIgnoredClashOnlySlot(slot) {
    if (!slot || slot.status !== 'retained') return false;
    const preserved = slot.retained_reason === 'dirty' && ['merged', 'nothing'].includes(slot.merge_status) &&
      slot.worktree_preserved_untracked?.length && slot.worktree_head;
    if (!preserved && slot.retained_reason !== 'ignored_clash' && slot.retained_reason !== 'orphan:ignored_clash') return false;
    if (Array.isArray(slot.verify_job_ids) && slot.verify_job_ids.length > 0) return false;
    const baselineBranch = (typeof slot.intent_branch === 'string' && slot.intent_branch.trim())
      ? slot.intent_branch.trim()
      : (typeof slot.conv_branch === 'string' ? slot.conv_branch.trim() : '');
    if (!slot.repo || !slot.path || !baselineBranch) return false;
    if (slot.owner && activeDispatchSlots.get(canonicalSlotKey(slot.repo, slot.slot_id)) === slot.owner) return false;
    // 若目的分支已完全并入主线并被删除，尝试以对应对话的 base_branch 作为基线核验；git 启动失败/超时（code === -1 / spawnError）一律 fail-closed。
    let effectiveBaseline = baselineBranch;
    if (slot.intent_branch) {
      const brCheck = await gitRun(slot.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${baselineBranch}`]).catch(() => ({ code: -1, spawnError: true, stdout: '', stderr: '' }));
      if (brCheck.spawnError || (brCheck.code !== 0 && brCheck.code !== 1)) return false;
      if (brCheck.code === 1) {
        if (brCheck.stdout || brCheck.stderr) return false;
        const matchedEntry = Object.values(readWorktrees()).find(e => e?.branch === slot.conv_branch && sameRealPath(e.repo, slot.repo));
        if (!matchedEntry?.base_branch) return false;
        effectiveBaseline = matchedEntry.base_branch;
      }
    }
    const st = await slotState(slot.repo, slot.path, { convBranch: slot.conv_branch, targetBranch: effectiveBaseline,
      baseBranch: baseBranchForSlot(slot), jobBranch: slot.branch,
      preservedUntracked: preserved ? slot.worktree_preserved_untracked : undefined }).catch(() => null);
    if (!st || !st.exists || !st.ok || st.unknown) return false;
    if (st.in_progress || st.dirty !== 0) return false;
    if (!st.head || (preserved && st.head !== slot.worktree_head)) return false;
    const isDetachedVerifySlot = !slot.branch && !st.branch &&
      typeof slot.owner === 'string' && slot.owner.startsWith('v-') &&
      !slot.job_id && !slot.worktree_job_id;
    if (isDetachedVerifySlot) {
      const borrowedRaw = slot.commit || slot.base || '';
      let matchesBorrowed = Boolean(borrowedRaw && st.head === borrowedRaw);
      if (!matchesBorrowed && borrowedRaw) {
        const resolved = await gitRun(slot.repo, ['rev-parse', '--verify', '--quiet', borrowedRaw]);
        if (resolved.code === 0 && resolved.stdout.trim() === st.head) matchesBorrowed = true;
      }
      if (matchesBorrowed) return true;
      const headAnc = await gitRun(slot.repo, ['merge-base', '--is-ancestor', st.head, effectiveBaseline]);
      return headAnc.code === 0;
    }
    const headAnc = await gitRun(slot.repo, ['merge-base', '--is-ancestor', st.head, effectiveBaseline]);
    if (headAnc.code !== 0) return false;
    const branchName = slot.branch || st.branch;
    if (!branchName || !st.branch_exists || st.ahead !== 0) return false;
    if (slot.branch && st.branch && st.branch !== slot.branch) {
      const checkedOutAhead = await gitRun(slot.repo, ['rev-list', '--count', `${effectiveBaseline}..${st.branch}`]);
      if (checkedOutAhead.code !== 0 || (Number(checkedOutAhead.stdout.trim()) || 0) !== 0) return false;
    }
    return true;
  }

  const baseBranchForSlot = (slot) => {
    if (!slot?.repo || !slot?.conv_branch) return null;
    const all = readWorktrees();
    const exact = Object.values(all).find(e => e?.repo && e.branch === slot.conv_branch && sameRealPath(e.repo, slot.repo) && e.base_branch);
    return exact?.base_branch || null;
  };

  // 仅用于“保留槽位免重扫”缓存（只多挡、不放行）。
  const isBrokenSlotCacheFresh = (slot, { fsOps = currentRawFs(), nowMs = Date.now(), ttlMs = BROKEN_SLOT_VERIFY_CACHE_TTL_MS } = {}) => {
    const verifiedAtMs = Date.parse(slot?.content_verified_at || '');
    if (!Number.isFinite(verifiedAtMs) || nowMs - verifiedAtMs < 0 || nowMs - verifiedAtMs >= ttlMs) return false;
    if (typeof slot?.broken_slot_mtime_ms !== 'number' || !Number.isFinite(slot.broken_slot_mtime_ms)) return false;
    let dirStat;
    try {
      dirStat = fsOps.lstatSync(slot.path);
    } catch {
      return false;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
    return Number.isFinite(dirStat.mtimeMs) && dirStat.mtimeMs === slot.broken_slot_mtime_ms;
  };

  const canSkipRetainedUniqueBrokenSlotRescan = async (slot, fsOps = currentRawFs()) => {
    if (!slot || slot.status !== 'retained' || slot.retained_reason !== 'broken_slot_non_hardlink') return false;
    if (typeof slot.first_unique_file !== 'string' || !slot.first_unique_file.trim()) return false;
    if (typeof slot.first_unique_file_size !== 'number' || !Number.isFinite(slot.first_unique_file_size)) return false;
    if (typeof slot.first_unique_file_mtime_ns !== 'string' || !slot.first_unique_file_mtime_ns.trim()) return false;
    if (typeof slot.broken_slot_repo_head !== 'string' || !/^[0-9a-f]{40,64}$/i.test(slot.broken_slot_repo_head)) return false;
    if (!slot.repo) return false;
    if (!isBrokenSlotCacheFresh(slot, { fsOps })) return false;
    const uniqueAbs = path.join(slot.path, ...slot.first_unique_file.split('/').filter(Boolean));
    let uniqueStat;
    try {
      uniqueStat = fsOps.lstatSync(uniqueAbs, { bigint: true });
    } catch {
      return false;
    }
    const curSize = typeof uniqueStat.size === 'bigint' ? Number(uniqueStat.size) : uniqueStat.size;
    const curMtimeNs = typeof uniqueStat.mtimeNs === 'bigint'
      ? String(uniqueStat.mtimeNs)
      : (Number.isFinite(uniqueStat.mtimeMs) ? String(uniqueStat.mtimeMs) : null);
    if (!Number.isFinite(curSize) || curSize !== slot.first_unique_file_size) return false;
    if (!curMtimeNs || curMtimeNs !== slot.first_unique_file_mtime_ns) return false;
    const headRes = await gitRun(slot.repo, ['rev-parse', '--verify', 'HEAD']).catch(() => null);
    if (!headRes || headRes.spawnError || headRes.code !== 0) return false;
    return headRes.stdout.trim() === slot.broken_slot_repo_head;
  };

  // 残缺槽位已通过内容核验（每个文件为硬链接 / 主仓同字节 / 主仓稳定可达提交 blob，且分支与元数据 HEAD 无未并回提交），
  // 仅因 EBUSY/EPERM/EACCES 等删除失败暂时删不掉时，不阻塞所属对话分支或目的分支并回 main；
  // 绝不使用缓存放行：每次先做有界异步条目计数（文件和目录都计入），超过 64 一律 fail-closed 阻塞；
  // 不超过 64 时实时严格核验分支、worktree 元数据 HEAD 及全部残留文件内容，全部通过才放行。
  async function isVerifiedBrokenRemoveFailedSlot(slot, baseBranch = null) {
    if (!slot || slot.status !== 'retained') return false;
    if (slot.retained_reason !== 'broken_slot_remove_failed' && slot.retained_reason !== 'orphan:broken_slot_remove_failed') return false;
    if (Array.isArray(slot.verify_job_ids) && slot.verify_job_ids.length > 0) return false;
    const baselineBranch = (typeof slot.intent_branch === 'string' && slot.intent_branch.trim())
      ? slot.intent_branch.trim()
      : (typeof slot.conv_branch === 'string' ? slot.conv_branch.trim() : '');
    if (!slot.repo || !slot.path || !baselineBranch) return false;
    if (slot.owner && activeDispatchSlots.get(canonicalSlotKey(slot.repo, slot.slot_id)) === slot.owner) return false;
    if (rawFsStatus().degraded) return false;
    const fsOps = currentRawFs();
    const fspOps = currentRawFsp();
    const counted = await countSlotFilesUpTo(slot.path, BROKEN_SLOT_LIVE_RECHECK_MAX_FILES, { fsOps, fspOps });
    if (!counted.ok || counted.exceeded) return false;
    const verified = await verifyBrokenSlotContent({
      repo: slot.repo,
      slotPath: slot.path,
      convBranch: slot.conv_branch,
      targetBranch: slot.intent_branch || slot.conv_branch,
      jobBranch: slot.branch,
      baseBranch: baseBranch || baseBranchForSlot(slot),
      _rawFs: fsOps,
      _rawFsp: fspOps,
    }).catch(() => null);
    return Boolean(verified?.ok);
  }

  // 合并闸门（mergeGate 与 mergeIntentGate）共用的阻塞槽位豁免判断：
  // 纯 ignored_clash 保留槽位，或已实时内容核验通过但因文件句柄锁定暂时删不掉的 broken_slot_remove_failed 槽位。
  async function isExemptBlockingSlot(slot, baseBranch = null) {
    if (await isIgnoredClashOnlySlot(slot)) return true;
    return isVerifiedBrokenRemoveFailedSlot(slot, baseBranch);
  }

  function toLogicalPath(p, routingOrSource = null) {
    if (typeof p !== 'string' || !p) return p;
    const routing = routingOrSource?.context?.routing ?? routingOrSource?.context ?? routingOrSource;
    if (routing?.worktree_path && routing?.worktree_lock_base && withinReal(p, routing.worktree_path)) {
      return relocate(p, routing.worktree_path, routing.worktree_lock_base);
    }
    const slot = findSlotByPath(p);
    if (slot?.conv_path && withinReal(p, slot.path)) return relocate(p, slot.path, slot.conv_path);
    return p;
  }

  function rejectCrossRepoMainCheckoutWrite(args, cwd, { currentRepo = null, worktreeRoots = [], tool = 'codex_run' } = {}) {
    if (args?.write !== true || !cfg.worktree.repos.length || typeof findCrossRepoMainCheckoutWrite !== 'function') return;
    const hit = findCrossRepoMainCheckoutWrite({
      cwd,
      scope: args.scope,
      writableRoots: args.writable_roots,
      requiredWrites: args.required_writes,
      repos: cfg.worktree.repos,
      currentRepo,
      worktreeRoots,
    });
    if (!hit) return;
    if (hit.reason === 'cwd_encloses_repo') {
      throw new Error(`${tool}: 写入单未限定 scope 且 cwd（${hit.path}）包含已配置仓库（${hit.repo}）的主检出目录，已拒绝派单，未启动 Codex。` +
        `要改那个仓，请把 cwd 设为具体目标仓（${hit.repo}）（它会在该仓自己的 worktree 里做、按目的合并）。`);
    }
    if (hit.reason === 'main_checkout') {
      throw new Error(`${tool}: 写入单的 ${hit.field}（${hit.path}）直接指向已配置仓库 ${hit.repo} 的主检出目录本身` +
        '（而非该仓的对话 worktree/槽位），已拒绝派单，未启动 Codex。' +
        `要改该仓请在当前 worktree 内使用相对路径或 worktree 路径；要改其他仓，请另派一张 cwd 设为该仓（${hit.repo}）的写入单（它会在该仓自己的 worktree 里做、按目的合并）。`);
    }
    throw new Error(`${tool}: 写入单的 ${hit.field}（${hit.path}）落在另一个已配置仓库（${hit.repo}）的主检出目录内，已拒绝派单，未启动 Codex。` +
      `要改那个仓，请另派一张 cwd 设为该仓（${hit.repo}）的写入单（它会在该仓自己的 worktree 里做、按目的合并）。`);
  }

  function rejectMainRepoGitWrite(args, repo, worktreePath, tool = 'codex_run', { excludeSharedRepo = null } = {}) {
    if (args?.write !== true) return;
    const allRepos = [...(cfg.worktree?.repos ?? []), ...(repo ? [repo] : [])].filter(r => typeof r === 'string' && r.trim());
    const checkRepos = excludeSharedRepo
      ? allRepos.filter(r => !sameRealPath(r, excludeSharedRepo))
      : allRepos;
    if (!checkRepos.length) return;
    const hit = mainRepoGitWrite?.([args.task, ...(Array.isArray(args.acceptance) ? args.acceptance : [])], checkRepos);
    if (!hit) return;
    const modeDesc = worktreePath
      ? `当前对话处于 worktree 隔离模式（worktree：${worktreePath}，主仓：${repo}）`
      : '已配置主检出写保护';
    throw new Error(`${tool}: ${modeDesc}，` +
      `任务书或验收中包含对已配置主仓路径的 git 写操作（${hit}），已拒绝派单，未启动 Codex。` +
      '不得修改、stash、checkout、reset、clean 或提交任何已配置仓的主检出；合回主仓请走插件的自动并回（全部写入单' + mergeAcceptance + '后自动合并），或在冲突/前置条件处理完后调用 codex_worktree（action="merge"）。');
  }

  function relocateArgsPaths(args, cwd, originalTask, fromDir, toDir) {
    if (!fromDir || !toDir || sameRealPath(fromDir, toDir)) return { args, cwd, originalTask };
    const move = (p) => relocate(p, fromDir, toDir);
    const rewritten = {
      ...args,
      ...(args.cwd ? { cwd: move(args.cwd) } : {}),
      task: relocateText(args.task, fromDir, toDir),
      ...(Array.isArray(args.acceptance) ? { acceptance: args.acceptance.map(item => relocateText(item, fromDir, toDir)) } : {}),
      ...(args.scope ? { scope: args.scope.map(move) } : {}),
      ...(args.writable_roots ? { writable_roots: args.writable_roots.map(move) } : {}),
      ...(args.required_writes ? { required_writes: args.required_writes.map(move) } : {}),
    };
    return { args: rewritten, cwd: move(cwd), originalTask: relocateText(originalTask, fromDir, toDir) };
  }

  // 分页拉全 runner 任务列表：只要有 next_offset 就持续翻页；出错、停滞或超出上限时返回 complete=false，由调用方按保守口径处理。
  const GEMINI_IDLE_LINE_RE = /(?:^|\n)(?:当前 Gemini 在跑 \d+ 张，上限 \d+，空闲 \d+ 个；有独立的就绪任务请用 codex_run_batch 一次派齐。|Gemini 暂无可用账号，(?:等待冷却结束|请等待账号恢复)后再派单。)/g;
  const batchDispatchSymbol = Symbol('codex_run_batch_dispatch');
  const dagDispatchSymbol = Symbol('codex_dag_dispatch');

  async function geminiIdleSlotLine(signal, quotaCapHint = null) {
    if (!cfg.gemini?.command || (cfg.lockEngine && cfg.defaultEngine === 'codex')) return '';
    const quota = quotaCapHint ?? (cfg.gemini.accountPool
      ? geminiQuotaCap(cfg.gemini.accountPool, cfg.gemini.executionModel ?? cfg.gemini.model, cfg.maxGeminiRunningJobs,
          { warn: (msg) => ctx.logger?.warn?.(msg), ...quotaOptions(cfg) })
      : null);
    if (quota?.usableCount === 0) return `Gemini 暂无可用账号，${quota.tier === 'cooling_down' ? '等待冷却结束' : '请等待账号恢复'}后再派单。`;
    const cap = quota ? quota.cap : cfg.maxGeminiRunningJobs;
    if (!Number.isInteger(cap) || cap <= 0) return '';
    const running = await listAllRunnerJobs({ status: 'running' }, signal, { limit: 100 });
    if (!running.complete) return '';
    const active = running.jobs.filter(job => (job.execution_status ?? job.status) === 'running' && jobEngine(job) === 'gemini').length;
    const idle = cap - active;
    if (idle <= 0) return '';
    return `当前 Gemini 在跑 ${active} 张，上限 ${cap}，空闲 ${idle} 个；有独立的就绪任务请用 codex_run_batch 一次派齐。`;
  }

  function withIdleSlotLine(receipt, line, { stripWhenEmpty = false } = {}) {
    if (!receipt || typeof receipt !== 'object') return receipt;
    if (!line && !stripWhenEmpty) return receipt;
    const key = typeof receipt.rendered === 'string' ? 'rendered' : 'next';
    const base = typeof receipt[key] === 'string'
      ? receipt[key].replace(GEMINI_IDLE_LINE_RE, '').replace(/^\n+|\n+$/g, '')
      : '';
    if (!line) return base !== (receipt[key] ?? '') ? { ...receipt, [key]: base } : receipt;
    const combined = base ? `${base}\n${line}` : line;
    return { ...receipt, [key]: combined };
  }

  async function listAllRunnerJobs(filter = {}, signal, { limit = 500, maxPages = 100 } = {}) {
    const jobs = [];
    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      const res = await conductor.list({ ...filter, limit, offset }, signal).catch(() => undefined);
      if (res?.error_kind || res?.status === 'failed' || !Array.isArray(res?.jobs)) return { ok: false, complete: false, jobs };
      jobs.push(...res.jobs);
      if (res.next_offset === undefined || res.next_offset === null) {
        return { ok: true, complete: res.eof !== false && (res.total == null || res.total === jobs.length), jobs };
      }
      const nextOffset = Number(res.next_offset);
      if (!res.jobs.length || nextOffset !== offset + res.jobs.length) {
        return { ok: true, complete: false, jobs };
      }
      offset = nextOffset;
    }
    return { ok: true, complete: false, jobs };
  }

  // 检查 runner 里是否有 cwd 落在 convPath 下的在跑写单（处理分页 + realpath 规范化；查不全/查不到保守视为有，拒绝快进）。
  async function hasRunningConvWriter(convPath, excludeJobId = null, signal) {
    if (!convPath) return false;
    const res = await listAllRunnerJobs({ status: 'running' }, signal, { limit: 200 });
    const hasMatch = res.jobs.some(job => {
      if (excludeJobId && job.job_id === excludeJobId) return false;
      if ((job.execution_status ?? job.status) !== 'running') return false;
      const isWriter = job.context?.write === true ||
        (job.context?.write !== false && ['workspace-write', 'danger-full-access'].includes(job.sandbox));
      if (!isWriter) return false;
      return typeof job.cwd === 'string' && withinReal(job.cwd, convPath);
    });
    if (hasMatch) return true;
    return !(res.ok && res.complete);
  }

  // 确认 runner 里没有任何属于该槽位（写单或核验单）的在跑任务（分页取全 + realpath 规范化；查不全时保守返回 false）。
  async function confirmJobNotStartedInRunner(slot) {
    if (!slot) return false;
    const res = await listAllRunnerJobs({ status: 'running' }, undefined, { limit: 500 });
    if (!res.ok || !res.complete) return false;
    const slotPath = slot.path || slot.cwd || null;
    const slotOwner = slot.owner || slot.verifyOwner || null;
    const running = res.jobs.filter(j => (j.execution_status ?? j.status) === 'running');
    return !running.some(j =>
      (slotOwner && (
        j.context?.worktree_job_id === slotOwner ||
        j.context?.routing?.worktree_job_id === slotOwner ||
        j.context?.worktree_verify_owner === slotOwner ||
        j.context?.routing?.worktree_verify_owner === slotOwner
      )) ||
      (slotPath && (
        withinReal(j.cwd, slotPath) ||
        withinReal(j.context?.worktree_path, slotPath) ||
        withinReal(j.context?.routing?.worktree_path, slotPath)
      )));
  }

  // Step A（逻辑定位）：若 cwd 已落在某个 per-job 槽位（例如解冲突或续接），先映射到对话 conv_wt 做全套前置护栏检查。
  async function resolvePerJobBeforePreflight(args, cwd, originalTask, owner, parent, signal, tool = 'codex_run') {
    // 若显式 builds_on 指向处于冲突/阻塞尚未并回 conv/<tag> 的上游单，先拒绝并指引解冲突。
    if (Array.isArray(args.builds_on) && args.builds_on.length && jobWorktreesFile) {
      for (const upId of args.builds_on) {
        const upSlot = findSlotByJob(upId);
        if (upSlot && ['conflict', 'merge_blocked', 'merge_error'].includes(upSlot.status)) {
          const targetDesc = upSlot.intent_branch ? `目的分支 ${upSlot.intent_branch}` : '对话分支';
          throw new Error(`codex_run: 上游任务 ${upId} 的独立 worktree 尚未并回${targetDesc}（状态：${upSlot.status}，保留路径：${upSlot.path}）。` +
            `请先按冲突/阻塞回执解决并确认并回${targetDesc}，再派依赖它的下游单。`);
        }
      }
    }
    const slot = findSlotByPath(cwd);
    if (slot && owner) {
      const convFound = openWorktrees(owner).find(({ entry }) => entry.branch === slot.conv_branch || sameRealPath(entry.repo, slot.repo));
      if (convFound) {
        rejectCrossRepoMainCheckoutWrite(args, cwd, { currentRepo: convFound.entry.repo, worktreeRoots: [slot.path, convFound.entry.path], tool });
        rejectMainRepoGitWrite(args, convFound.entry.repo, convFound.entry.path, tool);
        const slotExists = rawExistsSync(slot.path);
        const mapped = relocateArgsPaths(args, cwd, originalTask, slot.path, convFound.entry.path);
        // 仅当不是续接单（无 parent）、槽位物理存在、且显式指定了保留槽位路径（如解冲突 codex_run）且同属本对话时，记录待锁内核验的复用目标；
        // 续接单（有 parent）绝不按路径命中复用，必须严格按 owner === parent.worktree_job_id 判定。
        const explicitReuseTarget = !parent && slotExists && REUSABLE_RETAINED_STATUSES.has(slot.status) &&
          slot.conv_branch === convFound.entry.branch
          ? { slot_id: slot.slot_id, expectedOwner: slot.owner }
          : null;
        return {
          ...mapped,
          worktree: convFound.entry,
          repo: convFound.entry.repo,
          explicitReuseTarget,
          parentSlotDeleted: Boolean(parent && !slotExists),
          line: explicitReuseTarget ? `本单对应保留槽位 ${slot.path}（对话分支 ${convFound.entry.branch}）。` : undefined,
        };
      }
    }
    // 父单槽位已被物理删除（shrinkIdlePool 或 close）时：按 parent.context.routing 找回对话 worktree（或原仓库），
    // 重映射路径并标记 parentSlotDeleted=true，由 acquirePerJobSlot 借新槽且强制 fresh（第 7 条）。
    const parentRouting = parent?.context?.routing ?? parent?.context ?? {};
    const parentIsPerJob = Boolean(
      (typeof parentRouting.worktree_job_id === 'string' && parentRouting.worktree_job_id.trim()) ||
      (typeof parentRouting.worktree_branch === 'string' && parentRouting.worktree_branch.startsWith('job/')),
    );
    if (parent && owner && parentIsPerJob) {
      const parentSlotPath = parentRouting.worktree_path || parent.cwd || null;
      const parentConvBranch = parentRouting.worktree_conv_branch || null;
      const parentRepo = parentRouting.worktree_repo || null;
      const parentLockBase = parentRouting.worktree_lock_base || null;
      if (parentSlotPath && (!rawExistsSync(parentSlotPath) || !slot)) {
        const convFound = openWorktrees(owner).find(({ entry }) =>
          (parentConvBranch && entry.branch === parentConvBranch) ||
          (parentRepo && sameRealPath(entry.repo, parentRepo)) ||
          (parentLockBase && sameRealPath(entry.path, parentLockBase)));
        if (convFound) {
          const cwdInWt = within(cwd, parentSlotPath) || within(cwd, convFound.entry.path);
          rejectCrossRepoMainCheckoutWrite(args, cwd, {
            currentRepo: convFound.entry.repo,
            worktreeRoots: cwdInWt ? [parentSlotPath, convFound.entry.path] : [],
            tool,
          });
          rejectMainRepoGitWrite(args, convFound.entry.repo, convFound.entry.path, tool);
          const mapped = relocateArgsPaths(args, cwd, originalTask, parentSlotPath, convFound.entry.path);
          return {
            ...mapped,
            worktree: convFound.entry,
            repo: convFound.entry.repo,
            explicitReuseTarget: null,
            parentSlotDeleted: true,
          };
        }
        if (parentRepo && rawExistsSync(parentRepo)) {
          const mapped = relocateArgsPaths(args, cwd, originalTask, parentSlotPath, parentRepo);
          const placed = await conversationWorktree(mapped.args, mapped.cwd, owner, signal, tool);
          if (placed?.worktree) {
            return {
              ...placed,
              originalTask: relocateText(mapped.originalTask, placed.repo, placed.worktree.path),
              parentSlotDeleted: true,
            };
          }
          return {
            ...mapped,
            parentSlotDeleted: true,
            line: placed?.line,
          };
        }
      }
    }
    const placed = await conversationWorktree(args, cwd, owner, signal, tool);
    if (!placed?.worktree) return placed;
    return {
      ...placed,
      originalTask: relocateText(originalTask, placed.repo, placed.worktree.path),
    };
  }

  // Step B（物理借槽，紧邻 conductor.start 之前）：严格在 withRepoLock 内校验归属与状态，分配独立槽位并原子写入 owner。
  function ignoredInputs(args, cwd, repo, target, conversation) {
    return missingWorktreeInputs(args, cwd, {
      worktree_repo: repo, worktree_path: target, worktree_lock_base: conversation,
    }).map(file => path.join(target, file));
  }

  async function acquirePerJobSlot({ args, cwd, originalTask, owner: sessionOwner, placed, parent, continuation, fresh, routing, signal }) {
    const convEntry = placed?.worktree;
    const repo = placed?.repo;
    if (!convEntry || !repo || convEntry.status !== 'open' || !jobWorktreesFile) return null;

    const parentRouting = parent?.context?.routing ?? parent?.context ?? {};
    const parentWjId = typeof parentRouting.worktree_job_id === 'string' && parentRouting.worktree_job_id.trim()
      ? parentRouting.worktree_job_id.trim() : null;
    const parentIsPerJob = Boolean(parentWjId ||
      (typeof parentRouting.worktree_branch === 'string' && parentRouting.worktree_branch.startsWith('job/')));
    const explicitReuseTarget = !parent ? placed.explicitReuseTarget : null;

    // 回滚开关 perJob=false：新单回退到对话级 conv_wt；但在途 per-job 单的解冲突/保留槽位续接仍安全完成。
    if (!cfg.worktree.perJob && !explicitReuseTarget && !parentIsPerJob) return null;

    const intentId = canonicalIntentId(routing?.intent_id ?? parentRouting.intent_id);
    const parentIntentBranch = typeof parentRouting.worktree_intent_branch === 'string' && parentRouting.worktree_intent_branch.trim()
      ? parentRouting.worktree_intent_branch.trim() : null;
    const desiredIntentBranch = intentId ? intentBranchName(convEntry.branch, intentId) : parentIntentBranch;
    const useIntentBranch = Boolean(desiredIntentBranch);

    let checkoutExistingBranch = false;
    let existingBranchName = null;
    // 判断续接单是否可能在锁内原地复用父单保留槽位（仅作是否跳过 conv_wt 过渡检查的预判，真正复用一律进锁重读核对 owner）。
    const maybeParentRetained = Boolean(
      parentIsPerJob && parentWjId &&
      (() => {
        const s = findSlotByOwner(parentWjId, repo);
        return s && REUSABLE_RETAINED_STATUSES.has(s.status);
      })(),
    );

    if (!explicitReuseTarget && parentIsPerJob && parent && !maybeParentRetained) {
      const pBranch = parentRouting.worktree_branch;
      let branchExists = false;
      if (pBranch) {
        const pBranchRes = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${pBranch}`]);
        if (pBranchRes.spawnError || (pBranchRes.code !== 0 && pBranchRes.code !== 1)) {
          throw new Error(`codex_continue: 无法核验父单分支 ${pBranch}（${pBranchRes.stderr || `退出码 ${pBranchRes.code}`}），拒绝静默重跑。`);
        }
        branchExists = pBranchRes.code === 0;
      }
      const checkBaseline = parentIntentBranch || desiredIntentBranch || convEntry.branch;
      let baselineExists = false;
      if (checkBaseline) {
        const baseRes = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${checkBaseline}`]);
        if (baseRes.spawnError || (baseRes.code !== 0 && baseRes.code !== 1)) {
          throw new Error(`codex_continue: 无法核验基线分支 ${checkBaseline}（${baseRes.stderr || `退出码 ${baseRes.code}`}），拒绝静默重跑。`);
        }
        baselineExists = baseRes.code === 0;
      }
      const compareRef = baselineExists
        ? checkBaseline
        : (parentIntentBranch ? convEntry.base_branch : convEntry.branch);
      let unmergedAhead = 0;
      if (branchExists) {
        const cnt = await gitRun(repo, ['rev-list', '--count', `${compareRef}..${pBranch}`]);
        unmergedAhead = cnt.code === 0 ? (Number(cnt.stdout.trim()) || 0) : -1;
      }
      if (branchExists && unmergedAhead > 0) {
        // Case C：父单分支未并回但分支仍在 git 中 -> 借新槽检出该分支。
        checkoutExistingBranch = true;
        existingBranchName = pBranch;
      } else if (!branchExists && parent.worktree_commit) {
        // Case D 守卫：若提交既未并入目的分支/主线/对话分支且分支与槽位均丢，明确拒绝。
        const ancRefs = [...new Set([
          ...(baselineExists ? [checkBaseline] : []),
          ...(useIntentBranch && convEntry.base_branch ? [convEntry.base_branch] : []),
          convEntry.branch,
        ].filter(Boolean))];
        let mergedIntoTarget = false;
        for (const ref of ancRefs) {
          if ((await gitRun(repo, ['merge-base', '--is-ancestor', parent.worktree_commit, ref])).code === 0) {
            mergedIntoTarget = true;
            break;
          }
        }
        if (!mergedIntoTarget) {
          throw new Error(`codex_continue: 父单 ${parent.job_id} 的提交（${parent.worktree_commit.slice(0, 8)}）尚未并回 ${compareRef}，` +
            '且原槽位与分支均已丢失，拒绝静默重跑。请用 codex_worktree action=status 查看现状并与用户确认。');
        }
        // Case B：已并回目标分支；若此时已关掉 perJob 开关，回退到 conv_wt（dispatch 会因目录变化强制切新线程）。
        if (!cfg.worktree.perJob) return null;
      } else if (!cfg.worktree.perJob) {
        return null;
      }
    }

    // 平滑在线过渡（设计 2.12）：仅对旧 conv 分支路径检查 conv_wt 脏/旧模式在跑；
    // 带 intent_id 的目的分支路径不依赖 conv_wt，不受 conv_wt 状态影响。
    if (!useIntentBranch && !explicitReuseTarget && !maybeParentRetained && !checkoutExistingBranch) {
      const convSt = await worktreeStatus(convEntry).catch(() => ({ exists: true, broken: true, dirty: -1, merging: false }));
      if (!convSt.exists || convSt.broken || convSt.merging || convSt.dirty !== 0) return null;
      const runningRes = await listAllRunnerJobs({ status: 'running' }, signal, { limit: 100 });
      const legacyRunning = runningRes.jobs.some(job =>
        (job.execution_status ?? job.status) === 'running' &&
        job.context?.write === true &&
        typeof job.cwd === 'string' && withinReal(job.cwd, convEntry.path) &&
        !job.context?.worktree_job_id && !job.context?.routing?.worktree_job_id);
      if (legacyRunning || !runningRes.ok || !runningRes.complete) return null;
    }

    // 每次派单都生成全新的唯一归属令牌 worktree_job_id，严禁两张单共享同一个 owner。
    const wjId = `j-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const convTag = convEntry.branch.replace(/^conv\//, '');
    const preferredBranch = checkoutExistingBranch ? existingBranchName : `job/${convTag}/${wjId.slice(2)}`;

    // 锁内重新读取最新槽位记录，核对 owner 和 status，懒建目的分支，原子占位并设置 owner = wjId；锁外再并发执行 syncIgnored。
    const { acquired, slotRecord, reusedRetained, effectiveIntentId, effectiveIntentBranch, supersededJobId } = await withRepoLock(repo, async () => {
      const existingSlots = repoJobSlots(repo);
      let reuseSlot = null;
      let expectedOwner;

      if (explicitReuseTarget) {
        const cur = existingSlots.find(s => s.slot_id === explicitReuseTarget.slot_id);
        if (!cur || !REUSABLE_RETAINED_STATUSES.has(cur.status) || cur.owner !== explicitReuseTarget.expectedOwner ||
            (Array.isArray(cur.verify_job_ids) && cur.verify_job_ids.length > 0)) {
          throw new Error(`codex_run: 保留槽位 ${explicitReuseTarget.slot_id} 已被其他任务占用或状态已变更（当前状态：${cur?.status ?? 'missing'}），拒绝并发复用。`);
        }
        reuseSlot = cur;
        expectedOwner = explicitReuseTarget.expectedOwner;
      } else if (parentIsPerJob && parentWjId) {
        // 续接复用保留槽位：只能复用 owner 严格等于父单 worktree_job_id 且处于可复用保留态的槽位。
        const owned = existingSlots.find(s => s.owner === parentWjId);
        if (owned) {
          if (REUSABLE_RETAINED_STATUSES.has(owned.status) && rawExistsSync(owned.path) &&
              !(Array.isArray(owned.verify_job_ids) && owned.verify_job_ids.length > 0)) {
            reuseSlot = owned;
            expectedOwner = parentWjId;
          } else if (['in_use', 'start_unconfirmed', 'verifying'].includes(owned.status)) {
            throw new Error(`codex_continue: 父单槽位 ${owned.slot_id} 当前状态为 ${owned.status}，不能并发续接复用。`);
          }
        } else {
          // 防并发续接竞态：如果刚才有另一张续接单已经接管了父单保留槽位或正占用父单分支，直接拒绝。
          const takenByPeer = existingSlots.find(s =>
            ['in_use', 'start_unconfirmed'].includes(s.status) &&
            (s.previous_owner === parentWjId || (checkoutExistingBranch && existingBranchName && s.branch === existingBranchName)));
          if (takenByPeer) {
            throw new Error(`codex_continue: 父单保留槽位 ${takenByPeer.slot_id} 已被另一张续接单占用，拒绝并发复用。`);
          }
        }
      }

      const dispatchTool = continuation ? 'codex_continue' : 'codex_run';
      let resolvedIntentId;
      let resolvedIntentBranch;
      if (reuseSlot) {
        // 锁内校验保留槽位所属目的与本次派单目的严格一致：
        // - 旧 conv 路径保留槽位（无 intent_branch）拒绝被带 intent_id（含自动归属）的写单复用；
        // - 目的保留槽位拒绝跨目的复用，也拒绝一方有目的、另一方没有的混用。
        const slotIntentBranch = (typeof reuseSlot.intent_branch === 'string' && reuseSlot.intent_branch.trim())
          ? reuseSlot.intent_branch.trim()
          : null;
        const slotBranchParts = slotIntentBranch ? slotIntentBranch.split('/') : [];
        const slotBranchIntentId = slotBranchParts.length >= 3 && slotBranchParts[0] === 'intent'
          ? canonicalIntentId(slotBranchParts[2])
          : null;
        const slotRecordedIntentId = canonicalIntentId(reuseSlot.intent_id) || null;
        if (slotRecordedIntentId && slotBranchIntentId && slotRecordedIntentId !== slotBranchIntentId) {
          throw new Error(
            `${dispatchTool}: 保留槽位 ${reuseSlot.slot_id}（${reuseSlot.path}）记录的目的（${slotRecordedIntentId}）与目的分支（${slotIntentBranch}）不一致，拒绝复用。请先用 codex_worktree action=status 核查槽位状态。`,
          );
        }
        const slotIntentId = slotRecordedIntentId || slotBranchIntentId || null;
        if (intentId) {
          if (!slotIntentBranch) {
            throw new Error(
              `${dispatchTool}: 保留槽位 ${reuseSlot.slot_id}（${reuseSlot.path}）属于旧对话分支路径（无目的分支），` +
              `拒绝被归属目的 ${intentId}（含自动归属）的写入单复用。旧槽位请用不带 intent_id 的单按旧路径续接或清理。`,
            );
          }
          if (!slotIntentId || slotIntentId !== intentId) {
            throw new Error(
              `${dispatchTool}: 保留槽位 ${reuseSlot.slot_id}（${reuseSlot.path}）归属目的 ${slotIntentId ?? '无'}（目的分支 ${slotIntentBranch}），` +
              `与本次派单的目的 ${intentId} 不一致，拒绝跨目的复用。` +
              (slotIntentId
                ? `如需处理该槽位，请传 intent_id="${slotIntentId}" 按原目的续接或解冲突；如需为 ${intentId} 派单，请不要指定该保留槽位路径。`
                : '请先用 codex_worktree action=status 核查该槽位状态。'),
            );
          }
        } else if (slotIntentBranch || slotIntentId) {
          throw new Error(
            `${dispatchTool}: 保留槽位 ${reuseSlot.slot_id}（${reuseSlot.path}）归属目的 ${slotIntentId ?? '未知'}${slotIntentBranch ? `（目的分支 ${slotIntentBranch}）` : ''}，` +
            '与本次不带 intent_id 的派单目的不一致，拒绝复用。请传对应的 intent_id 按原目的续接或清理。',
          );
        }
        resolvedIntentId = slotIntentId;
        resolvedIntentBranch = slotIntentBranch;
      } else {
        resolvedIntentId = intentId || null;
        resolvedIntentBranch = resolvedIntentId ? intentBranchName(convEntry.branch, resolvedIntentId) : null;
      }
      let baseCommit;
      if (resolvedIntentId && resolvedIntentBranch) {
        const resolvedIntents = sessionOwner && stateDirectory ? intentStore.resolve(sessionOwner, { aliases }) : { intents: [] };
        const intentObj = resolvedIntents.intents.find(i => i.id === resolvedIntentId);
        const droppedIntents = resolvedIntents.intents.filter(i => i.lifecycle === 'dropped').map(i => i.id);
        const droppedSet = new Set(droppedIntents);
        const activeDependsOn = (intentObj?.depends_on ?? []).filter(depId => !droppedSet.has(depId));
        const ensured = await ensureIntentBranch({
          repo,
          convBranch: convEntry.branch,
          intentId: resolvedIntentId,
          baseBranch: convEntry.base_branch,
          dependsOn: activeDependsOn,
          droppedIntents,
        });
        resolvedIntentBranch = ensured.branch;
        if (!reuseSlot && !checkoutExistingBranch) baseCommit = ensured.head;
      }

      const acq = await acquireJobWorktree({
        repo, root: cfg.worktree.root, convBranch: convEntry.branch,
        ...(baseCommit ? { baseCommit } : {}),
        jobBranch: preferredBranch, existingSlots, reuseSlot, expectedOwner,
        checkoutExistingBranch, deferSync: true, ownerStateDir: stateDirectory ?? '', _logger: ctx.logger,
      });
      if (acq.cross_volume_warning) ctx.logger?.warn?.(`[codex-conductor] ${acq.cross_volume_warning}`);
      const prev = existingSlots.find(s => s.slot_id === acq.slot_id);
      const isNonOrphanRetained = Boolean(reuseSlot && !isOrphanRegisteredSlot(reuseSlot));
      const supersededJobId = isNonOrphanRetained
        ? ((typeof reuseSlot.job_id === 'string' && reuseSlot.job_id.trim())
          || (typeof reuseSlot.retained_job_id === 'string' && reuseSlot.retained_job_id.trim())
          || (typeof reuseSlot.last_job_id === 'string' && reuseSlot.last_job_id.trim())
          || null)
        : null;
      const record = saveJobSlot({
        slot_id: acq.slot_id,
        path: acq.path,
        repo,
        status: 'in_use',
        owner: wjId,
        previous_owner: reuseSlot?.owner ?? null,
        session_owner: sessionOwner ?? null,
        intent_id: resolvedIntentId,
        intent_branch: resolvedIntentBranch,
        conv_branch: convEntry.branch,
        conv_path: convEntry.path,
        job_id: null,
        retained_job_id: supersededJobId,
        last_job_id: supersededJobId ?? prev?.last_job_id ?? null,
        worktree_job_id: wjId,
        branch: acq.branch,
        base: acq.base,
        commit: reuseSlot?.commit ?? null,
        worktree_head: null, worktree_preserved_untracked: null, worktree_delivery_paths: null,
        copy_paths: reuseSlot?.copy_paths ?? [],
        verify_job_ids: [],
        links: acq.links ?? [],
        cwd: relocate(cwd, convEntry.path, acq.path),
        scope: Array.isArray(args.scope) ? args.scope.map(p => relocate(p, convEntry.path, acq.path)) : [],
        writable_roots: Array.isArray(args.writable_roots) ? args.writable_roots.map(p => relocate(p, convEntry.path, acq.path)) : [],
        auto_resolve: routing?.auto_resolve === true,
        auto_resolve_kind: typeof routing?.auto_resolve_kind === 'string' && routing.auto_resolve_kind.trim()
          ? routing.auto_resolve_kind.trim() : null,
        auto_resolve_source_job_id: typeof routing?.auto_resolve_source_job_id === 'string' && routing.auto_resolve_source_job_id.trim()
          ? routing.auto_resolve_source_job_id.trim() : null,
        auto_resolve_source_slot_id: typeof routing?.auto_resolve_source_slot_id === 'string' && routing.auto_resolve_source_slot_id.trim()
          ? routing.auto_resolve_source_slot_id.trim() : null,
        auto_resolve_source_commit: typeof routing?.auto_resolve_source_commit === 'string' && routing.auto_resolve_source_commit.trim()
          ? routing.auto_resolve_source_commit.trim() : null,
        retained_reason: '',
        retained_detail: null,
        conflict_files: [],
        merge_status: null,
      });
      markActiveDispatchSlot(repo, acq.slot_id, wjId);
      return {
        acquired: acq,
        slotRecord: record,
        reusedRetained: Boolean(reuseSlot),
        effectiveIntentId: resolvedIntentId,
        effectiveIntentBranch: resolvedIntentBranch,
        supersededJobId,
      };
    });

    let finalSlot = slotRecord;
    if (acquired.needs_sync || reusedRetained) {
      try {
        const synced = await syncIgnored(repo, acquired.path, acquired.links ?? [], {
          targetRef: acquired.base, cwd: slotRecord.cwd, scope: slotRecord.scope, convPath: convEntry.path,
          inputPaths: ignoredInputs(args, slotRecord.cwd, repo, acquired.path, convEntry.path),
          copyPaths: slotRecord.copy_paths,
        });
        finalSlot = await withRepoLock(repo, () => {
          const cur = repoJobSlots(repo).find(s => s.slot_id === slotRecord.slot_id);
          if (!cur || cur.owner !== wjId || cur.status !== 'in_use') return slotRecord;
          return saveJobSlot({ ...cur, links: synced.links, copy_paths: synced.copyPaths });
        });
      } catch (error) {
        await releaseUnstartedSlot(slotRecord, { expectedOwner: wjId, confirmedNotStarted: true });
        throw error;
      }
    }

    const { args: nextArgs, cwd: nextCwd, originalTask: nextOriginalTask } =
      relocateArgsPaths(args, cwd, originalTask, convEntry.path, acquired.path);

    // 共享被忽略目录 + junction 逃逸检测（第 8 条）：在 syncIgnored 完成后基于槽位实际 links 与 realpath 核对。
    const allLockPaths = [...(nextArgs.scope ?? []), ...(nextArgs.writable_roots ?? [])];
    const sharedHits = await checkSharedIgnoredScope(repo, acquired.path, nextArgs.scope, finalSlot.links ?? [], {
      cwd: nextCwd,
      lockBase: convEntry.path,
      allPaths: allLockPaths,
    });
    const junctionEscapes = findJunctionEscapes(acquired.path, allLockPaths, {
      cwd: nextCwd,
      repo,
      links: finalSlot.links ?? [],
      lockBase: convEntry.path,
    });
    const sharedRoots = [...new Set([
      ...sharedHits.map(rel => path.join(repo, ...rel.split('/'))),
      ...junctionEscapes,
    ])];
    const lockAll = sharedHits.length > 0 || junctionEscapes.length > 0;

    const explicitTrustedRefs = Array.isArray(routing?.worktree_trusted_merge_refs) && routing.worktree_trusted_merge_refs.length
      ? routing.worktree_trusted_merge_refs
      : (reusedRetained && (explicitReuseTarget || parentIsPerJob) && (effectiveIntentBranch || convEntry.branch)
        ? [`refs/heads/${effectiveIntentBranch || convEntry.branch}`]
        : null);
    const nextRouting = {
      ...routing,
      worktree_path: acquired.path,
      worktree_branch: acquired.branch,
      worktree_repo: repo,
      worktree_conv_branch: convEntry.branch,
      ...(effectiveIntentBranch ? { worktree_intent_branch: effectiveIntentBranch } : {}),
      ...(effectiveIntentId ? { intent_id: effectiveIntentId } : {}),
      worktree_lock_base: convEntry.path,
      worktree_base: acquired.base,
      worktree_job_id: wjId,
      ...(explicitTrustedRefs ? { worktree_trusted_merge_refs: explicitTrustedRefs } : {}),
      ...(supersededJobId && !routing?.supersedes_job_id ? { supersedes_job_id: supersededJobId } : {}),
      ...(lockAll ? { worktree_lock_all: true, worktree_shared_ignored_roots: sharedRoots } : {}),
    };
    const targetBranchDesc = effectiveIntentBranch ? `目的分支 ${effectiveIntentBranch}` : `对话分支 ${convEntry.branch}`;
    const note = reusedRetained
      ? `本单原地复用保留的独立 worktree 槽位 ${acquired.path}（分支 ${acquired.branch}，${targetBranchDesc}）。`
      : `本单在独立 worktree 槽位 ${acquired.path}（分支 ${acquired.branch}，基线 ${acquired.base.slice(0, 8)}，${targetBranchDesc}）执行，完成后自动并回${effectiveIntentBranch ? '目的分支' : '对话分支'}。` +
        (lockAll ? `（scope 命中共享被忽略目录/junction，已与同对话写单串行。）` : '');
    return { args: nextArgs, cwd: nextCwd, originalTask: nextOriginalTask, routing: nextRouting, slot: finalSlot, worktreeLine: note };
  }

  async function bindJobSlot(slot, started) {
    if (!slot || !started?.job_id) return;
    await withRepoLock(slot.repo, () => {
      const cur = repoJobSlots(slot.repo).find(s => s.slot_id === slot.slot_id);
      if (!cur || cur.owner !== slot.owner || !['in_use', 'start_unconfirmed'].includes(cur.status)) return;
      saveJobSlot({ ...cur, job_id: started.job_id, retained_job_id: null, status: 'in_use' });
      clearActiveDispatchSlot(slot.repo, slot.slot_id, slot.owner);
    }).catch(() => {});
  }

  async function markSlotStartUnconfirmed(slot, { jobId = null, reason = 'start_unconfirmed' } = {}) {
    if (!slot) return;
    await withRepoLock(slot.repo, () => {
      const cur = repoJobSlots(slot.repo).find(s => s.slot_id === slot.slot_id);
      if (!cur || cur.owner !== slot.owner || !['in_use', 'start_unconfirmed'].includes(cur.status)) return;
      saveJobSlot({
        ...cur,
        job_id: jobId ?? cur.job_id ?? null,
        status: 'start_unconfirmed',
        retained_reason: reason,
      });
      clearActiveDispatchSlot(slot.repo, slot.slot_id, slot.owner);
    }).catch(() => {});
  }

  const IDLE_SLOT_RESET_FIELDS = {
    owner: null, previous_owner: null, worktree_job_id: null, job_id: null, retained_job_id: null, branch: null,
    worktree_head: null, worktree_preserved_untracked: null, worktree_delivery_paths: null,
    copy_paths: [],
    intent_id: null, intent_branch: null,
    auto_resolve: false, auto_resolve_kind: null,
    auto_resolve_source_job_id: null, auto_resolve_source_slot_id: null, auto_resolve_source_commit: null,
    retained_reason: '', retained_detail: null, conflict_files: [],
    first_unique_file: null, first_unique_file_size: null, first_unique_file_mtime_ms: null,
    first_unique_file_mtime_ns: null, broken_slot_repo_head: null,
    content_verified: false, content_verified_at: null, broken_slot_mtime_ms: null, verified_file_count: null,
  };

  function resolveSlotIntentTarget(slot, jobValue = null) {
    const slotBranch = typeof slot?.intent_branch === 'string' && slot.intent_branch.trim()
      ? slot.intent_branch.trim()
      : null;
    const routingBranch = jobValue?.context?.routing?.worktree_intent_branch;
    const topBranch = jobValue?.context?.worktree_intent_branch;
    const jobBranch = (typeof routingBranch === 'string' && routingBranch.trim())
      ? routingBranch.trim()
      : ((typeof topBranch === 'string' && topBranch.trim()) ? topBranch.trim() : null);
    if (slotBranch && jobBranch && slotBranch !== jobBranch) {
      return { conflict: true, slotBranch, jobBranch, intentBranch: null, intentId: null };
    }
    const intentBranch = slotBranch || jobBranch || null;
    const branchParts = intentBranch ? intentBranch.split('/') : [];
    const parsedFromBranch = branchParts.length >= 3 && branchParts[0] === 'intent'
      ? canonicalIntentId(branchParts[2])
      : null;
    const intentId = canonicalIntentId(
      slot?.intent_id ?? jobValue?.context?.routing?.intent_id ?? jobValue?.context?.intent_id,
    ) || parsedFromBranch || null;
    return { conflict: false, slotBranch, jobBranch, intentBranch, intentId };
  }

  async function mergeSlotToTarget(slot, jobValue = null, signal = undefined) {
    const target = resolveSlotIntentTarget(slot, jobValue);
    if (target.conflict) {
      return {
        status: 'merge_error',
        reason: 'intent_branch_conflict',
        message: `槽位记录的目的分支（${target.slotBranch}）与任务路由的目的分支（${target.jobBranch}）冲突，拒绝猜测并已保留槽位。`,
      };
    }
    if (!target.intentBranch && target.intentId) {
      return {
        status: 'merge_error',
        reason: 'missing_intent_branch',
        message: `槽位或任务记录了目的 ${target.intentId}，但缺少目的分支（intent_branch），拒绝并回对话分支 ${slot.conv_branch || 'conv'}，已保留槽位。`,
      };
    }
    const expectedCommit = jobValue ? (jobValue.worktree_commit || null) : (slot.commit || null);
    if (target.intentBranch) {
      const jobId = jobValue?.job_id ?? slot.job_id;
      const jobBase = slot.base || jobValue?.context?.routing?.worktree_base || jobValue?.context?.worktree_base || null;
      const routing = jobValue?.context?.routing ?? jobValue?.context ?? {};
      const readMeta = (key) => {
        const fromRouting = typeof routing[key] === 'string' && routing[key].trim() ? routing[key].trim() : null;
        if (fromRouting) return fromRouting;
        return typeof slot[key] === 'string' && slot[key].trim() ? slot[key].trim() : null;
      };
      const isArSlot = Boolean(
        routing.auto_resolve === true ||
        slot.auto_resolve === true ||
        readMeta('auto_resolve_kind') ||
        readMeta('auto_resolve_source_job_id') ||
        readMeta('auto_resolve_source_slot_id') ||
        readMeta('auto_resolve_source_commit'),
      );
      const arKind = readMeta('auto_resolve_kind');
      const sourceCommit = readMeta('auto_resolve_source_commit');
      const sourceJobId = readMeta('auto_resolve_source_job_id');
      const sourceSlotId = readMeta('auto_resolve_source_slot_id');
      // 对 job_to_intent 或未知类型的自动解冲突槽位，若 routing 与槽位均拿不到源单归属元数据，fail-closed 暂不合并，防源单提交被错记。
      if (isArSlot && arKind !== 'intent_to_main' && (!sourceJobId || !sourceCommit)) {
        return {
          status: 'blocked',
          reason: 'missing_auto_resolve_source',
          message: '自动解冲突槽位缺少源冲突任务归属元数据（auto_resolve_source_job_id / auto_resolve_source_commit），已 fail-closed 暂不合并。',
          effective_intent_branch: target.intentBranch,
          effective_intent_id: target.intentId,
        };
      }
      const res = await mergeJobToIntent({
        repo: slot.repo,
        intentBranch: target.intentBranch,
        baseBranch: baseBranchForSlot(slot),
        convPath: slot.conv_path,
        jobPath: slot.path,
        jobBranch: slot.branch,
        jobId,
        jobBase,
        sourceCommit,
        expectedCommit,
        requireExpectedCommit: true,
        jobLinks: slot.links ?? [],
        ...slotMergeDeletionOpts(slot, jobValue),
      });
      if (res?.status === 'merged') {
        const slotSessionId = resolveSlotSessionId(slot) || jobValue?.context?.owner || null;
        if (sourceJobId && Array.isArray(res.source_merged_commits) && res.source_merged_commits.length) {
          recordIntentCommits(slot.repo, res.source_merged_commits, {
            job_id: sourceJobId,
            intent_id: target.intentId,
            intent_branch: target.intentBranch,
            session_id: slotSessionId,
          });
        }
        if (Array.isArray(res.merged_commits) && res.merged_commits.length && jobId) {
          recordIntentCommits(slot.repo, res.merged_commits, {
            job_id: jobId,
            intent_id: target.intentId,
            intent_branch: target.intentBranch,
            session_id: slotSessionId,
          });
        }
      }
      return {
        ...res,
        effective_intent_branch: target.intentBranch,
        effective_intent_id: target.intentId,
        ...(isArSlot ? {
          auto_resolve: true,
          auto_resolve_kind: arKind,
          auto_resolve_source_job_id: sourceJobId,
          auto_resolve_source_slot_id: sourceSlotId,
          auto_resolve_source_commit: sourceCommit,
        } : {}),
      };
    }
    return mergeJobToConv({
      repo: slot.repo,
      convPath: slot.conv_path,
      convBranch: slot.conv_branch,
      jobPath: slot.path,
      jobBranch: slot.branch,
      jobId: jobValue?.job_id ?? slot.job_id,
      jobBase: slot.base,
      expectedCommit,
      requireExpectedCommit: true,
      jobLinks: slot.links ?? [],
      ...slotMergeDeletionOpts(slot, jobValue),
      hasActiveConvWriter: () => hasRunningConvWriter(slot.conv_path, jobValue?.job_id ?? slot.job_id, signal),
    });
  }

  function recycleSlotWorktree(slot, extra = {}) {
    return recycleJobWorktree({
      repo: slot.repo,
      slotPath: slot.path,
      convPath: slot.conv_path,
      convBranch: slot.conv_branch,
      targetBranch: slot.intent_branch || slot.conv_branch,
      jobBranch: slot.branch,
      baseBranch: baseBranchForSlot(slot),
      links: slot.links ?? [],
      scope: slot.scope ?? [],
      cwd: slot.cwd || slot.path,
      deliveryPaths: slot.worktree_delivery_paths ?? [],
      preservedUntracked: slot.worktree_preserved_untracked ?? [],
      copyPaths: slot.copy_paths ?? [],
      expectedCommit: slot.worktree_head || (slot.branch && slot.commit) || undefined,
      isRunning: false,
      ownerStateDir: stateDirectory ?? '',
      ...extra,
    });
  }

  async function releaseUnstartedSlot(slot, { expectedOwner = slot?.owner, confirmedNotStarted = false, confirmedTerminal = null } = {}) {
    if (!slot || !expectedOwner) return;
    // 回收前必须有明确依据确认进程已结束或根本未启动；否则一律保持占用标 start_unconfirmed。
    const terminalOk = Boolean(
      confirmedNotStarted ||
      (confirmedTerminal && !isStartOutcomeUnknown(confirmedTerminal) && ['completed', 'failed', 'cancelled'].includes(confirmedTerminal.status)),
    );
    if (!terminalOk) {
      await markSlotStartUnconfirmed(slot, { jobId: confirmedTerminal?.job_id ?? slot.job_id ?? null, reason: 'unconfirmed_release' });
      return;
    }
    await withRepoLock(slot.repo, async () => {
      const cur = repoJobSlots(slot.repo).find(s => s.slot_id === slot.slot_id);
      if (!cur || cur.owner !== expectedOwner || !['in_use', 'start_unconfirmed'].includes(cur.status)) return;
      const activeVerifications = Array.isArray(cur.verify_job_ids) ? cur.verify_job_ids : [];
      const recycled = await recycleSlotWorktree(cur, { activeVerifications }).catch(error => ({ status: 'retained', reason: error.message }));
      if (recycled.status === 'idle') {
        saveJobSlot({ ...cur, status: 'idle', ...IDLE_SLOT_RESET_FIELDS, verify_job_ids: activeVerifications });
      } else if (recycled.reason === 'verifying') {
        saveJobSlot({ ...cur, status: 'verifying', retained_reason: '', retained_detail: null, verify_job_ids: activeVerifications });
      } else {
        const restoredJobId = cur.job_id
          || (typeof cur.retained_job_id === 'string' && cur.retained_job_id.trim() ? cur.retained_job_id.trim() : null)
          || ((confirmedNotStarted && !cur.job_id && typeof cur.last_job_id === 'string' && cur.last_job_id.trim())
            ? cur.last_job_id.trim() : null);
        saveJobSlot({
          ...cur,
          ...(restoredJobId ? { job_id: restoredJobId, retained_job_id: cur.job_id ? null : restoredJobId } : {}),
          status: 'retained',
          retained_reason: recycled.reason || 'start_failed',
          conflict_files: recycled.files ?? [],
          retained_detail: retainedDetailFrom(recycled),
          verify_job_ids: activeVerifications,
        });
      }
      clearActiveDispatchSlot(slot.repo, slot.slot_id, expectedOwner);
    }).catch(() => {});
  }

  async function shrinkIdlePool(repo) {
    const idle = repoJobSlots(repo)
      .filter(s => s.status === 'idle' && !s.owner && (!Array.isArray(s.verify_job_ids) || !s.verify_job_ids.length))
      .sort((a, b) => (Date.parse(a.updated_at || 0) || 0) - (Date.parse(b.updated_at || 0) || 0));
    const maxPool = cfg.worktree.maxJobPool ?? 6;
    if (idle.length <= maxPool) return;
    const now = Date.now();
    let excess = idle.length - maxPool;
    for (const slot of idle) {
      if (disposed || excess <= 0) break;
      if (now - (Date.parse(slot.updated_at || 0) || 0) < IDLE_SHRINK_AGE_MS) continue;
      const cur = repoJobSlots(repo).find(s => s.slot_id === slot.slot_id);
      if (!cur || cur.status !== 'idle' || cur.owner || (Array.isArray(cur.verify_job_ids) && cur.verify_job_ids.length)) continue;
      const own = checkSlotOwnership({
        slotPath: cur.path,
        slot: cur,
        stateDir: stateDirectory ?? '',
        inRegistry: true,
        fsOps: currentRawFs(),
      });
      if (!own.allowed) {
        ctx.logger?.warn?.(`[codex-conductor] shrinkIdlePool 跳过槽位 ${cur.slot_id}（${cur.path}）：${formatOwnershipBlock(own)}，不删除磁盘目录。`);
        if (own.reason === 'foreign_marker') deleteJobSlotRecord(cur.repo, cur.slot_id);
        continue;
      }
      const removed = await recycleSlotWorktree(cur, {
        activeVerifications: cur.verify_job_ids ?? [],
        remove: true,
        _logger: ctx.logger,
      }).catch(error => ({ status: 'retained', reason: 'remove_failed', message: error?.message || String(error) }));
      if (removed.status === 'removed') {
        deleteJobSlotRecord(cur.repo, cur.slot_id);
        excess--;
      } else if (isDotGitConfirmedMissing(cur.path, currentRawFs())) {
        ctx.logger?.warn?.(`[codex-conductor] shrinkIdlePool 移除槽位 ${cur.slot_id}（${cur.path}）中途失败且 .git 已缺失（${removed.reason || 'remove_failed'}）：${removed.message || '未知错误'}`);
        saveJobSlot({
          ...cur,
          status: 'retained',
          retained_reason: removed.reason || 'remove_failed',
          retained_detail: removed.message || '',
          conflict_files: Array.isArray(removed.files) ? removed.files : (cur.conflict_files ?? []),
          first_unique_file: removed.first_unique_file ?? null,
          first_unique_file_size: Number.isFinite(removed.first_unique_file_size) ? removed.first_unique_file_size : null,
          first_unique_file_mtime_ms: Number.isFinite(removed.first_unique_file_mtime_ms) ? removed.first_unique_file_mtime_ms : null,
          first_unique_file_mtime_ns: removed.first_unique_file_mtime_ns ?? null,
          broken_slot_repo_head: removed.broken_slot_repo_head ?? null,
          content_verified: removed.content_verified === true,
          content_verified_at: removed.content_verified_at ?? null,
          broken_slot_mtime_ms: Number.isFinite(removed.broken_slot_mtime_ms) ? removed.broken_slot_mtime_ms : null,
          verified_file_count: Number.isFinite(removed.verified_file_count) ? removed.verified_file_count : null,
        });
      }
    }
  }

  async function recycleAutoResolveSourceSlot(repo, effectiveIntentBranch, sourceSlotId, sourceCommit) {
    if (!repo || !effectiveIntentBranch || !sourceSlotId) return false;
    const srcSlot = repoJobSlots(repo).find(s => s.slot_id === sourceSlotId && s.status === 'conflict');
    if (!srcSlot || (srcSlot.intent_branch && srcSlot.intent_branch !== effectiveIntentBranch)) return false;
    const srcOwn = checkSlotOwnership({
      slotPath: srcSlot.path,
      slot: srcSlot,
      stateDir: stateDirectory ?? '',
      inRegistry: true,
      fsOps: currentRawFs(),
    });
    if (!srcOwn.allowed) {
      ctx.logger?.warn?.(`[codex-conductor] recycleAutoResolveSourceSlot 跳过槽位 ${srcSlot.slot_id}（${srcSlot.path}）：${formatOwnershipBlock(srcOwn)}，不回收。`);
      return false;
    }
    const checkSha = sourceCommit || srcSlot.commit || srcSlot.branch;
    const anc = checkSha
      ? await gitRun(repo, ['merge-base', '--is-ancestor', checkSha, `refs/heads/${effectiveIntentBranch}`]).catch(() => ({ code: 1 }))
      : { code: 1 };
    if (anc.code !== 0) return false;
    if (srcSlot.path && rawExistsSync(srcSlot.path)) {
      const mh = await gitRun(srcSlot.path, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD']).catch(() => ({ code: 1 }));
      if (mh.code === 0) {
        await gitRun(srcSlot.path, ['merge', '--abort']).catch(() => {});
      }
    }
    const srcActiveVer = Array.isArray(srcSlot.verify_job_ids) ? srcSlot.verify_job_ids : [];
    const srcRecycled = await recycleSlotWorktree(srcSlot, {
      keepCommit: srcSlot.commit || checkSha,
      activeVerifications: srcActiveVer,
      targetBranch: effectiveIntentBranch,
    }).catch(error => ({ status: 'retained', reason: error.message }));
    saveJobSlot({
      ...srcSlot,
      merge_status: 'merged',
      verify_job_ids: srcActiveVer,
      status: srcRecycled.status === 'idle' ? 'idle' : (srcRecycled.reason === 'verifying' ? 'verifying' : 'retained'),
      ...(srcRecycled.status === 'idle'
        ? { ...IDLE_SLOT_RESET_FIELDS, last_job_id: srcSlot.job_id }
        : { retained_reason: srcRecycled.reason || 'recycle_blocked', conflict_files: srcRecycled.files ?? [], retained_detail: retainedDetailFrom(srcRecycled) }),
    });
    return true;
  }

  async function triggerSourceJobAutoVerify(sourceJobId, exec = undefined) {
    if (!sourceJobId || disposed || cfg.autoVerify.mode === 'off') return null;
    const srcJob = await conductor.waitJob(sourceJobId, 0, exec?.signal).catch(() => null);
    if (!srcJob || unknownState(srcJob)) return null;
    if ((srcJob.execution_status ?? srcJob.status) !== 'completed') return null;
    if (srcJob.verification_status !== 'unreviewed') return null;
    if (srcJob.worktree_commit_error || srcJob.needs_manual_review) return null;
    const autoRes = await withAutoVerification(withReport(srcJob), exec).catch(error => {
      autoVerifyWarning(error);
      return null;
    });
    if (!autoRes?.auto_verify) return null;
    const receipt = await autoVerifications.get(sourceJobId).catch(() => null);
    const line = receipt?.line
      || (autoRes.auto_verify?.job_id
        ? `源单 ${sourceJobId} 已并入目的分支，插件已按 autoVerify 策略自动补派独立核验 ${autoRes.auto_verify.job_id}。`
        : (autoRes.auto_verify?.risk_tier_skipped
          ? `源单 ${sourceJobId} 已并入目的分支（风险分级跳过核验：${autoRes.auto_verify.skipped}），可直接用 codex_review ${sourceJobId} 结案。`
          : undefined));
    return { job_id: sourceJobId, auto_verify: autoRes.auto_verify, line };
  }

  async function retryBlockedMerges(repo, convBranch, targetIntentBranch = null) {
    const blocked = repoJobSlots(repo).filter(s =>
      s.status === 'merge_blocked' && (
        (!convBranch && !targetIntentBranch) ||
        (targetIntentBranch && s.intent_branch === targetIntentBranch) ||
        (convBranch && s.conv_branch === convBranch && (!targetIntentBranch || !s.intent_branch))
      ));
    const sourceJobsToVerify = [];
    for (const slot of blocked) {
      const cur = repoJobSlots(repo).find(s => s.slot_id === slot.slot_id);
      if (!cur || cur.status !== 'merge_blocked' || cur.owner !== slot.owner) continue;
      const merged = await mergeSlotToTarget(cur).catch(() => null);
      if (!merged) continue;
      if (merged.status === 'conflict') {
        saveJobSlot({
          ...cur, status: 'conflict', retained_reason: 'conflict',
          conflict_files: merged.files ?? [], retained_detail: retainedDetailFrom(merged), merge_status: 'conflict',
        });
        continue;
      }
      if (merged.status === 'blocked') {
        saveJobSlot({
          ...cur, status: 'merge_blocked', retained_reason: merged.reason || 'blocked',
          conflict_files: merged.files ?? [], retained_detail: retainedDetailFrom(merged), merge_status: 'blocked',
        });
        continue;
      }
      if (!['merged', 'nothing'].includes(merged.status)) continue;
      const latest = repoJobSlots(repo).find(s => s.slot_id === cur.slot_id);
      if (!latest || latest.owner !== cur.owner || latest.status !== 'merge_blocked') continue;
      const effectiveIntentBranch = merged.effective_intent_branch || latest.intent_branch || null;
      const sourceSlotId = merged.auto_resolve_source_slot_id || latest.auto_resolve_source_slot_id || null;
      const sourceCommit = merged.auto_resolve_source_commit || latest.auto_resolve_source_commit || null;
      const sourceJobId = merged.auto_resolve_source_job_id || latest.auto_resolve_source_job_id || null;
      const isAr = Boolean(merged.auto_resolve || latest.auto_resolve || sourceSlotId || sourceJobId);
      const activeVerifications = Array.isArray(latest.verify_job_ids) ? latest.verify_job_ids : [];
      const recycled = await recycleSlotWorktree(latest, {
        keepCommit: latest.commit || merged.commit,
        activeVerifications,
        ...(effectiveIntentBranch ? { targetBranch: effectiveIntentBranch } : {}),
      }).catch(error => ({ status: 'retained', reason: error.message }));
      saveJobSlot({
        ...latest,
        merge_status: merged.status,
        commit: latest.commit || merged.commit || null,
        verify_job_ids: activeVerifications,
        status: recycled.status === 'idle' ? 'idle' : (recycled.reason === 'verifying' ? 'verifying' : 'retained'),
        ...(recycled.status === 'idle'
          ? { ...IDLE_SLOT_RESET_FIELDS, last_job_id: latest.job_id }
          : { retained_reason: recycled.reason || 'recycle_blocked', conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled) }),
      });
      if (isAr && effectiveIntentBranch && sourceSlotId) {
        await recycleAutoResolveSourceSlot(repo, effectiveIntentBranch, sourceSlotId, sourceCommit);
      }
      if (isAr && effectiveIntentBranch && sourceJobId) {
        sourceJobsToVerify.push(sourceJobId);
      }
    }
    return sourceJobsToVerify;
  }

  // 任务终态幂等结算：严格按归属令牌 owner + status 核对，绝不按路径猜测或把 job_id===null 当成归属自己。
  async function settleJobWorktree(value, exec, { fromReconcile = false, deliveredInReceipt = false } = {}) {
    if (!jobWorktreesFile || !value?.job_id) return undefined;
    if (!['completed', 'failed', 'cancelled'].includes(value.status) || isStartOutcomeUnknown(value)) return undefined;
    const jobId = value.job_id;
    const pending = settlingJobWorktrees.get(jobId);
    if (pending) return pending;

    let settledRepo = null;
    const run = (async () => {
      // 1. 核验单结束：进锁重读槽位，核对 verify_job_ids 包含 jobId 后解除占用并尝试安全回池。
      if (value.context?.verification_of) {
        const vSlot = findSlotByVerifyJob(jobId);
        if (!vSlot) return undefined;
        settledRepo = vSlot.repo;
        await withRepoLock(vSlot.repo, async () => {
          const cur = repoJobSlots(vSlot.repo).find(s => s.slot_id === vSlot.slot_id);
          if (!cur || !Array.isArray(cur.verify_job_ids) || !cur.verify_job_ids.includes(jobId)) return;
          const remaining = cur.verify_job_ids.filter(id => id !== jobId);
          if (remaining.length || cur.status !== 'verifying') {
            saveJobSlot({ ...cur, verify_job_ids: remaining });
            return;
          }
          const recycled = await recycleSlotWorktree(cur, { keepCommit: cur.commit, activeVerifications: remaining })
            .catch(error => ({ status: 'retained', reason: error.message }));
          if (recycled.status === 'idle') {
            saveJobSlot({
              ...cur, verify_job_ids: [], status: 'idle', ...IDLE_SLOT_RESET_FIELDS,
            });
          } else {
            saveJobSlot({
              ...cur, verify_job_ids: [], status: 'retained', retained_reason: recycled.reason || 'recycle_blocked',
              conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled),
            });
          }
          await shrinkIdlePool(cur.repo);
        });
        return undefined;
      }

      // 2. 写单结束：仅按唯一归属令牌 worktree_job_id（或已绑定的 job_id）定位，严禁按路径或 job_id===null 猜测。
      const routing = value.context?.routing ?? {};
      const wjId = routing.worktree_job_id || value.context?.worktree_job_id || null;
      const slot = wjId
        ? findSlotByOwner(wjId, routing.worktree_repo ?? null)
        : findSlotByJob(jobId, routing.worktree_repo ?? null);
      if (!slot) {
        // 旧模式 conv_wt 写单结束时，顺带重试同仓库对话分支上被 conv_writer_running 阻塞的 per-job 并回（第 9 条）。
        const legacyRepo = routing.worktree_repo || value.context?.worktree_repo;
        const legacyBranch = routing.worktree_branch || value.context?.worktree_branch;
        if (legacyRepo) settledRepo = legacyRepo;
        if (legacyRepo && !wjId && value.context?.owner && value.status === 'completed' &&
            !value.worktree_commit_error && !value.needs_manual_review && value.worktree_delivery_paths?.length) {
          await withRepoLock(legacyRepo, () => {
            const found = findWorktree(value.context.owner, legacyRepo);
            if (!found || found.entry.branch !== legacyBranch || found.entry.status !== 'open') return;
            const paths = new Set([...(found.entry.delivery_paths ?? []), ...value.worktree_delivery_paths]);
            saveWorktree(found.key, { ...found.entry, delivery_paths: [...paths] });
          });
        }
        if (legacyRepo && !wjId && repoJobSlots(legacyRepo).some(s => s.status === 'merge_blocked')) {
          const toVerify = await withRepoLock(legacyRepo, () => retryBlockedMerges(legacyRepo, legacyBranch)).catch(() => []);
          for (const srcJobId of toVerify ?? []) {
            await triggerSourceJobAutoVerify(srcJobId, exec).catch(() => {});
          }
        }
        return undefined;
      }
      settledRepo = slot.repo;

      return await withRepoLock(slot.repo, async () => {
        const cur = repoJobSlots(slot.repo).find(s => s.slot_id === slot.slot_id);
        if (!cur) return undefined;
        // 进锁复核归属令牌与状态：不符立即跳过。
        if (wjId) {
          if (cur.owner !== wjId) return undefined;
        } else {
          if (!cur.job_id || cur.job_id !== jobId) return undefined;
        }
        if (cur.job_id && cur.job_id !== jobId) return undefined;
        Object.assign(cur, deliveryEvidence(value));
        const resolvedTarget = resolveSlotIntentTarget(cur, value);
        const effectiveIntentBranch = resolvedTarget.conflict ? cur.intent_branch : resolvedTarget.intentBranch;
        const effectiveIntentId = resolvedTarget.conflict ? cur.intent_id : resolvedTarget.intentId;
        const targetBranchLabel = effectiveIntentBranch ? `目的分支 ${effectiveIntentBranch}` : `对话分支 ${cur.conv_branch}`;
        const intentArgHint = effectiveIntentId ? `, intent_id: ${JSON.stringify(effectiveIntentId)}` : '';
        // 幂等回执：若本单已在后台对账/此前结算中进入 conflict / merge_error / commit_error，再次查询时仍返回完整指引并跳过 autoVerify。
        if (cur.status === 'conflict') {
          const fileList = (cur.conflict_files ?? []).join('、') || '（见 git status）';
          const activeAr = effectiveIntentId && cur.conv_branch
            ? autoResolveStore.findActiveForIntent(cur.repo, cur.conv_branch, effectiveIntentId)
            : null;
          if (activeAr?.active_job_id) {
            return {
              skipAutoVerify: true,
              line: `任务 ${jobId} 并回${targetBranchLabel}发生冲突（冲突文件：${fileList}）。目的 ${effectiveIntentId} 已有第 ${activeAr.active_attempt || activeAr.attempts} 次自动解冲突写单 ${activeAr.active_job_id} 正在处理，核验通过后会自动继续。`,
            };
          }
          const arEntry = effectiveIntentId && cur.conv_branch
            ? autoResolveStore.get(cur.repo, cur.conv_branch, effectiveIntentId)
            : null;
          const contraRec = Object.values(arEntry?.conflicts ?? {}).find((r) =>
            r && typeof r === 'object' && r.kind === 'job_to_intent' && r.status === 'contradictory' &&
            matchesJobToIntentConflictSlot(r, cur, jobId));
          if (contraRec) {
            const detailPart = contraRec.last_failure ? `（详情：${contraRec.last_failure}）` : '';
            return {
              skipAutoVerify: true,
              line: cfg.ownerDecisions === 'planner'
                ? `任务 ${jobId} 的两张单要求互相矛盾${detailPart}，请规划端调用 codex_intent(action="decide", intent_id="${effectiveIntentId}", decision="选择", reason="理由") 后重试。`
                : `任务 ${jobId} 并回${targetBranchLabel}发生冲突（冲突文件：${fileList}）。同一目的 ${effectiveIntentId} 里的两张任务单对同一处的要求互相矛盾${detailPart}，目的 ${effectiveIntentId} 已转为“等你”（waiting_user），等待用户决定怎么合。原冲突现场已完整保留在独立 worktree ${cur.path}（分支 ${cur.branch}），请先向用户说明两张单的矛盾点，待用户回复后用 codex_intent(action="append") 补充原话再继续合并。`,
            };
          }
          return {
            skipAutoVerify: true,
            line: `任务 ${jobId} 并回${targetBranchLabel}发生冲突（冲突文件：${fileList}）。对话工作区 ${cur.conv_path} 与原仓库均未修改，提交（${(value.worktree_commit || cur.commit || '已提交').slice(0, 8)}）与冲突现场已完整保留在独立 worktree ${cur.path}（分支 ${cur.branch}）${cur.intent_id ? `，目的 ${cur.intent_id} 已标为合并冲突（受阻）` : ''}。` +
              `下一步：① 为${cur.intent_id ? `目的 ${cur.intent_id} ` : ''}派一单解冲突写单 codex_run（write: true${intentArgHint}, cwd: ${JSON.stringify(cur.path)}, scope: ${JSON.stringify(cur.conflict_files ?? [])}）或直接对 ${jobId} 调 codex_continue（resolution 写明解决冲突、保留双方意图并清除冲突标记），完成后会自动重新并回 ${cur.intent_branch || cur.conv_branch}；② 若决定放弃本单改动，必须征得用户明确同意，插件绝不自动删弃。`,
          };
        }
        if (cur.status === 'merge_error') {
          return {
            skipAutoVerify: true,
            line: `任务 ${jobId} 并回${targetBranchLabel}出错。工作区 ${cur.path}（分支 ${cur.branch}）已完整保留，未丢改动；请用 codex_worktree action=status 排查。`,
          };
        }
        const formatRetainedDirtyGuidance = ({ reason, count, files, ahead }) => {
          const list = Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f.trim()) : [];
          const realCount = Number.isFinite(count) && count > list.length ? count : list.length;
          const samples = list.slice(0, 3);
          const samplePart = samples.length
            ? `（前 ${samples.length} 个样本：${samples.join('、')}${realCount > samples.length ? ` 等 ${realCount} 个` : ''}）`
            : '';
          const blockTarget = effectiveIntentId ? `目的 ${effectiveIntentId}` : targetBranchLabel;
          const retainedSummary = reason === 'unmerged'
            ? `因 unmerged 保留了未并回的提交现场${Number.isFinite(ahead) && ahead > 0 ? `（领先 ${ahead} 个提交）` : ''}`
            : (reason === 'dirty' || !reason)
              ? `因 dirty 保留了 ${realCount} 个未提交改动${samplePart}`
              : `因 ${reason} 保留了工作区现场${realCount > 0 ? `（含 ${realCount} 个改动${samples.length ? `，前 ${samples.length} 个样本：${samples.join('、')}` : ''}）` : ''}`;
          return `任务 ${jobId} 未完成，但独立槽位 ${cur.path}（分支 ${cur.branch || '当前分支'}）${retainedSummary}，插件绝不自动删除或重置；不处理将阻塞${blockTarget}合并回主线。` +
            `下一步：直接派一张写单原地复用该槽位收尾 codex_run(write: true${intentArgHint}, cwd: ${JSON.stringify(cur.path)}, ...)，在任务书中明确要求保留有价值产物并恢复误删的已跟踪文件；完成并核验通过后会自动解除阻塞并回收槽位。`;
        };
        const fileSummary = (detail, repeat) => {
          const files = detail?.files ?? [];
          const count = detail?.count ?? files.length;
          const sample = !repeat && files.length ? `（${files.slice(0, 3).join('、')}${count > 3 ? '等' : ''}）` : '';
          return count ? `，涉及 ${count} 个文件${sample}` : '';
        };
        const commitErrorLine = (reason, detail, repeat) => {
          const error = reason === 'commit_error' ? value.worktree_commit_error || detail?.message : reason + fileSummary(detail, repeat);
          return `任务 ${jobId} 在独立 worktree（${cur.path}）提交失败${error ? `：${error}` : ''}。槽位已保留，未并回 ${cur.intent_branch || cur.conv_branch}。`;
        };
        if (cur.status === 'retained' && ['commit_error', 'unexpected_changes', 'unexpected_deletions'].includes(cur.retained_reason)) {
          return {
            skipAutoVerify: true,
            line: commitErrorLine(cur.retained_reason, cur.retained_detail, true),
          };
        }
        if (cur.status === 'retained' && ['failed', 'cancelled'].includes(value.status) &&
            cur.retained_reason && cur.retained_reason !== 'ignored_clash') {
          const detailFiles = Array.isArray(cur.conflict_files) && cur.conflict_files.length
            ? cur.conflict_files
            : (Array.isArray(cur.retained_detail?.files) ? cur.retained_detail.files : []);
          const detailCount = Number.isFinite(cur.retained_detail?.count) ? cur.retained_detail.count : detailFiles.length;
          return {
            skipAutoVerify: true,
            line: formatRetainedDirtyGuidance({
              reason: cur.retained_reason,
              count: detailCount,
              files: detailFiles,
              ahead: cur.retained_detail?.ahead,
            }),
          };
        }
        if (!['in_use', 'start_unconfirmed', 'merge_blocked'].includes(cur.status)) return undefined;

        if (value.status === 'completed') {
          if (value.worktree_commit_error) {
            const deletions = Array.isArray(value.unexpected_deletions) ? value.unexpected_deletions : [];
            const changes = value.manual_review_reason === 'unexpected_changes' && Array.isArray(value.unexpected_changes);
            const reason = changes ? 'unexpected_changes' : deletions.length ? 'unexpected_deletions' : 'commit_error';
            const files = changes ? value.unexpected_changes : deletions;
            const detail = retainedDetailFrom({ files, count: changes ? value.unexpected_changes_total : files.length, message: value.worktree_commit_error });
            saveJobSlot({
              ...cur, job_id: jobId, status: 'retained', retained_reason: reason,
              conflict_files: files, retained_detail: detail,
            });
            return {
              skipAutoVerify: true,
              ...(isAutoResolveJob(value) ? { autoResolveFailure: `自动提交失败：${value.worktree_commit_error}` } : {}),
              line: commitErrorLine(reason, detail, false),
            };
          }
          if (isAutoResolveJob(value) && !hasValidAutoResolveReport(value)) {
            const activeVerifications = Array.isArray(cur.verify_job_ids) ? cur.verify_job_ids : [];
            const recycled = await recycleSlotWorktree(cur, { activeVerifications, discardAutoResolve: true })
              .catch(error => ({ status: 'retained', reason: error.message }));
            if (recycled.status === 'idle') {
              saveJobSlot({
                ...cur, status: 'idle', ...IDLE_SLOT_RESET_FIELDS,
                last_job_id: jobId, verify_job_ids: activeVerifications,
              });
            } else if (recycled.reason === 'verifying') {
              saveJobSlot({ ...cur, job_id: jobId, status: 'verifying', retained_reason: '', retained_detail: null, verify_job_ids: activeVerifications });
            } else {
              const retainedReason = recycled.reason || 'dirty';
              const retainedFiles = Array.isArray(recycled.files) ? recycled.files : [];
              saveJobSlot({
                ...cur, job_id: jobId, status: 'retained', retained_reason: retainedReason,
                conflict_files: retainedFiles, retained_detail: retainedDetailFrom(recycled), verify_job_ids: activeVerifications,
              });
            }
            return {
              skipAutoVerify: true,
              autoResolveFailure: '解冲突写单未返回合法结构化报告（schema_invalid 或报告缺失），已放弃本单槽位改动且未并入目的分支',
              line: `自动解冲突写单 ${jobId} 未返回合法结构化报告（report_status=${value.report_status || 'invalid'}），未并入 ${cur.intent_branch || cur.conv_branch}。`,
            };
          }
          const arContradiction = isAutoResolveJob(value) ? detectAutoResolveContradiction(value) : null;
          if (arContradiction) {
            const activeVerifications = Array.isArray(cur.verify_job_ids) ? cur.verify_job_ids : [];
            const recycled = await recycleSlotWorktree(cur, { activeVerifications, discardAutoResolve: true })
              .catch(error => ({ status: 'retained', reason: error.message }));
            if (recycled.status === 'idle') {
              saveJobSlot({
                ...cur, status: 'idle', ...IDLE_SLOT_RESET_FIELDS,
                last_job_id: jobId, verify_job_ids: activeVerifications,
              });
            } else if (recycled.reason === 'verifying') {
              saveJobSlot({ ...cur, job_id: jobId, status: 'verifying', retained_reason: '', retained_detail: null, verify_job_ids: activeVerifications });
            } else {
              const retainedReason = recycled.reason || 'dirty';
              const retainedFiles = Array.isArray(recycled.files) ? recycled.files : [];
              saveJobSlot({
                ...cur, job_id: jobId, status: 'retained', retained_reason: retainedReason,
                conflict_files: retainedFiles, retained_detail: retainedDetailFrom(recycled), verify_job_ids: activeVerifications,
              });
            }
            const contraLabel = contradictionLabelFor(arContradiction.reason);
            return {
              skipAutoVerify: true,
              autoResolveFailure: arContradiction.detail
                ? `${contraLabel}：${arContradiction.detail}`
                : contraLabel,
              autoResolveContradiction: arContradiction,
            };
          }
          const merged = await mergeSlotToTarget(cur, value).catch(error => ({ status: 'merge_error', message: error.message }));

          if (merged.status === 'merged' || merged.status === 'nothing') {
            const commit = value.worktree_commit || merged.commit || cur.commit;
            const activeVerifications = Array.isArray(cur.verify_job_ids) ? cur.verify_job_ids : [];
            const recycled = await recycleSlotWorktree(cur, {
              keepCommit: commit,
              activeVerifications,
              ...(effectiveIntentBranch ? { targetBranch: effectiveIntentBranch } : {}),
            }).catch(error => ({ status: 'retained', reason: error.message }));
            saveJobSlot({
              ...cur,
              ...(effectiveIntentId && !cur.intent_id ? { intent_id: effectiveIntentId } : {}),
              ...(effectiveIntentBranch && !cur.intent_branch ? { intent_branch: effectiveIntentBranch } : {}),
              commit,
              merge_status: merged.status,
              conflict_files: recycled.status === 'idle' ? [] : (recycled.files ?? []),
              retained_detail: recycled.status === 'idle' ? null : retainedDetailFrom(recycled),
              verify_job_ids: activeVerifications,
              status: recycled.status === 'idle' ? 'idle' : (recycled.reason === 'verifying' ? 'verifying' : 'retained'),
              ...(recycled.status === 'idle'
                ? { ...IDLE_SLOT_RESET_FIELDS, last_job_id: jobId }
                : { job_id: jobId, retained_reason: recycled.reason || 'recycle_blocked' }),
            });
            // 若本单是 job_to_intent 自动解冲突单且已成功并入目的分支，核验原冲突提交已成为目的分支祖先后再安全中止残留冲突标记并回收原冲突槽位。
            const sourceSlotId = merged.auto_resolve_source_slot_id || routing.auto_resolve_source_slot_id || value.context?.auto_resolve_source_slot_id || cur.auto_resolve_source_slot_id || null;
            const sourceCommit = merged.auto_resolve_source_commit || routing.auto_resolve_source_commit || value.context?.auto_resolve_source_commit || cur.auto_resolve_source_commit || null;
            const sourceJobId = merged.auto_resolve_source_job_id || routing.auto_resolve_source_job_id || value.context?.auto_resolve_source_job_id || cur.auto_resolve_source_job_id || null;
            const isAr = isAutoResolveJob(value) || cur.auto_resolve === true;
            const sourceJobsToVerify = [];
            if (isAr && effectiveIntentBranch && sourceSlotId) {
              await recycleAutoResolveSourceSlot(cur.repo, effectiveIntentBranch, sourceSlotId, sourceCommit);
            }
            if (isAr && effectiveIntentBranch && sourceJobId) {
              sourceJobsToVerify.push(sourceJobId);
            }
            const retriedSources = await retryBlockedMerges(cur.repo, cur.conv_branch, effectiveIntentBranch || null);
            for (const sid of retriedSources ?? []) {
              if (!sourceJobsToVerify.includes(sid)) sourceJobsToVerify.push(sid);
            }
            await shrinkIdlePool(cur.repo);
            const line = merged.status === 'merged'
              ? `已将任务 ${jobId} 的 ${merged.commits} 个提交并回${targetBranchLabel}（${merged.fast_forward ? '快进' : '合并'}提交 ${merged.commit.slice(0, 8)}）。`
              : undefined;
            return { line, ...(sourceJobsToVerify.length ? { sourceJobsToVerify } : {}) };
          }
          if (merged.status === 'conflict') {
            saveJobSlot({
              ...cur, job_id: jobId, commit: value.worktree_commit || cur.commit,
              status: 'conflict', retained_reason: 'conflict', conflict_files: merged.files ?? [],
              retained_detail: retainedDetailFrom(merged), merge_status: 'conflict',
            });
            const fileList = (merged.files ?? []).join('、') || '（见 git status）';
            const baseLine = `任务 ${jobId} 并回${targetBranchLabel}发生冲突（冲突文件：${fileList}）。对话工作区 ${cur.conv_path} 与原仓库均未修改，提交（${(value.worktree_commit || '已提交').slice(0, 8)}）与冲突现场已完整保留在独立 worktree ${cur.path}（分支 ${cur.branch}）${cur.intent_id ? `，目的 ${cur.intent_id} 已标为合并冲突（受阻）` : ''}。` +
              `下一步：① 为${cur.intent_id ? `目的 ${cur.intent_id} ` : ''}派一单解冲突写单 codex_run（write: true${intentArgHint}, cwd: ${JSON.stringify(cur.path)}, scope: ${JSON.stringify(merged.files ?? [])}）或直接对 ${jobId} 调 codex_continue（resolution 写明解决冲突、保留双方意图并清除冲突标记），完成后会自动重新并回 ${cur.intent_branch || cur.conv_branch}；② 若决定放弃本单改动，必须征得用户明确同意，插件绝不自动删弃。`;
            return {
              skipAutoVerify: true,
              ...(isAutoResolveJob(value)
                ? { autoResolveFailure: `解冲突单并回${targetBranchLabel}时仍发生冲突（冲突文件：${fileList}）` }
                : (effectiveIntentId && effectiveIntentBranch
                  ? {
                    autoResolveTrigger: {
                      owner: resolveSlotSessionId(cur) || value.context?.owner || exec?.agent?.id || null,
                      repo: cur.repo,
                      convBranch: cur.conv_branch,
                      intentId: effectiveIntentId,
                      intentBranch: effectiveIntentBranch,
                      kind: 'job_to_intent',
                      targetBranch: cur.branch,
                      files: merged.files ?? [],
                      sourceJobId: jobId,
                      sourceSlotId: cur.slot_id,
                      sourceCommit: value.worktree_commit || cur.commit || null,
                    },
                  }
                  : {})),
              line: baseLine,
            };
          }
          if (merged.status === 'blocked') {
            const repeat = cur.status === 'merge_blocked' && cur.retained_reason === merged.reason && !retainedFilesChanged(cur, merged);
            const fileSuffix = fileSummary(merged, repeat);
            saveJobSlot({
              ...cur, job_id: jobId, commit: value.worktree_commit || cur.commit,
              status: 'merge_blocked', retained_reason: merged.reason || 'blocked',
              conflict_files: merged.files ?? [], retained_detail: retainedDetailFrom(merged), merge_status: 'blocked',
            });
            return {
              ...(['unexpected_deletions', 'unexpected_changes'].includes(merged.reason) ? { skipAutoVerify: true } : {}),
              ...(isAutoResolveJob(value) && merged.reason === 'unexpected_deletions'
                ? { autoResolveFailure: `包含超出 scope 的被跟踪文件删除${fileSuffix}` }
                : {}),
              line: `任务 ${jobId} 暂未能并回${targetBranchLabel}（原因：${merged.reason}${fileSuffix}${merged.message ? `，${merged.message}` : ''}）。` +
                (value.worktree_commit
                  ? `提交已安全保留在 ${cur.path}（分支 ${cur.branch}），未丢失任何改动；条件恢复后会自动补并，也可用 codex_worktree action=merge 重试。`
                  : `本单未报告提交，工作区已保留在 ${cur.path}（分支 ${cur.branch}）。请先核对工作区改动。`),
            };
          }
          saveJobSlot({
            ...cur, job_id: jobId, commit: value.worktree_commit || cur.commit,
            status: 'merge_error', retained_reason: merged.reason || 'merge_error', conflict_files: merged.files ?? [],
            retained_detail: retainedDetailFrom(merged), merge_status: 'merge_error',
          });
          return {
            skipAutoVerify: true,
            ...(isAutoResolveJob(value) ? { autoResolveFailure: `并回${targetBranchLabel}出错：${merged.message || merged.reason || '未知错误'}` } : {}),
            line: `任务 ${jobId} 并回${targetBranchLabel}出错：${merged.message || '未知错误'}。工作区 ${cur.path}（分支 ${cur.branch}）已完整保留，未丢改动；请用 codex_worktree action=status 排查。`,
          };
        }

        // 失败 / 取消单：按 5 项安全不变量检查——若有未提交脏改动自动 retained(dirty)，零改动才安全回池。
        // 例外：自动解冲突单报矛盾（或 schema_invalid 失败）时丢弃槽位里的临时提交与脏改动并回池，绝不合并、不卡死合并闸门。
        const activeVerifications = Array.isArray(cur.verify_job_ids) ? cur.verify_job_ids : [];
        const failedArContradiction = isAutoResolveJob(value) ? detectAutoResolveContradiction(value) : null;
        const discardFailedArSlot = value.error_kind !== 'process_cleanup_failed' &&
          Boolean(failedArContradiction || (isAutoResolveJob(value) && value.error_kind === 'schema_invalid'));
        const recycled = await recycleSlotWorktree(cur, {
          activeVerifications,
          ...(discardFailedArSlot ? { discardAutoResolve: true } : {}),
        }).catch(error => ({ status: 'retained', reason: error.message }));
        let retainedDirtyLine;
        if (recycled.status === 'idle') {
          saveJobSlot({
            ...cur, status: 'idle', ...IDLE_SLOT_RESET_FIELDS,
            last_job_id: jobId, verify_job_ids: activeVerifications,
          });
        } else if (recycled.reason === 'verifying') {
          saveJobSlot({ ...cur, job_id: jobId, status: 'verifying', retained_reason: '', retained_detail: null, verify_job_ids: activeVerifications });
        } else {
          const retainedReason = recycled.reason || 'dirty';
          const retainedFiles = Array.isArray(recycled.files) ? recycled.files : [];
          const retainedCount = Number.isFinite(recycled.count) ? recycled.count : retainedFiles.length;
          saveJobSlot({
            ...cur, job_id: jobId, status: 'retained', retained_reason: retainedReason,
            conflict_files: retainedFiles, retained_detail: retainedDetailFrom(recycled), verify_job_ids: activeVerifications,
          });
          if (retainedReason !== 'ignored_clash') {
            retainedDirtyLine = formatRetainedDirtyGuidance({
              reason: retainedReason,
              count: retainedCount,
              files: retainedFiles,
              ahead: recycled.ahead,
            });
          }
        }
        if (isAutoResolveJob(value)) {
          const failedContraLabel = failedArContradiction ? contradictionLabelFor(failedArContradiction.reason) : '';
          return {
            skipAutoVerify: true,
            ...(retainedDirtyLine ? { line: retainedDirtyLine } : {}),
            autoResolveFailure: failedArContradiction
              ? (failedArContradiction.detail ? `${failedContraLabel}：${failedArContradiction.detail}` : failedContraLabel)
              : `解冲突写单${value.status === 'cancelled' ? '已取消' : '执行失败'}${value.error ? `：${errorText(value.error)}` : ''}`,
            ...(failedArContradiction ? { autoResolveContradiction: failedArContradiction } : {}),
          };
        }
        return retainedDirtyLine ? { skipAutoVerify: true, line: retainedDirtyLine } : undefined;
      });
    })();

    settlingJobWorktrees.set(jobId, run);
    try {
      let outcome = await run;
      if (Array.isArray(outcome?.sourceJobsToVerify) && outcome.sourceJobsToVerify.length) {
        const extraLines = [];
        for (const srcJobId of outcome.sourceJobsToVerify) {
          const verified = await triggerSourceJobAutoVerify(srcJobId, exec).catch(() => null);
          if (verified?.line) extraLines.push(verified.line);
        }
        if (extraLines.length) {
          outcome = { ...outcome, line: [outcome.line, ...extraLines].filter(Boolean).join('\n') };
        }
      }
      if (outcome?.autoResolveTrigger) {
        const trig = outcome.autoResolveTrigger;
        const foundWt = trig.owner ? findWorktree(trig.owner, trig.repo) : null;
        const entry = foundWt?.entry ?? Object.values(readWorktrees()).find(e => e?.status === 'open' && e.branch === trig.convBranch && sameRealPath(e.repo, trig.repo));
        if (entry && trig.owner) {
          const ar = await attemptAutoResolveConflict({
            owner: trig.owner,
            entry,
            intentId: trig.intentId,
            intentBranch: trig.intentBranch,
            kind: trig.kind,
            targetBranch: trig.targetBranch,
            files: trig.files,
            sourceJobId: trig.sourceJobId,
            sourceSlotId: trig.sourceSlotId,
            sourceCommit: trig.sourceCommit,
            signal: exec?.signal,
            execAgent: exec?.agent,
            deliveredInReceipt: isDeliveredToConflictOwner(trig.owner, {
              deliveredInReceipt: deliveredInReceipt && !fromReconcile,
              execAgent: exec?.agent,
              signal: exec?.signal,
            }),
          }).catch(error => ({ line: `目的 ${trig.intentId} 自动解冲突派单失败：${errorText(error)}` }));
          if (ar?.line) {
            outcome = { skipAutoVerify: outcome.skipAutoVerify, line: ar.line };
          }
        }
      } else if (outcome?.autoResolveFailure) {
        const failOwner = value.context?.owner ?? exec?.agent?.id ?? null;
        if (failOwner) {
          const arFail = await onAutoResolveJobFailed(failOwner, value, {
            failureReason: outcome.autoResolveFailure,
            contradiction: outcome.autoResolveContradiction ?? null,
            signal: exec?.signal,
            execAgent: exec?.agent,
            deliveredInReceipt: isDeliveredToConflictOwner(failOwner, {
              deliveredInReceipt: deliveredInReceipt && !fromReconcile,
              execAgent: exec?.agent,
              signal: exec?.signal,
            }),
          }).catch(error => ({ line: `自动解冲突失败回退处理出错：${errorText(error)}` }));
          const mergedLine = [outcome.line, arFail?.line].filter(Boolean).join('\n');
          outcome = { ...(outcome.skipAutoVerify ? { skipAutoVerify: true } : {}), ...(mergedLine ? { line: mergedLine } : {}) };
        }
      }
      if (!fromReconcile && settledRepo) {
        await reconcileJobSlots({ repos: [settledRepo] }).catch(() => {});
        await retryBlockedConversationMerges({ repos: [settledRepo] }).catch(() => {});
        await retryBlockedIntentMerges({ repos: [settledRepo] }).catch(() => {});
      }
      return outcome;
    } finally {
      if (settlingJobWorktrees.get(jobId) === run) settlingJobWorktrees.delete(jobId);
    }
  }

  // 为 per-job 已提交写单准备只读隔离核验槽位：快路径只借 status==='idle' 且 HEAD===commit 的槽位，锁内标为 verifying 并写上 owner。
  async function prepareVerifySlot(source) {
    if (!jobWorktreesFile || !source?.worktree_commit) return null;
    const routing = source.context?.routing ?? {};
    const repo = routing.worktree_repo;
    const isPerJob = Boolean(routing.worktree_job_id);
    if (!repo || !isPerJob) return null;

    const verifyOwner = `v-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const pendingToken = `pending-${verifyOwner}`;
    const { checked, slotRecord } = await withRepoLock(repo, async () => {
      const existingSlots = repoJobSlots(repo);
      // 仅优先尝试处于 idle 且无 owner、HEAD 可能正好是目标提交的槽位；绝不碰非 idle 槽位。
      const preferredSlot = existingSlots.find(s =>
        s.status === 'idle' && !s.owner && !(Array.isArray(s.verify_job_ids) && s.verify_job_ids.length) &&
        ((routing.worktree_path && s.path && sameRealPath(s.path, routing.worktree_path)) || s.commit === source.worktree_commit));
      const res = await checkoutVerifyWorktree({
        repo, root: cfg.worktree.root, commit: source.worktree_commit,
        existingSlots, preferredSlot, deferSync: true, ownerStateDir: stateDirectory ?? '', _logger: ctx.logger,
      });
      const prev = existingSlots.find(s => s.slot_id === res.slot_id);
      const sourceIntentId = canonicalIntentId(routing.intent_id ?? source.context?.intent_id ?? intentStore.resolveJobIntentId(source.context?.owner, source, { aliases })) || null;
      const sourceIntentBranch = routing.worktree_intent_branch ?? source.context?.worktree_intent_branch ?? null;
      const record = saveJobSlot({
        ...(prev ?? {}),
        slot_id: res.slot_id,
        path: res.path,
        repo,
        status: 'verifying',
        owner: verifyOwner,
        previous_owner: null,
        session_owner: source.context?.owner ?? prev?.session_owner ?? null,
        intent_id: sourceIntentId,
        intent_branch: sourceIntentBranch,
        worktree_job_id: null,
        job_id: null,
        branch: null,
        conv_branch: routing.worktree_conv_branch ?? prev?.conv_branch ?? null,
        conv_path: routing.worktree_lock_base ?? prev?.conv_path ?? null,
        commit: res.commit,
        verify_job_ids: [...new Set([...(prev?.verify_job_ids ?? []), pendingToken])],
        links: res.links ?? prev?.links ?? [],
        retained_reason: '',
        retained_detail: null,
        conflict_files: [],
      });
      markActiveDispatchSlot(repo, res.slot_id, verifyOwner);
      return { checked: res, slotRecord: record };
    });

    if (checked.needs_sync) {
      try {
        const verifyCwd = relocate(source.cwd || routing.worktree_path, routing.worktree_path, checked.path);
        const synced = await syncIgnored(repo, checked.path, checked.links ?? [], {
          targetRef: checked.commit, cwd: verifyCwd, convPath: routing.worktree_path,
          scope: source.scope_paths ?? source.scope ?? [],
          inputPaths: ignoredInputs({ task: source.context?.task, acceptance: source.context?.acceptance ?? [] },
            verifyCwd, repo, checked.path, routing.worktree_path),
        });
        // 锁外 syncIgnored 完成后，必须进锁重读最新槽位记录并核对 owner/status，只更新 links，绝不覆盖 verify_job_ids。
        await withRepoLock(repo, () => {
          const cur = repoJobSlots(repo).find(s => s.slot_id === slotRecord.slot_id);
          if (!cur || cur.owner !== verifyOwner || cur.status !== 'verifying') return;
          saveJobSlot({ ...cur, links: synced.links, copy_paths: synced.copyPaths });
        });
      } catch (error) {
        await releaseVerifySlot({ repo, slot_id: slotRecord.slot_id, path: checked.path, verifyOwner, pendingToken }, { confirmedNotStarted: true });
        throw error;
      }
    }

    return {
      repo,
      slot_id: slotRecord.slot_id,
      path: checked.path,
      cwd: checked.path,
      verifyOwner,
      pendingToken,
      routing: {
        worktree_verify_commit: checked.commit,
        worktree_repo: repo,
        worktree_path: checked.path,
        worktree_verify_slot: checked.slot_id,
        worktree_verify_owner: verifyOwner,
        ...(slotRecord.intent_branch ? { worktree_intent_branch: slotRecord.intent_branch } : {}),
        ...(slotRecord.conv_branch ? { worktree_conv_branch: slotRecord.conv_branch } : {}),
      },
    };
  }

  async function bindVerifySlot(verifySlot, started) {
    if (!verifySlot || !started?.job_id) return;
    await withRepoLock(verifySlot.repo, () => {
      const cur = repoJobSlots(verifySlot.repo).find(s => s.slot_id === verifySlot.slot_id);
      if (!cur || cur.owner !== verifySlot.verifyOwner || cur.status !== 'verifying') return;
      const ids = [...new Set([...(cur.verify_job_ids ?? []).filter(id => id !== verifySlot.pendingToken), started.job_id])];
      saveJobSlot({ ...cur, verify_job_ids: ids, retained_reason: '' });
      clearActiveDispatchSlot(verifySlot.repo, verifySlot.slot_id, verifySlot.verifyOwner);
    }).catch(() => {});
  }

  async function markVerifySlotStartUnconfirmed(verifySlot, { jobId = null, reason = 'start_unconfirmed' } = {}) {
    if (!verifySlot) return;
    await withRepoLock(verifySlot.repo, () => {
      const cur = repoJobSlots(verifySlot.repo).find(s => s.slot_id === verifySlot.slot_id);
      if (!cur || cur.owner !== verifySlot.verifyOwner || cur.status !== 'verifying') return;
      const prevIds = Array.isArray(cur.verify_job_ids) ? cur.verify_job_ids : [];
      const ids = jobId
        ? [...new Set([...prevIds.filter(id => id !== verifySlot.pendingToken), jobId])]
        : [...new Set([...prevIds, verifySlot.pendingToken])];
      saveJobSlot({ ...cur, verify_job_ids: ids, retained_reason: reason });
      clearActiveDispatchSlot(verifySlot.repo, verifySlot.slot_id, verifySlot.verifyOwner);
    }).catch(() => {});
  }

  async function releaseVerifySlot(verifySlot, { jobId = null, confirmedNotStarted = false, confirmedTerminal = null } = {}) {
    if (!verifySlot) return;
    const terminalOk = Boolean(
      confirmedNotStarted ||
      (confirmedTerminal && !isStartOutcomeUnknown(confirmedTerminal) && ['completed', 'failed', 'cancelled'].includes(confirmedTerminal.status)),
    );
    if (!terminalOk) {
      await markVerifySlotStartUnconfirmed(verifySlot, { jobId: jobId ?? confirmedTerminal?.job_id ?? null, reason: 'unconfirmed_release' });
      return;
    }
    await withRepoLock(verifySlot.repo, async () => {
      const cur = repoJobSlots(verifySlot.repo).find(s => s.slot_id === verifySlot.slot_id);
      if (!cur || cur.owner !== verifySlot.verifyOwner || cur.status !== 'verifying') return;
      const removeSet = new Set([verifySlot.pendingToken, ...(jobId ? [jobId] : [])]);
      const ids = (cur.verify_job_ids ?? []).filter(id => !removeSet.has(id));
      if (ids.length) {
        saveJobSlot({ ...cur, verify_job_ids: ids });
        clearActiveDispatchSlot(verifySlot.repo, verifySlot.slot_id, verifySlot.verifyOwner);
        return;
      }
      const recycled = await recycleSlotWorktree(cur, { keepCommit: cur.commit, activeVerifications: [] })
        .catch(error => ({ status: 'retained', reason: error.message }));
      saveJobSlot({
        ...cur, verify_job_ids: [],
        status: recycled.status === 'idle' ? 'idle' : 'retained',
        ...(recycled.status === 'idle'
          ? IDLE_SLOT_RESET_FIELDS
          : { retained_reason: recycled.reason || 'recycle_blocked', conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled) }),
      });
      clearActiveDispatchSlot(verifySlot.repo, verifySlot.slot_id, verifySlot.verifyOwner);
    }).catch(() => {});
  }

  // 统一槽位对账函数：覆盖所有非 idle 槽位（in_use / start_unconfirmed / verifying / retained / merge_blocked / merge_error）
  // 以及启动时的未登记 _j/* 孤儿目录。
  // 防竞态：记录对账开始时的变更序号 reconcileStartSeq、时间戳 reconcileStartedAt，以及进程内 activeDispatchSlots；
  // 锁内判定时，凡是对账开始后被改写或正在派发中的槽位一律跳过，绝不与派单抢槽位。
  async function reconcileJobSlots({ repos = null, includeOrphans = false, signal = undefined } = {}) {
    if (disposed || !jobWorktreesFile || !cfg.worktree.repos.length) return;
    const targetRepos = (repos ?? cfg.worktree.repos).filter(r => r && rawExistsSync(r));
    if (!targetRepos.length) return;
    const isBrokenIdleSlot = (s) => Boolean(
      s && s.status === 'idle' && !s.owner &&
      !(Array.isArray(s.verify_job_ids) && s.verify_job_ids.length) &&
      isDotGitConfirmedMissing(s.path, currentRawFs()),
    );
    if (!includeOrphans) {
      const hasNonIdle = targetRepos.some(r => repoJobSlots(r).some(s => s.status !== 'idle' || isBrokenIdleSlot(s)));
      const hasBlockedConv = mergeHealthStore.retryableConversationEntries(targetRepos).length > 0;
      const hasBlockedIntent = mergeHealthStore.retryableIntentEntries(targetRepos).length > 0;
      if (!hasNonIdle && !hasBlockedConv && !hasBlockedIntent) return;
    }

    const executePass = async () => {
      if (disposed) return;
      const reconcileStartSeq = slotMutationSeq;
      const reconcileStartedAt = Date.now();
      const isSlotTouchedOrDispatching = (slot) => {
        const key = canonicalSlotKey(slot.repo, slot.slot_id);
        if (slot.owner && activeDispatchSlots.get(key) === slot.owner) return true;
        if ((slotSeqByKey.get(key) ?? 0) > reconcileStartSeq) return true;
        if ((Date.parse(slot.updated_at || 0) || 0) > reconcileStartedAt) return true;
        return false;
      };

      // 1. 锁外快照非 idle 槽位（以及 .git 已缺失的残缺 idle 槽位），按 job_id 精确查询 runner 状态。
      const snapshotNonIdle = targetRepos.flatMap(r => repoJobSlots(r).filter(s => s.status !== 'idle' || isBrokenIdleSlot(s)));
      if (!includeOrphans && !snapshotNonIdle.length) {
        mergeHealthStore.syncFromJobWorktrees(allJobSlots(), resolveSlotSessionId);
        await retryBlockedConversationMerges({ repos: targetRepos, signal }).catch(() => {});
        await retryBlockedIntentMerges({ repos: targetRepos, signal }).catch(() => {});
        return;
      }

      const jobIdsToQuery = new Set();
      let needRunningList = Boolean(includeOrphans);
      let needAllList = false;
      for (const s of snapshotNonIdle) {
        if (s.job_id) jobIdsToQuery.add(s.job_id);
        if (Array.isArray(s.verify_job_ids)) {
          for (const vid of s.verify_job_ids) {
            if (typeof vid !== 'string' || !vid) continue;
            if (vid.startsWith('pending-')) {
              needRunningList = true;
              needAllList = true;
            } else {
              jobIdsToQuery.add(vid);
            }
          }
        }
        if (['in_use', 'start_unconfirmed'].includes(s.status) && !s.job_id) {
          needRunningList = true;
          if (s.owner) needAllList = true;
        }
        if (s.status === 'verifying' && (!Array.isArray(s.verify_job_ids) || !s.verify_job_ids.length)) {
          needRunningList = true;
        }
        if (s.status === 'retained' || isBrokenIdleSlot(s) ||
            (['merge_blocked', 'merge_error'].includes(s.status) && isDotGitConfirmedMissing(s.path, currentRawFs()))) {
          needRunningList = true;
        }
      }

      const jobStatusById = new Map();
      for (const id of jobIdsToQuery) {
        const st = await conductor.waitJob(id, 0, signal).catch(() => undefined);
        if (st) jobStatusById.set(id, st);
      }

      const runningRes = needRunningList ? await listAllRunnerJobs({ status: 'running' }, signal, { limit: 500 }) : null;
      const runnerRunningComplete = Boolean(runningRes?.ok && runningRes?.complete);
      const runningJobs = runningRes?.ok
        ? runningRes.jobs.filter(j => (j.execution_status ?? j.status) === 'running') : [];

      const allRes = needAllList ? await listAllRunnerJobs({}, signal, { limit: 500 }) : null;
      const runnerAllComplete = Boolean(allRes?.ok && allRes?.complete);
      const allJobs = allRes?.ok ? allRes.jobs : [];

      const pathMatchesSlot = (p, slotPath) => typeof p === 'string' && slotPath && withinReal(p, slotPath);
      const findRunningForSlot = (slotPath, slotOwner, slotJobId) => runningJobs.find(j =>
        (slotJobId && j.job_id === slotJobId) ||
        (slotOwner && (
          j.context?.worktree_job_id === slotOwner ||
          j.context?.routing?.worktree_job_id === slotOwner ||
          j.context?.worktree_verify_owner === slotOwner ||
          j.context?.routing?.worktree_verify_owner === slotOwner
        )) ||
        (slotPath && (
          pathMatchesSlot(j.cwd, slotPath) ||
          pathMatchesSlot(j.context?.worktree_path, slotPath) ||
          pathMatchesSlot(j.context?.routing?.worktree_path, slotPath)
        )));

      const findVerifyMatch = (vOwner, slotPath) => {
        const byOwner = (list) => list.find(j =>
          vOwner && (j.context?.worktree_verify_owner === vOwner || j.context?.routing?.worktree_verify_owner === vOwner));
        const exact = byOwner(runningJobs) || byOwner(allJobs);
        if (exact) return exact;
        if (!slotPath) return undefined;
        return runningJobs.find(j =>
          j.context?.verification_of && (
            pathMatchesSlot(j.cwd, slotPath) ||
            pathMatchesSlot(j.context?.worktree_path, slotPath) ||
            pathMatchesSlot(j.context?.routing?.worktree_path, slotPath)
          ));
      };

      const extractJobIntentMeta = (job) => {
        const routing = job?.context?.routing ?? {};
        const intentId = canonicalIntentId(routing.intent_id ?? job?.context?.intent_id) || null;
        const intentBranch = routing.worktree_intent_branch || job?.context?.worktree_intent_branch || null;
        const jobBase = routing.worktree_base || job?.context?.worktree_base || null;
        return { intent_id: intentId, intent_branch: intentBranch, base: jobBase };
      };

      for (const repo of targetRepos) {
        if (disposed) return;
        if (!rawExistsSync(repo)) continue;
        const toSettle = [];
        const reconciledSourceJobsToVerify = [];
        await withRepoLock(repo, async () => {
          if (disposed) return;
          let didRecycle = false;

          // 1. 扫描未登记的 _j/* 孤儿目录（仅在 includeOrphans=true 时执行）：
          // 通过统一白名单 checkSlotOwnership 校验：未登记目录仅在归属标记有效且指向当前实例 stateDirectory 时才认领恢复；
          // 属于其他实例、标记损坏或无归属标记的目录一律跳过，不登记、不收缩、不删除，只记一行日志。
          if (includeOrphans) {
            const registered = await listRegisteredJobWorktrees(repo, cfg.worktree.root).catch(() => []);
            const known = repoJobSlots(repo);
            const knownIds = new Set(known.map(s => s.slot_id));
            for (const orphan of registered) {
              if (knownIds.has(orphan.slot_id)) continue;
              const own = checkSlotOwnership({
                slotPath: orphan.path,
                slot: null,
                stateDir: stateDirectory ?? '',
                inRegistry: false,
                fsOps: currentRawFs(),
              });
              if (!own.allowed) {
                ctx.logger?.info?.(
                  `[codex-conductor] 跳过未登记槽位 ${orphan.slot_id}（${orphan.path}）：${formatOwnershipBlock(own)}，不登记、不收缩、不删除。`,
                );
                continue;
              }
              const convBranch = orphan.branch?.startsWith('job/')
                ? `conv/${orphan.branch.split('/')[1]}` : null;
              if (!runnerRunningComplete) {
                saveJobSlot({
                  slot_id: orphan.slot_id, path: orphan.path, repo, registered_via: 'orphan',
                  status: 'retained', owner: `orphan-${orphan.slot_id}`, session_owner: null,
                  conv_branch: convBranch, conv_path: null, job_id: null, worktree_job_id: null,
                  branch: orphan.branch || null, verify_job_ids: [], links: [], retained_reason: 'orphan:runner_unavailable',
                });
                continue;
              }
              const runningMatch = findRunningForSlot(orphan.path, null, null);
              if (runningMatch) {
                const meta = extractJobIntentMeta(runningMatch);
                if (runningMatch.context?.verification_of) {
                  const vOwner = runningMatch.context?.worktree_verify_owner || runningMatch.context?.routing?.worktree_verify_owner || `v-orphan-${runningMatch.job_id}`;
                  saveJobSlot({
                    slot_id: orphan.slot_id, path: orphan.path, repo, registered_via: 'orphan',
                    status: 'verifying', owner: vOwner,
                    session_owner: runningMatch.context?.owner ?? null,
                    intent_id: meta.intent_id,
                    intent_branch: meta.intent_branch,
                    conv_branch: runningMatch.context?.worktree_conv_branch || runningMatch.context?.routing?.worktree_conv_branch || convBranch,
                    conv_path: runningMatch.context?.worktree_lock_base || runningMatch.context?.routing?.worktree_lock_base || null,
                    job_id: null, worktree_job_id: null,
                    branch: orphan.branch || null, verify_job_ids: [runningMatch.job_id], links: [], retained_reason: '',
                  });
                } else {
                  const matchWj = runningMatch.context?.worktree_job_id || runningMatch.context?.routing?.worktree_job_id || null;
                  saveJobSlot({
                    slot_id: orphan.slot_id, path: orphan.path, repo, registered_via: 'orphan',
                    status: 'in_use', owner: matchWj || `orphan-${runningMatch.job_id}`,
                    session_owner: runningMatch.context?.owner ?? null,
                    intent_id: meta.intent_id,
                    intent_branch: meta.intent_branch,
                    conv_branch: runningMatch.context?.worktree_conv_branch || runningMatch.context?.routing?.worktree_conv_branch || convBranch,
                    conv_path: runningMatch.context?.worktree_lock_base || runningMatch.context?.routing?.worktree_lock_base || null,
                    job_id: runningMatch.job_id, worktree_job_id: matchWj,
                    ...(meta.base ? { base: meta.base } : {}),
                    branch: orphan.branch || null, verify_job_ids: [], links: [], retained_reason: '',
                  });
                }
                continue;
              }
              const recycled = await recycleJobWorktree({
                repo, slotPath: orphan.path, convBranch, jobBranch: orphan.branch || null, isRunning: false,
                ownerStateDir: stateDirectory ?? '',
              }).catch(error => ({ status: 'retained', reason: error.message }));
              saveJobSlot({
                slot_id: orphan.slot_id, path: orphan.path, repo, registered_via: 'orphan',
                status: recycled.status === 'idle' ? 'idle' : 'retained',
                owner: recycled.status === 'idle' ? null : `orphan-${orphan.slot_id}`,
                session_owner: null, conv_branch: convBranch, conv_path: null, job_id: null, worktree_job_id: null,
                branch: recycled.status === 'idle' ? null : (orphan.branch || null),
                verify_job_ids: [], links: [],
                retained_reason: recycled.status === 'idle' ? '' : `orphan:${recycled.reason || 'unsafe'}`,
                conflict_files: recycled.status === 'idle' ? [] : (recycled.files ?? []),
                retained_detail: recycled.status === 'idle' ? null : retainedDetailFrom(recycled),
              });
              if (recycled.status === 'idle') didRecycle = true;
            }
          }

          const reconcileBrokenSlot = async (slot) => {
            const fsOps = currentRawFs();
            const brokenOwn = checkSlotOwnership({
              slotPath: slot.path,
              slot,
              stateDir: stateDirectory ?? '',
              inRegistry: true,
              fsOps,
            });
            if (!brokenOwn.allowed) {
              ctx.logger?.warn?.(`[codex-conductor] reconcileBrokenSlot 跳过槽位 ${slot.slot_id}（${slot.path}）：${formatOwnershipBlock(brokenOwn)}，不删除。`);
              if (brokenOwn.reason === 'foreign_marker') deleteJobSlotRecord(slot.repo, slot.slot_id);
              return true;
            }
            if (await canSkipRetainedUniqueBrokenSlotRescan(slot, fsOps)) {
              return true;
            }
            const cleaned = await cleanupBrokenHardlinkSlot({
              repo: slot.repo,
              slotId: slot.slot_id,
              slotPath: slot.path,
              convPath: slot.conv_path,
              convBranch: slot.conv_branch,
              targetBranch: slot.intent_branch || slot.conv_branch,
              jobBranch: slot.branch,
              baseBranch: baseBranchForSlot(slot),
              ownerStateDir: stateDirectory ?? '',
              _logger: ctx.logger,
            }).catch((error) => {
              const msg = `清理残缺槽位异常：${error?.message || String(error)}`;
              ctx.logger?.warn?.(`[codex-conductor] 残缺槽位 ${slot.slot_id}（${slot.path}）保持 retained：${msg}`);
              return { status: 'retained', reason: 'broken_slot_remove_failed', message: msg, files: [] };
            });
            if (cleaned.status === 'not_broken') return false;
            if (cleaned.status === 'cleaned') {
              deleteJobSlotRecord(slot.repo, slot.slot_id);
              ctx.logger?.info?.(`[codex-conductor] 已清理残缺硬链接槽位 ${slot.slot_id}（${slot.path}）：删除 ${cleaned.removed_files ?? 0} 个硬链接、${cleaned.removed_dirs ?? 0} 个空目录${cleaned.metadata_removed ? '及对应 worktree 元数据' : ''}。`);
              didRecycle = true;
              return true;
            }
            const nextReason = cleaned.reason || 'broken_slot_non_hardlink';
            const nextDetail = cleaned.message || '';
            const nextFiles = Array.isArray(cleaned.files) ? cleaned.files : [];
            const nextFirstUnique = cleaned.first_unique_file ?? null;
            const nextFirstUniqueSize = Number.isFinite(cleaned.first_unique_file_size) ? cleaned.first_unique_file_size : null;
            const nextFirstUniqueMtimeMs = Number.isFinite(cleaned.first_unique_file_mtime_ms) ? cleaned.first_unique_file_mtime_ms : null;
            const nextFirstUniqueMtimeNs = cleaned.first_unique_file_mtime_ns ?? null;
            const nextRepoHead = cleaned.broken_slot_repo_head ?? null;
            const nextContentVerified = cleaned.content_verified === true;
            const nextVerifiedAt = cleaned.content_verified_at ?? null;
            const nextMtimeMs = Number.isFinite(cleaned.broken_slot_mtime_ms) ? cleaned.broken_slot_mtime_ms : null;
            const nextFileCount = Number.isFinite(cleaned.verified_file_count) ? cleaned.verified_file_count : null;
            if (slot.status !== 'retained' || slot.retained_reason !== nextReason ||
                (slot.retained_detail || '') !== nextDetail ||
                (slot.first_unique_file ?? null) !== nextFirstUnique ||
                (slot.first_unique_file_size ?? null) !== nextFirstUniqueSize ||
                (slot.first_unique_file_mtime_ms ?? null) !== nextFirstUniqueMtimeMs ||
                (slot.first_unique_file_mtime_ns ?? null) !== nextFirstUniqueMtimeNs ||
                (slot.broken_slot_repo_head ?? null) !== nextRepoHead ||
                Boolean(slot.content_verified) !== nextContentVerified ||
                (slot.content_verified_at ?? null) !== nextVerifiedAt ||
                (slot.broken_slot_mtime_ms ?? null) !== nextMtimeMs ||
                (slot.verified_file_count ?? null) !== nextFileCount ||
                JSON.stringify(slot.conflict_files ?? []) !== JSON.stringify(nextFiles)) {
              saveJobSlot({
                ...slot,
                status: 'retained',
                retained_reason: nextReason,
                retained_detail: nextDetail,
                conflict_files: nextFiles,
                first_unique_file: nextFirstUnique,
                first_unique_file_size: nextFirstUniqueSize,
                first_unique_file_mtime_ms: nextFirstUniqueMtimeMs,
                first_unique_file_mtime_ns: nextFirstUniqueMtimeNs,
                broken_slot_repo_head: nextRepoHead,
                content_verified: nextContentVerified,
                content_verified_at: nextVerifiedAt,
                broken_slot_mtime_ms: nextMtimeMs,
                verified_file_count: nextFileCount,
              });
            }
            return true;
          };

          // 2. 核对所有非 idle 槽位（以及 .git 已缺失的残缺 idle 槽位；跳过对账开始后被改动或正在派发中的槽位）。
          for (const slot of repoJobSlots(repo)) {
            if (disposed) return;
            if (slot.status === 'conflict') continue;
            if (slot.status === 'idle' && !isBrokenIdleSlot(slot)) continue;
            const slotOwn = checkSlotOwnership({
              slotPath: slot.path,
              slot,
              stateDir: stateDirectory ?? '',
              inRegistry: true,
              fsOps: currentRawFs(),
            });
            if (!slotOwn.allowed) {
              ctx.logger?.warn?.(`[codex-conductor] reconcileJobSlots 跳过槽位 ${slot.slot_id}（${slot.path}，status=${slot.status}）：${formatOwnershipBlock(slotOwn)}，不回收、不删除。`);
              if (slotOwn.reason === 'foreign_marker') deleteJobSlotRecord(slot.repo, slot.slot_id);
              continue;
            }
            if (slot.status === 'idle') {
              if (isSlotTouchedOrDispatching(slot)) continue;
              if (!runnerRunningComplete) continue;
              if (findRunningForSlot(slot.path, slot.owner, slot.job_id)) continue;
              await reconcileBrokenSlot(slot);
              continue;
            }
            if (isSlotTouchedOrDispatching(slot)) continue;
            Object.assign(slot, deliveryEvidence(jobStatusById.get(slot.job_id)));

            // (A) in_use / start_unconfirmed
            if (['in_use', 'start_unconfirmed'].includes(slot.status)) {
              if (slot.job_id) {
                const st = jobStatusById.get(slot.job_id);
                if (!st) continue;
                if (st.error_kind === 'unknown_job') {
                  const activeVerifications = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
                  const recycled = await recycleSlotWorktree(slot, { activeVerifications })
                    .catch(error => ({ status: 'retained', reason: error.message }));
                  saveJobSlot({
                    ...slot,
                    status: recycled.status === 'idle' ? 'idle' : (recycled.reason === 'verifying' ? 'verifying' : 'retained'),
                    verify_job_ids: activeVerifications,
                    ...(recycled.status === 'idle'
                      ? IDLE_SLOT_RESET_FIELDS
                      : { retained_reason: recycled.reason || 'unknown_job', conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled) }),
                  });
                  if (recycled.status === 'idle') didRecycle = true;
                } else if ((st.execution_status ?? st.status) === 'running') {
                  if (slot.status !== 'in_use') saveJobSlot({ ...slot, status: 'in_use', retained_reason: '' });
                } else if (['completed', 'failed', 'cancelled'].includes(st.status) && !isStartOutcomeUnknown(st)) {
                  toSettle.push(st);
                }
                continue;
              }
              // slot.job_id 为 null：先查运行列表，再查全量分页历史。
              const runningMatch = findRunningForSlot(slot.path, slot.owner, null);
              if (runningMatch) {
                const meta = extractJobIntentMeta(runningMatch);
                saveJobSlot({
                  ...slot,
                  status: 'in_use',
                  job_id: runningMatch.job_id,
                  intent_id: slot.intent_id ?? meta.intent_id,
                  intent_branch: slot.intent_branch ?? meta.intent_branch,
                  base: slot.base ?? meta.base,
                  retained_reason: '',
                });
                continue;
              }
              if (slot.owner) {
                const matched = allJobs.find(j =>
                  j.context?.worktree_job_id === slot.owner || j.context?.routing?.worktree_job_id === slot.owner);
                if (matched) {
                  const meta = extractJobIntentMeta(matched);
                  const intentPatch = {
                    intent_id: slot.intent_id ?? meta.intent_id,
                    intent_branch: slot.intent_branch ?? meta.intent_branch,
                    base: slot.base ?? meta.base,
                  };
                  if ((matched.execution_status ?? matched.status) === 'running') {
                    saveJobSlot({ ...slot, ...intentPatch, status: 'in_use', job_id: matched.job_id, retained_reason: '' });
                  } else if (['completed', 'failed', 'cancelled'].includes(matched.status) && !isStartOutcomeUnknown(matched)) {
                    saveJobSlot({ ...slot, ...intentPatch, job_id: matched.job_id });
                    toSettle.push(matched);
                  } else if (matched.job_id) {
                    saveJobSlot({ ...slot, ...intentPatch, job_id: matched.job_id });
                  }
                } else if (runnerRunningComplete && runnerAllComplete) {
                  const activeVerifications = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
                  const recycled = await recycleSlotWorktree(slot, { activeVerifications })
                    .catch(error => ({ status: 'retained', reason: error.message }));
                  saveJobSlot({
                    ...slot,
                    status: recycled.status === 'idle' ? 'idle' : (recycled.reason === 'verifying' ? 'verifying' : 'retained'),
                    verify_job_ids: activeVerifications,
                    ...(recycled.status === 'idle'
                      ? IDLE_SLOT_RESET_FIELDS
                      : { retained_reason: recycled.reason || 'unstarted_dirty', conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled) }),
                  });
                  if (recycled.status === 'idle') didRecycle = true;
                }
              }
              continue;
            }

            // (B) verifying：按 verify_job_ids 逐项核对真实状态（含 pending-v-... 占位），全部确认终态或未启动才释放。
            if (slot.status === 'verifying') {
              const ids = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
              if (!ids.length) {
                if (!runnerRunningComplete) continue;
                const runningMatch = findRunningForSlot(slot.path, slot.owner, null);
                if (runningMatch) {
                  saveJobSlot({ ...slot, verify_job_ids: [runningMatch.job_id], retained_reason: '' });
                  continue;
                }
              }
              const remaining = [];
              let changed = false;
              for (const entryId of ids) {
                if (typeof entryId !== 'string' || !entryId) { changed = true; continue; }
                if (entryId.startsWith('pending-')) {
                  const vOwner = entryId.slice('pending-'.length) || slot.owner;
                  const matched = findVerifyMatch(vOwner, slot.path);
                  if (matched) {
                    if ((matched.execution_status ?? matched.status) === 'running') {
                      remaining.push(matched.job_id);
                      changed = true;
                    } else if (['completed', 'failed', 'cancelled'].includes(matched.status) && !isStartOutcomeUnknown(matched)) {
                      changed = true;
                    } else {
                      remaining.push(matched.job_id || entryId);
                      if (matched.job_id && matched.job_id !== entryId) changed = true;
                    }
                  } else if (runnerRunningComplete && runnerAllComplete) {
                    changed = true;
                  } else {
                    remaining.push(entryId);
                  }
                } else {
                  const st = jobStatusById.get(entryId);
                  if (st?.error_kind === 'unknown_job') {
                    changed = true;
                  } else if (st && ['completed', 'failed', 'cancelled'].includes(st.status) && !isStartOutcomeUnknown(st)) {
                    changed = true;
                  } else {
                    remaining.push(entryId);
                  }
                }
              }
              const deduped = [...new Set(remaining)];
              if (deduped.length) {
                if (changed) {
                  saveJobSlot({
                    ...slot,
                    verify_job_ids: deduped,
                    retained_reason: deduped.some(id => id.startsWith('pending-')) ? (slot.retained_reason || '') : '',
                  });
                }
                continue;
              }
              const recycled = await recycleSlotWorktree(slot, { keepCommit: slot.commit, activeVerifications: [] })
                .catch(error => ({ status: 'retained', reason: error.message }));
              saveJobSlot({
                ...slot,
                verify_job_ids: [],
                status: recycled.status === 'idle' ? 'idle' : 'retained',
                ...(recycled.status === 'idle'
                  ? IDLE_SLOT_RESET_FIELDS
                  : { retained_reason: recycled.reason || 'recycle_blocked', conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled) }),
              });
              if (recycled.status === 'idle') didRecycle = true;
              continue;
            }

            // (C) merge_blocked：确认无运行任务后重试并回；若 .git 已缺失则走残缺槽位内容核验回收。
            if (slot.status === 'merge_blocked') {
              const st = slot.job_id ? jobStatusById.get(slot.job_id) : null;
              if (st && (st.execution_status ?? st.status) === 'running') continue;
              if (isDotGitConfirmedMissing(slot.path, currentRawFs())) {
                const activeVerifications = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
                if (activeVerifications.length) continue;
                if (slot.job_id) {
                  if (!st) continue;
                  if (st.error_kind !== 'unknown_job') {
                    if (!['completed', 'failed', 'cancelled'].includes(st.status) || isStartOutcomeUnknown(st)) continue;
                  }
                }
                if (!runnerRunningComplete || findRunningForSlot(slot.path, slot.owner, slot.job_id)) continue;
                const handled = await reconcileBrokenSlot(slot);
                if (handled) continue;
              }
              const merged = await mergeSlotToTarget(slot, st, signal).catch(() => null);
              if (!merged) continue;
              if (merged.status === 'conflict') {
                saveJobSlot({
                  ...slot, status: 'conflict', retained_reason: 'conflict',
                  conflict_files: merged.files ?? [], retained_detail: retainedDetailFrom(merged), merge_status: 'conflict',
                });
              } else if (merged.status === 'blocked') {
                const detail = retainedDetailFrom(merged);
                if (slot.retained_reason !== (merged.reason || 'blocked') ||
                    JSON.stringify(slot.conflict_files ?? []) !== JSON.stringify(merged.files ?? [])) {
                  saveJobSlot({
                    ...slot, status: 'merge_blocked', retained_reason: merged.reason || 'blocked',
                    conflict_files: merged.files ?? [], retained_detail: detail, merge_status: 'blocked',
                  });
                }
              } else if (['merged', 'nothing'].includes(merged.status)) {
                const activeVerifications = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
                const recycled = await recycleSlotWorktree(slot, {
                  keepCommit: slot.commit || merged.commit,
                  activeVerifications,
                  ...(merged.effective_intent_branch ? { targetBranch: merged.effective_intent_branch } : {}),
                }).catch(error => ({ status: 'retained', reason: error.message }));
                saveJobSlot({
                  ...slot,
                  ...(merged.effective_intent_id && !slot.intent_id ? { intent_id: merged.effective_intent_id } : {}),
                  ...(merged.effective_intent_branch && !slot.intent_branch ? { intent_branch: merged.effective_intent_branch } : {}),
                  merge_status: merged.status,
                  commit: slot.commit || merged.commit || null,
                  verify_job_ids: activeVerifications,
                  status: recycled.status === 'idle' ? 'idle' : (recycled.reason === 'verifying' ? 'verifying' : 'retained'),
                  ...(recycled.status === 'idle'
                    ? { ...IDLE_SLOT_RESET_FIELDS, last_job_id: slot.job_id }
                    : { retained_reason: recycled.reason || 'recycle_blocked', conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled) }),
                });
                if (recycled.status === 'idle') didRecycle = true;
                const srcSlotId = merged.auto_resolve_source_slot_id || slot.auto_resolve_source_slot_id || null;
                const srcCommit = merged.auto_resolve_source_commit || slot.auto_resolve_source_commit || null;
                const srcJobId = merged.auto_resolve_source_job_id || slot.auto_resolve_source_job_id || null;
                const effIntentBranch = merged.effective_intent_branch || slot.intent_branch || null;
                if ((merged.auto_resolve || slot.auto_resolve || srcSlotId) && effIntentBranch && srcSlotId) {
                  await recycleAutoResolveSourceSlot(repo, effIntentBranch, srcSlotId, srcCommit);
                }
                if ((merged.auto_resolve || slot.auto_resolve || srcJobId) && effIntentBranch && srcJobId && !reconciledSourceJobsToVerify.includes(srcJobId)) {
                  reconciledSourceJobsToVerify.push(srcJobId);
                }
              }
              continue;
            }

            // (D) merge_error：若 .git 已缺失则走残缺槽位内容核验回收；若磁盘干净且已无未并回提交则回收（不含 history_rewritten / commit_mismatch / intent_branch_conflict 等显式安全拒绝）；若仍有未并回提交则尝试重新并回。
            if (slot.status === 'merge_error') {
              const st = slot.job_id ? jobStatusById.get(slot.job_id) : null;
              if (st && (st.execution_status ?? st.status) === 'running') continue;
              if (isDotGitConfirmedMissing(slot.path, currentRawFs())) {
                const activeVerifications = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
                if (activeVerifications.length) continue;
                if (slot.job_id) {
                  if (!st) continue;
                  if (st.error_kind !== 'unknown_job') {
                    if (!['completed', 'failed', 'cancelled'].includes(st.status) || isStartOutcomeUnknown(st)) continue;
                  }
                }
                if (!runnerRunningComplete || findRunningForSlot(slot.path, slot.owner, slot.job_id)) continue;
                const handled = await reconcileBrokenSlot(slot);
                if (handled) continue;
              }
              const disk = await jobWorktreeStatus(slot, { baseBranch: baseBranchForSlot(slot) }).catch(() => null);
              if (!disk || disk.unknown || disk.in_progress || disk.dirty !== 0) continue;
              const protectedMergeError = ['history_rewritten', 'commit_mismatch', 'intent_branch_conflict', 'missing_intent_branch'].includes(slot.retained_reason);
              const fallbackIntentBranch = st?.context?.routing?.worktree_intent_branch || st?.context?.worktree_intent_branch || null;
              if (!slot.branch || (disk.ahead === 0 && !protectedMergeError)) {
                const activeVerifications = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
                const recycled = await recycleSlotWorktree(slot, { keepCommit: slot.commit, activeVerifications })
                  .catch(error => ({ status: 'retained', reason: error.message }));
                if (recycled.status === 'idle') {
                  saveJobSlot({
                    ...slot, status: 'idle', ...IDLE_SLOT_RESET_FIELDS,
                    last_job_id: slot.job_id ?? slot.last_job_id ?? null, verify_job_ids: activeVerifications,
                  });
                  didRecycle = true;
                }
              } else if ((slot.intent_branch || fallbackIntentBranch || (slot.conv_path && slot.conv_branch)) && slot.branch) {
                const merged = await mergeSlotToTarget(slot, st, signal).catch(() => null);
                if (merged?.status === 'conflict') {
                  saveJobSlot({
                    ...slot, status: 'conflict', retained_reason: 'conflict',
                    conflict_files: merged.files ?? [], retained_detail: retainedDetailFrom(merged), merge_status: 'conflict',
                  });
                } else if (merged?.status === 'blocked') {
                  saveJobSlot({
                    ...slot, status: 'merge_blocked', retained_reason: merged.reason || 'blocked',
                    conflict_files: merged.files ?? [], retained_detail: retainedDetailFrom(merged), merge_status: 'blocked',
                  });
                } else if (merged && ['merged', 'nothing'].includes(merged.status)) {
                  const activeVerifications = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
                  const recycled = await recycleSlotWorktree(slot, {
                    keepCommit: slot.commit || merged.commit,
                    activeVerifications,
                    ...(merged.effective_intent_branch ? { targetBranch: merged.effective_intent_branch } : {}),
                  }).catch(error => ({ status: 'retained', reason: error.message }));
                  saveJobSlot({
                    ...slot,
                    ...(merged.effective_intent_id && !slot.intent_id ? { intent_id: merged.effective_intent_id } : {}),
                    ...(merged.effective_intent_branch && !slot.intent_branch ? { intent_branch: merged.effective_intent_branch } : {}),
                    merge_status: merged.status, commit: slot.commit || merged.commit || null,
                    verify_job_ids: activeVerifications,
                    status: recycled.status === 'idle' ? 'idle' : (recycled.reason === 'verifying' ? 'verifying' : 'retained'),
                    ...(recycled.status === 'idle'
                      ? { ...IDLE_SLOT_RESET_FIELDS, last_job_id: slot.job_id }
                      : { retained_reason: recycled.reason || 'recycle_blocked', conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled) }),
                  });
                  if (recycled.status === 'idle') didRecycle = true;
                  const srcSlotId = merged.auto_resolve_source_slot_id || slot.auto_resolve_source_slot_id || null;
                  const srcCommit = merged.auto_resolve_source_commit || slot.auto_resolve_source_commit || null;
                  const srcJobId = merged.auto_resolve_source_job_id || slot.auto_resolve_source_job_id || null;
                  const effIntentBranch = merged.effective_intent_branch || slot.intent_branch || null;
                  if ((merged.auto_resolve || slot.auto_resolve || srcSlotId) && effIntentBranch && srcSlotId) {
                    await recycleAutoResolveSourceSlot(repo, effIntentBranch, srcSlotId, srcCommit);
                  }
                  if ((merged.auto_resolve || slot.auto_resolve || srcJobId) && effIntentBranch && srcJobId && !reconciledSourceJobsToVerify.includes(srcJobId)) {
                    reconciledSourceJobsToVerify.push(srcJobId);
                  }
                }
              }
              continue;
            }

            // (E) retained：覆盖 orphan:runner_unavailable、owner===null 干净槽位（close 瞬时失败残留）以及已清理干净的保留槽位。
            if (slot.status === 'retained') {
              const activeVerifications = Array.isArray(slot.verify_job_ids) ? slot.verify_job_ids : [];
              if (activeVerifications.length) continue;
              if (slot.job_id) {
                const st = jobStatusById.get(slot.job_id);
                if (!st) continue;
                if (st.error_kind !== 'unknown_job') {
                  if ((st.execution_status ?? st.status) === 'running') continue;
                  if (!['completed', 'failed', 'cancelled'].includes(st.status) || isStartOutcomeUnknown(st)) continue;
                }
              } else {
                if (!runnerRunningComplete) continue;
                const runningMatch = findRunningForSlot(slot.path, slot.owner, null);
                if (runningMatch) {
                  if (slot.retained_reason?.startsWith('orphan:')) {
                    const meta = extractJobIntentMeta(runningMatch);
                    if (runningMatch.context?.verification_of) {
                      const vOwner = runningMatch.context?.worktree_verify_owner || runningMatch.context?.routing?.worktree_verify_owner || `v-orphan-${runningMatch.job_id}`;
                      saveJobSlot({
                        ...slot,
                        status: 'verifying',
                        owner: vOwner,
                        session_owner: runningMatch.context?.owner ?? slot.session_owner ?? null,
                        intent_id: meta.intent_id ?? slot.intent_id ?? null,
                        intent_branch: meta.intent_branch ?? slot.intent_branch ?? null,
                        conv_branch: runningMatch.context?.worktree_conv_branch || runningMatch.context?.routing?.worktree_conv_branch || slot.conv_branch,
                        conv_path: runningMatch.context?.worktree_lock_base || runningMatch.context?.routing?.worktree_lock_base || slot.conv_path,
                        verify_job_ids: [runningMatch.job_id],
                        retained_reason: '',
                      });
                    } else {
                      const matchWj = runningMatch.context?.worktree_job_id || runningMatch.context?.routing?.worktree_job_id || null;
                      saveJobSlot({
                        ...slot,
                        status: 'in_use',
                        owner: matchWj || `orphan-${runningMatch.job_id}`,
                        session_owner: runningMatch.context?.owner ?? slot.session_owner ?? null,
                        intent_id: meta.intent_id ?? slot.intent_id ?? null,
                        intent_branch: meta.intent_branch ?? slot.intent_branch ?? null,
                        conv_branch: runningMatch.context?.worktree_conv_branch || runningMatch.context?.routing?.worktree_conv_branch || slot.conv_branch,
                        conv_path: runningMatch.context?.worktree_lock_base || runningMatch.context?.routing?.worktree_lock_base || slot.conv_path,
                        job_id: runningMatch.job_id,
                        worktree_job_id: matchWj,
                        ...(meta.base || slot.base ? { base: meta.base ?? slot.base } : {}),
                        retained_reason: '',
                      });
                    }
                  }
                  continue;
                }
              }
              if (!runnerRunningComplete || findRunningForSlot(slot.path, slot.owner, slot.job_id)) continue;
              if (isDotGitConfirmedMissing(slot.path, currentRawFs())) {
                const handled = await reconcileBrokenSlot(slot);
                if (handled) continue;
              }
              const recycled = await recycleSlotWorktree(slot, {
                keepCommit: slot.commit,
                activeVerifications: [],
                _logger: ctx.logger,
              }).catch(error => ({ status: 'retained', reason: error.message }));
              if (recycled.status === 'idle') {
                if (!rawExistsSync(slot.path)) {
                  deleteJobSlotRecord(slot.repo, slot.slot_id);
                } else {
                  saveJobSlot({
                    ...slot,
                    status: 'idle', ...IDLE_SLOT_RESET_FIELDS,
                    last_job_id: slot.job_id ?? slot.last_job_id ?? null,
                    verify_job_ids: [],
                  });
                }
                didRecycle = true;
              } else if (slot.retained_reason === 'orphan:runner_unavailable') {
                saveJobSlot({
                  ...slot, retained_reason: `orphan:${recycled.reason || 'unsafe'}`,
                  conflict_files: recycled.files ?? [], retained_detail: retainedDetailFrom(recycled),
                });
              } else if (retainedFilesChanged(slot, recycled)) {
                saveJobSlot({
                  ...slot,
                  conflict_files: recycled.files,
                  retained_detail: retainedDetailFrom(recycled),
                });
              }
            }
          }

          if (didRecycle) await shrinkIdlePool(repo);
        }).catch(() => {});

        for (const srcJobId of reconciledSourceJobsToVerify) {
          if (disposed) return;
          await triggerSourceJobAutoVerify(srcJobId).catch(() => {});
        }
        for (const st of toSettle) {
          if (disposed) return;
          const full = st?.job_id && !st.report && !st.structured
            ? await conductor.waitJob(st.job_id, 0, signal).catch(() => st)
            : st;
          if (disposed) return;
          const target = full && !isStartOutcomeUnknown(full) ? full : st;
          await auditMainCheckoutForJob(target, undefined).catch(() => null);
          await settleJobWorktree(target, undefined, { fromReconcile: true }).catch(() => {});
        }
      }
      if (disposed) return;
      mergeHealthStore.syncFromJobWorktrees(allJobSlots(), resolveSlotSessionId);
      await retryBlockedConversationMerges({ repos: targetRepos, signal }).catch(() => {});
      await retryBlockedIntentMerges({ repos: targetRepos, signal }).catch(() => {});
    };

    const run = reconcileQueue.catch(() => {}).then(async () => {
      reconcileInFlight = run;
      try {
        await executePass();
      } finally {
        if (reconcileInFlight === run) reconcileInFlight = null;
      }
    });
    reconcileQueue = run.catch(() => {});
    return run;
  }
  const recoverJobWorktrees = () => reconcileJobSlots({ includeOrphans: true });
  async function ownerJobs(owner, signal, pages = 5) {
    const jobs = [];
    for (let offset = 0, page = 0; offset !== null && page < pages; page++) {
      const history = await conductor.list({ owner, also_owners: aliases.predecessors(owner), limit: 100, offset }, signal);
      if (!Array.isArray(history.jobs)) return undefined;
      jobs.push(...history.jobs);
      offset = history.next_offset ?? null;
    }
    return jobs;
  }
  // 对话 worktree 复用前重判并拆除过期插件 junction，并立刻用 git checkout HEAD -- 恢复重叠的被跟踪文件；
  // 恢复失败时停止这次复用，把对话 worktree 标为 needs_manual_review 并记入 merge-health。
  async function refreshConversationWorktreeLinks(found, owner) {
    const entry = found?.entry;
    if (!entry || entry.status !== 'open' || !entry.repo || !entry.path) return entry;
    if (!rawExistsSync(entry.path) || !rawExistsSync(path.join(entry.repo, '.git'))) return entry;
    const pruned = await withRepoLock(entry.repo, () =>
      pruneStaleJunctions(entry.repo, entry.path, entry.links ?? [], {
        targetRefs: [entry.branch, 'HEAD', 'WORKTREE_HEAD'].filter(Boolean),
        checkMainRepo: true,
        cacheMs: 0,
        logger: ctx.logger,
      }),
    ).catch(error => ({ ok: false, restoreFailed: true, restoreError: error?.message || String(error), failedPaths: [] }));
    if (!pruned) return entry;
    if (!pruned.ok) {
      const files = Array.isArray(pruned.failedPaths) ? pruned.failedPaths : [];
      const errMsg = pruned.restoreError || '拆旧 junction 后恢复被跟踪文件失败';
      const flagged = saveWorktree(found.key, {
        ...entry,
        ...(Array.isArray(pruned.links) ? { links: pruned.links } : {}),
        status: 'needs_manual_review',
        manual_review_reason: 'junction_restore_failed',
        manual_review_files: files,
        manual_review_error: errMsg,
      });
      if (owner) {
        mergeHealthStore.recordConversationMerge(
          owner,
          flagged,
          { status: 'blocked', reason: 'junction_restore_failed', files, count: files.length, message: errMsg },
          `对话 worktree ${entry.path} 拆除过期 junction 后恢复被跟踪文件失败（${errMsg}），已标为需要人工处理。`,
        );
      }
      throw new Error(`codex_run: 对话 worktree ${entry.path} 拆除过期 junction 后恢复被跟踪文件失败（${errMsg}），已停止复用并标为需要人工处理。`);
    }
    if (JSON.stringify(pruned.links ?? []) !== JSON.stringify(entry.links ?? [])) {
      return saveWorktree(found.key, { ...entry, links: pruned.links });
    }
    return entry;
  }
  // 派单前：本对话在配置的仓库里写东西时，换到本对话的 worktree；第一单写入时才建。
  async function conversationWorktree(args, cwd, owner, signal, tool = 'codex_run') {
    if (!cfg.worktree.repos.length || !owner || !worktreesFile) return undefined;
    // 续接、返工的单 cwd 已经在本对话的 worktree 里：不用换路径，但要带上 worktree，runner 才会提交。
    const inside = openWorktrees(owner).find(({ entry }) => withinReal(cwd, entry.path));
    if (inside) {
      rejectCrossRepoMainCheckoutWrite(args, cwd, { currentRepo: inside.entry.repo, worktreeRoots: [inside.entry.path], tool });
      rejectMainRepoGitWrite(args, inside.entry.repo, inside.entry.path, tool);
      const latestEntry = args.write === true ? await refreshConversationWorktreeLinks(inside, owner) : inside.entry;
      return { args, cwd, worktree: latestEntry, repo: latestEntry.repo, line: `本单在本对话的 worktree ${latestEntry.path} 里执行。` };
    }
    rejectCrossRepoMainCheckoutWrite(args, cwd, { tool });
    const scoped = (args.scope ?? []).filter(p => typeof p === 'string' && /^(?:[A-Za-z]:[\\/]|\/)/.test(p));
    const repo = repoFor(cfg.worktree.repos, [cwd, ...scoped]);
    if (!repo) return undefined;
    let found = findWorktree(owner, repo);
    let line;
    // 留在原目录的对话，写入时隔一阵重新判断：条件满足了（原目录提交干净、未纳入的文件降下来）就换到 worktree（2026-11-26）。
    const recheck = found?.entry.status === 'shared' && args.write === true &&
      !(Date.now() - Date.parse(found.entry.at ?? 0) < SHARED_RECHECK_MS);
    if (!found || recheck) {
      if (args.write !== true) return undefined;
      const key = worktreeKey(owner, repo);
      const jobs = await ownerJobs(owner, signal).catch(() => undefined);
      if (!jobs && !found) return { line: `本单在原目录 ${repo} 执行：查不到本对话的派单记录，本单先在原目录执行。` };
      const touches = (job) => [job.cwd, ...(job.scope_paths ?? [])].some(p => typeof p === 'string' && withinReal(p, repo));
      // 只读过的不算：新对话常先派只读单看代码再动手（0.9.197）。
      const earlier = jobs?.some(job => job?.context?.write === true && touches(job));
      const busy = jobs?.some(job => job?.context?.write === true && job.status === 'running' && touches(job));
      let entry;
      if (!jobs) entry = found.entry;
      else if (busy) entry = { status: 'shared', repo, reason: '本对话在原目录还有写入单在跑，它结束后的写入单再换到 worktree' };
      else {
        // 之前在原目录写过东西的对话，只有原目录提交干净时才换过去：那时它写的都在 HEAD 里，worktree 看得到。
        const dirty = earlier ? await checkoutDirty(repo).catch(error => ({ error: error.message })) : undefined;
        if (dirty) {
          entry = { status: 'shared', repo, reason: dirty.error ? `查不了原目录状态（${errorText(dirty.error)}），继续在原目录工作`
            : `本对话之前在原目录写过东西，原目录还有 ${dirty.modified} 处未提交的改动、${dirty.untracked} 处未纳入 git 的文件；` +
              '提交干净后，本对话下一张写入单自动换到 worktree' };
        } else {
          const opened = await withRepoLock(repo, () => openWorktree({ repo, root: cfg.worktree.root, owner, maxUntracked: cfg.worktree.maxUntracked }))
            .catch(error => ({ shared: `开 worktree 失败：${error.message}` }));
          entry = opened.shared ? { status: 'shared', repo, reason: opened.shared } : { status: 'open', repo, ...opened };
        }
      }
      const before = found?.entry;
      found = { key, entry: saveWorktree(key, entry) };
      line = entry.status === 'open'
        ? `${before ? '原目录已满足条件，' : ''}本对话从这一单起在独立的 git worktree 里工作：${entry.path}（分支 ${entry.branch}，基于 ${entry.base_branch}），原目录 ${repo} 不受影响；` +
          `被忽略的输入文件按需复制，目录不共享。写入单成功后自动提交，本对话的单全部${mergeAcceptance}后自动合并回 ${entry.base_branch}。`
        : before?.reason === entry.reason ? undefined : `本对话在原目录 ${repo} 工作，不开 worktree：${entry.reason}。`;
    }
    let { entry } = found;
    if (entry.status === 'needs_manual_review') {
      throw new Error(`codex_run: 对话 worktree ${entry.path} 已标记为需要人工处理（${entry.manual_review_reason || 'manual_review'}${entry.manual_review_error ? `：${entry.manual_review_error}` : ''}），停止复用。`);
    }
    if (entry.status !== 'open') {
      const sharedRepo = entry.status === 'shared' ? repo : null;
      return line ? { line, sharedRepo } : (sharedRepo ? { sharedRepo } : undefined);
    }
    if (!rawExistsSync(entry.path)) return { line: `本对话的 worktree ${entry.path} 已不存在，本单在原目录执行；用 codex_worktree 查看。` };
    if (args.write === true && !line) {
      entry = await refreshConversationWorktreeLinks(found, owner);
    }
    rejectMainRepoGitWrite(args, repo, entry.path, tool);
    const move = (p) => relocate(p, repo, entry.path);
    const rewritten = { ...args, ...(args.cwd ? { cwd: move(args.cwd) } : {}), task: relocateText(args.task, repo, entry.path),
      ...(Array.isArray(args.acceptance) ? { acceptance: args.acceptance.map(item => relocateText(item, repo, entry.path)) } : {}),
      ...(args.scope ? { scope: args.scope.map(move) } : {}),
      ...(args.writable_roots ? { writable_roots: args.writable_roots.map(move) } : {}),
      ...(args.required_writes ? { required_writes: args.required_writes.map(move) } : {}) };
    return { args: rewritten, cwd: move(cwd), worktree: entry, repo,
      line: line ?? `本单在本对话的 worktree ${entry.path} 里执行。` };
  }
  const mergeLine = (entry, result) => {
    const files = (r) => `${r.files.join('、')}${r.count > r.files.length ? ` 等 ${r.count} 个` : ''}`;
    switch (result.status) {
      case 'merged': return `已把本对话 worktree 的 ${result.commits} 个提交合并回 ${entry.repo}（${entry.base_branch}，合并提交 ${result.commit.slice(0, 8)}）` +
        (result.synced ? '；worktree 已同步到合并后的最新状态。' : '；worktree 没能快进到最新，下次合并时一并处理。');
      case 'nothing': return '';
      case 'conflict': return `合并回 ${entry.base_branch} 有冲突：${files(result)}。冲突已放在本对话的 worktree ${entry.path} 里，原目录没动。` +
        `派一单 codex_run 在 worktree 里解决冲突（保留双方意图、去掉冲突标记），runner 成功后会提交。${mergeAcceptance}后自动再合并。`;
      case 'blocked': return {
        worktree_dirty: `worktree ${entry.path} 里有 ${result.count} 个未提交的改动（${files(result)}），没有合并：多半来自失败或中断的单。处理后用 codex_worktree action=merge 重试。`,
        target_not_checked_out: `原目录当前在 ${result.current}，不是 ${result.target}，没有合并；请用户切回 ${result.target} 后用 codex_worktree action=merge 重试。`,
        staged_changes: '原目录暂存区有未提交的改动，git 不允许这时合并，没有合并；不得修改、stash、checkout 或提交原目录里的文件，请停下告诉用户，由用户自己提交或撤下暂存后插件每 2 分钟自动重试合并（或用 codex_worktree action=merge 重试）。',
        checkout_dirty_overlap: `原目录里这些文件有未提交的改动或同名的未跟踪文件，和本次合并重叠，没有合并：${files(result)}。不得修改、stash、checkout、提交主检出里的文件，也不得用 git worktree list 等方式找主仓路径去改；请停下告诉用户哪些文件挡住了合并，请用户自己提交或处理，处理后插件每 2 分钟自动重试合并（或用 codex_worktree action=merge 重试）。`,
        unexpected_deletions: `要并入的提交包含超出 scope 的被跟踪文件删除（${files(result)}），已阻止合并（merge_blocked: unexpected_deletions）；请人工确认或恢复误删文件后再合并。`,
        junction_restore_failed: `worktree ${entry.path} 拆除过期 junction 后恢复被跟踪文件失败${result.message ? `（${result.message}）` : ''}，已阻止合并，请人工处理。`,
      }[result.reason] ?? `没有合并：${result.reason}`;
      default: return `合并没有完成：${result.message}`;
    }
  };
  const intentMergeLine = (entry, intentId, intentBranch, result) => {
    const files = (r) => `${(r.files ?? []).join('、')}${(r.count ?? 0) > (r.files?.length ?? 0) ? ` 等 ${r.count} 个` : ''}`;
    switch (result.status) {
      case 'merged':
        return `已将目的 ${intentId}（${intentBranch}）的 ${result.commits} 个提交自动合并回 ${entry.repo}（${entry.base_branch}，合并提交 ${result.commit.slice(0, 8)}）` +
          (result.branch_deleted ? '，并已删除已完全并入的目的分支。' : '。');
      case 'nothing': return '';
      case 'conflict':
        return `目的 ${intentId}（${intentBranch}）合并回 ${entry.base_branch} 发生冲突（冲突文件：${files(result)}），原目录未动，目的 ${intentId} 已标为受阻。` +
          `请为目的 ${intentId} 派一张解冲突写单（带同一 intent_id: ${JSON.stringify(intentId)}，在独立 worktree 中合并 ${entry.base_branch} 解决冲突、保留双方意图并清除冲突标记），完成后经核验会自动重新并回 ${entry.base_branch}。`;
      case 'blocked': return {
        unverified_commits: result.message || `目的 ${intentId}（${intentBranch}）包含未核验通过的提交，提交审计已拒绝并入 ${entry.base_branch}，目的已标为受阻。`,
        unattributed_commits: result.message || `目的 ${intentId}（${intentBranch}）包含找不到归属任务的提交，提交审计已拒绝并入 ${entry.base_branch}，目的已标为受阻。`,
        audit_failed: result.message || `目的 ${intentId}（${intentBranch}）提交审计未通过，已拒绝并入 ${entry.base_branch}，目的已标为受阻。`,
        audit_git_error: result.message || `目的 ${intentId}（${intentBranch}）提交审计查询失败，已拒绝并入 ${entry.base_branch}。`,
        unexpected_deletions: `目的 ${intentId}（${intentBranch}）要并入的提交包含超出 scope 的被跟踪文件删除（${files(result)}），已阻止合并（merge_blocked: unexpected_deletions）；请人工确认或恢复误删文件后再合并。`,
        target_not_checked_out: `目的 ${intentId}（${intentBranch}）未合并：原目录当前在 ${result.current}，不是 ${result.target}；请切回 ${result.target} 后重试。`,
        staged_changes: `目的 ${intentId}（${intentBranch}）未合并，已转为“等你”（waiting_user）：原目录暂存区有未提交的改动，未覆盖用户文件；不得修改、stash、checkout 或提交主检出里的文件，请停下告诉用户，请用户自己提交或撤下暂存，处理后插件每 2 分钟自动重试合并。`,
        checkout_dirty_overlap: `目的 ${intentId}（${intentBranch}）未合并，已转为“等你”（waiting_user）：原目录里这些文件有未提交的改动或同名未跟踪文件，与本次合并重叠，未覆盖用户文件：${files(result)}。不得修改、stash、checkout、提交主检出里的文件，也不得用 git worktree list 等方式找主仓路径去改；请停下告诉用户这些文件挡住了目的 ${intentId}，请用户自己提交或处理，处理后插件每 2 分钟自动重试合并。`,
        auto_resolve_exhausted: result.message || `目的 ${intentId}（${intentBranch}）自动解冲突已连续失败 ${AUTO_RESOLVE_MAX_ATTEMPTS} 次（冲突文件：${files(result) || '未知'}），已转为“等你”（waiting_user），请人工介入处理。`,
        auto_resolve_credential_blocked: result.message || `目的 ${intentId}（${intentBranch}）自动解冲突检测到原话或失败上下文命中 M2 敏感内容规则，未自动派单，已转为“等你”（waiting_user），请人工脱敏处理。`,
        auto_resolve_contradictory_intents: result.message || `目的 ${intentId}（${intentBranch}）两个目的对同一处的要求互相矛盾，需你决定（冲突文件：${files(result) || '未知'}），已转为“等你”（waiting_user）。`,
        auto_resolve_contradictory_jobs: result.message || `目的 ${intentId}（${intentBranch}）同一目的里的两张任务单对同一处的要求互相矛盾，需你决定（冲突文件：${files(result) || '未知'}），已转为“等你”（waiting_user）。`,
      }[result.reason] ?? `目的 ${intentId}（${intentBranch}）没有合并：${result.message || result.reason}`;
      default: return `目的 ${intentId}（${intentBranch}）合并没有完成：${result.message}`;
    }
  };
  // 合并闸门：本对话在这个 worktree 里没有在跑的单，完成的写入单都已记为 verified 或 accepted_deviations，
  // 且 per-job 模式下没有任何冲突/未并回/非纯 ignored_clash 保留中的槽位（仅检查走对话分支 conv/<tag> 的单与槽位，不看独立目的分支）。
  async function mergeGate(owner, entry, signal) {
    if (jobWorktreesFile) {
      const candidateSlots = repoJobSlots(entry.repo).filter(s =>
        s.conv_branch === entry.branch && !s.intent_branch && BLOCKING_SLOT_STATUSES.has(s.status));
      const blockingSlots = [];
      for (const s of candidateSlots) {
        if (await isExemptBlockingSlot(s, entry.base_branch)) continue;
        blockingSlots.push(s);
      }
      if (blockingSlots.length) {
        const details = blockingSlots.map(s => `${s.slot_id}（${s.status}${s.retained_reason ? `:${s.retained_reason}` : ''}${s.job_id ? ` · ${s.job_id}` : ''}）`).join('、');
        return { line: `本对话还有未并回或存在冲突/保留现场的独立 worktree 槽位（${details}），暂不合并回 ${entry.base_branch}；先用 codex_worktree action=status 查看并处理。` };
      }
    }
    const jobs = await ownerJobs(owner, signal);
    if (!jobs) return { line: '查不到本对话的派单记录，暂不合并；稍后用 codex_worktree action=merge 重试。' };
    const belongsToConv = (job) => !job.context?.verification_of &&
      !(job.context?.worktree_intent_branch || job.context?.routing?.worktree_intent_branch) && (
      (typeof job.cwd === 'string' && withinReal(job.cwd, entry.path)) ||
      job.context?.worktree_conv_branch === entry.branch ||
      job.context?.routing?.worktree_conv_branch === entry.branch
    );
    const mine = jobs.filter(belongsToConv);
    const running = mine.filter(job => job.status === 'running' || job.execution_status === 'running').map(job => job.job_id);
    if (running.length) return { line: `本对话 worktree 里还有单在跑（${running.join('、')}），全部${mergeAcceptance}后自动合并。` };
    const open = mine.filter(job => job.context?.write === true && job.status === 'completed' &&
      !CLOSED.includes(job.verification_status));
    const ids = (status) => open.filter(job => (job.verification_status === 'needs_changes') === status).map(job => job.job_id);
    const [flagged, waiting] = [ids(true), ids(false)];
    // 11-26 d70d85ff：几单记了 needs_changes 后改派新单补，原单一直挡着合并，规划端看不出要做什么。
    const line = [
      waiting.length && `本对话 worktree 里还有写入单没${mergeAcceptance}（${waiting.join('、')}），全部通过后自动合并。`,
      flagged.length && (cfg.verifyPaused ? `这些写入单记为 needs_changes，挡着合并回 ${entry.base_branch}：${flagged.join('、')}。修正后按执行报告重新验收。`
        : `这些写入单核验记为 needs_changes，挡着合并回 ${entry.base_branch}：${flagged.join('、')}。` +
        '逐单处理：在原线程用 codex_continue 修正后重新核验；已由后续单修正的，对原单用 codex_review 记 accepted_deviations，' +
        '写明由哪一单修正和那一单的核验依据。处理完才会自动合并。'),
    ].filter(Boolean).join('');
    return line ? { line } : { jobsById: collectConversationJobsById(cfg.worktree.perJob ? jobs : mine, entry) };
  }
  function resolveSessionJobIntentMap(owner, jobs) {
    const resolved = intentStore.resolve(owner, { aliases });
    const jobLinks = resolved.job_links ?? {};
    const jobById = new Map();
    for (const job of jobs ?? []) {
      if (job?.job_id) jobById.set(job.job_id, job);
    }
    const effectiveOf = (job, depth = 0) => {
      if (!job || depth > 10) return null;
      if (job.job_id && Object.hasOwn(jobLinks, job.job_id)) return canonicalIntentId(jobLinks[job.job_id]);
      const raw = job.context?.routing?.intent_id ?? job.context?.intent_id;
      const cid = canonicalIntentId(raw);
      if (cid) return cid;
      if (job.context?.verification_of && jobById.has(job.context.verification_of)) {
        return effectiveOf(jobById.get(job.context.verification_of), depth + 1);
      }
      const pid = job.parent_job_id ?? job.context?.continuation?.parent_job_id ?? job.context?.fallback_of ?? null;
      if (pid && jobById.has(pid)) {
        return effectiveOf(jobById.get(pid), depth + 1);
      }
      return null;
    };
    const jobToIntent = new Map();
    for (const job of jobs ?? []) {
      const iid = effectiveOf(job);
      if (iid && job?.job_id) jobToIntent.set(job.job_id, iid);
    }
    return { resolved, jobToIntent };
  }
  function computeAllowedIntents(resolvedIntents, targetIntentId) {
    const byId = new Map((resolvedIntents ?? []).map(i => [i.id, i]));
    const allowed = new Set();
    const visited = new Set();
    const visit = (rawId) => {
      const id = canonicalIntentId(rawId);
      if (!id || visited.has(id)) return;
      visited.add(id);
      const item = byId.get(id);
      if (!item || item.lifecycle === 'dropped') return;
      allowed.add(id);
      for (const depId of item.depends_on ?? []) visit(depId);
    };
    visit(targetIntentId);
    return allowed;
  }
  function isAutoResolveJob(job) {
    return Boolean(job?.context?.routing?.auto_resolve === true || job?.context?.auto_resolve === true);
  }
  function matchesJobToIntentConflictSlot(rec, slot, fallbackJobId = null) {
    if (!rec || typeof rec !== 'object' || !slot || typeof slot !== 'object') return false;
    const hasJob = Boolean(rec.source_job_id);
    const hasBranch = Boolean(rec.target_branch);
    const hasSlot = Boolean(rec.source_slot_id);
    // 池槽位 slot_id 会跨任务复用，绝不能只凭 slot_id 命中；
    // 至少要有 source_job_id 或 target_branch 锚定原单，且记录里存在的 job_id / branch / slot_id 全部与槽位一致。
    if (!hasJob && !hasBranch) return false;
    const slotJobId = slot.job_id || fallbackJobId || null;
    if (hasJob && slotJobId !== rec.source_job_id) return false;
    if (hasBranch && slot.branch !== rec.target_branch) return false;
    if (hasSlot && slot.slot_id !== rec.source_slot_id) return false;
    return true;
  }
  function sanitizeAutoResolveConflictFiles(files) {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(files) ? files : []) {
      if (typeof raw !== 'string') continue;
      const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      if (!cleaned || cleaned === '.' || cleaned === '..') continue;
      if (/^(?:[A-Za-z]:|\/)/.test(cleaned)) continue;
      if (cleaned.split('/').some(seg => seg === '..')) continue;
      const dedupKey = process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push(cleaned);
    }
    return out;
  }
  const AUTO_RESOLVE_HARD_CREDENTIAL_SUBRULES = new Set([
    'M2a-private-key',
    'M2a-secret-token',
    'M2a-redact-literal',
  ]);
  function checkAutoResolveM2({ quotes = [], prevFailure = '', task = '', acceptance = [], cwd }) {
    const m2Ctx = {
      tool: 'codex_run',
      taskBriefGuard: 'block',
      redactLiterals: cfg.redactLiterals,
      roots: cfg.roots,
      plannerReadAllow: cfg.plannerReadAllow,
      worktree: cfg.worktree,
      cwd,
    };
    const probeText = [
      ...(Array.isArray(quotes) ? quotes : []),
      typeof prevFailure === 'string' ? prevFailure : '',
      typeof task === 'string' ? task : '',
    ].filter(Boolean).join('\n\n');
    const checked = lintTaskBrief({
      task: probeText,
      acceptance: Array.isArray(acceptance) ? acceptance : [],
      acknowledge_risk_warning: true,
    }, m2Ctx);
    const allM2 = checked.hits.filter(hit => hit.rule === 'M2');
    if (cfg.taskBriefGuard === 'block') return allM2;
    return allM2.filter(hit => AUTO_RESOLVE_HARD_CREDENTIAL_SUBRULES.has(hit.subrule));
  }
  const AUTO_RESOLVE_CONTRADICTION_CODE = 'AUTO_RESOLVE_CONTRADICTORY_INTENTS';
  const AUTO_RESOLVE_JOB_CONTRADICTION_CODE = 'AUTO_RESOLVE_CONTRADICTORY_JOBS';

  function contradictionReasonFor(kind) {
    return kind === 'job_to_intent' ? 'auto_resolve_contradictory_jobs' : 'auto_resolve_contradictory_intents';
  }

  function contradictionLabelFor(kindOrReason) {
    return (kindOrReason === 'job_to_intent' || kindOrReason === 'auto_resolve_contradictory_jobs')
      ? '同一目的里的两张任务单对同一处的要求互相矛盾，需你决定'
      : '两个目的对同一处的要求互相矛盾，需你决定';
  }

  function hasValidAutoResolveReport(job) {
    if (!job || typeof job !== 'object') return false;
    if (job.error_kind === 'schema_invalid' || job.report_status === 'invalid' || job.report_status === 'missing') {
      return false;
    }
    const report = job.report ?? job.structured ?? null;
    return validReport(report);
  }

  function detectAutoResolveContradiction(job) {
    if (!job || typeof job !== 'object') return null;
    const kind = job.context?.routing?.auto_resolve_kind ?? job.context?.auto_resolve_kind ?? null;
    const isSameIntent = kind === 'job_to_intent';
    const expectedCode = isSameIntent ? AUTO_RESOLVE_JOB_CONTRADICTION_CODE : AUTO_RESOLVE_CONTRADICTION_CODE;
    if (!hasValidAutoResolveReport(job)) return null;
    const report = job.report ?? job.structured ?? null;
    const blockers = Array.isArray(report?.blockers) ? report.blockers : [];
    const contradictionBlocker = blockers.find((b) =>
      b && typeof b === 'object' &&
      b.kind === 'task_conflict' &&
      typeof b.id === 'string' &&
      b.id.trim() === expectedCode);
    if (!contradictionBlocker) return null;
    const prefixRe = isSameIntent
      ? /^AUTO_RESOLVE_CONTRADICTORY_JOBS[\s:：—\-–]*/i
      : /^AUTO_RESOLVE_CONTRADICTORY_INTENTS[\s:：—\-–]*/i;
    const rawDetail = String(contradictionBlocker.message || contradictionBlocker.question || '')
      .replace(prefixRe, '')
      .replace(/\s+/g, ' ')
      .trim();
    const chars = Array.from(rawDetail);
    const detail = chars.length > 160 ? `${chars.slice(0, 159).join('')}…` : rawDetail;
    return {
      reason: isSameIntent ? 'auto_resolve_contradictory_jobs' : 'auto_resolve_contradictory_intents',
      kind: isSameIntent ? 'job_to_intent' : 'intent_to_main',
      detail,
    };
  }

  function extractIntentQuotes(item) {
    if (!Array.isArray(item?.verbatim)) return [];
    return item.verbatim.map(v => (typeof v?.quote === 'string' ? v.quote.trim() : '')).filter(Boolean);
  }

  function hashIntentQuotes(quotes) {
    return createHash('sha256').update(quotes.join('\0')).digest('hex').slice(0, 16);
  }

  function computeIntentQuoteSnapshot(resolvedIntents, ownIntentId, counterpartIntentIds = []) {
    const byId = new Map((Array.isArray(resolvedIntents) ? resolvedIntents : []).map(i => [i.id, i]));
    const cid = canonicalIntentId(ownIntentId);
    const ownQuotes = extractIntentQuotes(byId.get(cid));
    const uniqueCpIds = [...new Set((Array.isArray(counterpartIntentIds) ? counterpartIntentIds : [])
      .map(id => canonicalIntentId(id))
      .filter(id => id && id !== cid))];
    return {
      own: { intent_id: cid, count: ownQuotes.length, digest: hashIntentQuotes(ownQuotes) },
      counterparts: uniqueCpIds.map((id) => {
        const cpQuotes = extractIntentQuotes(byId.get(id));
        return { intent_id: id, count: cpQuotes.length, digest: hashIntentQuotes(cpQuotes) };
      }),
    };
  }

  function hasQuoteSnapshotChanged(resolvedIntents, snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.own?.intent_id) return true;
    const byId = new Map((Array.isArray(resolvedIntents) ? resolvedIntents : []).map(i => [i.id, i]));
    const checkOne = (snap) => {
      const quotes = extractIntentQuotes(byId.get(snap.intent_id));
      return quotes.length !== snap.count || hashIntentQuotes(quotes) !== snap.digest;
    };
    if (checkOne(snapshot.own)) return true;
    for (const cp of Array.isArray(snapshot.counterparts) ? snapshot.counterparts : []) {
      if (cp?.intent_id && checkOne(cp)) return true;
    }
    return false;
  }

  async function closeContradictionAutoResolveJob(owner, job, { entry = null, cid = null, detail = '', signal = undefined } = {}) {
    if (!job?.job_id) return;
    autoResolveStore.markClosedContradictionJob(job.job_id, {
      intentId: cid,
      repo: entry?.repo ?? null,
      convBranch: entry?.branch ?? null,
      detail,
    });
    const execStatus = job.execution_status ?? job.status;
    if (['running', 'unknown'].includes(execStatus)) return;
    if (CLOSED.includes(job.verification_status)) return;
    const acceptance = Array.isArray(job.context?.acceptance) && job.context.acceptance.length
      ? job.context.acceptance
      : (Array.isArray((job.report ?? job.structured)?.criteria) ? (job.report ?? job.structured).criteria : null);
    if (!acceptance?.length) return;
    const arKind = job.context?.routing?.auto_resolve_kind ?? job.context?.auto_resolve_kind ?? null;
    const contraSubject = arKind === 'job_to_intent' ? '同一目的里的两张任务单要求互相矛盾' : '双方目的要求互相矛盾';
    const reasonText = detail
      ? `${contraSubject}（${detail}），已中止自动解冲突并丢弃本单槽位提交，等待用户补充合并规则`
      : `${contraSubject}，已中止自动解冲突并丢弃本单槽位提交，等待用户补充合并规则`;
    const report = job.report ?? job.structured ?? null;
    const reportedDeviations = Array.isArray(report?.deviations) ? report.deviations : [];
    const outside = Array.isArray(job.out_of_scope) ? job.out_of_scope : [];
    const acceptedDeviations = [
      ...reportedDeviations.map((_, idx) => ({ kind: 'reported', index: idx + 1, evidence: reasonText })),
      ...outside.map((_, idx) => ({ kind: 'scope', index: idx + 1, evidence: reasonText })),
    ];
    const reviewPayload = {
      status: 'accepted_deviations',
      criteria: acceptance.map((_, idx) => ({
        index: idx + 1,
        status: 'blocked',
        evidence: reasonText,
        accepted: reasonText,
      })),
      notes: reasonText,
      accepted_deviations: acceptedDeviations,
      blockers: [],
    };
    await conductor.review(job.job_id, reviewPayload, owner || 'codex-conductor', signal).catch(() => null);
  }

  async function resolveConflictingCounterpartIntents({
    owner, entry, cid, intentBranch, kind, targetBranch, cleanFiles,
    verificationBase = null, targetAlreadyMerged = false, resolved = null, signal = undefined,
  }) {
    if (kind !== 'intent_to_main' || !owner || !entry?.repo || !cid || !targetBranch || !cleanFiles.length) {
      return [];
    }
    const sessionResolved = resolved ?? intentStore.resolve(owner, { aliases });
    const otherIntents = (sessionResolved?.intents ?? []).filter(i => i && i.id !== cid && i.lifecycle !== 'dropped');
    if (!otherIntents.length) return [];
    const intentById = new Map(otherIntents.map(i => [i.id, i]));
    const jobLinks = sessionResolved?.job_links ?? {};

    const sessionJobs = await ownerJobs(owner, signal).catch(() => null);
    if (!Array.isArray(sessionJobs)) return [];
    const { jobToIntent } = resolveSessionJobIntentMap(owner, sessionJobs);
    const sessionJobById = new Map(sessionJobs.filter(j => j?.job_id).map(j => [j.job_id, j]));
    const commitAttribution = repoIntentCommits(entry.repo);
    const matchedIds = new Set();

    const targetRef = targetBranch.startsWith('refs/') ? targetBranch : `refs/heads/${targetBranch}`;
    const baselineRef = (targetAlreadyMerged && verificationBase)
      ? verificationBase
      : (intentBranch.startsWith('refs/') ? intentBranch : `refs/heads/${intentBranch}`);

    // 严格核验目标分支、基线与共同祖先；任何引用缺失、浅历史或 git 报错立即返回空列表，绝不把目的全部纳入。
    const [targetCheck, baseCheck, mbCheck] = await Promise.all([
      gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`]).catch(() => ({ code: -1, spawnError: true, stdout: '' })),
      gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `${baselineRef}^{commit}`]).catch(() => ({ code: -1, spawnError: true, stdout: '' })),
      gitRun(entry.repo, ['merge-base', baselineRef, targetRef]).catch(() => ({ code: -1, spawnError: true, stdout: '' })),
    ]);
    if (
      targetCheck.spawnError || targetCheck.code !== 0 || !targetCheck.stdout.trim() ||
      baseCheck.spawnError || baseCheck.code !== 0 || !baseCheck.stdout.trim() ||
      mbCheck.spawnError || mbCheck.code !== 0 || !mbCheck.stdout.trim()
    ) {
      return [];
    }

    // 主路径：只认插件自己写下的归属记录（intent-commits.json），绝不凭提交主题或分支名认定归属。
    // 要求该 SHA 确实在本仓库 baseline..target 范围内、改过冲突文件，且所属任务属于本会话。
    const [nonMergeLog, firstParentMergeLog] = await Promise.all([
      gitRun(entry.repo, ['log', '--format=%H', '--no-merges', `${baselineRef}..${targetRef}`, '--', ...cleanFiles])
        .catch(() => ({ code: -1, spawnError: true, stdout: '' })),
      gitRun(entry.repo, ['log', '--format=%H', '--first-parent', '-m', `${baselineRef}..${targetRef}`, '--', ...cleanFiles])
        .catch(() => ({ code: -1, spawnError: true, stdout: '' })),
    ]);
    if (nonMergeLog.spawnError || nonMergeLog.code !== 0 || firstParentMergeLog.spawnError || firstParentMergeLog.code !== 0) {
      return [];
    }
    const touchedShas = [...new Set([
      ...(nonMergeLog.stdout.trim() ? nonMergeLog.stdout.split(/\r?\n/) : []),
      ...(firstParentMergeLog.stdout.trim() ? firstParentMergeLog.stdout.split(/\r?\n/) : []),
    ].map(s => s.trim()).filter(Boolean))];

    for (const sha of touchedShas) {
      const attr = commitAttribution[sha];
      if (!attr || typeof attr !== 'object') continue;
      // 核对会话归属：优先认记录中的 session_id；旧记录缺 session_id 时用插件任务登记确认 job→会话，确认不了就排除。
      if (typeof attr.session_id === 'string' && attr.session_id.trim()) {
        if (!owns(owner, attr.session_id.trim())) continue;
      } else {
        const regJob = attr.job_id ? sessionJobById.get(attr.job_id) : null;
        if (!regJob || (regJob.context?.owner && !owns(owner, regJob.context.owner))) continue;
      }
      // 归属目的以当前 relink/job 映射为准；若已 relink 到作废目的或本目的，直接跳过，绝不回落到旧 intent_branch/intent_id。
      if (attr.job_id && Object.hasOwn(jobLinks, attr.job_id)) {
        const linkedId = canonicalIntentId(jobLinks[attr.job_id]);
        if (linkedId && intentById.has(linkedId)) matchedIds.add(linkedId);
        continue;
      }
      if (attr.job_id && jobToIntent.has(attr.job_id)) {
        const fromJob = jobToIntent.get(attr.job_id);
        if (fromJob && intentById.has(fromJob)) matchedIds.add(fromJob);
        continue;
      }
      const attrIid = canonicalIntentId(attr.intent_id);
      if (attrIid && intentById.has(attrIid)) {
        matchedIds.add(attrIid);
      }
    }

    // 退回路径：仅当主路径正常执行且无 intent-commits 命中时，按本仓库过滤并逐单校验正面合并证据：
    // 必须正面证明同一张已核验写单的提交既是 targetRef 祖先、又不是 baselineRef 祖先，且真实改动文件命中冲突文件。
    // 绝不以“目的分支不存在”推断已合并；遇任何 git 报错直接返回空列表。
    if (!matchedIds.size) {
      const normConflictKey = (p) => {
        const cleaned = String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
      };
      const conflictSet = new Set(cleanFiles.map(normConflictKey));
      const jobBelongsToRepo = (j) => {
        const jobRepo = j.context?.routing?.worktree_repo ?? j.context?.worktree_repo ?? null;
        if (typeof jobRepo === 'string' && jobRepo.trim()) {
          return sameRealPath(jobRepo, entry.repo);
        }
        if (typeof j.cwd === 'string' && j.cwd.trim()) {
          return sameRealPath(j.cwd, entry.repo) ||
            withinReal(j.cwd, entry.repo) ||
            (entry.path ? withinReal(j.cwd, entry.path) : false);
        }
        return false;
      };

      for (const [otherId, otherIntent] of intentById.entries()) {
        const passingJobs = sessionJobs.filter(j =>
          j &&
          !j.context?.verification_of &&
          j.context?.write === true &&
          jobToIntent.get(j.job_id) === otherId &&
          jobBelongsToRepo(j) &&
          (j.execution_status ?? j.status) === 'completed' &&
          CLOSED.includes(j.verification_status));
        if (!passingJobs.length) continue;

        let touchedConflictAfterBaseline = false;
        for (const j of passingJobs) {
          const sha = typeof j.worktree_commit === 'string' && j.worktree_commit.trim() ? j.worktree_commit.trim() : '';
          if (!sha) continue;
          const inTargetRes = await gitRun(entry.repo, ['merge-base', '--is-ancestor', sha, targetRef])
            .catch(() => ({ code: -1, spawnError: true }));
          if (inTargetRes.spawnError || (inTargetRes.code !== 0 && inTargetRes.code !== 1)) {
            return [];
          }
          if (inTargetRes.code !== 0) continue;

          const inBaseRes = await gitRun(entry.repo, ['merge-base', '--is-ancestor', sha, baselineRef])
            .catch(() => ({ code: -1, spawnError: true }));
          if (inBaseRes.spawnError || (inBaseRes.code !== 0 && inBaseRes.code !== 1)) {
            return [];
          }
          if (inBaseRes.code === 0) continue;

          // 优先取 git diff-tree -z 真实改动文件（不转义中文路径），绝不因为声明了宽 scope 就误收未改冲突文件的目的。
          const diffRes = await gitRun(entry.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '-z', sha])
            .catch(() => ({ code: -1, spawnError: true, stdout: '' }));
          if (diffRes.spawnError || diffRes.code !== 0) {
            return [];
          }
          const realFiles = diffRes.stdout.split('\0').map(s => s.trim()).filter(Boolean);
          if (realFiles.some(f => conflictSet.has(normConflictKey(f)))) {
            touchedConflictAfterBaseline = true;
            break;
          }
        }
        if (touchedConflictAfterBaseline) matchedIds.add(otherIntent.id);
      }
    }

    return [...matchedIds]
      .map(id => intentById.get(id))
      .filter(Boolean)
      .sort((a, b) => (intentNumber(a.id) ?? 0) - (intentNumber(b.id) ?? 0));
  }

  function extractJobBriefSummary(job, fallbackId = null) {
    if (!job || typeof job !== 'object') return null;
    const jobId = job.job_id || fallbackId || null;
    const rawTask = typeof job.context?.task === 'string' ? job.context.task.trim() : '';
    const taskChars = Array.from(rawTask);
    const task = taskChars.length > 1200 ? `${taskChars.slice(0, 1199).join('')}…` : rawTask;
    const rawAcc = Array.isArray(job.context?.acceptance)
      ? job.context.acceptance
      : (Array.isArray(job.acceptance) ? job.acceptance : []);
    const acceptance = rawAcc
      .map((item) => {
        const s = String(item ?? '').trim();
        if (!s) return '';
        const cs = Array.from(s);
        return cs.length > 300 ? `${cs.slice(0, 299).join('')}…` : s;
      })
      .filter(Boolean)
      .slice(0, 10);
    if (!jobId && !task && !acceptance.length) return null;
    return { job_id: jobId, task, acceptance };
  }

  async function resolveConflictingSameIntentJobs({
    owner, entry, cid, intentBranch, kind, targetBranch, cleanFiles,
    sourceJobId = null, sourceCommit = null, verificationBase = null,
    targetAlreadyMerged = false, resolved = null, signal = undefined,
  }) {
    if (kind !== 'job_to_intent' || !owner || !entry?.repo || !cid || !intentBranch || !cleanFiles.length) {
      return { incoming: null, merged: [] };
    }
    const sessionResolved = resolved ?? intentStore.resolve(owner, { aliases });
    const jobLinks = sessionResolved?.job_links ?? {};
    const sessionJobs = await ownerJobs(owner, signal).catch(() => null);
    const hasSessionJobs = Array.isArray(sessionJobs);
    const sessionJobList = hasSessionJobs ? sessionJobs : [];
    const sessionJobById = new Map(sessionJobList.filter(j => j?.job_id).map(j => [j.job_id, j]));
    const isExcludedJob = (j) => Boolean(j?.context?.verification_of || isAutoResolveJob(j));

    const loadFullJob = async (jobId) => {
      if (!jobId) return null;
      const full = await conductor.waitJob(jobId, 0, signal).catch(() => null);
      if (full && !unknownState(full) && full.context) {
        if (!owns(owner, full.context?.owner)) return null;
        if (isExcludedJob(full)) return null;
        return full;
      }
      const fallback = sessionJobById.get(jobId) ?? null;
      if (!fallback || !owns(owner, fallback.context?.owner) || isExcludedJob(fallback)) return null;
      return fallback;
    };

    const incomingJob = sourceJobId ? await loadFullJob(sourceJobId) : null;
    const incoming = extractJobBriefSummary(incomingJob, sourceJobId);

    // ownerJobs 取不到（undefined/报错）时，整个“已合入的那张单”解析 fail-closed 返回空，
    // 不得退化成空登记表后继续依赖全局 waitJob 查询。
    if (!hasSessionJobs) {
      return { incoming, merged: [] };
    }
    const { jobToIntent } = resolveSessionJobIntentMap(owner, sessionJobList);

    const intentRef = (targetAlreadyMerged && verificationBase)
      ? verificationBase
      : (intentBranch.startsWith('refs/') ? intentBranch : `refs/heads/${intentBranch}`);
    const candidateIncomingRefs = [];
    if (typeof targetBranch === 'string' && targetBranch.trim()) {
      const tb = targetBranch.trim();
      candidateIncomingRefs.push(tb.startsWith('refs/') ? tb : `refs/heads/${tb}`);
    }
    if (typeof sourceCommit === 'string' && sourceCommit.trim()) {
      candidateIncomingRefs.push(sourceCommit.trim());
    }

    let incomingRef = null;
    for (const ref of candidateIncomingRefs) {
      const chk = await gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { signal })
        .catch(() => ({ code: -1, spawnError: true, stdout: '' }));
      if (chk.spawnError || (chk.code !== 0 && chk.code !== 1)) {
        return { incoming, merged: [] };
      }
      if (chk.code === 0 && chk.stdout.trim()) {
        incomingRef = ref;
        break;
      }
    }
    const intentCheck = await gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `${intentRef}^{commit}`], { signal })
      .catch(() => ({ code: -1, spawnError: true, stdout: '' }));
    if (!incomingRef || intentCheck.spawnError || intentCheck.code !== 0 || !intentCheck.stdout.trim()) {
      return { incoming, merged: [] };
    }
    const mbCheck = await gitRun(entry.repo, ['merge-base', incomingRef, intentRef], { signal })
      .catch(() => ({ code: -1, spawnError: true, stdout: '' }));
    if (mbCheck.spawnError || mbCheck.code !== 0 || !mbCheck.stdout.trim()) {
      return { incoming, merged: [] };
    }

    const commitAttribution = repoIntentCommits(entry.repo);
    const mergedJobIds = new Set();

    const [nonMergeLog, firstParentMergeLog] = await Promise.all([
      gitRun(entry.repo, ['log', '--format=%H', '--no-merges', `${incomingRef}..${intentRef}`, '--', ...cleanFiles], { signal })
        .catch(() => ({ code: -1, spawnError: true, stdout: '' })),
      gitRun(entry.repo, ['log', '--format=%H', '--first-parent', '-m', `${incomingRef}..${intentRef}`, '--', ...cleanFiles], { signal })
        .catch(() => ({ code: -1, spawnError: true, stdout: '' })),
    ]);
    // 主路径任何 git 报错/超时/spawnError 立即 fail-closed 返回空，绝不落入退回路径。
    if (nonMergeLog.spawnError || nonMergeLog.code !== 0 || firstParentMergeLog.spawnError || firstParentMergeLog.code !== 0) {
      return { incoming, merged: [] };
    }
    const touchedShas = [...new Set([
      ...(nonMergeLog.stdout.trim() ? nonMergeLog.stdout.split(/\r?\n/) : []),
      ...(firstParentMergeLog.stdout.trim() ? firstParentMergeLog.stdout.split(/\r?\n/) : []),
    ].map(s => s.trim()).filter(Boolean))];

    for (const sha of touchedShas) {
      const attr = commitAttribution[sha];
      if (!attr || typeof attr !== 'object' || !attr.job_id) continue;
      if (attr.job_id === sourceJobId) continue;
      if (typeof attr.session_id === 'string' && attr.session_id.trim()) {
        if (!owns(owner, attr.session_id.trim())) continue;
      }
      // 要求 job 必须在本会话登记表里且归属本会话，并排除核验单与自动解冲突单。
      const regJob = sessionJobById.get(attr.job_id);
      if (!regJob || !owns(owner, regJob.context?.owner)) continue;
      if (isExcludedJob(regJob)) continue;
      // 正向匹配：只有能确认归属本目的（linkedIntent === cid）的提交才收，intent_id 为 null 一律排除。
      const linkedIntent = Object.hasOwn(jobLinks, attr.job_id)
        ? canonicalIntentId(jobLinks[attr.job_id])
        : (jobToIntent.get(attr.job_id) ?? canonicalIntentId(attr.intent_id));
      if (linkedIntent !== cid) continue;
      mergedJobIds.add(attr.job_id);
    }

    // 退回路径：仅当主路径正常执行且 intent-commits.json 未命中时，按同目的有效写单逐单核验正面 git 祖先证据与真实改动文件。
    // 任何 git 命令报错/超时/spawnError 立即 fail-closed 返回空列表；单张候选的提交已不存在/GC 失效仅跳过这一张（continue）。
    if (!mergedJobIds.size && sessionJobList.length) {
      const normConflictKey = (p) => {
        const cleaned = String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
      };
      const conflictSet = new Set(cleanFiles.map(normConflictKey));
      const jobBelongsToRepo = (j) => {
        const jobRepo = j.context?.routing?.worktree_repo ?? j.context?.worktree_repo ?? null;
        if (typeof jobRepo === 'string' && jobRepo.trim()) {
          return sameRealPath(jobRepo, entry.repo);
        }
        if (typeof j.cwd === 'string' && j.cwd.trim()) {
          return sameRealPath(j.cwd, entry.repo) ||
            withinReal(j.cwd, entry.repo) ||
            (entry.path ? withinReal(j.cwd, entry.path) : false);
        }
        return false;
      };
      const validShaRe = /^[0-9a-f]{7,64}$/i;
      const candidates = sessionJobList.filter(j => {
        if (!j || !j.job_id || j.job_id === sourceJobId) return false;
        if (!owns(owner, j.context?.owner)) return false;
        if (isExcludedJob(j)) return false;
        if (j.context?.write !== true) return false;
        const st = j.execution_status ?? j.status;
        if (st === 'failed' || st === 'cancelled') return false;
        if (jobToIntent.get(j.job_id) !== cid) return false;
        if (!jobBelongsToRepo(j)) return false;
        const sha = typeof j.worktree_commit === 'string' ? j.worktree_commit.trim() : '';
        return Boolean(sha && validShaRe.test(sha));
      });

      for (const j of candidates) {
        const sha = j.worktree_commit.trim();
        // 先核验单张候选提交是否仍存在：rev-parse 返回 1 表示提交已失效/被 GC，只跳过这张；
        // 其他非零退出码（如对象损坏 128）或超时/spawnError 则整体 fail-closed 返回空。
        const shaCheck = await gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { signal })
          .catch(() => ({ code: -1, spawnError: true, stdout: '' }));
        if (shaCheck.spawnError || (shaCheck.code !== 0 && shaCheck.code !== 1)) {
          return { incoming, merged: [] };
        }
        if (shaCheck.code !== 0 || !shaCheck.stdout.trim()) continue;

        const inIntentRes = await gitRun(entry.repo, ['merge-base', '--is-ancestor', sha, intentRef], { signal })
          .catch(() => ({ code: -1, spawnError: true }));
        if (inIntentRes.spawnError || (inIntentRes.code !== 0 && inIntentRes.code !== 1)) {
          return { incoming, merged: [] };
        }
        if (inIntentRes.code !== 0) continue;

        const inIncomingRes = await gitRun(entry.repo, ['merge-base', '--is-ancestor', sha, incomingRef], { signal })
          .catch(() => ({ code: -1, spawnError: true }));
        if (inIncomingRes.spawnError || (inIncomingRes.code !== 0 && inIncomingRes.code !== 1)) {
          return { incoming, merged: [] };
        }
        if (inIncomingRes.code === 0) continue;

        const diffRes = await gitRun(entry.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '-z', sha], { signal })
          .catch(() => ({ code: -1, spawnError: true, stdout: '' }));
        if (diffRes.spawnError || diffRes.code !== 0) {
          return { incoming, merged: [] };
        }
        const realFiles = diffRes.stdout.split('\0').map(s => s.trim()).filter(Boolean);
        if (realFiles.some(f => conflictSet.has(normConflictKey(f)))) {
          mergedJobIds.add(j.job_id);
        }
      }
    }

    const sortedMergedIds = [...mergedJobIds].sort((a, b) => {
      const ja = sessionJobById.get(a);
      const jb = sessionJobById.get(b);
      return (ja?.started_at ?? 0) - (jb?.started_at ?? 0) || a.localeCompare(b);
    });
    const merged = [];
    for (const id of sortedMergedIds) {
      const full = await loadFullJob(id);
      const summary = extractJobBriefSummary(full, id);
      if (summary) merged.push(summary);
    }
    return { incoming, merged };
  }

  function buildAutoResolvePrompt({
    intent, intentId, intentBranch, kind, targetBranch, files, attempt, maxAttempts,
    prevFailure, targetAlreadyMerged = false, verificationBase = null, counterpartIntents = [],
    conflictingJobs = null, plannerDecision = null,
  }) {
    const cleanFiles = sanitizeAutoResolveConflictFiles(files);
    const filesText = cleanFiles.join('、');
    const isSameIntentConflict = kind === 'job_to_intent';
    const ownQuotes = extractIntentQuotes(intent);
    const quoteBlock = ownQuotes.length
      ? ownQuotes.map((q, idx) => `${idx + 1}. ${q}`).join('\n')
      : (intent?.tag ? `1. ${intent.tag}` : '（无原话记录）');
    const counterparts = isSameIntentConflict
      ? []
      : (Array.isArray(counterpartIntents) ? counterpartIntents : []).filter(Boolean);
    const counterpartQuotes = [];
    const counterpartQuoteGroups = [];
    const counterpartLines = [];
    for (const cp of counterparts) {
      const cpQuotes = extractIntentQuotes(cp);
      counterpartQuotes.push(...cpQuotes);
      counterpartQuoteGroups.push({ id: cp.id, quotes: cpQuotes });
      const cpHeader = `- 目的 ${cp.id}${cp.tag ? `（${cp.tag}）` : ''}：`;
      if (cpQuotes.length) {
        counterpartLines.push(cpHeader, ...cpQuotes.map((q, idx) => `  ${idx + 1}. ${q}`));
      } else {
        counterpartLines.push(cpHeader, `  1. ${cp.tag || '（无原话记录）'}`);
      }
    }
    const conflictingJobLines = [];
    const conflictingJobGroups = [];
    if (isSameIntentConflict && conflictingJobs && typeof conflictingJobs === 'object') {
      const formatJobBrief = (label, brief) => {
        if (!brief) return;
        const texts = [brief.task, ...(brief.acceptance ?? [])].filter(Boolean);
        conflictingJobGroups.push({ id: brief.job_id || label, texts });
        conflictingJobLines.push(`- ${label}${brief.job_id ? `（任务 ${brief.job_id}）` : ''}：`);
        conflictingJobLines.push(`  意图：${brief.task || '（无任务正文）'}`);
        if (Array.isArray(brief.acceptance) && brief.acceptance.length) {
          conflictingJobLines.push('  验收：');
          brief.acceptance.forEach((c, idx) => {
            conflictingJobLines.push(`  ${idx + 1}. ${c}`);
          });
        }
      };
      if (conflictingJobs.incoming) {
        formatJobBrief('本单（待并入目的分支）', conflictingJobs.incoming);
      }
      const mergedList = Array.isArray(conflictingJobs.merged) ? conflictingJobs.merged.filter(Boolean) : [];
      mergedList.forEach((m, idx) => {
        const label = mergedList.length === 1
          ? `已合入的那张单（已在目的分支 ${intentBranch}）`
          : `已合入的任务单 ${idx + 1}（已在目的分支 ${intentBranch}）`;
        formatJobBrief(label, m);
      });
    }
    const quotes = [...ownQuotes, ...counterpartQuotes];
    const mergeSourceDesc = isSameIntentConflict
      ? `同目的冲突任务的分支 ${targetBranch}`
      : `主线分支 ${targetBranch}`;
    const referenceSections = [
      [
        `### 只读参考：本目的 ${intentId}${intent?.tag ? `（${intent.tag}）` : ''} 用户原话（仅作冲突取舍参考）`,
        '以下用户原话只用于判断冲突块怎么取舍，严禁借此新增需求或修改冲突文件以外的文件：',
        '<<<USER_INTENT_REFERENCE_START>>>',
        quoteBlock,
        '<<<USER_INTENT_REFERENCE_END>>>',
      ].join('\n'),
    ];
    if (conflictingJobLines.length) {
      referenceSections.push([
        `### 只读参考：同一目的 ${intentId} 下两张冲突任务单的任务书要点（仅作冲突取舍参考）`,
        '以下两张任务单的意图与验收原文同样只用于判断冲突块怎么取舍，严禁借此新增需求或修改冲突文件以外的文件：',
        '<<<CONFLICTING_JOBS_REFERENCE_START>>>',
        conflictingJobLines.join('\n'),
        '<<<CONFLICTING_JOBS_REFERENCE_END>>>',
      ].join('\n'));
    }
    if (counterpartLines.length) {
      referenceSections.push([
        `### 只读参考：对方目的（已合入 ${targetBranch} 且改动涉及冲突文件）用户原话（仅作冲突取舍参考）`,
        '以下对方目的的用户原话同样只用于判断冲突块怎么取舍，严禁借此新增需求或修改冲突文件以外的文件：',
        '<<<COUNTERPART_INTENT_REFERENCE_START>>>',
        counterpartLines.join('\n'),
        '<<<COUNTERPART_INTENT_REFERENCE_END>>>',
      ].join('\n'));
    }
    const referenceBlock = referenceSections.join('\n\n');
    const mergeRulesBlock = plannerDecision
      ? ['冲突解决硬规则：',
        '- 用户原话中的明确合并规则优先，规划端决定不得覆盖用户的明确合并指示。',
        '- 只在本次冲突范围内依照下列规划端决定取舍；未涉及的有效改动仍须保留，不得扩大范围。',
        '### 规划端决定（单独记录，绝不是用户原话）',
        `选择：${plannerDecision.decision}`, `理由：${plannerDecision.reason}`,
      ].join('\n')
      : isSameIntentConflict
      ? [
        '冲突解决硬规则：',
        `- 合并结果必须同时保留本目的 ${intentId} 下两张冲突任务单（本单与已合入的那张单）的要求与有效改动，不得悄悄丢掉任一方的要求，也不得无故覆盖已合入单的改动。`,
        `- 若本目的 ${intentId} 的只读参考原话里写了怎么合（例如两边都保留或具体合并方式），必须严格照写；严禁借此新增需求或修改冲突文件以外的文件。`,
        `- 若两张任务单对同一处的要求确实互相矛盾、且本目的 ${intentId} 的用户原话里又没说怎么合时，**不得只保留一边**，也不得提交单边覆盖的结果；请执行 \`git merge --abort\`（若处于合并中）保持工作区干净，并在结构化报告 \`blockers\` 中添加一条 \`kind: "task_conflict"\` 且 \`id: "${AUTO_RESOLVE_JOB_CONTRADICTION_CODE}"\` 的阻塞项（\`message\` 写明两张单的具体矛盾点、\`question\` 写明需用户决定的选项、\`resolution\` 留空字符串），交回决定方处理。${cfg.ownerDecisions === 'planner' ? '由规划端调用 codex_intent(action="decide", intent_id="' + intentId + '", decision="选择", reason="理由")，不得补造用户原话。' : '让该目的进入「等你」由用户决定。'}`,
      ].join('\n')
      : [
        '冲突解决硬规则：',
        '- 合并结果必须同时保留各方目的的要求（保留双方的改动意图），不得悄悄丢掉主线已合入对方目的的要求，也不得丢掉本目的的要求。',
        '- 若任何一方原话里写了怎么合（例如第 2 行写成 A+B、两边都保留等），必须严格照写。',
        `- 若两边要求确实互相矛盾、且各方原话里又没说怎么合时，**不得只保留一边**，也不得提交单边覆盖的结果；请执行 \`git merge --abort\`（若处于合并中）保持工作区干净，并在结构化报告 \`blockers\` 中添加一条 \`kind: "task_conflict"\` 且 \`id: "${AUTO_RESOLVE_CONTRADICTION_CODE}"\` 的阻塞项（\`message\` 写明双方具体矛盾点、\`question\` 写明需用户决定的选项、\`resolution\` 留空字符串），交回决定方处理。${cfg.ownerDecisions === 'planner' ? '由规划端调用 codex_intent(action="decide", intent_id="' + intentId + '", decision="选择", reason="理由")，不得补造用户原话。' : '让该目的进入「等你」由用户决定。'}`,
      ].join('\n');
    const counterpartIdsText = counterparts.length ? ` 及对方目的 ${counterparts.map(c => c.id).join('、')}` : '';
    const diffBaseHint = verificationBase ? `git diff ${verificationBase}..HEAD` : 'git diff HEAD~1..HEAD';
    const commitContradictionTail = isSameIntentConflict
      ? '（若因两张任务单要求互相矛盾而中止，则不要提交单边结果，直接按上述矛盾失败格式回报）'
      : '（若因双方要求互相矛盾而中止，则不要提交单边结果，直接按上述矛盾失败格式回报）';
    const steps = targetAlreadyMerged
      ? [
        `为目的 ${intentId}${intent?.tag ? `（${intent.tag}）` : ''} 自动修正合并冲突结果（第 ${attempt}/${maxAttempts} 次尝试）。`,
        `当前工作区已从目的分支 ${intentBranch} 切出独立槽位分支，目的分支已包含${mergeSourceDesc}的提交（${targetBranch} 已是当前分支祖先，无需再执行会提示 Already up to date 的 git merge）。请直接核查并修正：`,
        `1. 先查看 \`git status\` 与累计改动 \`${diffBaseHint}\`（不要操作原主仓库目录，也不要重复执行 \`git merge ${targetBranch}\`）。`,
        `2. 冲突文件限定为：${filesText}。仅允许修改上述冲突文件（scope 内文件）；修正冲突块内容，确保保留双方的改动意图且完全清除所有冲突标记（<<<<<<<、=======、>>>>>>>）；若上一次尝试存在越界改动，必须一并还原，严禁修改、新增或删除冲突文件以外的文件。`,
        `3. 严格遵守以下规则并参照下方只读参考块中的用户原话判断冲突块取舍：\n${mergeRulesBlock}\n\n${referenceBlock}`,
        ...(prevFailure ? [`4. 上一次自动解冲突尝试失败原因（本次务必修正）：${prevFailure}`] : []),
        `${prevFailure ? 5 : 4}. 若仓库有测试，运行测试确认通过。`,
        `${prevFailure ? 6 : 5}. 提交修正结果（\`git add\` 并 \`git commit\`），确保提交后工作区干净无残留冲突标记${commitContradictionTail}。`,
      ]
      : [
        `为目的 ${intentId}${intent?.tag ? `（${intent.tag}）` : ''} 自动解决合并冲突（第 ${attempt}/${maxAttempts} 次尝试）。`,
        `当前工作区已从目的分支 ${intentBranch} 切出独立槽位分支，请在本工作区内将${mergeSourceDesc}合并进来并解决全部冲突：`,
        `1. 在当前工作区执行 \`git merge --no-edit ${targetBranch}\`（不要操作原主仓库目录）。`,
        `2. 冲突文件限定为：${filesText}。仅允许修改上述冲突文件（scope 内文件），严禁修改、新增或删除冲突文件以外的任何文件；解决冲突时必须保留双方的改动意图，确保完全清除所有冲突标记（<<<<<<<、=======、>>>>>>>）。`,
        `3. 严格遵守以下规则并参照下方只读参考块中的用户原话判断冲突块取舍：\n${mergeRulesBlock}\n\n${referenceBlock}`,
        ...(prevFailure ? [`4. 上一次自动解冲突尝试失败原因（本次务必修正）：${prevFailure}`] : []),
        `${prevFailure ? 5 : 4}. 若仓库有测试，运行测试确认通过。`,
        `${prevFailure ? 6 : 5}. 提交合并解决结果（\`git add\` 并 \`git commit\`），确保提交后工作区干净无残留冲突标记${commitContradictionTail}。`,
      ];
    const task = steps.join('\n');
    const acceptance = plannerDecision
      ? [`冲突文件（${filesText}）已按规划端决定“${plannerDecision.decision}”（理由：${plannerDecision.reason}）解决；用户明确合并指示优先，保留其余有效改动，无冲突标记、无越界修改`,
        '仓库若有测试则已运行并通过，合并结果已提交且工作区干净']
      : isSameIntentConflict
      ? [
        targetAlreadyMerged
          ? `已基于当前已合并 ${targetBranch} 的分支修正冲突文件（${filesText}），无冲突标记、无越界改动，同时保留本目的 ${intentId} 两张冲突任务单的有效改动并与本目的只读参考原话一致（原话写了合并方式则已照写；若两张单要求确实互相矛盾且原话未说明怎么合则未只保留一边，已以明确矛盾原因结束）`
          : `已将 ${targetBranch} 合并入当前分支，冲突文件（${filesText}）已全部解决且不含冲突标记、无越界改动，同时保留本目的 ${intentId} 两张冲突任务单的有效改动并与本目的只读参考原话一致（原话写了合并方式则已照写；若两张单要求确实互相矛盾且原话未说明怎么合则未只保留一边，已以明确矛盾原因结束）`,
        '仓库若有测试则已运行并通过，合并结果已提交且工作区干净（矛盾中止场景除外）',
      ]
      : [
        targetAlreadyMerged
          ? `已基于当前已合并 ${targetBranch} 的分支修正冲突文件（${filesText}），无冲突标记、无越界改动，同时保留各方目的的要求并与目的 ${intentId}${counterpartIdsText} 只读参考原话一致（任一方原话写了合并方式则已照写；若双方确实互相矛盾且未说明怎么合则未只保留一边，已以明确矛盾原因结束）`
          : `已将 ${targetBranch} 合并入当前分支，冲突文件（${filesText}）已全部解决且不含冲突标记、无越界改动，同时保留各方目的的要求并与目的 ${intentId}${counterpartIdsText} 只读参考原话一致（任一方原话写了合并方式则已照写；若双方确实互相矛盾且未说明怎么合则未只保留一边，已以明确矛盾原因结束）`,
        '仓库若有测试则已运行并通过，合并结果已提交且工作区干净（矛盾中止场景除外）',
      ];
    return { task, acceptance, quotes, ownQuotes, counterpartQuoteGroups, conflictingJobGroups, cleanFiles };
  }

  async function recordAutoResolveContradiction({
    owner, entry, cid, intentBranch, intentObj, conflictKey, cleanFiles, detail = '', prevAttemptJob,
    kind = 'intent_to_main', deliveredInReceipt = false, execAgent = null, signal = undefined, notifiedAt = null,
  }) {
    const latestOwner = lastSuccessor(aliases, owner) ?? owner;
    const isSameIntent = kind === 'job_to_intent';
    const reason = contradictionReasonFor(kind);
    const plannerDecides = cfg.ownerDecisions === 'planner';
    const baseLabel = plannerDecides ? '要求互相矛盾，等待规划端代为决定' : contradictionLabelFor(kind);
    const shown = cleanFiles.slice(0, 2);
    const fileSuffix = shown.length
      ? `（${shown.join('、')}${cleanFiles.length > shown.length ? ` 等 ${cleanFiles.length} 个` : ''}）`
      : '';
    const shortMsg = `${baseLabel}${fileSuffix}${detail ? `：${detail}` : ''}`;
    const filesText = cleanFiles.length ? cleanFiles.join('、') : '未知';
    const fullLine = `目的 ${cid}（${intentBranch}）自动解冲突中止：${baseLabel}（冲突文件：${filesText}${detail ? `；详情：${detail}` : ''}），未保留单边结果，目的 ${cid} ${plannerDecides ? `已受阻，请规划端调用 codex_intent(action="decide", intent_id="${cid}", decision="选择", reason="理由") 记录决定并重试，不得补造用户原话。` : '已转为“等你”（waiting_user），请通知用户拍板。'}`;
    mergeHealthStore.recordIntentMerge(latestOwner, entry, cid, intentBranch, {
      status: 'blocked',
      reason: plannerDecides ? 'auto_resolve_planner_decision' : reason,
      files: cleanFiles,
      count: cleanFiles.length,
      message: shortMsg,
    }, shortMsg);
    if (!notifiedAt) {
      let deliveredToOwner = isDeliveredToConflictOwner(owner, { deliveredInReceipt, execAgent, signal });
      if (!deliveredToOwner) {
        const recipient = await resolveExecutionOwner(owner, execAgent);
        const notice = await notifyPlannerAutoResolveBlocked({
          canNotify: (agent = recipient) => agent && !signal?.aborted && automaticJobAllowed(agent, prevAttemptJob),
          owner: latestOwner,
          intentId: cid,
          intentTag: intentObj?.tag || '',
          files: cleanFiles,
          message: `[codex-conductor] ${fullLine}`,
        });
        deliveredToOwner = notice?.delivered === true;
      }
      if (conflictKey && deliveredToOwner) {
        autoResolveStore.markNotified({ repo: entry.repo, convBranch: entry.branch, intentId: cid, conflictKey });
      }
    }
    return {
      status: isSameIntent ? 'contradictory_jobs' : 'contradictory_intents',
      reason,
      files: cleanFiles,
      detail,
      line: fullLine,
    };
  }
  async function notifyPlannerAutoResolveBlocked({ owner, intentId, intentTag, files, message, canNotify }) {
    const targetSessionId = lastSuccessor(aliases, owner) ?? owner;
    if (!targetSessionId) return { delivered: false, via: 'none' };
    if (canNotify && !canNotify()) return { delivered: false, via: 'unavailable' };
    const controller = ctx.get?.('sessionController');
    if (controller && typeof controller.resolveAgent === 'function') {
      try {
        const res = await sendSessionMessage(ctx, targetSessionId, message, { queue: true, canNotify });
        if (res?.reason === 'user_stopped') return { delivered: false, via: 'unavailable' };
        if (res?.status === 'sent') return { delivered: true, via: 'sessionController', result: res };
      } catch (error) {
        ctx.logger?.warn?.(`[codex-conductor] 通过 sessionController 通知规划器失败（${targetSessionId}）：${errorText(error)}`);
      }
    }
    if (stateDirectory && (!canNotify || canNotify())) {
      const targetFile = path.join(stateDirectory, 'send-request.json');
      if (!existsSync(targetFile)) {
        const tmpFile = path.join(stateDirectory, `send-request.${randomUUID()}.tmp`);
        try {
          mkdirSync(stateDirectory, { recursive: true });
          writeFileSync(tmpFile, JSON.stringify({ sessionId: targetSessionId, message, whenRunning: 'queue' }), { flag: 'wx' });
          fs.renameSync(tmpFile, targetFile);
          return { delivered: true, via: 'send-request' };
        } catch (error) {
          ctx.logger?.warn?.(`[codex-conductor] 写入 send-request.json 通知规划器失败（${targetSessionId}）：${errorText(error)}`);
        } finally {
          try { fs.rmSync(tmpFile, { force: true }); }
          catch (error) { ctx.logger?.warn?.(`[codex-conductor] 清理通知临时文件失败：${errorText(error)}`); }
        }
      }
    }
    return { delivered: false, via: 'unavailable' };
  }
  const isDeliveredToConflictOwner = (conflictOwner, { deliveredInReceipt = false, execAgent = null, signal = undefined } = {}) => {
    if (!deliveredInReceipt || !conflictOwner) return false;
    if (signal?.aborted) return false;
    const callerId = typeof execAgent?.id === 'string' && execAgent.id.trim() ? execAgent.id.trim() : '';
    if (!callerId) return false;
    return isExecutionOwner(conflictOwner, { id: callerId });
  };
  async function notifyPlannerAutoResolveExhausted({ owner, intentId, intentTag, files, attempts, failureReason, canNotify }) {
    const filesText = Array.isArray(files) && files.length ? files.join('、') : '未知';
    const message = `[codex-conductor] 目的 ${intentId}${intentTag ? `（${intentTag}）` : ''} 自动解冲突已连续失败 ${attempts} 次，状态已设为“等你”（waiting_user）。` +
      `冲突文件：${filesText}；失败原因：${failureReason || '自动解冲突核验未通过'}。请向用户说明情况并确认后续处理方案。`;
    return notifyPlannerAutoResolveBlocked({ owner, intentId, intentTag, files, message, canNotify });
  }
  async function _attemptAutoResolveConflictUnlocked({
    owner, entry, cid, intentBranch, kind = 'intent_to_main', targetBranch,
    files = [], sourceJobId = null, sourceSlotId = null, sourceCommit = null,
    conflictKey: explicitConflictKey = null,
    prevAttemptJob = null, prevFailure = '', signal = undefined, execAgent = null,
    deliveredInReceipt = false, plannerDecision = null,
  }) {
    const resolved = intentStore.resolve(owner, { aliases });
    const intentObj = resolved.intents.find(i => i.id === cid) ?? null;
    if (intentObj?.lifecycle === 'dropped') return null;

    const normalizedExplicitKey = typeof explicitConflictKey === 'string' && explicitConflictKey.trim()
      ? explicitConflictKey.trim()
      : null;
    let cleanFiles = sanitizeAutoResolveConflictFiles(files);
    const provisionalKey = normalizedExplicitKey || autoResolveConflictKey(kind, cleanFiles, { sourceJobId });
    const provisionalRec = autoResolveStore.getConflict(entry.repo, entry.branch, cid, provisionalKey);
    if (!cleanFiles.length && Array.isArray(provisionalRec?.files)) {
      cleanFiles = sanitizeAutoResolveConflictFiles(provisionalRec.files);
    }
    const filesText = cleanFiles.length ? cleanFiles.join('、') : '未知';
    const conflictKey = normalizedExplicitKey || autoResolveConflictKey(kind, cleanFiles, { sourceJobId });

    // 同一时间，同一个目的最多只有一张解冲突单在跑（含运行中与等待核验结案）。
    // 查不到实时状态（瞬时失败或 unknownState）时 fail-closed，按仍在运行处理，绝不清空或重复派单。
    const activeRec = autoResolveStore.findActiveForIntent(entry.repo, entry.branch, cid);
    if (activeRec?.active_job_id) {
      const live = await conductor.waitJob(activeRec.active_job_id, 0, signal).catch(() => null);
      const liveStatus = live ? (live.execution_status ?? live.status) : null;
      const liveInvalidReport = Boolean(live && !unknownState(live) && liveStatus === 'completed' && !hasValidAutoResolveReport(live));
      const liveContradiction = live && !unknownState(live) ? detectAutoResolveContradiction(live) : null;
      const knownTerminal = Boolean(
        live && !unknownState(live) && (
          ['failed', 'cancelled'].includes(liveStatus) ||
          liveInvalidReport ||
          Boolean(liveContradiction) ||
          (liveStatus === 'completed' && (
            Boolean(live.worktree_commit_error) ||
            [...CLOSED, 'needs_changes', 'invalid'].includes(live.verification_status)
          ))
        ),
      );
      if (!knownTerminal) {
        const attemptNum = activeRec.active_attempt || activeRec.attempts || 1;
        const unknownNote = (!live || unknownState(live))
          ? `（当前无法确认 ${activeRec.active_job_id} 实时状态，按仍在运行保守处理）`
          : '';
        const line = `目的 ${cid}（${intentBranch}）合并发生冲突（冲突文件：${filesText}），原目录未动，目的 ${cid} 已标为受阻（自动解冲突第 ${attemptNum} 次）。` +
          `解冲突写单 ${activeRec.active_job_id} 正在进行中${unknownNote}，${mergeAcceptance}后会自动继续，不重复派单。`;
        return { status: 'already_running', attempt: attemptNum, job_id: activeRec.active_job_id, line };
      }
      if (liveContradiction) {
        const effectiveKind = activeRec.kind || liveContradiction.kind || kind;
        await closeContradictionAutoResolveJob(owner, live, {
          entry,
          cid,
          detail: liveContradiction.detail,
          prevAttemptJob,
          signal,
        });
        const quoteSnapshot = computeIntentQuoteSnapshot(resolved.intents, cid, activeRec.counterpart_intent_ids ?? []);
        const contraRec = autoResolveStore.markContradictory({
          sessionId: owner,
          repo: entry.repo,
          convBranch: entry.branch,
          intentId: cid,
          intentBranch,
          kind: effectiveKind,
          files: cleanFiles.length ? cleanFiles : sanitizeAutoResolveConflictFiles(activeRec.files ?? []),
          targetBranch: activeRec.target_branch || targetBranch,
          sourceJobId: activeRec.source_job_id ?? sourceJobId ?? null,
          sourceSlotId: activeRec.source_slot_id ?? sourceSlotId ?? null,
          sourceCommit: activeRec.source_commit ?? sourceCommit ?? null,
          conflictKey: activeRec.conflict_key,
          jobId: activeRec.active_job_id,
          failureReason: liveContradiction.detail || contradictionLabelFor(effectiveKind),
          quoteSnapshot,
          ownerDecisions: cfg.ownerDecisions,
        });
        return await recordAutoResolveContradiction({
          owner,
          entry,
          cid,
          intentBranch,
          intentObj,
          conflictKey: activeRec.conflict_key,
          cleanFiles: cleanFiles.length ? cleanFiles : sanitizeAutoResolveConflictFiles(activeRec.files ?? []),
          detail: liveContradiction.detail,
          kind: effectiveKind,
          deliveredInReceipt,
          execAgent,
          signal,
          notifiedAt: contraRec?.notified_at ?? activeRec?.notified_at ?? null,
        });
      }
      // 明确看到终态后才清理：失败/取消/报告无效/提交出错/核验未通过 -> 标失败；核验已通过 -> 清理 active_job_id
      if (['failed', 'cancelled'].includes(liveStatus) || liveInvalidReport || live.worktree_commit_error || ['needs_changes', 'invalid'].includes(live.verification_status)) {
        const derivedFail = liveInvalidReport
          ? '解冲突写单未返回合法结构化报告（schema_invalid 或报告缺失）'
          : (live.worktree_commit_error
            ? `提交失败：${live.worktree_commit_error}`
            : (['needs_changes', 'invalid'].includes(live.verification_status)
              ? `核验未通过（${live.verification_status}）`
              : `解冲突写单${liveStatus === 'cancelled' ? '已取消' : '执行失败'}`));
        autoResolveStore.markAttemptFailed({
          repo: entry.repo,
          convBranch: entry.branch,
          intentId: cid,
          conflictKey: activeRec.conflict_key,
          jobId: activeRec.active_job_id,
          failureReason: prevFailure || derivedFail,
        });
      } else {
        autoResolveStore.clearActiveJob({
          repo: entry.repo,
          convBranch: entry.branch,
          intentId: cid,
          jobId: activeRec.active_job_id,
        });
      }
    }

    let existingRec = autoResolveStore.getConflict(entry.repo, entry.branch, cid, conflictKey);
    if (!cleanFiles.length && Array.isArray(existingRec?.files)) {
      cleanFiles = sanitizeAutoResolveConflictFiles(existingRec.files);
    }
    if (existingRec?.status === 'contradictory') {
      const decidedByPlanner = plannerDecision && cfg.ownerDecisions === 'planner';
      if (!decidedByPlanner && !hasQuoteSnapshotChanged(resolved.intents, existingRec.contradiction_quote_snapshot)) {
        const effectiveKind = existingRec.kind || kind;
        const baseLabel = contradictionLabelFor(effectiveKind);
        const reason = contradictionReasonFor(effectiveKind);
        const detail = existingRec.last_failure || '';
        if (!existingRec.notified_at) {
          await recordAutoResolveContradiction({
            owner, entry, cid, intentBranch, intentObj, conflictKey, cleanFiles, detail, kind: effectiveKind,
            deliveredInReceipt, execAgent, signal, prevAttemptJob,
          });
        }
        const shownFiles = cleanFiles.length ? cleanFiles.join('、') : '未知';
        const waitLine = cfg.ownerDecisions === 'planner'
          ? `目的 ${cid} 要求互相矛盾（${shownFiles}），等待规划端调用 codex_intent(action="decide", intent_id="${cid}", decision="选择", reason="理由")，不得补造用户原话。`
          : `目的 ${cid}（${intentBranch}）仍处于“等你”（${baseLabel}；冲突文件：${shownFiles}${detail ? `；详情：${detail}` : ''}），原话未新增补充前不再重复派单。`;
        return {
          status: effectiveKind === 'job_to_intent' ? 'contradictory_jobs' : 'contradictory_intents',
          reason,
          files: cleanFiles,
          detail,
          line: waitLine,
        };
      }
      // Recheck after waiting for the auto-resolve lock, before changing contradiction state.
      if (decidedByPlanner && !await resolveExecutionOwner(owner, execAgent)) {
        return { status: 'owner_unavailable',
          line: `目的 ${cid} 的最新属主 ${lastSuccessor(aliases, owner) ?? owner} 暂不可用，保留待决定矛盾。` };
      }
      autoResolveStore.resetContradiction({
        repo: entry.repo,
        convBranch: entry.branch,
        intentId: cid,
        conflictKey,
        plannerDecision: decidedByPlanner ? plannerDecision : null,
      });
      const latestOwnerForReset = lastSuccessor(aliases, owner) ?? owner;
      mergeHealthStore.clearIntentMerge(latestOwnerForReset, entry.repo, cid, aliases.predecessors(latestOwnerForReset));
      existingRec = autoResolveStore.getConflict(entry.repo, entry.branch, cid, conflictKey);
    }
    plannerDecision ??= cfg.ownerDecisions === 'planner' ? existingRec?.planner_decision : null;
    const currentAttempts = Number.isInteger(existingRec?.attempts) ? existingRec.attempts : 0;
    const totalAttempts = autoResolveStore.getTotalAttempts(entry.repo, entry.branch, cid);
    const lastFailure = (typeof prevFailure === 'string' && prevFailure.trim())
      ? prevFailure.trim()
      : (existingRec?.last_failure || '');
    const hitTotalCap = totalAttempts >= AUTO_RESOLVE_INTENT_MAX_ATTEMPTS;

    if (currentAttempts >= AUTO_RESOLVE_MAX_ATTEMPTS || hitTotalCap || existingRec?.status === 'exhausted') {
      const finalReason = hitTotalCap
        ? `目的 ${cid} 并入主线前累计自动解冲突已达总上限 ${AUTO_RESOLVE_INTENT_MAX_ATTEMPTS} 次${lastFailure ? `（最近失败：${lastFailure}）` : ''}`
        : (lastFailure || `连续 ${AUTO_RESOLVE_MAX_ATTEMPTS} 次自动解冲突均未通过`);
      const exhaustedRec = autoResolveStore.markExhausted({
        sessionId: owner,
        repo: entry.repo,
        convBranch: entry.branch,
        intentId: cid,
        intentBranch,
        kind,
        files: cleanFiles,
        targetBranch,
        failureReason: finalReason,
        sourceJobId,
        sourceSlotId,
        conflictKey,
        totalExhausted: hitTotalCap && currentAttempts < AUTO_RESOLVE_MAX_ATTEMPTS,
      });
      const shownAttempts = hitTotalCap ? totalAttempts : (exhaustedRec?.attempts ?? AUTO_RESOLVE_MAX_ATTEMPTS);
      const exhaustedLine = hitTotalCap
        ? `目的 ${cid}（${intentBranch}）并入主线前累计自动解冲突已达总上限 ${AUTO_RESOLVE_INTENT_MAX_ATTEMPTS} 次` +
          `（冲突文件：${filesText}；原因：${finalReason}），不再继续自动派单，目的 ${cid} 已转为“等你”（waiting_user），请通知用户处理。`
        : `目的 ${cid}（${intentBranch}）自动解冲突已连续失败 ${shownAttempts} 次` +
          `（冲突文件：${filesText}；失败原因：${finalReason}），不再继续自动派单，目的 ${cid} 已转为“等你”（waiting_user），请通知用户处理。`;
      mergeHealthStore.recordIntentMerge(owner, entry, cid, intentBranch, {
        status: 'blocked',
        reason: 'auto_resolve_exhausted',
        files: cleanFiles,
        count: cleanFiles.length,
        message: exhaustedLine,
      }, exhaustedLine);
      if (!exhaustedRec?.notified_at) {
        let deliveredToOwner = isDeliveredToConflictOwner(owner, { deliveredInReceipt, execAgent, signal });
        const recipient = !deliveredToOwner && await resolveExecutionOwner(owner, execAgent);
        const canNotify = (agent = recipient) => agent && !signal?.aborted && automaticJobAllowed(agent, prevAttemptJob);
        if (canNotify()) {
          const notice = await notifyPlannerAutoResolveExhausted({
            canNotify,
            owner,
            intentId: cid,
            intentTag: intentObj?.tag || '',
            files: cleanFiles,
            attempts: shownAttempts,
            failureReason: finalReason,
          });
          deliveredToOwner = notice?.delivered === true;
        }
        if (deliveredToOwner) {
          autoResolveStore.markNotified({ repo: entry.repo, convBranch: entry.branch, intentId: cid, conflictKey });
        }
      }
      return {
        status: 'exhausted',
        attempts: shownAttempts,
        total_attempts: totalAttempts,
        files: cleanFiles,
        reason: finalReason,
        line: exhaustedLine,
      };
    }

    // scope 始终限定在冲突文件：若拿不到明确且合法的冲突文件列表，绝不无 scope 派单，fail-closed 转“等你”。
    if (!cleanFiles.length) {
      const noFilesLine = `目的 ${cid}（${intentBranch}）合并发生冲突，但未能识别出有效的冲突文件列表，为防无范围写入未自动派单，目的 ${cid} 已转为“等你”（waiting_user），请人工检查处理。`;
      mergeHealthStore.recordIntentMerge(owner, entry, cid, intentBranch, {
        status: 'blocked',
        reason: 'user_required',
        files: [],
        count: 0,
        message: noFilesLine,
      }, noFilesLine);
      return { status: 'no_conflict_files', reason: 'user_required', line: noFilesLine };
    }

    const latestOwner = lastSuccessor(aliases, owner) ?? owner;
    const liveAgent = await resolveExecutionOwner(owner, execAgent);
    if (!liveAgent) {
      return { status: 'owner_unavailable',
        line: `目的 ${cid}（${intentBranch}）合并发生冲突，任务属主 ${latestOwner} 暂不可用，自动解冲突已延后；未通过查询者派单。` };
    }
    const userStopped = () => {
      const stoppedLine = `目的 ${cid}（${intentBranch}）合并发生冲突（冲突文件：${filesText}），但用户已停止当前会话，未自动派出解冲突写单。`;
      mergeHealthStore.recordIntentMerge(owner, entry, cid, intentBranch, {
        status: 'conflict',
        reason: 'conflict',
        files: cleanFiles,
        count: cleanFiles.length,
        message: stoppedLine,
      }, stoppedLine);
      return { status: 'user_stopped', line: stoppedLine };
    };
    if (Array.isArray(liveAgent?.session?.log) && !automaticJobAllowed(liveAgent, prevAttemptJob)) return userStopped();

    const nextAttempt = currentAttempts + 1;
    const prevJobIds = Array.isArray(existingRec?.job_ids) ? existingRec.job_ids : [];
    const prevAttemptJobId = prevAttemptJob?.job_id ?? (prevJobIds.length ? prevJobIds[prevJobIds.length - 1] : null);
    const effectiveSourceJobId = sourceJobId ?? existingRec?.source_job_id ?? null;
    const effectiveSourceSlotId = sourceSlotId ?? existingRec?.source_slot_id ?? null;
    const effectiveSourceCommit = sourceCommit ?? existingRec?.source_commit ?? null;

    // 锚定核验基线：
    // - 第 1 次尝试记录本次派单前的目的分支头提交 initialBase；
    // - 第 2 次尝试将 verification_base 锚定到第 1 次解冲突前的目的分支基线，使核验任务书与 diff 覆盖两次累计改动。
    let intentHeadBefore = null;
    const ihRes = await gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${intentBranch}`]).catch(() => ({ code: 1, stdout: '' }));
    if (ihRes.code === 0 && ihRes.stdout.trim()) intentHeadBefore = ihRes.stdout.trim();
    const verificationBase = nextAttempt > 1
      ? (prevAttemptJob?.context?.routing?.verification_base
        || prevAttemptJob?.context?.routing?.worktree_base
        || prevAttemptJob?.context?.worktree_base
        || existingRec?.initial_base
        || null)
      : null;
    const targetAlreadyMerged = nextAttempt > 1 && (
      await gitRun(entry.repo, ['merge-base', '--is-ancestor', targetBranch, `refs/heads/${intentBranch}`]).catch(() => ({ code: 1 }))
    ).code === 0;

    const counterpartIntents = await resolveConflictingCounterpartIntents({
      owner,
      entry,
      cid,
      intentBranch,
      kind,
      targetBranch,
      cleanFiles,
      verificationBase,
      targetAlreadyMerged,
      resolved,
      signal,
    }).catch(() => []);

    const conflictingJobs = kind === 'job_to_intent'
      ? await resolveConflictingSameIntentJobs({
        owner,
        entry,
        cid,
        intentBranch,
        kind,
        targetBranch,
        cleanFiles,
        sourceJobId: effectiveSourceJobId,
        sourceCommit: effectiveSourceCommit,
        verificationBase,
        targetAlreadyMerged,
        resolved,
        signal,
      }).catch(() => ({ incoming: null, merged: [] }))
      : null;

    const { task, acceptance, quotes, ownQuotes, counterpartQuoteGroups, conflictingJobGroups } = buildAutoResolvePrompt({
      intent: intentObj,
      intentId: cid,
      intentBranch,
      kind,
      targetBranch,
      files: cleanFiles,
      attempt: nextAttempt,
      maxAttempts: AUTO_RESOLVE_MAX_ATTEMPTS,
      prevFailure: nextAttempt > 1 ? lastFailure : '',
      targetAlreadyMerged,
      verificationBase,
      counterpartIntents,
      conflictingJobs,
      plannerDecision,
    });

    // M2 门禁前置检测：原话、冲突单任务书或 prevFailure 命中未脱敏凭据/私钥/redactLiterals/M2 规则时，禁止自动派单，目的转为“等你”。
    const m2Hits = checkAutoResolveM2({
      quotes,
      prevFailure: nextAttempt > 1 ? lastFailure : '',
      task,
      acceptance,
      cwd: entry.repo,
    });
    if (m2Hits.length) {
      const ruleTags = [...new Set(m2Hits.map(h => h.subrule || h.rule))].join('、');
      const m2Sources = [];
      if (ownQuotes.length && checkAutoResolveM2({ quotes: ownQuotes, cwd: entry.repo }).length) {
        m2Sources.push(`本目的 ${cid} 的原话`);
      }
      for (const cpGroup of counterpartQuoteGroups) {
        if (cpGroup.quotes.length && checkAutoResolveM2({ quotes: cpGroup.quotes, cwd: entry.repo }).length) {
          m2Sources.push(`对方目的 ${cpGroup.id} 的原话`);
        }
      }
      for (const jobGroup of conflictingJobGroups ?? []) {
        if (jobGroup.texts?.length && checkAutoResolveM2({ quotes: jobGroup.texts, cwd: entry.repo }).length) {
          m2Sources.push(`冲突任务单 ${jobGroup.id} 的任务书`);
        }
      }
      if (nextAttempt > 1 && lastFailure && checkAutoResolveM2({ prevFailure: lastFailure, cwd: entry.repo }).length) {
        m2Sources.push('失败上下文');
      }
      const sourceText = m2Sources.length ? m2Sources.join('、') : `本目的 ${cid} 的用户原话或失败上下文`;
      const blockedLine = `目的 ${cid}（${intentBranch}）合并发生冲突（冲突文件：${filesText}），但${sourceText}命中 M2 敏感内容护栏（${ruleTags}），未向执行端派发自动解冲突单，目的 ${cid} 已转为“等你”（waiting_user），请人工脱敏或手动处理。`;
      mergeHealthStore.recordIntentMerge(latestOwner, entry, cid, intentBranch, {
        status: 'blocked',
        reason: 'auto_resolve_credential_blocked',
        files: cleanFiles,
        count: cleanFiles.length,
        message: blockedLine,
      }, blockedLine);
      await notifyPlannerAutoResolveBlocked({
        canNotify: (agent = liveAgent) => !signal?.aborted && automaticJobAllowed(agent, prevAttemptJob),
        owner: latestOwner,
        intentId: cid,
        intentTag: intentObj?.tag || '',
        files: cleanFiles,
        message: `[codex-conductor] ${blockedLine}`,
      });
      return {
        status: 'm2_blocked',
        reason: 'auto_resolve_credential_blocked',
        rules: ruleTags,
        files: cleanFiles,
        line: blockedLine,
      };
    }

    const trustedMergeRefs = kind === 'job_to_intent'
      ? [`refs/heads/${entry.base_branch}`, ...(effectiveSourceCommit ? [effectiveSourceCommit] : [])]
      : [`refs/heads/${entry.base_branch}`];
    const routing = {
      intent_id: cid,
      auto_resolve: true,
      auto_resolve_kind: kind,
      auto_resolve_attempt: nextAttempt,
      auto_resolve_conflict_key: conflictKey,
      auto_resolve_target_branch: targetBranch,
      worktree_trusted_merge_refs: trustedMergeRefs,
      ...(verificationBase ? { verification_base: verificationBase } : {}),
      ...(prevAttemptJobId ? { parent_job_id: prevAttemptJobId } : {}),
      ...(effectiveSourceJobId ? { auto_resolve_source_job_id: effectiveSourceJobId } : {}),
      ...(effectiveSourceSlotId ? { auto_resolve_source_slot_id: effectiveSourceSlotId } : {}),
      ...(effectiveSourceCommit ? { auto_resolve_source_commit: effectiveSourceCommit } : {}),
    };
    const dispatchAgent = liveAgent;
    let recordedJobId = null;
    const recordOnStart = (started) => {
      if (!started?.job_id || unknownState(started) || recordedJobId) return;
      recordedJobId = started.job_id;
      dispatchingAutoResolveJobs.add(recordedJobId);
      const recordedInitialBase = started?.context?.routing?.verification_base
        || started?.context?.routing?.worktree_base
        || intentHeadBefore
        || null;
      autoResolveStore.beginAttempt({
        sessionId: latestOwner,
        repo: entry.repo,
        convBranch: entry.branch,
        intentId: cid,
        intentBranch,
        kind,
        files: cleanFiles,
        targetBranch,
        sourceJobId: effectiveSourceJobId,
        sourceSlotId: effectiveSourceSlotId,
        sourceCommit: effectiveSourceCommit,
        initialBase: recordedInitialBase,
        jobId: started.job_id,
        conflictKey,
        counterpartIntentIds: counterpartIntents.map(c => c.id),
        plannerDecision,
      });
    };

    try {
      // 不指定 engine，交由 runEngine 按插件配置的 defaultEngine（含 lockEngine 与额度接替）自动选择。
      const child = await dispatch({
        task,
        acceptance,
        must_verify: [1, 2],
        write: true,
        cwd: entry.repo,
        scope: cleanFiles.slice(0, 50),
        wait_seconds: 0,
      }, { agent: dispatchAgent, signal }, undefined, task, undefined, undefined, routing, {
        autoResolve: true,
        automaticSource: prevAttemptJob ?? {},
        onStarted: recordOnStart,
      });
      if (!child?.job_id || unknownState(child)) {
        throw new Error(errorText(child?.error ?? child?.error_kind ?? child?.status ?? '未返回任务编号'));
      }
      recordOnStart(child);
      const targetLabel = kind === 'job_to_intent' ? `目的分支 ${intentBranch}` : `主线 ${targetBranch}`;
      const line = `目的 ${cid}（${intentBranch}）并入${targetLabel}发生冲突（冲突文件：${filesText}），原目录未动，目的 ${cid} 已标为受阻（自动解冲突第 ${nextAttempt} 次）。` +
        `插件已自动派出第 ${nextAttempt}/${AUTO_RESOLVE_MAX_ATTEMPTS} 次解冲突写单 ${child.job_id}（intent_id: ${JSON.stringify(cid)}，槽位从 ${intentBranch} 切出，合并 ${targetBranch}），${mergeAcceptance}后会自动继续并回 ${entry.base_branch}。`;
      mergeHealthStore.recordIntentMerge(latestOwner, entry, cid, intentBranch, {
        status: 'conflict',
        reason: 'conflict',
        files: cleanFiles,
        count: cleanFiles.length,
        auto_resolve_attempt: nextAttempt,
        auto_resolve_job_id: child.job_id,
        message: line,
      }, line);
      return { status: 'dispatched', attempt: nextAttempt, job_id: child.job_id, line };
    } catch (error) {
      if (error?.code === 'USER_STOPPED') return userStopped();
      const errMsg = errorText(error);
      ctx.logger?.warn?.(`[codex-conductor] 目的 ${cid} 自动派出解冲突写单失败：${errMsg}`);
      const fallbackLine = `目的 ${cid}（${intentBranch}）合并回 ${entry.base_branch} 发生冲突（冲突文件：${filesText}），原目录未动，目的 ${cid} 已标为受阻；` +
        `插件自动派出解冲突写单失败（${errMsg}），请稍后重试或手动为目的 ${cid} 派一张解冲突写单（intent_id: ${JSON.stringify(cid)}）。`;
      mergeHealthStore.recordIntentMerge(latestOwner, entry, cid, intentBranch, {
        status: 'conflict',
        reason: 'conflict',
        files: cleanFiles,
        count: cleanFiles.length,
        message: fallbackLine,
      }, fallbackLine);
      return { status: 'dispatch_failed', error: errMsg, line: fallbackLine };
    } finally {
      dispatchingAutoResolveJobs.delete(recordedJobId);
    }
  }
  async function attemptAutoResolveConflict({
    owner, entry, intentId, intentBranch, kind = 'intent_to_main', targetBranch,
    files = [], sourceJobId = null, sourceSlotId = null, sourceCommit = null,
    conflictKey = null,
    prevAttemptJob = null, prevFailure = '', signal = undefined, execAgent = null,
    deliveredInReceipt = false, plannerDecision = null,
  }) {
    const cid = canonicalIntentId(intentId);
    if (disposed || !cfg.worktree.perJob || !owner || !entry || entry.status !== 'open' || !cid || !intentBranch || !targetBranch) {
      return null;
    }
    const cleanFiles = sanitizeAutoResolveConflictFiles(files);
    const filesText = cleanFiles.length ? cleanFiles.join('、') : '未知';
    const lockKey = `${realPathKey(entry.repo)}::${entry.branch}::${cid}`;
    // A decision must run after any failure/notification callback, not return without retrying.
    while (plannerDecision && inFlightAutoResolves.has(lockKey)) {
      await inFlightAutoResolves.get(lockKey).catch(() => {});
      if (disposed) return null;
    }
    if (inFlightAutoResolves.has(lockKey)) {
      const activeRec = autoResolveStore.findActiveForIntent(entry.repo, entry.branch, cid);
      const attemptNum = activeRec?.active_attempt || activeRec?.attempts || 1;
      return {
        status: 'already_running',
        attempt: attemptNum,
        job_id: activeRec?.active_job_id ?? null,
        line: `目的 ${cid}（${intentBranch}）合并发生冲突（冲突文件：${filesText}），目的 ${cid} 已标为受阻（自动解冲突第 ${attemptNum} 次），当前已有解冲突写单正在派出或运行。`,
      };
    }

    const run = _attemptAutoResolveConflictUnlocked({
      owner, entry, cid, intentBranch, kind, targetBranch,
      files, sourceJobId, sourceSlotId, sourceCommit, conflictKey,
      prevAttemptJob, prevFailure, signal, execAgent,
      deliveredInReceipt, plannerDecision,
    });
    inFlightAutoResolves.set(lockKey, run);
    try {
      return await run;
    } finally {
      if (inFlightAutoResolves.get(lockKey) === run) inFlightAutoResolves.delete(lockKey);
    }
  }
  async function onAutoResolveJobFailed(owner, job, { failureReason = '', contradiction = null, signal = undefined, execAgent = null, deliveredInReceipt = false } = {}) {
    if (!owner || !job || !isAutoResolveJob(job)) return null;
    const routing = job.context?.routing ?? job.context ?? {};
    const cid = canonicalIntentId(routing.intent_id ?? job.context?.intent_id ?? intentStore.resolveJobIntentId(owner, job, { aliases }));
    if (!cid) return null;
    const wtRepo = routing.worktree_repo ?? job.context?.worktree_repo ?? null;
    const convBranch = routing.worktree_conv_branch ?? job.context?.worktree_conv_branch ?? null;
    const found = openWorktrees(owner).find(({ entry }) =>
      (convBranch && entry.branch === convBranch) ||
      (wtRepo && sameRealPath(wtRepo, entry.repo)) ||
      (typeof job.cwd === 'string' && withinReal(job.cwd, entry.path)));
    if (!found?.entry) return null;
    const entry = found.entry;
    const intentBranch = routing.worktree_intent_branch ?? job.context?.worktree_intent_branch ?? intentBranchName(entry.branch, cid);
    const conflictKey = typeof routing.auto_resolve_conflict_key === 'string' && routing.auto_resolve_conflict_key.trim()
      ? routing.auto_resolve_conflict_key.trim()
      : null;
    const lockKey = `${realPathKey(entry.repo)}::${entry.branch}::${cid}`;
    const pendingDispatch = inFlightAutoResolves.get(lockKey);
    if (pendingDispatch && dispatchingAutoResolveJobs.has(job.job_id)) {
      // 内联结算不能等待正在等待它的派单；出锁后仍由本函数串行处理失败。
      void pendingDispatch.catch(() => {}).then(() => disposed ? null : onAutoResolveJobFailed(owner, job, {
        failureReason, contradiction, signal, execAgent, deliveredInReceipt: false,
      })).catch(error => ctx.logger?.warn?.(`[codex-conductor] 延后处理自动解冲突失败：${errorText(error)}`));
      return null;
    }
    // 纳入与 attemptAutoResolveConflict 相同的 inFlightAutoResolves 临界区，串行化状态迁移并防过期事件覆写新单。
    while (inFlightAutoResolves.has(lockKey)) {
      await inFlightAutoResolves.get(lockKey).catch(() => {});
      if (disposed) return null;
    }
    const run = (async () => {
      const currentRec = conflictKey
        ? autoResolveStore.getConflict(entry.repo, entry.branch, cid, conflictKey)
        : autoResolveStore.findActiveForIntent(entry.repo, entry.branch, cid);
      if (!currentRec || currentRec.active_job_id !== job.job_id) {
        // 过期事件（已被后续单接管或已清理）：直接忽略，不改状态、不重复派单。
        return null;
      }
      const effectiveContradiction = contradiction || detectAutoResolveContradiction(job);
      if (effectiveContradiction) {
        const effectiveKind = currentRec.kind || routing.auto_resolve_kind || effectiveContradiction.kind || 'intent_to_main';
        const resolved = intentStore.resolve(owner, { aliases });
        const intentObj = resolved.intents.find(i => i.id === cid) ?? null;
        const files = Array.isArray(currentRec.files) && currentRec.files.length
          ? currentRec.files
          : (Array.isArray(job.scope) ? job.scope : []);
        const cleanFiles = sanitizeAutoResolveConflictFiles(files);
        await closeContradictionAutoResolveJob(owner, job, {
          entry,
          cid,
          detail: effectiveContradiction.detail,
          prevAttemptJob: job,
          signal,
        });
        const quoteSnapshot = computeIntentQuoteSnapshot(resolved.intents, cid, currentRec.counterpart_intent_ids ?? []);
        const contraRec = autoResolveStore.markContradictory({
          sessionId: owner,
          repo: entry.repo,
          convBranch: entry.branch,
          intentId: cid,
          intentBranch,
          kind: effectiveKind,
          files: cleanFiles,
          targetBranch: currentRec.target_branch || routing.auto_resolve_target_branch || entry.base_branch,
          sourceJobId: currentRec.source_job_id ?? routing.auto_resolve_source_job_id ?? null,
          sourceSlotId: currentRec.source_slot_id ?? routing.auto_resolve_source_slot_id ?? null,
          sourceCommit: currentRec.source_commit ?? routing.auto_resolve_source_commit ?? null,
          conflictKey: currentRec.conflict_key,
          jobId: job.job_id,
          failureReason: effectiveContradiction.detail || contradictionLabelFor(effectiveKind),
          quoteSnapshot,
          ownerDecisions: cfg.ownerDecisions,
        });
        return await recordAutoResolveContradiction({
          owner,
          entry,
          cid,
          intentBranch,
          intentObj,
          conflictKey: currentRec.conflict_key,
          cleanFiles,
          detail: effectiveContradiction.detail,
          kind: effectiveKind,
          deliveredInReceipt,
          execAgent,
          signal,
          notifiedAt: contraRec?.notified_at ?? currentRec?.notified_at ?? null,
        });
      }
      const failedRec = autoResolveStore.markAttemptFailed({
        repo: entry.repo,
        convBranch: entry.branch,
        intentId: cid,
        conflictKey: currentRec.conflict_key,
        jobId: job.job_id,
        failureReason: failureReason || '自动解冲突未通过',
      });
      if (!failedRec || failedRec.active_job_id !== null) return null;
      const files = Array.isArray(failedRec.files) && failedRec.files.length
        ? failedRec.files
        : (Array.isArray(job.scope) ? job.scope : []);
      const kind = failedRec.kind || routing.auto_resolve_kind || 'intent_to_main';
      const targetBranch = failedRec.target_branch || routing.auto_resolve_target_branch || entry.base_branch;
      return await _attemptAutoResolveConflictUnlocked({
        owner,
        entry,
        cid,
        intentBranch,
        kind,
        targetBranch,
        files,
        sourceJobId: failedRec.source_job_id ?? routing.auto_resolve_source_job_id ?? null,
        sourceSlotId: failedRec.source_slot_id ?? routing.auto_resolve_source_slot_id ?? null,
        sourceCommit: failedRec.source_commit ?? routing.auto_resolve_source_commit ?? null,
        conflictKey: currentRec.conflict_key ?? null,
        prevAttemptJob: job,
        prevFailure: failureReason || failedRec.last_failure || '自动解冲突未通过',
        signal,
        execAgent,
        deliveredInReceipt,
      });
    })();
    inFlightAutoResolves.set(lockKey, run);
    try {
      return await run;
    } finally {
      if (inFlightAutoResolves.get(lockKey) === run) inFlightAutoResolves.delete(lockKey);
    }
  }
  function computeSupersededAutoResolveMap(jobs, jobToIntent) {
    const map = new Map();
    if (!Array.isArray(jobs) || !jobs.length) return map;
    const byId = new Map();
    for (const j of jobs) {
      if (j?.job_id && !j.context?.verification_of) byId.set(j.job_id, j);
    }
    for (const j2 of byId.values()) {
      if (!isAutoResolveJob(j2)) continue;
      if ((j2.execution_status ?? j2.status) !== 'completed') continue;
      if (!CLOSED.includes(j2.verification_status)) continue;
      const i2 = jobToIntent?.get(j2.job_id) ?? canonicalIntentId(j2.context?.routing?.intent_id ?? j2.context?.intent_id);
      const key2 = j2.context?.routing?.auto_resolve_conflict_key ?? j2.context?.auto_resolve_conflict_key ?? null;
      let curParentId = j2.parent_job_id ?? j2.context?.continuation?.parent_job_id ?? j2.context?.routing?.parent_job_id ?? null;
      const seen = new Set([j2.job_id]);
      while (curParentId && !seen.has(curParentId)) {
        seen.add(curParentId);
        const j1 = byId.get(curParentId);
        if (!j1 || !isAutoResolveJob(j1)) break;
        const i1 = jobToIntent?.get(j1.job_id) ?? canonicalIntentId(j1.context?.routing?.intent_id ?? j1.context?.intent_id);
        const key1 = j1.context?.routing?.auto_resolve_conflict_key ?? j1.context?.auto_resolve_conflict_key ?? null;
        if (i1 !== i2 || (key1 && key2 && key1 !== key2)) break;
        if (j1.verification_status === 'needs_changes' || j1.report_status === 'invalid' || j1.report_status === 'missing') {
          map.set(j1.job_id, j2);
        }
        curParentId = j1.parent_job_id ?? j1.context?.continuation?.parent_job_id ?? j1.context?.routing?.parent_job_id ?? null;
      }
    }
    return map;
  }

  // 按目的闸门（只看本目的与传递 depends_on，不看同对话无关目的）：
  // 1) 本目的有效且未作废；2) depends_on 传递闭包无环且所有非作废前置目的都已并入主线；3) 本目的无阻塞槽位（纯 ignored_clash 豁免）；
  // 4) 本目的无在跑的单；5) 本目的无失败且未被成功续接单替代的写单；6) 本目的所有已完成写单都是 verified 或 accepted_deviations。
  const recentSlotBlockers = new Map();
  async function mergeIntentGate(owner, entry, intentId, signal, delivered) {
    const cid = canonicalIntentId(intentId);
    if (!cid) return `目的编号 ${intentId} 无效，暂不合并。`;
    const intentBranch = intentBranchName(entry.branch, cid);
    const jobs = await ownerJobs(owner, signal);
    if (!jobs) return `查不到本对话的派单记录，目的 ${cid} 暂不合并；稍后会自动重试。`;
    const { resolved, jobToIntent } = resolveSessionJobIntentMap(owner, jobs);
    const intentById = new Map(resolved.intents.map(i => [i.id, i]));
    const intent = intentById.get(cid);
    if (!intent) return `找不到目的 ${cid}，暂不合并回 ${entry.base_branch}。`;
    if (intent.lifecycle === 'dropped') return `目的 ${cid} 已作废，不合并回 ${entry.base_branch}。`;

    const allSlots = jobWorktreesFile ? repoJobSlots(entry.repo) : [];
    const slotsForIntent = (targetId) => {
      const targetBranch = intentBranchName(entry.branch, targetId);
      return allSlots.filter(s =>
        s.conv_branch === entry.branch &&
        BLOCKING_SLOT_STATUSES.has(s.status) &&
        (canonicalIntentId(s.intent_id) === targetId ||
          (targetBranch && s.intent_branch === targetBranch) ||
          (s.job_id && jobToIntent.get(s.job_id) === targetId)));
    };

    // 1. 对 depends_on 做带 visited 集合的传递闭包检查，遇环直接拒绝放行。
    const visitedDeps = new Set();
    const stack = [cid];
    const onStack = new Set([cid]);
    const transitiveDeps = [];
    let cycleDesc = null;
    const collectTransitiveDeps = (nodeId) => {
      const node = intentById.get(nodeId);
      for (const rawDep of node?.depends_on ?? []) {
        const depId = canonicalIntentId(rawDep) ?? rawDep;
        if (!depId) continue;
        if (onStack.has(depId)) {
          const idx = stack.indexOf(depId);
          cycleDesc = [...stack.slice(idx), depId].join(' → ');
          return;
        }
        if (visitedDeps.has(depId)) continue;
        visitedDeps.add(depId);
        const depIntent = intentById.get(depId);
        if (depIntent?.lifecycle === 'dropped') continue;
        transitiveDeps.push(depId);
        onStack.add(depId);
        stack.push(depId);
        collectTransitiveDeps(depId);
        stack.pop();
        onStack.delete(depId);
        if (cycleDesc) return;
      }
    };
    collectTransitiveDeps(cid);
    if (cycleDesc) {
      return `目的 ${cid} 的前置依赖存在循环依赖（${cycleDesc}），已拒绝放行合并回 ${entry.base_branch}；请先解除循环依赖关系。`;
    }

    const closedContradictionIds = autoResolveStore.getClosedContradictionJobIds();
    const unmergedDeps = [];
    for (const depId of transitiveDeps) {
      const depIntent = intentById.get(depId);
      if (depIntent?.lifecycle === 'dropped') continue;
      const depBranch = intentBranchName(entry.branch, depId);
      let depBranchExists = false;
      if (depBranch) {
        const depBranchRes = await gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${depBranch}`]);
        if (depBranchRes.spawnError || (depBranchRes.code !== 0 && depBranchRes.code !== 1)) {
          unmergedDeps.push(depId);
          continue;
        }
        depBranchExists = depBranchRes.code === 0;
      }
      if (depBranchExists) {
        const aheadRes = await gitRun(entry.repo, ['rev-list', '--count', `${entry.base_branch}..refs/heads/${depBranch}`]);
        if (aheadRes.spawnError || aheadRes.code !== 0 || (Number(aheadRes.stdout.trim()) || 0) > 0) {
          unmergedDeps.push(depId);
          continue;
        }
      }
      const depJobs = jobs.filter(j => jobToIntent.get(j.job_id) === depId && !closedContradictionIds.has(j.job_id));
      const depExecJobs = depJobs.filter(j => !j.context?.verification_of && (j.execution_status ?? j.status) !== 'cancelled');
      if (depExecJobs.length === 0) {
        unmergedDeps.push(depId);
        continue;
      }
      if (depJobs.some(j => (j.execution_status ?? j.status) === 'running')) {
        unmergedDeps.push(depId);
        continue;
      }
      const depBlockingSlots = [];
      for (const s of slotsForIntent(depId)) {
        if (await isExemptBlockingSlot(s, entry.base_branch)) continue;
        depBlockingSlots.push(s);
      }
      if (depBlockingSlots.length) {
        unmergedDeps.push(depId);
        continue;
      }
      const depUnverifiedWrite = depExecJobs.some(j =>
        j.context?.write === true &&
        (j.execution_status ?? j.status) === 'completed' &&
        !CLOSED.includes(j.verification_status));
      if (depUnverifiedWrite) {
        unmergedDeps.push(depId);
        continue;
      }
      const depFailedWrite = findUnsupersededFailedWriteJobs(depExecJobs, { closedContradictionJobIds: closedContradictionIds }).length > 0;
      if (depFailedWrite) {
        unmergedDeps.push(depId);
        continue;
      }
      let depCommitUnmerged = false;
      for (const j of depExecJobs) {
        if (j.context?.write !== true || !j.worktree_commit) continue;
        const anc = await gitRun(entry.repo, ['merge-base', '--is-ancestor', j.worktree_commit, entry.base_branch]);
        if (anc.code !== 0) {
          depCommitUnmerged = true;
          break;
        }
      }
      if (depCommitUnmerged) unmergedDeps.push(depId);
    }
    if (unmergedDeps.length) {
      return `目的 ${cid} 依赖的前置目的（${unmergedDeps.join('、')}）尚未并入主线 ${entry.base_branch}，待其并入后自动跟进。`;
    }

    // 2. 本目的槽位不能有阻塞状态（与 mergeGate 共用同一豁免判断：纯 ignored_clash 或实时核验通过的 broken_slot_remove_failed）
    const blockingSlots = [];
    for (const s of slotsForIntent(cid)) {
      if (await isExemptBlockingSlot(s, entry.base_branch)) continue;
      blockingSlots.push(s);
    }
    const blocker = slotBlockerMessage(blockingSlots, { owner, repo: entry.repo, intentId: cid, intentBranch,
      baseBranch: entry.base_branch, verifyPaused: cfg.verifyPaused, recent: recentSlotBlockers, delivered });
    if (blocker) return blocker;

    // 3. 本目的无在跑的单（含执行单与核验单）
    const mine = jobs.filter(j => jobToIntent.get(j.job_id) === cid);
    const running = mine.filter(j => (j.execution_status ?? j.status) === 'running').map(j => j.job_id);
    if (running.length) {
      return `目的 ${cid} 还有单在跑（${running.join('、')}），全部${mergeAcceptance}后自动合并回 ${entry.base_branch}。`;
    }
    const pendingDagNodes = cfg.dagDispatch.enabled ? dagPendingNodesForIntent(owner, cid, mine) : [];
    if (pendingDagNodes.length) {
      return `目的 ${cid} 在活跃 DAG 中还有未完成节点（${pendingDagNodes.join('、')}），暂不合并回 ${entry.base_branch}。`;
    }

    // 4. 本目的不能存在失败且尚未被后续成功续接/原地复用单替代的写单（复用 intent.mjs 续接链判定，排除已结案的矛盾解冲突单）
    const failedWrites = findUnsupersededFailedWriteJobs(mine, { closedContradictionJobIds: closedContradictionIds });
    if (failedWrites.length) {
      const failedIds = failedWrites.map(j => j.job_id).join('、');
      const uncontinuable = failedWrites.filter(isUncontinuableFailedJob);
      const continuable = failedWrites.filter(j => !isUncontinuableFailedJob(j));
      if (uncontinuable.length > 0) {
        const actionHints = [...new Set(uncontinuable.map((j) => {
          const retainedSlot = jobWorktreesFile
            ? allJobSlots().find((s) =>
              s &&
              REUSABLE_RETAINED_STATUSES.has(s.status) &&
              (s.job_id === j.job_id || s.retained_job_id === j.job_id))
            : null;
          if (retainedSlot?.path) {
            return `用 codex_run(write: true, intent_id: ${JSON.stringify(cid)}, cwd: ${JSON.stringify(retainedSlot.path)}, ...) 原地复用保留槽位 ${retainedSlot.slot_id} 收尾并${mergeAcceptance}（保留有价值产物、恢复误删文件）`;
          }
          return `用 codex_run(write: true, intent_id: ${JSON.stringify(cid)}, supersedes_job_id: ${JSON.stringify(j.job_id)}, ...) 重做该零产物失败单并${mergeAcceptance}`;
        }))].join('；或');
        if (continuable.length === 0) {
          return `目的 ${cid} 有不可续接的失败写入单（${failedIds}），尚未被后续通过写单替代，暂不合并回 ${entry.base_branch}。` +
            `解除方式：① ${actionHints}；` +
            '② 若该失败单实际属于其他目的且未并入目的分支，可用 codex_intent action=relink 改挂；' +
            '③ 若决定放弃本目的，可用 codex_intent action=drop 作废。';
        }
        const contIds = continuable.map(j => j.job_id).join('、');
        const uncontIds = uncontinuable.map(j => j.job_id).join('、');
        return `目的 ${cid} 有失败且尚未被后续通过写单替代的写入单（${failedIds}），暂不合并回 ${entry.base_branch}。` +
          `解除方式：① 对可续接失败单（${contIds}）用 codex_continue 续接修复，对不可续接失败单（${uncontIds}）${actionHints}；` +
          '② 若该失败单实际属于其他目的且未并入目的分支，可用 codex_intent action=relink 改挂；' +
          '③ 若决定放弃本目的，可用 codex_intent action=drop 作废。';
      }
      return `目的 ${cid} 有失败且尚未被成功续接单替代的写入单（${failedIds}），暂不合并回 ${entry.base_branch}。` +
        `解除方式：① 对失败单用 codex_continue 续接修复并${mergeAcceptance}；② 若该失败单实际属于其他目的且未并入目的分支，可用 codex_intent action=relink 改挂；③ 若决定放弃本目的，可用 codex_intent action=drop 作废。`;
    }

    // 5. 本目的所有已完成写单都是 verified 或 accepted_deviations（#202 跳核的 unreviewed 单必须先被 codex_review 结案）
    const supersededAr = computeSupersededAutoResolveMap(mine, jobToIntent);
    const verifiedSupersededIds = new Set();
    for (const [oldId, supJob] of supersededAr) {
      const oldJob = mine.find(j => j.job_id === oldId);
      if (!oldJob?.worktree_commit || oldJob.report_status === 'invalid' || oldJob.report_status === 'missing') {
        verifiedSupersededIds.add(oldId);
        continue;
      }
      const supVerifiedBase = supJob?.context?.routing?.verification_base
        || supJob?.context?.verification_base
        || supJob?.context?.routing?.worktree_base
        || supJob?.context?.worktree_base
        || null;
      const oldParentRef = oldJob?.context?.routing?.worktree_base
        || oldJob?.context?.worktree_base
        || `${oldJob.worktree_commit}^1`;
      if (supJob?.worktree_commit && supVerifiedBase) {
        const [ancCommit, ancBase, ancOldParent] = await Promise.all([
          gitRun(entry.repo, ['merge-base', '--is-ancestor', oldJob.worktree_commit, supJob.worktree_commit]),
          gitRun(entry.repo, ['merge-base', '--is-ancestor', supVerifiedBase, supJob.worktree_commit]),
          gitRun(entry.repo, ['merge-base', '--is-ancestor', supVerifiedBase, oldParentRef]),
        ]);
        if (ancCommit.code === 0 && ancBase.code === 0 && ancOldParent.code === 0) {
          verifiedSupersededIds.add(oldId);
        }
      }
    }
    const open = mine.filter(j =>
      !j.context?.verification_of &&
      j.context?.write === true &&
      (j.execution_status ?? j.status) === 'completed' &&
      !CLOSED.includes(j.verification_status) &&
      !verifiedSupersededIds.has(j.job_id) &&
      !closedContradictionIds.has(j.job_id));
    const ids = (isNc) => open.filter(j => (j.verification_status === 'needs_changes') === isNc).map(j => j.job_id);
    const [flagged, waiting] = [ids(true), ids(false)];
    return [
      waiting.length && (cfg.verifyPaused
        ? `目的 ${cid} 还有写入单未验收（${waiting.join('、')}），按执行报告用 codex_review 逐单结案后自动合并回 ${entry.base_branch}。`
        : `目的 ${cid} 还有写入单未核验结案（${waiting.join('、')}），全部核验通过后自动合并回 ${entry.base_branch}。`),
      flagged.length && `目的 ${cid} 有写入单记为 needs_changes，挡着合并回 ${entry.base_branch}：${flagged.join('、')}。` +
        (cfg.verifyPaused ? '修正后按执行报告重新验收。' : '修正并重新核验，或由后续单修正后对原单记 accepted_deviations 后会自动合并。'),
    ].filter(Boolean).join('') || undefined;
  }
  function collectConversationJobsById(jobs, entry) {
    const byId = new Map();
    for (const job of jobs) {
      if (!job?.job_id || job.context?.verification_of || job.context?.write !== true) continue;
      if (!cfg.worktree.perJob) {
        const route = job.context.routing ?? job.context;
        const belongs = route.worktree_job_id
          ? route.worktree_conv_branch === entry.branch
          : route.worktree_branch === entry.branch && sameRealPath(route.worktree_path, entry.path);
        if (!belongs || !sameRealPath(route.worktree_repo, entry.repo) || !withinReal(job.cwd, route.worktree_path)) continue;
      }
      const declaredScope = Array.isArray(job.scope_paths) && job.scope_paths.length
        ? job.scope_paths
        : (Array.isArray(job.scope) ? job.scope : []);
      byId.set(job.job_id, {
        job_id: job.job_id,
        status: job.status,
        execution_status: job.execution_status,
        verification_status: job.verification_status,
        write: job.context?.write,
        worktree_commit: job.worktree_commit,
        worktree_commits: job.worktree_commits,
        worktree_commit_error: Boolean(job.worktree_commit_error),
        needs_manual_review: job.needs_manual_review,
        scope: declaredScope,
        cwd: job.cwd || entry.path,
        worktreePath: job.context?.worktree_path || job.context?.routing?.worktree_path || entry.path,
        convPath: entry.path,
      });
    }
    return byId;
  }
  async function collectAuditContext(owner, entry, intentId, signal) {
    const jobs = await ownerJobs(owner, signal).catch(() => null);
    const { resolved, jobToIntent } = resolveSessionJobIntentMap(owner, Array.isArray(jobs) ? jobs : []);
    const supersededAr = computeSupersededAutoResolveMap(Array.isArray(jobs) ? jobs : [], jobToIntent);
    const jobsById = new Map();
    if (Array.isArray(jobs)) {
      for (const job of jobs) {
        if (!job?.job_id || job.context?.verification_of) continue;
        const declaredScope = Array.isArray(job.scope_paths) && job.scope_paths.length
          ? job.scope_paths
          : (Array.isArray(job.scope) ? job.scope : []);
        const writableRoots = Array.isArray(job.task_options?.writable_roots) ? job.task_options.writable_roots : [];
        const supJob = supersededAr.get(job.job_id) ?? null;
        const supVerifiedBase = supJob
          ? (supJob.context?.routing?.verification_base || supJob.context?.verification_base || supJob.context?.routing?.worktree_base || supJob.context?.worktree_base || null)
          : null;
        jobsById.set(job.job_id, {
          job_id: job.job_id,
          status: job.execution_status ?? job.status,
          verification_status: job.verification_status,
          write: job.context?.write,
          auto_resolve: isAutoResolveJob(job),
          worktree_commit: job.worktree_commit || null,
          worktree_base: job.context?.routing?.worktree_base || job.context?.worktree_base || null,
          verification_base: job.context?.routing?.verification_base || job.context?.verification_base || null,
          ...(supJob ? {
            superseded_by: supJob.job_id,
            superseded_by_commit: supJob.worktree_commit || null,
            ...(supVerifiedBase ? { superseded_by_verification_base: supVerifiedBase } : {}),
          } : {}),
          intent_id: jobToIntent.get(job.job_id) ?? null,
          scope: declaredScope,
          writableRoots,
          cwd: job.cwd || entry.path,
          worktreePath: job.context?.worktree_path || job.context?.routing?.worktree_path || entry.path,
          convPath: entry.path,
        });
      }
    }
    const allowedIntents = computeAllowedIntents(resolved.intents, intentId);
    const commitAttribution = repoIntentCommits(entry.repo);
    return { jobsById, jobToIntent, allowedIntents, commitAttribution };
  }
  async function mergeIntent(owner, found, intentId, signal, {
    skipReconcile = false,
    afterReview = false,
    activeIntents = new Set(),
    mergedIntents = new Set(),
    mergedResults = null,
    execAgent = null,
    deliveredInReceipt = false,
  } = {}) {
    const cid = canonicalIntentId(intentId);
    if (!cid || activeIntents.has(cid) || mergedIntents.has(cid)) return { line: '' };
    activeIntents.add(cid);
    try {
      const intentBranch = intentBranchName(found.entry.branch, cid);
      if (jobWorktreesFile && !skipReconcile) {
        await reconcileJobSlots({ repos: [found.entry.repo], signal }).catch(() => {});
      }
      // 同目的两单冲突（job_to_intent）因矛盾进入「等你」后，在用户补充原话 resetContradiction 时，
      // 源冲突槽位仍为 status==='conflict'；在 mergeIntentGate 拦下之前先重入同一套自动解冲突重试机制。
      if (jobWorktreesFile && intentBranch) {
        const arEntry = autoResolveStore.get(found.entry.repo, found.entry.branch, cid);
        const j2iRecs = Object.values(arEntry?.conflicts ?? {}).filter((r) =>
          r && typeof r === 'object' && r.kind === 'job_to_intent' && (r.status === 'reset' || r.status === 'contradictory'));
        if (j2iRecs.length) {
          const conflictSlots = repoJobSlots(found.entry.repo).filter((s) =>
            s && s.status === 'conflict' && s.conv_branch === found.entry.branch &&
            (s.intent_branch === intentBranch || canonicalIntentId(s.intent_id) === cid));
          const matchedSlots = new Set();
          for (const rec of j2iRecs) {
            const matchedSlot = conflictSlots.find((s) => matchesJobToIntentConflictSlot(rec, s));
            if (!matchedSlot) continue;
            matchedSlots.add(matchedSlot);
            const ar = await attemptAutoResolveConflict({
              owner,
              entry: found.entry,
              intentId: cid,
              intentBranch,
              kind: 'job_to_intent',
              targetBranch: rec.target_branch || matchedSlot.branch,
              files: Array.isArray(rec.files) && rec.files.length ? rec.files : (matchedSlot.conflict_files ?? []),
              sourceJobId: rec.source_job_id ?? matchedSlot.job_id ?? null,
              sourceSlotId: rec.source_slot_id ?? matchedSlot.slot_id ?? null,
              sourceCommit: rec.source_commit ?? matchedSlot.commit ?? null,
              conflictKey: rec.conflict_key ?? null,
              signal,
              execAgent,
              deliveredInReceipt,
            });
            if (ar?.line) {
              return {
                result: {
                  status: ar.status === 'contradictory_jobs' ? 'blocked' : 'conflict',
                  ...(ar.reason ? { reason: ar.reason } : {}),
                  files: ar.files ?? rec.files ?? [],
                  auto_resolve: ar,
                },
                line: ar.line,
              };
            }
          }
          // 历史矛盾/重置记录与当前冲突槽位对不上（例如池槽位已被新任务复用）时，
          // 按新冲突走正常首次自动解冲突，不借用旧记录的 conflict_key / 分支 / 文件 / sourceJobId。
          for (const slot of conflictSlots) {
            if (matchedSlots.has(slot) || !slot.branch) continue;
            const ar = await attemptAutoResolveConflict({
              owner,
              entry: found.entry,
              intentId: cid,
              intentBranch,
              kind: 'job_to_intent',
              targetBranch: slot.branch,
              files: Array.isArray(slot.conflict_files) ? slot.conflict_files : [],
              sourceJobId: slot.job_id ?? null,
              sourceSlotId: slot.slot_id ?? null,
              sourceCommit: slot.commit ?? null,
              signal,
              execAgent,
              deliveredInReceipt,
            });
            if (ar?.line) {
              return {
                result: {
                  status: ar.status === 'contradictory_jobs' ? 'blocked' : 'conflict',
                  ...(ar.reason ? { reason: ar.reason } : {}),
                  files: ar.files ?? slot.conflict_files ?? [],
                  auto_resolve: ar,
                },
                line: ar.line,
              };
            }
          }
        }
      }
      const waiting = await mergeIntentGate(owner, found.entry, cid, signal, afterReview && deliveredInReceipt);
      if (waiting) return { line: waiting };
      const { jobsById, jobToIntent, allowedIntents, commitAttribution } = await collectAuditContext(owner, found.entry, cid, signal);
      const result = await withRepoLock(found.entry.repo, async () => {
        let hasReferencingSlot = false;
        if (jobWorktreesFile) {
          const refSlots = repoJobSlots(found.entry.repo).filter(s =>
            s.status !== 'idle' && (
              s.intent_branch === intentBranch ||
              (s.conv_branch === found.entry.branch && canonicalIntentId(s.intent_id) === cid)
            ));
          for (const s of refSlots) {
            if (s.status === 'retained' && await isExemptBlockingSlot(s, found.entry.base_branch)) continue;
            hasReferencingSlot = true;
            break;
          }
        }
        return mergeIntentToMain({
          repo: found.entry.repo,
          intentBranch,
          baseBranch: found.entry.base_branch,
          intentId: cid,
          convPath: found.entry.path,
          jobsById,
          commitAttribution,
          allowedIntents,
          jobToIntent,
          deleteBranch: !hasReferencingSlot,
        });
      }).catch(error => ({ status: 'error', message: error.message }));
      if (result.status === 'conflict') {
        const ar = await attemptAutoResolveConflict({
          owner,
          entry: found.entry,
          intentId: cid,
          intentBranch,
          kind: 'intent_to_main',
          targetBranch: found.entry.base_branch,
          files: result.files ?? [],
          signal,
          execAgent,
          deliveredInReceipt,
        });
        if (ar?.line) {
          return { result: { ...result, auto_resolve: ar }, line: ar.line };
        }
      }
      const line = intentMergeLine(found.entry, cid, intentBranch, result);
      if (['blocked', 'conflict', 'error'].includes(result.status)) {
        mergeHealthStore.recordIntentMerge(owner, found.entry, cid, intentBranch, result, line);
        return { result, line };
      }
      if (['merged', 'nothing'].includes(result.status)) {
        if (result.status === 'merged' && result.before_head && result.commit) {
          recordPluginMainHeadAdvance(found.entry.repo, result.before_head, result.commit);
        }
        mergedIntents.add(cid);
        mergedResults?.set(cid, { result, line });
        mergeHealthStore.clearIntentMerge(owner, found.entry.repo, cid, aliases.predecessors(owner));
        autoResolveStore.clearIntent(found.entry.repo, found.entry.branch, cid);
        const lines = line ? [line] : [];
        // 成功后让依赖它的目的重新判断能否合并
        if (result.status === 'merged') {
          const resolved = intentStore.resolve(owner, { aliases });
          const dependents = resolved.intents.filter(i =>
            i.lifecycle === 'active' &&
            Array.isArray(i.depends_on) &&
            i.depends_on.includes(cid) &&
            !activeIntents.has(i.id) &&
            !mergedIntents.has(i.id));
          for (const dep of dependents) {
            const depBranch = intentBranchName(found.entry.branch, dep.id);
            const exists = depBranch
              ? (await gitRun(found.entry.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${depBranch}`])).code === 0
              : false;
            if (!exists) continue;
            const depMerged = await mergeIntent(owner, found, dep.id, signal, {
              skipReconcile: true,
              activeIntents,
              mergedIntents,
              mergedResults,
              execAgent,
              deliveredInReceipt,
            }).catch(error => ({ line: `前置目的 ${cid} 并入后跟进合并目的 ${dep.id} 出错：${error.message}` }));
            if (depMerged?.line) lines.push(depMerged.line);
          }
        }
        return { result, line: lines.join('\n') };
      }
      return { result, line };
    } finally {
      activeIntents.delete(cid);
    }
  }
  async function mergeConversation(owner, found, signal, { skipReconcile = false } = {}) {
    if (jobWorktreesFile && !skipReconcile) {
      await reconcileJobSlots({ repos: [found.entry.repo], signal }).catch(() => {});
    }
    const { line: waiting, jobsById } = await mergeGate(owner, found.entry, signal);
    if (waiting) return { line: waiting };
    const result = await withRepoLock(found.entry.repo, () => mergeWorktree(found.entry, { jobsById, perJob: cfg.worktree.perJob }))
      .catch(error => ({ status: 'error', message: error.message }));
    const line = result.blocked_commit ? result.message : mergeLine(found.entry, result);
    const mergeAt = new Date().toISOString();
    saveWorktree(found.key, {
      ...found.entry,
      last_merge: result.status === 'nothing'
        ? { status: 'nothing', at: mergeAt }
        : { ...result, at: mergeAt },
    });
    if (['blocked', 'conflict', 'error'].includes(result.status)) {
      recordPendingLegacyConv(found.entry.repo, found.entry.branch, true, result.status);
      mergeHealthStore.recordConversationMerge(owner, found.entry, result, line);
    } else if (['merged', 'nothing'].includes(result.status)) {
      if (result.status === 'merged' && result.before_head && result.commit) {
        recordPluginMainHeadAdvance(found.entry.repo, result.before_head, result.commit);
      }
      recordPendingLegacyConv(found.entry.repo, found.entry.branch, false, result.status);
      mergeHealthStore.clearConversationMerge(owner, found.entry.repo, aliases.predecessors(owner));
    }
    return { result, line };
  }
  async function retryBlockedConversationMerges({ repos = null, signal = undefined } = {}) {
    if (!worktreesFile || !cfg.worktree.repos.length) return;
    const retryable = mergeHealthStore.retryableConversationEntries(repos);
    if (!retryable.length) return;
    const all = readWorktrees();
    for (const item of retryable) {
      if (signal?.aborted) break;
      const latestOwner = lastSuccessor(aliases, item.sessionId) || item.sessionId;
      const ids = new Set([latestOwner, item.sessionId, ...aliases.predecessors(latestOwner)]);
      const match = Object.entries(all).find(([key, entry]) =>
        entry?.status === 'open' &&
        ids.has(key.slice(0, key.indexOf('::'))) &&
        sameRealPath(entry.repo, item.repo));
      if (!match) {
        mergeHealthStore.clearConversationMerge(item.sessionId, item.repo, [...ids]);
        continue;
      }
      const [key, entry] = match;
      await mergeConversation(latestOwner, { key, entry }, signal, { skipReconcile: true }).catch(() => {});
    }
  }
  async function retryBlockedIntentMerges({ repos = null, signal = undefined } = {}) {
    if (!worktreesFile || !cfg.worktree.repos.length) return;
    const retryable = mergeHealthStore.retryableIntentEntries(repos);
    if (!retryable.length) return;
    const all = readWorktrees();
    for (const item of retryable) {
      if (signal?.aborted) break;
      const cid = canonicalIntentId(item.intent_id);
      if (!cid) continue;
      const latestOwner = lastSuccessor(aliases, item.sessionId) || item.sessionId;
      const ids = new Set([latestOwner, item.sessionId, ...aliases.predecessors(latestOwner)]);
      const match = Object.entries(all).find(([key, entry]) =>
        entry?.status === 'open' &&
        ids.has(key.slice(0, key.indexOf('::'))) &&
        sameRealPath(entry.repo, item.repo));
      if (!match) {
        mergeHealthStore.clearIntentMerge(item.sessionId, item.repo, cid, [...ids]);
        continue;
      }
      const resolved = intentStore.resolve(latestOwner, { aliases });
      const targetIntent = resolved.intents.find(i => i.id === cid);
      if (!targetIntent || targetIntent.lifecycle === 'dropped') {
        mergeHealthStore.clearIntentMerge(item.sessionId, item.repo, cid, [...ids]);
        continue;
      }
      const [key, entry] = match;
      await mergeIntent(latestOwner, { key, entry }, cid, signal, { skipReconcile: true }).catch(() => {});
    }
  }
  // codex_review 记为结案后调用：
  // - 仅当写入单实际绑定了目的分支 worktree_intent_branch 时，触发按目的合并 mergeIntent（互不阻塞）；
  // - 其余单（无 worktree_intent_branch 的旧路径 per-job 单或 conv_wt 单，哪怕被 relink 到某个目的）保持 mergeConversation 逻辑。
  async function afterReview(owner, source, signal, execAgent = null) {
    if (!cfg.worktree.repos.length || !owner || typeof source.cwd !== 'string') return undefined;
    const convBranch = source.context?.routing?.worktree_conv_branch ?? source.context?.worktree_conv_branch;
    const wtRepo = source.context?.routing?.worktree_repo ?? source.context?.worktree_repo;
    const found = openWorktrees(owner).find(({ entry }) =>
      withinReal(source.cwd, entry.path) ||
      (convBranch && entry.branch === convBranch) ||
      (wtRepo && sameRealPath(wtRepo, entry.repo)));
    if (!found) return undefined;
    const rawIntentBranch = source.context?.routing?.worktree_intent_branch ?? source.context?.worktree_intent_branch;
    const explicitIntentBranch = typeof rawIntentBranch === 'string' && rawIntentBranch.trim() ? rawIntentBranch.trim() : null;
    if (explicitIntentBranch) {
      const branchParts = explicitIntentBranch.split('/');
      const branchIntentId = branchParts.length >= 3 && branchParts[0] === 'intent'
        ? canonicalIntentId(branchParts[2])
        : null;
      const sourceIntentId = branchIntentId || canonicalIntentId(
        source.context?.routing?.intent_id ?? source.context?.intent_id ?? intentStore.resolveJobIntentId(owner, source, { aliases }),
      );
      if (sourceIntentId) {
        if (isAutoResolveJob(source)) {
          autoResolveStore.clearActiveJob({
            repo: found.entry.repo,
            convBranch: found.entry.branch,
            intentId: sourceIntentId,
            jobId: source.job_id,
          });
        }
        return (await mergeIntent(owner, found, sourceIntentId, signal, {
          afterReview: true,
          execAgent,
          deliveredInReceipt: isDeliveredToConflictOwner(owner, { deliveredInReceipt: Boolean(execAgent), execAgent, signal }),
        }).catch(error => ({ line: `目的 ${sourceIntentId} 自动合并出错：${error.message}` }))).line;
      }
    }
    return (await mergeConversation(owner, found, signal).catch(error => ({ line: `自动合并出错：${error.message}` }))).line;
  }
  if (cfg.worktree.repos.length) registerTool({
    name: 'codex_worktree',
    description: (cfg.worktree.perJob
      ? `本对话的 git worktree（仓库：${cfg.worktree.repos.join('、')}，已开启每单独立 worktree 模式）。每张写入单运行在独立槽位 _j/<n> 并在完成后自动并回对话分支，全部${mergeAcceptance}后自动合并回原分支，平时不用调用。`
      : `本对话的 git worktree（仓库：${cfg.worktree.repos.join('、')}）。新对话在这些仓库里的写入单自动放进本对话专用的 worktree，${mergeAcceptance}后自动合并回原分支，平时不用调用。`) +
      `status 查看本对话的 worktree、未合并的提交、独立任务槽位和上次合并结果。merge 在冲突解决或原目录处理好之后重试合并（闸门照旧：没有在跑的单、无冲突/未并回槽位、写入单都已${mergeAcceptance}）。` +
      'close 在本对话的工作全部结束时收尾：先合并，再安全回收空闲槽位、拆资料链接、删除 worktree 和已合并的分支。放弃本对话的改动只能由用户决定，不在这里做。',
    presentCall: (a) => ({ card: 'generic', kind: a?.action === 'status' ? 'read' : 'execute', title: `本对话的 worktree · ${a?.action ?? 'status'}` }),
    parameters: { type: 'object', additionalProperties: false, properties: {
      action: { type: 'string', enum: ['status', 'merge', 'close'] },
      repo: { type: 'string', description: '只处理这个仓库的 worktree；省略时处理本对话全部的。' },
    }, required: ['action'] },
    output: DATA_OUTPUT,
    async execute(args, exec) {
      const owner = exec?.agent?.id;
      if (!owner || !worktreesFile) throw new Error('codex_worktree: 需要当前会话 ID 和插件状态目录');
      const all = readWorktrees();
      const ids = new Set([owner, ...aliases.predecessors(owner)]);
      const mine = Object.entries(all).filter(([key, entry]) => ids.has(key.slice(0, key.indexOf('::'))) &&
        (!args.repo || sameRealPath(entry.repo, args.repo))).map(([key, entry]) => ({ key, entry }));
      if (!mine.length) return { status: 'none', note: '本对话没有 worktree 记录：它还没在配置的仓库里派过写入单，或者在原目录工作。' };
      const items = [];
      for (const found of mine) {
        const { entry } = found;
        if (args.action === 'status' || entry.status !== 'open') {
          let jobSlots;
          if (entry.status === 'open' && jobWorktreesFile) {
            await reconcileJobSlots({ repos: [entry.repo], includeOrphans: args.action === 'status', signal: exec?.signal }).catch(() => {});
            const rawSlots = repoJobSlots(entry.repo).filter(s => s.conv_branch === entry.branch || (s.session_owner && ids.has(s.session_owner)));
            if (rawSlots.length) {
              jobSlots = await Promise.all(rawSlots.map(async s => ({
                slot_id: s.slot_id, path: s.path, status: s.status, branch: s.branch, job_id: s.job_id,
                ...(s.retained_reason ? { retained_reason: s.retained_reason } : {}),
                ...(s.retained_detail ? { retained_detail: s.retained_detail } : {}),
                ...(s.conflict_files?.length ? { conflict_files: s.conflict_files } : {}),
                ...(await jobWorktreeStatus(s, { baseBranch: entry.base_branch || baseBranchForSlot(s) }).catch(() => ({}))),
              })));
            }
          }
          let intentBranches;
          if (entry.status === 'open') {
            if (args.action === 'status') {
              await findPendingLegacyConvs(owner, { entries: [found], signal: exec?.signal }).catch(() => {});
            }
            const listed = await listIntentBranches(entry.repo, entry.branch).catch(() => []);
            if (listed.length) {
              intentBranches = await Promise.all(listed.map(async ({ branch, intentId: iid }) => {
                const cnt = await gitRun(entry.repo, ['rev-list', '--count', `${entry.base_branch}..refs/heads/${branch}`]).catch(() => ({ code: 1, stdout: '' }));
                return { intent_id: iid, branch, ahead: cnt.code === 0 ? (Number(cnt.stdout.trim()) || 0) : -1 };
              }));
            }
          }
          items.push({ repo: entry.repo, status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}),
            ...(entry.status === 'open' ? { path: entry.path, branch: entry.branch, base_branch: entry.base_branch, ...(await worktreeStatus(entry)) } : {}),
            ...(intentBranches?.length ? { intent_branches: intentBranches } : {}),
            ...(jobSlots ? { job_slots: jobSlots } : {}),
            ...(entry.last_merge ? { last_merge: entry.last_merge } : {}) });
          continue;
        }
        if (args.action === 'close' && !rawExistsSync(entry.path)) {
          const closed = await withRepoLock(entry.repo, async () => {
            let registry;
            try { registry = readJobWorktrees(true); }
            catch { return { status: 'blocked', reason: 'slots_unknown', message: '无法读取槽位登记，拒绝关闭。' }; }
            const slots = Object.values(registry.slots).filter(s => s && sameRealPath(s.repo, entry.repo) &&
              (s.conv_branch === entry.branch || (s.session_owner && ids.has(s.session_owner)) ||
                (s.conv_path && sameRealPath(s.conv_path, entry.path))));
            if (slots.length) return { status: 'blocked', reason: 'job_slots_retained', message: '仍有槽位归属该对话，拒绝关闭。' };
            if ([...startingWrites].some(w => withinReal(w.cwd, entry.path)) ||
                [...geminiWrites].some(cwd => withinReal(cwd, entry.path)) ||
                [...activeGeminiWrites.values()].some(w => ids.has(w.session))) {
              return { status: 'blocked', reason: 'active_jobs', message: '仍有启动中或清理未确认的写作任务，拒绝关闭。' };
            }
            const running = await listAllRunnerJobs({}, exec?.signal);
            if (!running.ok || !running.complete) return { status: 'blocked', reason: 'jobs_unknown', message: '无法完整核验活动任务，拒绝关闭。' };
            const unknownJob = running.jobs.find(job => isStartOutcomeUnknown(job) &&
              !job.context?.owner && !job.cwd &&
              !(job.context?.routing?.worktree_conv_branch ?? job.context?.worktree_conv_branch) &&
              !(job.context?.routing?.worktree_repo ?? job.context?.worktree_repo));
            if (unknownJob) return { status: 'blocked', reason: 'jobs_unknown',
              message: `任务 ${unknownJob.job_id} 状态未知且无法判定归属，拒绝关闭。` };
            const active = running.jobs.some(job => ((job.execution_status ?? job.status) === 'running' || isStartOutcomeUnknown(job)) &&
              (ids.has(job.context?.owner) || (job.cwd && withinReal(job.cwd, entry.path)) ||
                ((job.context?.routing?.worktree_conv_branch ?? job.context?.worktree_conv_branch) === entry.branch &&
                  sameRealPath(job.context?.routing?.worktree_repo ?? job.context?.worktree_repo, entry.repo))));
            if (active) return { status: 'blocked', reason: 'active_jobs', message: '仍有活动任务或清理未确认任务，拒绝关闭。' };
            const result = await missingWorktreeCloseStatus(entry);
            if (result.status === 'closed') saveWorktree(found.key, { ...entry, status: 'closed', reason: result.reason });
            return result;
          });
          items.push({ repo: entry.repo, action: 'close', ...closed });
          continue;
        }
        const merged = await mergeConversation(owner, found, exec?.signal);
        const listedIntents = await listIntentBranches(entry.repo, entry.branch).catch(() => []);
        const intentMergeResults = [];
        const activeIntents = new Set();
        const mergedIntents = new Set();
        const mergedResults = new Map();
        for (const { intentId: iid } of listedIntents) {
          const cid = canonicalIntentId(iid) || iid;
          if (mergedIntents.has(cid)) continue;
          const im = await mergeIntent(owner, found, iid, exec?.signal, {
            skipReconcile: true,
            activeIntents,
            mergedIntents,
            mergedResults,
            execAgent: exec?.agent,
            deliveredInReceipt: isDeliveredToConflictOwner(owner, { deliveredInReceipt: Boolean(exec?.agent), execAgent: exec?.agent, signal: exec?.signal }),
          }).catch(error => ({ result: { status: 'error', message: error.message }, line: `目的 ${iid} 合并出错：${error.message}` }));
          intentMergeResults.push({ intent_id: cid, ...(im.result ?? {}), ...(im.line ? { note: im.line } : {}) });
        }
        for (let idx = 0; idx < intentMergeResults.length; idx++) {
          const r = intentMergeResults[idx];
          if ((!r.status || !['merged', 'nothing'].includes(r.status)) && mergedResults.has(r.intent_id)) {
            const cascaded = mergedResults.get(r.intent_id);
            intentMergeResults[idx] = {
              intent_id: r.intent_id,
              ...(cascaded.result ?? {}),
              ...(cascaded.line ? { note: cascaded.line } : {}),
            };
          }
        }
        const hasUnmergedIntent = intentMergeResults.some(r => !r.status || !['merged', 'nothing'].includes(r.status));
        const canRecoverBrokenClose = args.action === 'close' &&
          merged.result?.status === 'error' &&
          merged.result?.reason === 'missing_dot_git' &&
          merged.result?.ahead === 0;
        if (args.action === 'merge' || !merged.result || (!['merged', 'nothing'].includes(merged.result.status) && !canRecoverBrokenClose) || hasUnmergedIntent) {
          const notes = [merged.line, ...intentMergeResults.map(r => r.note)].filter(Boolean).join('\n');
          items.push({
            repo: entry.repo,
            action: 'merge',
            ...(merged.result ?? {}),
            ...(intentMergeResults.length ? { intent_merges: intentMergeResults } : {}),
            note: notes || '没有需要合并的提交。',
          });
          continue;
        }
        // close 前确认本对话无任何活跃/冲突/保留槽位，并安全移除本对话空闲槽位（不碰其他活跃对话）。
        if (jobWorktreesFile) {
          const slotCloseCheck = await withRepoLock(entry.repo, async () => {
            const mineSlots = repoJobSlots(entry.repo).filter(s => s.conv_branch === entry.branch);
            const ownChecks = mineSlots.map(s => ({
              slot: s,
              own: checkSlotOwnership({
                slotPath: s.path,
                slot: s,
                stateDir: stateDirectory ?? '',
                inRegistry: true,
                fsOps: currentRawFs(),
              }),
            }));
            for (const { slot: s, own } of ownChecks) {
              if (!own.allowed) {
                ctx.logger?.warn?.(`[codex-conductor] codex_worktree(close) 跳过槽位 ${s.slot_id}（${s.path}）：${formatOwnershipBlock(own)}，不执行物理删除。`);
                if (own.reason === 'foreign_marker') deleteJobSlotRecord(s.repo, s.slot_id);
              }
            }
            const ownedSlots = ownChecks.filter(x => x.own.allowed).map(x => x.slot);
            const busy = ownedSlots.filter(s => BLOCKING_SLOT_STATUSES.has(s.status) || Boolean(s.owner) || (Array.isArray(s.verify_job_ids) && s.verify_job_ids.length > 0));
            if (busy.length) return { blocked: busy.map(s => `${s.slot_id}(${s.status})`) };
            for (const s of ownedSlots) {
              const rem = await recycleSlotWorktree(s, {
                activeVerifications: s.verify_job_ids ?? [],
                remove: true,
                _logger: ctx.logger,
              }).catch(error => ({ status: 'retained', reason: error.message }));
              if (rem.status === 'removed') deleteJobSlotRecord(s.repo, s.slot_id);
              else {
                saveJobSlot({
                  ...s, status: 'retained', retained_reason: rem.reason || 'remove_failed',
                  retained_detail: retainedDetailFrom(rem),
                  conflict_files: Array.isArray(rem.files) ? rem.files : (s.conflict_files ?? []),
                });
                return { blocked: [`${s.slot_id}(${rem.reason || 'retained'})`] };
              }
            }
            return { blocked: [] };
          });
          if (slotCloseCheck.blocked.length) {
            items.push({ repo: entry.repo, action: 'close', status: 'blocked', reason: 'job_slots_retained',
              note: `以下独立任务槽位尚未安全清理，已中止 close：${slotCloseCheck.blocked.join('、')}。` });
            continue;
          }
        }
        const closed = await withRepoLock(entry.repo, () => closeWorktree({ ...entry, delivery_paths: entry.delivery_paths ?? [] },
          { _logger: ctx.logger })).catch(error => ({ status: 'error', message: error.message }));
        if (closed.status === 'closed') {
          saveWorktree(found.key, { ...entry, status: 'closed' });
          pendingLegacyConvCache.delete(pendingLegacyConvKey(entry.repo, entry.branch));
          mergeHealthStore.clearConversationMerge(owner, entry.repo, [...ids]);
        }
        items.push({ repo: entry.repo, action: 'close', merge: (canRecoverBrokenClose ? '' : merged.line) || '没有需要合并的提交。', ...closed });
      }
      return { status: 'ok', worktrees: items };
    },
  });

  registerTool({
    name: 'codex_purpose',
    description: '只记录或更新本对话“这件事”的一句话主题（限 18 个字以内），同时把 DSH 侧栏标题改为这个主题（不会再被自动标题覆盖）。' +
      '本工具只记对话级主题，新增、补充或管理对话内的具体目的一律用 codex_intent，不要用 codex_purpose 记目的。' +
      '开新对话首轮明确主题后、或主题调整时调用；首次设置时可传 parent_session_id 关联同一项目里的来源对话。',
    presentCall: (a) => ({ card: 'generic', kind: 'execute', title: `记录对话主题${a?.purpose ? ` · ${String(a.purpose).slice(0, 18)}` : ''}` }),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        purpose: { type: 'string', description: '本对话“这件事”的一句话主题，限 18 个字以内（不要用来记具体目的，具体目的用 codex_intent）。' },
        parent_session_id: { type: 'string', description: '可选：来源/父对话 ID，仅可在首次设置主题时填写，且必须是同一项目里已存在的对话。' },
      },
      required: ['purpose'],
    },
    output: DATA_OUTPUT,
    async execute(args, exec) {
      const owner = exec?.agent?.id;
      if (!owner || !stateDirectory) throw new Error('codex_purpose: 需要当前会话 ID 和插件状态目录');
      const cleanPurpose = normalizePurpose(args?.purpose);
      const cwd = exec?.agent?.session?.header?.cwd ?? ctx.get?.('sessions')?.get?.(owner)?.header?.cwd ?? '';
      const { project } = findGitRoot(cwd);
      let parentId;
      if (args?.parent_session_id !== undefined) {
        if (typeof args.parent_session_id !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/.test(args.parent_session_id.trim())) {
          throw new Error('codex_purpose: parent_session_id 无效。');
        }
        const candidate = args.parent_session_id.trim();
        if (purposeStore.get(owner)) {
          throw new Error('codex_purpose: parent_session_id 只能在首次设置目的时填写，不能后续修改。');
        }
        if (candidate === owner) {
          throw new Error('codex_purpose: parent_session_id 不能指向当前会话自己。');
        }
        const matched = await findSameProjectConversation({
          targetSessionId: candidate,
          currentSessionId: owner,
          cwd,
          stateDirectory,
          purposeStore,
          mergeHealthStore,
          aliases,
          ctx,
          conductor,
          signal: exec?.signal,
        });
        if (!matched) {
          throw new Error(`codex_purpose: parent_session_id (${candidate}) 不存在或不属于当前项目，无法设为父会话。`);
        }
        parentId = candidate;
      }
      const saved = purposeStore.set(owner, {
        purpose: cleanPurpose,
        project: project || null,
        ...(parentId !== undefined ? { parentId } : {}),
      });
      let renamed = false;
      let renameError;
      const controller = ctx.get?.('sessionController');
      if (typeof controller?.rename === 'function') {
        try {
          await controller.rename({ sessionId: owner, title: saved.purpose });
          renamed = true;
        } catch (error) {
          renameError = errorText(error);
        }
      }
      return {
        status: 'ok',
        session_id: owner,
        purpose: saved.purpose,
        project: saved.project,
        parentId: saved.parentId,
        updatedAt: saved.updatedAt,
        renamed,
        ...(renameError ? { rename_error: renameError } : {}),
      };
    },
  });

  const INTENT_ACTION_PARAMS = {
    open: ['action', 'source_utterance', 'quote', 'tag', 'depends_on'],
    append: ['action', 'intent_id', 'source_utterance', 'quote'],
    drop: ['action', 'intent_id', 'source_utterance', 'quote'],
    relink: ['action', 'job_id', 'intent_id'],
    decide: ['action', 'intent_id', 'decision', 'reason', 'conflict_key'],
    list: ['action'],
  };

  registerTool({
    name: 'codex_intent',
    description: '管理当前对话内的多个目的（严禁改写用户原话，所有目的都必须直接引用用户发言原话）：' +
      'open 新开一个目的（只收 source_utterance/quote/tag/depends_on，无自由正文参数；quote 必须是该条原话子串，tag ≤12 字且是 quote 的按序子序列；一句话里有两件能各自独立完成的事时，即使未写“目的 1/2”，也分别 open 两个目的；若这句话里还有同时作用于多个目的的说明，例如冲突时怎么合并，开目的时要把这段原话分别 append 到每个受影响的目的）；' +
      'append 向已有目的追加补充原话（含用户回答针对某目的的提问、以“目的 N …”补充具体取值/要求，或同一句话中同时作用于多个目的的共用说明，先 append 再带 intent_id 派单；只追加不改不删）；' +
      'drop 引用用户说“不做了”的原话将目的标为作废；' +
      'relink 把某个 job_id 改挂到另一个目的；' +
      'decide 仅 ownerDecisions=planner 时用：为当前矛盾记录规划端选择 decision 和理由 reason，自动重试；绝不写入用户原话。' +
      'list 查看本对话各目的及按真实任务和合并事实算出的状态。' +
      '开新目的后把回执里的“记为目的 N：<tag>”回显在回复第一行。',
    presentCall: (a) => ({
      card: 'generic',
      kind: a?.action === 'list' ? 'read' : 'execute',
      title: `管理目的 · ${a?.action ?? 'list'}${a?.intent_id ? ` ${a.intent_id}` : ''}${a?.tag ? ` ${String(a.tag).slice(0, 12)}` : ''}`,
    }),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['open', 'append', 'drop', 'relink', 'decide', 'list'], description: '操作类型：open / append / drop / relink / decide / list。' },
        source_utterance: { type: 'string', description: 'open/append/drop 可选：用户原话编号（如 u1、u2），默认最新一条用户发言 uN；若最新一条只是“好的/继续”等确认词，把 source_utterance 指回前面真正说明需求的那条 uN。' },
        quote: { type: 'string', description: 'open/append/drop 可选：必须是 source_utterance 原话的字面子串（仅做空白归一化比较），选最直接说出“要做什么+对什么”的原话片段；不传则取整句。' },
        tag: { type: 'string', description: '仅 open 可选：≤12 字短标签，必须是 quote 中按先后顺序出现的字（子序列），尽量覆盖动作和对象（避免“好的/继续/搞定”等纯语气词或空泛词）；不传则取 quote 前 12 字。' },
        depends_on: { type: 'array', items: { type: 'string' }, description: '仅 open 可选：前置依赖的已有目的 ID 列表（如 ["I1"]）。' },
        intent_id: { type: 'string', description: 'append/drop/relink/decide 必填：目的 ID（如 I1）。' },
        decision: { type: 'string', description: 'decide 必填：规划端选定的具体合并方式，单独记录，不是用户原话。' },
        reason: { type: 'string', description: 'decide 必填：选择理由。' },
        conflict_key: { type: 'string', description: 'decide 可选：存在多个矛盾时指定冲突键。' },
        job_id: { type: 'string', description: 'relink 必填：要改挂归属目的的 runner job_id。' },
      },
      required: ['action'],
    },
    output: DATA_OUTPUT,
    async execute(args, exec) {
      const owner = exec?.agent?.id;
      if (!owner || !stateDirectory) throw new Error('codex_intent: 需要当前会话 ID 和插件状态目录');
      const action = args?.action;
      if (!Object.hasOwn(INTENT_ACTION_PARAMS, action)) {
        throw new Error('codex_intent: action 必须是 open、append、drop、relink、decide 或 list。');
      }
      const allowedKeys = INTENT_ACTION_PARAMS[action];
      const extraKeys = Object.keys(args ?? {}).filter((k) => !allowedKeys.includes(k));
      if (extraKeys.length) {
        throw new Error(`codex_intent(${action}): 不接受参数 ${extraKeys.join('、')}；只允许 ${allowedKeys.join('、')}。`);
      }

      if (action !== 'list') {
        const executionOwner = await resolveExecutionOwner(owner, exec?.agent);
        if (!executionOwner || executionOwner.id !== owner || !isExecutionOwner(owner, exec?.agent)) {
          throw new Error(`codex_intent: 当前会话已交接或不是最新属主，不能修改目的；请到 ${lastSuccessor(aliases, owner) ?? owner} 继续。`);
        }
      }

      const resolveUtterance = async (sourceUtterance) => {
        const utterances = await readSessionUtterances({
          exec,
          ctx,
          sessionId: owner,
          autoMessage: cfg.autoResume?.message,
        });
        if (!utterances.length) {
          throw new Error('codex_intent: 当前会话里没有找到用户本人的发言记录，无法引用原话。');
        }
        if (sourceUtterance === undefined) return utterances[utterances.length - 1];
        if (typeof sourceUtterance !== 'string' || !UTTERANCE_ID_RE.test(sourceUtterance.trim())) {
          throw new Error(`codex_intent: source_utterance 无效（应为 u1、u2 等）；当前可用范围：u1–u${utterances.length}。`);
        }
        const target = `u${Number.parseInt(UTTERANCE_ID_RE.exec(sourceUtterance.trim())[1], 10)}`;
        const found = utterances.find((item) => item.u === target);
        if (!found) {
          throw new Error(`codex_intent: 找不到用户原话 ${target}；当前共有 ${utterances.length} 条用户发言（u1–u${utterances.length}）。`);
        }
        return found;
      };

      if (action === 'decide') {
        if (cfg.ownerDecisions !== 'planner') throw new Error('codex_intent: decide 仅支持 ownerDecisions=planner。');
        const cid = canonicalIntentId(args.intent_id);
        const matches = autoResolveStore.findContradictoryForSession([owner, ...aliases.predecessors(owner)])
          .filter(({ entry, conflict }) => entry.intent_id === cid && (!args.conflict_key || conflict.conflict_key === args.conflict_key));
        if (matches.length !== 1) throw new Error('codex_intent: 需要唯一待决定矛盾；多个矛盾请指定 conflict_key。');
        const { entry: arEntry, conflict } = matches[0];
        const liveEntry = openWorktrees(owner).find(({ entry }) => entry.branch === arEntry.conv_branch && sameRealPath(entry.repo, arEntry.repo))?.entry;
        if (!liveEntry) throw new Error('codex_intent: 找不到当前矛盾对应的工作区。');
        const plannerDecision = intentStore.decide(owner, {
          intent_id: cid, decision: args.decision, reason: args.reason,
          repo: arEntry.repo, conflict_key: conflict.conflict_key, kind: conflict.kind,
        }, { aliases });
        const retry = await attemptAutoResolveConflict({
          owner, entry: liveEntry,
          intentId: cid, intentBranch: arEntry.intent_branch, kind: conflict.kind, targetBranch: conflict.target_branch,
          files: conflict.files, sourceJobId: conflict.source_job_id, sourceSlotId: conflict.source_slot_id,
          sourceCommit: conflict.source_commit, conflictKey: conflict.conflict_key,
          plannerDecision, execAgent: exec?.agent, signal: exec?.signal, deliveredInReceipt: true,
        });
        return { status: 'ok', action, session_id: owner, intent_id: cid, planner_decision: plannerDecision,
          echo: `规划端已代你决定：${plannerDecision.decision}（${plannerDecision.reason}）`, retry };
      }
      if (action === 'open') {
        const utterance = await resolveUtterance(args.source_utterance);
        const intent = intentStore.open(owner, {
          utterance,
          quote: args.quote,
          tag: args.tag,
          depends_on: args.depends_on ?? [],
        }, { aliases });
        const echo = intentEchoLine(intent);
        return { status: 'ok', action: 'open', session_id: owner, intent, echo };
      }
      if (action === 'append') {
        const utterance = await resolveUtterance(args.source_utterance);
        const intent = intentStore.append(owner, {
          intent_id: args.intent_id,
          utterance,
          quote: args.quote,
        }, { aliases });
        // 若本目的或将其列为对方目的的其他目的处于“矛盾等你”终态，原话新增后重置尝试次数并清除矛盾等待态，供下次合并重新自动解冲突。
        const sessionIds = [owner, ...aliases.predecessors(owner)];
        const contradictoryItems = autoResolveStore.findContradictoryForSession(sessionIds);
        if (contradictoryItems.length) {
          const resolvedAfterAppend = intentStore.resolve(owner, { aliases });
          for (const { entry: arEntry, conflict } of contradictoryItems) {
            const snap = conflict?.contradiction_quote_snapshot;
            const referencesAppended = arEntry.intent_id === intent.id ||
              (Array.isArray(snap?.counterparts) && snap.counterparts.some(cp => cp?.intent_id === intent.id)) ||
              (Array.isArray(conflict?.counterpart_intent_ids) && conflict.counterpart_intent_ids.includes(intent.id));
            if (!referencesAppended && !hasQuoteSnapshotChanged(resolvedAfterAppend.intents, snap)) continue;
            autoResolveStore.resetContradiction({
              repo: arEntry.repo,
              convBranch: arEntry.conv_branch,
              intentId: arEntry.intent_id,
              conflictKey: conflict.conflict_key,
            });
            const latestOwnerForClear = lastSuccessor(aliases, owner) ?? owner;
            const mhEntries = Object.values(mergeHealthStore?.all?.() || {});
            const hasContraHealth = mhEntries.some(e =>
              e && canonicalIntentId(e.intent_id) === arEntry.intent_id &&
              e.repo && sameRealPath(e.repo, arEntry.repo) &&
              (e.reason === 'auto_resolve_contradictory_intents' || e.reason === 'auto_resolve_contradictory_jobs'));
            if (hasContraHealth) {
              mergeHealthStore.clearIntentMerge(latestOwnerForClear, arEntry.repo, arEntry.intent_id, aliases.predecessors(latestOwnerForClear));
            }
          }
        }
        const echo = intentEchoLine(intent);
        return { status: 'ok', action: 'append', session_id: owner, intent, echo };
      }
      if (action === 'drop') {
        const utterance = await resolveUtterance(args.source_utterance);
        const intent = intentStore.drop(owner, {
          intent_id: args.intent_id,
          utterance,
          quote: args.quote,
        }, { aliases });
        const affectedDownstream = [];
        for (const { entry } of openWorktrees(owner)) {
          mergeHealthStore.clearIntentMerge(owner, entry.repo, intent.id, aliases.predecessors(owner));
          autoResolveStore.clearIntent(entry.repo, entry.branch, intent.id);
          // 不删除已作废目的分支（不丢用户工作），但检查是否有下游目的分支已包含该作废目的的未并入提交。
          const droppedBranch = intentBranchName(entry.branch, intent.id);
          const droppedCommitSet = new Set();
          const attrMap = repoIntentCommits(entry.repo);
          for (const [sha, rec] of Object.entries(attrMap)) {
            if (canonicalIntentId(rec?.intent_id) === intent.id) droppedCommitSet.add(sha);
          }
          if (droppedBranch) {
            const dbExists = (await gitRun(entry.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${droppedBranch}`]).catch(() => ({ code: 1 }))).code === 0;
            if (dbExists) {
              const dbList = await gitRun(entry.repo, ['rev-list', `${entry.base_branch}..refs/heads/${droppedBranch}`]).catch(() => ({ code: 1, stdout: '' }));
              if (dbList.code === 0) {
                for (const sha of dbList.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
                  droppedCommitSet.add(sha);
                }
              }
            }
          }
          if (droppedCommitSet.size > 0) {
            const listed = await listIntentBranches(entry.repo, entry.branch).catch(() => []);
            for (const { branch: otherBranch, intentId: otherId } of listed) {
              const canonOther = canonicalIntentId(otherId) || otherId;
              if (canonOther === intent.id) continue;
              const otherList = await gitRun(entry.repo, ['rev-list', `${entry.base_branch}..refs/heads/${otherBranch}`]).catch(() => ({ code: 1, stdout: '' }));
              if (otherList.code !== 0) continue;
              let overlap = 0;
              for (const sha of otherList.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
                if (droppedCommitSet.has(sha)) overlap += 1;
              }
              if (overlap > 0) {
                affectedDownstream.push({
                  intent_id: canonOther,
                  branch: otherBranch,
                  repo: entry.repo,
                  commits: overlap,
                });
              }
            }
          }
        }
        const warning = affectedDownstream.length
          ? `注意：未删除目的 ${intent.id} 的分支（保留现场不丢工作），但以下下游目的分支已包含 ${intent.id} 的未并入主线提交，后续并入主线时提交审计将拒绝这些提交：${affectedDownstream.map(d => `${d.intent_id}（${d.branch}，含 ${d.commits} 个提交）`).join('、')}。`
          : undefined;
        const echo = `${intentEchoLine(intent)}（已作废）`;
        return {
          status: 'ok',
          action: 'drop',
          session_id: owner,
          intent,
          echo,
          ...(warning ? { warning, note: warning, affected_downstream_branches: affectedDownstream } : {}),
        };
      }
      if (action === 'relink') {
        if (typeof args.job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args.job_id.trim())) {
          throw new Error('codex_intent: job_id 无效。');
        }
        const jobId = args.job_id.trim();
        const job = await conductor.waitJob(jobId, 0, exec?.signal);
        if (unknownState(job) || !job?.context?.owner) {
          throw new Error(`codex_intent: 找不到任务 ${jobId} 或任务状态未知，无法改挂。`);
        }
        if (!owns(owner, job.context.owner)) {
          throw new Error(`codex_intent: 任务 ${jobId} 不属于当前会话（含交接链），不能改挂。`);
        }
        const targetIntentId = canonicalIntentId(args.intent_id);
        if (targetIntentId) {
          const openWts = openWorktrees(owner);
          const findOpenWt = (repoPath) => openWts.find(({ entry }) => repoPath && sameRealPath(entry.repo, repoPath))?.entry ?? null;
          const candidates = [...findJobIntentCommits(jobId)].map(rec => ({ ...rec, kind: 'intent' }));
          const rawJobRepo = job.context?.routing?.worktree_repo ?? job.context?.worktree_repo ?? null;
          const matchedWt = findOpenWt(rawJobRepo)
            || (typeof job.cwd === 'string' ? openWts.find(({ entry }) => withinReal(job.cwd, entry.path))?.entry ?? null : null);
          const jobRepo = rawJobRepo || matchedWt?.repo || null;
          const jobIntentBranch = job.context?.routing?.worktree_intent_branch ?? job.context?.worktree_intent_branch ?? null;
          const jobIntentId = canonicalIntentId(job.context?.routing?.intent_id ?? job.context?.intent_id) || null;
          if (job.worktree_commit && jobRepo && jobIntentBranch) {
            candidates.push({
              kind: 'intent',
              repo: jobRepo,
              sha: job.worktree_commit,
              job_id: jobId,
              intent_id: jobIntentId,
              intent_branch: jobIntentBranch,
            });
          } else if (job.worktree_commit && jobRepo && !jobIntentBranch) {
            const routingBranch = job.context?.routing?.worktree_branch;
            const topBranch = job.context?.worktree_branch;
            const jobConvBranch = job.context?.routing?.worktree_conv_branch ?? job.context?.worktree_conv_branch
              ?? (typeof routingBranch === 'string' && routingBranch.startsWith('conv/') ? routingBranch : null)
              ?? (typeof topBranch === 'string' && topBranch.startsWith('conv/') ? topBranch : null)
              ?? matchedWt?.branch
              ?? null;
            if (jobConvBranch) {
              candidates.push({
                kind: 'conv',
                repo: jobRepo,
                sha: job.worktree_commit,
                job_id: jobId,
                intent_id: null,
                branch: jobConvBranch,
              });
            }
          }
          for (const rec of candidates) {
            const isConv = rec.kind === 'conv';
            const wt = findOpenWt(rec.repo) || (openWts.length === 1 ? openWts[0].entry : null);
            const repoPath = rec.repo || wt?.repo;
            const branch = isConv
              ? rec.branch
              : (rec.intent_branch || (wt && rec.intent_id ? intentBranchName(wt.branch, rec.intent_id) : null));
            if (!repoPath || !branch || !rec.sha) continue;
            const recIntentId = isConv
              ? null
              : (canonicalIntentId(rec.intent_id) || canonicalIntentId(branch.split('/')[2]) || null);
            if (!isConv && recIntentId && recIntentId === targetIntentId) continue;
            const branchLabel = isConv ? '旧对话分支' : '目的分支';
            const branchCheck = await gitRun(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).catch(() => ({ code: -1, spawnError: true, stderr: 'git rev-parse 异常' }));
            if (branchCheck.spawnError || (branchCheck.code !== 0 && branchCheck.code !== 1)) {
              throw new Error(`codex_intent: 无法核验${branchLabel} ${branch}（${branchCheck.stderr || `退出码 ${branchCheck.code}`}），拒绝改挂到 ${targetIntentId}。`);
            }
            if (branchCheck.code !== 0) continue;
            const onBranchCheck = await gitRun(repoPath, ['merge-base', '--is-ancestor', rec.sha, `refs/heads/${branch}`]).catch(() => ({ code: -1, spawnError: true, stderr: 'git merge-base 异常' }));
            if (onBranchCheck.spawnError || (onBranchCheck.code !== 0 && onBranchCheck.code !== 1)) {
              throw new Error(`codex_intent: 无法核验提交 ${rec.sha.slice(0, 8)} 是否在${branchLabel} ${branch} 上（${onBranchCheck.stderr || `退出码 ${onBranchCheck.code}`}），拒绝改挂到 ${targetIntentId}。`);
            }
            if (onBranchCheck.code !== 0) continue;
            const baseBranch = wt?.base_branch || null;
            const mergedRef = isConv ? `refs/heads/${branch}` : rec.sha;
            let alreadyOnMain = false;
            if (baseBranch) {
              const mainCheck = await gitRun(repoPath, ['merge-base', '--is-ancestor', mergedRef, baseBranch]).catch(() => ({ code: -1, spawnError: true, stderr: 'git merge-base 异常' }));
              if (mainCheck.spawnError || (mainCheck.code !== 0 && mainCheck.code !== 1)) {
                throw new Error(`codex_intent: 无法核验${branchLabel} ${branch} 是否已合并回主线 ${baseBranch}（${mainCheck.stderr || `退出码 ${mainCheck.code}`}），拒绝改挂到 ${targetIntentId}。`);
              }
              alreadyOnMain = mainCheck.code === 0;
            }
            if (!alreadyOnMain) {
              if (isConv) {
                throw new Error(
                  `codex_intent: 任务 ${jobId} 已有提交（${rec.sha.slice(0, 8)}）并入尚未完全合并回主线的旧对话分支 ${branch}，` +
                  `拒绝改挂到 ${targetIntentId}。请先让旧对话分支合并回主线，或者不要改挂。`,
                );
              }
              throw new Error(
                `codex_intent: 任务 ${jobId} 已有提交（${rec.sha.slice(0, 8)}）并入尚未合并回主线的目的分支 ${branch}${recIntentId ? `（目的 ${recIntentId}）` : ''}，` +
                `拒绝改挂到 ${targetIntentId}。请先将该目的合并回主线、在原目的下处理，或作废原目的后再操作。`,
              );
            }
          }
        }
        const linked = intentStore.relink(owner, { job_id: jobId, intent_id: args.intent_id }, { aliases });
        const echo = intentEchoLine(linked.intent);
        return { status: 'ok', action: 'relink', session_id: owner, ...linked, echo };
      }
      const utterances = await readSessionUtterances({
        exec,
        ctx,
        sessionId: owner,
        autoMessage: cfg.autoResume?.message,
      });
      const snapshot = await buildSessionIntents({
        sessionId: owner,
        stateDirectory,
        intentStore,
        mergeHealthStore,
        autoResolveStore,
        aliases,
        ctx,
        conductor,
        activeGeminiWrites: [...activeGeminiWrites.values()],
        pendingLegacyConvs: getCachedPendingLegacyConvs(owner),
        signal: exec?.signal,
      });
      return {
        status: 'ok',
        action: 'list',
        latest_utterance: utterances.length ? utterances[utterances.length - 1].u : null,
        ...snapshot,
      };
    },
  });

  registerTool({
    name: 'codex_derive_session',
    description: '从当前对话非破坏性地派生一个同项目新对话，用于独立并行推进新目的。' +
      '不会冻结原对话，也不改原对话的标题、Goal、LoopX 绑定或 handover 交接链；血缘仅记在目的账本的 parentId 里。' +
      '会自动以相同 cwd 和 agentPreset 创建新会话、设置目的与标题、导出原对话全文入口并发送首条消息让新对话立刻开工。',
    presentCall: (a) => ({ card: 'generic', kind: 'execute', title: `派生新目的${a?.purpose ? ` · ${String(a.purpose).slice(0, 18)}` : ''}` }),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        purpose: { type: 'string', description: '新对话的一句话目的，限 18 个字以内，会作为新对话标题。' },
        task: { type: 'string', description: '新目的的完整描述，尽量保留用户原话。' },
        context: { type: 'string', description: '针对新目的写的背景摘要，要写明已知结论、关键路径、和原对话的分工边界。' },
        base: { type: 'string', enum: ['main'], description: "新对话的基准分支，目前只支持 'main'（默认 'main'）；首次写入时自动懒建独立 conv 分支。" },
      },
      required: ['purpose', 'task', 'context'],
    },
    output: DATA_OUTPUT,
    async execute(args, exec) {
      return await deriveSession({
        ctx,
        from: exec?.agent?.id,
        parentAgent: exec?.agent,
        args,
        stateDirectory,
        purposeStore,
        intentStore,
        mergeHealthStore,
        autoResolveStore,
        activeGeminiWrites: [...activeGeminiWrites.values()],
        conductor,
        aliases,
        workspaces,
        sessionRead: () => Boolean(ctx.tools?.get?.('session_read')),
      });
    },
  });

  registerTool({
    name: 'codex_conversations',
    description: '只读列出当前对话所在项目（同一 git 根，无 git 时同一 cwd）里的其他对话：会话 ID、一句话目的、状态、最后活动时间、未并回提交数，以及各对话的目的摘要（intents：标签与状态）。' +
      '传入 query 时按目的和标题模糊匹配并排序。适合定位旧对话、了解同项目其他对话在做什么以避免重复或冲突改动；只读参考，不能把别的对话的目的挂到当前对话上。',
    presentCall: (a) => ({ card: 'generic', kind: 'read', title: `查询同项目对话${a?.query ? ` · ${String(a.query).slice(0, 18)}` : ''}` }),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '可选：按对话目的或标题模糊匹配并按相关度排序。' },
      },
    },
    output: DATA_OUTPUT,
    async execute(args, exec) {
      const owner = exec?.agent?.id;
      if (!owner || !stateDirectory) throw new Error('codex_conversations: 需要当前会话 ID 和插件状态目录');
      if (args?.query !== undefined && typeof args.query !== 'string') {
        throw new Error('codex_conversations: query 必须是字符串。');
      }
      const cwd = exec?.agent?.session?.header?.cwd ?? ctx.get?.('sessions')?.get?.(owner)?.header?.cwd ?? '';
      const result = await listProjectConversations({
        currentSessionId: owner,
        cwd,
        query: args?.query ?? '',
        stateDirectory,
        purposeStore,
        intentStore,
        mergeHealthStore,
        aliases,
        ctx,
        conductor,
        getPendingLegacyConvs: (sid) => getCachedPendingLegacyConvs(sid),
        signal: exec?.signal,
      });
      return { status: 'ok', ...result };
    },
  });

  registerTool({
    name: 'codex_watch',
    description: '为当前会话登记安静的原生后台观察：attention 仅在失败、受阻、报告异常等重要变化时通知；all 也通知开始/正常完成。' +
      '空闲时只观察 Harness 内存任务表，不反复启动 Codex 或唤醒模型。首次符合条件的变化后结束，需要继续观察可再调用。' +
      '停止这个观察任务只停止观察，不取消 Codex。任务本身原有的结束通知仍保留。',
    presentCall: () => ({ card: 'generic', kind: 'read', title: '安静观察 Codex' }),
    parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['attention', 'all'] } } },
    output: DATA_OUTPUT,
    async execute({ mode = 'attention' } = {}, exec) {
      if (!['attention', 'all'].includes(mode)) throw new Error('codex_watch: mode 无效');
      const jobs = ctx.get?.('jobs');
      const owner = exec?.agent?.id;
      if (!jobs || !owner) throw new Error('codex_watch: 需要 Harness 原生后台任务服务与当前会话 ID');
      const label = `Codex 安静观察 · ${mode}`;
      const existing = jobs.list(owner).find((j) => j.owner === owner && j.kind === 'codex-watch' && j.label === label && ['running', 'stopping'].includes(j.status));
      if (existing) return { status: 'watching', background_job_id: existing.id, reused: true, mode };
      const snapshot = () => new Map(jobs.list(owner).filter((j) => j.owner === owner && j.kind === 'codex').flatMap((j) => {
        const id = /^Codex ([^\s·]+)/.exec(j.label ?? '')?.[1];
        return id ? [[j.id, { job_id: id, status: j.status }]] : [];
      }));
      let baseline = snapshot();
      const id = jobs.start({ owner, kind: 'codex-watch', label, outputLimitBytes: 32768,
        run(handle) {
          let stopped = false;
          let timer;
          let wake;
          const done = (async () => {
            handle.updateProgress('等待重要状态变化；无变化不唤醒模型');
            while (!stopped) {
              const current = snapshot();
              const changes = [...current].filter(([id, item]) => baseline.get(id)?.status !== item.status);
              for (const [id, item] of baseline) if (!current.has(id)) changes.push([id, { ...item, status: 'no_longer_listed' }]);
              baseline = current;
              const alerts = [];
              for (const [backgroundId, item] of changes) {
                if (mode === 'attention' && ['running', 'stopping'].includes(item.status)) continue;
                // 当前查询有界完成后再退出观察；不取消正在执行的 Codex。
                const value = withReport(await conductor.waitJob(item.job_id, 0));
                const closed = CLOSED.includes(value.verification_status);
                const attention = !closed && (!['running', 'completed', 'cancelled'].includes(value.status) ||
                  (value.status === 'completed' && (value.review_status === 'needs_attention' ||
                    ['needs_changes', 'invalid'].includes(value.verification_status))));
                if (mode === 'all' || attention) alerts.push({ job_id: item.job_id, background_job_id: backgroundId,
                  status: value.status, summary: value.report?.summary ?? value.error ?? summaryLine(value),
                  blocking: value.blocking, verification_status: value.verification_status, next: nextStep(value, undefined, undefined, cfg) });
              }
              if (stopped) break;
              if (alerts.length) return { status: 'completed', detail: `${alerts.length} 个重要状态变化`,
                result: JSON.stringify({ changes: alerts, note: '观察已结束；完整结果用 codex_output，多轮汇总用 codex_summary。' }, null, 2) };
              await new Promise((resolve) => { wake = resolve; timer = setTimeout(resolve, 1000); });
              wake = undefined;
            }
            return { status: 'killed', detail: '已停止观察，Codex 继续运行', result: '仅停止观察；没有取消任何 Codex 任务。' };
          })();
          return { done, cancel: () => { stopped = true; clearTimeout(timer); wake?.(); } };
        },
      });
      return { status: 'watching', background_job_id: id, mode, note: '无变化不通知；停止该后台观察不会取消 Codex。' };
    },
  });

  const runtime = registerRuntimeTool({ ctx, conductor, moduleUrl: import.meta.url, loadedIdentity,
    profileFile: cfg.runtimeProfileFile,
    loadedFile: stateDirectory ? path.join(stateDirectory, 'loaded.json') : '',
    activeDispatches: () => dispatching, dispatchGeneration: () => dispatchGeneration });
  registerPanel({ ctx, cfg, selftestDirectory: stateDirectory ?? '', conductor, runtime, plannerFile, plannerInjected, executorFile: cfg.executorPromptFile, geminiHistoryFile,
    pendingNotices: () => [...heldNotices.values()].reduce((count, messages) => count + messages.length, 0),
    history: () => history.snapshot(), handover: () => {
      const { sessions, threshold } = history.snapshot();
      return autoHandover.snapshot(sessions, threshold);
    }, autoAnswer,
    overview: ({ days, signal }) => buildWorkspaceOverview({
      stateDirectory: stateDirectory ?? '', purposeStore, intentStore, mergeHealthStore, aliases, ctx, conductor, days,
      activeGeminiWrites: [...activeGeminiWrites.values()],
      getPendingLegacyConvs: (sid) => getCachedPendingLegacyConvs(sid),
      signal,
    }),
    sessionIntents: ({ sessionId, signal }) => buildSessionIntents({
      sessionId, stateDirectory: stateDirectory ?? '', intentStore, mergeHealthStore, autoResolveStore, aliases, ctx, conductor,
      activeGeminiWrites: [...activeGeminiWrites.values()],
      pendingLegacyConvs: getCachedPendingLegacyConvs(sessionId),
      signal,
    }),
    deriveSession: ({ sessionId, task }) => steerDeriveSession({ ctx, sessionId, task }),
    answerHandover: async (id, accept) => {
      const value = autoHandover.answer(id, accept);
      // 会话此刻正停着（没有回合在跑）就不等下一个回合边界，马上按自动交接的流程走。
      const agent = accept ? ctx.get?.('agents')?.get?.(id) : undefined;
      if (agent?.status === 'idle') await autoHandover.observe(agent, history.observe(agent));
      return value;
    } });

  const geminiText = (value) => {
    let summary = '';
    if (value.status === 'failed') {
      const reason = errorText(value.timeout_kind || value.error || value.last_event_type || value.status)
        .replace(/^gemini_write: /, '').replace(/\s+/g, ' ').slice(0, 160);
      summary = `Gemini 写作失败（${reason}），` + (!value.rolled_back
        ? `目标未确认回滚。下一步：${value.next}`
        : value.draft_path
          ? `目标已回滚；草稿已保留在 ${value.draft_path}。下一步：gemini_write(reuse_draft=${JSON.stringify(value.draft_path)}, output=..., sources=..., 同样的写作要求) 复用这份草稿重新校验落盘；不要改用别的工具把草稿当普通文件搬运。`
          : '目标已回滚；没有可复用草稿。下一步：处理 error 后，按同样的写作要求重新 gemini_write。');
    }
    return (summary ? `${summary}\n` : '') + JSON.stringify(value, null, 2);
  };
  const recentGeminiWriteRefusals = new Map();
  if (cfg.gemini) registerTool({
    name: 'gemini_write',
    description: '把教程、文档正文交给本机官方 agy 的 Gemini 写入单个文件，一章一章做；源码改动和素材笔记用 codex_run。' +
      '插件读取并内联 sources，内容会发送给 Google；同目录有可写 Codex 任务运行或排队、或任务查询失败时拒绝。' +
      'max_chars 是正文硬上限，目标为上限的 80% 向下取整；首次超限自动压缩一次，两次调用共用 timeoutSeconds 预算，仍超限时请拆章。' +
      '正文增量或 write_file 事件后才启用 idleTimeoutSeconds，之后任意 stdout 字节续期；启动和思考阶段只受 timeoutSeconds 总上限约束。回执含 stdout_bytes/event_count/event_types/last_event_type/last_progress_s/timeout_kind，不记录事件正文。' +
      'reuse_draft 仅接受插件草稿目录内 .md，跳过 agy，沿用校验与回滚，超限直接拒绝；成功正文禁止规划端读取或搜索，交 Codex 核对。' +
      '返回 attempts 和每次正文字数 attempt_chars；最终 failed 时恢复目标原内容，原先不存在则删除目标。' +
      '可选 frontmatter 由插件校验、生成并去除模型重复块，不计入字数。结束后列出快照改动与范围外写入；completed 后仍需对照素材核对内容。',
    presentCall: (args) => ({ card: 'generic', kind: 'execute', title: `Gemini 写作 · ${args?.output ?? ''}` }),
    parameters: { type: 'object', properties: {
      prompt: { type: 'string', minLength: 10, description: '本章的写作要求，至少 10 个字符。' },
      sources: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' },
        description: '1–20 个已有素材文件，绝对路径或相对任务目录；总大小最多 1 MiB，由插件读取并内联。' },
      output: { type: 'string', description: '唯一目标文件，绝对路径或相对任务目录；必须在任务目录内且不能与素材相同。' },
      cwd: { type: 'string', description: '任务目录，解析规则同 codex_run；Windows 路径或 /mnt/<盘符>/...。' },
      model: { type: 'string', description: cfg.gemini.forceModel ? `配置已固定为 ${cfg.gemini.model}，传入值会被忽略。` : `默认 ${cfg.gemini.model}。` },
      effort: { type: 'string', enum: ['low', 'medium', 'high'], description: cfg.gemini.forceEffort ? `配置已固定为 ${cfg.gemini.effort || '模型名自带的档位'}，传入值会被忽略。`
        : `默认 ${cfg.gemini.effort || '不传，由模型名决定'}。` },
      max_chars: { type: 'integer', minimum: 1, description: '正文 Unicode 码点硬上限，含标题、Markdown 标记、标点、空白及换行；目标为 floor(上限 × 0.8)，首次超限自动压缩一次；传 frontmatter 时元数据不计数。' +
        (cfg.gemini.defaultMaxChars ? `不传时默认 ${cfg.gemini.defaultMaxChars}。` : '') },
      overwrite: { type: 'boolean', description: '目标已存在时必须显式传 true；默认不覆盖。' },
      background: { type: 'boolean', description: '默认后台：登记为 Harness 后台任务后立即返回 background_job_id，写完由完成通知或 job_output 送回同样的回执，期间可以继续规划。传 false 才前台等到写完再返回；没有后台任务服务或同目录正忙时也按前台执行。' },
      reuse_draft: { type: 'string', description: '失败回执的 draft_path：只接受插件 gemini-drafts 目录内 .md，与 output/sources 分开；跳过 agy，按本次参数重新校验、落盘，超 max_chars 直接拒绝，不自动压缩。' },
      intent_id: { type: 'string', description: '本写作单归属的目的编号（如 I1）。尚无目的或现有目的已完成/待合并时需先调 codex_intent(action="open") 开新目的；仅当恰好有 1 个未完成工作状态的目的时可省略并自动归属，其余情况必填。' },
      frontmatter: { type: 'object', additionalProperties: false, required: ['title', 'tags'],
        description: '启用后由插件生成七字段 YAML；title 和至少一个非空 tags 必填，单值最多 200 个 Unicode 字符且禁止换行和控制字符；仅 tags/aliases 可用字符串数组，aliases 允许空数组；不传则保留原有正文处理。',
        properties: {
          created: { type: 'string', maxLength: 200, description: '缺省当前本地时间 YYYY-MM-DDTHH:MM。' },
          updated: { type: 'string', maxLength: 200, description: '缺省当前本地时间 YYYY-MM-DDTHH:MM。' },
          title: { type: 'string', minLength: 1, maxLength: 200, description: '必填的非空笔记标题。' },
          type: { type: 'string', enum: ['daily-note', 'project', 'topic', 'moc', 'resource', 'inbox', 'archive'], description: '缺省 resource。' },
          status: { type: 'string', enum: ['active', 'draft', 'review', 'done', 'archived'], description: '缺省 draft。' },
          tags: { anyOf: [{ type: 'string', minLength: 1, maxLength: 200 },
            { type: 'array', minItems: 1, items: { type: 'string', minLength: 1, maxLength: 200 } }], description: '必填，至少一个非空标签。' },
          aliases: { anyOf: [{ type: 'string', maxLength: 200 },
            { type: 'array', items: { type: 'string', maxLength: 200 } }], description: '缺省 []，允许空数组。' },
        } },
    }, required: ['prompt', 'sources', 'output'] },
    output: { schema: DATA_OUTPUT.schema, render: (_args, value) => [{ type: 'text', text: geminiText(value) }] },
    async execute(input, exec) {
      const { background, intent_id: rawIntentId, ...args } = input ?? {};
      const cwd = taskCwd(args, sessionCwd(exec), cfg.workspaces);
      // 只预检池里还有可用账号；账号由 geminiWrite 每次启动 agy 前向 dsh-agy-link 租用（gemini.accountPool）。
      if (cfg.gemini.accountPool) poolAccount(cfg.gemini.accountPool, cfg.gemini.forceModel ? cfg.gemini.model : args.model ?? cfg.gemini.model, undefined, { modelCatalog: cfg.gemini.modelCatalog });
      const owner = exec?.agent?.id;
      const resolvedIntentId = await resolveDispatchIntentId({
        owner,
        intentId: rawIntentId,
        write: true,
        tool: 'gemini_write',
        signal: exec?.signal,
        exec,
        cwd,
        scope: typeof args.output === 'string' && args.output.trim()
          ? [path.isAbsolute(args.output) ? args.output : (cwd ? path.resolve(cwd, args.output) : args.output)]
          : [],
      });
      const promptKey = typeof args.prompt === 'string' && args.prompt.trim()
        ? `${owner ?? ''}::${normalizedTaskIdentity(args.prompt)}` : '';
      if (promptKey && recentGeminiWriteRefusals.has(promptKey)) {
        recordPredispatchHits(owner, [{ rule: 'M5', field: 'prompt', excerpt: args.prompt }], args, 'gemini_write');
        throw new Error('gemini_write: 上一次相同写作要求已被执行模型安全拒绝（model_refused，终态），本单 prompt 与上一次无实质差异，已熔断拦截，未启动 Gemini。请勿原样重试或仅改标点：请删除主观目的交代并重构写作要求，或向用户报告受阻情况。');
      }
      let geminiLintWarnings = [];
      if (cfg.taskBriefGuard !== 'off') {
        const sourceRoots = restrictedReads(exec) && !cfg.roots.includes('*')
          ? [...cfg.roots, ...cfg.plannerReadAllow.map(normPath)] : null;
        const preloadedSources = [];
        if (typeof cwd === 'string' && cwd.trim() && Array.isArray(args.sources) && args.sources.length >= 1 && args.sources.length <= 20) {
          try {
            const nativeCwd = process.platform === 'win32'
              ? cwd.replace(/^\/mnt\/([a-z])(?=\/|$)/i, (_m, d) => `${d}:`) : cwd;
            const resolvedCwd = rawRealpathSync(nativeCwd);
            let totalBytes = 0;
            for (const item of args.sources) {
              if (typeof item !== 'string' || !item.trim()) continue;
              const nativeItem = process.platform === 'win32'
                ? item.replace(/^\/mnt\/([a-z])(?=\/|$)/i, (_m, d) => `${d}:`) : item;
              const candidate = rawRealpathSync(path.resolve(resolvedCwd, nativeItem));
              if (sourceRoots && !sourceRoots.some((root) => under(normPath(candidate), root))) continue;
              const info = rawLstatSync(candidate, { throwIfNoEntry: false });
              if (!info?.isFile()) continue;
              totalBytes += info.size;
              if (totalBytes > 1024 * 1024) break;
              preloadedSources.push({ path: item, content: rawReadFileSync(candidate, 'utf8') });
            }
          } catch {}
        }
        const gemLint = lintGeminiWrite(args, preloadedSources, {
          tool: 'gemini_write',
          taskBriefGuard: cfg.taskBriefGuard,
          redactLiterals: cfg.redactLiterals,
          roots: cfg.roots,
          plannerReadAllow: cfg.plannerReadAllow,
          worktree: cfg.worktree,
          cwd,
        });
        recordPredispatchHits(owner, gemLint.hits, { ...args, sources: preloadedSources }, 'gemini_write');
        if (gemLint.blocked && cfg.taskBriefGuard === 'block') throw new Error(gemLint.message);
        geminiLintWarnings = [
          ...(cfg.taskBriefGuard === 'warn' ? gemLint.blocks.map(formatLintWarn) : []),
          ...gemLint.warnings.map((w) => w.message),
        ];
      }
      // 与 codex_run 的写单同一道检查：输出文件落在运行中核验的产物或 scope 里时不写，免得核验读到写到一半的文件。
      if (typeof cwd === 'string' && typeof args.output === 'string' && args.output.trim()) {
        // 中止交给下面的写作流程按原样报告。
        const verifying = exec?.signal?.aborted ? undefined
          : await runningVerificationRefusal({ cwd, scope: [args.output], write: true }, exec, 'gemini_write').catch(() => undefined);
        if (verifying) throw new Error(verifying);
      }
      const gemini = cfg.gemini;
      const key = normPath(cwd);
      const busy = geminiWrites.has(key) ? '同一任务目录的 gemini_write 尚未结束，请先等它结束'
        : [...startingWrites].some((writer) => writer.cwd === key) ? '同一任务目录的可写 Codex 任务正在启动，请先等它结束' : '';
      // 查询与启动之间也占住本实例的入口，避免规划端同时派入另一种写任务。
      const activeGeminiKey = !busy ? randomUUID().slice(0, 8) : null;
      if (!busy) {
        geminiWrites.add(key);
        if (owner && resolvedIntentId) {
          const resolvedOutput = typeof args.output === 'string' && args.output.trim()
            ? (path.isAbsolute(args.output) ? args.output : (cwd ? path.resolve(cwd, args.output) : args.output))
            : null;
          activeGeminiWrites.set(activeGeminiKey, {
            id: activeGeminiKey,
            session: owner,
            intent_id: resolvedIntentId,
            output: resolvedOutput,
            cwd,
            started_at: new Date().toISOString(),
          });
        }
      }
      let pendingCleanup;
      const write = (signal, extra = {}) => geminiWrite(gemini, { ...args, cwd,
        ...(args.max_chars === undefined && cfg.gemini.defaultMaxChars ? { max_chars: cfg.gemini.defaultMaxChars } : {}) }, conductor,
        { signal, stateDirectory: cfg.stateDir || undefined, busy,
          taskBriefGuard: cfg.taskBriefGuard, redactLiterals: cfg.redactLiterals,
          // products 模式下规划端不能读原料，也就不能把工作区外的文件当素材发给 Gemini。
          ...(restrictedReads(exec) && !cfg.roots.includes('*')
            ? { sourceRoots: [...cfg.roots, ...cfg.plannerReadAllow.map(normPath)] } : {}) }, launchGemini)
        .then((value) => {
          if (value.cleanup_pending) pendingCleanup = value.cleanup_done;
          if (value.status === 'completed') productReads.addGemini(owner, [value.output]);
          const isRefused = value.status === 'failed' && !value.write_paths?.length &&
            !value.before_rollback?.files_changed?.length &&
            (value.error_kind === 'model_refused' || GEMINI_WRITE_REFUSAL.test(errorText(value.error ?? '')));
          if (isRefused) {
            if (!value.error_kind) value = { ...value, error_kind: 'model_refused' };
            if (promptKey) {
              if (recentGeminiWriteRefusals.size >= 50) recentGeminiWriteRefusals.delete(recentGeminiWriteRefusals.keys().next().value);
              recentGeminiWriteRefusals.set(promptKey, { at: Date.now(), output: value.output });
            }
          }
          if (geminiLintWarnings.length) {
            value = { ...value, next: [value.next, ...geminiLintWarnings].filter(Boolean).join('\n') };
          }
          if (resolvedIntentId) {
            value = { ...value, intent_id: resolvedIntentId, context: { routing: { intent_id: resolvedIntentId } } };
          }
          recordGemini({ ...value, ...extra }, owner);
          return value;
        }).finally(() => {
          const release = () => {
            if (!busy) geminiWrites.delete(key);
            if (activeGeminiKey) activeGeminiWrites.delete(activeGeminiKey);
          };
          if (pendingCleanup) pendingCleanup.then((restored) => { if (restored) release(); });
          else release();
        });
      // 默认后台：登记 DSH 后台任务后立即返回，写完由完成通知送回同样的回执；没有 jobs 服务或目录正忙时照常前台执行。
      const jobs = background !== false && !busy && owner ? ctx.get?.('jobs') : undefined;
      if (!jobs) return write(exec?.signal);
      const id = randomUUID().slice(0, 8);
      const stop = new AbortController();
      let backgroundId;
      let launched = false;
      try {
        backgroundId = jobs.start({ owner, kind: 'gemini', label: `Gemini ${id} · ${path.basename(String(args.output ?? ''))}`, outputLimitBytes: 65536,
          run: (handle) => ({
            done: (launched = true, write(stop.signal, { id, background: true })).then((value) => {
              const text = geminiText(value);
              handle.append(`${text}\n`, { channel: 'log' });
              return { status: value.status === 'completed' ? 'completed' : stop.signal.aborted ? 'killed' : 'failed',
                detail: `${value.status} · ${value.chars ?? '?'} 字 · ${Math.round(value.duration_s ?? 0)} s`, result: text };
            }, (error) => ({ status: 'failed', detail: 'gemini_write 出错', result: errorText(error) })),
            cancel: () => stop.abort(),
          }) });
      } catch (error) {
        // 写作已经开始就不能再起一份；还没开始（run 没被调用）才退回前台执行。
        if (launched) throw error;
        ctx.logger?.warn?.(`[codex-conductor] gemini_write 后台登记失败，改为前台执行：${errorText(error)}`);
        return write(exec?.signal);
      }
      return { status: 'running', write_id: id, background_job_id: backgroundId, output: args.output,
        ...(resolvedIntentId ? { intent_id: resolvedIntentId, context: { routing: { intent_id: resolvedIntentId } } } : {}),
        next: `已登记为后台任务 ${backgroundId}，Gemini 正在写作。留在本轮可用 job_output(${JSON.stringify({ job_id: backgroundId, wait: true })}) 等回执；` +
          '会话空闲时完成通知会唤醒会话。写完前不要对同一任务目录派可写的 codex_run 或再次 gemini_write；回执到手后按其中的 next 处理。' };
    },
  });

  // 宿主重开会清空内存任务表；只接回本会话已经登记、但未收到结算的 runner 作业。
  const recoverAgent = (agent) => {
    void recoverBackground(agent).catch((error) => {
      ctx.logger?.warn?.(`[codex-conductor] 无法接回后台任务：${errorText(error)}`);
    }).finally(() => {
      if (cfg.dagDispatch.enabled) {
        void reconcileDagForOwner(agent).catch((error) => {
          ctx.logger?.warn?.(`[codex-conductor] 无法对账会话 DAG：${errorText(error)}`);
        });
      }
    });
  };
  ctx.on('agent/created', ({ agent }) => recoverAgent(agent));
  for (const agent of ctx.get?.('agents')?.list?.() ?? []) recoverAgent(agent);
  // 已交接出去的会话不再被任务通知唤醒，由后继会话查询这些任务。
  registerAutoWake({ ctx, enabled: cfg.autoWakeBlockedInbox, allowed: noticeAllowed, retired: (id) => Boolean(aliases.successor(id)) });
  // 会话回到空闲时按 autoHandover 判定是否提醒、询问或自动交接。
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return;
    // 超时后仍在跑的交接摘要回合结束了：放开这个会话的工具。
    if (summarizing.get(agent?.id)?.expired) summarizing.delete(agent.id);
    try { void autoHandover.observe(agent, history.observe(agent)).catch(() => {}); } catch {}
  });
  // 一跑几个小时不结束的回合等不到空闲：到了该自动交接的时候，在下一个模型步骤之前结束回合（宿主记为 blocked），
  // 会话转为空闲后由上面那个处理函数交接。带着新消息的步骤不拦：宿主拒绝时会丢掉这一步认领的消息。
  ctx.on('agent/pre-step', async (step, next) => {
    try {
      // 交接摘要回合：最多放行几步，过了时限就在下一步之前结束。
      if (summaryStepRejected(step.agent?.id, undefined, step.messages ?? [])) {
        ctx.logger?.info?.(`[codex-conductor] 会话 ${step.agent.id} 的交接摘要回合到了步数或时限，已在第 ${step.step} 步之前结束。`);
        return { kind: 'reject' };
      }
      if (!step.messages?.length && autoHandover.due(step.agent, history.observe(step.agent))) {
        ctx.logger?.info?.(`[codex-conductor] 会话 ${step.agent.id} 的回合一直没有结束，已在第 ${step.step} 步之前结束它，转为空闲后自动交接。`);
        return { kind: 'reject' };
      }
    } catch {}
    return next();
  });
  // 交接出去的会话收到 Codex 任务结束通知时转给继任会话，前任这一回合不调用模型就结束。
  ctx.on('agent/pre-step', async (step, next) => {
    let forwarded, chain;
    try {
      forwarded = await forwardRetiredNotices({ agent: step.agent, messages: step.messages, aliases, jobs: ctx.get?.('jobs'),
        allowed: async (target, job) => {
          if (!chain) {
            const owners = [];
            for (const id of aliases.owners(target.id)) {
              let owner = id === step.agent.id ? step.agent : id === target.id ? target : ctx.get?.('agents')?.get?.(id);
              if (!Array.isArray(owner?.session?.log)) {
                try {
                  const session = await ctx.get?.('sessionQuery')?.readSession?.(id);
                  owner = { id, session: { log: session?.events } };
                } catch { return false; }
              }
              // Missing predecessor history cannot prove the task postdates its stop; retain the notice.
              if (!Array.isArray(owner?.session?.log)) return false;
              owners.push(owner);
            }
            chain = owners;
          }
          // Recheck live logs after all reads; a user may stop the successor while a predecessor is loading.
          const startedAt = backgroundStartedAt(step.agent, job);
          return chain.every(owner => history.allowsAutomatic(owner, startedAt));
        },
        hold: (agent, message) => holdNotices(agent.id, [message], step.agent.id),
        archived: id => ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(id) === true,
        resolve: async (id) => ctx.get?.('agents')?.get?.(id) ?? (await ctx.get?.('sessionController')?.resolveAgent?.(id))?.agent });
    } catch (error) { ctx.logger?.warn?.(`[codex-conductor] 转交任务通知失败：${errorText(error)}`); }
    if (forwarded) ctx.logger?.info?.(`[codex-conductor] 会话 ${step.agent?.id} 的任务通知转交 ${forwarded.successor}：` +
      `${forwarded.consumedIds.length - forwarded.held} 条已送达，${forwarded.held} 条已暂存，${forwarded.forwarded - forwarded.consumedIds.length} 条保留在本步。`);
    if (forwarded?.reject) return { kind: 'reject' };
    const decision = await next();
    if (decision?.kind !== 'enter' || !forwarded?.consumedIds.length) return decision;
    return { ...decision, messages: decision.messages.filter(message => !forwarded.consumedIds.includes(message.id)) };
  });
  // 重启后若后台任务通知先唤醒空闲会话，将其排在重启前用户排队消息之前并在首步前置续接说明，永不改动用户消息。
  const restartQueue = createRestartQueueGuard({
    continuationMessage: cfg.autoResume.message,
    allowed: noticeAllowed,
    retired: (id) => Boolean(aliases.successor(id)),
    logger: ctx.logger,
  });
  ctx.on('agent/pre-step', (step, next) => restartQueue.onPreStep(step, next));
  // Reject consumes the host's claimed inbox messages, so retain notices until a human turn enters.
  const heldFile = stateDirectory && path.join(stateDirectory, 'held-notices.json');
  const heldNotices = new Map((() => {
    try { return Object.entries(JSON.parse(readFileSync(heldFile, 'utf8'))); }
    catch (error) {
      if (heldFile && error.code !== 'ENOENT') ctx.logger?.warn?.(`[codex-conductor] 读取暂存通知失败：${error.message}`);
      return [];
    }
  })());
  const saveHeldNotices = () => {
    if (!heldFile) return false;
    try { writeJsonAtomic(heldFile, Object.fromEntries(heldNotices)); return true; }
    catch (error) { ctx.logger?.warn?.(`[codex-conductor] 保存暂存通知失败，未确认持久化：${error.message}`); return false; }
  };
  const holdNotices = (id, messages, owner = id) => {
    const storedIds = new Set([...heldNotices.values()].flat().map(message => message.id));
    const additions = messages.filter(message => !storedIds.has(message.id));
    if (!additions.length) return true;
    const prior = heldNotices.get(id);
    heldNotices.set(id, [...new Map([...(prior ?? []), ...additions.map(message => owner === id
      ? message : { ...message, held_owner: owner })].map(message => [message.id, message])).values()]);
    if (saveHeldNotices()) return true;
    if (prior) heldNotices.set(id, prior);
    else heldNotices.delete(id);
    return false;
  };
  const routeHeldNotices = () => {
    if (!heldNotices.size) return;
    let jobs;
    const routed = new Map(), seen = new Set();
    let changed = false;
    for (const [storedTarget, messages] of heldNotices) for (const message of messages) {
      if (seen.has(message.id)) { changed = true; continue; }
      seen.add(message.id);
      const jobId = /^background job (\S+)(?:\s|$)/.exec(messageText({ data: message }))?.[1];
      if (jobId && !message.held_owner) jobs ??= ctx.get?.('jobs')?.list?.() ?? [];
      const owner = message.held_owner ?? jobs?.find(job => job.id === jobId)?.owner ?? storedTarget;
      const target = lastSuccessor(aliases, owner) ?? owner;
      if (!routed.has(target)) routed.set(target, []);
      routed.get(target).push(owner === target && !message.held_owner ? message : { ...message, held_owner: owner });
      changed ||= target !== storedTarget;
    }
    if (!changed) return;
    heldNotices.clear();
    for (const entry of routed) heldNotices.set(...entry);
    saveHeldNotices();
  };
  ctx.on('agent/pre-step', async (step, next) => {
    const id = step.agent?.id;
    const messages = step.messages ?? [];
    routeHeldNotices();
    const pending = heldNotices.get(id);
    if (pending?.length) {
      const delivered = new Set((step.agent?.session?.log ?? []).filter(event => event.type === 'user/message').map(event => event.data?.id));
      const remaining = pending.filter(message => !delivered.has(message.id));
      if (remaining.length !== pending.length) {
        if (remaining.length) heldNotices.set(id, remaining);
        else heldNotices.delete(id);
        saveHeldNotices();
      }
    }
    const human = messages.some(m => m?.source?.kind === 'user' && !m.source.via);
    const notices = messages.filter(m => m?.source?.kind === 'tool-jobs');
    let held = human ? [] : notices.filter(message => !noticeAllowed(step.agent, message));
    if (held.length) {
      if (!holdNotices(id, held)) held = [];
      if (held.length && held.length === messages.length) {
        ctx.logger?.info?.(`[codex-conductor] 会话 ${id} 的 ${held.length} 条停止前任务通知先存着，不自动开轮。`);
        return { kind: 'reject' };
      }
    }
    const decision = await next();
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
    const heldIds = new Set(held.map(message => message.id));
    const entered = decision.messages.filter(message => !heldIds.has(message.id));
    const waiting = heldNotices.get(id);
    if (human && waiting?.length) {
      // Keep the durable copy until the host actually logs delivery, even if an outer hook rejects or the user aborts.
      return { ...decision, messages: [...entered, ...waiting.filter(message => !entered.some(item => item.id === message.id))
        .map(({ held_owner, ...message }) => message)] };
    }
    return held.length ? { ...decision, messages: entered } : decision;
  });

  // 待交调研报告的最终答复检查，回合结束和 ask_user_question 共用，只管调研结束后的第一次空闲收尾：
  // 本回合的答复合格就清除标记（后台有没有任务都一样）；后台还有任务时不合格也不退回，标记保留；
  // 后台没有任务时不合格就退回，合计最多 2 次，退满后清除标记，之后换话题、问补采都不再拦（PR #148 审查）。
  function researchFinalCheck(agent, text, idle) {
    const entry = researchPending.get(agent?.id);
    if (!entry) return;
    const headings = missingResearchHeadings(text);
    const states = [...new Set((entry.outputs ?? []).flatMap(file => missingSourceStates(text, readSourceStatus(file))))];
    // 决定 A：派过综述单且已验收的，正式交付物是那份报告，最终答复要写出它的路径（文件名或完整路径）。
    const jobs = Object.values(entry.jobs ?? {});
    const reports = jobs.filter(job => job.accepted).flatMap(job => job.reports ?? []);
    const lower = String(text ?? '').toLowerCase();
    const report = reports.length && !reports.some(file => lower.includes(path.win32.basename(file).toLowerCase())) ? reports[0] : '';
    // 原话核对要读盘：后台还有任务、小标题或状态已经不合格时不会退回，这时不读。只读第一次派调研单之后改过的文件；
    // 后续单有 runner 回报的写入文件时用那份列表，没有时用它的目录。
    if ((headings.length || states.length || report) && !idle) return;
    const quotes = unverifiedQuotes(text, [...(entry.dirs ?? []), ...(entry.outputs ?? []).map(file => path.win32.dirname(file)),
      ...jobs.filter(job => !job.written).flatMap(job => job.dirs ?? [])], (line) => ctx.logger?.info?.(`[codex-conductor] ${line}`),
    { since: entry.since ?? 0, files: jobs.flatMap(job => job.written ?? []) });
    const passed = !headings.length && !states.length && !quotes.length && !report;
    if (!passed && !idle) return;
    if (passed || (entry.bounces ?? 0) >= 2) {
      researchPending.delete(agent.id);
      saveResearch();
      return;
    }
    entry.bounces = (entry.bounces ?? 0) + 1;
    saveResearch();
    const missing = [headings.length && `小标题${headings.map(h => `「${h}」`).join('')}`,
      states.length && `逐源状态原值 ${states.join('、')}`].filter(Boolean).join('；');
    const shown = quotes.slice(0, RESEARCH_TASK_RULES.quoteShown).map(q => `「${q.length > 120 ? `${q.slice(0, 120)}…` : q}」`).join('');
    const quoteLine = quotes.length ? `来源原话有 ${quotes.length} 条在本会话采集单的产物里逐字找不到${quotes.length > RESEARCH_TASK_RULES.quoteShown ? `（列前 ${RESEARCH_TASK_RULES.quoteShown} 条）` : ''}：${shown}。` +
      '来源原话要逐字复制已核验的原话文件或报告，作者、日期、链接照抄，不改写、不补标点、不替换名字；要附中文译文就写在引号外，如「原文」（译：……），不要把译文放进引号；窗口外的内容不写进结论和个人看法。' +
      '原话只能取自本会话采集单、综述单的产物，规划端自己用 web_fetch 抓的内容不算，缺的平台派采集单取回。' : '';
    const reportLine = report ? `已验收的综述报告 ${report} 是这次调研的正式交付物，最终答复要写出它的路径（文件名或完整路径都可以）。` +
      '聊天里只在「来源原话」「已核实事实」「个人看法」三个小标题下各写简短摘要并附报告路径；来源原话最多 5 条，从报告里逐字复制；' +
      '不写报告里没有的事实或数字；日期用报告的时区；个人看法只引用前两节出现过的事实。' : '';
    const extra = `${quoteLine ? `最终答复的${quoteLine}` : ''}${reportLine}`;
    if (!missing) return `本会话派过调研采集单，${extra}改好后重新写出完整的最终答复，写完再提问。`;
    return `本会话派过调研采集单，最终答复还缺：${missing}。请先用文字写出最终答复：用「来源原话」「已核实事实」「个人看法」三个小标题分开` +
      '（英文会话可用 Source quotes / Verified facts / Personal view），来源原话照引并附原链接，已核实事实写明出处，排名和判断放进个人看法；' +
      `source_status 每个来源的状态照抄原值，不要意译。交付文件或向用户提问不能代替这份答复，写完再提问。${extra ? `另外，${extra}` : ''}`;
  }

  function researchQuestionRefusal(agent) {
    try {
      if (history.observe(agent)?.userStopped || !inWorkspace(agent?.session?.header?.cwd, cfg.roots)) return;
      const log = agent.session?.log ?? [];
      const turn = log.findLast(e => typeof e?.data?.turn === 'number')?.data.turn;
      if (turn === undefined) return;
      const message = researchFinalCheck(agent, turnText(log, turn), !liveBackground(undefined, { agent }));
      return message && `ask_user_question: ${message}`;
    } catch { return; }
  }

  // 回合结束前的两项检查（宿主每个事件只认一个处理函数，合在一起）；每次最多提醒一项，提醒会让这一回合继续。
  // 防虚报：每个回合最多提醒一次，由它补调用或更正说法。
  // 调研会话的最终答复（e2e5 第三次没分三部分）：会话有待交调研报告、后台没有任务在跑时，结束回合的答复一律检查，短问句也不豁免
  // （e2e6 第 2 回合一句“全部做完了”就交文件提问）。见 researchFinalCheck。
  const nudged = new Set();
  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    try {
      if (history.observe(agent)?.userStopped) {
        if (researchPending.delete(agent?.id)) saveResearch();
        return;
      }
      if (summarizing.has(agent?.id) || !inWorkspace(agent?.session?.header?.cwd, cfg.roots)) return;
      const idle = !liveBackground(undefined, { agent });
      const key = `${agent.id}:${turn}`;
      const log = agent.session.log ?? [];
      const { text, tools } = turnSummary(log, turn);
      const steer = (message) => agent.steer({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: message }], source: { kind: `plugin:${name}` } });
      if (idle && !nudged.has(key) && DISPATCH_CLAIM.test(text) &&
          !tools.some((n) => ['codex_run', 'codex_run_batch', 'codex_dag', 'codex_verify', 'codex_continue', 'codex_status', 'codex_cancel'].includes(n))) {
        if (nudged.size > 500) nudged.clear();
        nudged.add(key);
        return steer(NUDGE);
      }
      const message = researchFinalCheck(agent, turnText(log, turn), idle);
      if (message) steer(`[codex-conductor] ${message}`);
    } catch {}
  });

  const guardError = (exec, error) => inWorkspace(sessionCwd(exec), cfg.roots)
    ? cfg.plannerReads === 'products' ? `[codex-conductor] 护栏判定出错。${PRODUCT_DENY_HINT}`
      : `[codex-conductor] 护栏判定出错，已拒绝：${errorText(error)}` : undefined;
  // 只读单的任务只是把本会话已完成任务的产物原样贴回：规划端能直接读，不必派单（11-30 X、Reddit 两会话各为此多派 2–3 单并挂核验）。
  // shortcut: 只认任务书里写出的路径和“原样/全文…贴回”这类说法；任务书改写成别的说法时不拦，等真实漏网样本再扩词。
  const readbackCandidate = (args) => cfg.plannerReads === 'products' && args?.write !== true && typeof args?.task === 'string' && READBACK_TASK.test(args.task) && !beyondReadback(args.task);
  async function readbackRefusal(args, exec) {
    if (!exec?.agent?.id) return;
    const [cwd, directories] = productReadLocation(exec);
    const base = typeof args.cwd === 'string' && args.cwd ? args.cwd : cwd;
    const files = [...new Set(args.task.match(TASK_PATH) ?? [])].map(file => file.replace(/[.:]+$/, ''));
    const readable = [];
    for (const file of files) {
      const target = path.isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file) ? file : `${base.replace(/[\\/]+$/, '')}/${file}`;
      let denied;
      try { denied = await productReads.check({ ...exec, name: 'read', arguments: { path: target } }, cwd, directories); } catch { continue; }
      if (denied === undefined) readable.push(file);
    }
    if (!readable.length) return;
    return `codex_run: 这一单只是把已有产物读回：${readable.join('、')} 是本会话已完成任务的产物，规划端直接用 read / grep 读，` +
      '不必派单读回，也不必给读回单挂核验。要 Codex 在这些产物上再加工（改写、汇总、补核），把要做的事写进 task，write 按需要传。';
  }
  const productReadLocation = (exec) => {
    const cwd = ctx.get?.('workingDirectory')?.get(exec.agent.session) ?? sessionCwd(exec);
    const location = ctx.get?.('sessionPersistence')?.locate?.(exec.agent.session.header);
    const reports = Object.values(researchPending.get(exec.agent.id)?.jobs ?? {}).flatMap(job => job.readable ?? []);
    return [cwd, [...(location?.kind === 'jsonl' && typeof location.path === 'string' ? [path.dirname(location.path)] : []), ...reports]];
  };
  // 已交接出去的会话收到用户消息时，在第一步之前附一条说明，免得规划端照常干活、到调用工具才被拒。
  // 每条用户消息只附一次；任何异常都放行原决定。
  const retiredNotified = new Set();
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const decision = await next();
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
      const fresh = (messages ?? []).filter((m) => m?.source?.kind === 'user' && !retiredNotified.has(m.id));
      if (!fresh.length) return decision;
      const successor = await handoverBlocker(ctx, aliases, agent?.id, handoverDeps);
      if (!successor) return decision;
      if (retiredNotified.size > 1000) retiredNotified.clear();
      for (const m of fresh) retiredNotified.add(m.id);
      const at = aliases.links()[successor]?.at;
      const text = `[codex-conductor] 本会话已于 ${at ?? '（时间未知）'} 交接给会话 ${successor}。这里的 Codex 派活、续接、核验、验收和取消工具都已停用，只能查看记录。` +
        `请到会话 ${successor} 继续；若需恢复本会话，请在插件面板的交接记录中撤回本次交接，然后重试。`;
      return { ...decision, messages: [...decision.messages, { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: `plugin:${name}` } }] };
    } catch {
      return decision;
    }
  });

  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const decision = await next();
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
      const mode = modeNotices.get(agent?.id);
      if (!mode || !(messages ?? []).some((m) => m?.source?.kind === 'user')) return decision;
      modeNotices.delete(agent.id);
      return { ...decision, messages: [...decision.messages,
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: MODE_NOTICE[mode] }], source: { kind: `plugin:${name}` } }] };
    } catch {
      return decision;
    }
  });

  // tools/execute 在同步 guard 之后；所有受限调用执行前重查，未恢复的登记最多等 3 秒。
  ctx.on('tools/execute', async (exec, next) => {
    // 交接摘要回合只写文字：拒绝所有工具，免得旧会话在交接途中又去读写或派活。
    if (summarizing.has(exec.agent?.id)) {
      const message = `${exec.name}: 这是交接前的摘要回合，不调用任何工具。请直接用文字写交接摘要，写完结束本回合。`;
      return { isError: true, error: { message }, content: [{ type: 'text', text: `Error: ${message}` }] };
    }
    // 内置抓取直连被墙站点必定失败（Trocador 会话第 47 轮）：不发请求，指回 research-routing。放在 directMode 判断之前，两种模式都拦。
    const fetchBlocked = blockedFetchRefusal(exec.name, exec.arguments, directMode(exec.agent?.id));
    if (fetchBlocked) return { isError: true, error: { message: fetchBlocked }, content: [{ type: 'text', text: `Error: ${fetchBlocked}` }] };
    // 调研采集单都结束后，规划端常常一句话交文件就提问，回合停在提问上，回合结束检查轮不到（e2e6 seq 242–249）：提问前先查最终答复。
    if (exec.name === 'ask_user_question' && researchPending.has(exec.agent?.id)) {
      const message = researchQuestionRefusal(exec.agent);
      if (message) return { isError: true, error: { message }, content: [{ type: 'text', text: `Error: ${message}` }] };
    }
    // 规划端用 update_goal(action=complete) 完成会话目标；与新派活同样的收尾条件下拒绝。用户在界面上完成目标不经过这里。
    // 已交接出去的会话只能读，不能再派活、验收或取消，避免两个会话同时处理同一批任务。
    if (['codex_run', 'codex_run_batch', 'codex_dag', 'codex_continue', 'codex_verify', 'codex_review', 'codex_cancel', 'gemini_write'].includes(exec.name)
        || (exec.name === 'codex_worktree' && ['merge', 'close'].includes(goalArguments(exec.arguments)?.action))
        || (exec.name === 'codex_intent' && ['open', 'append', 'drop', 'relink', 'decide'].includes(goalArguments(exec.arguments)?.action))) {
      const successor = await handoverBlocker(ctx, aliases, exec.agent?.id, handoverDeps);
      if (successor) {
        const message = `${exec.name}: 本会话已交接给 ${successor}，任务改由新会话处理；这里只能查看记录。` +
          `请到会话 ${successor} 继续；若需恢复本会话，请在插件面板的交接记录中撤回本次交接，然后重试。` +
          (aliases.warning() ? `\n${aliases.warning()}` : '');
        return { isError: true, error: { message }, content: [{ type: 'text', text: `Error: ${message}` }] };
      }
    }
    let goal;
    const goalArgs = exec.name === 'update_goal' && goalArguments(exec.arguments);
    if (goalArgs?.action === 'complete') {
      goal = {};
      // 宿主冻结参数对象，但工具体在中间件之后从 exec 读取参数。
      const { acknowledge_open_items, ...nativeArgs } = goalArgs;
      if (Object.hasOwn(goalArgs, 'acknowledge_open_items')) {
        exec.arguments = typeof exec.arguments === 'string' ? JSON.stringify(nativeArgs) : nativeArgs;
      }
      const owner = exec.agent?.id;
      const parked = parkedGoalRefusal(owner) || (cfg.dagDispatch.enabled ? dagGoalRefusal(owner) : '');
      let refusal = parked || (usedConductor(exec.agent)
        ? await closeoutCheck(owner, 'update_goal', exec.signal, undefined, goal) : '');
      const ledger = parked ? undefined : await acceptedOpenLedger(owner, exec.signal);
      refusal = parked || parkedGoalRefusal(owner) || refusal;
      const items = ledger?.items;
      if (!refusal) {
        goal.ledgerUnreadable = ledger === null;
        if (items?.length) {
          const jobIds = ledgerJobIds(items);
          const listing = jobIds.map(id => `${id}（${[...new Set(items.filter(item => item.job_id === id).map(item => item.status))].join('、')}）`);
          const reply = answerText(exec.agent.session?.log ?? [], { finished_at: Math.max(...items.map(item => item.at)) }, owner);
          const userConfirmed = cfg.plannerAnswers || jobIds.every(id => {
            const decisions = userDecisions(id, reply);
            return items.filter(item => item.job_id === id).every(item => decisions.get(item.key) === 'open');
          });
          if (!userConfirmed || acknowledge_open_items !== true) {
            refusal = `update_goal: 本会话含前任仍有 ${items.length} 项未完成但接受的条目：${listing.join('、')}。` +
              (userConfirmed ? '' : `请先由用户确认这些未完成项，每行写一项，如「确认接受 ${items[0].job_id} ${items[0].row ? `报告第 ${items[0].row} 行` : `第 ${items[0].index} 条`}未满足」。`) +
              '原任务的核验或后续轮次确认条目已满足时，用 codex_review 重记原任务即可销项；否则请在 update_goal(action=complete) 中传 acknowledge_open_items: true。';
          } else {
            goal.completion = { session: owner, open_count: items.length, job_ids: jobIds,
              acknowledged_by: cfg.plannerAnswers ? 'planner' : 'user' };
          }
        }
      }
      if (refusal) {
        refusal = [refusal, laterRoundHint(items ?? [])].filter(Boolean).join('\n');
        return { isError: true, error: { message: refusal }, content: [{ type: 'text', text: `Error: ${refusal}` }] };
      }
    }
    if (inWorkspace(sessionCwd(exec), cfg.roots) && !directMode(exec.agent?.id)) {
      let denied;
      try { denied = await productReads.check(exec, ...productReadLocation(exec)); }
      catch (error) { denied = guardError(exec, error); }
      if (goal && denied === undefined) denied = parkedGoalRefusal(exec.agent?.id) || undefined;
      if (denied !== undefined) return { isError: true, error: { message: denied },
        content: [{ type: 'text', text: `Error: ${denied}` }] };
    }
    if (exec.name === 'agy_ask') {
      let message;
      try { message = admitAgyAsk(exec.agent); }
      catch (error) {
        ctx.logger?.warn?.(`[codex-conductor] agy_ask 计数失败（${error.code ?? error.name}）`);
        message = '无法核实根对话或读写 agy_ask 计数，本次调用已拒绝。长任务请用 codex_run 派单。';
      }
      if (message) return { isError: true, error: { message }, content: [{ type: 'text', text: message }] };
    }
    if ((parkedFile || cfg.autoVerify.mode !== 'off') && exec.name?.startsWith('codex_')) {
      // 先让验收或续接落盘，补派时才能看到这次调用的结果。
      const execute = next;
      next = async () => {
        // 补派不占这次工具调用的返回时间。
        try { return await execute(); }
        finally { void catchUpAutoVerifications(exec.agent?.id); }
      };
    }
    // codex_runtime 给操作员看本会话的历史长度和是否建议交接。
    if (exec.name === 'codex_runtime') {
      const result = await next();
      const value = history.observe(exec.agent);
      if (result.isError || !value) return result;
      const [ledger, repeat] = await Promise.all([acceptedOpenLedger(exec.agent?.id, exec.signal), conductor.repeatGuard(undefined, exec.signal)]);
      const decisions = sessionOwnerDecisions(exec.agent?.id);
      let acceptance;
      try { acceptance = acceptanceStatsFile && JSON.parse(readFileSync(acceptanceStatsFile, 'utf8')); } catch {}
      let closeouts;
      try { closeouts = readCloseoutStats(stateDirectory); } catch {}
      const mineCloseouts = closeouts?.sessions?.[exec.agent?.id] ?? {};
      const repeatLine = repeat?.status === 'completed' && repeat.totals
        ? `\n重复失败拦截：本会话 ${mineCloseouts.repeat_blocked ?? 0} 次 / 全部 ${repeat.totals.blocked} 次，估计少花 ${minutes(repeat.totals.seconds_avoided)} 分钟（runner 统计）`
        : '';
      const parked = exec.agent?.id ? parkedFor(exec.agent.id).length : 0;
      const closeoutLine = closeouts ? `结案验收（自 ${closeouts.since} 起，本会话 / 全部）：全部满足 ${mineCloseouts.all_met ?? 0} / ${closeouts.total.all_met ?? 0}，` +
        `未满足但接受 ${mineCloseouts.accepted_open ?? 0} / ${closeouts.total.accepted_open ?? 0}（其中按 evidence 推定接受原因 ${mineCloseouts.accepted_inferred ?? 0} / ${closeouts.total.accepted_inferred ?? 0}），` +
        `缺独立依据被拒 ${mineCloseouts.rejected_unsupported ?? 0} / ${closeouts.total.rejected_unsupported ?? 0}，` +
        `接受未完成项缺依据被拒 ${mineCloseouts.rejected_open_unsupported ?? 0} / ${closeouts.total.rejected_open_unsupported ?? 0}，` +
        `自标未满足按 planner 级别记 met ${mineCloseouts.met_planner_level ?? 0} / ${closeouts.total.met_planner_level ?? 0}；` +
        `由后续轮次销项 ${mineCloseouts.ledger_cleared_by_later_round ?? 0} / ${closeouts.total.ledger_cleared_by_later_round ?? 0}；` +
        `核验中放行新任务 ${mineCloseouts.deferred_dispatch ?? 0} / ${closeouts.total.deferred_dispatch ?? 0}；` +
        `连续相同结论拦截 ${mineCloseouts.convergence_blocked ?? 0} / ${closeouts.total.convergence_blocked ?? 0}；` +
        `自动核验派出 ${mineCloseouts.auto_verify_started ?? 0} / ${closeouts.total.auto_verify_started ?? 0}，` +
        `其中补派 ${mineCloseouts.auto_verify_catchup ?? 0} / ${closeouts.total.auto_verify_catchup ?? 0}，` +
        `跳过 ${mineCloseouts.auto_verify_skipped ?? 0} / ${closeouts.total.auto_verify_skipped ?? 0}；` +
        `派单前提醒 ${mineCloseouts.predispatch_warnings ?? 0} / ${closeouts.total.predispatch_warnings ?? 0}，` +
        `预标受阻 ${mineCloseouts.expect_blocked_items ?? 0} / ${closeouts.total.expect_blocked_items ?? 0}；` +
        `closeoutEvidence=${cfg.closeoutEvidence}，acceptOpenEvidence=${cfg.acceptOpenEvidence}`
        : `结案验收：尚无记录；closeoutEvidence=${cfg.closeoutEvidence}，acceptOpenEvidence=${cfg.acceptOpenEvidence}`;
      const geminiCap = cfg.gemini?.accountPool
        ? geminiQuotaCap(cfg.gemini.accountPool, cfg.gemini.executionModel ?? cfg.gemini.model, cfg.maxGeminiRunningJobs,
            { warn: (msg) => ctx.logger?.warn?.(msg), ...quotaOptions(cfg) })
        : null;
      const geminiCapLine = geminiCap ? `\n${formatQuotaCapLine(geminiCap)}` : '';
      const line = `本会话消息数 ${value.messages}（建议交接阈值 ${value.threshold || '已关闭'}）` +
        (value.suggest ? '：建议由操作员交接到新会话。' : '') +
        (acceptance?.dispatches ? `\n新派活验收标准：${acceptance.dispatches} 单，平均 ${(acceptance.items / acceptance.dispatches).toFixed(1)} 条，` +
          `${acceptance.over} 单超过提醒阈值（自 ${acceptance.since} 起）` : '') + `${geminiCapLine}\n${closeoutLine}${repeatLine}\n挂起复核（本会话含前任）：${parked} 单\n${ownerDecisionLine(decisions)}\n${ledgerLine(ledger)}`;
      return { ...result, ...(result.value && typeof result.value === 'object'
        ? { value: { ...result.value, session_history: value, accepted_open_ledger: ledger, owner_decisions: decisions, parked_reviews: parked,
          ...(geminiCap ? { gemini_quota_cap: geminiCap } : {}),
          ...(acceptance ? { acceptance_stats: acceptance } : {}),
          ...(closeouts ? { closeout_stats: closeouts } : {}) } } : {}),
        content: [...(result.content ?? []), { type: 'text', text: line }] };
    }
    if (goal?.unreviewedWrites?.length || goal?.completion || goal?.ledgerUnreadable) {
      const result = await next();
      if (result.isError) return result;
      const content = [...(result.content ?? [])];
      if (goal.unreviewedWrites?.length) content.push({ type: 'text',
        text: `以下写入任务报告无异常，尚未经过 codex_review：${goal.unreviewedWrites.join('、')}。` });
      if (goal.completion) {
        const ledger = readLedger();
        if (ledger) {
          ledger.completions.push({ ...goal.completion, at: Date.now() / 1000 });
          // 目标已经完成，记录写失败只提示，不把完成改报成错误。
          try { saveLedger(ledger); } catch (error) { ctx.logger?.warn?.(`[codex-conductor] 未能记录以未完成项完成目标：${errorText(error)}`); }
          content.push({ type: 'text', text: `目标以 ${goal.completion.open_count} 项未完成项完成：${goal.completion.job_ids.join('、')}` });
        } else {
          goal.ledgerUnreadable = true;
        }
      }
      if (goal.ledgerUnreadable) content.push({ type: 'text', text: `${unreadableLedgerLine}，未核对未完成项` });
      return { ...result, content };
    }
    if (exec.name === 'ask_user_question') {
      const result = await next();
      if (result && !result.isError) observeOwnerQuestion(exec);
      return result;
    }
    // 先执行原生 job_output，保留 ownership、消费与实时状态语义，再缩短回执。
    if (exec.name !== 'job_output' || exec.arguments?.wait === true || !exec.agent?.id) return next();
    const result = await next();
    if (result.isError) return result;
    const value = result.value;
    const job = value?.job;
    if (!job || typeof value.text !== 'string') return result;
    const owned = ctx.get?.('jobs')?.list(exec.agent.id).find((item) => item.id === job.id && item.owner === exec.agent.id &&
      item.kind === 'codex' && /^Codex [^\s·]+(?: · |$)/.test(item.label ?? ''));
    if (!owned) return result;
    const runnerId = /^Codex ([^\s·]+)/.exec(owned.label)[1];
    const short = dampenStatus({ job_id: runnerId, status: job.status, last_activity: job.detail,
      output: value.text, background_job_id: job.id }, exec, 'job_output');
    if (!short) return result;
    return { ...result, value: { ...value, text: short.rendered, job: { ...job, detail: '状态无实质变化' } },
      content: [{ type: 'text', text: short.rendered }] };
  });

  if (cfg.roots.length) {
    ctx.tools.guard((exec) => {
      try {
        if (directMode(exec?.agent?.id)) return undefined;
        const denied = decide(exec, cfg);
        if (denied || !inWorkspace(sessionCwd(exec), cfg.roots)) return denied;
        // 记下白名单模式下不会放行的工具名，面板据此提示切换前要补进 allowTools 的名字。
        if (cfg.seenTools.size < 200 && typeof exec?.name === 'string' && !knownTool(exec.name, cfg)) cfg.seenTools.add(exec.name);
        // null 是内部延后判定；上面的中间件必须判定通过后才调用 next()。
        return productReads.checkSync(exec, ...productReadLocation(exec)) ?? undefined;
      } catch (error) {
        return guardError(exec, error);
      }
    });
  }
  ctx.logger?.info?.(`[codex-conductor] active v${loadedIdentity.version ?? '?'}；护栏工作区 ${cfg.roots.join(', ') || '(未配置)'}`);
  // 桌面宿主日志不落盘，留一个加载标记，便于确认插件是否在运行中的 DSH 里生效
  // 没有 LOCALAPPDATA（Linux 上跑测试）时不写，免得落到当前目录
  let previousLoad;
  if (stateDirectory) try {
    const dir = stateDirectory;
    mkdirSync(dir, { recursive: true });
    const loadedFile = path.join(dir, 'loaded.json');
    const { record } = loadedRecord(loadedFile);
    if (record) previousLoad = { pid: record.pid, at: Date.parse(record.loadedAt) };
    if (!record || record.pid === process.pid || pidReused(record.pid, record.loadedAt)) writeFileSync(loadedFile,
      JSON.stringify({ ...loadedIdentity, loadedAt: new Date().toISOString(), pid: process.pid, module: import.meta.url, workspaces: cfg.roots,
        ...(cfg.unknownConfig.length ? { unknownConfig: cfg.unknownConfig } : {}),
        tools: ['codex_run', 'codex_run_batch', 'codex_verify', 'codex_status', 'codex_cancel', 'codex_jobs', 'codex_output', 'codex_continue', 'codex_review', 'codex_summary', 'codex_purpose', 'codex_intent', 'codex_derive_session', 'codex_conversations', 'codex_watch', 'codex_runtime',
          ...(cfg.dagDispatch.enabled ? ['codex_dag'] : []),
          ...(cfg.gemini ? ['gemini_write', 'codex_model'] : []), ...(cfg.worktree.repos.length ? ['codex_worktree'] : [])],
        allowHostAccess: cfg.allowHostAccess === true, defaultHostAccess: cfg.defaultHostAccess === true,
        plannerAnswers: cfg.plannerAnswers === true,
        ownerDecisions: cfg.ownerDecisions,
        autoWakeBlockedInbox: cfg.autoWakeBlockedInbox,
        statusWake: cfg.statusWake,
        autoResume: { enabled: cfg.autoResume.enabled, maxAgeHours: cfg.autoResume.maxAgeHours, excludeCount: cfg.autoResume.exclude.length,
          delaySeconds: cfg.autoResume.delaySeconds, reloadDelaySeconds: cfg.autoResume.reloadDelaySeconds },
        autoHandover: cfg.autoHandover,
        autoAnswer: { enabled: cfg.autoAnswer.enabled, afterMinutes: cfg.autoAnswer.afterMinutes, subagents: cfg.autoAnswer.subagents,
          excludeCount: cfg.autoAnswer.excludeSessions.length, riskyPatternEnabled: cfg.autoAnswer.riskyPattern !== '',
          customFreeText: cfg.autoAnswer.freeText !== AUTO_ANSWER_DEFAULTS.freeText, whenRisky: cfg.autoAnswer.whenRisky },
        plannerReads: cfg.plannerReads, plannerReadAllowCount: cfg.plannerReadAllow.length,
        toolPolicy: cfg.toolPolicy, mcpWriteAllow: cfg.mcpWriteAllow, jobDiff: cfg.jobDiff !== false, closeoutGuard: cfg.closeoutGuard !== false, broadScopeGuard: cfg.broadScopeGuard !== false,
        defaultEngine: cfg.defaultEngine, lockEngine: cfg.lockEngine, model: cfg.model, effort: cfg.effort,
        readOnlyEffort: cfg.readOnlyEffort, serviceTier: cfg.serviceTier || null, ...loadedGateway(cfg),
        verifyPaused: cfg.verifyPaused, autoVerify: cfg.autoVerify, verifyEngine: cfg.verifyEngine,
        verifyModel: cfg.verifyModel, verifyEffort: cfg.verifyEffort,
        plannerPromptFile: plannerFile, plannerPromptInjected: plannerInjected, executorPromptFile: cfg.executorPromptFile }, null, 1));
  } catch {}
  // 每 2 秒把排队或进行中的交接写进 handover-pending.json（只在变化时写），看门狗据此不去打扰这些会话。
  if (stateDirectory) ctx.effect?.(() => {
    let last;
    const timer = setInterval(() => {
      try {
        const sessions = handoverPendingSessions(stateDirectory);
        const key = sessions.join(',');
        if (key === last) return;
        mkdirSync(stateDirectory, { recursive: true });
        writeJsonAtomic(path.join(stateDirectory, 'handover-pending.json'), { updatedAt: new Date().toISOString(), sessions });
        last = key;
      } catch {}
    }, 2_000);
    timer.unref?.();
    return () => clearInterval(timer);
  });
  const handoverDeps = { directory: stateDirectory, aliases, purposeStore, intentStore, mergeHealthStore, autoResolveStore,
      activeGeminiWrites: () => [...activeGeminiWrites.values()], conductor, since: closeoutFrom,
      allowed: (agent) => !history.observe(agent)?.userStopped,
      sessionJobs: (owner) => sessionJobs(owner), pendingOf: (jobs) => pendingCloseout(jobs, closeoutFrom, reworkFrom),
      disableAutoContinue: cfg.autoHandover.disableAutoContinue,
      // 交接时通过宿主设置服务关掉旧会话在 dsh-client-auto-continue 里的自动继续；没装该插件时什么都不做。
      autoContinue: (id) => autoContinueFromSettings(ctx.get?.('settings'), outsideHmr(ctx.get?.('hmr')))(id),
      // 交接单里“最近的用户指令”排除重启续接的固定话术；有 session_read 工具时写上回看旧会话的用法。
      autoMessage: cfg.autoResume.message, sessionRead: () => Boolean(ctx.tools?.get?.('session_read')),
      workspaces, onResult: (result) => autoHandover.settled(result), withRunningJobs: cfg.autoHandover.withRunningJobs,
      summaryMinutes: cfg.autoHandover.summaryMinutes,
      // 绑着 LoopX 线程的会话：交接时把绑定挪给继任会话。每次交接都先查绑定；没装 loopx 时调用失败，交接照常。
      loopx: (args, cwd) => new Promise((resolve, reject) => {
        execFile(process.env.LOOPX_BIN || 'loopx', ['--registry', '.loopx/registry.json', '--format', 'json', ...args],
          { cwd, timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
            if (error) return reject(new Error(`loopx ${args[0]}: ${error.code ?? error.message}`));
            try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`loopx ${args[0]}: unreadable output`)); }
          });
      }) };
  if (stateDirectory) ctx.inject?.(['agents', 'sessionController', 'sessionQuery', 'sessionPersistence', 'goals', 'appReady'], (resumeCtx) => {
    restartQueue.attachLive(resumeCtx);
    registerResumeRequests({ ctx: resumeCtx, directory: stateDirectory, autoResume: cfg.autoResume, pluginFiber: ctx.fiber, previousLoad,
      // 自动兜底和热重载续接都跳过已交接和已归档的会话。
      retired: (id) => Boolean(aliases.successor(id)),
      archived: (id) => Boolean(ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes?.(id)) });
    registerHandoverRequests({ ctx: resumeCtx, ...handoverDeps });
  });
  // 旧版本交接出的继任会话落在“未分组”、标题是固定的交接标题：工作区服务可用后对每条现存链接修复一次。
  if (stateDirectory) ctx.inject?.(['workspaceRegistry', 'sessionController'], (repairCtx) => {
    void repairLinks({ registry: repairCtx.get('workspaceRegistry'), controller: repairCtx.get('sessionController'), aliases,
      directory: stateDirectory, logger: ctx.logger }).catch((error) => ctx.logger?.warn?.(`[codex-conductor] 旧交接修复失败：${errorText(error)}`));
  });
  // 低频定期对账 per-job 槽位与受阻对话合并（每 2 分钟，由插件现有 ctx.effect 定时机制驱动，不另起常驻进程）。
  if ((jobWorktreesFile || worktreesFile) && cfg.worktree.repos.length) ctx.effect?.(() => {
    const timer = setInterval(() => {
      if (disposed || reconcileInFlight) return;
      void (async () => {
        if (jobWorktreesFile) {
          await reconcileJobSlots().catch(error => ctx.logger?.warn?.(`[codex-conductor] per-job worktree 定期对账失败：${errorText(error)}`));
        } else {
          await retryBlockedConversationMerges().catch(error => ctx.logger?.warn?.(`[codex-conductor] 受阻合并定期重试失败：${errorText(error)}`));
          await retryBlockedIntentMerges().catch(error => ctx.logger?.warn?.(`[codex-conductor] 受阻目的合并定期重试失败：${errorText(error)}`));
        }
      })();
    }, RECONCILE_INTERVAL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  });
  // 仅 win32：低频定期（每 10 分钟）异步巡检 Windows 计划任务是否指向插件管理的临时工作区或槽位。
  if (persistScanPlatform === 'win32' && stateDirectory && persistScanner && (cfg.worktree.repos.length || cfg.worktree.root || worktreesFile || jobWorktreesFile)) ctx.effect?.(() => {
    const intervalMs = Math.max(100, persistScanThrottleMs || (10 * 60_000));
    const timer = setInterval(() => {
      if (disposed) return;
      triggerPersistIntoWorktreeScan();
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  });
  if (cfg.dagDispatch.enabled && cfg.dagDispatch.reconcileIntervalSeconds > 0 && stateDirectory) ctx.effect?.(() => {
    const intervalMs = Math.max(100, Math.round(cfg.dagDispatch.reconcileIntervalSeconds * 1000));
    const timer = setInterval(() => {
      if (disposed || dagReconcileInFlight) return;
      void reconcileDags().catch(error => ctx.logger?.warn?.(`[codex-conductor] DAG 定期对账失败：${errorText(error)}`));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  });
  if (parkedFile || cfg.autoVerify.mode !== 'off' || ((jobWorktreesFile || worktreesFile) && cfg.worktree.repos.length) || (cfg.dagDispatch.enabled && stateDirectory)) void Promise.resolve().then(() => {
    if (disposed) return;
    return Promise.all([
      scanParkedReviews().catch(parkedWarning),
      cfg.autoVerify.mode !== 'off' && scanAutoVerifications(2).catch(autoVerifyWarning),
      jobWorktreesFile && cfg.worktree.repos.length && reconcileJobSlots({ includeOrphans: true }).catch(error => ctx.logger?.warn?.(`[codex-conductor] per-job worktree 启动对账失败：${errorText(error)}`)),
      !jobWorktreesFile && worktreesFile && cfg.worktree.repos.length && retryBlockedConversationMerges().catch(error => ctx.logger?.warn?.(`[codex-conductor] 受阻合并启动重试失败：${errorText(error)}`)),
      !jobWorktreesFile && worktreesFile && cfg.worktree.repos.length && retryBlockedIntentMerges().catch(error => ctx.logger?.warn?.(`[codex-conductor] 受阻目的合并启动重试失败：${errorText(error)}`)),
      cfg.dagDispatch.enabled && stateDirectory && reconcileDags({ rescan: false }).catch(error => ctx.logger?.warn?.(`[codex-conductor] DAG 启动对账失败：${errorText(error)}`)),
    ]);
  });
}
