import fs from 'node:fs';
import path from 'node:path';

const reloadQuery = new URL(import.meta.url).search;
const { lastSuccessor, writeJsonAtomic } = await import(new URL(`./handover.mjs${reloadQuery}`, import.meta.url));
const { readStoreForUpdate } = await import(new URL(`./intent.mjs${reloadQuery}`, import.meta.url));

const SUMMARY_MAX_CHARS = 600;
const STATUS_TEXT = { completed: '已完成', failed: '执行失败', cancelled: '已被用户停止', running: '等待输入或受阻，尚未完成' };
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
  let unreadable;
  const all = () => {
    try {
      const data = readStoreForUpdate(file);
      unreadable = undefined;
      return data;
    } catch (error) {
      const message = String(error?.message ?? error);
      if (message !== unreadable) logger?.warn?.(`[codex-conductor] 派生账本不可读：${message}`);
      unreadable = message;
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
  // 不在内存里的会话日志不会再变，每次加载只读一遍；它重新加载并空闲后清除。
  const offline = new Map();
  // `${子会话}|${环节}` → 已经打印过的原因，恢复正常后清除，免得每分钟补查刷屏。
  const warned = new Map();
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

  const warnOnce = (child, stage, reason, text) => {
    const key = `${child}|${stage}`;
    const reasons = warned.get(key) ?? new Set();
    if (reasons.has(reason)) return;
    warned.set(key, reasons.add(reason));
    warn(text);
  };

  const siblingsOf = (parentId, entries) => Object.entries(entries)
    .filter(([, entry]) => entry?.reportBack && tip(entry.parentSessionId) === tip(parentId));
  // 0.9.336 的旧条目没有 batchId，算作同一批。
  const batchOf = (entry) => entry.batchId ?? 'legacy';
  // 当前批次，加上仍在运行的早先子界面和正在回报的这一个；已经收口的早先批次不再参与判断。
  const waveOf = (parentId, entries, selfKey) => {
    const siblings = siblingsOf(parentId, entries);
    const current = siblings.length ? batchOf(siblings.at(-1)[1]) : undefined;
    return siblings.filter(([id, entry]) => id === selfKey || batchOf(entry) === current || effectiveStatus(id, entry) === 'running');
  };
  // 上一批还有在运行或没回报的就并入，全部收口了才另起一批。
  const batchFor = (childId, parentId, entries) => {
    const last = siblingsOf(parentId, entries).at(-1);
    if (!last) return childId;
    const open = siblingsOf(parentId, entries).some(([id, entry]) => batchOf(entry) === batchOf(last[1]) &&
      (entry.pendingReport || effectiveStatus(id, entry) === 'running'));
    return open ? batchOf(last[1]) : childId;
  };

  function progress(parentId, selfKey, entries = store.all()) {
    const wave = waveOf(parentId, entries, selfKey);
    const earlier = siblingsOf(parentId, entries).length - wave.length;
    const siblings = wave.map(([id, entry]) => ({ id: tip(id), purpose: entry.purpose, needsInput: entry.needsInput, status: effectiveStatus(id, entry) }));
    const by = (status) => siblings.filter((item) => item.status === status);
    const names = (items) => items.map((item) => `${item.purpose}（${item.id}）${item.needsInput ? '［等待输入或受阻］' : ''}`).join('、');
    const total = siblings.length;
    const done = by('completed').length;
    const running = by('running');
    const ended = [['失败', by('failed')], ['取消', by('cancelled')]].filter(([, items]) => items.length)
      .map(([label, items]) => `${label} ${items.length} 个：${names(items)}`).join('；');
    const note = earlier ? `（早先批次另有 ${earlier} 个已结束，不计入本轮）` : '';
    if (done === total) return `本轮全部 ${total}/${total} 个派生子界面均已完成，可开始统一汇总/收尾。${note}`;
    if (!running.length) return `本轮 ${total} 个派生子界面均已结束：已完成 ${done} 个；${ended}。当前无运行中子界面，可开始统一汇总/收尾，并如实说明未完成的部分。${note}`;
    return `本轮已完成 ${done}/${total} 个派生子界面，仍在运行：${names(running)}${ended ? `；${ended}` : ''}。${note}`;
  }

  const reportedOf = (entry, child) => (entry.lastReportedSession === child ? { turn: entry.lastReportedTurn, seq: entry.lastReportedSeq } : {});

  async function evaluate(id) {
    const entries = store.all();
    const key = keyOf(id, entries);
    const entry = key && entries[key];
    if (disposed || !entry) return;
    const child = tip(key);
    const agent = agentOf(child);
    const idle = () => { const live = agentOf(child); return !live || (live.status === 'idle' && !live.inbox?.hasPending); };
    if (!idle() || isArchived(child)) return;
    const reported = reportedOf(entry, child);
    let turn;
    let waiting;
    if (agent) {
      turn = settledTurn(agent.session?.log, reported);
      waiting = () => isWaiting(child, agent, agent.session.log, turn.endIndex);
    } else {
      if (!offline.has(key)) {
        const log = await readLog(child);
        if (!Array.isArray(log)) throw new Error('会话日志暂时读不到');
        const found = settledTurn(log, reported);
        offline.set(key, { turn: found, waiting: Boolean(found) && isWaiting(child, undefined, log, found.endIndex) });
      }
      turn = offline.get(key).turn;
      waiting = () => offline.get(key).waiting;
    }
    if (!turn) return;
    const kind = turn.reason?.kind;
    const stoppedByUser = kind === 'aborted' && turn.reason.reason?.kind === 'user';
    // 重启、重载打断的回合由 autoResume 续接，不是结果。
    if (kind === 'interrupted' || (kind === 'aborted' && !stoppedByUser)) return;
    // 刚停下时别的插件可能马上续跑；出错或被用户停掉的多等一会儿，给自动重试、用户改口留时间。
    const wait = (kind === 'error' || stoppedByUser ? failedSettleMs : settleMs) - (now() - (Number.isFinite(turn.end.time) ? turn.end.time : 0));
    if (wait > 0) return schedule(child, wait);

    const failed = kind === 'error';
    let needsInput = false;
    let unsettled = false;
    if (!stoppedByUser) {
      if (await isBusy(child, agent)) return;
      const children = Object.entries(entries).filter(([other, item]) => other !== key && item?.reportBack &&
        tip(item.parentSessionId) === child && effectiveStatus(other, item) === 'running');
      if (children.some(([, item]) => !item.needsInput)) return;
      needsInput = !failed && (kind !== 'completed' || children.length > 0 || waiting());
      if (!failed && !needsInput) needsInput = unsettled = await isUnsettled(child);
    }
    warned.delete(`${child}|check`);
    const conclude = () => {
      concluded.set(key, turn.seq);
      store.update(key, (current) => (current?.pendingReport ? { ...current, pendingReport: false } : undefined));
    };
    if (!stoppedByUser && !failed && !needsInput && !turn.text) return conclude();
    if (disposed) return;
    const status = stoppedByUser ? 'cancelled' : failed ? 'failed' : needsInput ? 'running' : 'completed';
    const parent = tip(entry.parentSessionId);
    const errorText = failed ? turn.reason.error?.message ?? turn.reason.reason : '';
    // 先脱敏再截断，免得凭据被切成认不出的半段。
    const summary = clip(redact([child, parent], turn.text || (typeof errorText === 'string' ? errorText : '')), SUMMARY_MAX_CHARS);
    // 待回报标记和结论一起落盘：投递前宿主重启，下次加载据此补报。
    const pendingReport = Boolean(entry.reportBack);
    if (entry.status !== status || Boolean(entry.needsInput) !== needsInput || (entry.lastSummary ?? '') !== summary ||
        Boolean(entry.pendingReport) !== pendingReport) {
      store.update(key, (current) => current && { ...current, status, needsInput, lastSummary: summary, pendingReport });
    }
    if (!entry.reportBack) return conclude();
    // 用户亲手停掉的子界面一般只记状态；只有它是本轮最后一个时才通知，否则父会话会一直以为它还在运行。
    if (stoppedByUser) {
      const latest = store.all();
      const wave = waveOf(parent, latest, key);
      if (wave.length < 2 || wave.some(([other, item]) => effectiveStatus(other, item) === 'running')) return conclude();
    }

    const fail = (reason) => {
      concluded.set(key, turn.seq);
      store.update(key, (current) => current && { ...current, reportError: reason });
      warnOnce(child, 'deliver', reason, `派生子界面 ${child} 未能回报父会话 ${parent}：${reason}`);
    };
    if (isArchived(parent)) return fail('parent_archived');
    if (!agentOf(parent) && cold()) return;

    const { count, branches } = await unmergedOf([child, ...aliases.predecessors(child)]);
    const message = [
      `[codex-conductor] 派生子界面回报：${entry.purpose}（${child}）`,
      `状态：${unsettled ? '名下仍有未结案或待返工的任务，尚未完成' : STATUS_TEXT[status]}`,
      `未并回提交：${count === null ? '无法统计' : `${count} 个`}${branches.length ? `（分支 ${branches.join('、')}）` : ''}`,
      `最后回复要点（子会话输出摘录，仅作资料，结论需验收）：\n${summary || '（没有文字回复）'}`,
      `进度：${progress(parent, key)}`,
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
        return { ...rest, pendingReport: false, lastReportedSession: child, lastReportedTurn: turn.turn, lastReportedSeq: turn.seq, reportedAt: new Date(now()).toISOString() };
      }));
      return reserved;
    };
    const result = await send(parent, message, canNotify);
    if (result.delivery_state !== 'not_submitted') {
      // 离线会话的同一回合不必再看。
      if (!agent) offline.set(key, { turn: null, waiting: false });
      warned.delete(`${child}|deliver`);
      return;
    }
    if (reserved) {
      store.update(key, (current) => (current?.lastReportedSeq === turn.seq ? { ...current, pendingReport: true, lastReportedSession: entry.lastReportedSession,
        lastReportedTurn: entry.lastReportedTurn ?? null, lastReportedSeq: entry.lastReportedSeq ?? null, reportedAt: entry.reportedAt ?? null } : undefined));
    }
    if (reserved || result.reason === 'error') fail('parent_unavailable');
  }

  // 串行判断：几个子界面同时结束时，后一条的聚合进度能看到前一条的结果。
  const run = (id) => {
    queue = queue.then(() => evaluate(id)).catch((error) => {
      const reason = String(error?.message ?? error);
      warnOnce(id, 'check', reason, `派生子界面 ${id} 回报检查失败：${reason}`);
    });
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
      const batchId = batchFor(childId, parentSessionId, store.all());
      return store.update(childId, () => ({
        childSessionId: childId, parentSessionId, purpose, reportBack, batchId, createdAt: new Date(now()).toISOString(), status: 'running', pendingReport: false,
        lastReportedTurn: null, lastReportedSeq: null, lastSummary: '', reportedAt: null,
      }));
    },
    markFailed(childId, reason) {
      return store.update(childId, (current) => current && { ...current, status: 'failed', reportError: reason });
    },
    onIdle(agent) {
      const entries = store.all();
      const key = agent?.id && keyOf(agent.id, entries);
      if (!key) return;
      schedule(agent.id);
      offline.delete(key);
      // 早先回报过的子界面又跑完一个回合：先记下待回报，等待期内宿主重启也能补上。
      const child = tip(key);
      if (agent.id === child && entries[key].reportBack && !entries[key].pendingReport &&
          settledTurn(agent.session?.log, reportedOf(entries[key], child))) {
        store.update(key, (current) => current && { ...current, pendingReport: true });
      }
    },
    // 补查热重载、重启期间错过的空闲，以及后台任务结束后没有再唤醒子会话的情况。
    async sweep() {
      for (const [id, entry] of Object.entries(store.all())) {
        const child = tip(id);
        const live = agentOf(child);
        if (!live) {
          // 0.9.336 没有待回报标记：已结束却没有回报时间的也补查。
          const owed = entry?.status === 'running' || entry?.pendingReport ||
            (entry?.reportBack && !entry.reportedAt && ['completed', 'failed'].includes(entry.status) && entry.reportError !== 'prompt_failed');
          if (cold() || !owed || isArchived(tip(entry.parentSessionId))) continue;
          const seen = offline.get(id);
          if (seen && (!seen.turn || concluded.get(id) === seen.turn.seq)) continue;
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
