import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const ENGINE_GUIDANCE = 'Codex 适合常规工程执行和原 Codex 线程续接。Gemini 使用 Windows Antigravity，任务目录须在 Windows 盘符下；只有主机访问任务能运行命令和写文件，沙箱内只能读文件；需配置 gemini.command。';
export const ENGINE_PARAMETER = { type: 'string', enum: ['codex', 'gemini'], description: ENGINE_GUIDANCE };
const GEMINI_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export function checkEngine(engine) {
  if (engine !== undefined && !ENGINE_PARAMETER.enum.includes(engine)) {
    throw new Error('engine 必须是 codex 或 gemini');
  }
}

export const jobEngine = (job) => job?.engine ?? job?.task_options?.engine ?? 'codex';
// lockEngine: every task, continuation and verification runs on defaultEngine, whatever the planner passes.
// Only internal verification routing can override a locked engine, never tool arguments.
export function runEngine(args, cfg, verification = false, routing) {
  if (verification && args.write === false && cfg.verifyFallback?.enabled) {
    const target = routing?.verify_fallback_target;
    if (target && target !== 'planner' && cfg.verifyFallback.chain.includes(target)) {
      return target === 'gemini' ? 'gemini' : 'codex';
    }
    if (cfg.verifyEngine) return cfg.verifyEngine;
  }
  if (verification && cfg.verifyEngine) return cfg.lockEngine ? cfg.verifyEngine : args.engine ?? cfg.verifyEngine;
  return cfg.lockEngine ? cfg.defaultEngine ?? 'codex' : args.engine ?? (args.resume ? 'codex' : cfg.defaultEngine ?? 'codex');
}

// 未锁定时规划端看到的是实际生效的默认引擎；以前只给一般建议（“常规工程用 Codex”），默认改成 Gemini 后规划端仍显式传 engine: "codex" 覆盖了配置。
export function defaultEngineLine(cfg, codexQuotaUntil = 0) {
  const engine = cfg.defaultEngine ?? 'codex';
  const quota = engine === 'codex' && codexQuotaUntil > Date.now()
    ? `（Codex 额度用完，预计 ${new Date(codexQuotaUntil).toLocaleString('zh-CN', { hour12: false })} 恢复，这期间可接替的新任务实际改派 Gemini）` : '';
  return `当前新任务默认用 ${engine === 'gemini' ? 'Gemini' : 'Codex'}${quota}，省略 engine 就用它；只有用户明确要求换引擎，或失败回执要求接替时才传 engine，不要凭一般建议自行指定。`;
}

// The text planners see for engine choice: the general guidance, or which engine and model every task now uses.
export function engineGuidance(cfg) {
  if (!cfg.lockEngine) return ENGINE_GUIDANCE + defaultEngineLine(cfg);
  const gemini = (cfg.defaultEngine ?? 'codex') === 'gemini';
  const verify = cfg.verifyEngine && cfg.verifyEngine !== (cfg.defaultEngine ?? 'codex') ? cfg.verifyEngine : '';
  const modelNote = cfg.gemini?.forceModel === false
    ? `默认 ${cfg.gemini?.executionModel ?? cfg.gemini?.model}，可按单传 model 分层指定`
    : `${cfg.gemini?.executionModel ?? cfg.gemini?.model}`;
  const tierNote = Array.isArray(cfg.gemini?.allowedPlanTiers) && cfg.gemini.allowedPlanTiers.length
    ? `，仅限 ${cfg.gemini.allowedPlanTiers.join('/')} 套餐账号`
    : '';
  return `执行端已锁定为 ${gemini ? `Gemini（${modelNote}${tierNote}）` : 'Codex'}：codex_run、codex_continue` +
    (verify ? ` 由它执行，codex_verify 由 ${verify === 'codex' ? 'Codex' : 'Gemini'} 执行` : '、codex_verify 都由它执行') + '，传 engine 会被忽略。' + (gemini ? '返工用 codex_continue(job_id)，不要传 resume；续接原 Codex 任务时插件自动转给 Gemini 并附上轮交接。' +
    '任务目录须在 Windows 盘符下；只有主机访问任务能运行命令和写文件。' : '');
}

