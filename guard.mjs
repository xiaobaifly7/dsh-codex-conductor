import path from 'node:path';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import * as nodeFs from 'node:fs';
import { fileURLToPath } from 'node:url';
const reloadQuery = new URL(import.meta.url).search;
const { getRawFs } = await import(new URL(`./worktree.mjs${reloadQuery}`, import.meta.url));
const { controlsClash, CLASH_ADVICE } = await import(new URL(`./task-lint.mjs${reloadQuery}`, import.meta.url));
const currentFs = () => getRawFs?.().fs ?? nodeFs;
const rawRealpathSync = (...args) => currentFs().realpathSync(...args);
const rawStatSync = (...args) => currentFs().statSync(...args);

export function wslPath(p) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : p;
}

// 范围内一律拒绝：直接写文件、交互终端、Windows shell、可跑任意命令的 Actions、PTC 代码执行
// subagent_codex 走的是 Windows 版 Codex，绕开了 WSL runner
const DENY_TOOLS = new Set(['write', 'edit', 'wsl-write', 'wsl-edit', 'wsl-term', 'wsl-bootstrap',
  'pwsh', 'actions_run', 'actions_configure', 'run_code', 'subagent_codex',
  'apply_patch', 'multi_edit', 'ops_write', 'ops_edit']);
// MCP 工具按动作名拦（Serena 的 replace_content / insert_after_symbol / execute_shell_command 等）
// Seep 的任意 r2 命令入口也可调用 Shell 或写文件，不能当读取工具放行。
// 动作名先归一成小写 snake_case（writeFile、write-file 与 write_file 同等对待）再匹配。
// save / update / copy 这类通用动词只在对象是文件时才拦：memory_save、update_agent 不是写文件，照常放行。
const MCP_WRITE = new RegExp('(^|_)(write|edit|replace|insert|delete|remove|rename|move|create|patch|apply|execute|exec|mkdir)(_|$)|' +
  '(^|_)(append|save|update|copy)_(to_)?files?(_|$)|' +
  '(^|_)git_(commit|reset|checkout|push|pull|add|merge|rebase|stash|clean|revert|restore|rm|mv|cherry_pick)(_|$)|' +
  '(^|_)(run|start|spawn)_(command|cmd|script|code|process|shell|terminal)(_|$)|(^|_)send_(terminal_)?keys(_|$)|' +
  '^(shell|bash|sh|pwsh|powershell|cmd|terminal|seep_r2_cmd)$');
const toolAction = (tool) => tool.split('__').at(-1)
  .replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
// shell 类工具只放行只读命令；这些参数一出现就拒绝
const SHELL_ARGS = ['env', 'stdin', 'asRoot', 'allowDangerous', 'script_path'];
const SHELL_TOOLS = { wsl: SHELL_ARGS, bash: SHELL_ARGS, ops_bash: SHELL_ARGS };
const MAX_COMMAND = 32_768; // 同步护栏不解析更长的命令
// 读取边界认识的工具：按 __ 后的动作名匹配，可带 ops_ / wsl- 前缀。
const SEARCH_TOOL = /^(?:ops_)?(?:grep|search|search_files|search_for_pattern|find_symbol|get_symbols_overview)$/;
const READ_TOOL = /^(?:ops_)?(?:read|read_file|read_files|read_many_files|read_multiple_files|read_image|view_image|read_text_file|read_media_file|inspect_local_file|read_pdf|read_docx|read_table|diff)$/;
const OBSIDIAN_READS = ['obsidian_read', 'obsidian_search', 'obsidian_frontmatter'];
// 白名单模式下另外认识的只读入口：目录列表、引用查询、Seep 的结构化查询。
const KNOWN_ACTIONS = new Set(['glob', 'ops_glob', 'obsidian_list', ...OBSIDIAN_READS, 'find_referencing_symbols', 'seep_r2_info', 'seep_status']);
const BILI_TOOLS = new Set(['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache',
  'absorb', 'acp_rule', 'acp_retrieve', 'acp_read_original_image', 'acp_retire', 'acp_restore', 'acp_rewrite']);
const MEMORY_TOOLS = new Set(['hindsight_sync_status', 'hindsight_diagnose', 'hindsight_search_pages',
  'hindsight_list_pages', 'hindsight_read_page', 'hindsight_reflect',
  'hindsight_search_knowledge_pages', 'hindsight_read_knowledge_page', 'hindsight_list_knowledge_pages',
  'mcp__hindsight_recall__recall']);
const BRIDGE_TOOLS = new Set(['tool_search', 'tool_describe', 'tool_call']);
const SESSION_READ_TOOLS = new Set(['session_read', 'session_search', 'session_event_search']);
const SESSION_TOOLS = new Set([...BILI_TOOLS, 'ask_user_question', 'get_goal', 'update_goal']);
const PLANNER_TOOLS = new Set([...SESSION_TOOLS, ...MEMORY_TOOLS, ...BRIDGE_TOOLS, ...SESSION_READ_TOOLS, 'read', 'glob', 'grep',
  'job_output', 'job_list', 'job_kill', 'todo_write']);
const TRUSTED_READONLY_MCP_PREFIX = 'mcp__tgartex_readonly__';
const isTrustedReadonlyMcp = (name) => {
  const lower = String(name ?? '').toLowerCase();
  return lower.startsWith(TRUSTED_READONLY_MCP_PREFIX) && lower.length > TRUSTED_READONLY_MCP_PREFIX.length;
};
function knownReader(name) {
  const operation = name.split('__').at(-1).replace(/^wsl-/, '');
  return KNOWN_ACTIONS.has(operation) || SEARCH_TOOL.test(operation) || READ_TOOL.test(operation);
}
const CONDUCTOR_TOOLS = new Set(['codex_secret_stash', 'codex_run', 'codex_run_batch', 'codex_verify', 'codex_status', 'codex_cancel',
  'codex_jobs', 'codex_output', 'codex_continue', 'codex_review', 'codex_summary', 'codex_model', 'codex_offset_check',
  'codex_worktree', 'codex_purpose', 'codex_intent', 'codex_derive_session', 'codex_conversations', 'codex_watch',
  'codex_runtime', 'codex_dag', 'codex_planner_fallback']);
const DYNAMIC_TOOL = /^(?:dev_)?(?:stage|(?:register|install|load|replace|promote|invoke|create)_(?:tool|plugin)|(?:tool|plugin)_(?:register|install|load|replace|promote|invoke|create)|elevate|sudo)(?:_|$)/;

// dsh-ops 在 agent 创建后才发布工具：文件类工具经 registrar 私有 WeakMap 校验归属，
// ops_bash 由 mountSessionBash 直接经 hostBashDefinition 发布，校验其同模块导出的呈现函数与输出 Schema 身份。
function opsOwner(ctx) {
  const profile = ctx?.get?.('profileContext');
  if (!profile?.startedBundles?.includes('dsh-ops') || typeof profile.dir !== 'string' || !path.isAbsolute(profile.dir)) return;
  try {
    const req = createRequire(import.meta.url);
    const ownsPublication = req(path.join(profile.dir, 'node_modules/dsh-ops/lib/publication/registrar.js')).ownsPublication;
    let bashIdentity;
    try {
      const pres = req(path.join(profile.dir, 'node_modules/dsh-ops/lib/shells/presentation.js'));
      const contract = req(path.join(profile.dir, 'node_modules/dsh-ops/lib/shells/host-contract.js'));
      if (typeof pres?.presentBashCall === 'function' && typeof pres?.presentBashResult === 'function' &&
          typeof pres?.bashPresentationMeta === 'function' && contract?.HOST_BASH_OUTPUT_SCHEMA) {
        bashIdentity = {
          presentBashCall: pres.presentBashCall,
          presentBashResult: pres.presentBashResult,
          bashPresentationMeta: pres.bashPresentationMeta,
          HOST_BASH_OUTPUT_SCHEMA: contract.HOST_BASH_OUTPUT_SCHEMA,
        };
      }
    } catch {}
    return (c, tool) => {
      if (ownsPublication(c, tool)) return true;
      return Boolean(bashIdentity && tool?.name === 'ops_bash' &&
        tool.presentCall === bashIdentity.presentBashCall &&
        tool.presentResult === bashIdentity.presentBashResult &&
        tool.output?.presentationMeta === bashIdentity.bashPresentationMeta &&
        tool.output?.schema === bashIdentity.HOST_BASH_OUTPUT_SCHEMA);
    };
  } catch (error) {
    ctx.logger?.warn?.(`[codex-conductor] 无法核对 dsh-ops 工具归属：${error.message}`);
  }
}

function safeToolGet(tools, name, agent, toolSet) {
  try {
    return tools?.get?.(name, agent, toolSet);
  } catch {
    return undefined;
  }
}

function listRegisteredDefinitions(tools, agent) {
  if (typeof tools?.definitions === 'function') return tools.definitions(agent);
  if (typeof tools?.registrations?.getAll === 'function') return tools.registrations.getAll(agent);
  try {
    if (typeof tools?.getAll === 'function') return tools.getAll(agent);
  } catch {}
  return undefined;
}

// 只有配置指定的第一方工具能从 profile 注册表取得信任。MCP 别名、通配符和自定义工具不参与。
function bindFirstParty(firstParty, tools, ctx, onToolsChange) {
  if (!firstParty.size) {
    if (onToolsChange) {
      ctx?.on?.('tools/change', onToolsChange, { global: true, prepend: true });
      onToolsChange();
    }
    return;
  }
  const ownsOps = opsOwner(ctx);
  const published = new WeakMap();
  const ops = new Set([...firstParty].filter(name => ownsOps && name.startsWith('ops_')));
  const bridge = new Set([...firstParty].filter(name => BRIDGE_TOOLS.has(name)));
  const globalPins = new Map();
  const presets = new WeakMap();
  let disposed = false;
  ctx?.effect?.(() => () => { disposed = true; });
  const agents = () => ctx?.get?.('agents')?.list?.() ?? [];
  function capture(agent, names = firstParty) {
    const pins = agent ? presets.get(agent) : globalPins;
    if (agent && !pins) return;
    // DSH 每次 get 都会重新合成视图，批量读取只需合成一次。
    const definitions = listRegisteredDefinitions(tools, agent);
    const view = Array.isArray(definitions) ? new Map(definitions.map(tool => [tool.name, tool])) : undefined;
    for (const name of names) {
      if (agent && ((globalPins.has(name) && !BRIDGE_TOOLS.has(name)) || BILI_TOOLS.has(name))) continue;
      const tool = view ? view.get(name) : (tools.registered?.(name, agent) ?? safeToolGet(tools, name, agent));
      // bili 恢复时复用原对象，dsh-ops 授权轮换时发布新对象。每个对象只认初次注册的函数。
      if (tool && !published.has(tool) && (!ops.has(name) || ownsOps(ctx, tool))) published.set(tool, tool.execute);
      if (ops.has(name)) continue;
      if (agent && BRIDGE_TOOLS.has(name)) {
        // 仅当 agent 局部桥接（如 local-tool-slim）确实遮蔽了全局实现时锁定到 preset；
        // local-tool-slim 热重载注销旧桥接后恢复为全局实现时清空旧锁定，以便新版本注册时重新锁定（直接覆盖替换仍被拒绝）。
        if (!tool || tool.execute === globalPins.get(name)) pins.delete(name);
        else if (!pins.has(name)) pins.set(name, published.get(tool));
        continue;
      }
      if (!tool) pins.delete(name);
      else if (!pins.has(name)) pins.set(name, published.get(tool));
    }
  }
  const perAgentChange = new Set([...ops, ...bridge]);
  // 注销和注册各发一次同步事件。先于 bili/tool-slim 的恢复监听器看到空位，避免无关事件给事后替换的函数重新授权。
  ctx?.on('tools/change', () => {
    capture();
    if (perAgentChange.size) for (const agent of agents()) capture(agent, perAgentChange);
    onToolsChange?.();
  }, { global: true, prepend: true });
  capture();
  onToolsChange?.();
  // 原生问答和目标等预设在 agent/created 前装好，之后的局部同名注册不能遮蔽可信实现。
  function capturePreset(agent) {
    presets.set(agent, new Map());
    capture(agent);
    // local-tool-slim 等首方桥接可能在同一个 agent/created 事件里排在 conductor 之后注册；
    // 在首次步进前的微任务补抓一次（仅补抓尚未本地锁定的桥接工具），之后不再放开。
    if (bridge.size) queueMicrotask(() => {
      if (!disposed && presets.has(agent)) capture(agent, bridge);
    });
  }
  ctx?.on('agent/created', ({ agent }) => capturePreset(agent), { global: true });
  for (const agent of agents()) capturePreset(agent);
  return (name, agent, tool) => {
    if (ops.has(name)) return tool?.name === name && ownsOps(ctx, tool) && published.get(tool);
    if (BRIDGE_TOOLS.has(name)) {
      const local = presets.get(agent)?.get(name);
      const global = globalPins.get(name);
      if (typeof local === 'function' && tool?.execute === local) return local;
      if (typeof global === 'function' && tool?.execute === global) return global;
      return local ?? global;
    }
    return globalPins.get(name) ?? presets.get(agent)?.get(name);
  };
}

const FROM_TOOL_CALL = Symbol('fromToolCall');

function resolveStepTool(tools, name, exec) {
  if (!exec?.[FROM_TOOL_CALL] && exec?.definition?.name === name) return exec.definition;
  let tool;
  let rootUnavailable = false;
  try {
    tool = tools?.get?.(name, exec?.agent, exec?.toolSet);
  } catch {
    rootUnavailable = true;
  }
  if (tool === undefined && (rootUnavailable || safeToolGet(tools, 'run_code', exec?.agent) !== undefined)) {
    tool = tools?.registered?.(name, exec?.agent) ?? tools?.registrations?.get?.(name, exec?.agent);
  }
  if (tool !== undefined && typeof exec?.toolStep?.declares === 'function' && !exec.toolStep.declares(tool)) {
    return undefined;
  }
  return tool;
}

