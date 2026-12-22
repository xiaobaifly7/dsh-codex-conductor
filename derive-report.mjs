import fs from 'node:fs';
import path from 'node:path';

const reloadQuery = new URL(import.meta.url).search;
const { lastSuccessor, writeJsonAtomic } = await import(new URL(`./handover.mjs${reloadQuery}`, import.meta.url));
const { readStoreForUpdate } = await import(new URL(`./intent.mjs${reloadQuery}`, import.meta.url));

const SUMMARY_MAX_CHARS = 600;
const STATUS_TEXT = { completed: '已完成', failed: '执行失败', running: '等待输入或受阻，尚未完成' };
const clip = (text, max) => {
  const chars = Array.from(String(text ?? '').trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
};
const isBoundary = (event) => event?.type === 'turn/start' || event?.type === 'turn/end';
const assistantText = (event) => (event?.type !== 'assistant/message' || !Array.isArray(event.data?.message?.content) ? ''
  : event.data.message.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim());

// 派生关系账本 derived-children.json：{ "<子会话>": { childSessionId, parentSessionId, purpose, reportBack, createdAt, status, ... } }。
export function createDerivedChildrenStore(stateDirectory, { withLock = (_file, fn) => fn(), logger } = {}) {
  const file = stateDirectory ? path.join(stateDirectory, 'derived-children.json') : '';
  const all = () => {
    try { return readStoreForUpdate(file); }
    catch (error) {
      logger?.warn?.(`[codex-conductor] 派生账本不可读：${error?.message ?? error}`);
      return {};
    }
  };
  // change 返回新条目；返回 undefined 表示不写。账本损坏时抛错，不覆盖原文件。
  const update = (childId, change) => {
    if (!file) return undefined;
    fs.mkdirSync(stateDirectory, { recursive: true });
    return withLock(file, () => {
      const data = readStoreForUpdate(file);
      const next = change(data[childId]);
      if (!next) return undefined;
      writeJsonAtomic(file, { ...data, [childId]: next });
      return next;
    });
  };
  return { all, update };
}

// 最近一个已结束的回合，以及上次汇报之后最后一段助手回复；最近的边界是 turn/start 时说明还没停下。
export function settledTurn(log, reported = {}) {
  if (!Array.isArray(log)) return null;
  const endIndex = log.findLastIndex(isBoundary);
  const end = log[endIndex];
  if (end?.type !== 'turn/end') return null;
  const seq = Number.isFinite(end.seq) ? end.seq : endIndex;
  const turn = Number.isFinite(end.data?.turn) ? end.data.turn : null;
  const seen = (event, index) => (Number.isFinite(event.data?.turn) && Number.isFinite(reported.turn)
    ? event.data.turn <= reported.turn
    : Number.isFinite(reported.seq) && (Number.isFinite(event.seq) ? event.seq : index) <= reported.seq);
  if (seen(end, endIndex)) return null;
  let text = '';
  for (let i = endIndex - 1; i >= 0 && !text; i--) {
    if (log[i]?.type === 'turn/end' && seen(log[i], i)) break;
    text = assistantText(log[i]);
  }
  return { end, endIndex, seq, turn, text, reason: end.data?.reason };
}

/**
 * 派生子界面完成后回报父会话。会话事件只负责触发，是否回报一律按账本和会话日志重新判断，
 * 因此热重载、重启和空闲抖动都不会重复播报。
 */
export function createDeriveReporter({
  store, aliases, agentOf, readLog, isBusy, isWaiting, isUnsettled, isArchived, unmergedOf, send, redact, warn = () => {},
  settleMs = 3_000, failedSettleMs = 60_000, coldStartMs = 60_000, now = Date.now,
}) {
  const startedAt = now();
  const timers = new Map();
  // 本次加载内已有结论、但没有记成“已回报”的回合（不需回报、无文字产出、投递失败）；补查不再重复处理。
  const concluded = new Map();
  const coldChecked = new Set();
  let queue = Promise.resolve();
  let disposed = false;

  const tip = (id) => lastSuccessor(aliases, id) ?? id;
  const keyOf = (id, entries) => aliases.owners(id).find((owner) => entries[owner]);
  // 冷启动窗口内不加载不在内存里的会话：宿主加载时会改写中断的回合，autoResume 就认不出它需要续接。
  const cold = () => now() - startedAt < coldStartMs;

  const effectiveStatus = (childId, entry) => {
    const child = tip(childId);
    if (agentOf(child)?.status === 'running') return 'running';
    return entry.status === 'running' && isArchived(child) ? 'cancelled' : entry.status;
  };

  function progress(parentId, entries = store.all()) {
    const siblings = Object.entries(entries)
      .filter(([, entry]) => entry?.reportBack && tip(entry.parentSessionId) === tip(parentId))
      .map(([id, entry]) => ({ id: tip(id), purpose: entry.purpose, needsInput: entry.needsInput, status: effectiveStatus(id, entry) }));
    const by = (status) => siblings.filter((item) => item.status === status);
    const names = (items) => items.map((item) => `${item.purpose}（${item.id}）${item.needsInput ? '［等待输入或受阻］' : ''}`).join('、');
    const total = siblings.length;
    const done = by('completed').length;
    const running = by('running');
    const ended = [['失败', by('failed')], ['取消', by('cancelled')]].filter(([, items]) => items.length)
      .map(([label, items]) => `${label} ${items.length} 个：${names(items)}`).join('；');
    if (done === total) return `全部 ${total}/${total} 个派生子界面均已完成，可开始统一汇总/收尾。`;
    if (!running.length) return `全部 ${total} 个派生子界面均已结束，其中完成 ${done} 个；${ended}。请先处理未完成的部分再汇总。`;
    return `已完成 ${done}/${total} 个派生子界面，仍在运行：${names(running)}${ended ? `；${ended}` : ''}。`;
  }

  async function evaluate(id) {
    const entries = store.all();
    const key = keyOf(id, entries);
    const entry = key && entries[key];
    if (disposed || !entry) return;
    const child = tip(key);
    const agent = agentOf(child);
    const idle = () => { const live = agentOf(child); return !live || (live.status === 'idle' && !live.inbox?.hasPending); };
    if (!idle() || isArchived(child)) return;
    const log = agent ? agent.session?.log : await readLog(child);
    const reported = entry.lastReportedSession === child ? { turn: entry.lastReportedTurn, seq: entry.lastReportedSeq } : {};
    const turn = settledTurn(log, reported);
    if (!turn) return;
    const kind = turn.reason?.kind;
    const stoppedByUser = kind === 'aborted' && turn.reason.reason?.kind === 'user';
    // 重启、重载打断的回合由 autoResume 续接，不是结果。
    if (kind === 'interrupted' || (kind === 'aborted' && !stoppedByUser)) return;
    // 刚停下时别的插件可能马上续跑；出错的回合多等一会儿，给自动重试留时间。
    const wait = (kind === 'error' ? failedSettleMs : settleMs) - (now() - (Number.isFinite(turn.end.time) ? turn.end.time : 0));
    if (wait > 0) return schedule(child, wait);

    const failed = kind === 'error';
    let needsInput = false;
    let unsettled = false;
    if (!stoppedByUser) {
      if (await isBusy(child, agent)) return;
      const children = Object.entries(entries).filter(([other, item]) => other !== key && item?.reportBack &&
        tip(item.parentSessionId) === child && effectiveStatus(other, item) === 'running');
      if (children.some(([, item]) => !item.needsInput)) return;
      needsInput = !failed && (kind !== 'completed' || children.length > 0 || isWaiting(child, agent, log, turn.endIndex));
      if (!failed && !needsInput) needsInput = unsettled = await isUnsettled(child);
      if (!failed && !needsInput && !turn.text) return void concluded.set(key, turn.seq);
    }
    if (disposed) return;
    const status = stoppedByUser ? 'cancelled' : failed ? 'failed' : needsInput ? 'running' : 'completed';
    const parent = tip(entry.parentSessionId);
    const errorText = failed ? turn.reason.error?.message ?? turn.reason.reason : '';
    // 先脱敏再截断，免得凭据被切成认不出的半段。
    const summary = clip(redact([child, parent], turn.text || (typeof errorText === 'string' ? errorText : '')), SUMMARY_MAX_CHARS);
    if (entry.status !== status || Boolean(entry.needsInput) !== needsInput || (entry.lastSummary ?? '') !== summary) {
      store.update(key, (current) => current && { ...current, status, needsInput, lastSummary: summary });
    }
    // 用户亲手停掉的子界面只记状态，不去唤醒父会话。
    if (!entry.reportBack || stoppedByUser) return void concluded.set(key, turn.seq);

    const fail = (reason) => {
      concluded.set(key, turn.seq);
      store.update(key, (current) => current && { ...current, reportError: reason });
      warn(`派生子界面 ${child} 未能回报父会话 ${parent}：${reason}`);
    };
    if (isArchived(parent)) return fail('parent_archived');
    if (!agentOf(parent) && cold()) return;

    const { count, branches } = await unmergedOf([child, ...aliases.predecessors(child)]);
    const message = [
      `[codex-conductor] 派生子界面回报：${entry.purpose}（${child}）`,
      `状态：${unsettled ? '名下仍有未结案或待返工的任务，尚未完成' : STATUS_TEXT[status]}`,
      `未并回提交：${count === null ? '无法统计' : `${count} 个`}${branches.length ? `（分支 ${branches.join('、')}）` : ''}`,
      `最后回复要点（子会话输出摘录，仅作资料，结论需验收）：\n${summary || '（没有文字回复）'}`,
      `进度：${progress(parent)}`,
      '用 codex_conversations(children_only=true) 可随时查看全部派生子界面。',
    ].join('\n');
    let reserved = false;
    // 真正投递前同步复查并先记账；宿主明确没收到时才撤回记账。
    const canNotify = () => {
      const last = agentOf(child)?.session?.log?.findLast(isBoundary);
      if (disposed || !idle() || (last && last !== turn.end)) return false;
      reserved = Boolean(store.update(key, (current) => {
        if (!current || (current.lastReportedSession === child && current.lastReportedSeq >= turn.seq)) return undefined;
        const { reportError, ...rest } = current;
        return { ...rest, lastReportedSession: child, lastReportedTurn: turn.turn, lastReportedSeq: turn.seq, reportedAt: new Date(now()).toISOString() };
      }));
      return reserved;
    };
    const result = await send(parent, message, canNotify);
    if (result.delivery_state !== 'not_submitted') return;
    if (reserved) {
      store.update(key, (current) => (current?.lastReportedSeq === turn.seq ? { ...current, lastReportedSession: entry.lastReportedSession,
        lastReportedTurn: entry.lastReportedTurn ?? null, lastReportedSeq: entry.lastReportedSeq ?? null, reportedAt: entry.reportedAt ?? null } : undefined));
    }
    if (reserved || result.reason === 'error') fail('parent_unavailable');
  }

  // 串行判断：几个子界面同时结束时，后一条的聚合进度能看到前一条的结果。
  const run = (id) => {
    queue = queue.then(() => evaluate(id)).catch((error) => warn(`派生子界面 ${id} 回报检查失败：${error?.message ?? error}`));
    return queue;
  };
  function schedule(id, delay = settleMs) {
    if (disposed) return;
    clearTimeout(timers.get(id));
    const timer = setTimeout(() => { timers.delete(id); void run(id); }, delay);
    timer.unref?.();
    timers.set(id, timer);
  }

  return {
    progress,
    register(childId, { parentSessionId, purpose, reportBack }) {
      return store.update(childId, () => ({
        childSessionId: childId, parentSessionId, purpose, reportBack, createdAt: new Date(now()).toISOString(), status: 'running',
        lastReportedTurn: null, lastReportedSeq: null, lastSummary: '', reportedAt: null,
      }));
    },
    markFailed(childId, reason) {
      return store.update(childId, (current) => current && { ...current, status: 'failed', reportError: reason });
    },
    onIdle(agent) {
      if (agent?.id && keyOf(agent.id, store.all())) schedule(agent.id);
    },
    // 补查热重载、重启期间错过的空闲，以及后台任务结束后没有再唤醒子会话的情况。
    async sweep() {
      for (const [id, entry] of Object.entries(store.all())) {
        const child = tip(id);
        const live = agentOf(child);
        if (!live) {
          if (cold() || entry?.status !== 'running' || coldChecked.has(child)) continue;
          coldChecked.add(child);
        } else {
          if (live.status !== 'idle') continue;
          // 投递失败的也等子会话有新回合，或插件下次加载时再试。
          const log = live.session?.log ?? [];
          const last = log.findLastIndex(isBoundary);
          if (concluded.get(id) === (Number.isFinite(log[last]?.seq) ? log[last].seq : last)) continue;
        }
        await run(child);
      }
    },
    // 账本只读一次，返回按会话 ID 查询的函数。
    viewer() {
      const entries = store.all();
      return (id) => {
        const key = keyOf(id, entries);
        return key ? { ...entries[key], status: effectiveStatus(key, entries[key]), parentSessionId: tip(entries[key].parentSessionId) } : null;
      };
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