export function verifyEngine(requested, source, cfg) {
  if (cfg.verifyEngine) return cfg.verifyEngine;
  if (cfg.lockEngine) return cfg.defaultEngine ?? 'codex';
  const engine = jobEngine(source);
  if (requested !== undefined) return requested;
  if (cfg.crossEngineVerify === false) return engine;
  return engine === 'gemini' ? 'codex' : cfg.gemini?.command ? 'gemini' : 'codex';
}

const samePath = (a, b) => path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();

// DSH agy 账号池额度停用阈值（与 DSH agy-link isAccountEligible 一致）：5 小时剩余 <=10% 或周剩余 <=5% 时停用该号。
export const QUOTA_BENCH_5H = 0.10;
export const QUOTA_BENCH_WEEKLY = 0.05;
// 动态 Gemini 并发上限档位阈值（均为 0..1 的剩余比例，按所有可用账号的最高 5 小时剩余与周剩余合计判定）：
// - 健康（healthy）：存在可用号 5h >40% 且可用号周额度合计 >60% -> 使用配置值 maxGeminiRunningJobs
// - 偏紧（tight）：可用号最高 5h 在 20%–40% 或周额度合计在 25%–60% -> 上限 8（与配置值取较小值）
// - 临近停用（critical）：可用号最高 5h 在 10%–20% 或周额度合计 <25% -> 上限 3（与配置值取较小值）
export const QUOTA_TIER_HEALTHY_5H = 0.40;
export const QUOTA_TIER_HEALTHY_WEEKLY_SUM = 0.60;
export const QUOTA_TIER_TIGHT_5H = 0.20;
export const QUOTA_TIER_TIGHT_WEEKLY_SUM = 0.25;
export const QUOTA_CAP_TIGHT = 8;
export const QUOTA_CAP_CRITICAL = 3;

const quotaFamily = (model) => (/argon/i.test(model ?? '') ? 'argon' : 'google');
const quotaEntry = (account, family) => account.quotas?.[family] ?? (family === 'argon' ? account.quotas?.google : undefined);
const quotaCleared = (account, family, q) => {
  const cleared = account.quotaGateClearedAt?.[family];
  return cleared !== undefined && (q.updatedAt ?? 0) <= cleared;
};
const quotaPending = (time, now) => !time || !(Date.parse(time) <= now);

// 只读取额度和登录/冷却状态字段，绝不访问或输出 token、email 或其他凭据字段。
function accountBenchState(account, family, now) {
  const q = quotaEntry(account, family);
  if (!q || quotaCleared(account, family, q)) return { benched5h: false, benchedWeekly: false };
  const benched5h = typeof q.remainingFraction === 'number' && q.remainingFraction <= QUOTA_BENCH_5H && quotaPending(q.resetTime, now);
  const benchedWeekly = typeof q.weeklyFraction === 'number' && q.weeklyFraction <= QUOTA_BENCH_WEEKLY && quotaPending(q.weeklyResetTime, now);
  return { benched5h, benchedWeekly };
}

function readPoolAccounts(file) {
  const pool = JSON.parse(readFileSync(file, 'utf8'));
  const dirOf = (a) => (typeof a?.dir === 'string' && a.dir ? a.dir : a?.systemHome === true ? homedir() : '');
  const accounts = Array.isArray(pool?.accounts) ? pool.accounts.filter(dirOf).map((a) => ({ ...a, dir: dirOf(a) })) : [];
  return { pool, accounts };
}

function poolEligibility(accounts, family, now) {
  const candidates = accounts.filter((a) => a.enabled === true && !a.authRequired && !(a.cooldowns?.[family]?.cooldownUntil > now));
  const usable = candidates.filter((a) => {
    const state = accountBenchState(a, family, now);
    return !state.benched5h && !state.benchedWeekly;
  });
  const coolingDown = accounts.filter((a) => {
    if (a.enabled !== true || a.authRequired) return false;
    const until = a.cooldowns?.[family]?.cooldownUntil;
    if (!(until > now)) return false;
    const state = accountBenchState(a, family, now);
    return !state.benched5h && !state.benchedWeekly;
  });
  return { usable, coolingDown };
}

