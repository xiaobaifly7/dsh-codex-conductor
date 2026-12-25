import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
const { writeJsonAtomic } = await import(new URL(`./handover.mjs${new URL(import.meta.url).search}`, import.meta.url));
const { listIntentBranches } = await import(new URL(`./worktree.mjs${new URL(import.meta.url).search}`, import.meta.url));
const { createIntentStore, buildSessionIntents, readStoreForUpdate, indexGeminiHistory, listSessionJobsAll,
  readWorktreeSnapshot, readIntentWorkspace, listRunnerJobs, INTENT_STATE_LABELS } =
  await import(new URL(`./intent.mjs${new URL(import.meta.url).search}`, import.meta.url));

export const PURPOSE_MAX_CHARS = 18;
export const HANDOFF_PREFIX_RE = /^(?:\[(?:交接←|已交接→)[^\]]+\]\s*)+/;
export const WAITING_CRITERIA = "session_projcache: rows.userQuestions.val.questions.active 非空，或 rows.goal.val.current.goal.phase === 'blocked'（且无活跃回合与运行中后台单）";

const SESSION_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/;
const HEALTH_SEVERITY = { conflict: 5, blocked: 4, retained: 3, error: 2, warning: 1, info: 0, ok: 0 };
const AUDIT_CWD_RE = /(?:pug-audit|\.session-cwd-)/i;
const MAX_GOAL_PURPOSE_CHARS = 48;

export function stripHandoverPrefix(title) {
  if (typeof title !== 'string') return '';
  const trimmed = title.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(HANDOFF_PREFIX_RE, '').trim();
  return stripped || trimmed;
}

export function normalizePurpose(raw) {
  if (typeof raw !== 'string') throw new Error('codex_purpose: purpose 必须是文字，限 18 个字以内。');
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) throw new Error('codex_purpose: purpose 不能为空，请填写 1 到 18 个字的一句话目的。');
  const len = Array.from(cleaned).length;
  if (len > PURPOSE_MAX_CHARS) {
    throw new Error(`codex_purpose: purpose 超过 ${PURPOSE_MAX_CHARS} 个字上限（当前 ${len} 个字），请精简为一句 ${PURPOSE_MAX_CHARS} 字以内的目的后重试。`);
  }
  return cleaned;
}

