import { AsyncLocalStorage } from 'node:async_hooks';
import { inspect } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { realpathSync, lstatSync, mkdirSync, renameSync, rmSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';

const reloadQuery = new URL(import.meta.url).search;
const { rejectSecretText } = await import(new URL(`./secret-stash.mjs${reloadQuery}`, import.meta.url));
const { bundledAgentsMd, nativeDefaults, DEFAULTS } = await import(new URL(`./settings.mjs${reloadQuery}`, import.meta.url));
const { wslPath } = await import(new URL(`./guard.mjs${reloadQuery}`, import.meta.url));
const { QUERY_TIMEOUT_MS, queryWithTimeout, REPEAT_FAILURE_DEFAULTS } = await import(new URL(`./runtime.mjs${reloadQuery}`, import.meta.url));
const { runEngine, geminiArgv } = await import(new URL(`./engines.mjs${reloadQuery}`, import.meta.url));
const { defaultEffort } = await import(new URL(`./dispatch-validation.mjs${reloadQuery}`, import.meta.url));
const { composePrompt, plannerPrompt } = await import(new URL(`./task-prompts.mjs${reloadQuery}`, import.meta.url));

function errorText(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) {
    const details = Object.fromEntries(['code', 'stderr', 'cause']
      .filter(key => value[key] !== undefined).map(key => [key, value[key]]));
    return value.message + (Object.keys(details).length ? ` ${errorText(details)}` : '');
  }
  return inspect(value, { depth: 5, breakLength: Infinity, customInspect: false, getters: false });
}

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

// Only the trusted host writes these one-use keys, outside job data and the worktree.
async function grantDirectory(cfg) {
  if (cfg.runnerMode === 'native') return validateNativeState(cfg).runnerHome;
  if (process.platform !== 'win32') return cfg.runnerHome || path.join(homedir(), '.local/state/codex-runner');
  return new Promise((resolve, reject) => {
    const args = [...(cfg.distro ? ['-d', cfg.distro] : []), '-e', 'sh', '-c',
      'exec wslpath -w "${1:-$HOME/.local/state/codex-runner}"', 'sh', cfg.runnerHome || ''];
    execFile('wsl.exe', args, { windowsHide: true, timeout: QUERY_TIMEOUT_MS, env: { ...process.env, WSL_UTF8: '1' } },
      (err, stdout) => err || !path.isAbsolute(stdout.trim()) ? reject(err || new Error('runner 状态目录无效')) : resolve(stdout.trim()));
  });
}

async function authorizedCall(cfg, args, { approval, ...options }, exec) {
  const directory = path.join(await grantDirectory(cfg), 'host-grants');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink()) throw new Error('runner 授权目录不能是链接。');
  const id = randomUUID();
  const file = path.join(directory, id);
  const key = randomBytes(32);
  const expires = Date.now() + BRIDGE_TIMEOUT_MS;
  const payload = JSON.parse(options.stdin);
  const mac = createHmac('sha256', key).update(JSON.stringify([args[0], expires, payload])).digest('hex');
  options.stdin = JSON.stringify({ ...payload, host_grant: { id, expires, mac } });
  const signal = approval.signal;
  const patch = args[0] === 'start-planner-patch';
  const pending = `${file}.check`;
  signal?.throwIfAborted();
  if (patch) await approval.check();
  else approval.check();
  signal?.throwIfAborted();
  writeFileSync(file, key, { flag: 'wx', mode: 0o600 });
  const revoke = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', revoke);
    if (patch) unwatchFile(pending);
    rmSync(file, { force: true });
  };
  const timer = setTimeout(revoke, BRIDGE_TIMEOUT_MS);
  timer.unref();
  signal?.addEventListener('abort', revoke, { once: true });
  let running = false;
  try {
    // The detached worker asks again while Git holds the prepared branch lock.
    if (patch) watchFile(pending, { persistent: false, interval: 50 }, async stat => {
      if (!stat.nlink) return;
      unwatchFile(pending);
      try {
        await approval.check();
        signal?.throwIfAborted();
        renameSync(pending, `${file}.approved`);
      } catch {
        revoke();
      }
    });
    const result = await runRunner(cfg, args, options, exec);
    running = patch && result.status === 'running' && !result.deduplicated;
    return result;
  } finally {
    if (!running) revoke();
  }
}