function readModelCatalog(file) {
  if (!file) return null;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function accountCatalogEntry(entry) {
  const models = entry?.models;
  if (!Array.isArray(models) || !models.length) return null;
  const labels = [];
  const names = new Set();
  for (const m of models) {
    if (typeof m?.id !== 'string' || !m.id.trim()) continue;
    const id = m.id.trim();
    const efforts = Array.isArray(m.efforts)
      ? m.efforts.filter((e) => typeof e === 'string' && e.trim()).map((e) => e.trim())
      : [];
    labels.push(efforts.length ? `${id}（${efforts.join('/')}）` : id);
    const idKey = id.toLowerCase();
    names.add(idKey);
    names.add(idKey.replace(/\./g, '-'));
    for (const effort of efforts) {
      const full = `${idKey}-${effort.toLowerCase()}`;
      names.add(full);
      names.add(full.replace(/\./g, '-'));
    }
  }
  return names.size ? { labels: [...new Set(labels)], names } : null;
}

function catalogForAccount(catalog, account, totalAccounts, model) {
  if (!catalog) return null;
  const byAccount = account?.id && catalog.accounts && typeof catalog.accounts === 'object'
    ? accountCatalogEntry(catalog.accounts[account.id]) : null;
  if (byAccount) return byAccount;
  const hasAccounts = catalog.accounts && typeof catalog.accounts === 'object' && Object.keys(catalog.accounts).length > 0;
  if (!hasAccounts && totalAccounts === 1 && !isNeon(model)) return accountCatalogEntry(catalog.current);
  return null;
}

function modelInCatalog(model, entry) {
  const key = String(model ?? '').trim().toLowerCase();
  return !key || entry.names.has(key) || entry.names.has(key.replace(/\./g, '-'));
}

export const isNeon = model => /(?:^|-)neon(?:-|$)/i.test(String(model ?? '').trim());

const GEMINI_SERIES_RE = /\b(neon|carbon|argon|helium|hydrogen)\b/gi;
const QUOTA_GROUP_MODELS_RE = /models within this group:\s*([^\r\n]+)/i;

function geminiModelSeries(model) {
  const m = /(?:^|-)(neon|carbon|argon|helium|hydrogen)(?:-|$)/i.exec(String(model ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

// When model-catalog.json lacks an entry for an account, pool.json's quota description
// ("Models within this group: Gemini Helium, Gemini Hydrogen") is still authoritative
// if it explicitly enumerates recognized Gemini 4 series without listing the requested one.
function quotaGroupExcludesModel(account, family, model) {
  if (family !== 'google') return false;
  const series = geminiModelSeries(model);
  if (!series) return false;
  const desc = account?.quotas?.google?.description;
  if (typeof desc !== 'string') return false;
  const match = QUOTA_GROUP_MODELS_RE.exec(desc);
  if (!match) return false;
  const listed = new Set([...match[1].matchAll(GEMINI_SERIES_RE)].map(item => item[1].toLowerCase()));
  return listed.size > 0 && !listed.has(series);
}

function normalizePlanTiers(allowedPlanTiers) {
  if (!Array.isArray(allowedPlanTiers) || !allowedPlanTiers.length) return [];
  return [...new Set(allowedPlanTiers.map(t => String(t ?? '').trim().toLowerCase()).filter(Boolean))];
}

function filterByPlanTiers(accounts, allowedPlanTiers) {
  const allowed = normalizePlanTiers(allowedPlanTiers);
  if (!allowed.length) return accounts;
  const set = new Set(allowed);
  return accounts.filter(account => set.has(String(account?.planTier ?? '').trim().toLowerCase()));
}

function compatibleAccounts(accounts, catalog, model, totalAccounts = accounts.length) {
  if (!model) return accounts;
  const family = quotaFamily(model);
  return accounts.filter(account => {
    const entry = catalogForAccount(catalog, account, totalAccounts, model);
    if (entry) return modelInCatalog(model, entry);
    return !quotaGroupExcludesModel(account, family, model);
  });
}

export const quotaOptions = cfg => ({
  maxWaitMs: (cfg.lockTimeoutSeconds ?? 600) * 1000,
  modelCatalog: cfg.gemini.modelCatalog,
  quotaTierCap: cfg.gemini.quotaTierCap,
  allowedPlanTiers: cfg.gemini.allowedPlanTiers,
});

// 只输出账号 alias/id，绝不访问或输出邮箱、令牌等凭据字段。
function accountDisplay(account) {
  const alias = typeof account?.alias === 'string' ? account.alias.trim() : '';
  const id = typeof account?.id === 'string' && account.id.trim() ? account.id.trim() : '未知账号';
  return alias ? `${alias}（${id}）` : id;
}

function modelMismatch(message) {
  return Object.assign(new Error(`${message}。请用户本人确认模型或切换账号后再试，不要原样重派。`),
    { code: 'MODEL_UNAVAILABLE', accountReason: 'model', retryAt: null });
}

function accountRecovery(accounts, family, now) {
  const reasons = new Map();
  let earliest = Infinity;
  for (const account of accounts) {
    if (account.enabled !== true) {
      reasons.set('disabled', '账号已停用，请用户本人启用');
      continue;
    }
    if (account.authRequired) {
      reasons.set('login', '需要用户本人重新登录');
      continue;
    }
    const { benched5h, benchedWeekly } = accountBenchState(account, family, now);
    const quota = quotaEntry(account, family);
    const until = account.cooldowns?.[family]?.cooldownUntil;
    const waits = [];
    if (until > now) {
      reasons.set('cooldown', '账号冷却中');
      waits.push(Number(until));
    }
    if (benched5h) {
      reasons.set('quota_5h', '5 小时额度耗尽或已到停用阈值');
      waits.push(Date.parse(quota.resetTime));
    }
    if (benchedWeekly) {
      reasons.set('quota_weekly', '每周的额度耗尽或已到停用阈值');
      waits.push(Date.parse(quota.weeklyResetTime));
    }
    const ready = Math.max(...waits);
    if (ready > now && Number.isFinite(new Date(ready).getTime())) earliest = Math.min(earliest, ready);
  }
  if (!accounts.length) reasons.set('empty', '没有已配置的账号，请用户本人添加账号');
  return { reasons, retryAt: Number.isFinite(earliest) ? earliest : null };
}

// 只读 DSH agy 插件的账号池：每个账号有自己的 HOME 目录和代理，换号、冷却和额度由 DSH 插件维护，这里不写回。
// home 是续接原会话时原账号的目录：agy 会话按 HOME 分开保存，续接只能回到原账号。
// 选号按 DSH agy-link 的 isAccountEligible：启用、未要求重新登录、未冷却，额度组剩余不到 10% 或本周不到 5% 时等它重置。
// 额度列表仅用于排序，账号目录缺失时保留候选。
// 若 model-catalog.json 已记录该账号的可用模型目录且不包含请求模型，则在预检（入队前）直接拒绝并列出目录内模型。
// 主账号用系统用户目录（systemHome，没有 dir），HOME 取本机用户目录；此前它被整个漏掉，池里只剩一个号。
function poolCandidatesForModel(file, model, home, { modelCatalog, maxWaitMs = 0, allowedPlanTiers } = {}) {
  let pool;
  let accounts;
  try {
    ({ pool, accounts } = readPoolAccounts(file));
  } catch (error) {
    throw new Error(`读取 DSH agy 账号池失败（${file}）：${error.message}`);
  }
  const tiers = normalizePlanTiers(allowedPlanTiers);
  const totalAccounts = accounts.length;
  const catalog = model ? readModelCatalog(modelCatalog || path.join(path.dirname(file), 'model-catalog.json')) : null;
  if (home) {
    const account = accounts.find((a) => samePath(a.dir, home));
    if (!account) throw new Error('原 Gemini 会话所在的 agy 账号已不在 DSH 账号池里，无法续接；请用 fresh: true 开新会话');
    if (tiers.length && !filterByPlanTiers([account], tiers).length) {
      throw Object.assign(
        new Error(`原 Gemini 会话所在账号 ${accountDisplay(account)} 的套餐档位（${account.planTier || '未知'}）不在允许列表（${tiers.join('、')}）中，已拒绝续接；请用 fresh: true 在允许的套餐账号上开新会话`),
        { code: 'NO_ACCOUNT', accountReason: 'plan_tier', retryAt: null },
      );
    }
    const entry = catalogForAccount(catalog, account, totalAccounts, model);
    if (entry && !modelInCatalog(model, entry)) {
      throw modelMismatch(`账号目录不匹配：模型 ${model} 不在原会话账号 ${accountDisplay(account)} 的模型目录中（目录里有：${entry.labels.join('、')}）；未入队。请换用该账号目录里的模型，或用 fresh: true 开新会话`);
    }
    accounts = [account];
  } else if (tiers.length) {
    accounts = filterByPlanTiers(accounts, tiers);
    if (!accounts.length) {
      throw Object.assign(
        new Error(`DSH agy 账号池里没有符合允许套餐（${tiers.join('、')}）的账号，已拒绝回退到其他套餐账号；请先在 DSH agy 插件中准备对应套餐账号后再试`),
        { code: 'NO_ACCOUNT', accountReason: 'plan_tier', retryAt: null },
      );
    }
  }
  const family = quotaFamily(model);
  const now = Date.now();
  const base = (id) => String(id ?? '').trim().toLowerCase().replace(/\./g, '-').replace(/-(?:low|medium|high|xhigh|max)$/, '');
  const supports = (a) => {
    if (!model) return true;
    if (family === 'argon') return a.quotas?.argon !== undefined || a.dedicatedGroups?.includes('argon') === true ||
      (a.quotas?.google?.models ?? []).some((m) => /argon/i.test(m?.modelId ?? ''));
    const listed = a.quotas?.[family]?.models;
    return !Array.isArray(listed) || !listed.length || listed.some((m) => base(m?.modelId) === base(model));
  };
  const compatible = home ? accounts : compatibleAccounts(accounts, catalog, model, totalAccounts);
  const { usable, coolingDown } = poolEligibility(compatible, family, now);
  const pick = (list) => [pool.activeAccountIds?.[family], pool.lastActiveAccountId].map((id) => list.find((a) => a.id === id)).find(Boolean) ?? list[0];
  if (!compatible.length && accounts.length) {
    const selected = pick(accounts.filter(supports)) ?? pick(accounts);
    const entry = catalogForAccount(catalog, selected, accounts.length, model);
    const listedLabel = entry
      ? entry.labels.join('、')
      : (QUOTA_GROUP_MODELS_RE.exec(selected?.quotas?.google?.description ?? '')?.[1]?.trim() || '未包含请求模型');
    const others = accounts.length > 1 ? `（其余 ${accounts.length - 1} 个账号目录同样不包含 ${model}）` : '';
    throw modelMismatch(`账号目录不匹配：没有支持 ${model} 的账号。模型 ${model} 不在选中账号 ${accountDisplay(selected)} 的模型目录中（目录里有：${listedLabel}）${others}；未入队。请换用目录里的模型，或切换支持 ${model} 的账号`);
  }
  let poolCandidates = usable;
  if (!usable.length && maxWaitMs > 0 && coolingDown.length) {
    const recoverable = coolingDown.filter((a) => a.cooldowns[family].cooldownUntil - now <= maxWaitMs);
    if (recoverable.length) {
      poolCandidates = [...recoverable].sort((a, b) => a.cooldowns[family].cooldownUntil - b.cooldowns[family].cooldownUntil);
    }
  }
  const account = !usable.length && poolCandidates.length
    ? (poolCandidates.find(supports) ?? poolCandidates[0])
    : (pick(poolCandidates.filter(supports)) ?? pick(poolCandidates));
  if (!account) {
    const unavailable = home ? '原会话账号不可用' : 'DSH agy 账号池里没有可用账号';
    const { reasons, retryAt } = accountRecovery(compatible, family, now);
    const accountReason = [...reasons.keys()].join(',');
    if (reasons.has('quota_5h') && !reasons.has('quota_weekly') && !reasons.has('cooldown')) {
      const earliestMs = retryAt;
      const resetDisplay = Number.isFinite(earliestMs)
        ? `${new Date(earliestMs).toISOString()}（本地 ${new Date(earliestMs).toLocaleString('zh-CN', { hour12: false })}）`
        : '未知';
      throw Object.assign(new Error(`${unavailable}：${home ? model || 'Gemini' : `没有能用 ${model || 'Gemini'} 的账号`}（${home ? '原会话账号目前' : '所有启用且已登录账号目前均'}只因 5 小时额度停用，最近一次 5 小时额度重置时间：${resetDisplay}）；请先做其他获准工作，等到重置时间再派单。${[reasons.get('login'), reasons.get('disabled')].filter(Boolean).join('、')}`),
        { accountReason },
        { code: 'GEMINI_QUOTA_5H', retryAt: Number.isFinite(earliestMs) ? earliestMs : null });
    }
    const category = retryAt ? '（冷却中或额度不足）' : '';
    const when = retryAt ? `预计最早 ${new Date(retryAt).toISOString()} 恢复，届时再试` : '恢复时间未知，等账号状态变化后再试';
    throw Object.assign(new Error(`${unavailable}${category}：没有能用 ${model || 'Gemini'} 的账号（${[...reasons.values()].join('、')}）。${when}，不要原样重派。` +
      (home ? '请等待原账号恢复，或用 fresh: true 开新会话。' : '')),
      { code: 'NO_ACCOUNT', accountReason, retryAt });
  }
  if (!isNeon(model) && !tiers.length) return [account];
  const rank = candidate => {
    if (catalogForAccount(catalog, candidate, totalAccounts, model)) return 0;
    const quota = candidate.quotas?.google;
    return /\bneon\b/i.test(quota?.description ?? '') ||
      (Array.isArray(quota?.models) && quota.models.some(item => base(item?.modelId) === base(model))) ? 1 : 2;
  };
  const ordered = [account, ...poolCandidates.filter(candidate => candidate !== account)];
  return isNeon(model) ? ordered.sort((left, right) => rank(left) - rank(right)) : ordered;
}

export function poolAccounts(file, model, home, options) {
  return poolCandidatesForModel(file, model, home, options);
}

export function poolAccount(file, model, home, options) {
  return poolCandidatesForModel(file, model, home, options)[0];
}

// 按 pool.json 中可用账号余量计算档位；quotaTierCap=false 时只报告档位，并发上限直接用配置值。
// 读取 pool.json 失败时退回配置值并通过 warn 输出警告；绝不读取或输出 token / 凭据字段。
export function geminiQuotaCap(file, model, configuredCap, { warn, now = Date.now(), quotaTierCap = true, maxWaitMs = 0, modelCatalog, allowedPlanTiers } = {}) {
  const configured = configuredCap ?? null;
  if (!file) {
    return { tier: 'configured', label: '配置值', cap: configured, configured, tierCap: null, usableCount: null, quotaTierCap };
  }
  let accounts;
  try {
    ({ accounts } = readPoolAccounts(file));
  } catch (error) {
    warn?.(`[codex-conductor] 读取 DSH agy 账号池失败，Gemini 并发上限退回配置值 ${configured ?? '未设'}：${error.message}`);
    return { tier: 'fallback', label: '回退配置', cap: configured, configured, tierCap: null, usableCount: null, quotaTierCap };
  }
  const totalAccounts = accounts.length;
  const scopedAccounts = filterByPlanTiers(accounts, allowedPlanTiers);
  const family = quotaFamily(model);
  const catalog = model && readModelCatalog(modelCatalog || path.join(path.dirname(file), 'model-catalog.json'));
  const { usable, coolingDown } = poolEligibility(compatibleAccounts(scopedAccounts, catalog, model, totalAccounts), family, now);
  if (!usable.length) {
    if (maxWaitMs > 0 && coolingDown.some((a) => a.cooldowns[family].cooldownUntil - now <= maxWaitMs)) {
      const tierCap = QUOTA_CAP_CRITICAL;
      const cap = quotaTierCap === false ? configured : configured == null ? tierCap : Math.min(configured, tierCap);
      return { tier: 'cooling_down', label: '冷却排队', cap, configured, tierCap, usableCount: 0, quotaTierCap };
    }
    return { tier: 'exhausted', label: '无可用账号', cap: quotaTierCap === false ? configured : 0, configured, tierCap: 0, usableCount: 0, quotaTierCap };
  }
  const fiveHValues = [];
  const weeklyValues = [];
  for (const a of usable) {
    const q = quotaEntry(a, family);
    if (!q || quotaCleared(a, family, q)) continue;
    if (typeof q.remainingFraction === 'number') {
      fiveHValues.push(quotaPending(q.resetTime, now) ? q.remainingFraction : 1);
    }
    if (typeof q.weeklyFraction === 'number') {
      weeklyValues.push(quotaPending(q.weeklyResetTime, now) ? q.weeklyFraction : 1);
    }
  }
  const max5h = fiveHValues.length ? Math.max(...fiveHValues) : null;
  const weeklySum = weeklyValues.length ? weeklyValues.reduce((sum, v) => sum + v, 0) : null;
  let tier = 'healthy';
  let label = '健康';
  let tierCap = configured;
  if ((max5h !== null && max5h < QUOTA_TIER_TIGHT_5H) || (weeklySum !== null && weeklySum < QUOTA_TIER_TIGHT_WEEKLY_SUM)) {
    tier = 'critical';
    label = '临近停用';
    tierCap = QUOTA_CAP_CRITICAL;
  } else if ((max5h !== null && max5h <= QUOTA_TIER_HEALTHY_5H) || (weeklySum !== null && weeklySum <= QUOTA_TIER_HEALTHY_WEEKLY_SUM)) {
    tier = 'tight';
    label = '偏紧';
    tierCap = QUOTA_CAP_TIGHT;
  }
  const cap = quotaTierCap === false ? configured : configured == null ? tierCap : (tierCap == null ? configured : Math.min(configured, tierCap));
  return { tier, label, cap, configured, tierCap, usableCount: usable.length, quotaTierCap };
}

export function formatQuotaCapLine(capInfo) {
  if (!capInfo) return '';
  if (capInfo.quotaTierCap === false) {
    return `Gemini 并发上限档位：${capInfo.label}（未启用限流，使用配置并发上限 ${capInfo.cap ?? '不设单独上限'}）`;
  }
  const detail = capInfo.tier === 'fallback'
    ? `读取账号池失败，实际上限 ${capInfo.cap ?? '未设'}，配置 ${capInfo.configured ?? '未设'}`
    : `实际上限 ${capInfo.cap ?? '未设'}，配置 ${capInfo.configured ?? '未设'}`;
  return `Gemini 并发上限档位：${capInfo.label}（${detail}）`;
}

// Codex 报额度用完时这一单结束的错误里带恢复时间（本机时区）：跨天写 try again at Nov 23rd, 2026 11:23 PM，当天只写 11:23 PM。
// 返回恢复的毫秒时间戳；只有时刻时补上这单结束那天的日期，早于结束时间就算第二天；没有可解析的时间时从这单结束起停 30 分钟。
// 这两种都要知道结束时间，不知道就不停，免得翻看旧任务时重新计时。不是额度错误返回 0。
export function codexQuotaUntil(error, finishedAt, knownQuota = false) {
  if (!knownQuota && !/usage limit/i.test(error ?? '')) return 0;
  const stated = /try again at ([^.\n]+)/i.exec(error)?.[1].replace(/(\d)(?:st|nd|rd|th)\b/, '$1').trim();
  const at = stated ? Date.parse(stated) : NaN;
  if (!Number.isNaN(at)) return at;
  if (!finishedAt) return 0;
  const ended = finishedAt * 1000;
  const today = /^\d{1,2}:\d{2}\s*[AP]M$/i.test(stated ?? '') ? Date.parse(`${new Date(ended).toDateString()} ${stated}`) : NaN;
  return Number.isNaN(today) ? ended + 30 * 60_000 : today > ended ? today : today + 86_400_000;
}

export function geminiArgv(args, cfg, { warn, onQuotaCap } = {}) {
  if (!cfg.gemini?.command) throw new Error('Gemini 执行需要在插件中配置 gemini.command');
  // forceModel / forceEffort: the configured model and effort apply to every Gemini job, continued conversations included
  // (agy switches the model of a conversation it resumes).
  const effort = cfg.gemini.forceEffort ? cfg.gemini.executionEffort : args.effort ?? (args.conversation_id ? undefined : cfg.gemini.executionEffort);
  // session_model: the model the user asked for in this conversation (codex_model); it replaces the configured one.
  const configured = args.session_model ?? cfg.gemini.executionModel;
  const model = cfg.gemini.forceModel ? configured : args.model ?? (args.conversation_id ? undefined : configured);
  if (effort !== undefined && !GEMINI_EFFORTS.includes(effort)) throw new Error(`Gemini effort 必须是 ${GEMINI_EFFORTS.join('、')}`);
  // Windows 上 agy 的登录是全机一个凭据，换 HOME 换不了号：账号由 runner 每次启动 agy 前向 dsh-agy-link 租用（--agy-pool）。
  // Neon 租号固定到通过目录预检的账号。续接仍使用原会话的 HOME。
  // --agy-primary-home 是主账号的 HOME：没有租约时只用主账号，也在这里运行。
  const pool = cfg.gemini.accountPool;
  const modelCatalog = cfg.gemini.modelCatalog;
  let pinned = null;
  let accountIds = [];
  let capInfo = null;
  if (pool) {
    const options = quotaOptions(cfg);
    const candidates = poolCandidatesForModel(pool, model ?? configured, args.conversation_id ? args.agy_home || homedir() : undefined, options);
    const tierRestricted = normalizePlanTiers(options.allowedPlanTiers).length > 0;
    if (isNeon(model ?? configured) || tierRestricted) {
      accountIds = candidates.map(account => account.id).filter(Boolean);
      if (!accountIds.length) throw new Error(`${isNeon(model ?? configured) ? 'Neon' : '受套餐限制的'}账号缺少 ID，无法锁定租约，未入队。`);
    }
    if (args.conversation_id) pinned = candidates[0].dir;
    capInfo = geminiQuotaCap(pool, model ?? configured, cfg.maxGeminiRunningJobs, { warn, ...options });
    onQuotaCap?.(capInfo);
  } else if (modelCatalog && (model ?? configured)) {
    const catalog = readModelCatalog(modelCatalog);
    const entry = accountCatalogEntry(catalog?.current);
    const requested = model ?? configured;
    if (entry && !modelInCatalog(requested, entry)) {
      throw modelMismatch(`账号目录不匹配：模型 ${requested} 不在当前默认账号的模型目录中（目录里有：${entry.labels.join('、')}）；未入队。请换用目录里的模型`);
    }
  }
  const effectiveCap = capInfo ? capInfo.cap : cfg.maxGeminiRunningJobs;
  const proxy = cfg.gemini.proxy;
  return ['--engine', 'gemini', '--agy-command', cfg.gemini.command,
    ...(effort ? ['--effort', effort] : []),
    ...(model ? ['--model', model] : []),
    ...(pool ? ['--agy-pool', pool, '--agy-primary-home', homedir()] : []),
    ...accountIds.flatMap(id => ['--agy-account-id', id]),
    ...(pinned ? ['--agy-home', pinned] : []),
    ...(proxy ? ['--agy-proxy', proxy] : []),
    ...(effectiveCap == null ? [] : ['--max-engine-running', String(effectiveCap)])];
}
