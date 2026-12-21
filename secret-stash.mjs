import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const namePattern = /^[A-Za-z][A-Za-z0-9_]{1,63}$/;
const passPattern = /^pass:\/\/[^/\0\r\n]+\/[^/\0\r\n]+\/[^/\0\r\n]+$/;
const nameField = { type: 'string', pattern: namePattern.source };
const invalidRef = 'secret_refs 只接受当前会话的 secret_id、NAME=pass://库/条目/字段 或 {env, ref}。';
const passError = '无法读取 Proton Pass 字段。请登录 Proton Pass 并核对引用，或使用 codex_secret_stash 暂存当前会话提供的凭据。';
// Job identifiers and protocol enums must survive a round trip back to the runner.
const controlFields = new Set([
  'id', 'owner', 'type', 'event', 'kind', 'tool', 'phase', 'state', 'severity', 'status',
  'outcome', 'ok', 'code', 'retryable', 'exit_code', 'error_kind', 'last_error_kind', 'end_reason',
  'engine', 'model', 'effort', 'sandbox', 'service_tier', 'verification_of', 'fallback_of', 'resolves',
  'decided_by', 'decision_basis', 'worktree_commit', 'verification_version', 'resume', 'next_action',
  'cwd', 'log_dir', 'evidence_dir', 'evidence_dir_windows', 'agy_home', 'scope', 'scope_paths',
  'dispatcher', 'routing', 'task_options', 'mode', 'artifact', 'action', 'path', 'change',
]);
const isControl = key => controlFields.has(key) || /_(?:ids?|status|kind)$/.test(key);

export const SECRET_REFS = {
  type: 'array',
  description: '仅本单使用。填 codex_secret_stash 返回的 secret_id 或 NAME=pass://库/条目/字段。续接时需重新指定。',
  items: { anyOf: [
    { type: 'string' },
    { type: 'object', properties: { env: nameField, ref: { type: 'string' } },
      required: ['env', 'ref'], additionalProperties: false },
  ] },
};

export const STASH_PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['name', 'value'],
  properties: {
    name: nameField,
    value: { type: 'string', minLength: 1, description: '仅限用户刚在本会话提供的凭据。' },
    purpose: { type: 'string', maxLength: 200, description: '可选的简短非敏感用途。' },
    ttl_minutes: { type: 'integer', minimum: 1, maximum: 240, default: 60 },
  },
};

function envName(name) {
  if (typeof name !== 'string' || !namePattern.test(name)) throw new Error('凭据名须为 2–64 位英文字母、数字或下划线，以字母开头。');
  const upper = name.toUpperCase();
  const env = upper.startsWith('DSH_SECRET_') ? upper : 'DSH_SECRET_' + upper;
  if (env === 'DSH_SECRET_' || env === 'DSH_SECRET_DIR' || env.startsWith('DSH_SECRET_FILE_')) {
    throw new Error('凭据名为空或与凭据目录、文件变量冲突。');
  }
  return env;
}

function validValue(value) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

const runFile = promisify(execFile);
async function readPass(ref, signal) {
  const { stdout } = await runFile('D:\\software\\pass-cli\\pass-cli.exe', ['item', 'view', ref],
    { windowsHide: true, timeout: 15_000, encoding: 'utf8', signal });
  return stdout.replace(/\r?\n$/, '');
}

// Check the original strings before JSON escaping, including multi-line credentials.
export function rejectSecretText(input, values) {
  if (!values.length) return;
  const contains = value => typeof value === 'string' ? values.some(secret => value.includes(secret))
    : value && typeof value === 'object' && Object.entries(value).some(([key, item]) => !isControl(key) && contains(item));
  if (contains(input)) throw new Error('[M2] 禁止把凭据明文 <REDACTED> 写入任务参数。使用 codex_secret_stash 和 secret_refs，禁止从 DSH 会话日志提取凭据。');
}

