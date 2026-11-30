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
// verifyEngine overrides it for verifications; their args.engine then only carries a Codex-quota takeover to Gemini.
export const runEngine = (args, cfg, verification = false) => verification && cfg.verifyEngine ? args.engine ?? cfg.verifyEngine
  : cfg.lockEngine ? cfg.defaultEngine ?? 'codex' : args.engine ?? (args.resume ? 'codex' : cfg.defaultEngine ?? 'codex');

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
  return `执行端已锁定为 ${gemini ? `Gemini（${cfg.gemini?.executionModel ?? cfg.gemini?.model}）` : 'Codex'}：codex_run、codex_continue` +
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

// 只读 DSH agy 插件的账号池：每个账号有自己的 HOME 目录和代理，换号、冷却和额度由 DSH 插件维护，这里不写回。
// home 是续接原会话时原账号的目录：agy 会话按 HOME 分开保存，续接只能回到原账号。
// 选号按 DSH agy-link 的 isAccountEligible：启用、未要求重新登录、未冷却，额度组剩余不到 10% 或本周不到 5% 时等它重置。
// 额度组列了这个模型的账号优先；没列的仍可用作后备：主账号的额度列表里没有 Gemini 4，agy 实际却能用它跑 Neon。
// 主账号用系统用户目录（systemHome，没有 dir），HOME 取本机用户目录；此前它被整个漏掉，池里只剩一个号。
// shortcut: 没管 DSH 进程内记的“不支持模型”名单和发现的模型目录，只看 pool.json；后备号确实不支持时 agy 报错。
export function poolAccount(file, model, home) {
  let pool;
  try {
    pool = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`读取 DSH agy 账号池失败（${file}）：${error.message}`);
  }
  const dirOf = (a) => (typeof a?.dir === 'string' && a.dir ? a.dir : a?.systemHome === true ? homedir() : '');
  const accounts = Array.isArray(pool?.accounts) ? pool.accounts.filter(dirOf).map((a) => ({ ...a, dir: dirOf(a) })) : [];
  if (home) {
    const account = accounts.find((a) => samePath(a.dir, home));
    if (!account) throw new Error('原 Gemini 会话所在的 agy 账号已不在 DSH 账号池里，无法续接；请用 fresh: true 开新会话');
    return account;
  }
  const family = /argon/i.test(model ?? '') ? 'argon' : 'google';
  const now = Date.now();
  const base = (id) => String(id ?? '').trim().toLowerCase().replace(/\./g, '-').replace(/-(?:low|medium|high|xhigh|max)$/, '');
  const supports = (a) => {
    if (!model) return true;
    if (family === 'argon') return a.quotas?.argon !== undefined || a.dedicatedGroups?.includes('argon') === true ||
      (a.quotas?.google?.models ?? []).some((m) => /argon/i.test(m?.modelId ?? ''));
    const listed = a.quotas?.[family]?.models;
    return !Array.isArray(listed) || !listed.length || listed.some((m) => base(m?.modelId) === base(model));
  };
  const benched = (a) => {
    const q = a.quotas?.[family] ?? (family === 'argon' ? a.quotas?.google : undefined);
    const cleared = a.quotaGateClearedAt?.[family];
    if (!q || (cleared !== undefined && (q.updatedAt ?? 0) <= cleared)) return false;
    const pending = (time) => !time || !(Date.parse(time) <= now);
    return (typeof q.remainingFraction === 'number' && q.remainingFraction <= 0.1 && pending(q.resetTime)) ||
      (typeof q.weeklyFraction === 'number' && q.weeklyFraction <= 0.05 && pending(q.weeklyResetTime));
  };
  const usable = accounts.filter((a) => a.enabled === true && !a.authRequired && !(a.cooldowns?.[family]?.cooldownUntil > now) && !benched(a));
  const pick = (list) => [pool.activeAccountIds?.[family], pool.lastActiveAccountId].map((id) => list.find((a) => a.id === id)).find(Boolean) ?? list[0];
  const account = pick(usable.filter(supports)) ?? pick(usable);
  if (!account) {
    throw new Error(`DSH agy 账号池里没有可用账号：没有能用 ${model || 'Gemini'} 的账号（已停用、需要重新登录、在冷却中或额度不足）；请先在 DSH 的 agy 插件里处理账号`);
  }
  return account;
}