export function normPath(p) {
  if (typeof p !== 'string') return '';
  let s = p.trim().replace(/\\/g, '/');
  if (!s) return '';
  const wsl = /^\/mnt\/([A-Za-z])(\/.*)?$/.exec(s);
  if (wsl) s = `${wsl[1].toUpperCase()}:${wsl[2] || '/'}`;
  if (/^[a-z]:\//.test(s)) s = s[0].toUpperCase() + s.slice(1);
  if (s.length > 3) s = s.replace(/\/+$/, '');
  else if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  return s;
}

export function canonPathKey(p) {
  const n = normPath(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

export function findGitRoot(cwd, cache = new Map()) {
  const normalized = normPath(cwd);
  if (!normalized) return { project: '', isGit: false };
  const key = canonPathKey(normalized);
  if (cache.has(key)) return cache.get(key);
  let cur = normalized;
  let found = '';
  for (let depth = 0; depth < 64 && cur; depth++) {
    try {
      if (existsSync(path.join(cur, '.git'))) {
        found = normPath(cur);
        break;
      }
    } catch {}
    const parent = normPath(path.dirname(cur));
    if (!parent || parent === cur) break;
    cur = parent;
  }
  const result = found ? { project: found, isGit: true } : { project: normalized, isGit: false };
  cache.set(key, result);
  return result;
}

export function projectDisplayName(project) {
  if (!project) return '未分组';
  const n = normPath(project);
  if (/^[A-Za-z]:\/?$/.test(n)) return n;
  const base = path.posix.basename(n);
  return base || n;
}

function readJsonFile(file, fallback) {
  if (!file) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function summarizeGoalObjective(objective) {
  if (typeof objective !== 'string') return '';
  const lines = objective.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, '').trim()).filter(Boolean);
  if (!lines.length) return '';
  const first = lines[0].replace(/^一句话[：:]\s*/, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(first);
  return chars.length > MAX_GOAL_PURPOSE_CHARS ? `${chars.slice(0, MAX_GOAL_PURPOSE_CHARS - 1).join('')}…` : first;
}

function shortReasonText(status, reason, files, message, totalCount = null) {
  const list = Array.isArray(files) ? files : [];
  const shown = list.slice(0, 3);
  const shownCount = Number.isFinite(totalCount) && totalCount > list.length ? totalCount : list.length;
  const filePart = shown.length
    ? `（${shown.join('、')}${shownCount > shown.length ? ` 等 ${shownCount} 个` : ''}）`
    : (shownCount > 0 ? `（共 ${shownCount} 个）` : '');
  const map = {
    checkout_dirty_overlap: `原目录脏改动重叠${filePart}`,
    worktree_dirty: `worktree 有未提交改动${filePart}`,
    staged_changes: '原目录暂存区有未提交改动',
    target_not_checked_out: '原目录未切在目标分支',
    conflict: `合并冲突${filePart}`,
    auto_resolve_exhausted: `自动解冲突连续失败，等你处理${filePart}`,
    auto_resolve_credential_blocked: `自动解冲突命中敏感内容，等你处理${filePart}`,
    auto_resolve_contradictory_intents: `两个目的对同一处的要求互相矛盾，需你决定${filePart}`,
    auto_resolve_contradictory_jobs: `同一目的里的两张任务单对同一处的要求互相矛盾，需你决定${filePart}`,
    ignored_clash: '被忽略产物同名冲突（槽位保留）',
    broken_slot_non_hardlink: `残缺槽位存在非硬链接残留文件（未删除）${filePart}`,
    broken_slot_stat_failed: `残缺槽位无法读取文件 ID（未删除）${filePart}`,
    broken_slot_rawfs_degraded: 'Electron 环境下 original-fs 不可用，无法核验残缺槽位硬链接（未删除）',
    broken_slot_unmerged_branch: '残缺槽位仍有未并回分支提交（未删除）',
    broken_slot_remove_failed: `残缺槽位硬链接清理失败（保持保留）${filePart}`,
    commit_error: '执行单自动提交失败',
    conv_dirty: '对话 worktree 有未提交改动',
    conv_writer_running: '对话 worktree 仍有写入单在跑',
    unexpected_deletions: `包含超出 scope 的文件删除${filePart}`,
    junction_restore_failed: `拆旧 junction 后恢复跟踪文件失败${filePart}`,
    unverified_commits: '目的分支包含未核验通过的提交',
    unattributed_commits: '目的分支包含找不到归属任务的提交',
    audit_failed: '目的分支提交审计未通过',
    audit_git_error: '目的分支提交审计查询失败',
    ref_update_failed: '目的分支引用更新失败',
    history_rewritten: '任务分支历史被改写（不含起始基线）',
    commit_mismatch: '任务分支提交与 worktree_commit 不一致',
    intent_branch_conflict: '槽位目的分支与任务路由冲突',
    main_checkout_touched: `本单期间主检出发生变化${filePart}`,
    main_checkout_dirty_content_changed: `主检出已有脏文件内容更新${filePart}`,
    persist_into_worktree: '计划任务指向临时工作区',
    merge_error: '合并出错',
  };
  if (reason && map[reason]) return map[reason];
  if (status === 'conflict') return `合并冲突${filePart}`;
  if (status === 'warning') return `主检出变化提醒${filePart}`;
  if (status === 'info') return `主检出脏文件变更记录${filePart}`;
  if (status === 'retained') return `槽位保留：${reason || '需人工确认'}${filePart}`;
  if (typeof message === 'string' && message.trim()) {
    const chars = Array.from(message.trim().replace(/\s+/g, ' '));
    return chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : chars.join('');
  }
  return reason || status || '合并异常';
}

export function createPurposeStore(stateDirectory, { logger } = {}) {
  const file = stateDirectory ? path.join(stateDirectory, 'session-purposes.json') : '';

  const read = () => {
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
    const entry = read()[sessionId];
    return entry && typeof entry === 'object' && typeof entry.purpose === 'string' ? entry : null;
  };

  const set = (sessionId, { purpose, project, parentId } = {}) => {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
      throw new Error('codex_purpose: 会话编号无效。');
    }
    const cleanPurpose = normalizePurpose(purpose);
    const data = readStoreForUpdate(file);
    const prev = data[sessionId] && typeof data[sessionId] === 'object' ? data[sessionId] : {};
    const entry = {
      purpose: cleanPurpose,
      project: project !== undefined ? (normPath(project) || null) : (prev.project ?? null),
      parentId: parentId !== undefined ? (parentId || null) : (prev.parentId ?? null),
      updatedAt: new Date().toISOString(),
    };
    data[sessionId] = entry;
    try {
      write(data);
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 写入 session-purposes.json 失败：${error?.message ?? error}`);
      throw error;
    }
    return entry;
  };

  const resolve = (sessionId, { aliases } = {}) => {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const data = read();
    const candidates = [sessionId, ...(aliases?.predecessors?.(sessionId) ?? [])];
    for (const id of candidates) {
      const entry = data[id];
      if (entry && typeof entry === 'object' && typeof entry.purpose === 'string' && entry.purpose.trim()) {
        return { ...entry, fromSessionId: id };
      }
    }
    return null;
  };

  const inherit = (fromId, toId, { aliases, project } = {}) => {
    if (!fromId || !toId || fromId === toId) return null;
    const source = resolve(fromId, { aliases });
    if (!source) return null;
    const existing = get(toId);
    if (existing) return existing;
    return set(toId, {
      purpose: source.purpose,
      project: project !== undefined && project !== '' ? project : source.project,
      parentId: source.parentId ?? null,
    });
  };

  return { file, all: read, get, set, resolve, inherit };
}

export function createMergeHealthStore(stateDirectory, { logger } = {}) {
  const file = stateDirectory ? path.join(stateDirectory, 'merge-health.json') : '';

  const read = () => readStoreForUpdate(file, { version: 1, entries: {} });
  const snapshot = () => {
    const raw = readJsonFile(file, null);
    if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)) {
      return { version: 1, entries: raw.entries };
    }
    return { version: 1, entries: {} };
  };

  const write = (data) => {
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeJsonAtomic(file, data);
    } catch (error) {
      logger?.warn?.(`[codex-conductor] 写入 merge-health.json 失败：${error?.message ?? error}`);
    }
  };

  const convKey = (sessionId, repo) => `conv::${sessionId}::${canonPathKey(repo)}`;
  const intentKey = (sessionId, repo, intentId) => `intent::${sessionId}::${canonPathKey(repo)}::${intentId}`;
  const slotKey = (repo, slotId) => `slot::${canonPathKey(repo)}::${slotId}`;
  const mainTouchKey = (repo, jobId) => `main_touch::${canonPathKey(repo)}::${jobId}`;
  const mainTouchInfoKey = (repo, filePath) => {
    const normFile = String(filePath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const fileKey = process.platform === 'win32' ? normFile.toLowerCase() : normFile;
    return `main_touch_info::${canonPathKey(repo)}::${fileKey}`;
  };
  const persistWorktreeKey = (taskName) => `persist_into_worktree::${String(taskName || '').trim()}`;
  const isPersistWorktreeEntry = (key, entry) =>
    key.startsWith('persist_into_worktree::') || entry?.source === 'persist_into_worktree';
  const MAIN_TOUCH_MAX_ENTRIES = 50;
  const MAIN_TOUCH_TTL_MS = 24 * 60 * 60 * 1000;
  const PERSIST_WORKTREE_TTL_MS = MAIN_TOUCH_TTL_MS;
  const MAIN_TOUCH_MAX_FILES = 20;

  const isWeakOnlyFileDiff = (fd) => {
    if (!fd || typeof fd !== 'object') return false;
    if (typeof fd.path !== 'string' || !fd.path.trim()) return false;
    if (fd.signal === 'strong') return false;
    if (fd.change !== 'modified') return false;
    if (typeof fd.before_status !== 'string' || !fd.before_status) return false;
    if (typeof fd.after_status !== 'string' || !fd.after_status) return false;
    if (fd.before_status !== fd.after_status) return false;
    if (fd.after_hash === 'missing') return false;
    return true;
  };

  const isHealableWeakMainTouch = (key, entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (!key.startsWith('main_touch::') && entry.source !== 'main_checkout_audit') return false;
    if (entry.status !== 'warning') return false;
    if (typeof entry.repo !== 'string' || !entry.repo.trim()) return false;
    if (entry.head_changed || entry.stash_changed) return false;
    if (entry.truncated === true) return false;
    const diffs = Array.isArray(entry.file_diffs) ? entry.file_diffs : [];
    if (!diffs.length) return false;
    if (Number.isFinite(entry.count) && entry.count > diffs.length) return false;
    return diffs.every(isWeakOnlyFileDiff);
  };

  const pickBoundaryIso = (values, pickMax) => {
    let bestIso = null;
    let bestMs = pickMax ? -Infinity : Infinity;
    for (const v of values) {
      if (typeof v !== 'string' || !v) continue;
      const ms = Date.parse(v);
      if (!Number.isFinite(ms) || ms <= 0) continue;
      if (pickMax ? (ms >= bestMs) : (ms <= bestMs)) {
        bestMs = ms;
        bestIso = v;
      }
    }
    return bestIso;
  };

  const mergeWeakFileIntoInfoMap = (entriesMap, {
    repo,
    fileDiff,
    sessionId = null,
    intentId = null,
    jobId = null,
    entryAt = null,
    nowMs = Date.now(),
  }) => {
    const rel = typeof fileDiff === 'string'
      ? fileDiff.trim()
      : (typeof fileDiff?.path === 'string' ? fileDiff.path.trim() : '');
    if (!repo || !rel) return null;
    const key = mainTouchInfoKey(repo, rel);
    const nowIso = new Date(nowMs).toISOString();
    const incomingAt = (typeof entryAt === 'string' && Number.isFinite(Date.parse(entryAt)) && Date.parse(entryAt) > 0)
      ? entryAt
      : nowIso;
    const incomingMs = Date.parse(incomingAt);
    const prev = entriesMap[key];
    const prevUpdatedMs = Date.parse(prev?.updatedAt || 0);
    const prevFresh = Boolean(prev && (!Number.isFinite(prevUpdatedMs) || prevUpdatedMs <= 0 || (nowMs - prevUpdatedMs) <= MAIN_TOUCH_TTL_MS));
    const occurrences = prevFresh ? ((Number.isInteger(prev.occurrences) ? prev.occurrences : 1) + 1) : 1;
    const firstSeenAt = pickBoundaryIso(
      prevFresh ? [prev.firstSeenAt, prev.updatedAt, incomingAt] : [incomingAt],
      false,
    ) || incomingAt;
    const updatedAt = pickBoundaryIso(
      prevFresh ? [prev.updatedAt, incomingAt] : [incomingAt],
      true,
    ) || incomingAt;
    const incomingIsNewer = !prevFresh || !Number.isFinite(prevUpdatedMs) || prevUpdatedMs <= 0 || incomingMs >= prevUpdatedMs;
    const normalizedDiff = typeof fileDiff === 'object'
      ? { ...fileDiff, signal: 'weak' }
      : null;
    const incomingStatus = normalizedDiff ? (normalizedDiff.after_status ?? normalizedDiff.before_status ?? null) : null;
    const msg = shortReasonText('info', 'main_checkout_dirty_content_changed', [rel], '', 1) +
      (occurrences > 1 ? `（累计 ${occurrences} 次）` : '');
    const record = {
      key,
      source: 'main_checkout_audit',
      signal: 'weak',
      sessionId: (incomingIsNewer ? (sessionId || (prevFresh ? prev.sessionId : null)) : ((prevFresh ? prev.sessionId : null) || sessionId)) || null,
      intent_id: (incomingIsNewer ? (intentId || (prevFresh ? prev.intent_id : null)) : ((prevFresh ? prev.intent_id : null) || intentId)) || null,
      repo: normPath(repo),
      branch: null,
      base_branch: null,
      status: 'info',
      reason: 'main_checkout_dirty_content_changed',
      message: msg,
      file: rel,
      files: [rel],
      count: occurrences,
      occurrences,
      slot_id: null,
      job_id: (incomingIsNewer ? (jobId || (prevFresh ? prev.job_id : null)) : ((prevFresh ? prev.job_id : null) || jobId)) || null,
      last_job_id: (incomingIsNewer ? (jobId || (prevFresh ? (prev.last_job_id || prev.job_id) : null)) : ((prevFresh ? (prev.last_job_id || prev.job_id) : null) || jobId)) || null,
      file_status: incomingIsNewer ? (incomingStatus ?? (prevFresh ? prev.file_status ?? null : null)) : ((prevFresh ? prev.file_status ?? null : null) ?? incomingStatus),
      before_hash: incomingIsNewer
        ? (normalizedDiff ? (normalizedDiff.before_hash ?? null) : (prevFresh ? prev.before_hash ?? null : null))
        : (prevFresh ? prev.before_hash ?? null : (normalizedDiff ? (normalizedDiff.before_hash ?? null) : null)),
      after_hash: incomingIsNewer
        ? (normalizedDiff ? (normalizedDiff.after_hash ?? null) : (prevFresh ? prev.after_hash ?? null : null))
        : (prevFresh ? prev.after_hash ?? null : (normalizedDiff ? (normalizedDiff.after_hash ?? null) : null)),
      file_diffs: incomingIsNewer
        ? (normalizedDiff ? [normalizedDiff] : (prevFresh && Array.isArray(prev.file_diffs) ? prev.file_diffs : []))
        : (prevFresh && Array.isArray(prev.file_diffs) && prev.file_diffs.length ? prev.file_diffs : (normalizedDiff ? [normalizedDiff] : [])),
      firstSeenAt,
      updatedAt,
    };
    delete entriesMap[key];
    entriesMap[key] = record;
    return record;
  };

  const pruneMainTouchEntries = (entriesMap, nowMs = Date.now()) => {
    let changed = false;
    const keys = Object.keys(entriesMap);
    const toHeal = [];
    // 1) 先清理超过 24h TTL 的条目（含 main_checkout_audit 与 persist_into_worktree），并收集可自愈的纯弱信号历史 warning（如 0.9.261 遗留或旧闭包写入）。
    for (let idx = 0; idx < keys.length; idx++) {
      const key = keys[idx];
      const entry = entriesMap[key];
      if (isPersistWorktreeEntry(key, entry)) {
        const ts = Date.parse(entry?.updatedAt || 0);
        if (Number.isFinite(ts) && ts > 0 && (nowMs - ts) > PERSIST_WORKTREE_TTL_MS) {
          delete entriesMap[key];
          changed = true;
        }
        continue;
      }
      if (!key.startsWith('main_touch::') && !key.startsWith('main_touch_info::') && entry?.source !== 'main_checkout_audit') continue;
      const ts = Date.parse(entry?.updatedAt || 0);
      if (Number.isFinite(ts) && ts > 0 && (nowMs - ts) > MAIN_TOUCH_TTL_MS) {
        delete entriesMap[key];
        changed = true;
        continue;
      }
      if (isHealableWeakMainTouch(key, entry)) {
        toHeal.push({ key, entry, ts: Number.isFinite(ts) ? ts : 0, idx });
      }
    }
    // 2) 将纯弱信号 warning 按时间顺序并入对应 main_touch_info::<repo>::<file> 并删除原 warning。
    if (toHeal.length) {
      toHeal.sort((a, b) => (a.ts - b.ts) || (a.idx - b.idx));
      for (const { key, entry } of toHeal) {
        delete entriesMap[key];
        for (const fd of entry.file_diffs) {
          mergeWeakFileIntoInfoMap(entriesMap, {
            repo: entry.repo,
            fileDiff: fd,
            sessionId: entry.sessionId || null,
            intentId: entry.intent_id || null,
            jobId: entry.job_id || null,
            entryAt: entry.updatedAt || null,
            nowMs,
          });
        }
        changed = true;
      }
    }
    // 3) 强制 50 条总上限（warning 优先于 info，其次按最新时间与插入顺序）。
    const active = [];
    const remainingKeys = Object.keys(entriesMap);
    for (let idx = 0; idx < remainingKeys.length; idx++) {
      const key = remainingKeys[idx];
      const entry = entriesMap[key];
      if (!key.startsWith('main_touch::') && !key.startsWith('main_touch_info::') && entry?.source !== 'main_checkout_audit') continue;
      const ts = Date.parse(entry?.updatedAt || 0);
      const rank = entry?.status === 'info' ? 0 : 1;
      active.push({ key, rank, ts: Number.isFinite(ts) ? ts : 0, idx });
    }
    if (active.length > MAIN_TOUCH_MAX_ENTRIES) {
      active.sort((a, b) => (b.rank - a.rank) || (b.ts - a.ts) || (b.idx - a.idx));
      for (const drop of active.slice(MAIN_TOUCH_MAX_ENTRIES)) {
        delete entriesMap[drop.key];
        changed = true;
      }
    }
    return changed;
  };

  const recordMainCheckoutTouched = (sessionId, jobId, intentId, touchedList = [], message = '') => {
    if (!jobId || !Array.isArray(touchedList) || !touchedList.length) return [];
    const data = read();
    const written = [];
    const now = new Date().toISOString();
    for (const item of touchedList) {
      if (!item?.repo) continue;
      const key = mainTouchKey(item.repo, jobId);
      const rawDiffs = Array.isArray(item.files) ? item.files : [];
      const allFiles = rawDiffs
        .map((f) => (typeof f === 'string' ? f : f?.path))
        .filter((p) => typeof p === 'string' && p.trim());
      const files = allFiles.slice(0, MAIN_TOUCH_MAX_FILES);
      const fileDiffs = rawDiffs.slice(0, MAIN_TOUCH_MAX_FILES);
      const extraParts = [];
      if (item.head_changed) extraParts.push(`HEAD ${String(item.head_before || '无').slice(0, 8)}→${String(item.head_after || '无').slice(0, 8)}`);
      if (item.stash_changed) extraParts.push(`stash ${item.stash_before ?? 0}→${item.stash_after ?? 0}`);
      const defaultMsg = shortReasonText('warning', 'main_checkout_touched', files, '', allFiles.length) +
        (extraParts.length ? `（${extraParts.join('，')}）` : '');
      const record = {
        key,
        source: 'main_checkout_audit',
        sessionId: sessionId || null,
        intent_id: intentId || null,
        repo: normPath(item.repo),
        branch: null,
        base_branch: null,
        status: 'warning',
        reason: 'main_checkout_touched',
        message: message || defaultMsg,
        files,
        count: allFiles.length,
        slot_id: null,
        job_id: jobId,
        head_changed: Boolean(item.head_changed),
        head_before: item.head_before ?? null,
        head_after: item.head_after ?? null,
        stash_changed: Boolean(item.stash_changed),
        stash_before: item.stash_before ?? 0,
        stash_after: item.stash_after ?? 0,
        file_diffs: fileDiffs,
        ...(allFiles.length > MAIN_TOUCH_MAX_FILES ? { truncated: true } : {}),
        updatedAt: now,
      };
      // 重新插入保证最新记录位于对象尾部，配合 pruneMainTouchEntries 同毫秒序淘汰旧记录。
      delete data.entries[key];
      data.entries[key] = record;
      written.push(record);
    }
    const pruned = pruneMainTouchEntries(data.entries);
    if (written.length || pruned) write(data);
    return written;
  };

  const recordMainCheckoutInfo = (sessionId, jobId, intentId, weakList = []) => {
    if (!Array.isArray(weakList) || !weakList.length) return [];
    const data = read();
    const written = [];
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    for (const item of weakList) {
      if (!item?.repo) continue;
      const rawDiffs = Array.isArray(item.files) ? item.files : [];
      for (const f of rawDiffs) {
        const record = mergeWeakFileIntoInfoMap(data.entries, {
          repo: item.repo,
          fileDiff: f,
          sessionId,
          intentId,
          jobId,
          entryAt: now,
          nowMs,
        });
        if (record) written.push(record);
      }
    }
    const pruned = pruneMainTouchEntries(data.entries, nowMs);
    if (written.length || pruned) write(data);
    return written;
  };

  const NON_RETRYABLE_CONVERSATION_REASONS = new Set([
    'worktree_dirty',
    'unexpected_deletions',
    'junction_restore_failed',
  ]);

  const NON_RETRYABLE_INTENT_REASONS = new Set([
    'auto_resolve_exhausted',
    'auto_resolve_credential_blocked',
    'auto_resolve_contradictory_intents',
    'auto_resolve_contradictory_jobs',
    'user_required',
    'unverified_commits',
    'unattributed_commits',
    'audit_failed',
    'unexpected_deletions',
  ]);

  const sameMergeHealthRecord = (prev, next) => Boolean(
    prev &&
    prev.key === next.key &&
    prev.source === next.source &&
    prev.sessionId === next.sessionId &&
    (prev.intent_id ?? null) === (next.intent_id ?? null) &&
    prev.repo === next.repo &&
    (prev.branch ?? null) === (next.branch ?? null) &&
    (prev.base_branch ?? null) === (next.base_branch ?? null) &&
    prev.status === next.status &&
    prev.reason === next.reason &&
    prev.message === next.message &&
    prev.count === next.count &&
    (prev.slot_id ?? null) === (next.slot_id ?? null) &&
    (prev.job_id ?? null) === (next.job_id ?? null) &&
    (prev.auto_resolve_attempt ?? null) === (next.auto_resolve_attempt ?? null) &&
    (prev.auto_resolve_job_id ?? null) === (next.auto_resolve_job_id ?? null) &&
    JSON.stringify(prev.files ?? []) === JSON.stringify(next.files ?? []),
  );

  const recordConversationMerge = (sessionId, entry, result, message = '') => {
    if (!sessionId || !entry?.repo || !result) return null;
    const status = result.status;
    if (!['blocked', 'conflict', 'error'].includes(status)) return null;
    const data = read();
    const key = convKey(sessionId, entry.repo);
    const files = Array.isArray(result.files) ? result.files.filter((f) => typeof f === 'string') : [];
    const reason = result.reason || (status === 'conflict' ? 'conflict' : status === 'error' ? 'merge_error' : 'blocked');
    const record = {
      key,
      source: 'conversation_merge',
      sessionId,
      repo: normPath(entry.repo),
      branch: entry.branch ?? null,
      base_branch: entry.base_branch ?? null,
      status,
      reason,
      message: message || result.message || shortReasonText(status, reason, files, ''),
      files,
      count: Number.isFinite(result.count) ? result.count : files.length,
      slot_id: null,
      job_id: null,
      ...(Number.isInteger(result.auto_resolve_attempt) ? { auto_resolve_attempt: result.auto_resolve_attempt } : {}),
      ...(typeof result.auto_resolve_job_id === 'string' && result.auto_resolve_job_id ? { auto_resolve_job_id: result.auto_resolve_job_id } : {}),
      updatedAt: new Date().toISOString(),
    };
    const prev = data.entries[key];
    if (sameMergeHealthRecord(prev, record)) return prev;
    data.entries[key] = record;
    write(data);
    return record;
  };

  const clearConversationMerge = (sessionId, repo, predecessors = []) => {
    if (!repo) return false;
    const data = read();
    const ids = [sessionId, ...predecessors].filter(Boolean);
    let changed = false;
    for (const id of ids) {
      const key = convKey(id, repo);
      if (Object.hasOwn(data.entries, key)) {
        delete data.entries[key];
        changed = true;
      }
    }
    if (changed) write(data);
    return changed;
  };

  const recordIntentMerge = (sessionId, entry, intentId, intentBranch, result, message = '') => {
    if (!sessionId || !entry?.repo || !intentId || !result) return null;
    const status = result.status;
    if (!['blocked', 'conflict', 'error'].includes(status)) return null;
    const data = read();
    const key = intentKey(sessionId, entry.repo, intentId);
    const files = Array.isArray(result.files) ? result.files.filter((f) => typeof f === 'string') : [];
    const reason = result.reason || (status === 'conflict' ? 'conflict' : status === 'error' ? 'merge_error' : 'blocked');
    const record = {
      key,
      source: 'intent_merge',
      sessionId,
      intent_id: intentId,
      repo: normPath(entry.repo),
      branch: intentBranch ?? null,
      base_branch: entry.base_branch ?? null,
      status,
      reason,
      message: message || result.message || shortReasonText(status, reason, files, ''),
      files,
      count: Number.isFinite(result.count) ? result.count : files.length,
      slot_id: null,
      job_id: null,
      ...(Number.isInteger(result.auto_resolve_attempt) ? { auto_resolve_attempt: result.auto_resolve_attempt } : {}),
      ...(typeof result.auto_resolve_job_id === 'string' && result.auto_resolve_job_id ? { auto_resolve_job_id: result.auto_resolve_job_id } : {}),
      updatedAt: new Date().toISOString(),
    };
    const prev = data.entries[key];
    if (sameMergeHealthRecord(prev, record)) return prev;
    data.entries[key] = record;
    write(data);
    return record;
  };

  const clearIntentMerge = (sessionId, repo, intentId, predecessors = []) => {
    if (!repo || !intentId) return false;
    const data = read();
    const ids = [sessionId, ...predecessors].filter(Boolean);
    let changed = false;
    for (const id of ids) {
      const key = intentKey(id, repo, intentId);
      if (Object.hasOwn(data.entries, key)) {
        delete data.entries[key];
        changed = true;
      }
    }
    if (changed) write(data);
    return changed;
  };

  const slotHealthStatus = (slotStatus) => {
    if (slotStatus === 'retained') return 'retained';
    if (slotStatus === 'conflict') return 'conflict';
    if (slotStatus === 'merge_blocked') return 'blocked';
    if (slotStatus === 'merge_error') return 'error';
    return null;
  };

  const syncJobSlot = (slot, sessionId = null) => {
    if (!slot?.repo || !slot?.slot_id) return null;
    const data = read();
    const key = slotKey(slot.repo, slot.slot_id);
    const mapped = slotHealthStatus(slot.status);
    if (!mapped) {
      if (Object.hasOwn(data.entries, key)) {
        delete data.entries[key];
        write(data);
      }
      return null;
    }
    const rawFiles = Array.isArray(slot.conflict_files) && slot.conflict_files.length
      ? slot.conflict_files
      : (Array.isArray(slot.retained_detail?.files) ? slot.retained_detail.files : []);
    const files = rawFiles.filter((f) => typeof f === 'string');
    const reason = slot.retained_reason || (mapped === 'conflict' ? 'conflict' : slot.status);
    const detail = typeof slot.retained_detail === 'string'
      ? slot.retained_detail.trim()
      : (typeof slot.retained_detail?.message === 'string' ? slot.retained_detail.message.trim() : '');
    const rawCount = slot.retained_detail && typeof slot.retained_detail === 'object'
      ? Number(slot.retained_detail.count)
      : NaN;
    const count = Number.isFinite(rawCount) && rawCount > files.length ? rawCount : files.length;
    const record = {
      key,
      source: 'job_slot',
      sessionId: sessionId || slot.session_owner || null,
      intent_id: slot.intent_id || null,
      repo: normPath(slot.repo),
      branch: slot.intent_branch || slot.conv_branch || slot.branch || null,
      base_branch: null,
      status: mapped,
      reason,
      message: detail || shortReasonText(mapped, reason, files, '', count),
      files,
      count,
      slot_id: slot.slot_id,
      job_id: slot.job_id || null,
      updatedAt: slot.updated_at || new Date().toISOString(),
    };
    const prev = data.entries[key];
    if (sameMergeHealthRecord(prev, record)) return prev;
    data.entries[key] = record;
    write(data);
    return record;
  };

  const clearJobSlot = (repo, slotId) => {
    if (!repo || !slotId) return false;
    const data = read();
    const key = slotKey(repo, slotId);
    if (!Object.hasOwn(data.entries, key)) return false;
    delete data.entries[key];
    write(data);
    return true;
  };

  const syncFromJobWorktrees = (slots = [], resolveSession = () => null) => {
    const data = read();
    const activeSlotKeys = new Set();
    let changed = false;
    for (const slot of slots) {
      if (!slot?.repo || !slot?.slot_id) continue;
      const key = slotKey(slot.repo, slot.slot_id);
      const mapped = slotHealthStatus(slot.status);
      if (!mapped) continue;
      activeSlotKeys.add(key);
      const rawFiles = Array.isArray(slot.conflict_files) && slot.conflict_files.length
      ? slot.conflict_files
      : (Array.isArray(slot.retained_detail?.files) ? slot.retained_detail.files : []);
    const files = rawFiles.filter((f) => typeof f === 'string');
      const reason = slot.retained_reason || (mapped === 'conflict' ? 'conflict' : slot.status);
      const detail = typeof slot.retained_detail === 'string'
        ? slot.retained_detail.trim()
        : (typeof slot.retained_detail?.message === 'string' ? slot.retained_detail.message.trim() : '');
      const rawCount = slot.retained_detail && typeof slot.retained_detail === 'object'
        ? Number(slot.retained_detail.count)
        : NaN;
      const count = Number.isFinite(rawCount) && rawCount > files.length ? rawCount : files.length;
      const next = {
        key,
        source: 'job_slot',
        sessionId: resolveSession(slot) || slot.session_owner || null,
        intent_id: slot.intent_id || null,
        repo: normPath(slot.repo),
        branch: slot.intent_branch || slot.conv_branch || slot.branch || null,
        base_branch: null,
        status: mapped,
        reason,
        message: detail || shortReasonText(mapped, reason, files, '', count),
        files,
        count,
        slot_id: slot.slot_id,
        job_id: slot.job_id || null,
        updatedAt: slot.updated_at || new Date().toISOString(),
      };
      const prev = data.entries[key];
      if (!prev || prev.status !== next.status || prev.reason !== next.reason || prev.message !== next.message ||
          prev.count !== next.count || prev.sessionId !== next.sessionId || (prev.intent_id ?? null) !== next.intent_id ||
          JSON.stringify(prev.files) !== JSON.stringify(next.files)) {
        data.entries[key] = next;
        changed = true;
      }
    }
    for (const key of Object.keys(data.entries)) {
      if (key.startsWith('slot::') && !activeSlotKeys.has(key)) {
        delete data.entries[key];
        changed = true;
      }
    }
    if (pruneMainTouchEntries(data.entries)) changed = true;
    if (changed) write(data);
    return data.entries;
  };

  const retryableConversationEntries = (repos = null) => {
    const allowedRepos = Array.isArray(repos) && repos.length ? new Set(repos.map(canonPathKey)) : null;
    return Object.values(snapshot().entries).filter((entry) =>
      entry &&
      entry.source === 'conversation_merge' &&
      ['blocked', 'error'].includes(entry.status) &&
      !NON_RETRYABLE_CONVERSATION_REASONS.has(entry.reason) &&
      (!allowedRepos || allowedRepos.has(canonPathKey(entry.repo))));
  };

  const retryableIntentEntries = (repos = null) => {
    const allowedRepos = Array.isArray(repos) && repos.length ? new Set(repos.map(canonPathKey)) : null;
    return Object.values(snapshot().entries).filter((entry) =>
      entry &&
      entry.source === 'intent_merge' &&
      entry.intent_id &&
      ['blocked', 'error'].includes(entry.status) &&
      !NON_RETRYABLE_INTENT_REASONS.has(entry.reason) &&
      (!allowedRepos || allowedRepos.has(canonPathKey(entry.repo))));
  };

  const syncPersistIntoWorktree = (hits = [], { nowMs = Date.now() } = {}) => {
    const data = read();
    const nowIso = new Date(nowMs).toISOString();
    const incomingByLower = new Map();
    for (const hit of Array.isArray(hits) ? hits : []) {
      const taskName = typeof hit?.taskName === 'string' ? hit.taskName.trim() : '';
      const matchedPath = typeof hit?.matchedPath === 'string' ? hit.matchedPath.trim() : '';
      if (!taskName || !matchedPath) continue;
      const lower = taskName.toLowerCase();
      if (!incomingByLower.has(lower)) incomingByLower.set(lower, { ...hit, taskName, matchedPath });
    }

    let changed = false;
    const prevByLower = new Map();
    for (const key of Object.keys(data.entries)) {
      const entry = data.entries[key];
      if (!isPersistWorktreeEntry(key, entry)) continue;
      const rawName = typeof entry?.task_name === 'string' && entry.task_name.trim()
        ? entry.task_name.trim()
        : key.slice('persist_into_worktree::'.length).trim();
      const lower = rawName.toLowerCase();
      if (!incomingByLower.has(lower)) {
        delete data.entries[key];
        changed = true;
      } else {
        prevByLower.set(lower, { key, entry });
      }
    }

    const written = [];
    for (const [lower, hit] of incomingByLower.entries()) {
      const key = persistWorktreeKey(hit.taskName);
      const prevInfo = prevByLower.get(lower);
      const prev = prevInfo?.entry;
      const prevTs = Date.parse(prev?.updatedAt || 0);
      const prevFresh = Boolean(prev && (!Number.isFinite(prevTs) || prevTs <= 0 || (nowMs - prevTs) <= PERSIST_WORKTREE_TTL_MS));
      const notifiedSessions = prevFresh && Array.isArray(prev.notified_sessions)
        ? [...new Set(prev.notified_sessions.filter((id) => typeof id === 'string' && id.trim()))]
        : [];
      const message = typeof hit.message === 'string' && hit.message.trim()
        ? hit.message.trim()
        : `计划任务 ${hit.taskName} 的命令指向临时工作区 ${hit.matchedPath}。工作区合并清理或复用后它会失效，或把文件写回工作区挡住合并。请把脚本改成主仓库路径、输出放到仓库外。`;
      const record = {
        key,
        source: 'persist_into_worktree',
        sessionId: hit.sessionId || null,
        intent_id: hit.intent_id || null,
        repo: hit.repo ? normPath(hit.repo) : null,
        branch: null,
        base_branch: null,
        status: 'warning',
        reason: 'persist_into_worktree',
        message,
        task_name: hit.taskName,
        matched_path: hit.matchedPath,
        matched_field: hit.matchedField || null,
        files: [],
        count: 0,
        slot_id: hit.slotId || null,
        job_id: null,
        ...(notifiedSessions.length ? { notified_sessions: notifiedSessions } : {}),
        updatedAt: nowIso,
      };
      if (prevInfo && prevInfo.key !== key) {
        delete data.entries[prevInfo.key];
      }
      data.entries[key] = record;
      written.push(record);
      changed = true;
    }

    if (pruneMainTouchEntries(data.entries, nowMs)) changed = true;
    if (changed) write(data);
    return written;
  };

  const markPersistIntoWorktreeNotified = (keys = [], sessionId) => {
    if (!sessionId || !Array.isArray(keys) || !keys.length) return false;
    const data = read();
    let changed = false;
    for (const key of keys) {
      const entry = data.entries[key];
      if (!entry || !isPersistWorktreeEntry(key, entry)) continue;
      const existing = Array.isArray(entry.notified_sessions) ? entry.notified_sessions : [];
      if (!existing.includes(sessionId)) {
        entry.notified_sessions = [...existing, sessionId];
        changed = true;
      }
    }
    if (changed) write(data);
    return changed;
  };

  const readPrunedEntries = (nowMs = Date.now()) => {
    let data;
    try { data = read(); } catch { return {}; }
    if (pruneMainTouchEntries(data.entries, nowMs)) write(data);
    return data.entries;
  };

  return {
    file,
    all: (nowMs) => readPrunedEntries(nowMs),
    list: (nowMs) => Object.values(readPrunedEntries(nowMs)),
    recordConversationMerge,
    clearConversationMerge,
    recordIntentMerge,
    clearIntentMerge,
    syncJobSlot,
    clearJobSlot,
    recordMainCheckoutTouched,
    recordMainCheckoutInfo,
    syncPersistIntoWorktree,
    markPersistIntoWorktreeNotified,
    syncFromJobWorktrees,
    retryableConversationEntries,
    retryableIntentEntries,
  };
}

function projectionFields(rows, fallbackQuestions) {
  const goal = rows?.goal?.val?.current?.goal;
  const questions = rows?.userQuestions?.val;
  const active = questions?.questions?.active ?? questions?.active;
  return {
    title: typeof rows?.title?.val === 'string' ? rows.title.val : '',
    cwd: rows?.workingDirectory?.val,
    blank: rows?.sessionListMetadata?.val?.blank === true,
    lastPromptAt: Number(rows?.sessionListMetadata?.val?.lastPromptAt) || 0,
    activeQuestions: Array.isArray(active) ? active : fallbackQuestions?.() ?? [],
    goalPhase: typeof goal?.phase === 'string' ? goal.phase : null,
    goalObjective: typeof goal?.objective === 'string' ? goal.objective : null,
    blockedReason: goal?.blockedReason?.message || goal?.blockedReason?.code,
    openTurn: rows?.turnBoundary?.val?.openTurnStartSeq != null,
  };
}

export function extractWaitingState(rows, options) {
  return projectionWaitingState(projectionFields(rows), options);
}

function projectionWaitingState({ activeQuestions, goalPhase, goalObjective, blockedReason, openTurn },
  { liveRunning = false, runningJobs = 0 } = {}) {
  const hasActiveQuestion = activeQuestions.length > 0;
  const turnRunning = Boolean(liveRunning || openTurn);
  const isGoalBlocked = goalPhase === 'blocked' && !turnRunning && runningJobs === 0;

  let reason = null;
  if (hasActiveQuestion) {
    const firstBatch = activeQuestions[0];
    const firstQ = Array.isArray(firstBatch?.questions) ? firstBatch.questions[0] : null;
    const text = firstQ?.header || firstQ?.question || '等待你回答问题';
    const chars = Array.from(String(text).replace(/\s+/g, ' ').trim());
    reason = chars.length > 48 ? `${chars.slice(0, 47).join('')}…` : chars.join('');
  } else if (isGoalBlocked) {
    const msg = blockedReason || '目标阻塞，等待你处理';
    const chars = Array.from(String(msg).replace(/\s+/g, ' ').trim());
    reason = chars.length > 48 ? `${chars.slice(0, 47).join('')}…` : chars.join('');
  }

  return {
    waiting: hasActiveQuestion || isGoalBlocked,
    reason,
    goalPhase,
    goalObjective,
    turnRunning,
    hasActiveQuestion,
    isGoalBlocked,
  };
}

// 几个分支合起来领先 baseBranch 多少提交，同一提交只数一次。
export function gitRevCount(repo, baseBranch, branches, cache = new Map(), signal = undefined) {
  if (!repo || !baseBranch || !branches.length) return Promise.resolve(null);
  const key = JSON.stringify([canonPathKey(repo), baseBranch, ...branches]);
  if (cache.has(key)) return cache.get(key);
  if (!existsSync(repo)) return Promise.resolve(null);
  const p = new Promise((resolve) => {
    execFile('git', ['-c', 'core.longpaths=true', '-C', repo, 'rev-list', '--count',
      ...branches.map(branch => `refs/heads/${branch}`), `^refs/heads/${baseBranch}`, '--'],
      { timeout: 8_000, windowsHide: true, signal, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        const count = String(stdout || '').trim();
        resolve(!error && /^\d+$/.test(count) ? Number(count) : null);
      });
  });
  cache.set(key, p);
  return p;
}

// 对话、目的和任务分支常含同一批提交，按仓库合在一起去重计数；任一仓库数不出来就返回 null。
async function countUnmerged(worktrees, jobSlots, revCountFn, cache, signal) {
  const repos = new Map();
  for (const wt of worktrees) {
    if (wt.status !== 'open' || !wt.repo || !wt.branch || !wt.base_branch) continue;
    const key = canonPathKey(wt.repo);
    if (!repos.has(key)) repos.set(key, { repo: wt.repo, base: wt.base_branch, branches: new Set() });
    const { base, branches } = repos.get(key);
    if (base !== wt.base_branch) return null;
    branches.add(wt.branch);
    for (const { branch } of await listIntentBranches(wt.repo, wt.branch)) branches.add(branch);
    for (const slot of jobSlots) {
      if (slot.status !== 'idle' && slot.branch && slot.conv_branch === wt.branch && canonPathKey(slot.repo) === key) branches.add(slot.branch);
    }
  }
  let total = 0;
  for (const { repo, base, branches } of repos.values()) {
    const count = await revCountFn(repo, base, [...branches], cache, signal);
    if (count === null) return null;
    total += count;
  }
  return total;
}

function resolveDshHome({ dshHome, stateDirectory, ctx } = {}) {
  if (dshHome && existsSync(dshHome)) return dshHome;
  if (process.env.DSH_HOME && existsSync(process.env.DSH_HOME)) return process.env.DSH_HOME;
  // Standard DSH Desktop layout: <root>/data/local/dsh-codex-conductor -> <root>/data/home
  if (stateDirectory) {
    const sibling = path.resolve(stateDirectory, '..', '..', 'home');
    if (existsSync(path.join(sibling, 'storages'))) return sibling;
  }
  if (ctx?.baseDir && existsSync(path.join(ctx.baseDir, 'storages'))) return ctx.baseDir;
  return '';
}

function loadOverviewProjection(sessionId, { header, projectionCache, sessionProjections, projcacheDir, diskProjection }) {
  const readDisk = () => diskProjection ?? projectionFields(projcacheDir
    ? readJsonFile(path.join(projcacheDir, `${sessionId}.json`), null)?.record?.rows
    : null);
  if (projectionCache && header && typeof projectionCache.cachedSnapshot === 'function') {
    try {
      const snap = projectionCache.cachedSnapshot(header, [
        'title', 'goal', 'turnBoundary', 'userQuestions', 'workingDirectory', 'sessionListMetadata',
      ]);
      if (snap?.values && typeof snap.values === 'object') {
        const rows = {};
        for (const [k, v] of Object.entries(snap.values)) rows[k] = { val: v };
        return projectionFields(rows, () => readDisk().activeQuestions);
      }
    } catch {}
  }
  if (projectionCache && header && typeof projectionCache.checkpointRowsForHeader === 'function') {
    try {
      const rows = projectionCache.checkpointRowsForHeader(header, { acceptLowerFormatVersion: true });
      if (rows && typeof rows === 'object') {
        return projectionFields(rows, () => readDisk().activeQuestions);
      }
    } catch {}
  }
  if (sessionProjections && header && typeof sessionProjections.getProjectionsFromCache === 'function') {
    try {
      const snap = sessionProjections.getProjectionsFromCache(header, [
        'title', 'goal', 'turnBoundary', 'userQuestions', 'workingDirectory', 'sessionListMetadata',
      ], { acceptLowerFormatVersion: true });
      if (snap?.values && typeof snap.values === 'object') {
        const rows = {};
        for (const [k, v] of Object.entries(snap.values)) rows[k] = { val: v };
        return projectionFields(rows, () => readDisk().activeQuestions);
      }
    } catch {}
  }
  return readDisk();
}

function readHandoverLinks(stateDirectory, aliases) {
  if (aliases && typeof aliases.links === 'function') {
    try {
      const raw = aliases.links();
      if (raw && typeof raw === 'object') return raw;
    } catch {}
  }
  const file = stateDirectory ? path.join(stateDirectory, 'handover.json') : '';
  const parsed = readJsonFile(file, null);
  return parsed?.links && typeof parsed.links === 'object' ? parsed.links : {};
}

export async function buildWorkspaceOverview({
  stateDirectory = '',
  purposeStore = null,
  intentStore = null,
  mergeHealthStore = null,
  aliases = null,
  ctx = null,
  conductor = null,
  dshHome = '',
  days = null,
  activeGeminiWrites = null,
  getPendingLegacyConvs = null,
  pendingLegacyConvs = null,
  signal = undefined,
  revCountFn = gitRevCount,
  isCommitInBranchFn = undefined,
} = {}) {
  const home = resolveDshHome({ dshHome, stateDirectory, ctx });
  const projcacheDir = home ? path.join(home, 'storages', 'session_projcache', 'sessions') : '';
  const workspaceFile = home ? path.join(home, 'storages', 'workspace.json') : '';
  const projectionCache = ctx?.get?.('sessionProjectionCache') ?? null;
  const sessionProjections = ctx?.get?.('sessionProjections') ?? null;
  const agents = ctx?.get?.('agents') ?? null;
  const registry = ctx?.get?.('workspaceRegistry') ?? null;

  const wsDisk = readJsonFile(workspaceFile, {});
  const archivedSet = new Set([
    ...(Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : []),
    ...(Array.isArray(wsDisk?.global?.archivedSessionIds) ? wsDisk.global.archivedSessionIds : []),
  ]);
  const pinnedSet = new Set([
    ...(Array.isArray(registry?.pinnedSessionIds) ? registry.pinnedSessionIds : []),
    ...(Array.isArray(wsDisk?.global?.pinnedSessionIds) ? wsDisk.global.pinnedSessionIds : []),
  ]);

  const handoverLinks = readHandoverLinks(stateDirectory, aliases);
  const forwardMap = new Map(); // from -> to
  const backwardMap = new Map(); // to -> from
  for (const [to, link] of Object.entries(handoverLinks)) {
    const from = link?.from;
    if (typeof from === 'string' && from && typeof to === 'string' && to) {
      forwardMap.set(from, to);
      backwardMap.set(to, from);
    }
  }

  const latestTipOf = (sid) => {
    const seen = new Set();
    let cur = sid;
    while (forwardMap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = forwardMap.get(cur);
    }
    return cur;
  };

  const predecessorsOf = (sid) => {
    const out = [];
    const seen = new Set([sid]);
    let cur = sid;
    while (backwardMap.has(cur)) {
      const prev = backwardMap.get(cur);
      if (!prev || seen.has(prev)) break;
      seen.add(prev);
      out.push(prev);
      cur = prev;
    }
    return out;
  };

  // Load stateDir worktree metadata
  const worktrees = readWorktreeSnapshot(stateDirectory);
  const { jobSlots } = worktrees;

  const swBySession = new Map();
  const branchToSession = new Map();
  for (const [key, entry] of worktrees.sessionWorktrees) {
    const sep = key.indexOf('::');
    if (sep <= 0 || !entry || typeof entry !== 'object') continue;
    const sid = key.slice(0, sep);
    if (!swBySession.has(sid)) swBySession.set(sid, []);
    swBySession.get(sid).push(entry);
    if (entry.branch) branchToSession.set(`${canonPathKey(entry.repo)}::${entry.branch}`, sid);
  }

  const resolveSlotSession = (slot) => {
    if (slot.session_owner) return latestTipOf(slot.session_owner);
    if (slot.repo && slot.conv_branch) {
      const owner = branchToSession.get(`${canonPathKey(slot.repo)}::${slot.conv_branch}`);
      if (owner) return latestTipOf(owner);
    }
    return null;
  };

  // Sync persisted merge_health with live job-worktrees.json slots
  const healthEntries = mergeHealthStore
    ? mergeHealthStore.syncFromJobWorktrees(jobSlots, resolveSlotSession)
    : null;

  // Discover sessions: prefer live sessionQuery, supplement with projcache / purposes / worktrees
  const sessionHeaders = new Map();
  const projections = new Map();
  const sessionQuery = ctx?.get?.('sessionQuery');
  if (sessionQuery && typeof sessionQuery.listSessions === 'function') {
    try {
      const listed = await sessionQuery.listSessions(signal);
      if (Array.isArray(listed)) {
        for (const item of listed) {
          const h = item?.header;
          if (h?.id) sessionHeaders.set(h.id, h);
        }
      }
    } catch {}
  }

  // Fallback / supplement from projcache directory if sessionQuery wasn't available or returned empty
  if (sessionHeaders.size === 0 && projcacheDir && existsSync(projcacheDir)) {
    try {
      for (const name of readdirSync(projcacheDir)) {
        if (!name.endsWith('.json')) continue;
        const sid = name.slice(0, -5);
        if (!SESSION_ID_RE.test(sid)) continue;
        const fp = path.join(projcacheDir, name);
        let mtimeMs = 0;
        try { mtimeMs = statSync(fp).mtimeMs; } catch {}
        const parsed = readJsonFile(fp, null);
        const idObj = parsed?.record?.identity || {};
        const projection = projectionFields(parsed?.record?.rows);
        projections.set(sid, projection);
        sessionHeaders.set(sid, {
          id: sid,
          cwd: idObj.cwd || projection.cwd || '',
          createdAt: idObj.createdAt || mtimeMs,
          origin: parsed?.record?.rows?.subagent?.val?.identity ? 'subagent' : '',
          _mtimeMs: mtimeMs,
        });
      }
    } catch {}
  }

  // Ensure sessions with recorded purposes, intents or open worktrees are also represented
  const allPurposes = purposeStore ? purposeStore.all() : readJsonFile(stateDirectory ? path.join(stateDirectory, 'session-purposes.json') : '', {});
  for (const [sid, pEntry] of Object.entries(allPurposes || {})) {
    if (!sessionHeaders.has(sid) && SESSION_ID_RE.test(sid)) {
      sessionHeaders.set(sid, { id: sid, cwd: pEntry?.project || '', createdAt: Date.parse(pEntry?.updatedAt || 0) || 0 });
    }
  }
  intentStore ??= createIntentStore(stateDirectory);
  const allIntents = intentStore.all() ?? {};
  for (const [sid, iEntry] of Object.entries(allIntents || {})) {
    if (!sessionHeaders.has(sid) && SESSION_ID_RE.test(sid) && Array.isArray(iEntry?.intents) && iEntry.intents.length) {
      sessionHeaders.set(sid, { id: sid, cwd: '', createdAt: Date.parse(iEntry?.updatedAt || 0) || 0 });
    }
  }
  for (const [sid, entries] of swBySession) {
    if (!sessionHeaders.has(sid) && SESSION_ID_RE.test(sid)) {
      sessionHeaders.set(sid, { id: sid, cwd: entries[0]?.repo || '', createdAt: Date.parse(entries[0]?.at || 0) || 0 });
    }
  }

  const runningJobsByTip = new Map();
  const running = conductor ? await listRunnerJobs(conductor, { status: 'running' }, signal) : { jobs: [], complete: null };
  for (const job of running.jobs) {
    const owner = job.context?.owner;
    if (typeof owner === 'string' && owner) {
      const tip = latestTipOf(owner);
      runningJobsByTip.set(tip, (runningJobsByTip.get(tip) ?? 0) + 1);
    }
  }

  // Group merge_health entries by latest tip sessionId
  const healthByTip = new Map();
  const pushHealth = (sid, issue) => {
    if (!sid) return;
    const tip = latestTipOf(sid);
    if (!healthByTip.has(tip)) healthByTip.set(tip, []);
    const list = healthByTip.get(tip);
    if (!list.some((x) => x.key === issue.key)) list.push(issue);
  };
  for (const entry of Object.values(healthEntries || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const sid = entry.sessionId || (entry.repo && entry.branch ? branchToSession.get(`${canonPathKey(entry.repo)}::${entry.branch}`) : null);
    if (sid) pushHealth(sid, entry);
  }
  // If mergeHealthStore wasn't provided, still inspect live jobSlots directly
  if (!mergeHealthStore) {
    for (const slot of jobSlots) {
      const mapped = slot.status === 'retained' ? 'retained'
        : slot.status === 'conflict' ? 'conflict'
        : slot.status === 'merge_blocked' ? 'blocked'
        : slot.status === 'merge_error' ? 'error' : null;
      if (!mapped) continue;
      const sid = resolveSlotSession(slot);
      if (!sid) continue;
      const files = Array.isArray(slot.conflict_files) ? slot.conflict_files : [];
      const reason = slot.retained_reason || slot.status;
      pushHealth(sid, {
        key: `slot::${canonPathKey(slot.repo)}::${slot.slot_id}`,
        source: 'job_slot',
        sessionId: sid,
        repo: normPath(slot.repo),
        branch: slot.conv_branch || slot.branch || null,
        status: mapped,
        reason,
        message: shortReasonText(mapped, reason, files, ''),
        files,
        count: files.length,
        slot_id: slot.slot_id,
        job_id: slot.job_id || null,
        updatedAt: slot.updated_at || null,
      });
    }
  }

  const cutoffMs = Number.isFinite(days) && days > 0 ? Date.now() - days * 86_400_000 : 0;
  const gitRootCache = new Map();
  const revCache = new Map();

  // Fold handover chains: skip retired predecessors whose latest tip exists (or is archived)
  const tipIds = new Set();
  for (const [sid, header] of sessionHeaders) {
    if (header?.origin === 'subagent') continue;
    if (AUDIT_CWD_RE.test(header?.cwd || '')) continue;
    const tip = latestTipOf(sid);
    if (tip !== sid) {
      // Fold into tip if tip exists in sessionHeaders or is archived
      if (sessionHeaders.has(tip) || archivedSet.has(tip)) continue;
    }
    if (archivedSet.has(sid)) continue;
    tipIds.add(sid);
  }

  const jobsByTip = new Map();
  const tipByOwner = new Map();
  for (const id of tipIds) {
    const chain = [id, ...predecessorsOf(id)];
    if (!chain.some(owner => allIntents[owner]?.intents?.length) ||
        chain.some(owner => allIntents[owner]?.inherited_from) || latestTipOf(id) !== id) continue;
    for (const owner of chain) tipByOwner.set(owner, id);
  }
  if (new Set(tipByOwner.values()).size > 1 && conductor?.list) {
    const owners = [...tipByOwner.keys()];
    const jobs = await listSessionJobsAll(conductor, owners[0], owners.slice(1), signal, true);
    if (jobs?.every(job => tipByOwner.has(job?.context?.owner))) {
      for (const tip of tipByOwner.values()) jobsByTip.set(tip, []);
      for (const job of jobs) jobsByTip.get(tipByOwner.get(job.context.owner)).push(job);
    }
  }
  const predecessorTitles = new Map();
  const projectionFor = id => {
    const projection = loadOverviewProjection(id, {
      header: sessionHeaders.get(id), projectionCache, sessionProjections, projcacheDir, diskProjection: projections.get(id),
    });
    projections.delete(id);
    if (forwardMap.has(id)) predecessorTitles.set(id, projection.title);
    return projection;
  };
  let geminiHistory, workspaceSnapshot;
  const conversations = [];
  for (const sid of tipIds) {
    const header = sessionHeaders.get(sid) || { id: sid };
    const preds = predecessorsOf(sid);
    const chain = [sid, ...preds];
    const projection = projectionFor(sid);

    const liveAgent = agents?.get?.(sid);
    const liveRunning = liveAgent?.status === 'running';
    const runningJobs = runningJobsByTip.get(sid) ?? (running.complete === false ? null : 0);

    const wtList = chain.flatMap(cid => swBySession.get(cid) ?? []);

    // Determine blank / empty session filtering
    const isBlank = projection.blank;
    const recordedPurpose = (() => {
      for (const cid of chain) {
        const p = allPurposes?.[cid];
        if (p && typeof p.purpose === 'string' && p.purpose.trim()) return { ...p, fromSessionId: cid };
      }
      return null;
    })();
    const recordedIntentsEntry = (() => {
      for (const cid of chain) {
        const entry = allIntents?.[cid];
        if (entry && Array.isArray(entry.intents) && entry.intents.length > 0) return entry;
      }
      return null;
    })();
    const hasOpenWt = wtList.some((w) => w.status === 'open');
    const issues = [...(healthByTip.get(sid) ?? [])];
    const hasActionableIssues = issues.some((i) => i.status !== 'info' && i.status !== 'ok');
    if (isBlank && !recordedPurpose && !recordedIntentsEntry && !hasOpenWt && !runningJobs && !liveRunning && !hasActionableIssues) {
      continue;
    }

    // Updated timestamp
    const lastPromptAt = projection.lastPromptAt;
    const purposeAt = Date.parse(recordedPurpose?.updatedAt || 0) || 0;
    const intentsAt = Date.parse(recordedIntentsEntry?.updatedAt || 0) || 0;
    const headerAt = Number(header.createdAt) || Number(header._mtimeMs) || 0;
    const updatedAt = Math.max(lastPromptAt, purposeAt, intentsAt, headerAt);
    if (cutoffMs && updatedAt > 0 && updatedAt < cutoffMs && !runningJobs && !liveRunning && !hasOpenWt && !hasActionableIssues) {
      continue;
    }

    // Unmerged commit count + backfill pre-existing blocked last_merge on open worktrees
    const unmergedCommits = await countUnmerged(wtList, jobSlots, revCountFn, revCache, signal);
    for (const wt of wtList) {
      if (wt.status !== 'open' || !wt.repo || !wt.branch || !wt.base_branch) continue;
      const lm = wt.last_merge;
      if (lm && ['blocked', 'conflict', 'error'].includes(lm.status) &&
          (lm.status === 'conflict' || await revCountFn(wt.repo, wt.base_branch, [wt.branch], revCache, signal) !== 0)) {
        const key = `conv::${sid}::${canonPathKey(wt.repo)}`;
        const already = issues.some((i) => i.source === 'conversation_merge' && canonPathKey(i.repo) === canonPathKey(wt.repo));
        if (!already) {
          const files = Array.isArray(lm.files) ? lm.files : [];
          const reason = lm.reason || lm.status;
          issues.push({
            key,
            source: 'conversation_merge',
            sessionId: sid,
            repo: normPath(wt.repo),
            branch: wt.branch,
            base_branch: wt.base_branch,
            status: lm.status,
            reason,
            message: shortReasonText(lm.status, reason, files, lm.message),
            files,
            count: Number.isFinite(lm.count) ? lm.count : files.length,
            slot_id: null,
            job_id: null,
            updatedAt: lm.at || null,
          });
        }
      }
    }

    // Waiting / running / done / handed_over / idle
    const waitInfo = projectionWaitingState(projection, { liveRunning, runningJobs });
    const isOrphanHandedOver = forwardMap.has(sid);
    let status = 'idle';
    if (waitInfo.waiting) status = 'waiting';
    else if (runningJobs > 0 || waitInfo.turnRunning) status = 'running';
    else if (waitInfo.goalPhase === 'complete') status = 'done';
    else if (isOrphanHandedOver) status = 'handed_over';

    // Purpose priority: 1) codex_purpose, 2) DSH Goal objective, 3) title without [交接←...] prefix
    const rawTitle = projection.title;
    let purpose = '';
    let purposeSource = 'fallback';
    if (recordedPurpose?.purpose) {
      purpose = recordedPurpose.purpose;
      purposeSource = 'codex_purpose';
    } else if (waitInfo.goalObjective) {
      const summarized = summarizeGoalObjective(waitInfo.goalObjective);
      if (summarized) {
        purpose = summarized;
        purposeSource = 'goal';
      }
    }
    if (!purpose) {
      const cleanTitle = stripHandoverPrefix(rawTitle);
      if (cleanTitle) {
        purpose = cleanTitle;
        purposeSource = 'title';
      } else {
        for (const pid of preds) {
          const pTitle = stripHandoverPrefix(predecessorTitles.get(pid) ?? projectionFor(pid).title);
          if (pTitle) {
            purpose = pTitle;
            purposeSource = 'title';
            break;
          }
        }
      }
    }
    if (!purpose) purpose = '未命名对话';

    // Project grouping: git root (from worktree repo, recorded project, or cwd) else cwd
    const rawCwd = normPath(projection.cwd || header.cwd || recordedPurpose?.project || '');
    const openWtRepo = wtList.find((w) => w.repo)?.repo;
    let project = '';
    let isGit = false;
    if (openWtRepo) {
      project = normPath(openWtRepo);
      isGit = true;
    } else if (rawCwd) {
      const g = findGitRoot(rawCwd, gitRootCache);
      project = g.project;
      isGit = g.isGit;
    } else if (recordedPurpose?.project) {
      const g = findGitRoot(recordedPurpose.project, gitRootCache);
      project = g.project;
      isGit = g.isGit;
    }

    // Aggregate merge_health (info 级弱信号保留在 issues 供总览详情展示，但不抬升 status 也不触发告警/attention)
    issues.sort((a, b) => (HEALTH_SEVERITY[b.status] ?? 0) - (HEALTH_SEVERITY[a.status] ?? 0));
    const actionableIssues = issues.filter((i) => i.status !== 'info' && i.status !== 'ok');
    const primaryIssue = actionableIssues[0] ?? null;
    const allFiles = [...new Set(actionableIssues.flatMap((i) => Array.isArray(i.files) ? i.files : []))];
    const mappedIssues = issues.map((i) => ({
      source: i.source,
      repo: i.repo,
      status: i.status,
      reason: i.reason ?? null,
      message: i.message || shortReasonText(i.status, i.reason, i.files, ''),
      files: Array.isArray(i.files) ? i.files : [],
      ...(i.intent_id ? { intent_id: i.intent_id } : {}),
      ...(i.slot_id ? { slot_id: i.slot_id } : {}),
      ...(i.job_id ? { job_id: i.job_id } : {}),
      ...(i.task_name ? { task_name: i.task_name } : {}),
      ...(i.matched_path ? { matched_path: i.matched_path } : {}),
      ...(Number.isInteger(i.occurrences) ? { occurrences: i.occurrences } : {}),
      ...(i.updatedAt ? { updatedAt: i.updatedAt } : {}),
    }));
    const mergeHealth = primaryIssue
      ? {
          status: primaryIssue.status,
          reason: primaryIssue.reason ?? null,
          message: primaryIssue.message || shortReasonText(primaryIssue.status, primaryIssue.reason, allFiles, ''),
          files: allFiles,
          issues: mappedIssues,
        }
      : { status: 'ok', reason: null, message: null, files: [], issues: mappedIssues };

    const rawParentId = recordedPurpose?.parentId ?? header.parentId ?? null;
    const resolvedParentId = rawParentId ? latestTipOf(rawParentId) : null;
    const parentId = resolvedParentId && resolvedParentId !== sid ? resolvedParentId : null;

    let runnerComplete = running.complete;
    let intentsSummary = [];
    if (recordedIntentsEntry) {
      try {
        const sessionPendingLegacyConvs = typeof getPendingLegacyConvs === 'function'
          ? getPendingLegacyConvs(sid)
          : (Array.isArray(pendingLegacyConvs) ? pendingLegacyConvs : null);
        const snapshot = await buildSessionIntents({
          sessionId: sid,
          stateDirectory,
          intentStore,
          intentSnapshot: allIntents,
          workspaceSnapshot: workspaceSnapshot ??= readIntentWorkspace(stateDirectory, { worktrees, healthEntries }),
          activeQuestions: projection.activeQuestions,
          aliases: { predecessors: predecessorsOf },
          jobs: jobsByTip.get(sid),
          geminiHistory: geminiHistory ??= indexGeminiHistory(stateDirectory),
          ctx,
          conductor,
          dshHome: home,
          ...(Array.isArray(activeGeminiWrites) ? { activeGeminiWrites } : {}),
          ...(Array.isArray(sessionPendingLegacyConvs) ? { pendingLegacyConvs: sessionPendingLegacyConvs } : {}),
          signal,
          ...(isCommitInBranchFn ? { isCommitInBranchFn } : {}),
        });
        if (snapshot.runner_complete === false) runnerComplete = false;
        intentsSummary = snapshot.intents.map(({ id, tag, state, state_label, updated_at, reason, warnings }) => ({
          id,
          tag,
          state,
          state_label,
          updated_at,
          ...(reason ? { reason } : {}),
          ...(Array.isArray(warnings) && warnings.length ? { warnings } : {}),
        }));
      } catch {
        signal?.throwIfAborted();
      }
    }

    if (runnerComplete === false && (status === 'idle' || status === 'done')) status = 'unknown';
    conversations.push({
      session_id: sid,
      purpose,
      purpose_source: purposeSource,
      title: rawTitle || purpose,
      status,
      ...(status === 'unknown' ? { status_label: INTENT_STATE_LABELS.unknown } : {}),
      runner_complete: runnerComplete,
      running_jobs: running.complete ? runningJobs : null,
      turn_running: waitInfo.turnRunning,
      waiting_reason: waitInfo.waiting ? waitInfo.reason : null,
      goal_phase: waitInfo.goalPhase,
      unmerged_commits: unmergedCommits,
      merge_health: mergeHealth,
      intents: intentsSummary,
      parentId: parentId || null,
      predecessors: preds,
      project: project || '(未分组)',
      project_name: projectDisplayName(project),
      is_git: isGit,
      cwd: rawCwd || null,
      updated_at: updatedAt,
      pinned: pinnedSet.has(sid),
    });
  }

  // Group by project (case-insensitive on Windows)
  const projectMap = new Map();
  for (const conv of conversations) {
    const key = conv.project === '(未分组)' ? '(未分组)' : canonPathKey(conv.project);
    if (!projectMap.has(key)) {
      projectMap.set(key, {
        project: conv.project,
        name: conv.project_name,
        is_git: conv.is_git,
        conversations: [],
      });
    }
    const group = projectMap.get(key);
    if (conv.is_git) group.is_git = true;
    group.conversations.push(conv);
  }

  const statusRank = { waiting: 0, running: 1, unknown: 2, idle: 3, done: 4, handed_over: 5 };
  const compareConv = (a, b) => {
    const ha = HEALTH_SEVERITY[a.merge_health.status] ?? 0;
    const hb = HEALTH_SEVERITY[b.merge_health.status] ?? 0;
    if (ha !== hb) return hb - ha;
    const sa = statusRank[a.status] ?? 9;
    const sb = statusRank[b.status] ?? 9;
    if (sa !== sb) return sa - sb;
    return (b.updated_at - a.updated_at) || a.session_id.localeCompare(b.session_id);
  };

  const projects = [...projectMap.values()].map((group) => {
    group.conversations.sort(compareConv);
    let intentsCount = 0;
    let readyToMerge = 0;
    let blocked = 0;
    let waitingUser = 0;
    for (const conv of group.conversations) {
      let convHasWaitingIntent = false;
      for (const item of conv.intents ?? []) {
        intentsCount += 1;
        if (item.state === 'ready_to_merge') readyToMerge += 1;
        else if (item.state === 'blocked') blocked += 1;
        else if (item.state === 'waiting_user') {
          waitingUser += 1;
          convHasWaitingIntent = true;
        }
      }
      if (!convHasWaitingIntent && (conv.status === 'waiting' || (typeof conv.waiting_reason === 'string' && conv.waiting_reason.trim()))) {
        waitingUser += 1;
      }
    }
    return {
      ...group,
      summary: {
        conversations: group.conversations.length,
        intents: intentsCount,
        ready_to_merge: readyToMerge,
        blocked,
        waiting_user: waitingUser,
      },
    };
  }).sort((a, b) => {
    if (a.project === '(未分组)') return 1;
    if (b.project === '(未分组)') return -1;
    const aHot = (a.summary.waiting_user > 0 || a.summary.blocked > 0 || a.summary.ready_to_merge > 0 ||
      a.conversations.some((c) => c.status === 'waiting' || c.status === 'running' || c.merge_health.status !== 'ok')) ? 0 : 1;
    const bHot = (b.summary.waiting_user > 0 || b.summary.blocked > 0 || b.summary.ready_to_merge > 0 ||
      b.conversations.some((c) => c.status === 'waiting' || c.status === 'running' || c.merge_health.status !== 'ok')) ? 0 : 1;
    if (aHot !== bHot) return aHot - bHot;
    const aMax = a.conversations[0]?.updated_at ?? 0;
    const bMax = b.conversations[0]?.updated_at ?? 0;
    return (bMax - aMax) || a.name.localeCompare(b.name);
  });

  // Top-level "需你处理" attention list: waiting OR merge_health !== 'ok'
  const attention = conversations
    .filter((c) => c.status === 'waiting' || c.merge_health.status !== 'ok')
    .sort((a, b) => {
      const sa = (a.status === 'waiting' ? 5 : 0) + (HEALTH_SEVERITY[a.merge_health.status] ?? 0);
      const sb = (b.status === 'waiting' ? 5 : 0) + (HEALTH_SEVERITY[b.merge_health.status] ?? 0);
      if (sa !== sb) return sb - sa;
      return (b.updated_at - a.updated_at) || a.session_id.localeCompare(b.session_id);
    })
    .map((c) => {
      const isWaiting = c.status === 'waiting';
      const isUnhealthy = c.merge_health.status !== 'ok';
      const reasons = [];
      if (isWaiting) reasons.push(c.waiting_reason || '等你回复');
      if (isUnhealthy) reasons.push(c.merge_health.message || c.merge_health.reason || c.merge_health.status);
      return {
        session_id: c.session_id,
        project: c.project,
        project_name: c.project_name,
        purpose: c.purpose,
        status: c.status,
        attention_kind: isWaiting && isUnhealthy ? 'both' : isWaiting ? 'waiting' : 'merge_health',
        reason: reasons.join('；'),
        merge_health: c.merge_health,
        unmerged_commits: c.unmerged_commits,
        running_jobs: c.running_jobs,
        updated_at: c.updated_at,
      };
    });

  return {
    generated_at: new Date().toISOString(),
    waiting_criteria: WAITING_CRITERIA,
    attention,
    projects,
  };
}

export function scoreFuzzyMatch(query, purpose = '', title = '') {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return 0;
  const p = String(purpose ?? '').trim().toLowerCase();
  const t = String(title ?? '').trim().toLowerCase();
  const qLen = Array.from(q).length;
  const scoreField = (text, bonus) => {
    if (!text) return 0;
    if (text === q) return 1000 + bonus;
    const tLen = Math.max(1, Array.from(text).length);
    const tightness = Math.round((qLen / tLen) * 40);
    const idx = text.indexOf(q);
    if (idx === 0) return 800 + bonus + tightness;
    if (idx > 0) return 600 + bonus - Math.min(idx, 80) + tightness;
    const tokens = q.split(/[\s,，、/\\|_-]+/).filter(Boolean);
    if (tokens.length > 1 && tokens.every((tok) => text.includes(tok))) {
      return 450 + bonus;
    }
    const qChars = Array.from(q.replace(/\s+/g, ''));
    if (qChars.length > 0) {
      let qi = 0;
      let firstPos = -1;
      let lastPos = -1;
      const tChars = Array.from(text);
      for (let ti = 0; ti < tChars.length && qi < qChars.length; ti++) {
        if (tChars[ti] === qChars[qi]) {
          if (firstPos < 0) firstPos = ti;
          lastPos = ti;
          qi++;
        }
      }
      if (qi === qChars.length) {
        const span = Math.max(1, lastPos - firstPos + 1);
        const density = Math.round((qChars.length / span) * 100);
        return 200 + bonus + density;
      }
    }
    return 0;
  };
  return Math.max(scoreField(p, 50), scoreField(t, 0));
}

// 几个会话（同一条交接链）名下打开的工作树还有多少提交没并回；任一处数不出来就返回 null。
export async function countUnmergedCommits(stateDirectory, sessionIds, signal) {
  const { sessionWorktrees, jobSlots } = readWorktreeSnapshot(stateDirectory);
  const open = [...sessionWorktrees].filter(([key, wt]) => sessionIds.includes(key.split('::')[0]) &&
    wt?.status === 'open' && wt.repo && wt.branch && wt.base_branch).map(([, wt]) => wt);
  return { count: await countUnmerged(open, jobSlots, gitRevCount, new Map(), signal), branches: open.map(wt => wt.branch) };
}

export async function listProjectConversations({
  currentSessionId = '',
  cwd = '',
  query = '',
  stateDirectory = '',
  purposeStore = null,
  intentStore = null,
  mergeHealthStore = null,
  aliases = null,
  ctx = null,
  conductor = null,
  dshHome = '',
  getPendingLegacyConvs = null,
  childrenOnly = false,
  derivedOf = () => null,
  signal = undefined,
  revCountFn = gitRevCount,
  isCommitInBranchFn = undefined,
} = {}) {
  const { project, isGit } = findGitRoot(cwd || '');
  if (!project) {
    return { project: null, project_name: '未分组', is_git: false, conversations: [] };
  }
  const overview = await buildWorkspaceOverview({
    stateDirectory,
    purposeStore,
    intentStore,
    mergeHealthStore,
    aliases,
    ctx,
    conductor,
    dshHome,
    ...(typeof getPendingLegacyConvs === 'function' ? { getPendingLegacyConvs } : {}),
    signal,
    revCountFn,
    ...(isCommitInBranchFn ? { isCommitInBranchFn } : {}),
  });
  const targetKey = canonPathKey(project);
  const group = overview.projects.find((g) => g.project !== '(未分组)' && canonPathKey(g.project) === targetKey);
  const selfIds = new Set([currentSessionId, ...(aliases?.predecessors?.(currentSessionId) ?? [])].filter(Boolean));
  const lineage = (c) => {
    const derived = derivedOf(c.session_id);
    const parent = derived?.parentSessionId ?? c.parentId;
    return parent ? {
      parent_id: parent,
      is_derived_child: selfIds.has(parent),
      report_back: derived?.reportBack ?? false,
      derived_status: derived?.status ?? null,
      needs_input: c.status === 'waiting' || Boolean(derived?.needsInput && derived.status === 'running'),
      active_jobs: c.running_jobs,
      reported_at: derived?.reportedAt ?? null,
      last_summary: derived?.lastSummary || null,
      ...(derived?.reportError ? { report_error: derived.reportError } : {}),
    } : null;
  };
  // 子会话的工作树可能开在别的仓库，只看子会话时不按项目分组过滤。
  const rawList = (childrenOnly ? overview.projects.flatMap((g) => g.conversations) : group?.conversations ?? [])
    .filter((c) => !selfIds.has(c.session_id) && (!childrenOnly || lineage(c)?.is_derived_child));

  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  const matched = cleanQuery
    ? rawList
        .map((conv) => ({ conv, score: scoreFuzzyMatch(cleanQuery, conv.purpose, conv.title) }))
        .filter((item) => item.score > 0)
        .sort((a, b) => (b.score - a.score) || (b.conv.updated_at - a.conv.updated_at) || a.conv.session_id.localeCompare(b.conv.session_id))
        .map((item) => item.conv)
    : [...rawList].sort((a, b) => (b.updated_at - a.updated_at) || a.session_id.localeCompare(b.session_id));

  return {
    project,
    project_name: projectDisplayName(project),
    is_git: isGit || Boolean(group?.is_git),
    conversations: matched.map((c) => ({
      session_id: c.session_id,
      purpose: c.purpose,
      ...(c.title && c.title !== c.purpose ? { title: c.title } : {}),
      status: c.status,
      updated_at: c.updated_at,
      ...(c.updated_at > 0 ? { updated_at_iso: new Date(c.updated_at).toISOString() } : {}),
      unmerged_commits: c.unmerged_commits,
      ...(c.parentId ? { parentId: c.parentId } : {}),
      ...lineage(c),
      intents: (Array.isArray(c.intents) ? c.intents : []).map((i) => ({
        id: i.id,
        tag: i.tag,
        state: i.state,
        state_label: i.state_label,
      })),
    })),
  };
}

export async function findSameProjectConversation({
  targetSessionId,
  currentSessionId = '',
  cwd = '',
  stateDirectory = '',
  purposeStore = null,
  mergeHealthStore = null,
  aliases = null,
  ctx = null,
  conductor = null,
  dshHome = '',
  signal = undefined,
  revCountFn = gitRevCount,
} = {}) {
  if (typeof targetSessionId !== 'string' || !SESSION_ID_RE.test(targetSessionId)) return null;
  const { project } = findGitRoot(cwd || '');
  if (!project) return null;
  const overview = await buildWorkspaceOverview({
    stateDirectory,
    purposeStore,
    mergeHealthStore,
    aliases,
    ctx,
    conductor,
    dshHome,
    signal,
    revCountFn,
  });
  const targetKey = canonPathKey(project);
  const group = overview.projects.find((g) => g.project !== '(未分组)' && canonPathKey(g.project) === targetKey);
  if (!group) return null;
  const selfIds = new Set([currentSessionId, ...(aliases?.predecessors?.(currentSessionId) ?? [])].filter(Boolean));
  return group.conversations.find((c) => !selfIds.has(c.session_id) &&
    (c.session_id === targetSessionId || (Array.isArray(c.predecessors) && c.predecessors.includes(targetSessionId)))) ?? null;
}
