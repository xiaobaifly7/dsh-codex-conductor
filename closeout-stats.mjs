import { statSync, openSync, readSync, readFileSync, closeSync, appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PREDISPATCH_COUNTERS = {
  M1: 'predispatch_m1_purpose', M2: 'predispatch_m2_sensitive_literal',
  M3: 'predispatch_m3_missing_context', M4: 'predispatch_m4_concrete_target',
  M5: 'predispatch_m5_repeat_breaker', M6: 'predispatch_m6_offset_check',
  M7: 'predispatch_m7_clash_control',
  DG1: 'predispatch_dg1_output_paste', DG2: 'predispatch_dg2_artifact_context',
  DG3: 'predispatch_dg3_mixed_exec_review', DG4: 'predispatch_dg4_offensive_wording',
  DG5: 'predispatch_dg5_out_of_band_script',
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

// 追加一行 JSON；文件超过上限时先丢掉前一半。诊断数据，写不进去就算了，不影响派单。
export function appendBoundedJsonl(file, row, maxBytes = 5 * 1024 * 1024) {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) {
      const bytes = readFileSync(file);
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, bytes.subarray(bytes.indexOf(10, bytes.length >> 1) + 1));
      renameSync(temp, file);
    }
    appendFileSync(file, JSON.stringify(row) + '\n');
  } catch {}
}

export { PREDISPATCH_COUNTERS };