export function createSecretStash(lookup = readPass) {
  const entries = new Map();
  let disposed = false;

  function requireSession(sessionId, signal) {
    signal?.throwIfAborted();
    if (disposed || !sessionId) throw new Error('需要有效的当前会话才能暂存或使用凭据。');
  }

  function stash(sessionId, { name, value, purpose, ttl_minutes: ttl = 60 } = {}) {
    requireSession(sessionId);
    const env = envName(name);
    if (!validValue(value)) throw new Error('value 必须是非空字符串，不能含 NUL。');
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 240) throw new Error('ttl_minutes 必须是 1–240 的整数。');
    if (purpose !== undefined && (typeof purpose !== 'string' || purpose.length > 200)) throw new Error('purpose 最多 200 个字符。');
    const id = 'sec_' + randomBytes(12).toString('hex');
    const timer = setTimeout(() => entries.delete(id), ttl * 60_000);
    timer.unref();
    entries.set(id, { sessionId, env, value, expires: Date.now() + ttl * 60_000, timer });
    return { secret_id: id, env_name: env, expires_in_minutes: ttl,
      note: '仅当前会话有效。派单或续接时在 secret_refs 中填 secret_id，任务正文只写变量名。' };
  }

  async function resolve(sessionId, refs, signal) {
    requireSession(sessionId, signal);
    if (!Array.isArray(refs)) throw new Error(invalidRef);
    const secrets = {};
    const pending = [];
    for (const item of refs) {
      if (typeof item === 'string' && /^sec_[a-f0-9]{24}$/.test(item)) {
        pending.push(item);
        continue;
      }
      const parts = typeof item === 'string' && /^([^=]+)=(.+)$/.exec(item);
      const entry = parts ? { env: parts[1], ref: parts[2] } : item;
      if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 2 ||
          typeof entry.ref !== 'string' || !passPattern.test(entry.ref)) throw new Error(invalidRef);
      const env = envName(entry.env);
      if (Object.hasOwn(secrets, env)) throw new Error('secret_refs 的环境变量名重复。');
      let value;
      requireSession(sessionId, signal);
      try {
        value = await lookup(entry.ref, signal);
      } catch {
        requireSession(sessionId, signal);
        throw new Error(passError);
      }
      requireSession(sessionId, signal);
      if (!validValue(value)) throw new Error(passError);
      secrets[env] = value;
    }
    // A Pass lookup can outlive both the TTL and the plugin instance.
    requireSession(sessionId, signal);
    for (const id of pending) {
      const entry = entries.get(id);
      if (entry?.sessionId !== sessionId || entry.expires <= Date.now()) {
        throw new Error('secret_id 已过期、不存在或不属于当前会话。请在本会话重新调用 codex_secret_stash。');
      }
      if (Object.hasOwn(secrets, entry.env)) throw new Error('secret_refs 的环境变量名重复。');
      secrets[entry.env] = entry.value;
    }
    return secrets;
  }

  function values(sessionId) {
    return [...entries.values()].filter(entry => entry.sessionId === sessionId && entry.expires > Date.now())
      .map(entry => entry.value).sort((a, b) => b.length - a.length);
  }

  function redact(sessionId, input) {
    const active = values(sessionId);
    if (!active.length) return input;
    function clean(value, field) {
      if (typeof value === 'string') {
        if ((field === 'final_message' || field === 'text') && /^\s*[{[]/.test(value)) {
          // A complete JSON report has the same control fields as its structured counterpart.
          let parsed;
          try { parsed = JSON.parse(value); } catch { /* plain text or a paginated fragment */ }
          if (parsed) {
            const filtered = JSON.stringify(clean(parsed));
            return filtered === JSON.stringify(parsed) ? value : filtered;
          }
        }
        return active.reduce((text, secret) => text.replaceAll(secret, '<REDACTED>'), value);
      }
      if (Array.isArray(value)) return value.map(clean);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, isControl(key) ? item : clean(item, key)]));
    }
    return clean(input);
  }

  function dispose() {
    disposed = true;
    for (const entry of entries.values()) clearTimeout(entry.timer);
    entries.clear();
  }

  return { stash, resolve, values, redact, dispose };
}