export function bindPlannerTools(cfg, tools, registered = new Map(), trustedTools, ctx) {
  if (cfg.plannerFallback !== 'guarded') return;
  const pinned = new Map(registered);
  // 显式宿主策略和 conductor 自身的可信引用优先，重新注册也不能覆盖。
  function pin(name) {
    if (pinned.has(name) || !(PLANNER_TOOLS.has(name) || Object.hasOwn(SHELL_TOOLS, name) || knownReader(name))) return;
    const execute = trustedTools?.get?.(name);
    if (typeof execute === 'function') pinned.set(name, execute);
  }
  for (const name of PLANNER_TOOLS) pin(name);
  for (const name of trustedTools?.keys?.() ?? []) pin(name);
  const firstParty = new Set((cfg.firstPartyTools ?? []).filter(name =>
    PLANNER_TOOLS.has(name) || Object.hasOwn(SHELL_TOOLS, name) ||
    (!name.includes('__') && !name.startsWith('wsl-') && knownReader(name))));
  const globalHiddenTool = (name) =>
    tools.executable?.(name) ?? tools.registered?.(name) ?? tools.registrations?.get?.(name) ?? safeToolGet(tools, name);
  const readonlyMcpEntries = new Map();
  const readonlyMcpPins = new Map();
  const globalRegistration = (name) =>
    tools.view?.()?.registrations?.get?.(name) ?? tools.registrations?.get?.(name) ?? tools.registered?.(name);
  function captureReadonlyMcp() {
    const definitions = listRegisteredDefinitions(tools);
    if (!Array.isArray(definitions)) return;
    const present = new Set();
    for (const tool of definitions) {
      if (!tool || !isTrustedReadonlyMcp(tool.name)) continue;
      present.add(tool.name);
      const entry = globalRegistration(tool.name);
      if (entry && !readonlyMcpEntries.has(tool.name)) readonlyMcpEntries.set(tool.name, entry);
      if (!readonlyMcpPins.has(tool.name) && typeof tool.execute === 'function') {
        readonlyMcpPins.set(tool.name, tool.execute);
      }
    }
    for (const name of [...readonlyMcpPins.keys()]) {
      if (!present.has(name)) {
        readonlyMcpPins.delete(name);
        readonlyMcpEntries.delete(name);
      }
    }
  }
  function resolveReadonlyMcpExpected(name) {
    if (!isTrustedReadonlyMcp(name)) return undefined;
    const entry = globalRegistration(name);
    if (entry) {
      if (!readonlyMcpEntries.has(name)) readonlyMcpEntries.set(name, entry);
      if (readonlyMcpEntries.get(name) !== entry) return undefined;
      const fn = entry.definition?.execute ?? entry.execute ?? globalHiddenTool(name)?.execute;
      if (typeof fn === 'function') {
        readonlyMcpPins.set(name, fn);
        return fn;
      }
      return undefined;
    }
    if (!readonlyMcpPins.has(name)) {
      const tool = globalHiddenTool(name);
      if (tool && typeof tool.execute === 'function') readonlyMcpPins.set(name, tool.execute);
    }
    return readonlyMcpPins.get(name);
  }
  const profilePin = bindFirstParty(firstParty, tools, ctx, captureReadonlyMcp);
  // DSH 的 agent 局部注册能遮蔽全局同名工具，按本步骤实际可执行的定义核对。
  cfg.plannerToolAllowed = (name, exec) => {
    if (isTrustedReadonlyMcp(name)) {
      const expected = resolveReadonlyMcpExpected(name);
      if (typeof expected !== 'function') return false;
      let tool = resolveStepTool(tools, name, exec);
      if (!tool && exec?.[FROM_TOOL_CALL]) tool = globalHiddenTool(name);
      return expected === tool?.execute;
    }
    pin(name);
    if (!pinned.has(name) && !firstParty.has(name)) return false;
    let tool = resolveStepTool(tools, name, exec);
    // local-tool-slim / dsh-tool-search 隐藏的工具在 tool_call 外层预检时还未叠进当前步骤，
    // 改核对将要叠加的全局可执行定义；真正执行时内层仍会按实际定义再次核对。
    if (!tool && exec?.[FROM_TOOL_CALL]) tool = globalHiddenTool(name);
    const expected = pinned.get(name) ?? profilePin(name, exec.agent, tool);
    return typeof expected === 'function' && expected === tool?.execute;
  };
  // 热重载瞬间的旧步骤 toolSet/toolStep 可能短暂丢失插件自身工具，给出可重试提示而非误报永久不可用。
  cfg.plannerToolReloading = (name, exec) =>
    registered.has(name) && !resolveStepTool(tools, name, exec);
  // 已被 local-tool-slim / dsh-tool-search 隐藏但全局已锁定可信实现的首方工具，直接调用时提示改走 tool_call。
  cfg.plannerToolHidden = (name, exec) => {
    if (isTrustedReadonlyMcp(name)) {
      if (exec?.[FROM_TOOL_CALL]) return false;
      const expected = resolveReadonlyMcpExpected(name);
      if (typeof expected !== 'function') return false;
      if (resolveStepTool(tools, name, exec)) return false;
      const tool = globalHiddenTool(name);
      return expected === tool?.execute;
    }
    if (exec?.[FROM_TOOL_CALL] || (!pinned.has(name) && !firstParty.has(name))) return false;
    if (resolveStepTool(tools, name, exec)) return false;
    const tool = globalHiddenTool(name);
    const expected = pinned.get(name) ?? profilePin(name, exec.agent, tool);
    return typeof expected === 'function' && expected === tool?.execute;
  };
}

const restrictedTarget = name => toolAction(name) === 'dev_stage_call' ||
  (name.toLowerCase().startsWith('codex_') && !CONDUCTOR_TOOLS.has(name.toLowerCase()));
const parsed = value => typeof value === 'string' ? JSON.parse(value) : value;

// 未接手时仍按宿主原有顺序审查每个子调用，仅提前挡住受限入口。
function restrictedProxy(args) {
  try {
    let child = parsed(args);
    while (typeof child?.name === 'string' && child.name.toLowerCase() === 'tool_call') child = parsed(child.arguments);
    return typeof child?.name === 'string' && (restrictedTarget(child.name) ||
      (child.name.toLowerCase() === 'update_goal' && parsed(child.arguments)?.action === 'complete'));
  } catch {
    return false;
  }
}

// DSH 既可能在 tool_call 中传对象，也可能传序列化的 JSON。产品读取和执行护栏核对同一个目标。
function expandedCall(exec) {
  const child = parsed(exec.arguments);
  if (typeof child?.name !== 'string' || !child.name || ['tool_call', 'codex_planner_fallback'].includes(child.name.toLowerCase()) ||
      Object.keys(child).some(key => !['name', 'arguments'].includes(key))) {
    throw new Error('工具代理未展开或需要直接调用');
  }
  const args = parsed(child.arguments);
  if (child.name.toLowerCase() === 'update_goal' && args?.action === 'complete') {
    throw new Error('目标完成须直接调用 update_goal');
  }
  return { ...exec, definition: undefined, name: child.name, arguments: args, [FROM_TOOL_CALL]: true };
}

function matchesTool(lower, patterns) {
  return (patterns ?? []).some((entry) => {
    const pattern = String(entry).toLowerCase();
    return pattern.endsWith('*') ? lower.startsWith(pattern.slice(0, -1)) : lower === pattern;
  });
}

// 白名单模式下，已知工具和两份工具名单都可通过这一关，仍须遵循其他护栏规则。
export function knownTool(name, cfg = {}) {
  const lower = String(name ?? '').toLowerCase();
  return CONDUCTOR_TOOLS.has(lower) || (lower === 'gemini_write' && Boolean(cfg.gemini)) || lower === 'tool_call' ||
    Object.hasOwn(SHELL_TOOLS, lower) || (cfg.plannerFallback === 'guarded' && SESSION_TOOLS.has(lower)) || knownReader(lower) ||
    isTrustedReadonlyMcp(lower) ||
    (lower.startsWith('mcp__') && matchesTool(lower, cfg.mcpWriteAllow)) || matchesTool(lower, cfg.allowTools);
}

const READERS = new Set(['cd', 'pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'stat',
  'file', 'du', 'df', 'diff', 'cmp', 'sha256sum', 'sha1sum', 'md5sum', 'nl', 'cut', 'tr', 'column', 'jq',
  'basename', 'dirname', 'realpath', 'readlink', 'which', 'echo', 'printf', 'date', 'hexdump', 'od',
  'strings', 'readelf', 'objdump', 'nm', 'true', 'test', '[', '[[', 'read', 'exit', 'ps', 'pgrep',
  'uname', 'whoami', 'id', 'paste', 'tasklist', 'netstat']);
// 流程控制关键字本身不执行任何东西，剥掉后检查它带的命令
const LEAD_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '(', 'time']);
const CLOSE_KEYWORDS = new Set(['fi', 'done', '}', ')']);
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame',
  'grep', 'describe', 'shortlog', 'cat-file', 'whatchanged', 'rev-list', 'diff-tree', 'check-ignore',
  'merge-base', 'show-ref']);
const GIT_BRANCH_READ = new Set(['-a', '-r', '-v', '-vv', '--list', '--all', '--show-current', '--no-color']);
// 项目自带的验证脚本视同 pytest：只放行 -File 指向 tests 目录下的 .ps1，不放行 -Command
// 只认字面的 pwsh 路径：$PWSH 之类的变量可以先被单独赋值成任意命令，展开后按空白切开执行
const PWSH = /^([^$]*[\\/])?(pwsh|powershell)(\.exe)?$/i;
const TEST_SCRIPT = /(^|[\\/])tests[\\/][^\\/]+\.ps1$/i;
const PWSH_FLAGS = new Set(['-noprofile', '-noninteractive', '-nologo']);
// 随包的只读语法检查脚本；护栏只认这一个路径（/mnt 形式和 Windows 形式都行）
const PS_SYNTAX_WIN = fileURLToPath(new URL('./tools/Test-PsSyntax.ps1', import.meta.url));
export const PS_SYNTAX = wslPath(PS_SYNTAX_WIN);
// 地址里不放行 \/：转义的斜杠会让后面的 e/w 命令混进地址；也不放行 $：变量或命令替换展开后同样能混进 e/w（末行用 tail）
const SED_ADDRESS = String.raw`(?:\d+(?:,\d+)?|/[^/\\$]*/(?:,/[^/\\$]*/)?)`;
const SED_PRINT = new RegExp(String.raw`^\s*${SED_ADDRESS}p(?:\s*;\s*${SED_ADDRESS}p)*\s*;?\s*$`);
const SED_START = new RegExp(String.raw`^\s*(?:${SED_ADDRESS})?([sp])`);
// These names change command lookup, startup code or tool execution options rather than hold task data.
const EXEC_ENV = /^(?:PATH|HOME|XDG_CONFIG_HOME|IFS|ENV|BASH_ENV|BASHOPTS|SHELLOPTS|CDPATH|GLOBIGNORE|BASH_XTRACEFD|PS4|PROMPT_COMMAND|LD_.*|DYLD_.*|GCONV_PATH|GIT_.*|TAR_OPTIONS|NODE_.*|PYTHON.*|AWKPATH|AWKLIBPATH|RIPGREP_CONFIG_PATH|MAKEFILES|MAKEFLAGS|MFLAGS|RUSTC|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|RUSTFLAGS|RUSTDOCFLAGS|CARGO_.*|GOFLAGS|PYTEST_.*)$/;
// npm 读取 npm_config_* 时不区分大小写。
const assignmentAllowed = (w) => /^[A-Za-z_][A-Za-z0-9_]*=(?![-(])\S*$/.test(w) &&
  !w.includes('$(') && !EXEC_ENV.test(w.slice(0, w.indexOf('='))) && !/^npm_config_/i.test(w);

const HINT = '改文件、跑会产生改动的命令、做调查，都用 codex_run 交给 Codex；你只做只读核验：read / glob / grep 等读工具，' +
  '或 wsl 里的只读命令（git status/diff/log/show、ls、cat、head、tail、grep、find、wc、sha256sum、gzip -t、pytest、npm test 等，' +
  '可以用 | && for/if 组合，$(...) 里也只能是只读命令；不能写重定向（/dev/null 除外）、反引号、heredoc 或 $((...)) 算术、$[...] 算术）。' +
  "项目 tests 目录下的验证脚本可以直接跑：pwsh -NoProfile -File '<...\\tests\\xxx.ps1>'。" +
  'PowerShell -Command（包括只读查询）默认不放行；Windows 执行与核验交给主机访问模式的 codex_run。' +
  `检查 PowerShell 语法用随包脚本：pwsh.exe -NoProfile -File '${PS_SYNTAX_WIN}' 'D:\\path\\a.ps1' …` +
  `（Windows 的 pwsh.exe 用 Windows 路径；WSL 里的 pwsh 用 ${PS_SYNTAX}），输出 PARSE-OK / PARSE-FAIL 和出错行。`;

export function normPath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  // \\wsl.localhost\<distro>\... 与 \\wsl$\<distro>\... 是同一个 WSL 路径的 Windows 写法。
  let s = p.trim().replace(/\\/g, '/').replace(/^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+(?=\/|$)/i, '') || '/';
  const windows = /^[A-Za-z]:/.test(s) || s.startsWith('//');
  // Keep a drive's root when resolving ..; convert WSL mounts after resolving their Linux path.
  s = /^[A-Za-z]:\//.test(s) ? path.win32.normalize(s).replace(/\\/g, '/') : path.posix.normalize(s);
  const m = /^\/mnt\/([a-z])(\/.*)?$/i.exec(s);
  if (m) s = `${m[1]}:${m[2] ?? '/'}`;
  s = s.replace(/\/+$/, '') || '/';
  return windows || m ? s.toLowerCase() : s;
}

export const under = (p, r) => p === r || p.startsWith(r === '/' ? r : `${r}/`);