// Codex 报额度用完时这一单结束的错误里带恢复时间（本机时区）：跨天写 try again at Nov 23rd, 2026 11:23 PM，当天只写 11:23 PM。
// 返回恢复的毫秒时间戳；只有时刻时补上这单结束那天的日期，早于结束时间就算第二天；没有可解析的时间时从这单结束起停 30 分钟。
// 这两种都要知道结束时间，不知道就不停，免得翻看旧任务时重新计时。不是额度错误返回 0。
export function codexQuotaUntil(error, finishedAt) {
  if (!/usage limit/i.test(error ?? '')) return 0;
  const stated = /try again at ([^.\n]+)/i.exec(error)?.[1].replace(/(\d)(?:st|nd|rd|th)\b/, '$1').trim();
  const at = stated ? Date.parse(stated) : NaN;
  if (!Number.isNaN(at)) return at;
  if (!finishedAt) return 0;
  const ended = finishedAt * 1000;
  const today = /^\d{1,2}:\d{2}\s*[AP]M$/i.test(stated ?? '') ? Date.parse(`${new Date(ended).toDateString()} ${stated}`) : NaN;
  return Number.isNaN(today) ? ended + 30 * 60_000 : today > ended ? today : today + 86_400_000;
}

export function geminiArgv(args, cfg) {
  if (!cfg.gemini?.command) throw new Error('Gemini 执行需要在插件中配置 gemini.command');
  // forceModel / forceEffort: the configured model and effort apply to every Gemini job, continued conversations included
  // (agy switches the model of a conversation it resumes).
  const effort = cfg.gemini.forceEffort ? cfg.gemini.executionEffort : args.effort ?? (args.conversation_id ? undefined : cfg.gemini.executionEffort);
  // session_model: the model the user asked for in this conversation (codex_model); it replaces the configured one.
  const configured = args.session_model ?? cfg.gemini.executionModel;
  const model = cfg.gemini.forceModel ? configured : args.model ?? (args.conversation_id ? undefined : configured);
  if (effort !== undefined && !GEMINI_EFFORTS.includes(effort)) throw new Error(`Gemini effort 必须是 ${GEMINI_EFFORTS.join('、')}`);
  // Windows 上 agy 的登录是全机一个凭据，换 HOME 换不了号：账号由 runner 每次启动 agy 前向 dsh-agy-link 租用（--agy-pool）。
  // 这里只预检池里还有可用账号；续接把原会话的账号目录传过去钉住，没记 agy_home 的会话在主账号的目录（本机用户目录）里。
  // --agy-primary-home 是主账号的 HOME：没有租约时只用主账号，也在这里运行。
  const pool = cfg.gemini.accountPool;
  let pinned = null;
  if (pool) {
    const account = poolAccount(pool, model ?? configured, args.conversation_id ? args.agy_home || homedir() : undefined);
    if (args.conversation_id) pinned = account.dir;
  }
  const proxy = cfg.gemini.proxy;
  return ['--engine', 'gemini', '--agy-command', cfg.gemini.command,
    ...(effort ? ['--effort', effort] : []),
    ...(model ? ['--model', model] : []),
    ...(pool ? ['--agy-pool', pool, '--agy-primary-home', homedir()] : []),
    ...(pinned ? ['--agy-home', pinned] : []),
    ...(proxy ? ['--agy-proxy', proxy] : []),
    ...(cfg.maxGeminiRunningJobs == null ? [] : ['--max-engine-running', String(cfg.maxGeminiRunningJobs)])];
}
