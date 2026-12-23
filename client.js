window.__ModuleLoader__.load({
  id: 'dsh-codex-conductor',
  factory(require) {
    const React = require('react');
    const { useEffect, useRef, useState } = React;
    let createPortal = null;
    try {
      const reactDom = require('react-dom');
      if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal;
    } catch (_) { /* optional when host or unit test omits react-dom */ }
    const { Button, Input, Checkbox, MarkdownText } = require('@deepseek-ai/dsh-client-ui-primitives');
    const h = React.createElement;
    const PREFIX = '/dsh-codex-conductor';
    const EFFORTS = [['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '很高'], ['max', '最高']];
    const CSS = `
      .dcc-panel { color: var(--dsw-alias-label-primary); font: inherit; line-height: 1.6; min-width: 0; }
      .dcc-panel section + section { border-top: 1px solid var(--dsw-alias-border-l2); margin-top: 24px; padding-top: 20px; }
      .dcc-panel h3 { font-size: 15px; margin: 0 0 12px; }
      .dcc-panel p { margin: 4px 0; }
      .dcc-muted, .dcc-panel small { color: var(--dsw-alias-label-secondary); }
      .dcc-panel small { display: block; font-size: 12px; }
      .dcc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .dcc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(230px, 100%), 1fr)); gap: 14px 20px; }
      .dcc-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .dcc-field > span:first-child { font-size: 13px; font-weight: 500; }
      .dcc-field > span, .dcc-field input { min-width: 0; }
      .dcc-panel select, .dcc-panel textarea { box-sizing: border-box; width: 100%; border: 1px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; padding: 7px 10px; }
      .dcc-panel select:focus-visible, .dcc-panel textarea:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
      .dcc-panel textarea { min-height: 260px; resize: vertical; line-height: 1.6; }
      .dcc-actions { margin-top: 12px; }
      .dcc-error { color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
      .dcc-status { margin-bottom: 10px; overflow-wrap: anywhere; }
      .dcc-warn { color: var(--dsw-alias-state-error-primary); font-weight: 600; overflow-wrap: anywhere; }
      .dcc-panel summary { cursor: pointer; margin: 8px 0; }
      .dcc-panel textarea.dcc-short { min-height: 80px; }
      .dcc-jobs { padding: 0; list-style: none; margin: 12px 0; }
      .dcc-job { padding: 12px 0; border-bottom: 1px solid var(--dsw-alias-border-l2); overflow-wrap: anywhere; }
      .dcc-job strong { font-size: 13px; }
      .dcc-report { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 480px; overflow: auto; padding: 12px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); font-size: 12px; }
      .dcc-confirm { margin-top: 8px; }
      .dcc-readable { overflow-wrap: anywhere; }
      .dcc-readable h4 { margin: 14px 0 6px; }
      .dcc-readable p { white-space: pre-wrap; }
      .dcc-readable li { margin-bottom: 8px; }
    `;

    async function api(path, signal, body, http) {
      const entry = http && { path, status: null };
      if (entry) http.push(entry);
      let response;
      try {
        response = await fetch(PREFIX + path, {
          credentials: 'same-origin', signal,
          ...(body === undefined ? {} : {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          }),
        });
      } finally { if (entry) entry.status = response?.status ?? null; }
      let value;
      try { value = await response.json(); }
      catch (_) { throw new Error('服务没有返回有效数据，请稍后重试。'); }
      if (!response.ok || value.error) {
        const error = new Error(userError(value.error, `请求失败（${response.status}），请稍后重试。`));
        error.saved = value.saved === true;
        error.status = response.status;
        throw error;
      }
      return value;
    }

    function userError(value, fallback = '暂时无法完成操作，请刷新后重试；仍然失败请联系维护者。') {
      if (typeof value !== 'string' || !/[\u3400-\u9fff]/.test(value) || /[A-Za-z_]/.test(value.replace(/\b(?:Codex|DSH|DeepSeek|Gemini|Harness|MiB|KiB)\b/g, ''))) return fallback;
      return /请|重试|重新|检查|联系/.test(value) ? value : `${value}。请刷新后重试；仍然失败请联系维护者。`;
    }

    function pendingError(value) {
      if (/等待空闲已超过 10 分钟/.test(value)) return '等待空闲已超过 10 分钟，未请求重载；请重新保存设置、重新请求等空闲，或确认立即生效。';
      if (/EACCES|EPERM|权限|只读|denied/i.test(value)) return '无法写入设置，请联系维护者检查文件权限后重试。';
      if (/EBUSY|占用|locked/i.test(value)) return '保存设置的文件正被占用，请稍后重试。';
      if (/YAML|字段|格式|parse|scalar|encoding/i.test(value)) return '已保存的设置格式不支持修改，请联系维护者检查设置文件后重试。';
      if (/reload|加载|重载/i.test(value)) return '设置未能加载，请刷新运行状态；仍未生效请联系维护者。';
      return userError(value, '设置未能生效，请重新保存；仍然失败请联系维护者检查设置。');
    }

    const REPORT_LIMIT = 256 * 1024;
    function parseReport(text) {
      try {
        const report = JSON.parse(text);
        const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
        const strings = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string');
        const fields = ['summary', 'criteria', 'files_changed', 'deviations', 'unresolved'];
        if (!object(report) || !fields.every((key) => Object.hasOwn(report, key)) ||
            !Object.keys(report).every((key) => [...fields, 'blockers', 'items_obtained'].includes(key)) ||
            (Object.hasOwn(report, 'items_obtained') && report.items_obtained !== null && !(Number.isInteger(report.items_obtained) && report.items_obtained >= 0)) ||
            typeof report.summary !== 'string' || !['files_changed', 'deviations', 'unresolved'].every((key) => strings(report[key])) ||
            !Array.isArray(report.criteria) || !report.criteria.every((item) => object(item) && Object.keys(item).length === 3 &&
              typeof item.criterion === 'string' && typeof item.evidence === 'string' && ['met', 'not_met', 'blocked'].includes(item.status))) return null;
        if (Object.hasOwn(report, 'blockers')) {
          const keys = ['id', 'kind', 'message', 'question', 'resolution'];
          if (!Array.isArray(report.blockers) || !report.blockers.every((item) => object(item) && Object.keys(item).length === keys.length &&
              keys.every((key) => typeof item[key] === 'string') && item.id.trim() && item.message.trim() &&
              ['user_input', 'task_conflict', 'environment', 'implementation'].includes(item.kind) &&
              (!['user_input', 'task_conflict'].includes(item.kind) || item.question.trim())) ||
              new Set(report.blockers.map((item) => item.id)).size !== report.blockers.length) return null;
        }
        return report;
      } catch (_) { return null; }
    }

    const ARTIFACTS = [['report', '报告'], ['context', '任务书与验收'], ['review', '核验记录'], ['stderr', '错误日志'], ['diff', '改动 diff']];
    const reportPath = (jobId, offset, artifact = 'report') =>
      `/output?job_id=${encodeURIComponent(jobId)}&offset=${offset}&limit=8000${artifact === 'report' ? '' : `&artifact=${artifact}`}`;
    async function loadReport(jobId, signal, read = api, artifact = 'report') {
      const pages = [];
      let offset = 0, length = 0;
      while (true) {
        const page = await read(reportPath(jobId, offset, artifact), signal);
        if (page.status === 'pending' || page.error_kind === 'artifact_pending') return { pages: [], report: null, pending: true };
        pages.push({ ...page, offset });
        // 其他产物只按原文分页看，后续页点“下一页”时再读。
        if (artifact !== 'report') return { pages, report: null, tooLarge: false };
        // Python offsets count Unicode code points, not bytes or JavaScript UTF-16 units.
        length += Array.from(page.text || '').length;
        if (page.total_chars > REPORT_LIMIT || length > REPORT_LIMIT) return { pages, report: null, tooLarge: true };
        if (page.eof) return { pages, report: parseReport(pages.map((p) => p.text || '').join('')), tooLarge: false };
        if (!(page.next_offset > offset)) throw new Error('报告没有返回下一页的位置，请刷新报告后重试。');
        if (length >= REPORT_LIMIT) return { pages, report: null, tooLarge: true };
        offset = page.next_offset;
      }
    }

    function ReadableReport({ report, acceptance = [], executor = 'Codex' }) {
      const list = (title, items) => items.length ? h('div', null, h('h4', null, title),
        h('ul', null, ...items.map((text, i) => h('li', { key: i }, text)))) : null;
      return h('div', { className: 'dcc-readable' },
        h('h4', null, '概述'), h('p', null, report.summary || `${executor} 没有填写概述。`),
        h('h4', null, `逐条验收（${executor} 自述）`),
        h('small', null, `以下是 ${executor} 的汇报，还需要核对实际结果。`),
        h('ol', null, ...report.criteria.map((item, i) => {
          const number = /^\s*(?:第\s*)?\(?(\d+)\s*(?:条|[.):、]|$)/.exec(item.criterion.normalize('NFKC'))?.[1];
          const index = number === undefined ? i + 1 : Number(number);
          const original = (number !== undefined || acceptance.length === report.criteria.length) && acceptance[index - 1];
          const chars = typeof original === 'string' ? Array.from(original) : [];
          const status = { met: '通过', not_met: '未通过', blocked: '受阻' }[item.status];
          return h('li', { key: i },
            h('strong', null, chars.length ? `第 ${index} 条：${chars.slice(0, 300).join('')}${chars.length > 300 ? '…' : ''} —— ${status}`
              : `${status}：${item.criterion}`),
            chars.length > 300 ? h('details', null, h('summary', null, '展开验收标准原文'), h('p', null, original)) : null,
            item.evidence.length > 300 ? h('details', null, h('summary', null, `展开 ${executor} 给的证据`), h('p', null, item.evidence))
              : h('p', null, `证据：${item.evidence || '未提供'}`));
        })),
        report.blockers?.length ? h('div', null, h('h4', null, `${executor} 留下的问题（以下为 ${executor} 原话）`),
          ...report.blockers.map((item) => h('div', { key: item.id, className: 'dcc-status' },
            h('p', null, `问题：${item.message}`), h('p', null, `它想问：${item.question || '未填写'}`),
            h('p', null, `它说的解除条件：${item.resolution || '未填写'}`)))) : null,
        list('改动了哪些文件', report.files_changed), list(`与原计划不同的地方（${executor} 原话）`, report.deviations),
        list(`还没解决的事（${executor} 原话）`, report.unresolved));
    }

    // 嵌套设置在表单里用“父.子”作键。
    const NESTED = ['gemini', 'autoResume', 'repeatFailureGuard'];
    const nestedKey = (key) => NESTED.includes(key.split('.')[0]) && key.includes('.') ? key.split('.') : null;
    const fieldValue = (settings, key) => nestedKey(key)
      ? settings[nestedKey(key)[0]]?.[nestedKey(key)[1]] : settings[key];
    const displayValue = (value) => value == null ? '' : String(value);
    // 留空提交 null，表示恢复默认；check 之外的输入给出 message。
    const NUMBERS = {
      timeoutSeconds: [(v) => v > 0, '任务总超时秒数请填大于 0 的数字，或留空。'],
      idleTimeoutSeconds: [(v) => v > 0, '空闲超时秒数请填大于 0 的数字，或留空。'],
      retries: [(v) => Number.isInteger(v) && v >= 0, '自动重试次数请填 0 或正整数，或留空。'],
      'repeatFailureGuard.minSeconds': [(v) => v > 0, '计入失败的最短秒数请填大于 0 的数字。'],
      'repeatFailureGuard.failures': [(v) => Number.isSafeInteger(v) && v > 0, '触发拦截的失败次数请填正整数。'],
      'repeatFailureGuard.windowHours': [(v) => v > 0, '重复失败的统计窗口请填大于 0 的小时数。'],
      maxRunningJobs: [(v) => Number.isInteger(v) && v > 0, '同时运行的任务数上限请填正整数，或留空。'],
      lockTimeoutSeconds: [(v) => v > 0, '等待秒数和存储上限请填大于 0 的数字，或留空。'],
      maxStorageMb: [(v) => v > 0, '等待秒数和存储上限请填大于 0 的数字，或留空。'],
      maxSessionJobs: [(v) => Number.isInteger(v) && v > 0, '每个会话最多派几单请填正整数，或留空。'],
      maxSessionTokens: [(v) => Number.isInteger(v) && v > 0, '每个会话的用量上限请填正整数，或留空。'],
      maxGeminiRunningJobs: [(v) => Number.isInteger(v) && v > 0, 'Gemini 同时运行的任务数上限请填正整数，或留空。'],
      handoverSuggestMessages: [(v) => Number.isInteger(v) && v >= 0, '建议交接的消息数请填 0 或正整数（0 表示关闭），或留空恢复默认 5000。'],
      acceptanceWarnAbove: [(v) => Number.isInteger(v) && v >= 0, '验收标准条数提醒请填 0 或正整数（0 表示关闭），或留空恢复默认 8。'],
      continueFreshAboveTokens: [(v) => Number.isInteger(v) && v >= 0, '续接开新线程的阈值请填 0 或正整数（0 表示总是沿用原线程），或留空恢复默认 100000。'],
    };
    // 多行文本框一行一个，空行忽略；提交时整体替换数组。[最多几项, 单项检查, 提示]
    const LISTS = {
      allowTools: [200, (v) => /^[A-Za-z0-9_.:*-]{1,120}$/.test(v), '白名单工具请一行填一个，只用字母、数字和 _ . : * -，最多 200 个。'],
      plannerReadAllow: [50, (v) => v.length <= 500 && /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(v), '额外允许读取的路径请一行填一个完整路径，最多 50 个。'],
      redactLiterals: [200, (v) => v.trim().length > 0 && v.length <= 120 && !/[\r\n\0]/.test(v), '自定义脱敏词请一行填一个，每项不超过 120 个字符且不含空字符，最多 200 个。'],
    };
    const listLines = (value) => Array.isArray(value) ? value
      : String(value ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const effectiveLength = (text) => Array.from(text.replace(/<!--[\s\S]*?-->/g, '').trim()).length;

    function settingsPatch(settings, edits) {
      const patch = {};
      for (const [key, raw] of Object.entries(edits)) {
        const old = fieldValue(settings, key);
        if (LISTS[key]) {
          const [most, check, message] = LISTS[key], list = listLines(raw);
          if (list.length > most || !list.every(check)) throw new Error(message);
          if (JSON.stringify(list) !== JSON.stringify(old ?? [])) patch[key] = list;
          continue;
        }
        if (displayValue(raw) === displayValue(old)) continue;
        let value = raw;
        if (key === 'model' || key === 'gemini.model') {
          // 空的 Codex 模型表示沿用 Codex 配置。
          if (!(key === 'model' && value === '') && !/^[A-Za-z0-9._/:-]{1,80}$/.test(value)) throw new Error('模型名请填 1 到 80 个字母、数字或 . _ / : -；Codex 模型可留空。');
        } else if (['effort', 'readOnlyEffort', 'gemini.effort'].includes(key)) {
          const allowed = key === 'gemini.effort' ? ['', 'low', 'medium', 'high'] : ['', ...EFFORTS.map(([v]) => v)];
          if (!allowed.includes(value)) throw new Error('请从列表中选择思考程度。');
        } else if (key === 'serviceTier') {
          if (!['', 'default', 'fast', 'ultrafast'].includes(value)) throw new Error('请从列表中选择服务速度。');
        } else if (key === 'plannerReads') {
          if (!['open', 'products'].includes(value)) throw new Error('请选择规划端的读取范围。');
        } else if (key === 'toolPolicy') {
          if (!['denylist', 'allowlist'].includes(value)) throw new Error('请从列表中选择工具放行方式。');
        } else if (key === 'taskBriefGuard') {
          if (!['block', 'warn', 'off'].includes(value)) throw new Error('请从列表中选择任务书预检护栏模式。');
        } else if (NUMBERS[key]) {
          const [check, message] = NUMBERS[key];
          value = raw == null || String(raw).trim() === '' ? null : Number(raw);
          if (value === null ? key.startsWith('repeatFailureGuard.') : !(Number.isFinite(value) && check(value))) throw new Error(message);
          if (value === (old ?? null)) continue;
        }
        const nested = nestedKey(key);
        if (nested) {
          if (settings[nested[0]]) (patch[nested[0]] ||= {})[nested[1]] = value;
        } else patch[key] = value;
      }
      return patch;
    }

    function mergeSettings(settings, changes = {}) {
      return { ...settings, ...changes, ...Object.fromEntries(NESTED.filter((key) => changes[key])
        .map((key) => [key, { ...settings?.[key], ...changes[key] }])) };
    }

    function pendingPatch(settings, pending, edits) {
      const changes = pending?.changes || {};
      const values = Object.fromEntries(Object.entries(changes).filter(([key]) => !NESTED.includes(key)));
      for (const parent of NESTED) for (const [key, value] of Object.entries(changes[parent] || {})) values[`${parent}.${key}`] = value;
      return settingsPatch(settings, { ...values, ...edits });
    }

    function Message({ text, error = false }) {
      return text ? h('p', { className: error ? 'dcc-error' : 'dcc-muted', role: error ? 'alert' : 'status' }, text) : null;
    }

    function idleWaitText(runtime, action) {
      if (runtime.idle_wait?.status === 'timed_out') return '等待空闲已超过 10 分钟，已停止自动重载。请重新保存设置、重新请求等空闲，或确认立即生效；待生效设置可撤销。';
      const reasons = [];
      if (runtime.active_tasks == null) reasons.push('确认 Codex 任务均已结束');
      else if (runtime.active_tasks > 0) reasons.push(`${runtime.active_tasks} 个 Codex 任务结束`);
      if (runtime.active_sessions == null || runtime.sessions_error) reasons.push('确认所有 DeepSeek 会话的当前一轮已结束');
      else if (runtime.active_sessions > 0) reasons.push(`${runtime.active_sessions} 个会话的当前一轮结束`);
      const countdown = runtime.idle_wait?.remaining_seconds;
      return `等${reasons.length ? ` ${reasons.join('，并等 ')}` : '待确认 Codex 任务和 DeepSeek 会话均空闲'}后${action}。最长等 10 分钟${countdown == null ? '' : `，剩余 ${countdown} 秒`}；超时停止自动重载，保留待生效设置。`;
    }

    const HANDOVER_MODES = { off: '关闭（只标记建议交接）', notify: '只提醒', confirm: '空闲时询问，同意后交接', auto: '空闲时自动交接' };
    const QUEUED_HINT = '旧会话输入框里还有排队未发的消息的话，请先发出或清空——它们不会跟到新会话。';
    const CHECK_TEXT = { goal: '目标逐字接上', settings: '预设、模型、权限和工作目录一致', jobs: '新会话能查到待处理的任务', delivered: '交接单已送达',
      instructions: '完整用户指令档案', predecessorFrozen: '旧会话已冻结', workspace: '新会话在原会话的分组里' };
    const ORIGIN_TEXT = { panel: '面板', auto: '自动交接', confirm: '询问后同意', tool: '工具', file: '请求文件', startup: '启动修复' };
    // 交接被拒或撤回被拦时，把结果里的原因说成人话。
    function handoverReason(result) {
      const reason = result?.reason;
      return {
        turn_running: '当前有回合在运行，结束后再交接。',
        user_stopped: '你停止了这个会话的回合，没有交接。',
        jobs_running: `当前有 ${result?.running?.length ?? '若干'} 个 Codex 任务在运行，结束后再交接。`,
        successor_active: `继任会话已有 ${result?.newTurns ?? '若干'} 个新回合${result?.successorRunning ? '且正在运行' : ''}，撤回会造成两个会话并行。`,
        successor_turn_running: '要接手的会话正在运行，结束后再交接。',
        already_handed_over: `这个会话已经交接给 ${result?.successor ?? '其他会话'}。`,
        session_not_found: '找不到这个会话。', session_unavailable: '暂时打不开这个会话。',
        jobs_unreadable: '暂时读不到这个会话的 Codex 任务，没有交接。', successor_unavailable: '没能建立或打开新会话，没有交接。',
        alias_failed: '没能记下交接关系，没有交接。', not_linked: '这两个会话之间没有交接记录。', invalid_request: '请求格式不正确。',
      }[reason] || (reason ? `没有执行（${reason}）。` : '');
    }
    function handoverResultText(result) {
      if (!result) return '还没有交接记录。';
      const from = ORIGIN_TEXT[result.origin] ? `，来自${ORIGIN_TEXT[result.origin]}` : '';
      if (result.status === 'handed_over' || result.status === 'handed_over_with_issues') {
        return `已交接：${result.from} → ${result.to}${from}。` + (result.status === 'handed_over_with_issues' ? '交接后自检有问题，见下方各项。' : '') +
          (result.steps?.autoContinue === 'manual_required' ? `请在界面把旧会话 ${result.from} 的“自动继续”开关关掉。` : '');
      }
      if (result.status === 'queued') {
        return `已排队：${result.from} 当前回复结束后自动交接${result.alreadyQueued ? '（已在排队，不重复排队）' : ''}${from}。期间点停止会取消这次交接。`;
      }
      if (result.status === 'cancelled') return `已取消排队的交接：${result.from}，${handoverReason(result)}`;
      if (result.status === 'rolled_back') {
        return `交接已自动撤回：${{ delivery_failed: '交接单没能送到新会话', successor_goal_failed: '新会话的目标没能建立' }[result.rollback?.reason] || '交接没有完成'}，` +
          `${result.from} 恢复原状，${result.to} 不再作为继任会话${from}。`;
      }
      if (result.status === 'reverted') {
        return `已撤回：${result.from} 恢复派活，${result.to} 的目标已暂停${from}。` +
          (result.warning === 'parallel_sessions' ? '两个会话都已开工，请决定保留哪一个，另一个停下。' : '');
      }
      return `${result.from || '会话'}${result.to ? ` → ${result.to}` : ''} 没有执行：${handoverReason(result)}`;
    }

    const engineName = engine => engine === 'gemini' ? 'Gemini' : 'Codex';
    const codexDefault = '跟随 Codex 配置';
    const pausedHint = '自动核验、补派和手动核验均已暂停。规划端仍须按执行报告逐条验收，通过后标记为未核验。';
    const crossEngineBlock = settings => settings.verifyPaused ? '核验已暂停'
      : settings.verifyEngine ? `核验引擎固定为 ${engineName(settings.verifyEngine)}`
      : settings.lockEngine ? '执行引擎已锁定' : !settings.gemini ? '未配置 Gemini' : '';

    function verificationRoute(settings, source) {
      const engine = settings.verificationEngines[source];
      const same = source === engine;
      if (engine === 'gemini') {
        const { gemini } = settings;
        if (!gemini) return 'Gemini（未配置，无法派单）';
        const model = gemini.executionModel || '模型由 agy 决定';
        const effort = gemini.executionEffort || '由 agy 决定';
        return ['Gemini', same && !gemini.forceModel ? `模型沿用原单（未指定时${gemini.executionModel ? `用 ${model}` : '由 agy 决定'}）` : model,
          same && !gemini.forceEffort ? `思考沿用原单（未指定时${gemini.executionEffort ? `用 ${effort}` : effort}）` : `思考 ${effort}`].join(' · ');
      }
      const effort = settings.verifyEffort || settings.readOnlyEffort;
      return ['Codex', settings.verifyModel || (same && !settings.modelAB ? '模型沿用原单' : settings.model || codexDefault),
        same && !effort ? '思考沿用原单' : `思考 ${effort || settings.effort || codexDefault}`,
        same && !settings.verifyServiceTier ? '速度沿用原单' : `速度 ${settings.verifyServiceTier || settings.serviceTier || codexDefault}`].join(' · ');
    }

    function Status({ status, attention, errors = {}, messages = {}, busy = '', doctor, onRefresh, onReload, onCancel, onDoctor }) {
      const runtime = status?.runtime;
      const pending = runtime?.pending_settings;
      const activeSettings = status?.settings;
      const roots = activeSettings?.roots || [];
      const unknownConfig = activeSettings?.unknownConfig || [];
      const profileError = runtime?.profile_error ? '无法读取已保存的设置，请联系维护者检查设置文件后刷新。' : '';
      const loadedError = runtime?.loaded_error ? '无法读取当前运行版本，请刷新；仍然失败请联系维护者。' : '';
      function statusRow(label, value, hint) {
        return h('div', { className: 'dcc-status', key: label }, h('div', null, h('strong', null, `${label}：`), value), h('small', null, hint));
      }
      function routingRows(settings) {
        const { gemini, lockEngine, modelAB, verifyEngine, verifyPaused } = settings;
        const useGemini = settings.defaultEngine === 'gemini';
        const missing = useGemini && !gemini;
        const model = useGemini ? gemini?.executionModel || '由 agy 决定'
          : modelAB ? `A/B ${modelAB.models.join(' / ')}（首个占 ${Number((modelAB.share * 100).toFixed(2))}%）` : settings.model || codexDefault;
        const effort = useGemini ? gemini?.executionEffort : settings.effort;
        const crossBlock = crossEngineBlock(settings);
        const fallbackBlock = lockEngine ? '执行引擎已锁定' : !gemini ? '未配置 Gemini' : settings.geminiFallback === false ? '接替已关闭'
          : status.geminiAccount?.error ? '默认模型账号池预检未通过' : '';
        const quotaBlock = fallbackBlock || (!settings.allowHostAccess && '未开启主机访问');
        return h('div', null,
          statusRow('新任务默认引擎', engineName(settings.defaultEngine) + (missing ? '（未配置，无法派单）' : ''),
            '以下是当前生效的新任务默认值。单次指定、对话设置和接替后的实际参数见最近任务。'),
          statusRow('当前模型', missing ? '不可用' : model, useGemini
            ? `${gemini?.forceModel ? '已锁定，忽略规划端指定的模型' : '规划端可逐单指定模型'}。对话指定的 Gemini 模型可替换执行默认值。`
            : modelAB ? '未指定模型的新单按任务编号分配，核验不参与分流。' : '规划端可逐单指定 Codex 模型。'),
          statusRow('思考程度', missing ? '不可用' : EFFORTS.find(([value]) => value === effort)?.[1] || effort || (useGemini ? '由 agy 决定' : codexDefault),
            useGemini ? `${gemini?.forceEffort ? '档位已锁定，续接也使用配置。' : ''}Gemini 新单忽略规划端指定的档位。`
              : `写入 ${effort || codexDefault}，只读 ${settings.readOnlyEffort || effort || codexDefault}。` +
                ({ config: '已配置的档位锁定。', 'raise-only-listed': '提高已配置的档位需说明指定原因。' }[settings.effortOverride] || '规划端可逐单调整。')),
          statusRow('速度档', useGemini ? '不适用' : settings.serviceTier || codexDefault, '速度档仅用于 Codex。'),
          statusRow('锁定执行引擎', lockEngine ? `已锁定为 ${engineName(settings.defaultEngine)}` : '未锁定',
            lockEngine ? '新任务和续接忽略规划端指定的引擎。固定核验引擎优先于此锁。' : '新任务可指定引擎，续接默认沿用原单引擎。'),
          verifyPaused ? statusRow('核验状态', '核验已暂停', pausedHint)
            : statusRow('自动核验', settings.autoVerify === 'off' ? '已关闭' : '按规则触发', '关闭自动核验后仍可手动核验。'),
          !verifyPaused && settings.verificationEngines ? ['codex', ...(gemini ? ['gemini'] : [])].map(source =>
            statusRow(`${engineName(source)} 任务核验`, verificationRoute(settings, source),
              verifyEngine ? `固定核验引擎为 ${engineName(verifyEngine)}，规划端不能改选。`
                : lockEngine ? '核验使用锁定的执行引擎。' : '按原单引擎选择默认核验路线，规划端可指定核验引擎。')) : null,
          statusRow('核验换另一引擎', crossBlock ? `不生效（${crossBlock}）` : settings.crossEngineVerify === false ? '已关闭' : '已开启',
            '生效时，Codex 与 Gemini 默认互相核验。'),
          statusRow('Codex 失败转 Gemini', fallbackBlock ? `不可用（${fallbackBlock}）` : '已开启（有条件）',
            '仅限符合接替条件且确认没有写入的失败任务。模型拒答和接替单不再接替。'),
          statusRow('Codex 额度用尽转 Gemini', quotaBlock ? `不可用（${quotaBlock}）` : '有条件可用',
            '任务须使用主机访问和 Windows 盘符目录。显式指定 Codex 的新单和原线程 resume 不改派。'));
      }
      const runtimeState = pending ? ['有修改等待生效', '当前任务仍使用下方显示的运行设置。'] : {
        synchronized: ['已生效', '当前运行的版本与已保存的版本一致。'],
        pending: ['等待生效', '已保存的版本还没有完全用于当前运行。'],
        unknown: ['暂时无法确认', '请查看下面的读取情况，再决定是否重新加载。'],
      }[runtime?.state] || ['暂时无法确认', '还没有读到可用的运行状态。'];
      return h('section', { 'aria-label': '运行状态' },
          h('div', { className: 'dcc-row' }, h('h3', null, '运行状态'),
            h(Button, { size: 'sm', disabled: !!busy, onClick: onRefresh }, '刷新状态')),
          h('p', { className: 'dcc-muted' }, '每 7 秒查看运行状态和在跑的任务。约每 28 秒刷新任务、关注数及有变化的提示词和写作记录。保留未保存的输入。'),
          h(Message, { text: errors.status, error: true }),
          errors.status && status ? h('small', null, '下面保留的是上次成功读取的状态。') : null,
          !status ? h('p', null, errors.status ? '暂时读不到运行状态。' : '正在读取运行状态…') : null,
          status ? h('div', null,
            statusRow('生效情况', runtimeState[0], runtimeState[1]),
            statusRow('正在运行的版本', runtime?.loaded?.version || '未读到', '这是本次运行实际使用的插件版本。'),
            activeSettings ? routingRows(activeSettings) : statusRow('任务路由', '未读到', '请刷新状态。'),
            statusRow('自动回答 Codex 的问题', activeSettings ? activeSettings.plannerAnswers ? '已开启' : '已关闭' : '未读到', '打开后 DeepSeek 会替你回答 Codex 的问题并继续干活，不再等你'),
            statusRow('规划端读取范围', activeSettings ? activeSettings.plannerReads === 'products' ? '只读 Codex 的产物' : '不限制读取' : '未读到', '这是当前正在生效的读取范围。'),
            statusRow('额外允许读取的路径', activeSettings ? `${activeSettings.plannerReadAllowCount ?? 0} 条` : '未读到', '这里只显示数量，需要修改时请编辑插件配置。'),
            statusRow('Gemini', activeSettings ? activeSettings.gemini ? '已配置' : '未配置' : '未读到',
              '配置后可以让 Gemini 写教程和文档，也可以按单把任务交给 Gemini 执行。'),
            activeSettings?.gemini ? h('div', null,
              statusRow('Gemini 同时运行', activeSettings.maxGeminiRunningJobs ? `最多 ${activeSettings.maxGeminiRunningJobs} 单` : '不限制', '同时在跑的 Gemini 任务超过这个数时，新任务排队。'),
              statusRow('Gemini 账号', !activeSettings.gemini.accountPool ? '本机默认登录' : status.geminiAccount?.error ? '账号池不可用'
                : status.geminiAccount ? `pool.json 首选：${status.geminiAccount.alias || status.geminiAccount.id}` : '未读到',
                activeSettings.gemini.accountPool ? 'pool.json 里当前激活、可用的账号，只作参考：每单实际用哪个账号由 DSH 的 dsh-agy-link 在启动时租出；续接原会话时回到原来的账号。' : '使用本机默认用户目录里登录的 agy 账号。'),
              status.geminiAccount?.error ? h(Message, { error: true, text: status.geminiAccount.error }) : null) : null,
            status.pending ? statusRow('待处理记录', `暂存通知 ${status.pending.heldNotices} 条，上次加载前未完成的自检 ${status.pending.previousSelftests ?? '未知'} 项`,
              '暂存通知等待原会话接收。旧自检可重新发起，原记录保留。') : null,
            statusRow('建议交接的会话', !status.history ? '未读到' : !status.history.threshold ? '提示已关闭'
              : status.history.sessions.filter((s) => s.suggest).map((s) => `${s.sessionId}（${s.messages} 条消息）`).join('、') || '暂无',
              `消息数超过 ${status.history?.threshold || '设定值'} 条的会话每一步都会变慢，可以在下方“会话交接”里交接到新会话。`),
            statusRow('护栏工作区', !activeSettings ? '未读到' : roots.includes('*') ? '所有会话' : roots.length ? roots.join('、') : '未启用护栏',
              '在这些目录里的会话，规划端不能直接改文件，改动交给 Codex。'),
            statusRow('主机访问', !activeSettings ? '未读到' : !activeSettings.allowHostAccess ? '未开启'
              : activeSettings.defaultHostAccess ? '已开启且默认使用' : '已开启，需逐单指定', '主机访问让 Codex 能启动 Windows 程序。'),
            activeSettings?.allowHostAccess ? h('p', { className: 'dcc-warn', role: 'status' },
              `使用主机访问的任务里，Codex 不在沙箱内运行，对整台机器有完全访问权限${activeSettings.defaultHostAccess ? '；当前每一单默认使用。' : '。'}`) : null,
            unknownConfig.length ? h(Message, { error: true, text: `未识别的配置项：${unknownConfig.join('、')}。这些配置没有生效，请核对拼写。` }) : null,
            statusRow('正在执行的任务', runtime?.active_tasks ?? '未读到', 'Codex 活任务数量；等空闲会同时等待 DeepSeek 会话的当前回合结束。'),
            statusRow('正在运行的 DeepSeek 会话回合', runtime?.active_sessions ?? '未读到', '统计所有会话中正在进行的回合，包括等待模型回复的会话。'),
            statusRow('最近 24 小时内需要关注的任务', attention ?? (errors.attention ? '未读到' : '正在读取…'), '只统计最近 24 小时内开始、需要你查看的任务。'),
            h(Message, { text: errors.attention, error: true }),
            h(Message, { text: profileError, error: true }), h(Message, { text: loadedError, error: true }),
            h('details', null, h('summary', null, '更多运行信息'),
              statusRow('加载时间', runtime?.loaded?.loadedAt ? new Date(runtime.loaded.loadedAt).toLocaleString('zh-CN') : '未读到', '这是当前运行版本的加载时间。'),
              statusRow('已保存的版本', runtime?.source?.version || '未读到', '这是磁盘上可供下一次加载的插件版本。'),
              statusRow('重新加载', runtime?.can_reload ? '现在可以操作' : '暂时不能操作', '只有服务确认可以加载时，下面的按钮才可用。'),
              statusRow('设置读取', profileError ? '有错误，见上方提示' : '未发现错误', '读取已保存设置遇到的问题会显示在折叠外。'),
              statusRow('运行版本读取', loadedError ? '有错误，见上方提示' : '未发现错误', '读取当前运行版本遇到的问题会显示在折叠外。')),
            runtime?.active_error ? h(Message, { error: true, text: '无法确认正在执行的任务数量，请刷新后重试；仍然失败请联系维护者。' }) : null,
            runtime?.sessions_error ? h(Message, { error: true, text: '无法确认正在运行的 DeepSeek 会话回合，不能执行等空闲重载。请刷新后重试；仍然失败请联系维护者。' }) : null) : null,
          runtime?.idle_wait ? h(Message, { error: runtime.idle_wait.status === 'timed_out',
            text: idleWaitText(runtime, pending ? '自动生效' : '自动重新加载') }) : null,
          pending ? h('div', { className: 'dcc-status' },
            h(Message, { text: pending.awaiting_load ? '设置已写入，等待加载生效。' : pending.error ? '设置已保存，但未能生效。'
              : runtime.idle_wait ? '设置已保存，等待空闲后自动生效。' : `已保存，${idleWaitText(runtime, '自动生效')}` }),
            h('small', null, pending.awaiting_load ? '设置已经写入，不能再撤销。请刷新运行状态确认是否生效。' : '待生效修改尚未用于当前任务。可以继续修改设置后保存，也可以撤销。'),
            pending.error ? h(Message, { error: true, text: `待生效设置未能生效：${pendingError(pending.error)} ${pending.awaiting_load ? '请刷新状态，仍未生效请联系维护者。' : '可修改设置后重新保存，或撤销这次修改。'}` }) : null,
            !pending.awaiting_load ? h(Button, { size: 'sm', disabled: !!busy, onClick: onCancel }, '撤销这次修改') : null) : null,
          h(Button, { variant: 'outline', disabled: !!busy || !!errors.status || !runtime?.can_reload,
            onClick: onReload }, busy === 'reload' ? '正在重新加载…' : '重新加载插件（等任务结束）'),
          h('small', null, '等 Codex 活任务和所有 DeepSeek 会话的当前一轮结束后重载，最长等 10 分钟；超时不强制重载，请重新请求。'),
          h(Message, { text: messages.reload }), h(Message, { text: errors.reload, error: true }),
          onDoctor ? h('div', { className: 'dcc-actions' },
            h(Button, { size: 'sm', disabled: !!busy, onClick: onDoctor }, '环境自检'),
            h('small', null, '只读检查 Codex 运行环境，不启动任务；点一次查一次。'),
            h(Message, { text: messages.doctor }), h(Message, { text: errors.doctor, error: true }),
            doctor ? h('ul', { className: 'dcc-jobs', 'aria-label': '环境自检结果' }, ...(doctor.checks || []).map((check) => {
              // 用 API Key 或自定义提供方时没有 auth.json，属于正常情况。
              const hint = !check.ok && check.name === 'codex_auth';
              return h('li', { key: check.name, className: check.ok || hint ? 'dcc-muted' : 'dcc-error' },
                `${check.name}：${check.ok ? '通过' : hint ? '提示' : '未通过'}${check.detail ? ` — ${check.detail}` : ''}`,
                hint ? h('small', null, '没有检测到登录文件；用 API Key 或自定义提供方时属于正常。') : null);
            })) : null) : null);
    }

    const isMissingReportError = (err) => /这一单没有这份内容/.test(String(err?.message ?? err ?? ''));

    function Report({ jobId, refreshKey, onClose, selftest, onSelftestMissing, executor }) {
      const [document, setDocument] = useState(null);
      const [pageIndex, setPageIndex] = useState(0);
      const [raw, setRaw] = useState(false);
      const [error, setError] = useState('');
      const [loading, setLoading] = useState(true);
      const [revision, setRevision] = useState(0);
      const [artifact, setArtifact] = useState('report');
      const life = useRef(null);
      const page = document?.pages[pageIndex];
      useEffect(() => {
        const controller = new AbortController();
        life.current = controller;
        setLoading(true);
        setError('');
        setDocument(null);
        setPageIndex(0);
        loadReport(jobId, controller.signal, selftest?.read || api, artifact)
          .then((value) => { if (!controller.signal.aborted) setDocument(value); })
          .catch((err) => {
            if (controller.signal.aborted) return;
            if (selftest && isMissingReportError(err)) {
              setDocument({ pages: [], report: null, missing: true });
              return;
            }
            setError(userError(err.message));
          })
          .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
      }, [jobId, revision, artifact]);
      useEffect(() => {
        if (document?.pending && !selftest) setRevision((value) => value + 1);
      }, [refreshKey]);
      useEffect(() => {
        if (loading) return;
        if (selftest && document?.missing && onSelftestMissing) {
          onSelftestMissing(jobId);
          return;
        }
        selftest?.finish();
      }, [loading, selftest, document?.missing]);
      async function nextPage() {
        if (document.pages[pageIndex + 1]) { setPageIndex(pageIndex + 1); return; }
        const controller = life.current;
        setLoading(true);
        setError('');
        try {
          const next = await api(reportPath(jobId, page.next_offset, artifact), controller.signal);
          if (!controller.signal.aborted) {
            setDocument((old) => ({ ...old, pages: [...old.pages, { ...next, offset: page.next_offset }] }));
            setPageIndex(pageIndex + 1);
          }
        } catch (err) { if (!controller.signal.aborted) setError(userError(err.message)); }
        finally { if (!controller.signal.aborted) setLoading(false); }
      }
      const readable = document?.report && !raw;
      const pending = document?.pending;
      const missing = document?.missing;
      return h('div', { className: 'dcc-actions', 'data-dcc-report': jobId },
        h('div', { className: 'dcc-row' },
          h('strong', null, readable || pending ? '任务报告' : `任务报告 · 第 ${pageIndex + 1} 页`),
          document?.report ? h(Button, { size: 'sm', onClick: () => setRaw((value) => !value) }, raw ? '查看易读报告' : '查看原文') : null,
          h(Button, { size: 'sm', onClick: onClose }, '收起报告')),
        selftest ? null : h('div', { className: 'dcc-row', role: 'group', 'aria-label': '查看内容' },
          ...ARTIFACTS.map(([value, label]) => h(Button, { key: value, size: 'sm', variant: artifact === value ? 'primary' : 'ghost',
            'aria-pressed': artifact === value, onClick: () => setArtifact(value) }, label))),
        h('small', null, `任务编号：${jobId}。${pending || missing ? '' : readable ? '已读完报告。' : '原文每页最多 8000 字符，可翻页查看。'}`),
        document?.tooLarge ? h('small', null, '报告超过 262144 字符，仅提供原文分页。') : null,
        document && !pending && !missing && !document.report && !document.tooLarge && artifact === 'report' ? h('small', null, '这份报告不支持易读视图，以下显示原文。') : null,
        h(Message, { text: error, error: true }),
        loading ? h('p', { role: 'status' }, '正在读取报告…') : null,
        pending ? h('p', { role: 'status', 'data-dcc-report-pending': true }, '这个任务还在运行，报告会在任务结束后生成。') : null,
        missing && !onSelftestMissing ? h('p', { role: 'status', 'data-dcc-report-skipped': true }, '这一单没有报告内容，已跳过。') : null,
        readable ? h(ReadableReport, { report: document.report, acceptance: document.pages[0].acceptance, executor }) : page ? h('pre', { className: 'dcc-report', tabIndex: 0, 'aria-label': '本页报告全文' }, page.text || '这一页还没有输出。') : null,
        h('div', { className: 'dcc-row' },
          !readable && !pending ? h(Button, { size: 'sm', disabled: loading || pageIndex === 0, onClick: () => setPageIndex((v) => v - 1) }, '上一页') : null,
          !readable && !pending ? h(Button, { size: 'sm', disabled: loading || !page || page.eof || !(page.next_offset > page.offset), onClick: nextPage }, '下一页') : null,
          h(Button, { size: 'sm', disabled: loading, onClick: () => setRevision((v) => v + 1) }, '刷新报告'),
          !readable && page?.eof ? h('small', null, '已到当前输出末尾；任务运行中可刷新报告。') : null));
    }

    function writingUsage(entry) {
      const counts = (entry.attempt_usage ?? [entry.usage]).map(usage => usage?.total_tokens ??
        (usage?.input_tokens != null && usage?.output_tokens != null ? usage.input_tokens + usage.output_tokens : null));
      const known = counts.filter(Number.isFinite);
      if (!known.length) return entry.attempts > 0 ? '用量未知' : '';
      return `已记录 ${known.reduce((sum, count) => sum + count, 0)} token${known.length < counts.length ? '（部分用量未知）' : ''}`;
    }

    function Panel({ selftest } = {}) {
      const [status, setStatus] = useState(null);
      const [attention, setAttention] = useState(null);
      const [settings, setSettings] = useState(null);
      const [edits, setEdits] = useState({});
      const [jobs, setJobs] = useState(null);
      const [filter, setFilter] = useState('all');
      const [jobOffsets, setJobOffsets] = useState([0]);
      const jobOffset = jobOffsets[jobOffsets.length - 1];
      // 两份提示词（planner / executor）共用一套状态：已保存的原文、未保存的草稿、展开的备份列表。
      const [prompts, setPrompts] = useState({});
      const [drafts, setDrafts] = useState({});
      const [backups, setBackups] = useState({});
      const [injected, setInjected] = useState(null);
      const [search, setSearch] = useState('');
      const [searchDraft, setSearchDraft] = useState('');
      const [gemini, setGemini] = useState(null);
      const [doctor, setDoctor] = useState(null);
      const [session, setSession] = useState({});
      const [confirmSession, setConfirmSession] = useState(null);
      // 正在走回滚流程的任务：先检查（checked 之前只有 id），通过后再确认。
      const [rollback, setRollback] = useState(null);
      const [sessionResults, setSessionResults] = useState(null);
      const [errors, setErrors] = useState({});
      const [messages, setMessages] = useState({});
      const [busy, setBusy] = useState('');
      const [confirmJob, setConfirmJob] = useState(null);
      const [confirmApply, setConfirmApply] = useState(false);
      const [reportJob, setReportJob] = useState(null);
      const [reportSkipped, setReportSkipped] = useState(false);
      const [revision, setRevision] = useState(0);
      const [overviewOpen, setOverviewOpen] = useState(false);
      const [overviewData, setOverviewData] = useState(null);
      const [overviewLoading, setOverviewLoading] = useState(false);
      const [overviewError, setOverviewError] = useState('');
      const life = useRef(null);
      const mutation = useRef(false);
      const generation = useRef(0);
      const loadedVersions = useRef({});
      const selftestCandidates = useRef(null);
      const selftestCandidateIndex = useRef(0);

      useEffect(() => {
        const controller = new AbortController();
        life.current = controller;
        return () => { controller.abort(); life.current = null; };
      }, []);

      useEffect(() => {
        const controller = new AbortController();
        let timer, round = 0, running = false;
        async function refresh() {
          // 页面不可见时不读取，只排下一轮；自检在离屏节点里只读一次，不受此限制。
          if (!mutation.current && (selftest || !globalThis.document?.hidden)) {
            const version = generation.current;
            // A poll started before a save must not replace the newly saved values.
            const fresh = () => !controller.signal.aborted && version === generation.current && !mutation.current;
            async function read(key, route, update) {
              try {
                const value = await (selftest?.read || api)(route, controller.signal);
                if (!fresh()) return;
                update(value);
                setErrors((old) => ({ ...old, [key]: '' }));
                return value;
              } catch (error) {
                if (fresh()) setErrors((old) => ({ ...old, [key]: userError(error.message) }));
              }
            }
            // /jobs 和 /attention 各启动一次 wsl.exe：只有状态每轮读，其余首轮读、之后每 4 轮读一次；有任务在跑时任务列表每轮读。
            const full = round++ % 4 === 0;
            const readPlanner = (value) => {
              setPrompts((old) => ({ ...old, planner: value.text }));
              setInjected(value.injected ?? null);
            };
            const statusRead = read('status', '/status', (value) => {
              setStatus(value);
              if (value.settings && !selftest) {
                setSettings(value.settings);
                setErrors((old) => old.settings ? { ...old, settings: '' } : old);
              }
            });
            const reads = [
              statusRead,
              (full || running) && read('jobs', `/jobs?filter=${filter}&offset=${jobOffset}${search ? `&q=${encodeURIComponent(search)}` : ''}`, (value) => {
                running = value.jobs.some((job) => (job.execution_status || job.status) === 'running');
                setJobs(value);
              }),
              full && read('attention', '/attention', (value) => setAttention(value.total)),
            ];
            if (selftest) {
              reads.push(read('settings', '/settings', setSettings), read('prompt', '/prompt', readPlanner));
            } else if (full) {
              const latest = await statusRead;
              if (!fresh()) return;
              const current = latest?.settings ?? await read('settings', '/settings', setSettings);
              if (!fresh()) return;
              function readChanged(key, path, update) {
                const stamp = latest?.resourceVersions?.[key];
                if (Object.hasOwn(loadedVersions.current, key) && loadedVersions.current[key] === stamp) return;
                reads.push(read(key, path, (value) => {
                  update(value);
                  loadedVersions.current[key] = stamp;
                }));
              }
              readChanged('prompt', '/prompt', readPlanner);
              readChanged('executor', '/prompt?kind=executor', (value) => setPrompts((old) => ({ ...old, executor: value.text })));
              if (current?.gemini) readChanged('gemini', '/gemini', (value) => setGemini(value.entries || []));
            }
            await Promise.all(reads);
          }
          if (!controller.signal.aborted && !selftest) timer = setTimeout(refresh, 7000);
        }
        refresh();
        return () => { controller.abort(); clearTimeout(timer); };
      }, [filter, revision, jobOffset, search]);

      useEffect(() => {
        if (!selftest || selftestCandidates.current !== null || !['status', 'settings', 'jobs', 'prompt', 'attention'].every((key) => Object.hasOwn(errors, key))) return;
        const list = jobs?.jobs || [];
        const finished = list.filter((job) => ['completed', 'failed', 'cancelled'].includes(job.execution_status || job.status));
        const others = list.filter((job) => !['completed', 'failed', 'cancelled'].includes(job.execution_status || job.status));
        const candidates = [...finished, ...others];
        selftestCandidates.current = candidates;
        selftestCandidateIndex.current = 0;
        if (candidates.length) setReportJob(candidates[0].job_id);
        else selftest.finish();
      }, [selftest, errors, jobs]);

      useEffect(() => {
        if (selftest && reportSkipped) selftest.finish();
      }, [selftest, reportSkipped]);

      function selectJobPage(offsets) {
        generation.current += 1;
        setJobOffsets(offsets);
        setJobs(null);
        setConfirmJob(null);
        setErrors((old) => ({ ...old, jobs: '' }));
      }

      async function mutate(key, path, body, success) {
        if (selftest || mutation.current || !life.current) return;
        const controller = life.current;
        mutation.current = true;
        generation.current += 1;
        setBusy(key);
        setMessages((old) => ({ ...old, [key]: '' }));
        setErrors((old) => ({ ...old, [key]: '' }));
        try {
          const value = await api(path, controller.signal, body);
          if (!controller.signal.aborted) success(value);
        } catch (err) {
          if (!controller.signal.aborted) {
            const kind = { promptSave: 'planner', executorSave: 'executor' }[key];
            if (err.saved && kind) { setPrompts((old) => ({ ...old, [kind]: body.text })); setDrafts((old) => ({ ...old, [kind]: null })); }
            setErrors((old) => ({ ...old, [key]: err.saved
              ? `内容已保存，但后续处理没有完成：${userError(err.message)} 请查看运行状态，草稿已保留。`
              : userError(err.message) }));
          }
        } finally {
          mutation.current = false;
          if (!controller.signal.aborted) { setBusy(''); setRevision((v) => v + 1); }
        }
      }

      // 点击才读一次的只读请求（备份、环境自检、最近结果）；不进轮询，自检渲染里不发。
      async function fetchOnce(key, path, apply) {
        if (selftest || !life.current) return;
        const controller = life.current;
        setErrors((old) => ({ ...old, [key]: '' }));
        setMessages((old) => ({ ...old, [key]: '正在读取…' }));
        try {
          const value = await api(path, controller.signal);
          if (!controller.signal.aborted) apply(value);
        } catch (err) {
          if (!controller.signal.aborted) setErrors((old) => ({ ...old, [key]: userError(err.message) }));
        } finally {
          if (!controller.signal.aborted) setMessages((old) => ({ ...old, [key]: '' }));
        }
      }

      function acceptSettings(patch, value) {
        const result = value.runtime;
        const waiting = result?.status === 'waiting_for_idle';
        if (!waiting) setSettings((old) => mergeSettings(old, patch));
        setStatus((old) => ({ ...old, runtime: { ...old?.runtime, ...result,
          pending_settings: result?.pending_settings ?? null } }));
        setEdits({});
        setConfirmApply(false);
        const text = waiting ? ''
          : result?.status === 'reloaded' || result?.status === 'already_current' ? '设置已保存并生效。'
            : '设置已保存，但还没有确认生效。请刷新运行状态查看。';
        setMessages((old) => ({ ...old, settingsSave: text }));
      }

      const runtime = status?.runtime;
      const pending = runtime?.pending_settings;
      const editingSettings = mergeSettings(settings, pending?.changes);
      const lockEngine = edits.lockEngine ?? editingSettings.lockEngine;
      const crossBlock = crossEngineBlock({ ...editingSettings, lockEngine });
      let patch = {};
      let validation = '';
      let dirty = false;
      if (settings) {
        try {
          patch = pendingPatch(settings, pending, edits);
          dirty = Object.keys(settingsPatch(editingSettings, edits)).length > 0;
        }
        catch (err) { validation = err.message; }
      }
      dirty ||= !!validation;
      function cancelPending(clearDraft = false) {
        return mutate('settingsSave', '/settings/cancel', {}, () => {
          setStatus((old) => ({ ...old, runtime: { ...old?.runtime, pending_settings: null, idle_wait: null } }));
          setConfirmApply(false);
          if (clearDraft) setEdits({});
          setMessages((old) => ({ ...old, settingsSave: '已撤销待生效修改，当前运行设置不变。' }));
        });
      }
      function saveSettings(now = false) {
        if (!Object.keys(patch).length) return cancelPending(true);
        return mutate('settingsSave', now ? '/settings/apply' : '/settings', now ? { changes: patch, confirm: true } : patch,
          (value) => acceptSettings(patch, value));
      }
      const edit = (key, value) => {
        setConfirmApply(false);
        setEdits((old) => ({ ...old, [key]: value }));
        setMessages((old) => ({ ...old, settingsSave: '' }));
        setErrors((old) => ({ ...old, settingsSave: '' }));
      };
      function field(key, label, hint, options, disabled = false) {
        const value = Object.hasOwn(edits, key) ? edits[key] : fieldValue(editingSettings, key);
        const control = options
          ? h('select', { value: displayValue(value), disabled: !!busy || disabled, onChange: (event) => edit(key, event.target.value) },
            !options.some(([v]) => v === displayValue(value)) ? h('option', { value: displayValue(value), disabled: true }, value ? '当前值不在列表中，请重新选择' : '请选择') : null,
            ...options.map(([v, label]) => h('option', { key: v, value: v }, label)))
          : h(Input, { value: displayValue(value), disabled: !!busy,
            type: NUMBERS[key] ? 'number' : 'text',
            ...(NUMBERS[key] ? { min: 0, step: 'any' } : { maxLength: 80, spellCheck: false }),
            onChange: (event) => edit(key, event.target.value) });
        return h('label', { className: 'dcc-field', key }, h('span', null, label), control, h('small', null, hint));
      }
      const listDraft = (key) => Object.hasOwn(edits, key) ? edits[key] : (fieldValue(editingSettings, key) || []).join('\n');
      function listField(key, label, hint) {
        return h('label', { className: 'dcc-field', key }, h('span', null, label),
          h('textarea', { className: 'dcc-short', value: listDraft(key), disabled: !!busy, spellCheck: false,
            onChange: (event) => edit(key, event.target.value) }), h('small', null, hint));
      }
      const allowDraft = settings ? listLines(listDraft('allowTools')) : [];
      const diffText = { empty: '没有文件改动', skipped: '这一单没有记录改动 diff', not_git: '任务目录不是 git 仓库，没有记录改动 diff',
        too_large: '改动太大，没有记录 diff' };
      const executionText = { running: '运行中', completed: '已结束', failed: '执行失败', cancelled: '已取消', unknown: '状态待确认' };
      const pageJobs = jobs?.jobs ?? [];
      const verificationText = { unreviewed: '未核验', verified: '已通过', report_accepted: '未核验（核验已暂停）', needs_changes: '待修正', accepted_deviations: '已接受偏差', invalid: '记录异常' };
      const phaseText = { lock_wait: '排队等待目录写锁', preparing: '准备任务环境', engine_wait: '排队等待 Gemini 名额', waiting_proxy: '等待本机代理恢复', codex_running: 'Codex 执行中', codex_reconnecting: '正在重连' };
      const when = (value) => new Date(value).toLocaleString('zh-CN');

      // 规划提示词和给 Codex 的固定要求共用这一段界面；planner 沿用原有的请求体。
      function promptSection(kind, title, intro, label, longHint) {
        const readKey = kind === 'planner' ? 'prompt' : 'executor', saveKey = `${readKey}Save`, backupKey = `${readKey}Backups`;
        const saved = prompts[kind] ?? null, draft = drafts[kind] ?? null;
        const value = draft === null ? saved ?? '' : draft;
        const dirty = saved !== null && value !== saved;
        const count = effectiveLength(value);
        const list = backups[kind];
        const setDraft = (text) => setDrafts((old) => ({ ...old, [kind]: text }));
        return h('section', { 'aria-label': title }, h('h3', null, title),
          h('p', { className: 'dcc-muted' }, intro),
          h(Message, { text: errors[readKey], error: true }),
          kind === 'planner' && injected !== null ? h('small', null, injected ? '已注入系统提示词。'
            : '未注入系统提示词：宿主没有提供系统提示词服务，这段内容当前不会生效。') : null,
          h('label', { className: 'dcc-field' }, h('span', null, label),
            h('textarea', { value, disabled: saved === null || !!busy,
              placeholder: saved === null ? (errors[readKey] ? '暂时无法读取。' : '正在读取…') : '在这里填写，也可以留空。',
              onChange: (event) => { setDraft(event.target.value); setMessages((old) => ({ ...old, [saveKey]: '' })); setErrors((old) => ({ ...old, [saveKey]: '' })); } })),
          h('small', null, `有效字数：${count}（不含注释和首尾空白）`),
          count > 4000 ? h(Message, { text: longHint }) : null,
          h('div', { className: 'dcc-row dcc-actions' },
            h(Button, { variant: 'primary', disabled: !!busy || !dirty,
              onClick: () => mutate(saveKey, '/prompt', kind === 'planner' ? { text: value } : { text: value, kind }, () => {
                setPrompts((old) => ({ ...old, [kind]: value })); setDraft(null);
                setBackups((old) => ({ ...old, [kind]: null }));
                setMessages((old) => ({ ...old, [saveKey]: `${title}已保存。` }));
              }) }, busy === saveKey ? '正在保存…' : `保存${title}`),
            h(Button, { disabled: !!busy || !dirty, onClick: () => { setDraft(null); setErrors((old) => ({ ...old, [saveKey]: '' })); } },
              kind === 'planner' ? '放弃提示词更改' : '放弃固定要求的更改'),
            dirty ? h('small', null, kind === 'planner' ? '有未保存的提示词。' : '有未保存的固定要求。') : null),
          h(Message, { text: messages[saveKey] }), h(Message, { text: errors[saveKey], error: true }),
          h('div', { className: 'dcc-actions' },
            h(Button, { size: 'sm', disabled: saved === null, onClick: () => list ? setBackups((old) => ({ ...old, [kind]: null }))
              : fetchOnce(backupKey, `/prompt/backups?kind=${kind}`, (result) => setBackups((old) => ({ ...old, [kind]: result.backups || [] }))) },
            list ? '收起历史备份' : '查看历史备份'),
            h('small', null, '每次保存前自动备份，保留最近 10 份。'),
            h(Message, { text: messages[backupKey] }), h(Message, { text: errors[backupKey], error: true }),
            list && !list.length ? h('p', null, '还没有历史备份。') : null,
            list?.length ? h('ul', { className: 'dcc-jobs', 'aria-label': `${title}的历史备份` }, ...list.map((backup) =>
              h('li', { key: backup.name, className: 'dcc-job' },
                h('small', null, `${when(backup.savedAt)} · ${backup.size} 字节`),
                h(Button, { size: 'sm', disabled: !!busy,
                  onClick: () => fetchOnce(backupKey, `/prompt/backup?kind=${kind}&name=${encodeURIComponent(backup.name)}`, (result) => {
                    setDraft(result.text);
                    setMessages((old) => ({ ...old, [saveKey]: '已把备份内容放进编辑框，核对后点保存才会生效。' }));
                  }) }, '载入到编辑框')))) : null));
      }

      const sessionField = (key, label, props = {}, control = Input) => h('label', { className: 'dcc-field' }, h('span', null, label),
        h(control, { value: session[key] || '', disabled: !!busy, spellCheck: false, ...props,
          onChange: (event) => { setConfirmSession(null); setSession((old) => ({ ...old, [key]: event.target.value })); } }));
      const sessionSubmit = (key, path, body) => mutate(key, path, body, () => {
        setConfirmSession(null);
        setMessages((old) => ({ ...old, [key]: '请求已提交，稍后点“查看最近结果”确认处理情况。' }));
      });
      const sessionIds = (session.resumeIds || '').split(/[\s,，、]+/).filter(Boolean);
      const resultLines = (label, value) => !value ? [`${label}：暂无结果`]
        : [`${label}（${value.completedAt ? when(value.completedAt) : '时间未知'}）${value.status ? `：${value.status}${value.reason ? ` / ${value.reason}` : ''}` : ''}${value.error ? ` / ${value.error}` : ''}`,
          ...(Array.isArray(value.sessions) ? value.sessions.map((entry) =>
            `${entry.sessionId}：${entry.status} / ${entry.reason}${entry.error ? ` / ${entry.error}` : ''}`) : value.sessionId ? [`会话 ${value.sessionId}`] : [])];

      async function loadPanelOverview() {
        if (selftest) return;
        const signal = life.current?.signal;
        setOverviewLoading(true);
        setOverviewError('');
        try {
          const value = await api('/workspace/overview', signal);
          if (!signal?.aborted) setOverviewData(value);
        } catch (error) {
          if (!signal?.aborted) setOverviewError(userError(error.message, '暂时无法读取项目总览，请稍后重试。'));
        } finally {
          if (!signal?.aborted) setOverviewLoading(false);
        }
      }

      function togglePanelOverview() {
        const next = !overviewOpen;
        setOverviewOpen(next);
        if (next && !overviewLoading) loadPanelOverview();
      }

      return h('div', { className: 'dcc-panel' },
        h('style', null, CSS + OVERVIEW_CSS),
        h(Status, { status, attention, errors, messages, busy, doctor, onRefresh: () => { loadedVersions.current = {}; setRevision((v) => v + 1); },
          onDoctor: selftest ? undefined : () => fetchOnce('doctor', '/doctor', setDoctor),
          onCancel: () => cancelPending(), onReload: () => mutate('reload', '/reload', {}, (value) => {
            setStatus((old) => ({ ...old, runtime: { ...old?.runtime, ...value } }));
            const text = { reloaded: '已重新加载，正在刷新运行状态。', already_current: '当前已经是已保存的版本。',
              unconfirmed: '已请求加载，但还没有确认生效，请刷新运行状态查看。',
              waiting_for_idle: '', failed: '重新加载失败，请刷新运行状态后重试。'
            }[value.status] ?? '服务没有确认加载结果，请刷新运行状态查看。';
            if (value.status === 'failed') setErrors((old) => ({ ...old, reload: text }));
            else setMessages((old) => ({ ...old, reload: text }));
          }) }),

        selftest ? null : h('section', { 'aria-label': '项目总览' },
          h('div', { className: 'dcc-row' },
            h('h3', null, '项目总览'),
            h(Button, { size: 'sm', variant: 'outline', onClick: togglePanelOverview, 'aria-expanded': overviewOpen ? 'true' : 'false' },
              overviewOpen ? '收起总览' : '查看项目总览'),
            overviewOpen ? h(Button, { size: 'sm', disabled: overviewLoading, onClick: loadPanelOverview },
              overviewLoading ? '正在刷新…' : '刷新总览') : null),
          !overviewOpen
            ? h('small', null, '只读查看各项目的全部对话与目的状态（待合并、受阻、等你汇总）；默认收起，点开时按需加载。')
            : h(ProjectOverviewContent, {
                data: overviewData,
                loading: overviewLoading,
                error: overviewError,
                embedded: true,
              })),

        h('section', { 'aria-label': '常用设置' }, h('h3', null, '常用设置'),
          h(Message, { text: errors.settings, error: true }),
          settings ? h('div', null,
            h('div', { className: 'dcc-grid' },
              field('model', 'Codex 模型', '用于 Codex 默认执行。未单独指定核验模型时，也用于核验 Gemini 任务。留空沿用 Codex 配置。'),
              field('effort', '执行时的思考程度', 'Codex 写入任务的默认档位。', [['', '跟随 Codex 配置'], ...EFFORTS]),
              field('readOnlyEffort', '只读任务的思考程度', '用于 Codex 只读任务。未单独指定核验档位时，Codex 核验也用此档。两项均留空时，核验 Codex 任务沿用原单档位。', [['', '跟随执行设置'], ...EFFORTS]),
              field('effortOverride', '单次推理强度覆盖', '控制 Codex 新单能否覆盖写入或只读任务的默认强度。', [['planner', '由规划端指定（默认）'], ['raise-only-listed', '提高强度须填写列明的原因'], ['config', '使用配置强度']]),
              field('serviceTier', '速度档', settings.verifyServiceTier ? `仅用于 Codex 执行，Codex 核验另用 ${settings.verifyServiceTier}。` : '仅用于 Codex。同引擎核验默认沿用原单速度。', [['', '跟随 Codex 配置'], ['default', '标准档（default）'], ['fast', 'fast'], ['ultrafast', 'ultrafast']]),
              field('timeoutSeconds', '任务总超时秒数', '首次尝试、重试和重试间的等待共用整个任务的执行时间，重试不重置计时。留空表示沿用默认。'),
              field('idleTimeoutSeconds', '空闲超时秒数', '单次尝试中，连续多久没有活动才判定卡住。留空表示沿用默认。'),
              field('retries', '自动重试次数', '连接出问题时最多自动重试几次，可填 0；留空表示沿用默认。'),
              field('repeatFailureGuard.minSeconds', '计入失败的最短秒数', '用时达到此值的失败步骤才计数。'),
              field('repeatFailureGuard.failures', '触发拦截的失败次数', '同一步骤达到该次数后，再次运行会被拦下。'),
              field('repeatFailureGuard.windowHours', '重复失败的统计窗口（小时）', '从最后一次失败起保留计数的时长。'),
              field('maxRunningJobs', '同时运行的任务数上限', '达到上限后不再启动新任务；留空表示不限制。'),
              field('lockTimeoutSeconds', '等待其他任务的秒数', '要修改同一目录时，最多等其他任务多久；留空表示不限制，一直等。'),
              field('maxStorageMb', '任务记录占用空间上限（MiB）', '超过上限时会清理最旧的已结束任务记录；留空表示不限制。'),
              field('maxSessionJobs', '每个会话最多派几单', '一个会话累计派出的任务数上限；留空表示不限制。'),
              field('maxSessionTokens', '每个会话的用量上限（token）', '一个会话里 Codex 任务累计用量的上限；留空表示不限制。'),
              field('handoverSuggestMessages', '建议交接的消息数', '会话消息数超过这个值时提示可以交接到新会话（只提示）；0 表示关闭，留空恢复默认 5000。'),
              field('acceptanceWarnAbove', '验收标准条数提醒', '新派活的验收标准超过这么多条时，提醒 DeepSeek 把偏好写进任务正文（不拦截）；0 表示关闭，留空恢复默认 8。'),
              field('continueFreshAboveTokens', '续接开新线程的阈值（token）', '不带回答的续接，原线程上次请求超过这么多输入 token 时改开新线程，只带上轮交接内容；0 表示总是沿用原线程，留空恢复默认 100000。'),
              field('closeoutEvidence', '结案依据要求', '原报告自标未满足的条目要记成满足时需要什么依据。', [['independent', '需要独立依据（默认）'], ['planner', '规划端自己的证据即可'], ['off', '不检查']]),
              field('acceptOpenEvidence', '接受未完成项的依据', '保留原报告标出的未完成项时需要什么依据。', [['strict', '未满足须核验或用户确认（默认）'], ['relaxed', '也接受后续轮次仍未完成的结果'], ['off', '不检查']]),
              field('ownerDecisions', '待所有者事项由谁决定', '不可逆数据变更、对外动作、花钱、账号凭据及扩大安全边界由所有者决定。', [['planner', '规划端按常设授权决定（默认）'], ['owner', '沿用原有确认流程']]),
              field('autoVerify', '完成后自动核验', settings.verifyPaused ? pausedHint : '符合条件的写任务完成后自动派出只读核验。关闭后仍可手动核验。',
                [['flagged', '自动核验（默认）'], ['off', settings.verifyPaused ? '核验已暂停' : '关闭']], settings.verifyPaused),
              field('taskBriefGuard', '任务书预检护栏', '派发任务或 Gemini 写作前检查目的交代、未脱敏凭据与悬空指代。',
                [['block', '拦截（默认）'], ['warn', '仅预警放行'], ['off', '关闭']]),
              field('toolPolicy', '工具放行方式', '决定受护栏会话里规划端能用哪些工具。',
                [['denylist', '按拒绝名单（默认）'], ['allowlist', '只放行白名单内的工具']]),
              settings.gemini ? field('gemini.model', 'Gemini 模型', (settings.gemini.executionModel ? 'Gemini 写作与执行的默认模型。' : '当前仅为写作默认值，执行未指定模型时由 agy 决定。') +
                (settings.gemini.forceModel ? '已锁定，规划端指定的模型不生效。' : '')) : null,
              settings.gemini ? field('gemini.effort', 'Gemini 思考程度', '新任务忽略规划端指定的档位。' + (settings.gemini.forceEffort ? '已锁定，续接也使用此设置。' : '续接可沿用原单档位。'),
                [['', '不设置（由模型名决定）'], ...EFFORTS.slice(0, 3)]) : null,
              settings.gemini ? field('defaultEngine', '新任务默认引擎', lockEngine ? '已锁定，新任务和续接都用此引擎。' : '规划端未指定引擎时使用。', [['codex', 'Codex（默认）'], ['gemini', 'Gemini']]) : null,
              settings.gemini ? field('maxGeminiRunningJobs', 'Gemini 同时运行的任务数上限', '超过时新的 Gemini 任务排队；留空表示不限制。') : null),
            h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: '自动回答 Codex 的问题', checked: Object.hasOwn(edits, 'plannerAnswers') ? edits.plannerAnswers : editingSettings.plannerAnswers === true,
                disabled: !!busy, onChange: (value) => edit('plannerAnswers', value) }),
              h('small', null, '打开后 DeepSeek 会替你回答 Codex 的问题并继续干活，不再等你')),
            h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: '规划端只读 Codex 的产物，不直接读源码',
                checked: (Object.hasOwn(edits, 'plannerReads') ? edits.plannerReads : editingSettings.plannerReads) === 'products',
                disabled: !!busy, onChange: (value) => edit('plannerReads', value ? 'products' : 'open') }),
              h('small', null, '打开后，源码和资料交给 Codex 去读，规划端只看产物；需要核对内容时也交给 Codex。')),
            h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: '重启后自动续接',
                checked: (Object.hasOwn(edits, 'autoResume.enabled') ? edits['autoResume.enabled'] : editingSettings.autoResume?.enabled) !== false,
                disabled: !!busy, onChange: (value) => edit('autoResume.enabled', value) }),
              h('small', null, 'Harness 重启后，自动接着做上次被打断的会话。')),
            h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: '拦截重复失败的步骤',
                checked: (Object.hasOwn(edits, 'repeatFailureGuard.enabled') ? edits['repeatFailureGuard.enabled'] : editingSettings.repeatFailureGuard?.enabled) !== false,
                disabled: !!busy, onChange: (value) => edit('repeatFailureGuard.enabled', value) })),
            h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: '记录每单的改动 diff', checked: (Object.hasOwn(edits, 'jobDiff') ? edits.jobDiff : editingSettings.jobDiff) === true,
                disabled: !!busy, onChange: (value) => edit('jobDiff', value) }),
              h('small', null, '记录后可以在任务报告里查看这一单改了什么，也可以回滚这一单的改动。')),
            h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: '未收尾时拒绝开新任务', checked: (Object.hasOwn(edits, 'closeoutGuard') ? edits.closeoutGuard : editingSettings.closeoutGuard) !== false,
                disabled: !!busy, onChange: (value) => edit('closeoutGuard', value) }),
              h('small', null, '还有报告标出问题却没验收、或判为需修改却没返工的任务时，DeepSeek 不能开新任务，要先收尾。')),
            settings.gemini ? h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: '锁定执行引擎', checked: lockEngine === true,
                disabled: !!busy, onChange: (value) => edit('lockEngine', value) }),
              h('small', null, '锁定后，新任务和续接使用默认引擎，禁止自动接替。核验优先遵循暂停和固定核验引擎设置。')) : null,
            settings.gemini ? h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: '核验换另一引擎', checked: (Object.hasOwn(edits, 'crossEngineVerify') ? edits.crossEngineVerify : editingSettings.crossEngineVerify) !== false,
                disabled: !!busy || !!crossBlock, onChange: (value) => edit('crossEngineVerify', value) }),
              h('small', null, crossBlock ? `${crossBlock}，此设置不生效。` : '开启时 Codex 和 Gemini 默认互相核验，关闭时默认由原引擎核验。')) : null,
            settings.gemini ? h('div', { className: 'dcc-actions' },
              h(Checkbox, { label: 'Codex 失败转 Gemini', checked: (Object.hasOwn(edits, 'geminiFallback') ? edits.geminiFallback : editingSettings.geminiFallback) !== false,
                disabled: !!busy || !!lockEngine, onChange: (value) => edit('geminiFallback', value) }),
              h('small', null, lockEngine ? '执行引擎已锁定，此设置不生效。' : '允许 Gemini 接替符合条件的 Codex 失败任务或在额度用尽时改派。')) : null,
            (Object.hasOwn(edits, 'toolPolicy') ? edits.toolPolicy : editingSettings.toolPolicy) === 'allowlist' ? h('p', { className: 'dcc-warn', role: 'status' },
              '白名单模式下，未列入白名单的工具在受护栏会话里会被拒绝。') : null,
            h('div', { className: 'dcc-grid dcc-actions' },
              listField('allowTools', '白名单工具', '一行一个工具名；以 * 结尾表示放行这个前缀开头的所有工具。只在白名单模式下生效。'),
              listField('plannerReadAllow', '额外允许读取的路径', '一行一个完整路径，可以是文件或目录；“规划端只读 Codex 的产物”打开时，这些路径仍可直接读取。'),
              listField('redactLiterals', '自定义脱敏词列表', '一行一个敏感词（如主机名、账号别名），每项不超过 120 个字符，最多 200 个；预检命中时按任务书预检护栏处理。')),
            settings.seenTools?.length ? h('div', { className: 'dcc-actions' },
              h('small', null, '这些工具在受护栏会话里出现过，白名单模式下会被拒绝：'),
              h('ul', { className: 'dcc-jobs', 'aria-label': '出现过但不在白名单里的工具' }, ...settings.seenTools.map((tool) =>
                h('li', { key: tool, className: 'dcc-row' }, h('span', null, tool),
                  h(Button, { size: 'sm', disabled: !!busy || allowDraft.includes(tool),
                    onClick: () => edit('allowTools', [...allowDraft, tool].join('\n')) },
                  allowDraft.includes(tool) ? '已在白名单草稿里' : '加入白名单'))))) : null,
            h(Message, { text: validation, error: true }),
            h('div', { className: 'dcc-row dcc-actions' },
              h(Button, { variant: 'primary', disabled: !!busy || (!dirty && !(pending?.error && !pending.awaiting_load)) || !!validation,
                onClick: () => saveSettings() }, busy === 'settingsSave' ? '正在保存设置…' : '等当前任务结束后自动生效'),
              h(Button, { disabled: !!busy || (!dirty && !pending) || !!validation || !Object.keys(patch).length,
                onClick: () => setConfirmApply(true) }, '立即生效'),
              h(Button, { disabled: !!busy || !dirty, onClick: () => { setEdits({}); setConfirmApply(false); setErrors((old) => ({ ...old, settingsSave: '' })); } }, '放弃未保存的更改'),
              dirty ? h('small', null, '有未保存的设置。') : null),
            h('small', null, 'Codex 活任务和所有 DeepSeek 会话的当前一轮均结束时，保存后立即生效；否则最长等 10 分钟。超时停止自动重载，保留待生效设置，请重新保存或撤销。再次保存会替换上一次待生效修改。'),
            confirmApply ? h('div', { className: 'dcc-confirm' },
              h('p', null, '确定让这些设置立即生效吗？Codex 后台任务会继续运行，重载后会自动接回；正在进行的 DeepSeek 回合可能被中止，包括正在等待模型回复的回合。要保留当前回合，请选择等空闲生效。'),
              h('div', { className: 'dcc-row' },
                h(Button, { variant: 'outline', disabled: !!busy || !!validation, onClick: () => saveSettings(true) }, '确认立即生效'),
                h(Button, { disabled: !!busy, onClick: () => setConfirmApply(false) }, '先不生效'))) : null,
            h(Message, { text: messages.settingsSave }), h(Message, { text: errors.settingsSave, error: true }))
            : h('p', null, errors.settings ? '设置暂时无法读取，请刷新后重试。' : '正在读取设置…')),

        h('section', { 'aria-label': '最近任务' }, h('h3', null, '最近任务'),
          h('div', { className: 'dcc-row', role: 'group', 'aria-label': '筛选任务' },
            ...[['running', '正在跑'], ['attention', '待关注'], ['all', '全部']].map(([value, label]) =>
              h(Button, { key: value, size: 'sm', variant: filter === value ? 'primary' : 'ghost', 'aria-pressed': filter === value,
                onClick: () => { if (value !== filter) { setFilter(value); selectJobPage([0]); } } }, label)),
            h('small', null, '“待关注”包含历史任务')),
          h('div', { className: 'dcc-row' },
            h(Input, { value: searchDraft, placeholder: '任务编号或会话编号', 'aria-label': '搜索任务', maxLength: 100, spellCheck: false,
              onChange: (event) => setSearchDraft(event.target.value) }),
            h(Button, { size: 'sm', disabled: searchDraft.trim() === search,
              onClick: () => { setSearch(searchDraft.trim()); selectJobPage([0]); } }, '搜索'),
            search ? h(Button, { size: 'sm', onClick: () => { setSearch(''); setSearchDraft(''); selectJobPage([0]); } }, '清除搜索') : null),
          h('small', null, jobs ? `第 ${jobOffsets.length} 页，共 ${jobs.total} 项，本页 ${pageJobs.length} 项。` : errors.jobs ? '暂时读不到任务。' : '正在读取任务…'),
          h(Message, { text: errors.jobs, error: true }),
          jobs && !pageJobs.length ? h('p', null, '本页没有任务。') : null,
          h('ul', { className: 'dcc-jobs' }, ...pageJobs.map((job) => {
            const running = (job.execution_status || job.status) === 'running';
            const counts = job.criteria_counts;
            const canRollback = ['completed', 'failed', 'cancelled'].includes(job.execution_status || job.status) &&
              job.diff_status === 'captured' && !job.rolled_back_at;
            // 只显示任务记录里实际有的信息。
            const engine = engineName(job.engine);
            const facts = [job.owner && `会话 ${job.owner}`,
              job.verification_of ? `${engine} 核验 ${job.verification_of}` : !job.fallback_of && (job.engine || job.model || job.effort || job.service_tier) && `由 ${engine} 执行`,
              job.fallback_of && `${engine} 接替 ${job.fallback_of}`, job.model && `模型 ${job.model}`,
              job.effort && `思考 ${job.effort}`, job.service_tier && `速度 ${job.service_tier}`, job.cwd && `目录 ${job.cwd}`,
              job.duration_s != null && `耗时 ${Math.round(job.duration_s)} 秒`,
              !running && counts && `验收 ${counts.met} 通过 / ${counts.not_met} 未通过 / ${counts.blocked} 受阻`,
              job.error_kind && `失败原因 ${job.error_kind}`,
              job.verification_status === 'report_accepted' ? verificationText.report_accepted :
                job.verification_status && `独立核验 ${verificationText[job.verification_status] || job.verification_status}`,
              running && job.phase && `当前阶段 ${job.engine === 'gemini' && job.phase === 'codex_running' ? 'Gemini 执行中' : phaseText[job.phase] || job.phase}${job.attempt ? `（第 ${job.attempt} 轮）` : ''}`,
              running && (job.last_activity ? `最近活动 ${job.last_activity}` : job.updated_at && `最近活动 ${when(job.updated_at * 1000)}`),
              job.diff_status === 'captured' ? `改动 diff ${job.diff_files != null ? `${job.diff_files} 个文件` : '已记录'}` : diffText[job.diff_status],
              job.rolled_back_at && `已回滚 ${when(typeof job.rolled_back_at === 'number' ? job.rolled_back_at * 1000 : job.rolled_back_at)}`].filter(Boolean);
            return h('li', { key: job.job_id, className: 'dcc-job' },
              h('strong', null, job.title || '未填写任务标题'),
              h('small', null, `${executionText[job.execution_status || job.status] || '状态待确认'}${job.needs_attention ? ' · 需要关注' : ''} · ${new Date(job.started_at * 1000).toLocaleString('zh-CN')}`),
              h('small', null, `任务编号：${job.job_id}`),
              facts.length ? h('small', null, facts.join(' · ')) : null,
              h('div', { className: 'dcc-row' },
                h(Button, { size: 'sm', onClick: () => setReportJob(job.job_id) }, '查看报告'),
                running ? h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmJob(job.job_id) }, '取消任务') : null,
                canRollback ? h(Button, { size: 'sm', disabled: !!busy, onClick: () => {
                  setRollback({ id: job.job_id });
                  setMessages((old) => ({ ...old, rollback: '' })); setErrors((old) => ({ ...old, rollback: '' }));
                } }, '回滚这单的改动') : null),
              canRollback && rollback?.id === job.job_id ? h('div', { className: 'dcc-confirm' },
                h('p', null, '只撤销这一单在任务目录里的文件改动，不动提交记录。这些文件在任务之后又被改过时不会回滚，也不会改动任何文件。'),
                rollback.checked ? h('p', null, `检查通过${rollback.files != null ? `，可以回滚 ${rollback.files} 个文件` : ''}。确定现在回滚吗？`) : null,
                h('div', { className: 'dcc-row' },
                  rollback.checked
                    ? h(Button, { size: 'sm', variant: 'outline', disabled: !!busy,
                      onClick: () => mutate('rollback', '/rollback', { job_id: job.job_id, confirm: true }, (value) => {
                        setRollback(null);
                        setMessages((old) => ({ ...old, rollback: value.rolled_back ? '已回滚这一单的改动，正在刷新列表。'
                          : '回滚请求已返回，但没有确认已回滚，请查看刷新后的任务列表。' }));
                      }) }, busy === 'rollback' ? '正在回滚…' : '确认回滚')
                    : h(Button, { size: 'sm', variant: 'outline', disabled: !!busy,
                      onClick: () => mutate('rollback', '/rollback', { job_id: job.job_id, confirm: true, check: true },
                        (value) => setRollback({ id: job.job_id, checked: true, files: value.files })) },
                    busy === 'rollback' ? '正在检查…' : '检查能否回滚'),
                  h(Button, { size: 'sm', disabled: !!busy, onClick: () => setRollback(null) }, '先不回滚'))) : null,
              confirmJob === job.job_id && running ? h('div', { className: 'dcc-confirm' },
                h('p', null, '确定停止这个任务吗？已经产生的文件改动会保留。'),
                h('div', { className: 'dcc-row' },
                  h(Button, { size: 'sm', variant: 'outline', disabled: !!busy,
                    onClick: () => mutate('cancel', '/cancel', { job_id: job.job_id, confirm: true }, (value) => {
                      setConfirmJob(null);
                      const state = value.execution_status || value.status;
                      if (state === 'failed') { setErrors((old) => ({ ...old, cancel: '取消失败，请查看任务状态后重试。' })); return; }
                      setMessages((old) => ({ ...old, cancel: state === 'cancelled' ? '任务已取消，正在刷新列表。'
                        : state === 'completed' ? '任务已经结束，正在刷新列表。' : '取消请求已返回，请查看刷新后的任务状态。' }));
                    }) }, busy === 'cancel' ? '正在取消…' : '确认停止这个任务'),
                  h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmJob(null) }, '继续执行'))) : null);
          })),
          h('div', { className: 'dcc-row', role: 'group', 'aria-label': '任务分页' },
            h(Button, { size: 'sm', disabled: !!busy || jobOffsets.length === 1,
              onClick: () => selectJobPage(jobOffsets.slice(0, -1)) }, '上一页'),
            h(Button, { size: 'sm', disabled: !!busy || !(jobs?.next_offset > jobOffset),
              onClick: () => selectJobPage([...jobOffsets, jobs.next_offset]) }, '下一页')),
          h(Message, { text: messages.cancel }), h(Message, { text: errors.cancel, error: true }),
          h(Message, { text: messages.rollback }), h(Message, { text: errors.rollback, error: true }),
          reportJob ? h(Report, { key: reportJob, jobId: reportJob, refreshKey: jobs,
            executor: pageJobs.find((job) => job.job_id === reportJob)?.engine === 'gemini' ? 'Gemini' : 'Codex',
            onClose: () => setReportJob(null),
            onSelftestMissing: selftest ? () => {
              const nextIndex = selftestCandidateIndex.current + 1;
              const candidates = selftestCandidates.current || [];
              if (nextIndex < candidates.length) {
                selftestCandidateIndex.current = nextIndex;
                setReportJob(candidates[nextIndex].job_id);
              } else {
                setReportJob(null);
                setReportSkipped(true);
              }
            } : undefined,
            selftest }) : null,
          reportSkipped ? h('p', { role: 'status', 'data-dcc-report-skipped': true }, '最近任务均没有报告内容，已跳过报告检查。') : null),

        settings?.gemini ? h('section', { 'aria-label': 'Gemini 写作记录' }, h('h3', null, 'Gemini 写作记录'),
          h(Message, { text: errors.gemini, error: true }),
          !gemini ? h('p', null, errors.gemini ? '暂时读不到写作记录。' : '正在读取写作记录…') : !gemini.length ? h('p', null, '还没有写作记录。')
            : h('ul', { className: 'dcc-jobs' }, ...gemini.map((entry, i) => h('li', { key: i, className: 'dcc-job' },
              h('strong', null, entry.output || '未记录目标文件'),
              h('small', null, [entry.status === 'completed' ? '成功' : '失败', entry.at && when(entry.at),
                entry.chars != null && `${entry.chars} 字`, entry.background && '后台',
                entry.attempts > 0 && `尝试 ${entry.attempts} 次`, writingUsage(entry)].filter(Boolean).join(' · ')),
              entry.error ? h('p', { className: 'dcc-error' }, `失败原因：${entry.error}`) : null,
              entry.draft_path ? h('small', null, `草稿：${entry.draft_path}`) : null)))) : null,

        promptSection('planner', '规划提示词', '填写给 DeepSeek 的要求，例如怎样安排任务、判断做完没有。自动刷新不会覆盖正在编辑的草稿。',
          '给 DeepSeek 的具体要求', '这段内容每个会话每一步都会带上，超过 4000 字会明显占用上下文，建议精简。'),
        selftest ? null : promptSection('executor', '给 Codex 的固定要求', '这里的内容会附在每一单交给 Codex 的任务书后面，Codex 每单都会看到；不增加权限。',
          '附在每一单任务书后面的内容', '这段内容每一单任务书都会带上，超过 4000 字建议精简。'),

        selftest ? null : (() => {
          const handover = status?.handover;
          const submitted = () => { setConfirmSession(null); setMessages((old) => ({ ...old, handover: '交接请求已提交，几秒后在下面的“最近结果”查看。' })); };
          const answer = (sessionId, accept) => mutate('handover', '/handover/answer', { sessionId, accept }, (value) => setMessages((old) => ({ ...old, handover: value.declined
            ? '已记下，冷却期内不再询问。' : '已同意：会话停在两个回合之间时自动交接（目标循环会先暂停，交接没成会恢复）。' })));
          const result = handover?.result;
          return h('section', { 'aria-label': '会话交接' }, h('h3', null, '会话交接'),
            h('p', { className: 'dcc-muted' }, '交接把目标和 Codex 任务转到一个新会话，原会话只读保留。提交后由插件在几秒内处理；有回合在跑时先排队，回复结束后自动交接；有 Codex 任务在跑时会被拒绝。'),
            !handover ? h('p', null, errors.status ? '暂时读不到交接状态。' : '正在读取交接状态…') : h('div', null,
              h('small', null, `自动交接：${HANDOVER_MODES[handover.mode] || handover.mode}`),
              handover.prompts.length ? h('ul', { className: 'dcc-jobs', 'aria-label': '需要处理的交接提醒' }, ...handover.prompts.map((prompt) =>
                h('li', { key: prompt.sessionId, className: 'dcc-job' },
                  h('strong', null, `会话 ${prompt.sessionId} 已有 ${prompt.messages} 条消息，${prompt.kind === 'ask' ? '建议现在交接到新会话' : '可以交接到新会话'}`),
                  h('small', null, QUEUED_HINT),
                  h('div', { className: 'dcc-row' },
                    h(Button, { size: 'sm', disabled: !!busy, onClick: () => answer(prompt.sessionId, true) }, prompt.kind === 'ask' ? '同意交接' : '现在交接'),
                    h(Button, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => answer(prompt.sessionId, false) }, prompt.kind === 'ask' ? '暂不交接' : '知道了'))))) : null,
              h('h4', null, '建议交接的会话'),
              handover.suggestions.length ? h('ul', { className: 'dcc-jobs', 'aria-label': '建议交接的会话' }, ...handover.suggestions.map((item) =>
                h('li', { key: item.sessionId, className: 'dcc-job' },
                  h('strong', null, item.sessionId), h('small', null, `${item.cwd || '工作目录未知'} · ${item.messages} 条消息`),
                  item.blocked ? h('small', { className: 'dcc-warn' }, item.blocked) : null,
                  h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmSession(`handover:${item.sessionId}`) }, '交接到新会话'),
                  confirmSession === `handover:${item.sessionId}` ? h('div', { className: 'dcc-confirm' },
                    h('label', { className: 'dcc-field' }, h('span', null, '给新会话的下一步（可空）'),
                      h(Input, { value: session.handoverNote || '', disabled: !!busy, maxLength: 4000,
                        onChange: (event) => setSession((old) => ({ ...old, handoverNote: event.target.value })) })),
                    h('p', null, '确定交接吗？插件会新建会话、发去交接单，并暂停这个会话的目标；之后这个会话只能查看。'),
                    h('p', null, QUEUED_HINT),
                    h('div', { className: 'dcc-row' },
                      h(Button, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => mutate('handover', '/handover/request',
                        { sessionId: item.sessionId, ...((session.handoverNote || '').trim() ? { note: session.handoverNote } : {}) }, submitted) }, '确认交接'),
                      h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmSession(null) }, '先不交接'))) : null))) : h('p', null, '暂无。'),
              handover.queued?.length ? h('p', { 'aria-label': '排队中的交接' },
                `已排队：${handover.queued.map((q) => q.sessionId).join('、')}，当前回复结束后自动交接。`) : null,
              h('h4', null, '当前交接'),
              handover.links.length ? h('ul', { className: 'dcc-jobs', 'aria-label': '当前交接' }, ...handover.links.map((link) => {
                const blocked = result?.reason === 'successor_active' && result.from === link.from && result.to === link.to;
                const revert = (force) => mutate('handover', '/handover/request', { revert: { from: link.from, to: link.to }, ...(force ? { force: true } : {}) }, submitted);
                return h('li', { key: link.to, className: 'dcc-job' },
                  h('strong', null, `${link.from} → ${link.to}`),
                  h('small', null, `${link.at ? when(link.at) : '时间未知'} · ${ORIGIN_TEXT[link.origin] || '来源未记录'}${link.workspace ? ` · 分组 ${link.workspace}` : ''}`),
                  h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmSession(`revert:${link.to}`) }, '撤回'),
                  confirmSession === `revert:${link.to}` ? h('div', { className: 'dcc-confirm' },
                    h('p', null, '确定撤回吗？原会话恢复派活和目标，继任会话的目标暂停。继任会话已经开工时插件会拒绝，并在这里说明。'),
                    h('div', { className: 'dcc-row' },
                      h(Button, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => revert(false) }, '确认撤回'),
                      h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmSession(null) }, '先不撤回'))) : null,
                  blocked ? h('div', { className: 'dcc-confirm' },
                    h('p', { className: 'dcc-warn' }, `${handoverReason(result)}仍要撤回的话，请确认之后只保留一个会话继续工作。`),
                    h(Button, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => revert(true) }, '仍然撤回（两个会话会并行）')) : null);
              })) : h('p', null, '暂无。'),
              h(Message, { text: messages.handover }), h(Message, { text: errors.handover, error: true }),
              h('p', { className: ['handed_over_with_issues', 'rolled_back'].includes(result?.status) ? 'dcc-warn' : undefined },
                h('strong', null, '最近结果：'), handoverResultText(result)),
              result?.checks ? h('ul', { className: 'dcc-jobs', 'aria-label': '交接自检' }, ...Object.entries(result.checks).map(([key, value]) =>
                h('li', { key, className: value.startsWith('failed') ? 'dcc-warn' : 'dcc-muted' },
                  `${CHECK_TEXT[key] || key}：${value === 'ok' ? '通过' : value.startsWith('skipped') ? `跳过（${value.slice(8)}）` : `有问题（${value.slice(7)}）`}`))) : null,
              result?.rollback && result.status !== 'rolled_back' ? h('p', { className: 'dcc-warn' },
                `自动撤回没有成功（${result.rollback.refused || result.rollback.status}），请在“当前交接”里手动处理。`) : null,
              handover.recent.length ? h('details', null, h('summary', null, '最近的交接记录'),
                h('ul', { className: 'dcc-jobs', 'aria-label': '最近的交接记录' }, ...handover.recent.slice().reverse().map((entry, index) =>
                  h('li', { key: `${entry.at}-${index}` }, `${entry.at ? when(entry.at) : '时间未知'} · ${{ handover: '交接', adopt: '认领', revert: '撤回' }[entry.action] || entry.action}` +
                    ` · ${entry.from || '?'} → ${entry.to || '?'} · ${ORIGIN_TEXT[entry.origin] || entry.origin} · ${entry.status}${entry.reason ? ` / ${entry.reason}` : ''}${entry.workspace ? ` · 分组 ${entry.workspace}` : ''}`)))) : null));
        })(),

        !selftest && status?.autoAnswer ? (() => {
          const { enabled, available, afterMinutes, pending, recent } = status.autoAnswer;
          const act = (id, action) => mutate('autoAnswer', '/auto-answer/action', { id, action }, (value) => {
            setStatus((old) => ({ ...old, autoAnswer: value.autoAnswer }));
            setMessages((old) => ({ ...old, autoAnswer: action === 'answer' ? '已按推荐提交回答。' : '已取消这条提问的自动代答。' }));
          });
          const reasons = { risky: '高风险', excluded: '已排除', owner_only: '须由所有者决定', manual: '已选择自己回答', failed: '宿主提交失败' };
          const decisions = { marked_recommended: '有推荐标记', first_option: '首项', free_text: '自由文本',
            skipped_risky: '跳过高风险', skipped_excluded: '跳过已排除提问', skipped_owner_only: '留给所有者回答' };
          return h('section', { 'aria-label': '自动代答' }, h('h3', null, '自动代答'),
            h('small', null, [enabled ? '已开启' : '已关闭', `${afterMinutes} 分钟`, enabled && !available ? '宿主提问服务不可用' : ''].filter(Boolean).join(' · ')),
            available && !pending.length ? h('p', null, '当前没有待答提问。') : null,
            pending.length ? h('ul', { className: 'dcc-jobs', 'aria-label': '待答提问' }, ...pending.map((item) =>
              h('li', { key: item.id, className: 'dcc-job' },
                h('strong', null, item.sessionId), ...item.questions.map((question, i) => h('div', { key: i }, question)),
                h('small', null, `已等 ${item.waitedMinutes} 分钟 · ${item.reason
                  ? '需要你亲自回答（' + reasons[item.reason] + '）' : '还有 ' + item.remainingMinutes + ' 分钟自动代答'}`),
                !item.reason ? h('div', { className: 'dcc-row' },
                  h(Button, { size: 'sm', disabled: !!busy, onClick: () => act(item.id, 'answer') }, '现在就按推荐回答'),
                  h(Button, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => act(item.id, 'manual') }, '这条我自己答')) : null))) : null,
            h(Message, { text: messages.autoAnswer }), h(Message, { text: errors.autoAnswer, error: true }),
            recent.length ? h('details', null, h('summary', null, '最近的代答记录'),
              h('ul', { className: 'dcc-jobs' }, ...recent.map((entry, i) =>
                h('li', { key: i }, [when(entry.at), entry.sessionId, entry.question, entry.selected.join('、'),
                  decisions[entry.reason], `等待 ${entry.waitedMinutes} 分钟`].filter(Boolean).join(' · '))))) : null);
        })() : null,

        selftest ? null : h('section', { 'aria-label': '会话操作' },
          h('details', null, h('summary', null, h('h3', { style: { display: 'inline' } }, '会话操作')),
            h('p', { className: 'dcc-muted' }, '通过本机请求文件交给插件处理；提交后不会立刻有结果，请用“查看最近结果”确认。'),
            h('div', { className: 'dcc-grid' },
              h('div', null,
                sessionField('sendId', '发送到的会话编号', { maxLength: 100 }),
                sessionField('sendMessage', '要发送的消息', { className: 'dcc-short', maxLength: 4000 }, 'textarea'),
                h(Checkbox, { label: '会话正在运行时排到它的下一轮', checked: session.sendQueue === true, disabled: !!busy,
                  onChange: (value) => { setConfirmSession(null); setSession((old) => ({ ...old, sendQueue: value })); } }),
                h('div', { className: 'dcc-actions' }, h(Button, { size: 'sm', disabled: !!busy || !session.sendId || !(session.sendMessage || '').trim(),
                  onClick: () => setConfirmSession('send') }, '向会话发送消息')),
                confirmSession === 'send' ? h('div', { className: 'dcc-confirm' },
                  h('p', null, '确定发送吗？这会以用户身份向该会话提交这条消息，会话会照这条消息继续工作。'),
                  h('div', { className: 'dcc-row' },
                    h(Button, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => sessionSubmit('sessionSend', '/session/send',
                      { sessionId: session.sendId, message: session.sendMessage, ...(session.sendQueue ? { queue: true } : {}) }) }, '确认发送'),
                    h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmSession(null) }, '先不发送'))) : null,
                h(Message, { text: messages.sessionSend }), h(Message, { text: errors.sessionSend, error: true })),
              h('div', null,
                sessionField('resumeIds', '要续接的会话编号', { placeholder: '多个用空格或逗号分隔，最多 20 个' }),
                sessionField('resumeMessage', '续接时发送的话', { placeholder: '留空用“继续”', maxLength: 2000 }),
                h('div', { className: 'dcc-actions' }, h(Button, { size: 'sm', disabled: !!busy || !sessionIds.length,
                  onClick: () => setConfirmSession('resume') }, '续接被中断的会话')),
                confirmSession === 'resume' ? h('div', { className: 'dcc-confirm' },
                  h('p', null, '确定续接吗？这会以用户身份让这些会话接着做，被中断的会话会收到上面这句话。'),
                  h('div', { className: 'dcc-row' },
                    h(Button, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => sessionSubmit('sessionResume', '/session/resume',
                      { sessions: sessionIds, ...(session.resumeMessage ? { message: session.resumeMessage } : {}) }) }, '确认续接'),
                    h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmSession(null) }, '先不续接'))) : null,
                h('small', null, '只处理被中断或被拒绝后停下的会话，正常结束的会话会跳过。'),
                h(Message, { text: messages.sessionResume }), h(Message, { text: errors.sessionResume, error: true })),
              h('div', null,
                sessionField('goalId', '要改 Goal 的会话编号', { maxLength: 100 }),
                sessionField('goalObjective', '新的目标', { className: 'dcc-short', placeholder: '留空表示不改目标' }, 'textarea'),
                sessionField('goalRounds', '新的轮数上限', { type: 'number', min: 1, step: 1, placeholder: '留空表示不改' }),
                h('div', { className: 'dcc-actions' }, h(Button, { size: 'sm',
                  disabled: !!busy || !session.goalId || (!(session.goalObjective || '').trim() && !session.goalRounds),
                  onClick: () => setConfirmSession('goal') }, '修改会话 Goal')),
                confirmSession === 'goal' ? h('div', { className: 'dcc-confirm' },
                  h('p', null, '确定修改吗？这会以用户身份改写该会话当前 Goal 的目标或轮数上限。'),
                  h('div', { className: 'dcc-row' },
                    h(Button, { size: 'sm', variant: 'outline', disabled: !!busy, onClick: () => sessionSubmit('sessionGoal', '/session/goal',
                      { sessionId: session.goalId, ...((session.goalObjective || '').trim() ? { objective: session.goalObjective } : {}),
                        ...(session.goalRounds ? { maxGoalRounds: Number(session.goalRounds) } : {}) }) }, '确认修改'),
                    h(Button, { size: 'sm', disabled: !!busy, onClick: () => setConfirmSession(null) }, '先不修改'))) : null,
                h(Message, { text: messages.sessionGoal }), h(Message, { text: errors.sessionGoal, error: true }))),
            h('div', { className: 'dcc-actions' },
              h(Button, { size: 'sm', onClick: () => fetchOnce('sessionResults', '/session/results', setSessionResults) }, '查看最近结果'),
              h(Message, { text: messages.sessionResults }), h(Message, { text: errors.sessionResults, error: true }),
              sessionResults ? h('pre', { className: 'dcc-report', 'aria-label': '最近的会话操作结果' },
                [['发送消息', 'send'], ['续接会话', 'resume'], ['修改 Goal', 'goal'], ['重启后自动续接', 'autoresume']]
                  .flatMap(([label, key]) => resultLines(label, sessionResults[key])).join('\n')) : null))));
    }

    let dockSlotRegistered = false;
    let dockSlotError = null;
    const mountedDocksMap = new Map();

    function collectLiveDock(excludeNodes = []) {
      const liveMountedSessionIds = [];
      const liveIntentCounts = {};
      let overviewButton = false;
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        for (const el of Array.from(document.querySelectorAll('[data-dcc-intents-dock]'))) {
          if (excludeNodes.some((ex) => ex && (ex === el || (typeof ex.contains === 'function' && ex.contains(el))))) continue;
          const sid = typeof el.getAttribute === 'function' ? el.getAttribute('data-dcc-intents-dock') : el?.['data-dcc-intents-dock'];
          if (typeof sid !== 'string' || !sid) continue;
          if (!liveMountedSessionIds.includes(sid)) liveMountedSessionIds.push(sid);
          const rawCount = typeof el.getAttribute === 'function' ? el.getAttribute('data-dcc-intent-count') : el?.['data-dcc-intent-count'];
          const chips = typeof el.querySelectorAll === 'function' ? el.querySelectorAll('.dcc-intent-chip').length : 0;
          liveIntentCounts[sid] = rawCount !== null && rawCount !== undefined && /^\d+$/.test(String(rawCount))
            ? Number(rawCount)
            : chips;
          if (!overviewButton) {
            const hasByClass = (typeof el.querySelector === 'function' && Boolean(el.querySelector('.dcc-intents-all-btn'))) ||
              (typeof el.querySelectorAll === 'function' && Array.from(el.querySelectorAll('.dcc-intents-all-btn') || []).length > 0);
            const hasByButton = !hasByClass && typeof el.querySelectorAll === 'function' &&
              Array.from(el.querySelectorAll('button') || []).some((btn) =>
                String(btn?.textContent ?? '').trim() === '全部' ||
                (typeof btn?.getAttribute === 'function' && btn.getAttribute('aria-label') === '查看全部项目总览'));
            if (hasByClass || hasByButton) overviewButton = true;
          }
        }
      }
      const mountedDocks = Array.from(mountedDocksMap.entries(), ([sessionId, intentCount]) => ({
        sessionId,
        intentCount: Number.isSafeInteger(intentCount) ? Math.min(999, Math.max(0, intentCount)) : 0,
      })).slice(0, 50);
      const documentVisible = typeof document !== 'undefined' && document.visibilityState === 'visible';
      let documentFocused = false;
      try {
        if (typeof document !== 'undefined' && typeof document.hasFocus === 'function') {
          documentFocused = Boolean(document.hasFocus());
        }
      } catch (_) {
        documentFocused = false;
      }
      return {
        slotRegistered: dockSlotRegistered,
        ...(dockSlotError ? { slotError: dockSlotError } : {}),
        liveMountedSessionIds,
        liveIntentCounts,
        mountedDocks,
        documentVisible,
        documentFocused,
        overviewButton,
      };
    }

    function collectSelftest(node, http, errors, timedOut, dock) {
      const headings = Array.from(node.querySelectorAll('h3'), (item) => item.textContent);
      const rows = Array.from(node.querySelectorAll('.dcc-status'));
      const value = (label) => {
        const row = rows.find((item) => item.querySelector('strong')?.textContent === `${label}：`);
        return row ? row.firstElementChild.textContent.slice(label.length + 1).slice(0, 256) : null;
      };
      const report = node.querySelector('.dcc-readable');
      const titles = Array.from(report?.querySelectorAll('h4') || [], (item) => item.textContent);
      const reportSkipped = Boolean(node.querySelector('[data-dcc-report-skipped]'));
      return {
        settingsRegistered: true,
        sections: Object.fromEntries(['运行状态', '常用设置', '最近任务', '规划提示词'].map((title) => [title, headings.includes(title)])),
        status: { version: value('正在运行的版本'), model: value('当前模型'), effort: value('思考程度'), serviceTier: value('速度档') },
        taskCount: node.querySelectorAll('.dcc-job').length,
        report: { opened: !!node.querySelector('[data-dcc-report]'), summary: titles.includes('概述'),
          criteria: titles.some((title) => title.startsWith('逐条验收')),
          ...(node.querySelector('[data-dcc-report-pending]') ? { note: '报告尚未生成（任务运行中）' } : {}),
          ...(reportSkipped ? { skipped: true, note: 'skipped（最近任务没有报告内容）' } : {}),
          firstCriterion: Array.from(report?.querySelector('ol > li')?.textContent || '').slice(0, 80).join('') },
        http,
        errors: [...new Set([...errors, ...Array.from(node.querySelectorAll('.dcc-error'), (item) => item.textContent)])]
          .slice(0, 40).map((text) => Array.from(text).slice(0, 1000).join('')),
        userAgent: navigator.userAgent, origin: location.origin, timedOut,
        dock: dock ?? collectLiveDock([node]),
      };
    }

    async function runSelftest(request, signal, http = []) {
      const node = document.createElement('div');
      node.setAttribute('aria-hidden', 'true');
      node.inert = true;
      node.style.cssText = 'position:fixed;left:-100000px;top:0;width:960px;visibility:hidden;pointer-events:none';
      const errors = [];
      let root, timedOut = false, finish, probeFinish;
      const finished = new Promise((resolve) => { finish = resolve; });
      const capture = (error) => errors.push(String(error?.message ?? error));
      const onError = (event) => capture(event.error ?? event.reason ?? event.message);
      const onStop = () => { finish?.(); probeFinish?.(); };
      const timeout = setTimeout(() => { timedOut = true; capture('面板自检超过 30 秒。'); onStop(); }, 30000);
      signal.addEventListener('abort', onStop, { once: true });
      window.addEventListener('error', onError);
      window.addEventListener('unhandledrejection', onError);
      document.body.appendChild(node);
      let result;
      let dock = collectLiveDock([node]);
      try {
        const { createRoot } = require('react-dom/client');
        class Boundary extends React.Component {
          constructor(props) { super(props); this.state = { failed: false }; }
          static getDerivedStateFromError() { return { failed: true }; }
          componentDidCatch(error) { capture(error); this.props.onFail?.(); }
          render() { return this.state.failed ? null : this.props.children; }
        }
        const selftest = { finish, read: (path, readSignal) => api(path, readSignal, undefined, http) };
        root = createRoot(node);
        root.render(h(Boundary, { onFail: finish }, h(Panel, { selftest })));
        await finished;
        dock = collectLiveDock([node]);
        if (typeof request?.sessionId === 'string' && request.sessionId && !signal.aborted && !timedOut) {
          const probeNode = document.createElement('div');
          probeNode.setAttribute('aria-hidden', 'true');
          probeNode.inert = true;
          probeNode.style.cssText = 'position:fixed;left:-100000px;top:0;width:960px;visibility:hidden;pointer-events:none';
          document.body.appendChild(probeNode);
          let probeRoot;
          let probeMounted = false;
          let probeIntentCount = 0;
          try {
            const probeFinished = new Promise((resolve) => { probeFinish = resolve; });
            const probeSelftest = {
              finish: probeFinish,
              read: (path, readSignal) => api(path, readSignal, undefined, http),
            };
            probeRoot = createRoot(probeNode);
            probeRoot.render(h(Boundary, { onFail: probeFinish }, h(IntentsDock, { sessionId: request.sessionId, selftest: probeSelftest })));
            await probeFinished;
            const dockEl = typeof probeNode.querySelector === 'function' ? probeNode.querySelector('[data-dcc-intents-dock]') : null;
            probeMounted = Boolean(dockEl);
            if (dockEl) {
              const rawCount = typeof dockEl.getAttribute === 'function' ? dockEl.getAttribute('data-dcc-intent-count') : null;
              const chipCount = typeof dockEl.querySelectorAll === 'function' ? dockEl.querySelectorAll('.dcc-intent-chip').length : 0;
              probeIntentCount = rawCount !== null && /^\d+$/.test(rawCount) ? Number(rawCount) : chipCount;
            }
          } catch (error) {
            capture(error);
          } finally {
            probeFinish = undefined;
            try { probeRoot?.unmount(); } catch (error) { capture(error); }
            probeNode.remove();
          }
          dock = { ...dock, probeSessionId: request.sessionId, probeMounted, probeIntentCount };
        }
      } catch (error) { capture(error); }
      finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', onStop);
        try { result = collectSelftest(node, http, errors, timedOut, dock); }
        finally {
          try { root?.unmount(); } catch (error) {
            if (result?.errors.length < 40) result.errors.push(Array.from(String(error?.message ?? error)).slice(0, 1000).join(''));
          }
          node.remove();
          window.removeEventListener('error', onError);
          window.removeEventListener('unhandledrejection', onError);
        }
      }
      if (!signal.aborted) await api('/selftest/result', signal, { id: request.id, claim: request.claim, result });
      return result;
    }

    function startSelftests() {
      if (typeof document === 'undefined') return () => {};
      const controller = new AbortController();
      let timer;
      async function check() {
        const http = [];
        try {
          const { request } = await api('/selftest/request', controller.signal, undefined, http);
          if (request && !controller.signal.aborted) await runSelftest(request, controller.signal, http);
        } catch (_) { /* A failed probe must not affect the settings entry. */ }
        if (!controller.signal.aborted) timer = setTimeout(check, 60000);
      }
      check();
      return () => { controller.abort(); clearTimeout(timer); };
    }

    const INTENT_POLL_MS = 10000;
    const INTENT_EXPANDED_STORAGE_KEY = 'dsh-codex-conductor:intents-expanded';
    const INTENT_STORAGE_LIMIT = 100;
    const INTENT_STATE_META = {
      waiting_user:   { icon: '✋', label: '等你',   rank: 0, tone: 'warn' },
      blocked:        { icon: '⛔', label: '受阻',   rank: 1, tone: 'error' },
      reworking:      { icon: '🔁', label: '返工中', rank: 2, tone: 'warn' },
      running:        { icon: '⏳', label: '执行中', rank: 3, tone: 'active' },
      verifying:      { icon: '🔍', label: '核验中', rank: 4, tone: 'active' },
      ready_to_merge: { icon: '🔀', label: '待合并', rank: 5, tone: 'ready' },
      queued:         { icon: '🕒', label: '排队',   rank: 6, tone: 'muted' },
      done:           { icon: '✅', label: '完成',   rank: 8, tone: 'done' },
      dropped:        { icon: '🚫', label: '作废',   rank: 9, tone: 'dropped' },
    };
    const INTENT_STATE_FALLBACK = { icon: '•', label: '未知', rank: 7, tone: 'muted' };
    const OVERVIEW_STATE_META = {
      waiting_user:   { icon: '✋', label: '等你',   rank: 0, tone: 'warn' },
      blocked:        { icon: '⛔', label: '受阻',   rank: 1, tone: 'error' },
      reworking:      { icon: '🔁', label: '返工',   rank: 2, tone: 'warn' },
      running:        { icon: '⏳', label: '在跑',   rank: 3, tone: 'active' },
      verifying:      { icon: '🔍', label: '核验中', rank: 4, tone: 'active' },
      ready_to_merge: { icon: '🔀', label: '待合并', rank: 5, tone: 'ready' },
      queued:         { icon: '🕒', label: '排队',   rank: 6, tone: 'muted' },
      done:           { icon: '✅', label: '完成',   rank: 8, tone: 'done' },
      dropped:        { icon: '🚫', label: '作废',   rank: 9, tone: 'dropped' },
    };

    const DOCK_CSS = `
      .dcc-intents-dock {
        box-sizing: border-box;
        width: calc(
          100% -
          var(--dsh-composer-side-clearance, 0px) -
          var(--dsh-composer-side-clearance, 0px) -
          var(--dsh-composer-dock-inset, 0px) -
          var(--dsh-composer-dock-inset, 0px) -
          var(--dsh-composer-dock-inset, 0px) -
          var(--dsh-composer-dock-inset, 0px)
        );
        max-width: calc(var(--dsh-composer-card-max-width, 760px) - 4 * var(--dsh-composer-dock-inset, 0px));
        margin: 0 auto;
        color: var(--dsw-alias-label-primary, #1f2328);
        font: inherit;
      }
      .dcc-intents-card {
        position: relative;
        isolation: isolate;
        box-sizing: border-box;
        width: 100%;
        border-radius: var(--dsw-radius-md, 10px);
        border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 140, 0.24));
        background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, rgba(128, 128, 140, 0.08)));
        backdrop-filter: var(--dsw-menu-backdrop-filter, none);
        box-shadow: var(--dsw-elevation-panel, 0 1px 2px rgba(0, 0, 0, 0.06));
        overflow: hidden;
      }
      .dcc-tone-error   { --dcc-tone: var(--dsw-alias-state-error-primary, #dc2626); }
      .dcc-tone-warn    { --dcc-tone: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary, #d97706)); }
      .dcc-tone-active  { --dcc-tone: var(--dsw-alias-state-business-primary, #2563eb); }
      .dcc-tone-ready   { --dcc-tone: var(--dsw-alias-state-success-primary, #16a34a); }
      .dcc-tone-done    { --dcc-tone: var(--dsw-alias-state-done-primary, var(--dsw-alias-state-success-primary, #15803d)); }
      .dcc-tone-muted   { --dcc-tone: var(--dsw-alias-label-secondary, #6b7280); }
      .dcc-tone-dropped { --dcc-tone: var(--dsw-alias-label-tertiary, #71717a); }
      .dcc-intents-bar-row {
        display: flex;
        align-items: stretch;
        width: 100%;
        min-width: 0;
      }
      .dcc-intents-bar {
        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 1;
        min-width: 0;
        height: 32px;
        padding: 0 8px 0 12px;
        border: 0;
        background: transparent;
        color: var(--dsw-alias-label-primary, inherit);
        font: inherit;
        font-size: 12.5px;
        line-height: 20px;
        text-align: left;
        cursor: pointer;
        white-space: nowrap;
        overflow: hidden;
      }
      .dcc-intents-all-btn {
        box-sizing: border-box;
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 32px;
        padding: 0 10px;
        border: 0;
        border-left: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.18));
        background: transparent;
        color: var(--dsw-alias-label-secondary, inherit);
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        line-height: 20px;
        cursor: pointer;
        white-space: nowrap;
      }
      .dcc-intents-all-btn:hover {
        background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 140, 0.08));
        color: var(--dsw-alias-label-primary, inherit);
      }
      .dcc-intents-all-btn:focus-visible {
        outline: 2px solid var(--dsw-alias-state-business-primary, #2563eb);
        outline-offset: -2px;
      }
      .dcc-intents-bar:hover {
        background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 140, 0.08));
      }
      .dcc-intents-bar:focus-visible {
        outline: 2px solid var(--dsw-alias-state-business-primary, #2563eb);
        outline-offset: -2px;
      }
      .dcc-intents-prefix {
        flex: none;
        font-weight: 500;
        color: var(--dsw-alias-label-primary, inherit);
      }
      .dcc-intents-strip {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 5px;
        overflow: hidden;
        white-space: nowrap;
      }
      .dcc-intent-chip {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        min-width: 0;
        max-width: 100%;
        color: var(--dsw-alias-label-primary, inherit);
      }
      .dcc-intent-chip:not(:last-child) { flex: none; }
      .dcc-intent-chip:last-child { flex: 0 1 auto; }
      .dcc-intent-icon {
        flex: none;
        color: var(--dcc-tone);
        font-size: 12px;
        line-height: 1;
      }
      .dcc-intent-chip-tag {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .dcc-intent-chip.dcc-tone-error .dcc-intent-chip-tag,
      .dcc-intent-chip.dcc-tone-warn .dcc-intent-chip-tag {
        color: var(--dcc-tone);
        font-weight: 500;
      }
      .dcc-intent-chip.dcc-tone-done .dcc-intent-chip-tag {
        color: var(--dsw-alias-label-secondary, inherit);
      }
      .dcc-intent-chip.dcc-tone-dropped .dcc-intent-chip-tag {
        color: var(--dsw-alias-label-tertiary, inherit);
        text-decoration: line-through;
      }
      .dcc-intents-sep {
        flex: none;
        color: var(--dsw-alias-label-tertiary, rgba(128, 128, 140, 0.7));
      }
      .dcc-intents-overflow {
        flex: none;
        padding: 0 5px;
        border-radius: 999px;
        font-size: 11px;
        line-height: 18px;
        font-weight: 500;
        color: var(--dsw-alias-label-secondary, inherit);
        background: rgba(128, 128, 140, 0.14);
      }
      .dcc-intents-toggle {
        flex: none;
        margin-left: auto;
        padding-left: 4px;
        font-size: 11.5px;
        color: var(--dsw-alias-label-tertiary, inherit);
      }
      .dcc-intents-body {
        box-sizing: border-box;
        max-height: 30vh;
        overflow-y: auto;
        border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.18));
        padding: 8px 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        scrollbar-width: thin;
        scrollbar-color: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 140, 0.35)) transparent;
        --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 140, 0.35));
        --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2, rgba(128, 128, 140, 0.5));
      }
      .dcc-intents-body::-webkit-scrollbar { width: 6px; height: 6px; }
      .dcc-intents-body::-webkit-scrollbar-track { background: transparent; }
      .dcc-intents-body::-webkit-scrollbar-thumb {
        border-radius: 999px;
        background: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 140, 0.35));
      }
      .dcc-intents-body::-webkit-scrollbar-thumb:hover {
        background: var(--dsw-alias-scrollbar-hover-l2, rgba(128, 128, 140, 0.5));
      }
      .dcc-intent-item {
        box-sizing: border-box;
        padding: 8px 10px;
        border-radius: 8px;
        border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.2));
        border-left: 3px solid var(--dcc-tone);
        background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 140, 0.06));
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .dcc-intent-item.dcc-tone-dropped { opacity: 0.74; }
      .dcc-intent-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        min-width: 0;
      }
      .dcc-intent-title {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 6px;
        min-width: 0;
        flex: 1;
      }
      .dcc-intent-id {
        flex: none;
        font-family: ui-monospace, Menlo, Consolas, monospace;
        font-size: 11px;
        line-height: 16px;
        padding: 0 5px;
        border-radius: 4px;
        color: var(--dsw-alias-label-secondary, inherit);
        background: rgba(128, 128, 140, 0.14);
      }
      .dcc-intent-tag {
        font-size: 13px;
        font-weight: 600;
        line-height: 1.35;
        color: var(--dsw-alias-label-primary, inherit);
        overflow-wrap: anywhere;
      }
      .dcc-intent-item.dcc-tone-dropped .dcc-intent-tag {
        text-decoration: line-through;
        color: var(--dsw-alias-label-tertiary, inherit);
      }
      .dcc-intent-deps {
        font-size: 11px;
        color: var(--dsw-alias-label-tertiary, inherit);
      }
      .dcc-intent-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex: none;
        padding: 1px 7px;
        border-radius: 999px;
        font-size: 11.5px;
        line-height: 18px;
        font-weight: 500;
        color: var(--dcc-tone);
        background: rgba(128, 128, 140, 0.12);
        background: color-mix(in srgb, var(--dcc-tone) 14%, transparent);
        border: 1px solid rgba(128, 128, 140, 0.2);
        border-color: color-mix(in srgb, var(--dcc-tone) 30%, transparent);
      }
      .dcc-intent-meta {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        font-size: 11.5px;
        line-height: 1.4;
        color: var(--dsw-alias-label-secondary, inherit);
      }
      .dcc-intent-verbatims {
        list-style: none;
        margin: 2px 0 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .dcc-intent-quote {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
        padding: 4px 8px;
        border-radius: 6px;
        background: rgba(128, 128, 140, 0.08);
        font-size: 12px;
        line-height: 1.45;
      }
      .dcc-intent-quote-text {
        flex: 1;
        min-width: 0;
        color: var(--dsw-alias-label-primary, inherit);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .dcc-intent-quote-time {
        flex: none;
        font-size: 11px;
        color: var(--dsw-alias-label-tertiary, inherit);
        white-space: nowrap;
      }
      .dcc-intent-empty-quote {
        font-size: 11.5px;
        color: var(--dsw-alias-label-tertiary, inherit);
      }
    `;

    const OVERVIEW_CSS = `
      .dcc-ov-backdrop {
        position: fixed;
        inset: 0;
        z-index: 1200;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        box-sizing: border-box;
        background: rgba(15, 23, 42, 0.45);
        backdrop-filter: blur(2px);
      }
      .dcc-ov-dialog {
        box-sizing: border-box;
        width: min(860px, 100%);
        max-width: 100%;
        min-width: 0;
        max-height: min(84vh, 760px);
        display: flex;
        flex-direction: column;
        border-radius: var(--dsw-radius-lg, 14px);
        border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 140, 0.28));
        background: var(--dsw-alias-bg-layer-0, var(--dsw-specific-menu, #ffffff));
        color: var(--dsw-alias-label-primary, #1f2328);
        box-shadow: 0 18px 48px rgba(15, 23, 42, 0.24);
        overflow: hidden;
      }
      .dcc-ov-header {
        flex: none;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px 12px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.2));
      }
      .dcc-ov-title-group {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .dcc-ov-title {
        margin: 0;
        font-size: 15px;
        font-weight: 600;
        line-height: 1.35;
      }
      .dcc-ov-subtitle {
        font-size: 12px;
        color: var(--dsw-alias-label-secondary, #6b7280);
      }
      .dcc-ov-header-actions {
        flex: none;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .dcc-ov-btn {
        box-sizing: border-box;
        height: 28px;
        padding: 0 10px;
        border-radius: 6px;
        border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.28));
        background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 140, 0.08));
        color: var(--dsw-alias-label-primary, inherit);
        font: inherit;
        font-size: 12px;
        cursor: pointer;
      }
      .dcc-ov-btn:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 140, 0.16));
      }
      .dcc-ov-btn:disabled { opacity: 0.55; cursor: default; }
      .dcc-ov-body {
        flex: 1;
        min-height: 0;
        min-width: 0;
        overflow-y: auto;
        overflow-x: hidden;
        padding: 14px 16px 16px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .dcc-ov-embedded {
        margin-top: 10px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .dcc-ov-project {
        flex: none;
        border-radius: 10px;
        border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.22));
        background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 140, 0.04));
        overflow: hidden;
      }
      .dcc-ov-proj-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px 12px;
        padding: 10px 12px;
        border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.16));
        background: rgba(128, 128, 140, 0.06);
      }
      .dcc-ov-proj-info {
        min-width: 0;
        flex: 1 1 200px;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .dcc-ov-proj-name-row {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        min-width: 0;
      }
      .dcc-ov-proj-name {
        font-size: 14px;
        font-weight: 600;
        color: var(--dsw-alias-label-primary, inherit);
        overflow-wrap: anywhere;
      }
      .dcc-ov-proj-kind {
        font-size: 11px;
        padding: 0 6px;
        line-height: 18px;
        border-radius: 999px;
        color: var(--dsw-alias-label-secondary, #6b7280);
        background: rgba(128, 128, 140, 0.14);
      }
      .dcc-ov-proj-path {
        font-size: 11.5px;
        color: var(--dsw-alias-label-tertiary, #71717a);
        overflow-wrap: anywhere;
      }
      .dcc-ov-proj-summary {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }
      .dcc-ov-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        border-radius: 999px;
        font-size: 11.5px;
        line-height: 18px;
        font-weight: 500;
        white-space: nowrap;
        color: var(--dcc-tone, var(--dsw-alias-label-secondary, #6b7280));
        background: rgba(128, 128, 140, 0.1);
        background: color-mix(in srgb, var(--dcc-tone, #6b7280) 12%, transparent);
        border: 1px solid rgba(128, 128, 140, 0.2);
        border-color: color-mix(in srgb, var(--dcc-tone, #6b7280) 28%, transparent);
      }
      .dcc-ov-pill-zero {
        color: var(--dsw-alias-label-tertiary, #71717a);
        background: rgba(128, 128, 140, 0.08);
        border-color: rgba(128, 128, 140, 0.16);
      }
      .dcc-ov-conv-list {
        display: flex;
        flex-direction: column;
      }
      .dcc-ov-conv {
        padding: 10px 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .dcc-ov-conv + .dcc-ov-conv {
        border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.16));
      }
      .dcc-ov-conv-current {
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 5%, transparent);
      }
      .dcc-ov-conv-head {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
        min-width: 0;
      }
      .dcc-ov-conv-title-wrap {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        min-width: 0;
        flex: 1 1 180px;
      }
      .dcc-ov-conv-title {
        font-size: 13.5px;
        font-weight: 600;
        color: var(--dsw-alias-label-primary, inherit);
        overflow-wrap: anywhere;
      }
      .dcc-ov-conv-current-tag {
        font-size: 11px;
        line-height: 17px;
        padding: 0 6px;
        border-radius: 999px;
        color: var(--dsw-alias-state-business-primary, #2563eb);
        background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 14%, transparent);
      }
      .dcc-ov-conv-time {
        flex: none;
        font-size: 11.5px;
        color: var(--dsw-alias-label-tertiary, #71717a);
        white-space: nowrap;
      }
      .dcc-ov-intent-list {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .dcc-ov-intent-row {
        box-sizing: border-box;
        padding: 7px 10px;
        border-radius: 8px;
        border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 140, 0.18));
        border-left: 3px solid var(--dcc-tone, #6b7280);
        background: var(--dsw-alias-bg-layer-1);
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
      }
      .dcc-ov-intent-row.dcc-tone-dropped { opacity: 0.72; }
      .dcc-ov-intent-main {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px 8px;
        min-width: 0;
      }
      .dcc-ov-intent-tag {
        flex: 1 1 120px;
        min-width: 0;
        font-size: 13px;
        font-weight: 500;
        color: var(--dsw-alias-label-primary, inherit);
        overflow-wrap: anywhere;
      }
      .dcc-ov-intent-row.dcc-tone-dropped .dcc-ov-intent-tag {
        text-decoration: line-through;
        color: var(--dsw-alias-label-tertiary, #71717a);
      }
      .dcc-ov-intent-time {
        flex: none;
        margin-left: auto;
        font-size: 11px;
        color: var(--dsw-alias-label-tertiary, #71717a);
        white-space: nowrap;
      }
      .dcc-ov-intent-reason {
        font-size: 12px;
        line-height: 1.45;
        color: var(--dcc-tone, var(--dsw-alias-label-secondary, #4b5563));
        overflow-wrap: anywhere;
      }
      .dcc-ov-empty {
        font-size: 12px;
        color: var(--dsw-alias-label-tertiary, #71717a);
      }
      .dcc-ov-info-details {
        margin-top: 6px;
        font-size: 11px;
        color: var(--dsw-alias-label-tertiary, #71717a);
      }
      .dcc-ov-info-details summary {
        cursor: pointer;
        user-select: none;
      }
      .dcc-ov-info-list {
        margin: 4px 0 0 14px;
        padding: 0;
        list-style: disc;
      }
      .dcc-ov-info-list li {
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
      @media (max-width: 600px) {
        .dcc-ov-backdrop {
          align-items: flex-end;
          padding: 0;
        }
        .dcc-ov-dialog {
          width: 100%;
          max-width: 100%;
          max-height: 90vh;
          border-radius: 14px 14px 0 0;
          border-left: 0;
          border-right: 0;
          border-bottom: 0;
        }
        .dcc-ov-header {
          padding: 10px 12px;
        }
        .dcc-ov-body {
          padding: 10px 12px 14px;
        }
        .dcc-ov-proj-head {
          flex-direction: column;
          align-items: stretch;
          padding: 9px 10px;
        }
        .dcc-ov-proj-info {
          flex: 0 0 auto;
        }
        .dcc-ov-conv {
          padding: 9px 10px;
        }
        .dcc-ov-intent-time {
          margin-left: 0;
        }
      }
    `;

    function intentStateMeta(state) {
      return Object.hasOwn(INTENT_STATE_META, state) ? INTENT_STATE_META[state] : INTENT_STATE_FALLBACK;
    }

    function intentStateLabel(intent) {
      const custom = typeof intent?.state_label === 'string' ? intent.state_label.trim() : '';
      if (custom) return custom;
      const meta = intentStateMeta(intent?.state);
      if (meta !== INTENT_STATE_FALLBACK) return meta.label;
      return typeof intent?.state === 'string' && intent.state.trim() ? intent.state.trim() : INTENT_STATE_FALLBACK.label;
    }

    function sortIntents(intents) {
      if (!Array.isArray(intents)) return [];
      return intents
        .filter((item) => item && typeof item === 'object')
        .map((item, idx) => ({ item, idx, rank: intentStateMeta(item.state).rank }))
        .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
        .map((entry) => entry.item);
    }

    function charUnits(ch) {
      const cp = ch.codePointAt(0);
      if (cp == null) return 0;
      if (cp >= 0x1100 && (
        cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
        (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
        cp >= 0x1f000
      )) return 2;
      return 1;
    }

    function textUnits(text) {
      let total = 0;
      for (const ch of String(text ?? '')) total += charUnits(ch);
      return total;
    }

    function truncateByUnits(text, maxUnits) {
      const str = String(text ?? '');
      if (!(maxUnits > 0)) return '';
      if (textUnits(str) <= maxUnits) return str;
      const limit = Math.max(1, maxUnits - 1);
      let out = '', used = 0;
      for (const ch of str) {
        const w = charUnits(ch);
        if (used + w > limit) break;
        out += ch;
        used += w;
      }
      return out ? `${out}…` : '…';
    }

    function buildCollapsedIntents(intents, { maxUnits = 56, maxTagUnits = 20 } = {}) {
      const ordered = sortIntents(intents);
      if (!ordered.length) return { total: 0, prefix: '', visible: [], overflowCount: 0, text: '' };
      const total = ordered.length;
      const prefix = `目的(${total})：`;
      const itemsBudget = Math.max(12, maxUnits - textUnits(prefix));
      const tagCap = total === 1 ? Math.max(maxTagUnits, itemsBudget - 3) : maxTagUnits;
      const prepared = ordered.map((intent) => {
        const meta = intentStateMeta(intent.state);
        const rawTag = String(intent.tag || intent.id || '').trim() || '未命名';
        const displayTag = truncateByUnits(rawTag, tagCap);
        return {
          intent,
          id: intent.id || rawTag,
          icon: meta.icon,
          tone: meta.tone,
          label: intentStateLabel(intent),
          displayTag,
          units: 3 + textUnits(displayTag),
        };
      });
      const allUnits = prepared.reduce((sum, item, idx) => sum + item.units + (idx > 0 ? 3 : 0), 0);
      let visible;
      if (allUnits <= itemsBudget) {
        visible = prepared;
      } else {
        visible = [];
        const firstReserve = total > 1 ? textUnits(`+${total - 1}`) + 3 : 0;
        const firstTagBudget = Math.max(4, Math.min(tagCap, itemsBudget - firstReserve - 3));
        const firstRaw = String(prepared[0].intent.tag || prepared[0].intent.id || '').trim() || '未命名';
        const firstTag = truncateByUnits(firstRaw, firstTagBudget);
        const firstItem = { ...prepared[0], displayTag: firstTag, units: 3 + textUnits(firstTag) };
        visible.push(firstItem);
        let used = firstItem.units;
        for (let i = 1; i < prepared.length; i++) {
          const remainingAfter = total - (i + 1);
          const overflowReserve = remainingAfter > 0 ? textUnits(`+${remainingAfter}`) + 3 : 0;
          const needed = 3 + prepared[i].units;
          if (used + needed + overflowReserve <= itemsBudget) {
            visible.push(prepared[i]);
            used += needed;
          } else {
            break;
          }
        }
      }
      const overflowCount = total - visible.length;
      const itemsText = visible.map((item) => `${item.icon} ${item.displayTag}`).join(' · ');
      const text = `${prefix}${itemsText}${overflowCount > 0 ? ` +${overflowCount}` : ''}`;
      return { total, prefix, visible, overflowCount, text };
    }

    function formatJobCounts(counts) {
      if (!counts || typeof counts !== 'object') return '';
      const defs = [
        ['running', '执行中'],
        ['verifying', '核验中'],
        ['needs_changes', '待修改'],
        ['done', '已完成'],
      ];
      const parts = [];
      for (const [key, label] of defs) {
        const n = Number(counts[key]);
        if (Number.isFinite(n) && n > 0) parts.push(`${label} ${n}`);
      }
      return parts.length ? parts.join(' · ') : '暂无任务';
    }

    function overviewStateMeta(state) {
      return Object.hasOwn(OVERVIEW_STATE_META, state) ? OVERVIEW_STATE_META[state] : INTENT_STATE_FALLBACK;
    }

    function overviewStateLabel(intent) {
      const custom = typeof intent?.state_label === 'string' ? intent.state_label.trim() : '';
      const defaultIntentLabel = Object.hasOwn(INTENT_STATE_META, intent?.state) ? INTENT_STATE_META[intent.state].label : '';
      if (custom && custom !== defaultIntentLabel) return custom;
      const meta = overviewStateMeta(intent?.state);
      if (meta !== INTENT_STATE_FALLBACK) return meta.label;
      if (custom) return custom;
      return typeof intent?.state === 'string' && intent.state.trim() ? intent.state.trim() : INTENT_STATE_FALLBACK.label;
    }

    function summarizeProjectCounts(project) {
      const s = project?.summary;
      if (s && typeof s === 'object' &&
          Number.isFinite(s.ready_to_merge) && Number.isFinite(s.blocked) && Number.isFinite(s.waiting_user)) {
        return {
          conversations: Number.isFinite(s.conversations) ? s.conversations : (Array.isArray(project?.conversations) ? project.conversations.length : 0),
          intents: Number.isFinite(s.intents) ? s.intents : 0,
          ready_to_merge: s.ready_to_merge,
          blocked: s.blocked,
          waiting_user: s.waiting_user,
        };
      }
      const convs = Array.isArray(project?.conversations) ? project.conversations : [];
      let intents = 0, ready_to_merge = 0, blocked = 0, waiting_user = 0;
      for (const conv of convs) {
        let convHasWaitingIntent = false;
        for (const item of Array.isArray(conv?.intents) ? conv.intents : []) {
          intents += 1;
          if (item?.state === 'ready_to_merge') ready_to_merge += 1;
          else if (item?.state === 'blocked') blocked += 1;
          else if (item?.state === 'waiting_user') {
            waiting_user += 1;
            convHasWaitingIntent = true;
          }
        }
        if (!convHasWaitingIntent && (conv?.status === 'waiting' || (typeof conv?.waiting_reason === 'string' && conv.waiting_reason.trim()))) {
          waiting_user += 1;
        }
      }
      return { conversations: convs.length, intents, ready_to_merge, blocked, waiting_user };
    }

    function formatIntentTime(value) {
      let d = null;
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        d = new Date(value);
      } else if (typeof value === 'string' && value.trim()) {
        d = new Date(value);
        if (Number.isNaN(d.getTime())) return value.trim();
      } else {
        return '';
      }
      if (!d || Number.isNaN(d.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function defaultIntentStorage() {
      try {
        if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
      } catch (_) { /* ignore */ }
      try {
        if (typeof window !== 'undefined' && window?.localStorage) return window.localStorage;
      } catch (_) { /* ignore */ }
      return null;
    }

    function readIntentExpanded(sessionId, storage = defaultIntentStorage()) {
      if (!sessionId || !storage) return false;
      try {
        const raw = storage.getItem(INTENT_EXPANDED_STORAGE_KEY);
        if (!raw) return false;
        const map = JSON.parse(raw);
        return !!(map && typeof map === 'object' && !Array.isArray(map) && map[sessionId] === true);
      } catch (_) {
        return false;
      }
    }

    function writeIntentExpanded(sessionId, expanded, storage = defaultIntentStorage()) {
      if (!sessionId || !storage) return false;
      try {
        let map = {};
        try {
          const raw = storage.getItem(INTENT_EXPANDED_STORAGE_KEY);
          const parsed = raw ? JSON.parse(raw) : null;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed;
        } catch (_) { map = {}; }
        delete map[sessionId];
        if (expanded) map[sessionId] = true;
        const keys = Object.keys(map);
        while (keys.length > INTENT_STORAGE_LIMIT) delete map[keys.shift()];
        storage.setItem(INTENT_EXPANDED_STORAGE_KEY, JSON.stringify(map));
        return true;
      } catch (_) {
        return false;
      }
    }

    function normalizeIntentsPayload(payload, expectedSessionId) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.error) return [];
      if (expectedSessionId && payload.session_id && String(payload.session_id) !== String(expectedSessionId)) return [];
      if (!Array.isArray(payload.intents)) return [];
      return payload.intents.filter((item) => item && typeof item === 'object');
    }

    function IntentsList({ intents }) {
      const ordered = sortIntents(intents);
      return h('div', { className: 'dcc-intents-body', role: 'region', 'aria-label': '本对话目的详情' },
        ...ordered.map((intent, idx) => {
          const meta = intentStateMeta(intent.state);
          const label = intentStateLabel(intent);
          const jobsText = formatJobCounts(intent.job_counts);
          const deps = Array.isArray(intent.depends_on) ? intent.depends_on.filter((d) => typeof d === 'string' && d.trim()) : [];
          const verbatims = Array.isArray(intent.verbatim) ? intent.verbatim.filter((v) => v && typeof v === 'object') : [];
          const warnings = Array.isArray(intent.warnings) ? intent.warnings.filter((w) => w && typeof w.message === 'string' && w.message.trim()) : [];
          return h('article', { key: intent.id || `intent-${idx}`, className: `dcc-intent-item dcc-tone-${meta.tone}` },
            h('div', { className: 'dcc-intent-head' },
              h('div', { className: 'dcc-intent-title' },
                intent.id ? h('span', { className: 'dcc-intent-id' }, intent.id) : null,
                h('span', { className: 'dcc-intent-tag' }, String(intent.tag || intent.id || '未命名')),
                deps.length ? h('span', { className: 'dcc-intent-deps' }, `依赖 ${deps.join('、')}`) : null),
              h('span', { className: `dcc-intent-badge dcc-tone-${meta.tone}` },
                h('span', { 'aria-hidden': 'true' }, meta.icon),
                h('span', null, label))),
            jobsText ? h('div', { className: 'dcc-intent-meta' }, `任务：${jobsText}`) : null,
            ...warnings.map((w, wi) => h('div', { key: `warn-${wi}`, className: 'dcc-ov-intent-reason dcc-tone-warn', 'data-dcc-intent-warning': w.reason || 'warning' }, `⚠ ${w.message}`)),
            verbatims.length
              ? h('ul', { className: 'dcc-intent-verbatims', 'aria-label': '用户原话' },
                ...verbatims.map((v, vi) => {
                  const timeText = formatIntentTime(v.at);
                  const rawU = typeof v.u === 'string' && v.u.trim() ? v.u.trim() : '';
                  const rawSess = typeof v.session === 'string' && v.session.trim() ? v.session.trim() : '';
                  const shortSess = rawSess
                    ? (rawSess.startsWith('session-') ? rawSess.slice('session-'.length) : rawSess).slice(0, 8)
                    : '';
                  const multiSess = verbatims.some((item) => item?.session && item.session !== sessionId);
                  const uLabel = rawU && shortSess && multiSess ? `${shortSess}#${rawU}` : rawU;
                  const stamp = [uLabel, timeText].filter(Boolean).join(' · ');
                  return h('li', { key: `${rawSess || ''}-${v.u || vi}-${v.at || vi}`, className: 'dcc-intent-quote' },
                    h('span', { className: 'dcc-intent-quote-text' }, String(v.quote ?? '')),
                    stamp ? h('time', { className: 'dcc-intent-quote-time', dateTime: typeof v.at === 'string' ? v.at : undefined, title: typeof v.at === 'string' ? v.at : undefined }, stamp) : null);
                }))
              : h('div', { className: 'dcc-intent-empty-quote' }, '（无原话记录）'));
        }));
    }

    function ProjectOverviewContent({ data, loading = false, error = '', currentSessionId = '', onRefresh, onClose, embedded = false }) {
      const projects = Array.isArray(data?.projects) ? data.projects : [];
      const totalConvs = projects.reduce((sum, p) => sum + (Array.isArray(p?.conversations) ? p.conversations.length : 0), 0);
      const updatedLabel = formatIntentTime(data?.generated_at);

      const renderSummaryPill = (label, count, tone) => h('span', {
        className: `dcc-ov-pill ${count > 0 ? `dcc-tone-${tone}` : 'dcc-ov-pill-zero'}`,
      }, `${label} ${count}`);

      const body = h('div', { className: embedded ? 'dcc-ov-embedded' : 'dcc-ov-body' },
        h(Message, { text: error, error: true }),
        loading && !data ? h('p', { className: 'dcc-ov-empty', role: 'status' }, '正在读取项目总览…') : null,
        !loading && !error && data && projects.length === 0
          ? h('p', { className: 'dcc-ov-empty' }, '当前没有可显示的对话。')
          : null,
        ...projects.map((proj, pi) => {
          const counts = summarizeProjectCounts(proj);
          const convs = Array.isArray(proj?.conversations) ? proj.conversations : [];
          return h('section', { key: proj?.project || `proj-${pi}`, className: 'dcc-ov-project', 'aria-label': `项目 ${proj?.name || proj?.project || '未分组'}` },
            h('header', { className: 'dcc-ov-proj-head' },
              h('div', { className: 'dcc-ov-proj-info' },
                h('div', { className: 'dcc-ov-proj-name-row' },
                  h('span', { className: 'dcc-ov-proj-name' }, String(proj?.name || proj?.project || '未分组')),
                  h('span', { className: 'dcc-ov-proj-kind' }, proj?.is_git ? 'Git 仓库' : '工作目录')),
                proj?.project && proj.project !== proj.name
                  ? h('span', { className: 'dcc-ov-proj-path' }, String(proj.project))
                  : null),
              h('div', { className: 'dcc-ov-proj-summary', 'aria-label': '项目状态汇总' },
                renderSummaryPill('待合并', counts.ready_to_merge, 'ready'),
                renderSummaryPill('受阻', counts.blocked, 'error'),
                renderSummaryPill('等你', counts.waiting_user, 'warn'))),
            h('div', { className: 'dcc-ov-conv-list' },
              ...convs.map((conv, ci) => {
                const isCurrent = Boolean(currentSessionId && conv?.session_id === currentSessionId);
                const convTitle = String(conv?.purpose || conv?.title || '未命名对话');
                const convTime = formatIntentTime(conv?.updated_at);
                const intents = sortIntents(conv?.intents);
                const hasWaitingIntent = intents.some((i) => i?.state === 'waiting_user');
                const convWaitingReason = typeof conv?.waiting_reason === 'string' && conv.waiting_reason.trim()
                  ? conv.waiting_reason.trim()
                  : (conv?.status === 'waiting' && !hasWaitingIntent ? '等待你确认或回复' : '');
                const convWaitingNote = !hasWaitingIntent && convWaitingReason ? `等你：${convWaitingReason}` : '';
                const convMainCheckoutWarn = Array.isArray(conv?.merge_health?.issues)
                  ? conv.merge_health.issues.find((x) => x?.status === 'warning' && x?.reason === 'main_checkout_touched' && typeof x?.message === 'string' && x.message.trim())
                  : (conv?.merge_health?.status === 'warning' && conv?.merge_health?.reason === 'main_checkout_touched' && typeof conv?.merge_health?.message === 'string' && conv.merge_health.message.trim()
                      ? conv.merge_health : null);
                const convPersistWarns = Array.isArray(conv?.merge_health?.issues)
                  ? conv.merge_health.issues.filter((x) => x?.status === 'warning' && x?.reason === 'persist_into_worktree' && typeof x?.message === 'string' && x.message.trim())
                  : (conv?.merge_health?.status === 'warning' && conv?.merge_health?.reason === 'persist_into_worktree' && typeof conv?.merge_health?.message === 'string' && conv.merge_health.message.trim()
                      ? [conv.merge_health] : []);
                const convMainCheckoutInfos = Array.isArray(conv?.merge_health?.issues)
                  ? conv.merge_health.issues.filter((x) => x?.status === 'info' && typeof x?.message === 'string' && x.message.trim())
                  : [];
                const fallbackNote = !intents.length
                  ? (convWaitingNote
                      || (conv?.merge_health && conv.merge_health.status && conv.merge_health.status !== 'ok' && conv.merge_health.message
                          ? (conv.merge_health.status === 'warning' ? `⚠ ${conv.merge_health.message}` : `合并异常：${conv.merge_health.message}`) : ''))
                  : '';
                return h('div', {
                  key: conv?.session_id || `conv-${ci}`,
                  className: `dcc-ov-conv${isCurrent ? ' dcc-ov-conv-current' : ''}`,
                  'data-dcc-ov-conv': conv?.session_id || undefined,
                },
                  h('div', { className: 'dcc-ov-conv-head' },
                    h('div', { className: 'dcc-ov-conv-title-wrap' },
                      h('span', { className: 'dcc-ov-conv-title' }, convTitle),
                      isCurrent ? h('span', { className: 'dcc-ov-conv-current-tag' }, '当前对话') : null),
                    convTime ? h('time', { className: 'dcc-ov-conv-time' }, convTime) : null),
                  conv?.runner_complete === false
                    ? h('div', { className: 'dcc-ov-intent-reason dcc-tone-warn' }, '任务列表不完整，进度待确认。请稍后刷新。')
                    : null,
                  intents.length && convWaitingNote
                    ? h('div', { className: 'dcc-ov-intent-reason dcc-tone-warn', 'data-dcc-ov-conv-waiting': 'true' }, convWaitingNote)
                    : null,
                  intents.length && convMainCheckoutWarn
                    ? h('div', { className: 'dcc-ov-intent-reason dcc-tone-warn', 'data-dcc-ov-main-checkout-warn': 'true' }, `⚠ ${convMainCheckoutWarn.message}`)
                    : null,
                  ...(intents.length && convPersistWarns.length
                    ? convPersistWarns.map((w, wi) => h('div', { key: `persist-warn-${wi}`, className: 'dcc-ov-intent-reason dcc-tone-warn', 'data-dcc-ov-persist-warn': 'true' }, `⚠ ${w.message}`))
                    : []),
                  intents.length
                    ? h('ul', { className: 'dcc-ov-intent-list', 'aria-label': `${convTitle} 的目的清单` },
                        ...intents.map((intent, ii) => {
                          const meta = overviewStateMeta(intent?.state);
                          const label = overviewStateLabel(intent);
                          const updatedText = formatIntentTime(intent?.updated_at);
                          const needsReason = intent?.state === 'blocked' || intent?.state === 'waiting_user';
                          const reasonText = needsReason
                            ? (typeof intent?.reason === 'string' && intent.reason.trim()
                                ? intent.reason.trim()
                                : (intent.state === 'waiting_user' ? '等待你确认或回复' : '任务或合并受阻，需检查'))
                            : '';
                          const intentWarnings = Array.isArray(intent?.warnings)
                            ? intent.warnings.filter((w) => w && typeof w.message === 'string' && w.message.trim())
                            : [];
                          return h('li', { key: intent?.id || `intent-${ii}`, className: `dcc-ov-intent-row dcc-tone-${meta.tone}` },
                            h('div', { className: 'dcc-ov-intent-main' },
                              intent?.id ? h('span', { className: 'dcc-intent-id' }, intent.id) : null,
                              h('span', { className: 'dcc-ov-intent-tag' }, String(intent?.tag || intent?.id || '未命名')),
                              h('span', { className: `dcc-intent-badge dcc-tone-${meta.tone}` },
                                h('span', { 'aria-hidden': 'true' }, meta.icon),
                                h('span', null, label)),
                              updatedText ? h('time', { className: 'dcc-ov-intent-time', dateTime: typeof intent?.updated_at === 'string' ? intent.updated_at : undefined }, updatedText) : null),
                            reasonText ? h('div', { className: 'dcc-ov-intent-reason' }, `原因：${reasonText}`) : null,
                            ...intentWarnings.map((w, wi) => h('div', { key: `ov-warn-${wi}`, className: 'dcc-ov-intent-reason dcc-tone-warn', 'data-dcc-ov-intent-warning': w.reason || 'warning' }, `⚠ ${w.message}`)));
                        }))
                    : h('div', { className: 'dcc-ov-empty' }, fallbackNote || '暂无目的记录'),
                  convMainCheckoutInfos.length
                    ? h('details', { className: 'dcc-ov-info-details', 'data-dcc-ov-main-checkout-info': 'true' },
                        h('summary', null, `主检出脏文件变更记录（${convMainCheckoutInfos.length} 项）`),
                        h('ul', { className: 'dcc-ov-info-list' },
                          ...convMainCheckoutInfos.map((info, ii) => {
                            const infoTime = formatIntentTime(info.updatedAt);
                            return h('li', { key: `ov-info-${ii}` },
                              `${info.message}${info.repo ? ` · ${info.repo}` : ''}${infoTime ? ` · ${infoTime}` : ''}`);
                          })))
                    : null);
              })));
        }));

      if (embedded) return body;

      const modal = h('div', {
        className: 'dcc-ov-backdrop',
        'data-dcc-overview-backdrop': 'true',
        onClick: (event) => { if (event && event.target === event.currentTarget) onClose?.(); },
      },
        h('div', {
          className: 'dcc-ov-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '项目总览',
        },
          h('div', { className: 'dcc-ov-header' },
            h('div', { className: 'dcc-ov-title-group' },
              h('h3', { className: 'dcc-ov-title' }, '项目总览'),
              h('span', { className: 'dcc-ov-subtitle' },
                `只读 · 共 ${projects.length} 个项目 · ${totalConvs} 个对话${updatedLabel ? ` · 更新于 ${updatedLabel}` : ''}`)),
            h('div', { className: 'dcc-ov-header-actions' },
              onRefresh ? h('button', { type: 'button', className: 'dcc-ov-btn', disabled: loading, onClick: onRefresh }, loading ? '刷新中…' : '刷新') : null,
              onClose ? h('button', { type: 'button', className: 'dcc-ov-btn', onClick: onClose }, '关闭') : null)),
          body));
      const portalTarget = typeof document !== 'undefined' && document?.body ? document.body : null;
      return createPortal && portalTarget ? createPortal(modal, portalTarget) : modal;
    }

    function IntentsDock(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId
        : (typeof props?.session?.id === 'string' ? props.session.id : '');
      const storage = props?.storage;
      const selftest = props?.selftest;
      const [data, setData] = useState({ sessionId: '', intents: [], settled: false });
      const [expandedState, setExpandedState] = useState({ sessionId: '', value: false });
      const [measuredUnits, setMeasuredUnits] = useState(56);
      const [overviewOpen, setOverviewOpen] = useState(false);
      const [overviewData, setOverviewData] = useState(null);
      const [overviewLoading, setOverviewLoading] = useState(false);
      const [overviewError, setOverviewError] = useState('');
      const barRef = useRef(null);
      const overviewAbortRef = useRef(null);

      useEffect(() => () => {
        overviewAbortRef.current?.abort();
        overviewAbortRef.current = null;
      }, []);

      useEffect(() => {
        if (!overviewOpen || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
        const onKeyDown = (event) => {
          if (event?.key === 'Escape') setOverviewOpen(false);
        };
        try { window.addEventListener('keydown', onKeyDown); } catch (_) { return undefined; }
        return () => { try { window.removeEventListener('keydown', onKeyDown); } catch (_) {} };
      }, [overviewOpen]);

      async function loadOverview() {
        overviewAbortRef.current?.abort();
        const controller = new AbortController();
        overviewAbortRef.current = controller;
        setOverviewLoading(true);
        setOverviewError('');
        try {
          const value = await api('/workspace/overview', controller.signal);
          if (!controller.signal.aborted) setOverviewData(value);
        } catch (error) {
          if (!controller.signal.aborted) setOverviewError(userError(error.message, '暂时无法读取项目总览，请稍后重试。'));
        } finally {
          if (!controller.signal.aborted) setOverviewLoading(false);
        }
      }

      function openOverview() {
        setOverviewOpen(true);
        loadOverview();
      }

      function closeOverview() {
        overviewAbortRef.current?.abort();
        overviewAbortRef.current = null;
        setOverviewOpen(false);
      }

      useEffect(() => {
        setExpandedState({ sessionId, value: readIntentExpanded(sessionId, storage) });
        overviewAbortRef.current?.abort();
        overviewAbortRef.current = null;
        setOverviewOpen(false);
      }, [sessionId, storage]);

      useEffect(() => {
        if (!sessionId) {
          setData({ sessionId: '', intents: [], settled: Boolean(selftest) });
          return undefined;
        }
        const controller = new AbortController();
        let timer;
        let reading = false;
        const clearPending = () => {
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
        };
        const schedule = () => {
          clearPending();
          if (!selftest && !controller.signal.aborted) timer = setTimeout(read, INTENT_POLL_MS);
        };
        async function read() {
          clearPending();
          if (controller.signal.aborted || reading) return;
          if (!selftest && globalThis.document?.hidden) {
            schedule();
            return;
          }
          reading = true;
          try {
            if (selftest) {
              const value = await selftest.read(`/session/intents?session_id=${encodeURIComponent(sessionId)}`, controller.signal);
              if (!controller.signal.aborted) {
                setData({ sessionId, intents: normalizeIntentsPayload(value, sessionId), settled: true });
              }
              return;
            }
            const response = await fetch(`${PREFIX}/session/intents?session_id=${encodeURIComponent(sessionId)}`, {
              credentials: 'same-origin',
              signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            if (!response || !response.ok) {
              setData({ sessionId, intents: [], settled: false });
            } else {
              let value = null;
              try { value = await response.json(); } catch (_) { value = null; }
              if (!controller.signal.aborted) {
                setData({ sessionId, intents: normalizeIntentsPayload(value, sessionId), settled: false });
              }
            }
          } catch (_) {
            if (!controller.signal.aborted) setData({ sessionId, intents: [], settled: Boolean(selftest) });
          } finally {
            reading = false;
            schedule();
          }
        }
        const doc = globalThis.document;
        const onVisibilityChange = () => {
          if (controller.signal.aborted || doc?.hidden) return;
          clearPending();
          read();
        };
        if (!selftest && doc && typeof doc.addEventListener === 'function') {
          try { doc.addEventListener('visibilitychange', onVisibilityChange); } catch (_) { /* ignore */ }
        }
        read();
        return () => {
          controller.abort();
          clearPending();
          if (!selftest && doc && typeof doc.removeEventListener === 'function') {
            try { doc.removeEventListener('visibilitychange', onVisibilityChange); } catch (_) { /* ignore */ }
          }
        };
      }, [sessionId, selftest]);

      useEffect(() => {
        if (selftest && data.settled && data.sessionId === sessionId) {
          selftest.finish();
        }
      }, [selftest, data.settled, data.sessionId, sessionId]);

      const activeIntents = sessionId && data.sessionId === sessionId ? data.intents : [];
      const expanded = sessionId && expandedState.sessionId === sessionId
        ? expandedState.value : readIntentExpanded(sessionId, storage);

      useEffect(() => {
        if (selftest || !sessionId) return undefined;
        mountedDocksMap.set(sessionId, activeIntents.length);
        return () => {
          mountedDocksMap.delete(sessionId);
        };
      }, [selftest, sessionId, activeIntents.length]);

      useEffect(() => {
        if (!activeIntents.length || expanded) return undefined;
        const el = barRef.current;
        if (!el) return undefined;
        const measure = () => {
          const width = el.clientWidth;
          if (typeof width === 'number' && width > 0) {
            const next = Math.max(18, Math.floor((width - 110) / 6.5));
            setMeasuredUnits((old) => (old === next ? old : next));
          }
        };
        measure();
        if (typeof ResizeObserver !== 'function') return undefined;
        try {
          const observer = new ResizeObserver(measure);
          observer.observe(el);
          return () => observer.disconnect();
        } catch (_) {
          return undefined;
        }
      }, [activeIntents.length > 0, expanded]);

      if (!sessionId || !activeIntents.length) return null;

      const summary = buildCollapsedIntents(activeIntents, {
        maxUnits: typeof props?.maxUnits === 'number' ? props.maxUnits : measuredUnits,
      });

      function toggleExpanded() {
        const next = !expanded;
        setExpandedState({ sessionId, value: next });
        writeIntentExpanded(sessionId, next, storage);
      }

      const chips = [];
      summary.visible.forEach((item, idx) => {
        if (idx > 0) chips.push(h('span', { key: `sep-${idx}`, className: 'dcc-intents-sep', 'aria-hidden': 'true' }, '·'));
        chips.push(h('span', {
          key: item.id || `chip-${idx}`,
          className: `dcc-intent-chip dcc-tone-${item.tone}`,
          title: `${item.id} ${item.intent.tag || ''}（${item.label}）`,
        },
          h('span', { className: 'dcc-intent-icon', 'aria-hidden': 'true' }, item.icon),
          h('span', { className: 'dcc-intent-chip-tag' }, item.displayTag)));
      });

      return h('div', { className: 'dcc-intents-dock', 'data-dcc-intents-dock': sessionId, 'data-dcc-intent-count': String(activeIntents.length) },
        h('style', null, DOCK_CSS + OVERVIEW_CSS),
        h('div', { className: 'dcc-intents-card' },
          h('div', { className: 'dcc-intents-bar-row' },
            h('button', {
              ref: barRef,
              type: 'button',
              className: 'dcc-intents-bar',
              'aria-expanded': expanded ? 'true' : 'false',
              'aria-label': `${summary.text}，${expanded ? '点击收起' : '点击展开'}`,
              onClick: toggleExpanded,
            },
              h('span', { className: 'dcc-intents-prefix' }, summary.prefix),
              h('span', { className: 'dcc-intents-strip' }, ...chips),
              summary.overflowCount > 0 ? h('span', { className: 'dcc-intents-overflow' }, `+${summary.overflowCount}`) : null,
              h('span', { className: 'dcc-intents-toggle', 'aria-hidden': 'true' }, expanded ? '收起 ▴' : '▾')),
            h('button', {
              type: 'button',
              className: 'dcc-intents-all-btn',
              'aria-haspopup': 'dialog',
              'aria-expanded': overviewOpen ? 'true' : 'false',
              'aria-label': '查看全部项目总览',
              title: '查看全部项目的对话与目的总览（只读）',
              onClick: openOverview,
            }, '全部')),
          expanded ? h(IntentsList, { intents: activeIntents }) : null),
        overviewOpen ? h(ProjectOverviewContent, {
          data: overviewData,
          loading: overviewLoading,
          error: overviewError,
          currentSessionId: sessionId,
          onRefresh: loadOverview,
          onClose: closeOverview,
        }) : null);
    }

    const SUBAGENT_POLL_MS = 8000;
    const RESULT_KIND = 'conductor-subagent-result';
    const MARKDOWN_LABELS = {
      code: {
        copyLabel: '复制', copiedLabel: '已复制',
        toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消自动换行' },
      },
      footnotes: '脚注',
    };

    function subagentMarkdown(text) {
      return MarkdownText
        ? h(MarkdownText, { text, streaming: false, labels: MARKDOWN_LABELS })
        : h('div', { style: { whiteSpace: 'pre-wrap' } }, text);
    }

    function parseSubagentResult(text) {
      const [header, ...lines] = text.split(/\r?\n/);
      const heading = header.replace(/^(?:✅|⚠️?|❌|📦)\s*/, '');
      const parts = heading.match(/^([^（]+)（([^）]+)）(?:：(.*))?$/);
      const title = parts?.[3] ? parts[1] + ' · ' + parts[3] : parts?.[1] || heading;
      const meta = parts ? parts[2].split('｜') : [];
      const counts = meta[0]?.match(/^(\d+)\/(\d+) 成功$/);
      let status = 'success';
      if (header.startsWith('❌') || counts?.[1] === '0') status = 'error';
      else if (header.startsWith('⚠') || (counts && counts[1] !== counts[2])) status = 'warn';
      const body = lines.join('\n')
        .replace(/^(?:结果已自动汇回主对话上下文。|全部子代理结论已合并汇回主对话：)\n?/, '')
        .replace(/^\n*结果：\n/, '').replace(/^\n+/, '');
      return { title, meta, status, body };
    }

    const subagentResultDefinition = {
      kind: RESULT_KIND,
      target: 'chat',
      match(event) {
        if (event.type !== 'command/run' && event.type !== 'command/done') return null;
        const { commandId: id, args, text, name } = event.data;
        const start = event.type === 'command/run';
        if (id?.startsWith('derive-card-')) {
          // DSH assigns exclusivity per event. Claim only the old result argument formats on run.
          if (start) {
            if (name !== 'ds' && name !== 'derive') return null;
            if (!/^(?:(?:追问 )?#\d+ (?!自动切换轻装重试$)|批次 .+ 汇总$)/.test(args)) return null;
          } else if (!/^(?:(?:✅|⚠️?|❌) 并行 #\d+\b(?!\s*(?:已启动|自动切换轻装重试))|(?:✅|⚠️?|📦) (?:批量并行|批次并发已完成))/.test(text)) return null;
        } else if (!id?.startsWith('derive-result-')) return null;
        return { id, role: start ? 'start' : 'update', exclusive: true };
      },
      start: () => null,
      update: (_context, match) => match,
      buildViewNode(context) {
        // A history page can start with command/done before its run has loaded.
        const done = context.state ?? context.matches?.find(m => m.event.type === 'command/done');
        if (!done) return null;
        return {
          key: context.key, id: context.id, kind: RESULT_KIND, target: 'chat',
          anchorSeq: done.event.seq, location: context.start?.location ?? done.location ?? { kind: 'unresolved' },
          groupTree: 'turn', visibility: 'visible', data: parseSubagentResult(done.event.data.text || ''),
        };
      },
    };

    const SUBAGENT_RESULT_CSS = `
      .dcc-result { min-width: 0; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; }
      .dcc-result-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 10px 14px; background: var(--dsw-alias-bg-module-platform); border-radius: 12px; font-size: 13px; }
      .dcc-result-head:has(+ .dcc-result-body) { border-radius: 12px 12px 0 0; border-bottom: 1px solid var(--dsw-alias-border-l2); }
      .dcc-result-title { display: flex; gap: 8px; align-items: baseline; flex: 1 1 180px; min-width: 0; overflow-wrap: anywhere; }
      .dcc-result-title::before { content: ''; width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--dsw-alias-state-success-primary); }
      .dcc-result-warn::before { background: var(--dsw-alias-state-warn-primary); }
      .dcc-result-error::before { background: var(--dsw-alias-state-error-primary); }
      .dcc-result-meta { padding: 3px 8px; border-radius: 999px; font-size: 12px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); }
      .dcc-result-head button { border: 0; border-radius: 6px; font: inherit; padding: 4px 8px; color: inherit; background: transparent; cursor: pointer; }
      .dcc-result-head button:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .dcc-result-body { padding: 14px 16px; overflow-wrap: anywhere; user-select: text; min-width: 0; }
    `;

    function SubagentResultView({ node }) {
      const { title, meta, status, body } = node.data;
      const [expanded, setExpanded] = useState(true);
      const [copyLabel, setCopyLabel] = useState('复制');
      const copy = async () => {
        try {
          await navigator.clipboard.writeText(body || title);
          setCopyLabel('已复制');
        } catch { setCopyLabel('复制失败'); }
      };
      return h('section', { className: 'dcc-result' },
        h('style', null, SUBAGENT_RESULT_CSS),
        h('div', { className: 'dcc-result-head' },
          h('strong', { className: 'dcc-result-title dcc-result-' + status }, title),
          meta.map((label, i) => h('span', { className: 'dcc-result-meta', key: i }, label)),
          h('button', { type: 'button', onClick: copy, 'aria-live': 'polite' }, copyLabel),
          body ? h('button', {
            type: 'button', 'aria-expanded': expanded, onClick: () => setExpanded(v => !v),
          }, expanded ? '收起' : '展开') : null),
        expanded && body ? h('div', { className: 'dcc-result-body' }, subagentMarkdown(body)) : null);
    }

    const SUBAGENT_CSS = `
      .dcc-sub-dock { margin: 0 0 6px; font-size: 12px; color: var(--dsw-alias-label-primary); }
      .dcc-sub-backdrop { position: fixed; inset: 0; z-index: 9999; background: var(--dsw-alias-bg-mask-1); display: grid; place-items: center; }
      .dcc-sub-modal { width: min(1120px, 96vw); height: min(840px, 92vh); display: flex; flex-direction: column; overflow: hidden; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: var(--dsw-radius-panel); box-shadow: var(--dsw-elevation-panel); font-size: 13px; line-height: 1.5; }
      .dcc-sub-head, .dcc-sub-detail-head, .dcc-sub-quickbar, .dcc-sub-goalbar, .dcc-sub-banner, .dcc-sub-batch-box, .dcc-sub-notice, .dcc-sub-ask, .dcc-sub-queue-strip {
        display: flex; flex: none; align-items: center; gap: 8px; padding: 10px 16px; border-bottom: 1px solid var(--dsw-alias-border-l2);
      }
      .dcc-sub-head, .dcc-sub-detail-head, .dcc-sub-goalbar, .dcc-sub-banner-row, .dcc-sub-batch-foot, .dcc-sub-item-top, .dcc-sub-msg-role { justify-content: space-between; }
      .dcc-sub-head, .dcc-sub-head-actions, .dcc-sub-quickbar, .dcc-sub-goalbar, .dcc-sub-goalbar-actions, .dcc-sub-banner-row, .dcc-sub-batch-foot, .dcc-sub-batch-opts { flex-wrap: wrap; }
      .dcc-sub-head-actions, .dcc-sub-head-title, .dcc-sub-goalbar-actions, .dcc-sub-goal-input, .dcc-sub-banner-row, .dcc-sub-banner-item, .dcc-sub-batch-foot, .dcc-sub-batch-opts, .dcc-sub-batch-opts label, .dcc-sub-item-top, .dcc-sub-msg-role { display: flex; align-items: center; gap: 8px; }
      .dcc-sub-head-title { font-size: 15px; font-weight: 600; }
      .dcc-sub-head-meta, .dcc-sub-detail-sub, .dcc-sub-item-meta, .dcc-sub-notice, .dcc-sub-msg-role, .dcc-sub-empty { font-size: 12px; color: var(--dsw-alias-label-secondary); font-weight: 400; }
      .dcc-sub-detail-sub, .dcc-sub-detail-title, .dcc-sub-banner-text, .dcc-sub-badge { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dcc-sub-bar, .dcc-sub-btn, .dcc-sub-tools summary {
        display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 7px;
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer;
      }
      .dcc-sub-bar, .dcc-sub-tools summary { border-radius: 999px; }
      .dcc-sub-bar:hover, .dcc-sub-btn:hover, .dcc-sub-tools summary:hover, .dcc-sub-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .dcc-sub-btn-primary { color: var(--dsw-alias-label-primary-foreground); background: var(--dsw-alias-button-primary-fill); border-color: transparent; }
      .dcc-sub-btn-primary:hover { background: var(--dsw-alias-button-primary-hover); }
      .dcc-sub-btn:disabled { opacity: .55; cursor: not-allowed; }
      .dcc-sub-modal :is(input[type=text], textarea) { min-width: 0; flex: 1; padding: 7px 10px; border: 1px solid var(--dsw-alias-border-l4); border-radius: 7px; color: var(--dsw-alias-label-primary); background: var(--dsw-specific-input-major); font: inherit; }
      .dcc-sub-modal :is(input, textarea)::placeholder { color: var(--dsw-alias-label-secondary); opacity: 1; }
      .dcc-sub-modal :focus-visible, .dcc-sub-bar:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }
      .dcc-sub-quickbar input[type=text] { flex-basis: 240px; }
      .dcc-sub-goal-input, .dcc-sub-banner-text { flex: 1; min-width: 0; }
      .dcc-sub-banner, .dcc-sub-batch-box, .dcc-sub-queue-strip { flex-direction: column; align-items: stretch; font-size: 12px; }
      .dcc-sub-banner-items { display: grid; gap: 4px; max-height: 110px; overflow-y: auto; }
      .dcc-sub-banner-item { padding: 4px 8px; border-radius: 6px; background: var(--dsw-alias-bg-layer-1); }
      .dcc-sub-batch-box textarea { min-height: 76px; resize: vertical; }
      .dcc-sub-batch-opts label { cursor: pointer; }
      .dcc-sub-ask, .dcc-sub-queue-strip { border-bottom: none; border-top: 1px solid var(--dsw-alias-border-l2); }
      .dcc-sub-goalbar, .dcc-sub-banner, .dcc-sub-queue-strip, .dcc-sub-list, .dcc-sub-messages { background: var(--dsw-alias-bg-module-platform); }
      .dcc-sub-goalbar { font-size: 12px; }
      .dcc-sub-goalbar-paused { box-shadow: inset 3px 0 var(--dsw-alias-state-warn-primary); }
      .dcc-sub-body { flex: 1; min-height: 0; display: flex; }
      .dcc-sub-list { width: min(280px, 30%); flex: none; border-right: 1px solid var(--dsw-alias-border-l2); overflow-y: auto; padding: 8px; }
      .dcc-sub-item { text-align: left; width: 100%; padding: 10px; margin-bottom: 5px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: inherit; cursor: pointer; font: inherit; display: grid; grid-template-columns: minmax(0, 1fr); gap: 5px; }
      .dcc-sub-item.active { background: var(--dsw-alias-bg-layer-1); border-color: var(--dsw-alias-state-business-primary); }
      .dcc-sub-item-top { font-size: 12px; flex-wrap: wrap; }
      .dcc-sub-badge, .dcc-sub-detail-title { font-weight: 600; }
      .dcc-sub-item-title { font-weight: 500; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
      .dcc-sub-status, .dcc-sub-gbadge, .dcc-sub-qbadge { padding: 1px 6px; border-radius: 999px; font-size: 11px; background: var(--dsw-alias-interactive-bg-active); }
      .dcc-sub-status-completed, .dcc-sub-gbadge { background: var(--dsw-alias-state-success-tertiary); }
      .dcc-sub-status-running, .dcc-sub-gbadge-paused { background: var(--dsw-alias-state-warn-tertiary); }
      .dcc-sub-status-error { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); }
      .dcc-sub-qbadge { background: var(--dsw-alias-state-business-tertiary); }
      .dcc-sub-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary); }
      .dcc-sub-detail { flex: 1; min-width: 0; display: flex; flex-direction: column; }
      .dcc-sub-messages { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 16px; }
      .dcc-sub-msg { padding: 12px 16px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); overflow-wrap: anywhere; user-select: text; font-size: 14px; }
      .dcc-sub-msg + .dcc-sub-msg { margin-top: 12px; }
      .dcc-sub-msg-user { border-left: 3px solid var(--dsw-alias-state-business-primary); }
      .dcc-sub-msg-error { border-left: 3px solid var(--dsw-alias-state-error-primary); }
      .dcc-sub-modal .dcc-error { color: var(--dsw-alias-state-error-primary); }
      .dcc-sub-msg-role { margin-bottom: 8px; font-weight: 500; }
      .dcc-sub-msg-text { white-space: pre-wrap; line-height: 1.65; }
      .dcc-sub-tools { margin: 6px 0; }
      .dcc-sub-tools summary { list-style: none; color: var(--dsw-alias-label-secondary); }
      .dcc-sub-tools summary::after { content: '▸ 展开过程'; }
      .dcc-sub-tools[open] summary::after { content: '▾ 收起过程'; }
      .dcc-sub-tools ol { margin: 8px 0; padding-left: 24px; font-size: 12px; line-height: 1.8; color: var(--dsw-alias-label-secondary); }
      .dcc-sub-empty { padding: 28px 18px; text-align: center; }
    `;

    function formatSubagentDuration(item) {
      if (!item?.startedAt) return '';
      const end = item.finishedAt || Date.now();
      const sec = Math.max(0, Math.round((end - item.startedAt) / 1000));
      if (sec < 60) return `${sec}秒`;
      const min = Math.floor(sec / 60);
      const rem = sec % 60;
      return rem > 0 ? `${min}分${rem}秒` : `${min}分钟`;
    }

    function subagentStatusMeta(status) {
      if (status === 'running') return { label: '运行中', cls: 'dcc-sub-status-running' };
      if (status === 'error') return { label: '出错', cls: 'dcc-sub-status-error' };
      if (status === 'aborted') return { label: '已停止', cls: 'dcc-sub-status-aborted' };
      return { label: '已完成', cls: 'dcc-sub-status-completed' };
    }

    function SubagentsModal({ sessionId, subagents, parentQueue = [], loadingList, listError, onRefreshList, onOpenSidebarTasks, onClose }) {
      const [selectedId, setSelectedId] = useState(() => subagents[0]?.childId || null);
      const [transcript, setTranscript] = useState(null);
      const [loadingTr, setLoadingTr] = useState(false);
      const [trError, setTrError] = useState('');
      const [askText, setAskText] = useState('');
      const [asking, setAsking] = useState(false);
      const [askNotice, setAskNotice] = useState('');
      const [batchOpen, setBatchOpen] = useState(false);
      const [batchText, setBatchText] = useState('');
      const [batchDirect, setBatchDirect] = useState(true);
      const [batchWake, setBatchWake] = useState(false);
      const [batchBusy, setBatchBusy] = useState(false);
      const [batchNotice, setBatchNotice] = useState('');
      const [draining, setDraining] = useState(false);
      const [quickText, setQuickText] = useState('');
      const [quickBusy, setQuickBusy] = useState(false);
      const [goalBusy, setGoalBusy] = useState(false);
      const [goalNotice, setGoalNotice] = useState('');
      const [goalEditOpen, setGoalEditOpen] = useState(false);
      const [goalDraft, setGoalDraft] = useState('');

      useEffect(() => {
        if (!subagents.length) { setSelectedId(null); return; }
        if (!selectedId || !subagents.some((s) => s.childId === selectedId)) {
          setSelectedId(subagents[0].childId);
        }
      }, [subagents, selectedId]);

      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [onClose]);

      const loadTranscript = async (cid, signal) => {
        if (!sessionId || !cid) return;
        setLoadingTr(true);
        setTrError('');
        try {
          const res = await api(`/session/subagent/transcript?session_id=${encodeURIComponent(sessionId)}&child_id=${encodeURIComponent(cid)}`, signal);
          setTranscript(res.transcript ?? null);
        } catch (err) {
          if (err?.name !== 'AbortError') setTrError(err?.message || '读取对话失败');
        } finally {
          setLoadingTr(false);
        }
      };

      useEffect(() => {
        if (!selectedId) { setTranscript(null); return undefined; }
        const ac = new AbortController();
        loadTranscript(selectedId, ac.signal);
        return () => ac.abort();
      }, [sessionId, selectedId]);

      const selected = subagents.find((s) => s.childId === selectedId) || null;
      const selectedGoal = selected?.goalState || transcript?.goalState || null;
      const runningCount = subagents.filter((s) => s.status === 'running').length;

      const submitQuickLaunch = async (mode) => {
        const task = quickText.trim();
        if (!task || quickBusy) return;
        setQuickBusy(true);
        setBatchNotice('');
        try {
          const res = await api('/session/subagent/launch', undefined, {
            sessionId,
            task,
            mode,
            direct: true,
          });
          setQuickText('');
          if (mode === 'goal-session') {
            setBatchNotice(`🎯 已另开独立长跑对话（Goal 已武装，不拖慢主对话，原生 Goal 按钮全可用）：${res.title || task.slice(0, 24)}${res.sessionId ? ` (${res.sessionId.slice(0, 14)}…)` : ''}`);
          } else {
            setBatchNotice(`⚡ 已派出轻装并行支线：${res.title || task.slice(0, 24)}（跑完自动在主对话弹结论卡片）`);
          }
          onRefreshList();
        } catch (err) {
          setBatchNotice(`启动失败：${err?.message || '请稍后重试'}`);
        } finally {
          setQuickBusy(false);
        }
      };

      const submitSubagentGoal = async (action, objective = '') => {
        if (!selected || goalBusy) return;
        setGoalBusy(true);
        setGoalNotice('');
        try {
          const res = await api('/session/subagent/goal', undefined, {
            sessionId,
            childId: selected.childId,
            action,
            ...(action === 'create' ? { objective } : {}),
          });
          setGoalNotice(res?.message || 'Goal 操作已完成。');
          setGoalEditOpen(false);
          setGoalDraft('');
          onRefreshList();
          setTimeout(() => loadTranscript(selected.childId), 900);
        } catch (err) {
          setGoalNotice(`Goal 操作失败：${err?.message || '请稍后重试'}`);
        } finally {
          setGoalBusy(false);
        }
      };

      const submitAsk = async () => {
        const prompt = askText.trim();
        if (!selected || !prompt || asking) return;
        setAsking(true);
        setAskNotice('');
        try {
          const res = await api('/session/subagent/ask', undefined, { sessionId, childId: selected.childId, prompt });
          setAskText('');
          const pos = Number(res?.queuePosition) || 1;
          setAskNotice(pos > 1
            ? `已排进该子代理专属队列（第 ${pos} 位），上一步完成后自动按顺序执行并汇回主对话。`
            : '已发送追问，子代理正在保留原上下文继续执行（完成后会在主对话弹出结果卡片）。');
          onRefreshList();
          setTimeout(() => loadTranscript(selected.childId), 1200);
        } catch (err) {
          setAskNotice(`发送失败：${err?.message || '请稍后重试'}`);
        } finally {
          setAsking(false);
        }
      };

      const submitBatch = async () => {
        const tasks = batchText
          .split(/\r?\n/)
          .map((l) => l.trim().replace(/^(?:\d+[.、)）]|[-*•])\s*/, '').trim())
          .filter(Boolean)
          .slice(0, 10);
        if (!tasks.length || batchBusy) return;
        setBatchBusy(true);
        setBatchNotice('');
        try {
          const res = await api('/session/subagent/batch', undefined, {
            sessionId,
            tasks,
            direct: batchDirect,
            wake: batchWake,
          });
          setBatchText('');
          setBatchNotice(`已同时拉起 ${res.launched} 个并行子代理${res.batchId ? `（批次 ${res.batchId}）` : ''}，全部完成后自动汇总合并回主对话。`);
          onRefreshList();
        } catch (err) {
          setBatchNotice(`启动失败：${err?.message || '请稍后重试'}`);
        } finally {
          setBatchBusy(false);
        }
      };

      const submitDrain = async (messageIds = null) => {
        if (draining || !parentQueue.length) return;
        setDraining(true);
        setBatchNotice('');
        try {
          const res = await api('/session/subagent/drain', undefined, {
            sessionId,
            ...(Array.isArray(messageIds) ? { messageIds } : {}),
            direct: batchDirect,
            wake: batchWake,
          });
          setBatchNotice(`⚡ 已将主对话排队中的 ${res.drained} 条任务转为并行子代理同时执行，全部跑完将自动汇总回主对话。`);
          onRefreshList();
        } catch (err) {
          setBatchNotice(`转派失败：${err?.message || '请稍后重试'}`);
        } finally {
          setDraining(false);
        }
      };

      const modal = h('div', {
        className: 'dcc-sub-backdrop',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '子代理列表与完整对话面板',
        onClick: (e) => { if (e.target === e.currentTarget) onClose(); },
      },
        h('div', { className: 'dcc-sub-modal' },
          h('div', { className: 'dcc-sub-head' },
            h('div', { className: 'dcc-sub-head-title' },
              h('span', null, '子代理列表与历史对话'),
              h('span', { className: 'dcc-sub-head-meta' },
                `共 ${subagents.length} 个${runningCount > 0 ? ` · ${runningCount} 个运行中` : ''}`)),
            h('div', { className: 'dcc-sub-head-actions' },
              h('button', {
                type: 'button',
                className: `dcc-sub-btn${batchOpen ? ' dcc-sub-btn-primary' : ''}`,
                onClick: () => setBatchOpen((v) => !v),
              }, batchOpen ? '收起批量并发' : '⚡ 批量并发'),
              onOpenSidebarTasks ? h('button', { type: 'button', className: 'dcc-sub-btn', onClick: () => { onOpenSidebarTasks(); onClose(); } }, '打开右侧栏任务页') : null,
              h('button', { type: 'button', className: 'dcc-sub-btn', disabled: loadingList, onClick: onRefreshList }, loadingList ? '刷新中…' : '刷新列表'),
              h('button', { type: 'button', className: 'dcc-sub-btn', onClick: onClose }, '关闭'))),
          h('div', { className: 'dcc-sub-quickbar' },
            h('input', {
              type: 'text',
              value: quickText,
              placeholder: '不用记命令：输入一句话，短活点「⚡ 派支线」，长跑点「🎯 独立长跑 Goal」…',
              disabled: quickBusy,
              onChange: (e) => setQuickText(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitQuickLaunch('subagent'); } },
            }),
            h('button', {
              type: 'button',
              className: 'dcc-sub-btn',
              disabled: quickBusy || !quickText.trim(),
              onClick: () => submitQuickLaunch('subagent'),
            }, quickBusy ? '启动中…' : '⚡ 派支线'),
            h('button', {
              type: 'button',
              className: 'dcc-sub-btn dcc-sub-btn-primary',
              disabled: quickBusy || !quickText.trim(),
              onClick: () => submitQuickLaunch('goal-session'),
            }, quickBusy ? '启动中…' : '🎯 独立长跑 Goal')),
          parentQueue.length > 0 ? h('div', { className: 'dcc-sub-banner' },
            h('div', { className: 'dcc-sub-banner-row' },
              h('strong', { style: { fontSize: '12.5px' } }, `⚡ 主对话当前有 ${parentQueue.length} 条消息正在串行排队（可一键转并行子代理提速）`),
              h('button', {
                type: 'button',
                className: 'dcc-sub-btn dcc-sub-btn-primary',
                disabled: draining,
                onClick: () => submitDrain(null),
              }, draining ? '转派中…' : `全部转并发 (${parentQueue.length} 条)`)),
            h('div', { className: 'dcc-sub-banner-items' },
              parentQueue.map((q, idx) => h('div', { key: q.id || idx, className: 'dcc-sub-banner-item' },
                h('span', { className: 'dcc-sub-banner-text', title: q.text }, `${idx + 1}. ${q.preview}${q.attachmentCount > 0 ? `（含${q.attachmentCount}附件）` : ''}`),
                h('button', {
                  type: 'button',
                  className: 'dcc-sub-btn',
                  disabled: draining,
                  onClick: () => submitDrain([q.id]),
                }, '转并发'))))) : null,
          batchOpen ? h('div', { className: 'dcc-sub-batch-box' },
            h('textarea', {
              value: batchText,
              placeholder: '一行输入一条任务（最多 10 条），例如：\n1. 查 Ubuntu 代理池状态\n2. 核对 Windows 远程桌面端口\n3. 整理下一步清单',
              disabled: batchBusy,
              onChange: (e) => setBatchText(e.target.value),
            }),
            h('div', { className: 'dcc-sub-batch-foot' },
              h('div', { className: 'dcc-sub-batch-opts' },
                h('label', null,
                  h('input', { type: 'checkbox', checked: batchDirect, onChange: (e) => setBatchDirect(e.target.checked) }),
                  h('span', null, 'DeepSeek 直接执行（不勾选则指挥 Gemini）')),
                h('label', null,
                  h('input', { type: 'checkbox', checked: batchWake, onChange: (e) => setBatchWake(e.target.checked) }),
                  h('span', null, '全部跑完后自动唤醒主对话综合收口'))),
              h('button', {
                type: 'button',
                className: 'dcc-sub-btn dcc-sub-btn-primary',
                disabled: batchBusy || !batchText.trim(),
                onClick: submitBatch,
              }, batchBusy ? '启动中…' : '⚡ 立即并发启动'))) : null,
          batchNotice ? h('div', { className: 'dcc-sub-notice' }, batchNotice) : null,
          h('div', { className: 'dcc-sub-body' },
            h('div', { className: 'dcc-sub-list' },
              listError ? h('div', { className: 'dcc-error', style: { padding: '8px' } }, listError) : null,
              !subagents.length && !loadingList
                ? h('div', { className: 'dcc-sub-empty' }, '当前对话还没有子代理。点上方「⚡ 批量并发」或发送 /ds <任务> 即可启动并行子代理。')
                : subagents.map((item) => {
                  const st = subagentStatusMeta(item.status);
                  const badge = Number.isInteger(item.seq) && item.seq > 0
                    ? `#${item.seq}${item.name ? ` · ${item.name}` : ''}`
                    : (item.name || item.childId.slice(0, 8));
                  const execLabel = item.nativeOnly ? '原生子代理' : (item.direct ? 'DeepSeek 直执' : '指挥 Gemini');
                  const dur = formatSubagentDuration(item);
                  const qCount = Number(item.queuedCount) || 0;
                  const gState = item.goalState || null;
                  const gRunning = gState && gState.phase === 'active' && gState.activation === 'armed';
                  const gPaused = gState && (gState.phase === 'paused' || gState.phase === 'blocked' || (gState.phase === 'active' && gState.activation !== 'armed'));
                  return h('button', {
                    key: item.childId,
                    type: 'button',
                    className: `dcc-sub-item${item.childId === selectedId ? ' active' : ''}`,
                    onClick: () => { setSelectedId(item.childId); setAskNotice(''); setGoalNotice(''); setGoalEditOpen(false); },
                  },
                    h('div', { className: 'dcc-sub-item-top' },
                      h('span', { className: 'dcc-sub-badge' }, badge),
                      h('span', { style: { display: 'inline-flex', gap: '4px', alignItems: 'center' } },
                        gRunning ? h('span', { className: 'dcc-sub-gbadge' }, `🎯 ${gState.roundsStarted || 0}/${gState.maxGoalRounds || 256}`) : null,
                        gPaused ? h('span', { className: 'dcc-sub-gbadge dcc-sub-gbadge-paused' }, `⏸ Goal`) : null,
                        qCount > 0 ? h('span', { className: 'dcc-sub-qbadge' }, `排队 ${qCount}`) : null,
                        h('span', { className: `dcc-sub-status ${st.cls}` }, st.label))),
                    h('div', { className: 'dcc-sub-item-title' }, item.title || '子代理任务'),
                    h('div', { className: 'dcc-sub-item-meta' }, `${execLabel}${dur ? ` · ${dur}` : ''}`));
                })),
            h('div', { className: 'dcc-sub-detail' },
              selected ? h('div', { className: 'dcc-sub-detail-head' },
                h('div', { style: { minWidth: 0, flex: 1 } },
                  h('div', { className: 'dcc-sub-detail-title' }, selected.title || selected.name || selected.childId),
                  h('div', { className: 'dcc-sub-detail-sub' }, `ID: ${selected.childId}${selected.name ? ` · ${selected.name}` : ''}${selected.mode ? ` · ${selected.mode}` : ''}`)),
                h('button', {
                  type: 'button',
                  className: 'dcc-sub-btn',
                  disabled: loadingTr,
                  onClick: () => loadTranscript(selected.childId),
                }, loadingTr ? '加载中…' : '刷新对话')) : null,
              selected && selected.mode !== 'one-shot' ? (() => {
                const g = selectedGoal;
                const hasActiveGoal = g && g.phase !== 'complete';
                const isArmed = g && g.phase === 'active' && g.activation === 'armed';
                return h('div', { className: `dcc-sub-goalbar${hasActiveGoal && !isArmed ? ' dcc-sub-goalbar-paused' : ''}` },
                  goalEditOpen
                    ? h('div', { className: 'dcc-sub-goal-input' },
                      h('input', {
                        type: 'text',
                        value: goalDraft,
                        placeholder: '输入要让该子代理一直跑到底的 Goal 目标…',
                        disabled: goalBusy,
                        onChange: (e) => setGoalDraft(e.target.value),
                        onKeyDown: (e) => { if (e.key === 'Enter' && goalDraft.trim()) { e.preventDefault(); submitSubagentGoal('create', goalDraft.trim()); } },
                      }),
                      h('button', {
                        type: 'button',
                        className: 'dcc-sub-btn dcc-sub-btn-primary',
                        disabled: goalBusy || !goalDraft.trim(),
                        onClick: () => submitSubagentGoal('create', goalDraft.trim()),
                      }, goalBusy ? '开启中…' : '确认开启'),
                      h('button', {
                        type: 'button',
                        className: 'dcc-sub-btn',
                        disabled: goalBusy,
                        onClick: () => setGoalEditOpen(false),
                      }, '取消'))
                    : h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 } },
                      hasActiveGoal
                        ? `${isArmed ? '🎯 Goal 运行中' : (g.phase === 'paused' ? '⏸ Goal 已暂停' : '⏸ Goal 待继续')}（${g.roundsStarted || 0}/${g.maxGoalRounds || 256} 轮）：${g.objective || selected.title}`
                        : '🎯 子代理 Goal 控制（直接生效，不触发官方 Goal 条报错）'),
                  !goalEditOpen ? h('div', { className: 'dcc-sub-goalbar-actions' },
                    hasActiveGoal && isArmed ? h('button', {
                      type: 'button',
                      className: 'dcc-sub-btn',
                      disabled: goalBusy,
                      onClick: () => submitSubagentGoal('pause'),
                    }, goalBusy ? '处理中…' : '⏸ 暂停 Goal') : null,
                    hasActiveGoal && !isArmed ? h('button', {
                      type: 'button',
                      className: 'dcc-sub-btn dcc-sub-btn-primary',
                      disabled: goalBusy,
                      onClick: () => submitSubagentGoal('resume'),
                    }, goalBusy ? '恢复中…' : '▶️ 继续 Goal') : null,
                    hasActiveGoal ? h('button', {
                      type: 'button',
                      className: 'dcc-sub-btn',
                      disabled: goalBusy,
                      onClick: () => submitSubagentGoal('clear'),
                    }, '清除') : h('button', {
                      type: 'button',
                      className: 'dcc-sub-btn',
                      disabled: goalBusy,
                      onClick: () => { setGoalDraft(selected.title || ''); setGoalEditOpen(true); },
                    }, '🎯 开启 Goal')) : null);
              })() : null,
              goalNotice ? h('div', { className: 'dcc-sub-notice' }, goalNotice) : null,
              h('div', { className: 'dcc-sub-messages' },
                !selected ? h('div', { className: 'dcc-sub-empty' }, '在左侧点击任意一个子代理，即可查看它的完整对话内容。')
                  : trError ? h('div', { className: 'dcc-error' }, trError)
                    : loadingTr && !transcript ? h('div', { className: 'dcc-sub-empty' }, '正在读取该子代理的对话记录…')
                      : !(transcript?.messages?.length) ? h('div', { className: 'dcc-sub-empty' }, '该子代理暂未记录可展示的正文对话。')
                        : transcript.messages.map((m, idx) => {
                          const roleCls = m.role === 'user' ? 'dcc-sub-msg-user' : m.role === 'error' ? 'dcc-sub-msg-error' : 'dcc-sub-msg-assistant';
                          const roleLabel = m.role === 'user' ? '👤 任务 / 追问' : m.role === 'error' ? `❌ 异常结束（${m.stopReason || 'error'}）` : '🤖 子代理回复';
                          return h('div', { key: `${selectedId}-${m.seq ?? idx}-${idx}`, className: `dcc-sub-msg ${roleCls}` },
                            h('div', { className: 'dcc-sub-msg-role' },
                              h('span', null, roleLabel),
                              m.time ? h('span', null, new Date(m.time).toLocaleTimeString()) : null),
                            Array.isArray(m.toolCalls) && m.toolCalls.length > 0
                              ? h('details', { className: 'dcc-sub-tools' },
                                h('summary', null, '🔧 已执行 ' + m.toolCalls.length + ' 次工具调用'),
                                h('ol', null, m.toolCalls.map((tc, i) => h('li', { key: i },
                                  h('strong', null, tc.name), tc.summary ? ': ' + tc.summary : null))))
                              : null,
                            m.text && (m.role === 'assistant' ? subagentMarkdown(m.text)
                              : h('div', { className: 'dcc-sub-msg-text' }, m.text)));
                        })),
              selected && Array.isArray(selected.queuedPreviews) && selected.queuedPreviews.length > 0
                ? h('div', { className: 'dcc-sub-queue-strip' },
                  h('strong', null, `本子代理专属队列（待执行 ${selected.queuedPreviews.length} 条，按顺序自动接续）：`),
                  selected.queuedPreviews.map((p, idx) => h('div', { key: idx }, `${idx + 1}. ${p}`)))
                : null,
              selected && selected.mode !== 'one-shot' ? h('div', null,
                askNotice ? h('div', { className: 'dcc-sub-notice' }, askNotice) : null,
                h('div', { className: 'dcc-sub-ask' },
                  h('input', {
                    type: 'text',
                    value: askText,
                    placeholder: '向该子代理发送或排队下一条指令（运行中也可连续排多条）…',
                    disabled: asking,
                    onChange: (e) => setAskText(e.target.value),
                    onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitAsk(); } },
                  }),
                  h('button', {
                    type: 'button',
                    className: 'dcc-sub-btn dcc-sub-btn-primary',
                    disabled: asking || !askText.trim(),
                    onClick: submitAsk,
                  }, asking ? '发送中…' : (selected.status === 'running' ? '排入队列' : '发送追问')))) : null))));

      if (createPortal && typeof document !== 'undefined' && document.body) {
        return createPortal(modal, document.body);
      }
      return modal;
    }

    function makeSubagentsDock(clientCtx) {
      return function SubagentsDock(props) {
        const sessionId = typeof props?.sessionId === 'string' ? props.sessionId
          : (typeof props?.session?.id === 'string' ? props.session.id : '');
        const [subagents, setSubagents] = useState([]);
        const [parentQueue, setParentQueue] = useState([]);
        const [loading, setLoading] = useState(false);
        const [error, setError] = useState('');
        const [open, setOpen] = useState(false);

        const refresh = async (signal) => {
          if (!sessionId) return;
          setLoading(true);
          try {
            const res = await api(`/session/subagents?session_id=${encodeURIComponent(sessionId)}`, signal);
            setSubagents(Array.isArray(res?.subagents) ? res.subagents : []);
            setParentQueue(Array.isArray(res?.parentQueue) ? res.parentQueue : []);
            setError('');
          } catch (err) {
            if (err?.name !== 'AbortError') setError(err?.message || '读取子代理列表失败');
          } finally {
            setLoading(false);
          }
        };

        useEffect(() => {
          if (!sessionId) { setSubagents([]); setParentQueue([]); return undefined; }
          const ac = new AbortController();
          refresh(ac.signal);
          const timer = setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            refresh();
          }, SUBAGENT_POLL_MS);
          return () => { ac.abort(); clearInterval(timer); };
        }, [sessionId]);

        if (!sessionId) return null;
        const runningCount = subagents.filter((s) => s.status === 'running').length;
        const queueSuffix = parentQueue.length > 0 ? ` · ⚡${parentQueue.length}排队可转并发` : '';
        const label = subagents.length > 0
          ? (runningCount > 0 ? `子代理 (${subagents.length} · ${runningCount} 运行中${queueSuffix})` : `子代理 (${subagents.length}${queueSuffix})`)
          : `子代理${queueSuffix}`;

        const resolveSidebar = () => {
          try {
            const s = clientCtx?.root?.get?.('betterSidebar') ?? clientCtx?.get?.('betterSidebar');
            return s && typeof s.openTab === 'function' ? s : null;
          } catch {
            return null;
          }
        };
        const openSidebarTasks = () => {
          try {
            const sidebar = resolveSidebar();
            if (sidebar) {
              sidebar.openTab({ type: 'subagent', title: '任务管理' });
              return true;
            }
          } catch {}
          return false;
        };
        const hasSidebar = Boolean(resolveSidebar());

        return h('div', {
          className: 'dcc-sub-dock',
          'data-dcc-subagents-dock': sessionId,
          'data-dcc-subagent-count': String(subagents.length),
          'data-dcc-subagent-running': String(runningCount),
        },
          h('style', null, SUBAGENT_CSS),
          h('button', {
            type: 'button',
            className: 'dcc-sub-bar',
            'aria-haspopup': 'dialog',
            'aria-expanded': open ? 'true' : 'false',
            title: '查看所有历史/运行中子代理、批量并发派发、或将主对话排队一键转为并行子代理',
            onClick: () => { setOpen(true); refresh(); },
          },
            runningCount > 0 || parentQueue.length > 0 ? h('span', { className: 'dcc-sub-dot', 'aria-hidden': 'true' }) : h('span', { 'aria-hidden': 'true' }, '🤖'),
            h('span', null, label)),
          open ? h(SubagentsModal, {
            sessionId,
            subagents,
            parentQueue,
            loadingList: loading,
            listError: error,
            onRefreshList: () => refresh(),
            onOpenSidebarTasks: hasSidebar ? openSidebarTasks : null,
            onClose: () => setOpen(false),
          }) : null);
      };
    }

    // 桥接 DSH 官方 GoalBar（remote.goals）：当用户在子代理页面直接点击官方 Goal 条的 ▶️/⏸/✏️/🗑️ 按钮时，
    // 官方 sessionController 会拒绝子代理并报 `session "..." is a subagent session`。
    // 路由拒绝时回落到 /session/subagent/goal，写入版本冲突时读取宿主状态，最多重试一次。
    function isSubagentGoalRoutingError(resultOrError) {
      const msg = typeof resultOrError === 'string'
        ? resultOrError
        : String(resultOrError?.error?.message ?? resultOrError?.message ?? '');
      return /is a subagent session|owned by subagent routing/i.test(msg);
    }

    function isStaleGoalRefError(resultOrError) {
      const error = resultOrError?.error ?? resultOrError;
      const stale = /stale goal ref|GOAL_STALE_REF/i;
      return stale.test(error?.code) || stale.test(error?.message ?? error);
    }

    function installSubagentGoalBarBridge(clientCtx) {
      if (typeof clientCtx?.inject !== 'function') return;
      try {
        clientCtx.inject(['remote.goals'], (scope) => {
          const goalsApi = scope?.get?.('remote.goals');
          if (!goalsApi || typeof goalsApi !== 'object') return;
          const refresh = async (sessionId) => {
            try {
              const service = clientCtx.get?.('sessions');
              const store = service?.binding?.(sessionId)?.session?.projections;
              const remote = clientCtx.remote?.session ?? clientCtx.get?.('remote.session');
              // refreshProjections 对 ready 直接返回。只应用宿主带序号的 goal，避免覆盖其他投影。
              if (store?.apply && remote?.projections) {
                const result = await remote.projections({ sessionId });
                const block = result?.ok && result.value;
                if (block?.kind === 'sequenced' && Number.isSafeInteger(block.asOfSeq)
                  && block.asOfSeq >= -1 && block.values?.goal !== undefined) {
                  if (service.binding(sessionId)?.session?.projections === store) {
                    store.apply('goal', block.values.goal, block.asOfSeq);
                  }
                  return;
                }
              }
              await service?.refreshProjections?.(sessionId);
            } catch {}
          };
          const patchMethod = (methodName, buildPayload) => {
            const orig = goalsApi[methodName];
            if (typeof orig !== 'function') return () => {};
            const ownDesc = Object.getOwnPropertyDescriptor(goalsApi, methodName);
            const routeSubagent = async (sessionId, rest) => {
              try {
                const payload = buildPayload(sessionId, rest);
                const data = await api('/session/subagent/goal', undefined, payload);
                if (methodName === 'clear') {
                  const ref = rest?.[0];
                  return { ok: true, value: ref && typeof ref === 'object' ? ref : undefined };
                }
                return { ok: true, value: data?.goal ?? undefined };
              } catch (err) {
                return { ok: false, error: { code: 'subagent-goal-failed', message: err?.message || '子代理 Goal 操作失败' } };
              }
            };
            const retryStale = async (receiver, sessionId, rest) => {
              let current;
              try { current = await goalsApi.get(sessionId); } catch { return; }
              if (!current?.ok) return;
              const goal = current.value;
              if (!goal) return methodName === 'clear' ? { ok: true, value: rest[0] } : undefined;
              if (rest[0]?.id && goal.id !== rest[0].id) {
                void refresh(sessionId);
                return;
              }
              if (methodName === 'pause' && goal.phase === 'paused') return current;
              if (methodName === 'resume') {
                if (goal.phase === 'active' && goal.activation === 'armed') return current;
                // 旧按钮只能继续用户当时看到的任务，避免自动执行已改写的目标。
                const binding = clientCtx.get?.('sessions')?.binding?.(sessionId);
                const shown = binding?.session?.projections?.faceOf?.('goal')?.getSnapshot()?.goal;
                if (!shown || shown.id !== goal.id || shown.revision !== rest[0]?.revision
                  || shown.objective !== goal.objective) {
                  void refresh(sessionId);
                  return { ok: false, error: { code: 'GOAL_CHANGED', message: '目标已变更，请核对最新内容。' } };
                }
              }
              const args = [{ id: goal.id, revision: goal.revision }, ...rest.slice(1)];
              let retry;
              try {
                retry = await orig.call(receiver, sessionId, ...args);
              } catch (error) {
                if (!isSubagentGoalRoutingError(error)) throw error;
                return routeSubagent(sessionId, args);
              }
              if (retry?.ok === false && isSubagentGoalRoutingError(retry)) return routeSubagent(sessionId, args);
              return retry;
            };
            const wrapped = async function wrappedSubagentGoalRpc(sessionId, ...rest) {
              let result;
              let threw = false;
              try {
                result = await orig.call(this, sessionId, ...rest);
                if (result?.ok !== false) return result;
              } catch (error) {
                threw = true;
                result = error;
              }
              if (typeof sessionId === 'string' && sessionId) {
                if (isSubagentGoalRoutingError(result)) return routeSubagent(sessionId, rest);
                if (methodName !== 'get' && isStaleGoalRefError(result)) {
                  const retry = await retryStale(this, sessionId, rest);
                  if (retry?.ok) void refresh(sessionId);
                  if (retry !== undefined) return retry;
                }
              }
              if (threw) throw result;
              return result;
            };
            try {
              Object.defineProperty(goalsApi, methodName, {
                value: wrapped,
                configurable: true,
                writable: true,
                enumerable: ownDesc ? ownDesc.enumerable : true,
              });
            } catch {
              try { goalsApi[methodName] = wrapped; } catch { return () => {}; }
            }
            return () => {
              try {
                if (goalsApi[methodName] !== wrapped) return;
                if (ownDesc) Object.defineProperty(goalsApi, methodName, ownDesc);
                else delete goalsApi[methodName];
              } catch {}
            };
          };
          const restores = [
            patchMethod('get', (sid) => ({ sessionId: sid, childId: sid, action: 'status' })),
            patchMethod('resume', (sid) => ({ sessionId: sid, childId: sid, action: 'resume' })),
            patchMethod('pause', (sid) => ({ sessionId: sid, childId: sid, action: 'pause' })),
            patchMethod('clear', (sid) => ({ sessionId: sid, childId: sid, action: 'clear' })),
            patchMethod('edit', (sid, rest) => ({
              sessionId: sid,
              childId: sid,
              action: 'edit',
              objective: String(rest?.[1]?.objective ?? ''),
            })),
          ];
          if (typeof scope?.effect === 'function') {
            scope.effect(() => () => { for (const fn of restores) fn(); });
          }
        });
      } catch {}
    }

    function apply(ctx) {
      ctx.inject(['slots'], (ctx) => {
        const slots = ctx.get('slots');
        return slots.inject('settings.section', () => {
          const unregister = slots.register({
            name: 'settings.section', id: 'dsh-codex-conductor', order: 80, label: () => 'Codex 指挥',
          }, Panel);
          const stop = startSelftests();
          return () => { stop(); unregister(); };
        });
      });
      ctx.inject(['slots'], (ctx) => {
        const slots = ctx.get('slots');
        try {
          return slots.inject('conversation.input.dock', () => {
            try {
              const unregister = slots.register({
                name: 'conversation.input.dock',
                id: 'dsh-codex-conductor-intents',
                order: 15,
                inject: (sessionId) => ({ sessionId }),
              }, IntentsDock);
              const unregisterSub = slots.register({
                name: 'conversation.input.dock',
                id: 'dsh-codex-conductor-subagents',
                order: 16,
                inject: (sessionId) => ({ sessionId }),
              }, makeSubagentsDock(ctx));
              dockSlotRegistered = true;
              dockSlotError = null;
              return () => {
                dockSlotRegistered = false;
                unregister?.();
                unregisterSub?.();
              };
            } catch (error) {
              dockSlotRegistered = false;
              dockSlotError = Array.from(String(error?.message ?? error)).slice(0, 1000).join('');
              return undefined;
            }
          });
        } catch (error) {
          /* Do not prevent settings panel registration if host lacks conversation.input.dock. */
          dockSlotRegistered = false;
          dockSlotError = Array.from(String(error?.message ?? error)).slice(0, 1000).join('');
          return undefined;
        }
      });
      try {
        ctx.inject(['slots', 'uiConversation'], (scope) => {
          const events = scope.get('uiConversation')?.events;
          if (typeof events?.register !== 'function') return;
          const slots = scope.get('slots');
          return slots.inject('conversation.chat.node', () => {
            const unregister = slots.register({ name: 'conversation.chat.node', key: RESULT_KIND }, SubagentResultView);
            const dispose = events.register(subagentResultDefinition);
            return () => { dispose?.(); unregister?.(); };
          });
        });
      } catch { /* Older hosts can reject an unknown uiConversation service. */ }
      installSubagentGoalBarBridge(ctx);
    }

    return { apply, Panel, Status, ReadableReport, Report, parseReport, loadReport, settingsPatch, pendingPatch, REPORT_LIMIT,
      collectSelftest, collectLiveDock, runSelftest, startSelftests,
      INTENT_POLL_MS, INTENT_EXPANDED_STORAGE_KEY, INTENT_STATE_META, OVERVIEW_STATE_META, DOCK_CSS, OVERVIEW_CSS,
      intentStateMeta, intentStateLabel, overviewStateMeta, overviewStateLabel, summarizeProjectCounts,
      sortIntents, textUnits, truncateByUnits, buildCollapsedIntents,
      formatJobCounts, formatIntentTime, readIntentExpanded, writeIntentExpanded, normalizeIntentsPayload,
      IntentsList, IntentsDock, ProjectOverviewContent, SubagentsModal, makeSubagentsDock, installSubagentGoalBarBridge };
  },
});