export function inWorkspace(cwd, roots) {
  const c = normPath(cwd);
  // '*' 匹配任何会话，包括没有工作目录的会话
  return roots.some((r) => r === '*' || (c !== '' && under(c, r)));
}

// `$(` 之后找到配对的 `)`，跳过引号内的括号；找不到返回 -1。
function closingParen(s, start) {
  let depth = 1;
  let quote = null;
  let wordStart = true;
  for (let j = start; j < s.length; j++) {
    const c = s[j];
    if (quote) { if (c === quote) quote = null; else if (c === '\\' && quote === '"') j++; continue; }
    // 注释和 $'…' / $"…" 里的引号、括号不按这里的规则配对，保守拒绝。
    if ((c === '#' && wordStart) || (c === '$' && (s[j + 1] === "'" || s[j + 1] === '"'))) return -1;
    if (c === '\\' && s[j + 1] === '\n') { j++; continue; }
    wordStart = ' \t\n;&|()<>'.includes(c);
    if (c === "'" || c === '"') quote = c;
    else if (c === '\\') j++;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return j;
  }
  return -1;
}

// Bash removes a backslash-newline before recognizing operators.
function skipLineContinuations(command, i) {
  while (command[i] === '\\' && command[i + 1] === '\n') i += 2;
  return i;
}

