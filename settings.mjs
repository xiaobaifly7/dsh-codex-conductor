import { fileURLToPath } from 'node:url';
import path from 'node:path';

const reloadQuery = new URL(import.meta.url).search;
const { wslPath, normPath } = await import(new URL(`./guard.mjs${reloadQuery}`, import.meta.url));
const { REPEAT_FAILURE_DEFAULTS, AUTO_VERIFY_DEFAULTS, AUTO_VERIFY_MODES, validRepeatFailureField } = await import(new URL(`./runtime.mjs${reloadQuery}`, import.meta.url));
const { AUTO_HANDOVER_DEFAULTS } = await import(new URL(`./handover.mjs${reloadQuery}`, import.meta.url));
const { AUTO_ANSWER_DEFAULTS, normalizeAutoAnswer } = await import(new URL(`./autoanswer.mjs${reloadQuery}`, import.meta.url));
const { DAG_DISPATCH_DEFAULTS, normalizeDagDispatch } = await import(new URL(`./dag.mjs${reloadQuery}`, import.meta.url));
const { ENGINE_PARAMETER } = await import(new URL(`./engines.mjs${reloadQuery}`, import.meta.url));
const { EFFORTS } = await import(new URL(`./dispatch-validation.mjs${reloadQuery}`, import.meta.url));

export const name = 'codex-conductor';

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
  plannerFallback: 'off',
  permitLifetimeHours: 4,
  permitAutoRenew: false,
  firstPartyTools: [],
  crossEngineVerify: true,
  // 核验单的引擎（codex/gemini），lockEngine 时也生效；留空按 lockEngine / crossEngineVerify
  verifyEngine: '',
  verifyModel: '',
  verifyFallback: {
    enabled: false, chain: ['codex/gpt-6.1-sol', 'gemini', 'planner'],
    onRefusal: true, onTaskConflictBlocked: true, onQuotaExhausted: true,
  },
  verifyEffort: '',
  verifyPaused: false,
  maxReworkRounds: 3,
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
  // 一句话另开对话：原会话认领到这条消息时最多等派生这么多秒，等不到就让原消息照常进入模型，派生在后台接着跑
  plainDeriveWaitSeconds: 20,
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
  dispatchGate: null,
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

const DISPATCH_GATE_MODES = ['block', 'rewrite', 'warn', 'off'];
const validDispatchGate = (value) => value === null || DISPATCH_GATE_MODES.includes(value) ||
  (value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(k => ['mode', 'rulesFile', 'allowInlineWaiver', 'rules'].includes(k)) &&
    (value.mode === undefined || DISPATCH_GATE_MODES.includes(value.mode)) &&
    (value.rulesFile === undefined || typeof value.rulesFile === 'string') &&
    (value.allowInlineWaiver === undefined || typeof value.allowInlineWaiver === 'boolean') &&
    (value.rules === undefined || (value.rules !== null && typeof value.rules === 'object' && !Array.isArray(value.rules) &&
      Object.values(value.rules).every(v => typeof v === 'boolean' || DISPATCH_GATE_MODES.includes(v)))));