export function runRunner(cfg, args, opts = {}, exec = runProcess) {
  if (opts.approval) return authorizedCall(cfg, args, opts, exec);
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
// 一次派单内同一会话的整段历史最多复用这么久，超过就重查，免得等锁的派单拿着旧状态判断。
const HISTORY_REUSE_MS = 15_000;
const HISTORY_FILTERS = new Set(['owner', 'also_owners', 'started_between', 'limit', 'offset']);
const READ_COMMANDS = new Set(['list', 'status', 'output', 'summary', 'products', 'thread-size', 'verification-version', 'repeat-guard', 'doctor']);
const BRIDGE_SLACK_MS = 60_000;
const MAX_TASK_TIMEOUT_SECONDS = 3 * 60 * 60;
const TASK_TIMEOUT_GUIDANCE = '预计超过 50 分钟的批量任务，或任务书有明确长测/长任务预算时，传 timeout_seconds（按预算加准备和收尾余量），或拆成多批/续接推进；仅可调大，低于现有执行上限时仍按现有值，最多 10800 秒（3 小时），不传保持原行为。';
const TASK_TIMEOUT_PARAMETER = { type: 'integer', minimum: 1, maximum: MAX_TASK_TIMEOUT_SECONDS, description: TASK_TIMEOUT_GUIDANCE };

const unknownState = (value) => ['bridge_error', 'unknown_job', 'invalid_record'].includes(value.error_kind) ||
  ['monitor_failed', 'unknown'].includes(value.status);
const cancelUnconfirmed = (value) => unknownState(value) || value.cleanup_pending === true ||
  (value.error_kind === 'process_cleanup_failed' && !value.cleanup_confirmed_at) ||
  !['cancelled', 'completed', 'failed'].includes(value.status);

export function createConductor(cfg, runner = runRunner, { warn } = {}) {
  // 本进程每次改动 runner 状态（派单、取消、复核等）前后各加一；加过之后，之前查到的历史一律作废。
  let mutations = 0;
  const historyScope = new AsyncLocalStorage();
  const run = (config, argv, options) => {
    if (READ_COMMANDS.has(argv[0])) return runner(config, argv, options);
    const scope = historyScope.getStore();
    // 自己派出之后的查询（等待、收尾、回执）都要看最新状态，不再复用。
    if (scope) scope.closed = true;
    mutations++;
    const result = runner(config, argv, options);
    const settled = () => { mutations++; };
    Promise.resolve(result).then(settled, settled);
    return result;
  };
  // fn 执行期间，同一会话的整段历史（list --limit 5000）只查一次；批量派单的各张单共用外层的结果。
  function shareHistory(fn) {
    const scope = { entries: historyScope.getStore()?.entries ?? new Map(), closed: false };
    return historyScope.run(scope, fn).finally(() => { scope.closed = true; });
  }
  async function sharedHistory(scope, argv, filters, signal) {
    const [since, until] = filters.started_between ?? [];
    // 截止时间总是“现在加一天”，每次都不同但不影响结果，不计入键。
    const key = JSON.stringify([filters.owner, filters.also_owners ?? [], since, until * 1000 > Date.now() ? 'open' : until, filters.offset ?? 0]);
    const usable = page => Array.isArray(page?.jobs) && !page.error_kind && page.status !== 'failed';
    const known = scope.entries.get(key);
    if (known?.mutations === mutations && performance.now() - known.at < HISTORY_REUSE_MS) {
      const page = await known.page.catch(() => undefined);
      if (usable(page) && known.mutations === mutations && !scope.closed) return structuredClone(page);
      return query(argv, signal);
    }
    const page = query(argv, signal);
    scope.entries.set(key, { page, mutations, at: performance.now() });
    const value = await page;
    // 调用方会改动列表行，留在缓存里的那份保持原样。
    return usable(value) ? structuredClone(value) : value;
  }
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
    const engine = runEngine(args, cfg, Boolean(context?.verification_of), context?.routing);
    const repeat = cfg.repeatFailureGuard ?? REPEAT_FAILURE_DEFAULTS;
    argv.push('--repeat-guard', repeat.enabled ? 'on' : 'off', '--repeat-min-seconds', String(repeat.minSeconds),
      '--repeat-failures', String(repeat.failures), '--repeat-window-hours', String(repeat.windowHours));
    if (args.rerun_after_change) argv.push('--allow-rerun');
    const hostAccess = args.host_access ?? (cfg.defaultHostAccess === true);
    if (engine === 'gemini') {
      const checking = performance.now();
      try {
        argv.push(...geminiArgv(args, cfg, { warn, onQuotaCap: hooks?.onQuotaCap }));
      } finally {
        if (hooks?.timing) hooks.timing.account_ms = Math.round(performance.now() - checking);
      }
    } else {
      const effort = args.effort ?? (context?.verification_of ? undefined : defaultEffort(cfg, args.write));
      if (effort) argv.push('--effort', effort);
      const model = args.model ?? cfg.model;
      const serviceTier = args.service_tier ?? cfg.serviceTier;
      if (cfg.modelAB?.enabled && args.model === undefined && !args.resume && context && !context.continuation && !context.verification_of) {
        argv.push('--model-ab', JSON.stringify([cfg.modelAB.models, cfg.modelAB.share]));
      } else if (model) argv.push('--model', model);
      if (serviceTier) argv.push('--service-tier', serviceTier);
      if (!args.secret_refs?.length && cfg.geminiFallback !== false && cfg.gemini?.command && context?.owner) {
        argv.push('--gemini-fallback-check');
      }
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
    let prompt = composePrompt(task, args.acceptance, args.scope, { hostAccess: hostAccess === true, write: args.write === true,
      ignore: cfg.ignoreChanges ?? [], fixed: cfg.executorPromptFile ? plannerPrompt(cfg.executorPromptFile, { verification: Boolean(context?.verification_of) }) : '', mustVerify: args.must_verify,
      expectBlocked: args.expect_blocked, verification: Boolean(context?.verification_of), evidenceAvailable: engine !== 'gemini' || (hostAccess === true && args.write === true), engine });
    let secrets;
    if (args.secret_refs !== undefined && !(Array.isArray(args.secret_refs) && !args.secret_refs.length)) {
      if (!context || !hooks?.resolveSecrets) throw new Error('secret_refs 需要当前会话的凭据解析器。');
      if (cfg.runnerMode === 'native') throw new Error('secret_refs 需要使用 WSL runner。');
      secrets = await hooks.resolveSecrets(hooks.secretSignal ?? signal);
      (hooks.secretSignal ?? signal)?.throwIfAborted();
      // Only caller-supplied values can repeat a credential. Generated flags and the bundled schema path
      // can contain ordinary short strings (e.g. "run" in "--allow-rerun" or "runtime").
      rejectSecretText([args, args.scope, args.cwd, args.model, args.resume, prompt, context], Object.values(secrets));
      prompt += '\n\n凭据已注入环境变量 ' + Object.keys(secrets).join('、') +
        ' 和 DSH_SECRET_DIR 下同名临时只读文件。仅通过变量或文件直接使用，严禁打印、回显、记入日志或提交到 git。';
    }
    if (context !== undefined) argv.push('--context-json');
    const stdin = context === undefined ? prompt : JSON.stringify({ prompt, context, secrets });
    hooks?.onStartAttempted?.();
    const launching = performance.now();
    try {
      return await run(cfg, argv, { stdin, signal, timeoutMs: BRIDGE_TIMEOUT_MS });
    } finally {
      if (hooks?.timing) hooks.timing[cfg.runnerMode === 'native' ? 'native_ms' : 'wsl_ms'] = Math.round(performance.now() - launching);
    }
  }

  function startPlannerPatch(payload, signal, approval) {
    if (cfg.runnerMode !== 'wsl') throw new Error('补交只支持 WSL runner。');
    return run(cfg, ['start-planner-patch'], { stdin: JSON.stringify(payload), signal, approval, timeoutMs: BRIDGE_TIMEOUT_MS });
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
    if (filters.rework_for) argv.push('--rework-for', filters.rework_for);
    if (filters.started_between) argv.push('--started-between', ...filters.started_between.map(String));
    for (const id of filters.job_ids ?? []) argv.push('--job-id', id);
    const scope = historyScope.getStore();
    if (scope && !scope.closed && filters.owner !== undefined && filters.limit === HISTORY_PAGE &&
        Object.keys(filters).every(key => filters[key] === undefined || HISTORY_FILTERS.has(key))) return sharedHistory(scope, argv, filters, signal);
    return query(argv, signal);
  }

  async function output(jobId, { artifact = 'report', offset = 0, limit = 4000 } = {}, signal) {
    return query(['output', jobId, '--artifact', artifact, '--offset', String(offset), '--limit', String(limit)], signal);
  }

  async function review(jobId, review, reviewer, signal, confirmation, approval) {
    const payload = confirmation ? { ...review, owner_confirmation: confirmation } : review;
    return run(cfg, ['review', jobId, '--reviewer', reviewer],
      { stdin: JSON.stringify(payload), signal, timeoutMs: BRIDGE_TIMEOUT_MS, ...(approval ? { approval } : {}) });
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
  const issueRefusalPermit = (jobId, payload, signal, approval) =>
    run(cfg, ['refusal-permit', jobId], { stdin: JSON.stringify(payload), signal, timeoutMs: BRIDGE_TIMEOUT_MS, approval });
  return { shareHistory, start, startPlannerPatch, waitJob, cancel, list, output, review, summary, products, doctor, rollback, threadSize, repeatGuard, verificationVersion, recordRiskTierSkip, issueRefusalPermit };
}

export {
  unknownState, errorText, validateNativeState, HISTORY_PAGE, cancelUnconfirmed, TASK_TIMEOUT_GUIDANCE,
  TASK_TIMEOUT_PARAMETER, loadedGateway,
};