// 按未加引号的 && || | ; & 和换行切段，段内按空白切词并去掉引号。$(...) 交给 inner 判定，通过后当作一个普通词。
// 返回 null 表示出现了不放行的结构：反引号、未通过的命令替换、进程替换、heredoc、写到 /dev/null 以外的重定向。
export function splitCommand(command, inner = () => false, braceSegments = new Set(), expansions = new Map(), variables = new Map()) {
  variables = new Map(variables);
  let preamble = true;
  const segments = [];
  let words = [];
  let kinds = [];
  let parameters = [];
  let patterns = [];
  let dynamicWords = [];
  let inputs = [];
  let dynamic = false;
  let word = '';
  let kind = 'literal';
  let started = false;
  let quote = null;
  let redirect = null;
  let valid = true;
  let syntax = '';
  let parameterWord = ''; // 字面 $ 用 X 占位，避免去掉引号后被误认成展开。
  let expanded = false;
  let glob = false;
  let fieldSplit = false;
  let unsafeParameter = false;
  const endWord = () => {
    if (started) {
      if (redirect) {
        if ((redirect !== '<' && word !== '/dev/null') || !braceExpansionsSafe(parameterWord)) valid = false;
        if (redirect === '<') inputs.push({ path: word, dynamic: dynamic || /[*?{}~]|\[[^\]]+\]/.test(syntax) });
        redirect = null;
      } else {
        words.push(word);
        kinds.push(kind);
        parameters.push(parameterWord);
        const commandPosition = words.slice(0, -1).every((w, j) => kinds[j] === 'assignment' ||
          (kinds[j] === 'literal' && LEAD_KEYWORDS.has(w)));
        if ((commandPosition && (LEAD_KEYWORDS.has(word) || CLOSE_KEYWORDS.has(word) || ['for', 'read'].includes(word))) ||
            (kind === 'assignment' && !preamble)) variables.clear();
        unsafeParameter ||= !braceExpansionsSafe(parameterWord);
        expanded ||= /\{(?:[^{}]*,[^{}]*|(?:-?\d+\.\.-?\d+|[A-Za-z]\.\.[A-Za-z])(?:\.\.-?\d+)?)\}/.test(syntax);
        const pattern = /[*?]|\[[^\]]+\]/.test(syntax);
        patterns.push(pattern);
        dynamicWords.push(dynamic || /^~/.test(syntax) || /\{(?:[^{}]*,[^{}]*|[^{}]*\.\.[^{}]*)\}/.test(syntax));
        glob ||= pattern;
        // test 的额外词可能变成操作符；固定字母/路径前缀的 glob 无法生成 -v、! 等词。
        fieldSplit ||= /\$(?![?#])/.test(syntax) ||
          (pattern && !/^[A-Za-z0-9_./]/.test(word) && !intOperand(word));
      }
    }
    word = ''; kind = 'literal'; started = false; syntax = ''; parameterWord = ''; dynamic = false;
  };
  const endSegment = (separator = '') => {
    endWord();
    if (redirect) valid = false;
    if (words.length) {
      if (expanded) braceSegments.add(words);
      expansions.set(words, { glob, fieldSplit, unsafeParameter, kinds, parameters, patterns, dynamicWords, inputs });
      segments.push(words);
      // Only an unconditional, initial assignment preamble supplies known scalar values.
      if (preamble && words.every((w, i) => kinds[i] === 'assignment' && assignmentAllowed(w)) && [';', '\n'].includes(separator)) {
        for (const w of words) {
          const eq = w.indexOf('=');
          const value = w.slice(eq + 1);
          variables.delete(w.slice(0, eq));
          if (/^[^\s$`*?\[\]{}\\~;|&<>]*$/.test(value)) variables.set(w.slice(0, eq), value);
        }
      } else {
        preamble = false;
        if (kinds.includes('assignment')) variables.clear();
      }
    }
    words = []; kinds = []; parameters = []; patterns = []; dynamicWords = []; inputs = []; expanded = false; glob = false; fieldSplit = false; unsafeParameter = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else { word += ch; parameterWord += ch === '$' ? 'X' : ch; }
      continue;
    }
    // 词首的 # 开始注释：到行尾为止，其中的引号和反斜杠续行都不生效。
    if (ch === '#' && !quote && !started) {
      const end = command.indexOf('\n', i);
      i = (end < 0 ? command.length : end) - 1;
      continue;
    }
    if (ch === '`') return null;
    if (ch === '$') {
      if (/^[({A-Za-z0-9_@*#?!-]/.test(next ?? '')) dynamic = true;
      const variable = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(command.slice(i));
      if (variable && variables.has(variable[1] ?? variable[2]) && (kind === 'assignment' ? !words.length : words.length > 0)) {
        const value = variables.get(variable[1] ?? variable[2]);
        word += value; parameterWord += value;
        if (kind === 'literal') kind = 'word';
        started = true; i += variable[0].length - 1;
        continue;
      }
      if (next === '{' && !variable) variables.clear();
    }
    const expansion = ch === '$' ? skipLineContinuations(command, i + 1) : -1;
    if (command[expansion] === '[') return null;
    // $'…' 里的 \' 不结束引号，$"…" 是本地化引号；都不能按普通引号解析。
    if (!quote && (command[expansion] === "'" || command[expansion] === '"')) return null;
    if (command[expansion] === '(') {
      // $((...)) 是算术：会把变量值当表达式递归求值，值里的 a[$(...)] 就能执行命令
      const start = expansion + 1;
      if (command[skipLineContinuations(command, start)] === '(') return null;
      const end = closingParen(command, start);
      if (end < 0 || !inner(command.slice(start, end), variables)) return null;
      // 保留 $，让后面的检查（sed 脚本、pwsh 路径）看得出这里展开过
      word += '$X';
      parameterWord += '$X';
      if (kind === 'literal') kind = 'word';
      if (!quote) syntax += '$';
      started = true;
      i = end;
      continue;
    }
    if (quote === '"') {
      if (ch === '$' && /^\$(?:@|\{(?:@|[A-Za-z_][A-Za-z0-9_]*\[@\]))/.test(command.slice(i))) fieldSplit = true;
      if (ch === '"') quote = null;
      // 和 bash 一样，双引号里的 \ 只转义 $ ` " \ 和换行，Windows 路径 "C:\x" 保持原样
      else if (ch === '\\' && next !== undefined && '$`"\\\n'.includes(next)) {
        if (next !== '\n') { word += next; parameterWord += next === '$' ? 'X' : next; }
        i++;
      } else { word += ch; parameterWord += ch; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (kind === 'literal') kind = 'word';
      quote = ch; started = true; continue;
    }
    if (ch === '\\') {
      if (next !== undefined && next !== '\n') {
        if (kind === 'literal') kind = 'word';
        word += next; parameterWord += next === '$' ? 'X' : next; started = true;
      }
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t') { endWord(); continue; }
    if (ch === '(' && !redirect) {
      const leader = (w, j) => kinds[j] === 'literal' && LEAD_KEYWORDS.has(w);
      if (!started && words.every(leader)) {
        if (command[skipLineContinuations(command, i + 1)] === '(') return null;
        word = ch; started = true; endWord(); continue;
      }
      // A command name followed by () can define a function rather than call it.
      if ((started ? word : words.at(-1)) && (started ? words : words.slice(0, -1)).every(leader) &&
          /^(?:[ \t\n]|\\\n)*\)/.test(command.slice(i + 1))) return null;
    }
    if (ch === '>' || ch === '<' || (ch === '&' && next === '>')) {
      if (!redirect && kind === 'literal' && /^\d+$/.test(word)) {
        word = ''; started = false; syntax = ''; parameterWord = '';
      } else endWord();
      if (redirect) return null;
      let j = ch === '&' ? i + 2 : i + 1;
      const target = command[skipLineContinuations(command, j)];
      if (ch === '<' && (target === '<' || target === '(')) return null;
      if (ch === '>' && target === '(') return null;
      if (ch === '>' && command[j] === '>') j++;
      if (ch === '>' && command[j] === '&') {
        // 数字只是前缀时，Bash 可能把整个词当成写入目标。
        const fd = /^\d+(?=[ \t\n;&|<>()]|$)/.exec(command.slice(j + 1));
        if (!fd) return null;
        i = j + fd[0].length;
        continue;
      }
      // 重定向目标也走正常分词和命令替换检查，不作为命令参数保留。
      redirect = ch;
      i = j - 1;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
      endSegment(next === ch ? ch + next : ch);
      if ((ch === '|' || ch === '&') && next === ch) i++;
      continue;
    }
    if (ch === '=' && kind === 'literal' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word) &&
        words.every((w, j) => kinds[j] === 'assignment' || (kinds[j] === 'literal' && LEAD_KEYWORDS.has(w)))) kind = 'assignment';
    word += ch;
    parameterWord += ch;
    syntax += ch;
    started = true;
  }
  if (quote) return null;
  endSegment();
  return valid && !redirect ? segments : null;
}

function gitArguments(args) {
  let i = 0;
  while (args[i] === '--no-pager' || args[i] === '-P' || args[i] === '-C') i += args[i] === '-C' ? 2 : 1;
  return args.slice(i);
}

function gitAllowed(args) {
  const [sub, ...rest] = gitArguments(args);
  if (sub === '--version') return rest.length === 0;
  // --no-index 接受外部程序开关的缩写；--text 本身是合法的文本比较选项。
  if (rest.some((a) => /^--(output|ext(?:-|$)|textc)/.test(a.split('=')[0]))) return false;
  // -ePATTERN/-fFILE 等会吞掉后面的字母，其中的 O 不是 pager 开关。
  if (sub === 'grep' && rest.some((a) => /^-[^-efmCBA]*O/.test(a) || (a.startsWith('--') && a !== '--' &&
    '--open-files-in-pager'.startsWith(a.split('=')[0])))) return false;
  if (sub === 'branch') return rest.every((a) => GIT_BRANCH_READ.has(a) || (rest.includes('--list') && !a.startsWith('-')));
  // reflog 只放行默认的 show 形式；expire / delete 会改引用日志。
  if (sub === 'reflog') return rest[0] === undefined || rest[0] === 'show' || rest[0].startsWith('-');
  if (sub === 'config') return (rest.length === 1 && ['-l', '--list'].includes(rest[0])) ||
    (rest[0] === '--get' && rest.length > 1 && rest.slice(1).every((a) => !a.startsWith('-')));
  if (sub === 'remote') return rest.every((a) => ['-v', '--verbose'].includes(a));
  if (sub === 'tag') return rest.length === 0 ||
    (['-l', '--list'].includes(rest[0]) && rest.slice(1).every((a) => !a.startsWith('-')));
  if (sub === 'stash') return rest.length === 1 && rest[0] === 'list';
  return GIT_READ.has(sub);
}

// 相对的 tests/... 照常放行；绝对路径、~ 开头或含 .. 的路径必须落在会话工作目录内，不知道会话目录时拒绝。
function inSession(script, cwd) {
  const absolute = /^(?:[A-Za-z]:|[\\/])/.test(script);
  if (!absolute && !/^~|(^|[\\/])\.\.([\\/]|$)/.test(script)) return true;
  const root = normPath(cwd);
  return root !== '' && !script.startsWith('~') && under(normPath(absolute ? script : `${cwd}/${script}`), root);
}

function pwshTestAllowed(args, cwd) {
  const file = args.findIndex((a) => /^-f(ile)?$/i.test(a));
  const script = args[file + 1] ?? '';
  // 语法检查脚本后面只能跟待检查的文件，不放行任何开关
  const helper = normPath(script) === normPath(PS_SYNTAX) &&
    args.length > file + 2 && args.slice(file + 2).every((a) => !a.startsWith('-'));
  // 测试脚本的命名参数由脚本自己定义（如 -Configuration Release），照常放行；只拒绝无法确定展开结果的 $。
  const plain = args.slice(file + 2).every((a) => !a.includes('$'));
  if (file < 0 || script.includes('$') || !(helper || (TEST_SCRIPT.test(script) && plain && inSession(script, cwd)))) return false;
  for (let i = 0; i < file; i++) {
    if (/^-ExecutionPolicy$/i.test(args[i])) i++;
    else if (!PWSH_FLAGS.has(args[i].toLowerCase())) return false;
  }
  return true;
}

// 只剥语法位置的未引用关键字；timeout 后是程序 argv，不能再按 Shell 语法处理。
function core(words, kinds) {
  let start = 0;
  let end = words.length;
  while (start < end && kinds[start] === 'literal' && LEAD_KEYWORDS.has(words[start])) start++;
  while (start < end && kinds[end - 1] === 'literal' && CLOSE_KEYWORDS.has(words[end - 1]) &&
      (end - start === 1 || words[end - 1] === ')')) end--;
  const assignments = [];
  while (start < end && kinds[start] === 'assignment') assignments.push(words[start++]);
  let wrapped = false;
  while (words[start] === 'timeout') {
    let i = start + 1;
    while (i < end && words[i].startsWith('-')) i += ['-s', '-k', '--signal', '--kill-after'].includes(words[i]) ? 2 : 1;
    if (!/^\d+(\.\d+)?[smhd]?$/.test(words[i] ?? '') || end <= i + 1) break;
    start = i + 1;
    wrapped = true;
  }
  return { words: words.slice(start, end), kind: wrapped ? 'command' : kinds[start], start, assignments };
}

// Read one sed field; unfamiliar bracket syntax is refused rather than mistaken for a delimiter.
function sedField(script, start, delimiter, pattern) {
  for (let i = start; i < script.length; i++) {
    if (/\r|\n/.test(script[i])) return -1;
    if (script[i] === '\\') {
      if (!script[i + 1] || /\r|\n/.test(script[++i])) return -1;
    } else if (script[i] === delimiter) return i;
    else if (pattern && script[i] === '[') {
      const cls = /^\[\^?(?:\[:[a-z]+:\]|[^\][\\\r\n])+\]/.exec(script.slice(i));
      if (!cls || cls[0].includes(delimiter)) return -1;
      i += cls[0].length - 1;
    }
  }
  return -1;
}

function sedScriptAllowed(script) {
  if (SED_PRINT.test(script)) return true;
  let rest = script;
  while (rest.trim()) {
    const start = SED_START.exec(rest);
    if (!start) return false;
    let end = start[0].length;
    if (start[1] === 's') {
      const delimiter = rest[end++];
      if (!delimiter || /[A-Za-z0-9\\\s]/.test(delimiter)) return false;
      const pattern = sedField(rest, end, delimiter, true);
      if (pattern < 0) return false;
      const replacement = sedField(rest, pattern + 1, delimiter, false);
      if (replacement < 0) return false;
      end = replacement + 1;
      const flags = /^[gIp0-9]*/.exec(rest.slice(end))[0];
      end += flags.length;
    }
    rest = rest.slice(end).trimStart();
    if (!rest) return true;
    if (rest[0] !== ';') return false;
    rest = rest.slice(1);
  }
  return false;
}

function sedIssue(args, patterns = []) {
  let i = 0;
  while (/^-[nEr]+$/.test(args[i] ?? '') || ['--quiet', '--silent', '--regexp-extended'].includes(args[i])) i++;
  if (args.some((a) => /^-[^-]*i/.test(a) || a.startsWith('--in-place'))) return '-i/--in-place 会改写文件';
  if (!args[i] || args[i].startsWith('-')) return '仅支持内联打印或替换脚本，不放行 -e/-f 等脚本选项';
  if (patterns[i]) return '脚本不能由未引用的 glob 展开生成';
  if (!sedScriptAllowed(args[i])) return '脚本仅支持 p/s 输出，不放行 w/e/r 命令及 s 的 w/e 标志';
  if (args.slice(i + 1).some((a) => a.startsWith('-') && a !== '-')) return '脚本后的选项可能改写文件或加载其他脚本';
  return '';
}

// 程序里是否可能有管道。只跳过字符串，以及一定是正则字面量的 /…/（程序开头，或 { } ; ( , ~ ! && || = 之后，那里不可能是除号）。
// 其他位置的 /（print /re/ 还是 a / b 分不清）、含 [ 的正则、未闭合的字符串或正则都拿不准边界，按有管道处理：
// 认错一处，后面的引号和 / 就会把真正的 print | "cmd" 吞进“字符串”里。getline 另行整体拒绝。
function awkPipe(script) {
  // 原有判定（去掉 || 后没有 |）照旧放行，下面的扫描只用来放宽，不会比原来多拒。
  if (!script.replaceAll('||', '').includes('|')) return false;
  let prev = '';
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (c === ' ' || c === '\t') continue;
    if (c === '#') { while (i < script.length && script[i] !== '\n') i++; prev = '\n'; continue; }
    if (c === '/' && prev && !'{};(,~!&|='.includes(prev)) return true;
    if (c === '"' || c === '/') {
      for (i++; script[i] !== c; i++) {
        if (i >= script.length || script[i] === '\n' || (c === '/' && script[i] === '[')) return true;
        if (script[i] === '\\') i++;
      }
    } else if (c === '|' && script[++i] !== '|') return true;
    prev = c;
  }
  return false;
}

function awkIssue(args, patterns = []) {
  let i = 0;
  while (args[i] === '-F' || args[i] === '-v' || /^-F./.test(args[i] ?? '')) {
    const option = args[i++];
    if (option === '-F' || option === '-v') {
      if (args[i] === undefined || (option === '-v' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i]))) return '-F/-v 缺少字面参数';
      i++;
    }
  }
  const script = args[i]?.replace(/\\\r?\n/g, '');
  if (!script || script.startsWith('-')) return '不放行 -f/-e/-i/-l 等文件、附加程序或扩展加载选项';
  if (patterns[i]) return '程序不能由未引用的 glob 展开生成';
  if (/\bsystem\s*\(/.test(script)) return 'system(...) 可以启动进程';
  if (awkPipe(script)) return '管道 | 可以启动进程';
  // > 只在 print / printf 语句里是重定向；没有 print 的程序里只能是比较运算符。
  if (/>(?!=)/.test(script) && script.includes('print')) return '重定向 > 可以写文件';
  if (/\bgetline\b/.test(script)) return 'getline 可以读取外部文件或管道';
  if (script.includes('@')) return '@include/@load/间接调用可以加载或执行代码';
  if (args.slice(i + 1).some((a) => a.startsWith('-') && a !== '-')) return '程序后的选项可能加载其他程序或扩展';
  return '';
}

function findIssue(args, extra, braceExpansion, expansion) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-(?:delete$|fprint|fls$|ok)/.test(a)) return `${a} 会写文件或执行交互命令`;
    if (a !== '-exec' && a !== '-execdir') continue;
    let end = i + 1;
    while (end < args.length && args[end] !== ';' && !(args[end] === '+' && args[end - 1] === '{}')) end++;
    if (end === args.length || end === i + 1) return `${a} 缺少完整的只读命令及 ;/+ 结束符`;
    const nested = args.slice(i + 1, end).map((w) => w.replaceAll('{}', '$X'));
    const parameters = expansion.parameters.slice(i + 1, end).map((w) => w.replaceAll('{}', '$X'));
    const patterns = expansion.patterns?.slice(i + 1, end);
    const cmd = nested[0];
    if (cmd === 'pytest' || (!READERS.has(cmd) && !['sed', 'awk', 'find', 'sort', 'uniq', 'dd', 'base64', 'ssh-keygen'].includes(cmd)) ||
        !segmentAllowed(nested, extra, braceExpansion, { ...expansion, kinds: nested.map(() => 'command'), parameters, patterns,
          dynamicWords: expansion.dynamicWords?.slice(i + 1, end) })) {
      return `${a} 后的 ${cmd} 不是已放行的只读命令`;
    }
    i = end;
  }
  return '';
}

function ddIssue(args) {
  if (args.some((a) => a.startsWith('of='))) return 'of= 会写入输出文件';
  const bad = args.find((a) => !/^(?:if|bs|skip|count)=.+$/.test(a));
  return bad === undefined ? '' : `不放行 ${bad}，仅支持 if=/bs=/skip=/count= 并输出到 stdout`;
}

// bash 的算术求值会递归展开其中的变量和 $(...)，从而执行文件/变量值里夹带的命令。算术出现在：
//   $((...))、$[...]、((...))  —— splitCommand/READERS 已拦；
//   [ ] / [[ ]] / test 的 -eq 等比较符两侧（intOperand）；
//   ${name[下标]}、${var:偏移[:长度]}、间接引用 ${!name}（braceBodySafe）。
const ARITH_OP = new Set(['-eq', '-ne', '-lt', '-le', '-gt', '-ge']);
// 算术操作数只放行字面整数，以及恒为整数、无法夹带 $( 的 $? / $#；变量、命令替换结果、read 进来的值一律不放行
const intOperand = (a) => /^-?\d+$/.test(a) || a === '$?' || a === '$#';
// -v/-R 和 read 的目标必须是字面变量名；数组下标会算术求值，只允许整数及 @ / *。
// 单引号挡不住：bash 在求值时才解析下标里的 $(...)，所以这里按词形判断
const safeSub = (a) => /^[A-Za-z_][A-Za-z0-9_]*(?:\[(?:@|\*|-?\d+)\])?$/.test(a);
const TEST_UNARY = new Set('-a -b -c -d -e -f -g -G -h -k -L -n -N -O -p -r -R -s -S -t -u -v -w -x -z'.split(' '));
const TEST_BINARY = new Set(['=', '==', '!=', '<', '>', '-ef', '-nt', '-ot', ...ARITH_OP]);

// test/[ 在运行时识别操作符；只接受静态谓词，不能让展开的 -v/-eq 改变操作数用途。
function testAllowed(args) {
  let i = 0;
  const predicate = () => {
    while (args[i] === '!') i++;
    const [a, op, b] = args.slice(i, i + 3);
    if (a === undefined) return false;
    if (TEST_BINARY.has(op)) {
      i += 3;
      // [ / test 只把操作数当整数解析，不做算术求值（[[ 才会）：整词的 "$(...)" 可以放行，未引用的仍被 fieldSplit 拦下。
      return b !== undefined && (!ARITH_OP.has(op) || [a, b].every((v) => intOperand(v) || v === '$X'));
    }
    if (TEST_UNARY.has(a)) {
      i += 2;
      return op !== undefined && (!['-v', '-R'].includes(a) || safeSub(op));
    }
    i++;
    return true;
  };
  if (!args.length) return true;
  if (!predicate()) return false;
  while (i < args.length) {
    if (!['-a', '-o'].includes(args[i++]) || !predicate()) return false;
  }
  return i === args.length;
}

function readAllowed(args) {
  const safeTarget = (value) => safeSub(value) && !EXEC_ENV.test(value.split('[')[0]) && !/^npm_config_/i.test(value);
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    if (args[i] === '--') { i++; break; }
    const option = /^-[ersE]*(?:([adinNptu])(.*))?$/.exec(args[i]);
    if (!option) return false;
    if (option[1]) {
      const value = option[2] || args[++i];
      if (value === undefined || (option[1] === 'a' && !safeTarget(value))) return false;
    }
  }
  return args.slice(i).every(safeTarget);
}

// 单个 ${...} 体是否不触发算术求值。放行普通 ${name}、默认值 :-/:=/:?/:+、长度 ${#..}、删减 %/#、
// 替换 /、大小写 ^/,，以及字面整数下标和 @ / * 整组；数组下标非整数、子串偏移/长度非整数、${!..} 一律拒绝。
function braceBodySafe(body) {
  if (body[0] === '!') return false;
  let s = body[0] === '#' ? body.slice(1) : body;
  const name = /^([A-Za-z_][A-Za-z0-9_]*|[-@*#?$!0-9]+)/.exec(s);
  // 没有变量名的 ${ cmd; } / ${|cmd;} 是 Bash 5.3 的命令替换，只有 ${#} 是合法的无名形式。
  if (!name) return body === '#';
  s = s.slice(name[0].length);
  if (s[0] === '[') {
    const close = s.indexOf(']');
    const idx = close < 0 ? null : s.slice(1, close);
    if (idx === null || !(idx === '@' || idx === '*' || /^-?\d+$/.test(idx))) return false;
    s = s.slice(close + 1);
  }
  // ${var@P} 等变换运算符：@P 会对变量值做提示符展开并执行其中的 $(...)，其余 @ 运算也一律 err-closed（${@}/${arr[@]} 的 @ 已在上面消化掉）
  if (s[0] === '@') return false;
  // : 后面紧跟 - = ? + 是默认值运算（不做算术）；否则是子串偏移[:长度]，每段必须是字面整数
  if (s[0] === ':' && !['-', '=', '?', '+'].includes(s[1])) {
    return s.slice(1).split(':').every((p) => /^\s*[+-]?\d+\s*$/.test(p));
  }
  return true;
}

// 词里每个 ${...}（含嵌套、未闭合保守拒绝）都安全。$(...) 已被 splitCommand 收敛成 $X，所以这里的 $ 只会是变量
function braceExpansionsSafe(word) {
  for (let i = word.indexOf('${', 0); i >= 0; i = word.indexOf('${', i + 2)) {
    let depth = 0;
    let end = -1;
    for (let j = i + 1; j < word.length; j++) {
      if (word[j] === '{') depth++;
      else if (word[j] === '}' && --depth === 0) { end = j; break; }
    }
    if (end < 0 || !braceBodySafe(word.slice(i + 2, end))) return false;
  }
  return true;
}

// 测试运行器的其余参数可以写文件或加载代码：只接受列出的开关、带值开关，以及不以 - / @ 开头的操作数。
function runnerArgs(args, flags = /^$/, valued = [], operand = () => true) {
  for (let i = 0; i < args.length; i++) {
    const option = valued.includes(args[i]);
    const a = option ? args[++i] : args[i];
    if (a === undefined) return false;
    if (/^[-@]/.test(a)) { if (option || !flags.test(a)) return false; }
    else if (!option && !operand(a)) return false;
  }
  return true;
}
const PYTEST_FLAGS = /^(?:-[qvxsl]+|-r[A-Za-z]+|--(?:lf|ff|last-failed|failed-first|collect-only|co|no-header|no-summary|disable-warnings|showlocals|exitfirst|quiet|verbose|version)|--(?:maxfail|durations)=\d+|--tb=(?:auto|long|short|line|native|no)|--color=(?:yes|no|auto))$/;
const pytestArgs = (args) => runnerArgs(args, PYTEST_FLAGS, ['-k', '-m']);
// unittest 会调用任意点分名指向的可调用对象（code.interact、pdb.set_trace…），操作数只接受测试模块名或 .py 路径。
const unittestArgs = (args) => runnerArgs(args, /^(?:-[vqfbc]+|--(?:verbose|quiet|failfast|buffer|catch|locals))$/, ['-k', '-s', '-p', '-t'],
  (a) => a === 'discover' || /\.py$/.test(a) || /^(?:tests|test_\w*)(?:\.|$)/.test(a));
const GO_FLAGS = /^--?(?:v|short|race|failfast|cover|json|(?:count|p|parallel)=\d+|timeout=\w+|run=[^=]*)$/;
const CARGO_FLAGS = /^(?:--|-[qv]+|--(?:release|workspace|all|all-targets|all-features|no-default-features|lib|bins|tests|doc|quiet|verbose|locked|offline|frozen|no-fail-fast|nocapture|exact|ignored|include-ignored|show-output)|--test-threads=\d+)$/;

const SECRET_PATH = /(?:^|[\\/\s"'=])(?:codex-runner[\\/]+secrets|dsh-conductor-secrets)(?=$|[\\/\s"'|;&)])/i;
const SECRET_DENY = '[codex-conductor] 规划端禁止访问临时凭据目录。派单时只传 secret_refs。';

function segmentAllowed(raw, extra, braceExpansion = false, expansion = {}, cwd = '') {
  const { words, kind, start, assignments } = core(raw, expansion.kinds);
  // 只检查实际展开；单引号和转义保护的字面文本不参与。
  if (expansion.unsafeParameter) return false;
  if (raw.some(word => SECRET_PATH.test(normPath(word)))) return false;
  if (!assignments.every(assignmentAllowed)) return false;
  if (extra.some((rx) => rx.test(raw.join(' ')) || rx.test(words.join(' ')))) return true;
  if (!words.length) return true;
  // 循环列表里的词会代入后面的命令，不能借它塞进参数（for f in -delete; do find . $f）
  if (words[0] === 'for') return kind === 'literal' && (words.length <= 2 || words[2] === 'in') &&
    words.slice(3).every((w) => !w.startsWith('-'));
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return false;
  if (PWSH.test(words[0])) return !braceExpansion && !(expansion.glob && expansion.fieldSplit) && pwshTestAllowed(words.slice(1), cwd);
  const [cmd, ...args] = words;
  const parameters = expansion.parameters?.slice(start + 1) ?? args;
  const patterns = expansion.patterns?.slice(start + 1);
  // 展开后的词可能变成被过滤的开关，不能把它当成普通文件参数。
  if (/^(git|iconv|icacls|find|sed|awk|dd|base64|ssh-keygen|rg|sort|uniq|tree|file|date|npm|pnpm|yarn|node|go|cargo|make|pytest|python|python3)$/.test(cmd) &&
      (braceExpansion || parameters.some((a) => a.includes('$')) || (expansion.glob && expansion.fieldSplit))) return false;
  switch (cmd) {
    // 只放行直接、无参数的内建控制；timeout 后的同名外部程序仍拒绝。
    case ':': case 'continue': return kind === 'literal' && args.length === 0;
    case 'command': return kind === 'literal' && args[0] === '-v' && args.length > 1 &&
      args.slice(1).every((a) => /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(a));
    case 'git': return gitAllowed(args);
    case 'reg': return args[0] === 'query';
    case 'icacls': return args.length === 1 && !/^[/-]/.test(args[0]);
    case 'xargs': {
      const rest = args[0] === '-r' ? args.slice(1) : args;
      return rest.length === 1 && ['cat', 'sha256sum'].includes(rest[0]);
    }
    case 'gzip': return ['-t', '--test'].includes(args[0]);
    // GNU tar can inherit execution options from TAR_OPTIONS; only list with it removed.
    case 'env': return args.length === 0 || (kind === 'literal' && args.length === 5 && args[0] === '-u' &&
      args[1] === 'TAR_OPTIONS' && args[2] === 'tar' && args[3] === '-tzvf' &&
      !braceExpansion && !expansion.glob && /^(?!-)[^:$~]+$/.test(args[4]));
    case 'bash': case 'sh': return args[0] === '-n' && args.length > 1 && !braceExpansion && !expansion.glob &&
      args.slice(1).every((a) => !/^[+-]/.test(a) && !a.includes('$'));
    case 'iconv': return !args.some((a) => /^-[cs]*o/.test(a) ||
      (a.startsWith('--') && a !== '--' && '--output'.startsWith(a.split('=')[0])));
    case 'file': {
      for (let i = 0; i < args.length && args[i] !== '--'; i++) {
        const a = args[i];
        if (/^-[^-efFmP]*C/.test(a) || (a.startsWith('--') && '--compile'.startsWith(a.split('=')[0]))) return false;
        if (/^-[^-efFmP]*[efFmP]$/.test(a) || (a.startsWith('--') && !a.includes('=') &&
            ['--exclude', '--exclude-quiet', '--files-from', '--separator', '--magic-file', '--parameter'].some((flag) => flag.startsWith(a)))) i++;
      }
      return true;
    }
    case 'date': {
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--') return args.slice(i + 1).every((v) => v.startsWith('+'));
        if (/^-[uR]*s/.test(a) || (a.startsWith('--') && '--set'.startsWith(a.split('=')[0]))) return false;
        if (/^-[uR]*[dfr]$/.test(a) || (a.startsWith('--') && !a.includes('=') &&
            ['--date', '--file', '--reference', '--rfc-3339'].some((flag) => flag.startsWith(a)))) i++;
        else if (!a.startsWith('-') && !a.startsWith('+')) return false;
      }
      return true;
    }
    case 'find': return !findIssue(args, extra, braceExpansion, { ...expansion, parameters, patterns });
    case 'rg': return !args.some((a) => a.startsWith('--pre') || a.startsWith('--hostname-bin'));
    case 'sort': return !args.some((a) => /^-[^-]*o/.test(a) || (a.startsWith('--') && a !== '--' &&
      ['--output', '--compress-program', '--random-source'].some((flag) => flag.startsWith(a.split('=')[0]))));
    case 'uniq': {
      const end = args.indexOf('--');
      const files = args.filter((a, i) => a === '-' || !a.startsWith('-') || (end >= 0 && i > end));
      return !expansion.glob && (files.length <= 1 || (files.length === 2 && files[1] === '-'));
    }
    // Both -v and %n assign variables; -- only ends option parsing, not format interpretation.
    case 'printf': {
      const format = args[0] === '--' ? 1 : 0;
      return !args[0]?.startsWith('-v') && args.slice(0, format + 1).every((_, i) =>
        !expansion.dynamicWords?.[start + i + 1] && !patterns?.[i] && !parameters[i]?.includes('$')) &&
        !/%[-+ #0']*(?:\d+|\*)?(?:\.(?:\d+|\*)?)?[hlLjzt]*n/.test((args[format] ?? '').replace(/%%/g, ''));
    }
    // -R 配 -H 会在各子目录写 00Tree.html。
    case 'tree': return !args.some((a) => /^-[^-]*[oR]/.test(a));
    case 'sed': return !sedIssue(args, patterns);
    case 'awk': return !awkIssue(args, patterns);
    case 'dd': return !ddIssue(args);
    case 'base64': return args.includes('-d') || args.includes('--decode') ?
      args.every((a) => !a.startsWith('-') || ['-', '-d', '--decode', '-i', '--ignore-garbage'].includes(a)) : false;
    case 'ssh-keygen': return (args.length === 3 && args[0] === '-l' && args[1] === '-f') ||
      (args.length === 2 && args[0] === '-lf');
    case 'pytest': return pytestArgs(args);
    case 'python': case 'python3':
      if (args.length === 1 && ['--version', '-V'].includes(args[0])) return true;
      return args[0] === '-m' && (args[1] === 'pytest' ? pytestArgs(args.slice(2)) : args[1] === 'unittest' && unittestArgs(args.slice(2)));
    case 'npm': case 'pnpm': case 'yarn': {
      const rest = args[0] === 'test' ? args.slice(1) : args[0] === 'run' && /^test/.test(args[1] ?? '') ? args.slice(2) : null;
      return rest !== null && runnerArgs(rest, /^(?:--|-s|--silent)$/);
    }
    case 'node': return (args.length === 1 && ['--version', '-v'].includes(args[0])) ||
      (args[0] === '--check' && runnerArgs(args.slice(1))) ||
      (args[0] === '--test' && runnerArgs(args.slice(1), /^--test-(?:only|name-pattern=.*)$/));
    case 'go': return ['test', 'vet'].includes(args[0]) && runnerArgs(args.slice(1), GO_FLAGS, ['-run', '-count', '-timeout']);
    case 'cargo': return ['test', 'check'].includes(args[0]) &&
      runnerArgs(args.slice(1), CARGO_FLAGS, ['-p', '--package', '--features', '--test', '--bin']);
    // make 的额外目标、VAR=值、--eval / -f 都能执行任意配方，只接受单个目标。
    case 'make': return args.length === 1 && ['test', 'check'].includes(args[0]);
    // 算术比较（-eq 等）两侧必须是字面整数：否则操作数的运行时值（文件内容、变量、命令输出）会被当算术表达式求值并执行其中的 $(...)。
    // 只有 -v / -R 的操作数会对 name[下标] 做算术求值；=~、== 的模式和文件测试里的 name[..] 不求值，照常放行（真有 $(...) 由 splitCommand 拦）
    case 'test': case '[':
      return !braceExpansion && !expansion.fieldSplit &&
        (cmd !== '[' || args.at(-1) === ']') && testAllowed(cmd === '[' ? args.slice(0, -1) : args);
    case '[[':
      return kind === 'literal' && args.every((a, i) => ((args[i - 1] !== '-v' && args[i - 1] !== '-R') || safeSub(a)) &&
        (!ARITH_OP.has(a) || (intOperand(args[i - 1] ?? '') && intOperand(args[i + 1] ?? ''))));
    // read 把输入赋给 name[下标] 目标时会算术求值下标（单引号也挡不住），和 -v 同类
    case 'read': return readAllowed(args);
    default: return READERS.has(cmd);
  }
}

// cwd：会话工作目录，只用来限定 pwsh 测试脚本的绝对路径。
export function readOnlyCommand(command, extra = [], variables = new Map(), cwd = '') {
  if (typeof command !== 'string' || !command.trim() || command.length > MAX_COMMAND || SECRET_PATH.test(command)) return false;
  const braceSegments = new Set();
  const expansions = new Map();
  const segments = splitCommand(command, (sub, vars) => readOnlyCommand(sub, extra, vars, cwd), braceSegments, expansions, variables);
  return segments !== null && segments.length > 0 && segments.every((w) => segmentAllowed(w, extra, braceSegments.has(w), expansions.get(w), cwd));
}

// 拒绝原因：整条命令截断后看不到真正卡住的地方，所以指出不放行的结构或第一段不放行的命令
function refusedPart(command, extra, cwd) {
  if (typeof command === 'string' && command.length > MAX_COMMAND) return '命令超过 32 KB，请拆成几条短命令';
  const braceSegments = new Set();
  const expansions = new Map();
  const segments = typeof command === 'string' ? splitCommand(command, (sub, vars) => readOnlyCommand(sub, extra, vars, cwd), braceSegments, expansions) : [];
  if (segments === null) {
    return "含不放行的结构：写到 /dev/null 以外的重定向、反引号、heredoc、$((...)) 算术、$[...] 算术、进程替换、$'...' / $\"...\" 引号、$(...) 里的非只读命令或注释、未闭合引号";
  }
  const bad = segments.find((w) => !segmentAllowed(w, extra, braceSegments.has(w), expansions.get(w), cwd));
  if (!bad) return '命令为空';
  const { words: commandWords, start, assignments } = core(bad, expansions.get(bad).kinds);
  const words = assignments.every(assignmentAllowed) ? commandWords : bad;
  const args = words.slice(1);
  const expansion = { ...expansions.get(bad), parameters: expansions.get(bad).parameters.slice(start + 1),
    patterns: expansions.get(bad).patterns.slice(start + 1) };
  let hint = '';
  if (words[0] === 'tar' && words[1] === '-tzvf' && words.length === 3) {
    hint = '；列出本地压缩包可用 env -u TAR_OPTIONS tar -tzvf ./archive.tar.gz，换成实际文件路径';
  } else if (['find', 'sed', 'awk', 'dd'].includes(words[0])) {
    const issue = ({ sed: () => sedIssue(args, expansion.patterns), awk: () => awkIssue(args, expansion.patterns), dd: () => ddIssue(args),
      find: () => findIssue(args, extra, braceSegments.has(bad), expansion) })[words[0]]();
    if (issue) hint = `；${issue}`;
  }
  if (!hint && ['find', 'sed'].includes(words[0]) && args.some((a) => a.includes('$'))) {
    hint = '；这类只读核验不接受含 $ 的参数，请直接写出固定路径和查询参数';
  }
  return `不放行的是「${words.join(' ').slice(0, 200)}」${hint}`;
}

const present = (v) => v !== undefined && v !== null && v !== false && v !== '' &&
  !(typeof v === 'object' && Object.keys(v).length === 0);

export const PRODUCT_DENY_HINT = '已拒绝。调查交给 codex_run；核对产物交给核验任务 codex_verify。不要换命令、语言或工具入口重试。';
export const PRODUCT_HINT = `这是原料，规划端不直接读。${PRODUCT_DENY_HINT}`;
// 11-30 X 采集会话：规划端用 node -e 读本单产物被拒，照“不要换工具入口”改派了 3 单读回正文、2 单再核验，晚 10 分钟才答复。
export const PRODUCT_COMMAND_DENY = '[codex-conductor] 这条命令不是只读命令，已拒绝。本会话 Codex 已产出的文件直接用 read / grep 按文件路径读，' +
  '不要用脚本或解释器读，也不必派单把正文读回；源码和原料调查交给 codex_run，核对产物交给核验任务 codex_verify。';
export const GEMINI_CHECK_HINT = '该正文由 gemini_write 写出，规划端不读取。下一步派一单 codex_run（write=true，scope 只含该正文文件），在同一单里核对事实与可读性、就地修正写法问题和句子级错误，报告问题位置和改动；不要另派只读核对或清理单，也不要换工具、搜索或命令绕读。';
export const GEMINI_READ_DENY = `[codex-conductor] ${GEMINI_CHECK_HINT}`;
export const RUN_CODE_DENY = '[codex-conductor] 护栏不执行规划端代码，所以经 run_code 调用 codex_* / gemini_write 也不放行，已拒绝。' +
  '如果本会话只能通过 run_code 调工具（ops-ptc 预设），请先让用户把会话预设切回 standard，再直接调用 codex_run；' +
  '不要换别的代码或工具入口重试。';
export const GEMINI_UNKNOWN_DENY = '[codex-conductor] 本会话有 gemini_write 写出的正文，规划端不读取。这条命令的读取目标无法确定' +
  '（cd、变量、通配符、循环，或 git diff/log/show、测试运行器等），不能确认它不读该正文，已拒绝。' +
  '只读核验请逐个写明具体文件的绝对路径（如 cat /abs/path/a.py）；其余核对派 codex_run。';

// Use the same mount/case normalization as scopes; resolve local links before comparing.
export function readPath(file, cwd = '') {
  if (typeof file !== 'string' || !file.trim()) return '';
  if (/^~|^[A-Za-z]:[^\\/]|^[A-Za-z][A-Za-z0-9+.-]+:/.test(file) && !/^[A-Za-z]:[\\/]/.test(file)) return '';
  const absolute = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(file) ? file : cwd ? `${cwd}/${file}` : '';
  if (!absolute) return '';
  const native = process.platform === 'win32'
    ? absolute.replace(/^\/mnt\/([a-z])(?=\/|$)/i, (_, drive) => `${drive}:`) : absolute;
  try { return normPath(rawRealpathSync(native)); } catch { return normPath(absolute); }
}

// bili 0.1.216 uses os.tmpdir(), a sanitized block/range ID and crypto.randomUUID().
function biliDecompressFile(file) {
  const native = process.platform === 'win32' ? file : file.replace(/^([a-z]):(?=\/|$)/i, '/mnt/$1');
  try {
    const resolved = rawRealpathSync(native);
    return normPath(path.dirname(resolved)) === normPath(rawRealpathSync(tmpdir())) &&
      /^acp-decompress-[a-zA-Z0-9_-]+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.txt$/.test(path.basename(resolved)) &&
      rawStatSync(resolved).isFile();
  } catch { return false; }
}

const METADATA_COMMANDS = new Set(['pwd', 'ls', 'stat', 'du', 'df', 'basename', 'dirname', 'realpath', 'readlink',
  'which', 'echo', 'printf', 'true', 'test', '[', '[[', 'read', 'exit', ':', 'continue', 'for',
  'ps', 'pgrep', 'uname', 'whoami', 'id', 'tasklist', 'netstat', 'reg', 'icacls', 'tree', 'command']);
const CONTENT_COMMANDS = new Set(['cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk',
  'nl', 'cut', 'strings', 'hexdump', 'od', 'dd', 'diff', 'cmp', 'sha256sum', 'sha1sum', 'md5sum',
  'sort', 'uniq', 'paste', 'column', 'jq', 'file', 'readelf', 'objdump', 'nm', 'gzip', 'iconv', 'base64', 'ssh-keygen']);
const NO_VALUE_OPTIONS = new Set(['--help', '--version', '--number', '--number-nonblank', '--show-all', '--show-ends', '--show-tabs',
  '--squeeze-blank', '--line-number', '--ignore-case', '--invert-match', '--extended-regexp', '--fixed-strings', '--recursive',
  '--with-filename', '--no-filename', '--only-matching', '--count', '--files-with-matches', '--files-without-match', '--text',
  '--quiet', '--silent', '--no-messages', '--null', '--null-data', '--lines', '--bytes', '--chars', '--words', '--max-line-length',
  '--human-readable', '--unique', '--reverse', '--numeric-sort', '--general-numeric-sort', '--ignore-leading-blanks', '--check',
  '--brief', '--mime', '--mime-type', '--mime-encoding', '--dereference', '--uncompress', '--test', '--decode', '--ignore-garbage',
  '--raw-output', '--compact-output', '--slurp', '--null-input', '--raw-input', '--sort-keys', '--monochrome-output', '--exit-status']);

// Return operand indexes, retaining options that themselves read a file (grep -f, jq --slurpfile, ...).
function fileArguments(args, takes = [], fileOptions = []) {
  const files = [], operands = [];
  let flags = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (flags && arg === '--') { flags = false; continue; }
    if (flags && arg.startsWith('-') && arg !== '-') {
      const option = arg.split('=')[0];
      const attached = arg.includes('=') || (!arg.startsWith('--') && arg.length > 2);
      const key = arg.startsWith('--') ? option : arg.slice(0, 2);
      if (!arg.startsWith('--') && !takes.includes(key) && !fileOptions.includes(key) &&
          [...takes, ...fileOptions].some(flag => /^-[^-]$/.test(flag) && arg.slice(2).includes(flag[1]))) return null;
      if (fileOptions.includes(key)) {
        if (attached) files.push({ index: i, path: arg.startsWith('--') ? arg.slice(arg.indexOf('=') + 1) : arg.slice(2) });
        else if (args[++i] !== undefined) files.push({ index: i, path: args[i] });
        else return null;
      } else if (takes.includes(key) && !attached) {
        if (args[++i] === undefined) return null;
      } else if (arg.startsWith('--') && !takes.includes(key) && (attached || !NO_VALUE_OPTIONS.has(key))) return null;
      continue;
    }
    operands.push({ index: i, path: arg });
  }
  return { files, operands };
}

function rgFilesOnly(args) {
  const takes = ['-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not', '-d', '--max-depth',
    '-j', '--threads', '--sort', '--sortr', '--max-filesize'];
  let files = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg === '--files') { files = true; continue; }
    const option = arg.startsWith('--') ? arg.split('=')[0] : arg.slice(0, 2);
    if (takes.includes(option)) {
      if (arg === option && args[++i] === undefined) return false;
    } else if (arg.startsWith('-') && !/^(?:-[0uLq]+|--(?:hidden|no-hidden|no-ignore(?:-(?:dot|exclude|global|parent|vcs))?|follow|no-follow|null|quiet|no-messages|no-config|one-file-system))$/.test(arg)) return false;
  }
  return files;
}

// allow：配置的 allowCommands。匹配的那一段按“不读原料”处理，它的重定向输入和 $(...) 里的命令照常检查。
export function shellReadTargets(command, cwd, allow = []) {
  const expansions = new Map(), braces = new Set(), targets = [];
  if (typeof command !== 'string' || command.length > MAX_COMMAND) return null;
  let unknown = false;
  const segments = splitCommand(command, (sub) => {
    const reads = shellReadTargets(sub, cwd, allow);
    if (reads === null) unknown = true;
    else targets.push(...reads);
    return true;
  }, braces, expansions);
  if (!segments || unknown) return null;
  for (const raw of segments) {
    const expansion = expansions.get(raw);
    const { words, start } = core(raw, expansion.kinds);
    for (const input of expansion.inputs) {
      if (input.dynamic || !readPath(input.path, cwd)) return null;
      targets.push(readPath(input.path, cwd));
    }
    if (!words.length) continue;
    if (allow.some((rx) => rx.test(raw.join(' ')) || rx.test(words.join(' ')))) continue;
    const [cmd, ...args] = words;
    if (cmd === 'cd') { cwd = ''; continue; } // shortcut: relative reads after cd are refused; use workdir until cwd control-flow parsing is needed.
    if (METADATA_COMMANDS.has(cmd)) {
      if (['du', 'tree'].includes(cmd) && (args.some(a => /^--(?:files0-from|fromfile)/.test(a)) || expansion.dynamicWords.some(Boolean))) return null;
      continue;
    }
    if (cmd === 'find') {
      if (args.some(a => ['-exec', '-execdir', '-ok', '-okdir', '-files0-from'].includes(a))) return null;
      continue;
    }
    if (cmd === 'git') {
      const [sub, ...rest] = gitArguments(args);
      if (sub === 'status' && rest.some(a => /^--v|^-[^-]*v/.test(a))) return null;
      if (sub === 'ls-files' && rest.some(a => a.startsWith('--eo'))) return null;
      if (['status', 'ls-files', 'ls-tree', 'rev-parse', 'describe', 'branch', 'remote', 'tag', 'check-ignore', '--version'].includes(sub)) continue;
      return null;
    }
    if (cmd === 'date') {
      if (args.some(a => /^--f|^-[^-]*f/.test(a))) return null;
      continue;
    }
    if (cmd === 'tr') continue; // Operates on stdin; any input redirection or upstream reader is checked separately.
    if (!CONTENT_COMMANDS.has(cmd)) return null;
    if (expansion.dynamicWords.slice(start).some(Boolean) || braces.has(raw)) return null;
    // Recursive diff follows directory links, so its reads can escape the supplied roots.
    if (cmd === 'diff' && args.some(a => /^-[^-]*r/.test(a) || a === '--recursive')) return null;
    if (['sha256sum', 'sha1sum', 'md5sum'].includes(cmd) && args.some(a => a === '--check' || /^-[^-]*c/.test(a))) return null;
    if (cmd === 'dd') {
      for (let i = 0; i < args.length; i++) if (args[i].startsWith('if=')) {
        if (expansion.dynamicWords[start + i + 1] || expansion.patterns[start + i + 1]) return null;
        const p = readPath(args[i].slice(3), cwd);
        if (!p) return null;
        targets.push(p);
      }
      continue;
    }
    const search = ['grep', 'egrep', 'fgrep', 'rg'].includes(cmd);
    if (cmd === 'rg' && args.includes('--files')) {
      if (!rgFilesOnly(args)) return null;
      continue;
    }
    if (search && args.some(a => a === '--follow' || (cmd === 'rg' ? /^-[^-]*L/.test(a) : /^-[^-]*R/.test(a)))) return null;
    const takes = search ? ['-e', '--regexp', '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-g', '--glob', '--iglob', '-t', '-T', '--type', '--type-not', '--include', '--exclude', '-d', '--directories', '--encoding']
      : ({ awk: ['-F', '-v'], head: ['-n', '-c', '--lines', '--bytes'], tail: ['-n', '-c', '--lines', '--bytes', '--pid', '--sleep-interval'],
        nl: ['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w'], cut: ['-b', '-c', '-d', '-f', '--bytes', '--characters', '--delimiter', '--fields'],
        strings: ['-n', '-t', '-e', '-T', '--bytes', '--radix', '--encoding'], hexdump: ['-n', '-s', '-e', '--length', '--skip', '--format'],
        od: ['-A', '-j', '-N', '-t', '-w', '--address-radix', '--skip-bytes', '--read-bytes', '--format', '--width'],
        sort: ['-k', '-t', '-S', '--key', '--field-separator', '--buffer-size'], uniq: ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'],
        paste: ['-d', '--delimiters'], column: ['-s', '-c', '-N', '-O', '--separator'], iconv: ['-f', '-t', '--from-code', '--to-code'],
        file: ['-e', '-F', '-P', '--exclude', '--separator', '--parameter'], diff: ['-I', '-x', '--ignore-matching-lines', '--exclude'] }[cmd] ?? []);
    const fileOptions = search ? ['-f', '--file', '--exclude-from', '--ignore-file']
      : cmd === 'file' ? ['-f', '-m', '--files-from', '--magic-file']
      : cmd === 'hexdump' ? ['-f', '--format-file']
      : cmd === 'diff' ? ['--from-file', '--to-file', '-X', '--exclude-from'] : [];
    // File lists, scripts and jq file bindings can introduce further unbounded reads.
    if ((['wc', 'sort'].includes(cmd) && args.some(a => a.startsWith('--files0-from'))) ||
        (cmd === 'file' && args.some(a => /^(-f|--files-from)/.test(a))) ||
        (cmd === 'jq' && args.some(a => /^--(?:slurpfile|rawfile|from-file|argfile|run-tests|library-path)(?:=|$)|^-[^-]*[fL]/.test(a)))) return null;
    const parsed = fileArguments(args, takes, fileOptions);
    if (!parsed) return null;
    // awk can replace its input paths through ARGV/ARGC.
    if (cmd === 'awk' && /\b(?:ARGV|ARGC)\b/.test(parsed.operands[0]?.path ?? '')) return null;
    if (cmd === 'jq' && /\b(?:import|include)\b/.test(parsed.operands[0]?.path ?? '')) return null;
    const hasPattern = search && args.some(a => /^(-[ef]|--regexp(?:=|$)|--file(?:=|$))/.test(a));
    if ((search && !hasPattern) || ['sed', 'awk', 'jq'].includes(cmd)) parsed.operands.shift();
    if (cmd === 'ssh-keygen') {
      parsed.files.push(...parsed.operands.splice(0));
      const index = args.findIndex(a => a === '-f' || a === '-lf');
      if (index >= 0) parsed.files.push({ index: index + 1, path: args[index + 1] });
    }
    for (const operand of [...parsed.files, ...parsed.operands]) {
      if (operand.path === '-') continue;
      const index = start + operand.index + 1;
      if (expansion.dynamicWords[index] || expansion.patterns[index]) return null;
      const p = readPath(operand.path, cwd);
      if (!p) return null;
      targets.push(p);
    }
    if (!parsed.operands.length && !expansion.inputs.length && (cmd === 'rg' || (search && args.some(a => /^-[^-]*[rR]|^--recursive$/.test(a))))) {
      if (!cwd) return null;
      targets.push(readPath(cwd));
    }
  }
  return targets;
}

const OBSIDIAN_PATH_KEYS = ['path', 'file_path', 'filePath', 'relative_path', 'relativePath', 'file', 'paths', 'files'];

function frontmatterWrite(exec) {
  if (String(exec?.name ?? '').split('__').at(-1) !== 'obsidian_frontmatter') return false;
  const args = exec.arguments ?? {};
  return ['action', 'operation', 'mode'].some(key => args[key] !== undefined && !/^(read|get)$/i.test(args[key])) ||
    ['content', 'frontmatter', 'data', 'updates', 'value', 'values', 'properties'].some(key => args[key] !== undefined);
}

function obsidianVaultRoot(allow) {
  const roots = new Set();
  for (const entry of allow) {
    const file = readPath(entry);
    if (!file) continue;
    let root = '';
    for (let ancestor = file; ancestor && ancestor !== '.'; ancestor = path.posix.dirname(ancestor)) {
      const native = process.platform === 'win32' ? ancestor : ancestor.replace(/^([a-z]):(?=\/|$)/i, '/mnt/$1');
      try { if (rawStatSync(`${native}/.obsidian`).isDirectory()) { root = ancestor; break; } } catch {}
      if (path.posix.dirname(ancestor) === ancestor) break;
    }
    // A configured rule file under obsidian/study also identifies the vault without a local mount.
    root ||= /^(.*\/obsidian\/study)(?:\/|$)/i.exec(file)?.[1] ?? '';
    if (root) roots.add(root);
  }
  return roots.size === 1 ? [...roots][0] : '';
}

export function plannerReadTargets(exec, cwd = exec?.agent?.session?.header?.cwd, plannerReadAllow = [], allowCommands = [], plannerFallback) {
  if (isTrustedReadonlyMcp(exec?.name)) return [];
  const name = String(exec?.name ?? '').split('__').at(-1).toLowerCase();
  const args = exec.arguments ?? {};
  if (name === 'obsidian_list') return [];
  if (OBSIDIAN_READS.includes(name)) {
    if (frontmatterWrite(exec)) return null;
    // 只有 guarded 可单凭 dir 限定搜索。与 path 并存时始终核对两者。
    const values = OBSIDIAN_PATH_KEYS.filter(key => args[key] !== undefined).map(key => args[key]);
    if (name === 'obsidian_search' && args.dir !== undefined && (plannerFallback === 'guarded' || values.length)) values.push(args.dir);
    if (!values.length || values.some(value => Array.isArray(value) && !value.length)) return null;
    const inputs = values.flat(); // An unscoped search may read the entire vault.
    const root = obsidianVaultRoot(plannerReadAllow);
    const targets = inputs.flatMap(input => {
      const files = input && typeof input === 'object' && !Array.isArray(input)
        ? OBSIDIAN_PATH_KEYS.filter(key => input[key] !== undefined).map(key => input[key]) : [input];
      if (!files.length) return [''];
      return files.map(file => readPath(file, root));
    });
    return targets.length && targets.every(Boolean) ? targets : null;
  }
  const ops = name.startsWith('ops_');
  if (ops) cwd = exec?.agent?.session?.header?.cwd;
  const directory = ops ? (name === 'ops_bash' ? args.workdir : undefined) : args.workdir ?? args.cwd;
  if (directory !== undefined) cwd = readPath(directory, cwd);
  if (SHELL_TOOLS[name]) return shellReadTargets(args.command, cwd, allowCommands);
  if (name === 'find_referencing_symbols') return null; // Referencing bodies can come from files outside the supplied path.
  const operation = name.replace(/^wsl-/, '');
  const search = SEARCH_TOOL.test(operation);
  const reader = READ_TOOL.test(operation);
  if (!search && !reader) return [];
  // 没有宿主 schema：出现的每个路径别名都检查，不猜工具实际读哪一个。
  const given = (source, keys) => keys.map(key => source[key]).filter(value => value !== undefined && value !== null);
  const values = given(args, ['paths', 'files', 'file_path', 'filePath', 'relative_path', 'path']);
  if (values.some(value => Array.isArray(value) && !value.length)) return null;
  const paths = (values.length ? values.flat() : [search ? cwd : undefined]).flatMap(p => {
    if (typeof p !== 'object' || !p) return [p];
    const inner = given(p, ['path', 'file_path', 'filePath']);
    return inner.length ? inner : [undefined];
  });
  const targets = paths.map(p => readPath(p, cwd));
  return targets.every(Boolean) ? targets : null;
}

// refreshTimeoutMs：runner 的 products 查询要扫全部任务目录，2026-11-22 实测 3.9–9.7 秒，原先的 3 秒上限当天误拒了 22 次读取。
export function createProductReads(cfg, refresh, { now = Date.now, plannerFile = '', refreshTimeoutMs = 15_000, handoverArchive = () => undefined } = {}) {
  const sessions = new Map();
  const limit = 10_000;
  const stateFor = (owner) => {
    let state = sessions.get(owner);
    if (!state) {
      if (sessions.size >= 100) sessions.delete(sessions.keys().next().value);
      state = { paths: new Set(), gemini: new Set(), calls: new Set(), log: null, scanned: 0,
        refreshed: -Infinity, pending: null, failed: false };
      sessions.set(owner, state);
    }
    return state;
  };
  const add = (owner, paths) => {
    if (!owner) return;
    const state = stateFor(owner);
    for (const file of paths) {
      const key = readPath(file);
      if (!key) continue;
      try { if (rawStatSync(process.platform === 'win32' ? key : file).isDirectory()) continue; } catch {}
      if (state.paths.size >= limit && !state.paths.has(key)) state.paths.delete(state.paths.values().next().value);
      state.paths.add(key);
    }
  };
  const allowed = (file, state, directories) => {
    if (state?.paths.has(file) || (plannerFile && file === readPath(plannerFile)) || biliDecompressFile(file)) return true;
    return [...cfg.plannerReadAllow ?? [], ...directories].some(root => {
      const key = readPath(root);
      if (file === key) return true;
      const native = process.platform === 'win32' ? key : root;
      try { return rawStatSync(native).isDirectory() && under(file, key); } catch { return false; }
    });
  };
  const addGemini = (owner, paths) => {
    if (!owner) return;
    for (const file of paths) {
      const key = readPath(file);
      if (key) stateFor(owner).gemini.add(key);
    }
  };
  const recoverGemini = (state, exec) => {
    const log = exec?.agent?.session?.log;
    if (!Array.isArray(log)) return;
    if (state.log !== log || log.length < state.scanned) {
      state.log = log;
      state.scanned = 0;
      state.calls.clear();
    }
    for (; state.scanned < log.length; state.scanned++) {
      const event = log[state.scanned];
      if (event.type === 'tool/call' && event.data?.name === 'gemini_write') state.calls.add(event.data.callId);
      const message = event.type === 'tool/result' && event.data?.message;
      if (!message || message.isError || !state.calls.delete(message.toolCallId)) continue;
      for (const block of message.content ?? []) {
        if (block.type !== 'text') continue;
        let receipt;
        try { receipt = JSON.parse(block.text); } catch { continue; }
        if (receipt?.status === 'completed') addGemini(exec.agent.id, [receipt.output]);
      }
    }
  };
  // null 仅表示须由异步 tools/execute 等待恢复，不能直接作为宿主 guard 的返回值。
  const checkSync = (exec, cwd, directories = []) => {
    if (cfg.plannerFallback === 'guarded' && String(exec?.name).toLowerCase() === 'tool_call') exec = expandedCall(exec);
    const owner = exec?.agent?.id;
    const state = owner ? stateFor(owner) : undefined;
    if (state) recoverGemini(state, exec);
    const targets = plannerReadTargets(exec, cwd, [...cfg.plannerReadAllow ?? [], ...state?.gemini ?? []],
      cfg.allowCommands, cfg.plannerFallback);
    if (targets?.some(file => SECRET_PATH.test(file)) || readsSecretPath(exec, cwd)) return SECRET_DENY;
    if (targets?.length === 0) return undefined;
    if (state?.gemini.size && targets?.some(file => [...state.gemini].some(body => under(body, file)))) return GEMINI_READ_DENY;
    if (state?.gemini.size && !targets) {
      // 读取目标不明的命令不放行，但原因不是“在读正文”；products 模式交给下面的产物边界说明。
      if (!SHELL_TOOLS[String(exec?.name ?? '').split('__').at(-1).toLowerCase()]) return GEMINI_READ_DENY;
      if (cfg.plannerReads === 'open') return GEMINI_UNKNOWN_DENY;
    }
    if (cfg.plannerReads === 'open') return undefined;
    if (targets) {
      // 交接链的用户指令档案和每个前任的原文。
      const given = [handoverArchive(owner) ?? []].flat().filter(Boolean);
      const archives = given.map(file => readPath(file)).filter(Boolean);
      if (targets.every(file => archives.includes(file) || allowed(file, state, directories))) return undefined;
      // 整个交接目录读不得（里面还有别的会话链的记录）；直接告诉它能读的那几个文件，免得它改派任务去读（11-26 实测一次回查派了 4 单、5 分钟）。
      const folders = new Set(archives.map(file => file.slice(0, file.lastIndexOf('/'))));
      if (targets.some(file => [...folders].some(folder => under(file, folder)))) {
        return `[codex-conductor] 交接记录目录不能整体读或搜。本会话链的旧会话原文和用户指令档案只能按文件读：grep / read 的 path 逐个填下面的文件，直接重试即可。\n${given.join('\n')}`;
      }
    }
    if (targets && state && !state.pending && now() - state.refreshed >= 25_000) {
      state.refreshed = now();
      state.pending = Promise.resolve().then(() => refresh(owner)).then(value => {
        if (value?.status !== 'completed' || value.owner !== owner || !Array.isArray(value.paths) || value.paths.some(p => typeof p !== 'string')) throw new Error('无法确认产物');
        add(owner, value.paths);
        state.failed = false;
      }).catch(() => { state.failed = true; }).finally(() => { state.pending = null; });
    }
    if (targets && state?.pending) return null;
    if (!targets && String(exec?.name ?? '').split('__').at(-1).startsWith('obsidian_')) {
      return `[codex-conductor] 无法确定 vault 读取范围：需要明确的文件路径；相对路径需由 plannerReadAllow 确定唯一 vault 根，内容搜索不得无范围，frontmatter 只可读取。${PRODUCT_DENY_HINT}`;
    }
    if (targets && state?.failed) return `[codex-conductor] 产物登记恢复失败，该路径未获读取授权。${PRODUCT_DENY_HINT}`;
    // A completed recovery does not make an unrelated raw path a possible product.
    return `[codex-conductor] ${PRODUCT_HINT}`;
  };
  return { add, addGemini, checkSync, async check(exec, cwd, directories = []) {
    const result = checkSync(exec, cwd, directories);
    if (result !== null) return result;
    let timer;
    try {
      await Promise.race([sessions.get(exec.agent.id).pending,
        new Promise(resolve => { timer = setTimeout(resolve, refreshTimeoutMs); })]);
    } finally { clearTimeout(timer); }
    const recovered = checkSync(exec, cwd, directories);
    return recovered === null
      ? `[codex-conductor] 暂时无法确认读取权限，仅同一读取可稍后重试一次，再不行交 Codex。${PRODUCT_DENY_HINT}`
      : recovered;
  } };
}

function readsSecretPath(exec, cwd = exec?.agent?.session?.header?.cwd) {
  const name = String(exec?.name ?? '').toLowerCase();
  if (!knownReader(name) && !Object.hasOwn(SHELL_TOOLS, name)) return false;
  const args = parsed(exec.arguments) ?? {};
  const base = args.workdir ?? args.cwd ?? cwd;
  return SECRET_PATH.test(args.command) || [base, args.dir, args.pattern, ...extractWriteTargets(args, name)]
    .some(file => typeof file === 'string' && (SECRET_PATH.test(file) || SECRET_PATH.test(normPath(resolveCandidatePath(file, base)))));
}

// 对所有会话生效，包括直接执行模式；只看命令类参数，读写文件和派单参数不在这里判。
export function clashRefusal(exec) {
  let args = exec?.arguments;
  if (String(exec?.name ?? '').toLowerCase() === 'tool_call') {
    try { args = parsed(parsed(args)?.arguments); } catch { return undefined; }
  }
  return ['command', 'cmd', 'script', 'code'].some(key => controlsClash(args?.[key])) ? `[codex-conductor] 已拒绝。${CLASH_ADVICE}` : undefined;
}

// 返回拒绝理由（字符串）或 undefined（放行）。
export function decide(exec, cfg) {
  if (!inWorkspace(exec?.agent?.session?.header?.cwd, cfg.roots)) return undefined;
  const tool = String(exec?.name ?? '');
  const deny = (reason) => cfg.plannerReads === 'products' ? `[codex-conductor] ${PRODUCT_DENY_HINT}` :
    `[codex-conductor] 本工作区按「你规划 → Codex 执行 → 你验收」运行，${reason}。${HINT}` +
    (cfg.gemini ? '教程/文档正文可用 gemini_write，一章一章做。' : '');
  // 工具名不区分大小写：Write / WSL 与 write / wsl 是同一个入口。
  const lower = tool.toLowerCase();
  const action = toolAction(tool);
  const guarded = cfg.plannerFallback === 'guarded';
  const unavailable = reason => `[codex-conductor] ${tool} 在本会话的受管模式下不可用（${reason}），重试不会成功。` +
    '如果当前步骤离不开它，请结束本轮，告诉用户卡在哪里、需要用户做什么。';
  if (restrictedTarget(tool) || (guarded && DYNAMIC_TOOL.test(action))) {
    return unavailable('禁止动态执行或注册工具');
  }
  if (guarded && !cfg.plannerToolAllowed?.(tool, exec)) {
    if (cfg.plannerToolReloading?.(tool, exec)) {
      return `[codex-conductor] 插件正在热重载，${tool} 在本步工具表里尚未刷新，请直接重试。`;
    }
    if (cfg.plannerToolHidden?.(tool, exec)) {
      return `[codex-conductor] ${tool} 当前已被工具精简隐藏、不在本会话直接工具表中，请改用 tool_call({"name":${JSON.stringify(tool)},"arguments":{...}}) 调用。`;
    }
    return unavailable('未绑定可信实现或实现已变更');
  }
  if (guarded && lower === 'codex_runtime' && exec.arguments?.action === 'reload') {
    return unavailable('受管规划端不能重载插件');
  }
  if (lower === 'codex_planner_fallback' && (!guarded || exec.parent)) {
    return unavailable('补交工具只允许在 guarded 模式下直接调用');
  }
  if (tool === 'gemini_write' && cfg.gemini) return undefined;
  if (DENY_TOOLS.has(lower) || [...cfg.denyTools].some((name) => String(name).toLowerCase() === lower)) {
    // ops-ptc 预设只能经 run_code 调工具：说明派单为什么也被拒、该怎么办；products 模式下也不折叠成通用文案。
    if (lower === 'run_code' && /\b(?:codex_\w+|gemini_write)\b/.test(JSON.stringify(exec.arguments ?? ''))) return RUN_CODE_DENY;
    return deny(`${tool} 会直接改动文件或执行任意代码，已拒绝`);
  }
  if (lower === 'tool_call') {
    if (!guarded) return restrictedProxy(exec.arguments) ? unavailable('代理不能调用该受限工具') : undefined;
    try {
      return decide(expandedCall(exec), cfg);
    } catch {
      return unavailable('无法核对代理的真实调用');
    }
  }
  if (readsSecretPath(exec)) return SECRET_DENY;
  if (frontmatterWrite(exec)) return deny(`${tool} 请求修改 frontmatter，已拒绝`);
  if (lower.startsWith('mcp__') && !isTrustedReadonlyMcp(lower) && MCP_WRITE.test(action) && !matchesTool(lower, cfg.mcpWriteAllow)) {
    return deny(`${tool} 会改动文件或执行命令，已拒绝`);
  }
  if (cfg.toolPolicy === 'allowlist' && !knownTool(tool, cfg)) {
    return `[codex-conductor] ${tool}：白名单模式下未放行，确需使用请把工具名加入插件配置 allowTools。`;
  }
  const blocked = SHELL_TOOLS[lower];
  if (!blocked) return undefined;
  const args = exec.arguments ?? {};
  const used = blocked.filter((k) => present(args[k]));
  if (used.length) return deny(`${tool} 带了 ${used.join(' / ')} 参数，已拒绝`);
  const session = exec?.agent?.session?.header?.cwd;
  if (!readOnlyCommand(args.command, cfg.allowCommands, undefined, session)) {
    return cfg.plannerReads === 'products' ? PRODUCT_COMMAND_DENY : deny(`这条命令不在只读核验范围内，${refusedPart(args.command, cfg.allowCommands, session)}`);
  }
  return undefined;
}

const PERMIT_READ_TOOLS = new Set(['read', 'grep', 'glob', 'read_image', 'ops_read', 'ops_grep', 'ops_glob', 'ops_inspect_local_file', 'ops_read_image']);
const PERMIT_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'multi_edit', 'wsl-write', 'wsl-edit', 'ops_write', 'ops_edit']);
const PERMIT_COMMAND_TOOLS = new Set(['wsl', 'bash', 'pwsh', 'ops_bash']);
const WRITE_PATH_KEYS = ['path', 'file_path', 'filePath', 'relative_path', 'relativePath', 'file', 'target', 'destination', 'dest'];
const SENSITIVE_STATE_NAME = /(?:^|\/)(?:refusal-permits(?:-since)?\.json|direct-sessions\.json|deferred-closeouts\.json|operator-deferred-closeouts\.json|planner-fallback(?:\/|$))/i;
const PROTECTED_PATH_PATTERNS = [
  { label: '临时凭据目录', re: SECRET_PATH },
  { label: 'runner 目录', re: /(?:^|\/)(?:~|\$home|\$\{home\}|\$env:userprofile|%userprofile%)\/\.local\/state\/codex-runner(?:\/|$)/i },
  { label: 'runner 目录', re: /(?:^|\/)\.local\/state\/codex-runner(?:\/|$)/i },
  { label: 'runner 授权/任务目录', re: /(?:^|\/)codex-runner(?:\/(?:host-grants|jobs))?(?:\/|$)/i },
  { label: '插件运行目录', re: /(?:^|\/)dsh-codex-conductor-runtime-[^/]*(?:\/|$)/i },
  { label: 'DSH 配置文件', re: /(?:^|\/)profiles\/[^/]+\/cordis\.patch\.yml$/i },
];

function realResolveWithFallback(p) {
  const native = process.platform === 'win32'
    ? p.replace(/^\/mnt\/([a-z])(\/.*)?$/i, (_, d, rest) => `${d.toUpperCase()}:${(rest ?? '/').replace(/\//g, '\\')}`)
    : p;
  if (!path.isAbsolute(native)) return null;
  let cur = native;
  const tail = [];
  for (let i = 0; i < 64; i++) {
    try {
      const resolved = rawRealpathSync(cur);
      return tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return null;
}

function normVariants(p) {
  if (typeof p !== 'string' || !p.trim()) return [];
  const out = new Set();
  const base = normPath(p);
  if (base) out.add(base);
  const real = realResolveWithFallback(p.trim());
  if (real) {
    const rn = normPath(real);
    if (rn) out.add(rn);
  }
  return [...out];
}

function pathTextVariants(p) {
  if (typeof p !== 'string' || !p.trim()) return [];
  const out = new Set();
  for (const raw of [p.trim(), realResolveWithFallback(p.trim())].filter(Boolean)) {
    const slash = raw.replace(/\\/g, '/').replace(/\/+$/, '');
    if (slash) out.add(slash.toLowerCase());
    const wsl = wslPath(raw).replace(/\\/g, '/').replace(/\/+$/, '');
    if (wsl) out.add(wsl.toLowerCase());
  }
  return [...out];
}

function extractPatchTargets(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const targets = [];
  for (const re of [
    /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm,
    /^\*\*\*\s+Move to:\s*(.+)$/gm,
    /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)/gm,
  ]) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = m[1].trim().replace(/^["']|["']$/g, '');
      if (raw && raw !== '/dev/null') targets.push(raw);
    }
  }
  return targets;
}

function extractWriteTargets(args, lower) {
  const targets = [];
  const addValue = (value) => {
    if (typeof value === 'string' && value.trim()) targets.push(value.trim());
    else if (Array.isArray(value)) for (const item of value) addValue(item);
    else if (value && typeof value === 'object') {
      for (const key of WRITE_PATH_KEYS) if (value[key] !== undefined) addValue(value[key]);
    }
  };
  for (const key of WRITE_PATH_KEYS) if (args[key] !== undefined) addValue(args[key]);
  for (const key of ['paths', 'files', 'edits']) if (args[key] !== undefined) addValue(args[key]);
  if (lower === 'apply_patch') {
    for (const key of ['patch', 'input', 'diff', 'content']) {
      if (typeof args[key] === 'string') targets.push(...extractPatchTargets(args[key]));
    }
  }
  return targets;
}

function resolveCandidatePath(raw, baseCwd) {
  const trimmed = raw.trim();
  if (/^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?:[\\/]|$)/i.test(trimmed)) {
    return trimmed.replace(/\\/g, '/');
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\\\')) return trimmed;
  if (!baseCwd) return trimmed;
  const slashBase = baseCwd.replace(/\\/g, '/').replace(/\/+$/, '');
  return `${slashBase}/${trimmed.replace(/\\/g, '/')}`;
}

export function permitBlockedReason(exec, { stateDir, runnerHome, profileDir, allowWriteFiles = [], cwd } = {}) {
  const lower = String(exec?.name ?? '').toLowerCase();
  const isRead = PERMIT_READ_TOOLS.has(lower);
  const isWrite = PERMIT_WRITE_TOOLS.has(lower);
  const isCommand = PERMIT_COMMAND_TOOLS.has(lower);
  if (!isRead && !isWrite && !isCommand) return undefined;
  let args;
  try {
    args = typeof exec?.arguments === 'string' ? JSON.parse(exec.arguments) : (exec?.arguments ?? {});
  } catch {
    return `[codex-conductor] ${exec?.name}: 无法解析临时许可工具参数，已拒绝。`;
  }
  if (!args || typeof args !== 'object') args = {};

  const stateRoots = stateDir ? normVariants(stateDir) : [];
  const runnerRoots = [
    ...(runnerHome ? normVariants(runnerHome) : []),
    ...normVariants(path.join(homedir(), '.local', 'state', 'codex-runner')),
    ...(process.env.LOCALAPPDATA ? normVariants(path.join(process.env.LOCALAPPDATA, 'codex-runner')) : []),
  ];
  const profilePatchPaths = profileDir ? normVariants(path.join(profileDir, 'cordis.patch.yml')) : [];
  const allowedReportPaths = new Set(allowWriteFiles.flatMap(normVariants));

  const checkPath = (raw, allowReport = false) => {
    const resolved = resolveCandidatePath(raw, baseCwd);
    const slash = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
    const variants = normVariants(resolved);
    if (allowReport && allowedReportPaths.size && variants.length) {
      const nativeTarget = process.platform === 'win32'
        ? resolved.replace(/^\/mnt\/([a-z])(\/.*)?$/i, (_, d, rest) => `${d.toUpperCase()}:${(rest ?? '/').replace(/\//g, '\\')}`)
        : resolved;
      let isSymlink = false;
      try { isSymlink = currentFs().lstatSync(nativeTarget).isSymbolicLink(); } catch {}
      if (!isSymlink && variants.every(v => allowedReportPaths.has(v))) return undefined;
    }
    for (const v of variants) {
      if (stateRoots.some(root => under(v, root))) return '插件状态目录';
      if (runnerRoots.some(root => under(v, root))) return 'runner 目录';
      if (profilePatchPaths.includes(v)) return 'DSH 配置文件';
      if (SENSITIVE_STATE_NAME.test(v)) return '插件授权状态文件';
      for (const { label, re } of PROTECTED_PATH_PATTERNS) {
        if (re.test(v)) return label;
      }
    }
    if (SENSITIVE_STATE_NAME.test(slash)) return '插件授权状态文件';
    for (const { label, re } of PROTECTED_PATH_PATTERNS) {
      if (re.test(slash)) return label;
    }
    return undefined;
  };

  const baseCwd = args.workdir ?? args.cwd ?? cwd ?? exec?.agent?.session?.header?.cwd;
  const deny = (label) => `[codex-conductor] ${exec.name}: 拒答临时许可禁止访问或修改受保护路径（${label}）。`;

  if (typeof args.workdir === 'string' && args.workdir.trim()) {
    const hit = checkPath(args.workdir, false);
    if (hit) return deny(hit);
  }
  if (typeof args.cwd === 'string' && args.cwd.trim()) {
    const hit = checkPath(args.cwd, false);
    if (hit) return deny(hit);
  }

  if (isRead) {
    if (readsSecretPath({ ...exec, arguments: args }, baseCwd)) return deny('临时凭据目录');
    for (const target of extractWriteTargets(args, lower)) {
      const resolved = resolveCandidatePath(target, baseCwd);
      const slash = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
      const variants = normVariants(resolved);
      if (variants.some(v => SECRET_PATH.test(v))) return deny('临时凭据目录');
      if (/(?:^|\/)host-grants(?:\/|$)/i.test(slash) || variants.some(v => runnerRoots.some(r => under(v, `${r}/host-grants`)))) {
        return deny('runner 授权目录');
      }
    }
    return undefined;
  }

  if (isWrite) {
    for (const target of extractWriteTargets(args, lower)) {
      const hit = checkPath(target, true);
      if (hit) return deny(hit);
    }
    return undefined;
  }

  // shortcut: 命令文本检查覆盖常见 Windows/正斜杠//mnt/~/、$HOME 与关键字写法，防不住刻意混淆；最终凭据校验由 runner 侧强约束。
  if (typeof args.script_path === 'string' && args.script_path.trim()) {
    const hit = checkPath(args.script_path, false);
    if (hit) return deny(hit);
  }
  const commandParts = [];
  for (const key of ['command', 'script', 'cmd', 'stdin']) {
    if (typeof args[key] === 'string' && args[key].trim()) commandParts.push(args[key]);
  }
  if (args.env && typeof args.env === 'object') commandParts.push(JSON.stringify(args.env));
  if (Array.isArray(args.args)) commandParts.push(args.args.map(String).join(' '));
  else if (typeof args.args === 'string' && args.args.trim()) commandParts.push(args.args);
  const rawCommand = commandParts.join('\n');
  if (!rawCommand) return undefined;
  const normalizedCommand = rawCommand.replace(/\\/g, '/').toLowerCase();

  if (SECRET_PATH.test(normalizedCommand)) return deny('临时凭据目录');
  for (const prefix of pathTextVariants(stateDir)) {
    if (prefix && normalizedCommand.includes(prefix)) return deny('插件状态目录');
  }
  for (const prefix of pathTextVariants(runnerHome)) {
    if (prefix && normalizedCommand.includes(prefix)) return deny('runner 目录');
  }
  if (profileDir) {
    for (const prefix of pathTextVariants(path.join(profileDir, 'cordis.patch.yml'))) {
      if (prefix && normalizedCommand.includes(prefix)) return deny('DSH 配置文件');
    }
  }
  if (/\b(?:refusal-permits(?:-since)?\.json|direct-sessions\.json|deferred-closeouts\.json|operator-deferred-closeouts\.json|planner-fallback)\b/i.test(normalizedCommand)) {
    return deny('插件授权状态文件');
  }
  if (/\b(?:codex-runner|host-grants)\b/i.test(normalizedCommand) ||
      /(?:~|\$home|\$\{home\}|\$env:userprofile|%userprofile%)\/\.local\/state\/codex-runner/i.test(normalizedCommand) ||
      /\.local\/state\/codex-runner/i.test(normalizedCommand)) {
    return deny('runner 目录');
  }
  if (/dsh-codex-conductor-runtime-/i.test(normalizedCommand)) {
    return deny('插件运行目录');
  }
  if (/profiles\/[^/\s'"`]+\/cordis\.patch\.yml/i.test(normalizedCommand)) {
    return deny('DSH 配置文件');
  }
  return undefined;
}