function settings(config, logger) {
  // A misspelt key (workspace for workspaces) would otherwise switch the guard off without a trace.
  const unknownConfig = Object.keys(config).filter(key => !Object.hasOwn(DEFAULTS, key));
  if (unknownConfig.length) logger?.warn?.(`[codex-conductor] 未知配置项 ${unknownConfig.join(', ')} 已忽略，请核对拼写`);
  config = Object.fromEntries(Object.entries(DEFAULTS).map(([key, defaults]) => {
    const fallback = config.runnerMode === 'native' ? (nativeDefaults[key] ?? defaults) : defaults;
    const value = config[key];
    const counts = ['maxRunningJobs', 'maxSessionJobs', 'maxSessionTokens', 'maxGeminiRunningJobs'];
    const optionalBudget = ['timeoutSeconds', 'idleTimeoutSeconds', 'retries', 'lockTimeoutSeconds', 'maxStorageMb', ...counts].includes(key);
    if (value === undefined || (value === '' && key !== 'plannerFallback' && (typeof fallback === 'string' || optionalBudget))) return [key, fallback];
    const valid = optionalBudget
      ? value === null || (Number.isFinite(value) && (key === 'retries' ? Number.isInteger(value) && value >= 0
        : counts.includes(key) ? Number.isInteger(value) && value > 0 : value > 0))
      : key === 'stateDir' ? typeof value === 'string' && path.isAbsolute(value)
      : ['agyAskPerHour', 'maxReworkRounds', 'plainDeriveWaitSeconds'].includes(key) ? Number.isSafeInteger(value) && value > 0
      : key === 'permitLifetimeHours' ? typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 720
      : key === 'runnerMode' ? ['native', 'wsl'].includes(value)
      : key === 'plannerReads' ? ['open', 'products'].includes(value)
      : key === 'plannerFallback' ? ['off', 'observe', 'guarded'].includes(value)
      : key === 'toolPolicy' ? ['denylist', 'allowlist'].includes(value)
      : key === 'closeoutEvidence' ? ['independent', 'planner', 'off'].includes(value)
      : key === 'acceptOpenEvidence' ? ['strict', 'relaxed', 'off'].includes(value)
      : key === 'ownerDecisions' ? ['planner', 'owner'].includes(value)
      : key === 'autoVerify' ? AUTO_VERIFY_MODES.includes(value) || (value !== null && typeof value === 'object' && !Array.isArray(value))
      : key === 'taskBriefGuard' ? ['block', 'warn', 'off'].includes(value)
      : key === 'dispatchGate' ? validDispatchGate(value)
      : key === 'statusWake' ? ['any', 'steer', 'off'].includes(value)
      : ['defaultEngine', 'verifyEngine'].includes(key) ? ENGINE_PARAMETER.enum.includes(value)
      : key === 'verifyModel' ? typeof value === 'string' && value.length <= 80 && /^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)*$/.test(value) &&
        (typeof config.model !== 'string' || !config.model.includes('/') || value.includes('/'))
      : key === 'verifyEffort' ? EFFORTS.includes(value)
      : key === 'effortOverride' ? ['planner', 'raise-only-listed', 'config'].includes(value)
      : ['handoverSuggestMessages', 'handoverContextTokens', 'acceptanceWarnAbove', 'continueFreshAboveTokens'].includes(key) ? Number.isInteger(value) && value >= 0
      : key === 'runnerAgentsMd' ? typeof value === 'string' && (['none', 'bundled'].includes(value) || /^(?:[A-Za-z]:[\\/]|\/)[^\r\n]*$/.test(value))
      : ['allowTools', 'firstPartyTools'].includes(key) ? Array.isArray(value) && value.every(name => typeof name === 'string' && name.trim())
      : key === 'mcpWriteAllow' ? Array.isArray(value) && value.every(name => typeof name === 'string' && /^mcp__/i.test(name.trim()))
      : key === 'plannerReadAllow' ? Array.isArray(value) && value.every(p => typeof p === 'string' && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(p))
      : ['autoResume', 'autoHandover', 'autoAnswer', 'modelAB', 'repeatFailureGuard', 'worktree', 'dagDispatch', 'verifyFallback'].includes(key) ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : ['codexRoute', 'gemini'].includes(key) ? value === null || (typeof value === 'object' && !Array.isArray(value))
        : Array.isArray(fallback) ? Array.isArray(value)
          : typeof value === typeof fallback && (typeof value !== 'number' || Number.isFinite(value));
    if (!valid) logger?.warn?.(`[codex-conductor] 忽略无效的配置 ${key}，使用默认值`);
    return [key, valid ? value : fallback];
  }));
  const rawFallback = config.verifyFallback;
  const fallback = { ...DEFAULTS.verifyFallback };
  for (const [key, value] of Object.entries(rawFallback)) {
    if (!Object.hasOwn(fallback, key)) {
      unknownConfig.push(`verifyFallback.${key}`);
      logger?.warn?.(`[codex-conductor] 未知配置项 verifyFallback.${key} 已忽略，请核对拼写`);
    } else if (key !== 'chain') {
      if (typeof value !== 'boolean') logger?.warn?.(`[codex-conductor] verifyFallback.${key} 必须是布尔值，已按 false 处理`);
      fallback[key] = value === true;
    }
  }
  const targets = rawFallback.chain === undefined ? fallback.chain : rawFallback.chain;
  const engine = config.verifyEngine || (config.lockEngine && config.defaultEngine);
  const model = config.verifyModel || config.model;
  const primary = engine === 'gemini' ? 'gemini' : model.includes('/') ? model : `codex/${model}`;
  const chain = new Set();
  if (!Array.isArray(targets)) logger?.warn?.('[codex-conductor] verifyFallback.chain 必须是数组，已禁用回退');
  for (const item of Array.isArray(targets) ? targets : []) {
    const target = typeof item === 'string' ? item.trim() : '';
    if (target !== 'gemini' && target !== 'planner' && !(target.length <= 80 && /^codex\/[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(target))) {
      logger?.warn?.('[codex-conductor] 已忽略无效的 verifyFallback.chain 目标');
    } else if (target !== primary) chain.add(target);
  }
  if (chain.delete('planner')) chain.add('planner');
  config.verifyFallback = { ...fallback, enabled: fallback.enabled && chain.size > 0, chain: [...chain] };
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
      // Restrict Gemini pool selection and quota tiering strictly to listed planTier values (e.g. ['ultra']).
      config.gemini.allowedPlanTiers = [];
      if (gemini.allowedPlanTiers !== undefined) {
        if (Array.isArray(gemini.allowedPlanTiers) && gemini.allowedPlanTiers.every(t => typeof t === 'string' && t.trim().length > 0)) {
          config.gemini.allowedPlanTiers = [...new Set(gemini.allowedPlanTiers.map(t => t.trim().toLowerCase()))];
        } else {
          logger?.warn?.('[codex-conductor] 忽略无效的配置 gemini.allowedPlanTiers，必须是非空字符串数组（如 ["ultra"]）');
        }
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
    firstPartyTools: config.firstPartyTools.map(name => name.trim()),
    mcpWriteAllow: config.mcpWriteAllow.map(name => name.trim()),
    seenTools: new Set(),
    unknownConfig,
  };
}

export { bundledAgentsMd, nativeDefaults, DEFAULTS, settings };
