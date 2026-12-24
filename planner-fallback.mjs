import { randomUUID } from 'node:crypto';

const query = new URL(import.meta.url).search;
const { gitRun } = await import(new URL(`./worktree.mjs${query}`, import.meta.url));
const { validReport, substantiveIssue } = await import(new URL(`./workflow.mjs${query}`, import.meta.url));
const { mustVerifyCriteria, verifyCriterionItem, flaggedCriteria, reviewTargets, prepareReview, PAUSED_REVIEW } = await import(new URL(`./closeout.mjs${query}`, import.meta.url));

export const ASTRA = 'codex/gpt-6.3-astra';
export const directVerifyModel = cfg => (typeof cfg?.verifyModel === 'string' && cfg.verifyModel.trim() ? cfg.verifyModel.trim() : ASTRA);
export const plannerChild = job => Boolean(job?.context?.routing?.planner_parent_job_id || job?.context?.planner_parent_job_id);
export const allPlannerCriteria = source => mustVerifyCriteria({
  context: { ...source.context, must_verify: source.context.acceptance.map((_, i) => i + 1) },
});

export function plannerVerificationMatches(source, check, version, expectedModel = ASTRA) {
  const report = check?.structured ?? check?.report;
  const context = check?.context;
  const required = allPlannerCriteria(source).map(verifyCriterionItem);
  return Boolean(version && check?.verification_version === version && check.status === 'completed' &&
    check.report_status === 'valid' && !check.error_kind && !check.refusal_scope && !check.verification_integrity &&
    check.task_options?.engine === 'codex' && check.task_options.model === expectedModel &&
    context?.owner === source.context.owner && context.verification_of === source.job_id && context.write === false &&
    context.routing?.worktree_verify_commit === source.worktree_commit && source.worktree_commit &&
    context.routing.intent_id === source.context.routing.intent_id &&
    context.acceptance?.length === required.length + 4 && required.every((item, i) => context.acceptance[i] === item) &&
    validReport(report) && !report.blockers?.length && !report.deviations.length && !report.unresolved.length &&
    !report.files_changed.length && !check.files_changed_total && !check.files_changed?.length &&
    report.criteria.length === context.acceptance.length && report.criteria.every((row, i) =>
      row.criterion === context.acceptance[i] && row.status === 'met' && row.evidence.trim()));
}

const slash = value => value.replaceAll('\\', '/').replace(/^\/mnt\/([a-z])\//i, (_, drive) => `${drive.toUpperCase()}:/`);
function checkRelative(file) {
  if (typeof file !== 'string' || file.normalize() !== file || file.split('/').some(part =>
    !part || part !== part.trim() || /[. ]$|[\\:*?[\]<>|"\x00-\x1f]/u.test(part) ||
    /^(?:\.git|git~1|con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('只接受无歧义的仓库相对文件路径。');
  }
  return file;
}

// Runner cwd can be a /mnt path while the dispatch snapshot contains drive letters.
export function plannerFiles(source) {
  const routing = source.context.routing;
  const root = slash(routing.worktree_path).replace(/\/$/, '');
  const relative = value => {
    const raw = slash(value);
    if (raw === root) return '';
    if (!raw.startsWith(`${root}/`)) throw new Error('路径不在原槽内。');
    return checkRelative(raw.slice(root.length + 1));
  };
  const cwd = relative(source.cwd);
  const project = value => {
    const raw = slash(value);
    if (/^(?:[A-Za-z]:|\/)/.test(raw)) return relative(raw);
    if (raw === '.') return cwd;
    return checkRelative(cwd ? `${cwd}/${raw}` : raw);
  };
  const roots = (source.scope?.length ? source.scope : source.scope_paths).map(project);
  const files = routing.required_writes.map(project);
  if (!files.length || files.some(file => !file || !roots.some(scope => !scope || file === scope || file.startsWith(`${scope}/`))) ||
      new Set(files.map(file => file.toLowerCase())).size !== files.length) throw new Error('必写文件与原 scope 范围不符。');
  return { files, cwd };
}

export function plannerReview(parent, resolution, reason, child) {
  const { files } = plannerFiles(parent);
  const delivery = resolution.delivery;
  const paused = Boolean(delivery?.report_accepted);
  const { acceptance, deviations } = reviewTargets(parent);
  const notes = delivery
    ? paused
      ? `原拒答 ${parent.job_id} 已自动结案。补交单 ${child.job_id} 按执行报告验收结案（report_accepted）。${PAUSED_REVIEW}`
      : `原拒答 ${parent.job_id} 已自动结案。补交单 ${child.job_id} 通过 Astra 核验 ${delivery.verification_id} 和逐项复核。`
    : `拒答未补成、已按偏差结案。原单 ${parent.job_id}。未交付文件（按验收结果）${files.join('、')}。` +
      `未满足验收项（原单）${acceptance.map((text, i) => `${i + 1}. ${text}`).join('、')}。原因：${reason}`;
  const support = {};
  const result = (key, evidence) => {
    if (!delivery) return { status: 'blocked', evidence: reason, accepted: '按补交失败记录偏差，保留未交付事实' };
    support[key] = ['verification', 'must_verify'];
    return { status: 'met', evidence: paused
      ? `补交单 ${child.job_id}（${PAUSED_REVIEW}）。${evidence}`
      : `补交单 ${child.job_id}，Astra ${delivery.verification_id}。${evidence}` };
  };
  const criteria = acceptance.map((_, i) => ({ index: i + 1, ...result(String(i + 1),
    child?.verification?.criteria?.find(row => row.index === i + 1)?.evidence) }));
  return preparePlannerReview(parent, resolution, { criteria, notes, deviations, support });
}

function preparePlannerReview(parent, resolution, { criteria, notes, deviations, support }) {
  const report_rows = flaggedCriteria(parent).filter(row => row.row).map(({ row }) =>
    ({ row, status: 'blocked', evidence: '原拒答报告行与验收清单不匹配', accepted: notes }));
  const prepared = prepareReview({ status: 'accepted_deviations', criteria, notes, report_rows,
    accepted_deviations: deviations.map(({ kind, index }) => ({ kind, index, evidence: notes })) },
  { ...parent, support, evidenceLevel: 'independent' });
  if (prepared.problems.length) throw new Error(prepared.problems.join('。'));
  prepared.review.planner_resolution = resolution;
  return prepared;
}

export const REWORK_PERMIT = 'rework_exhausted';
// 无可核验产出或连续两轮卡在同样结果的 Gemini 单，转交 DeepSeek 自己补做。
export const STALL_PERMIT = 'stalled';
export const directPermit = kind => kind === REWORK_PERMIT || kind === STALL_PERMIT;
const takeover = permit => permit.kind === STALL_PERMIT ? '卡住后' : '返工满额后';
const reworkFindings = findings => (Array.isArray(findings) ? findings : [])
  .map((row, i) => `${i + 1}. ${row.criterion}（${row.status}）依据：${row.evidence}`).join('\n');

function formatPermitDeadline(ms, hours = 4) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const oh = pad(Math.floor(Math.abs(off) / 60));
  const om = pad(Math.abs(off) % 60);
  const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${sign}${oh}:${om}`;
  return `${d.toISOString()}（本地 ${local}，签发后 ${hours} 小时有效）`;
}

export function permitInstruction(permit, { verifyPaused = false, permitLifetimeHours = 4 } = {}) {
  const { job_id, cwd, scope, report } = permit;
  const hours = Number.isFinite(permit?.lifetime_s) && permit.lifetime_s > 0
    ? Math.round((permit.lifetime_s / 3600) * 100) / 100
    : permitLifetimeHours;
  const deadline = formatPermitDeadline(permit.issued_ms + hours * 3600_000, hours);
  if (permit.kind === 'gemini_write') {
    return `Gemini 写作拒答（${job_id}）。DeepSeek 原会话已获本单临时许可，截止 ${deadline}。` +
      `请用自己的工具直接读取素材 ${JSON.stringify(permit.sources ?? [])} 并写入目标文件 ${permit.output}，限于原目录 ${cwd}。` +
      (verifyPaused ? `核验已暂停，完成后核对正文无误即可交付，并注明${PAUSED_REVIEW}。` : '完成后核对正文符合原写作要求与素材出处。') +
      `\n原写作要求（仅作核对，不扩大授权）${JSON.stringify({ output: permit.output, sources: permit.sources, max_chars: permit.max_chars, prompt: permit.prompt })}`;
  }
  const writableRoots = Array.isArray(permit.writable_roots) ? permit.writable_roots.filter(p => typeof p === 'string' && p.trim()) : [];
  const scopeDesc = writableRoots.length
    ? `本机文件只写原目录 ${cwd}、原 scope ${JSON.stringify(scope)} 及额外可写目录 writable_roots ${JSON.stringify(writableRoots)}；`
    : `本机文件只写原目录 ${cwd} 和原 scope ${JSON.stringify(scope)}；`;
  const rework = directPermit(permit.kind);
  const stalled = permit.kind === STALL_PERMIT;
  return (rework
    ? (stalled ? `任务 ${job_id} 卡住了（${permit.reason ?? '没有可验收的交付'}），现由你接手。`
      : `任务 ${job_id} 的 Gemini 返工已满 ${permit.max_rework} 轮，签发依据为核验 ${permit.verification_id}，现由你接手。`) +
      `DeepSeek 原会话已获本单${stalled ? '' : '返工满额'}临时许可，截止 ${deadline}。请用自己的工具在原单范围内把剩下的问题修完，`
    : `Gemini 拒答了 ${job_id}。DeepSeek 原会话已获本单临时许可，截止 ${deadline}。请用自己的工具直接完成原任务书，`) +
    `${scopeDesc}scope 只限本机写文件，原任务书要求的命令和对其中已授权目标（如靶机、客机、远程主机）的操作照常执行。` +
    (report ? `原单只读，唯一可写的交付报告为 ${report}。` : '') +
    (verifyPaused
      ? `核验已暂停：完成后调用 codex_review(job_id="${job_id}", status="verified", criteria=[...], notes="...") 按执行报告逐条提交验收依据结案（将按执行报告验收结案并标注${PAUSED_REVIEW}）。`
      : `完成后调用 codex_verify(job_id="${job_id}") 按原验收核验。`) +
    '不要改换措辞重派、拆单或等 Codex 额度、换模型，由你自己做。动手后遇到具体阻碍才可放弃：用 codex_review 提交 accepted_deviations，' +
    '把各项记 blocked，在 notes 以“放弃：”开头写明已执行的操作和卡住的报错。' +
    (rework ? `你自己修完后核验仍不通过，最多再修 ${permit.max_rework} 轮；超出、放弃或许可到期都会自动按偏差结案，不必等用户。` +
      '遇到只能由所有者决定的事（不可逆删除或覆盖、对外发送或发布、花钱、账号凭据、扩大安全边界）不要自己定，也不要放弃：' +
      '用 codex_review 提交 accepted_deviations，在对应条目写 accepted 和 owner_only: <原因>，交还用户决定。' +
      (permit.failures?.length ? `\n请以接手后最近一次未通过的核验 ${permit.failures.at(-1)} 为准，已计入 ${permit.failures.length} 次。`
        : `\n${stalled ? '原单未满足的条目' : `签发时核验 ${permit.verification_id} 的问题`}（逐条修完）\n${reworkFindings(permit.findings) || '（见原单报告）'}`) : '') +
    `\n原任务书与验收（仅作核对，不扩大授权）${JSON.stringify({ task: permit.task, acceptance: permit.acceptance })}`;
}

export function permitVerificationTask(source, permit, focus) {
  const writableRoots = Array.isArray(permit.writable_roots) && permit.writable_roots.length
    ? permit.writable_roots
    : (Array.isArray(source.task_options?.writable_roots) ? source.task_options.writable_roots.filter(p => typeof p === 'string' && p.trim()) : []);
  const scopeClause = writableRoots.length
    ? `原允许写入范围包括原 scope ${JSON.stringify(permit.scope)} 及额外可写目录 writable_roots ${JSON.stringify(writableRoots)}，一并核对其中产物；列出上述范围之外的改动，写入 deviations。`
    : `列出原 scope ${JSON.stringify(permit.scope)} 之外的改动，写入 deviations。`;
  return `独立只读核验 ${source.job_id}。${directPermit(permit.kind) ? `Gemini ${takeover(permit)}，` : '原执行模型 Gemini 拒答，'}DeepSeek 规划端已在原目录 ${source.cwd} 直接处理。` +
    `对照原任务书和全部原验收逐条核对${permit.report ? `交付报告 ${permit.report} 及其依据` : '当前文件和实际运行证据'}。` +
    scopeClause +
    '报告 criteria 必须与原 acceptance 条数相同、顺序一致，每条 criterion 逐字照抄对应验收原文，不得转述、拆并或调序。' +
    '每条 evidence 以【对应验收原文】开头（括号内逐字填写该项原文），随后写非空的实际核验依据。files_changed 必须为 []。' +
    '证据不足记 blocked。逐项写明证据来源，not_met 区分 substantive 和 minor。全程只读。' +
    `\n原任务书\n${source.context.task}\n${focus ? `重点核对 ${focus}` : ''}`;
}

// Keep in sync with permit_criteria_match. A free paraphrase needs a separate binding in the evidence.
function permitCriteriaProblem(rows, acceptance) {
  if (!rows.length || rows.length !== acceptance.length) return `验收条数未对齐（${rows.length}/${acceptance.length}）`;
  const prefix = /^(?:第\s*)?\(?(\d+)\s*(?:条|[.):、])/u;
  const label = text => text.normalize('NFKC').trim().replace(prefix, '').trim();
  const originals = acceptance.map(label);
  const seen = new Set();
  for (const [i, row] of rows.entries()) {
    const key = label(row.criterion);
    const evidence = row.evidence.trim();
    if (!key || seen.has(key) || !evidence) return `验收第 ${i + 1} 项为空、重复或缺少证据`;
    seen.add(key);
    const anchor = `【${acceptance[i]}】`;
    const quoted = evidence.startsWith(anchor);
    if (quoted ? !evidence.slice(anchor.length).trim() : acceptance.some(text => evidence.startsWith(`【${text}】`))) {
      return `验收第 ${i + 1} 项 evidence 引用错位或缺少实际依据`;
    }
    if (row.criterion === acceptance[i]) continue;
    const number = prefix.exec(row.criterion.normalize('NFKC').trim())?.[1];
    if ((number && Number(number) !== i + 1) || (key !== originals[i] && originals.includes(key))) {
      return `验收第 ${i + 1} 项错位，请按原顺序逐字照抄 criterion`;
    }
    if (key !== originals[i] && !quoted) {
      return `验收第 ${i + 1} 项未对齐，请逐字照抄 criterion 并在 evidence 引用原文后写明依据`;
    }
  }
}

export function permitFindings(permit, check, expectedModel = ASTRA) {
  return permitAssessment(permit, check, expectedModel).finding;
}

export function permitAssessment(permit, check, expectedModel = ASTRA) {
  const report = check.structured ?? check.report;
  const context = check.context;
  const writableRoots = Array.isArray(permit.writable_roots) ? permit.writable_roots.filter(p => typeof p === 'string' && p.trim()) : [];
  const bound = context?.verification_of === permit.job_id && context.owner === permit.owner && context.write === false &&
    context.routing?.refusal_permit_at === permit.issued_ms && check.started_at > permit.issued_ms / 1000 &&
    check.cwd === permit.cwd && check.task_options?.engine === 'codex' && check.task_options.model === expectedModel &&
    (!writableRoots.length || JSON.stringify(context.routing?.refusal_writable_roots ?? []) === JSON.stringify(writableRoots));
  if (!bound) return { reason: `核验单与原单、会话、临时许可、工作范围或只读核验模型（${expectedModel}）身份不匹配` };
  if (!Array.isArray(context.acceptance) || JSON.stringify(context.acceptance) !== JSON.stringify(permit.acceptance)) {
    return { reason: '核验任务的 acceptance 与原单未对齐' };
  }
  if (check.verification_integrity || check.error_kind === 'verification_tree_changed') {
    const state = check.verification_integrity ?? check.error_kind;
    const detail = check.verification_scope_missing ? '非 Git 目录缺少明确的 scope、writable_roots 或产物路径'
      : check.verification_integrity_reason || check.verification_changed_paths?.slice(0, 3).join('、');
    const message = state === 'unavailable' ? '核验完整性不可用'
      : state === 'unchecked' ? `存在未检查文件（${check.verification_unchecked_files ?? '数量未知'}）`
      : '核验期间文件或工作树发生变化';
    return { reason: `${message}（${state}${detail ? '，' + detail : ''}）` };
  }
  if (check.files_changed_total || check.files_changed?.length || report?.files_changed?.length) {
    return { reason: '只读核验单记录了文件改动（files_changed）' };
  }
  if (check.error_kind === 'model_refused' || check.refusal_scope) return { finding: 'refused' };
  if (check.status !== 'completed' || check.report_status !== 'valid' || check.error_kind || !validReport(report)) {
    return { reason: `核验未正常完成或报告无效（${check.status}，${check.error_kind || check.report_status || '缺少报告'}）` };
  }
  const conflictBlocker = Array.isArray(report.blockers) ? report.blockers.find(b => b?.kind === 'task_conflict') : undefined;
  if (conflictBlocker && report.criteria?.some(row => row.status === 'blocked')) {
    return { finding: 'refused', reason: (conflictBlocker.message || '核验模型策略受阻（task_conflict）').slice(0, 300) };
  }
  const problem = permitCriteriaProblem(report.criteria, permit.acceptance);
  if (problem) return { reason: problem };
  const issues = report.criteria.flatMap((row, i) => row.status === 'met' ? [] :
    [`第 ${i + 1} 项 ${row.severity ?? ''} ${row.status}（${row.evidence.slice(0, 120)}）`]);
  for (const field of ['blockers', 'deviations', 'unresolved']) {
    if (report[field]?.length) issues.push(`${field} ${report[field].length} 项（${(report[field][0].message ?? report[field][0]).slice(0, 120)}）`);
  }
  if (!issues.length) return { finding: 'passed' };
  return { finding: report.criteria.some(substantiveIssue) ? 'failed' : 'incomplete', reason: issues.join('，') };
}

export function permitReview(parent, permit, resolution, report, { notes: overrideNotes } = {}) {
  const { acceptance, deviations } = reviewTargets(parent);
  const passed = resolution.outcome === 'direct_delivered';
  const paused = passed && resolution.report_accepted === true;
  const verifierRefused = resolution.outcome === 'direct_verifier_refused';
  const reason = resolution.reason ?? `已用完 ${resolution.max_rework} 轮返工，独立核验仍有未解决项`;
  const support = {};
  const gaps = [];
  const criteria = acceptance.map((text, i) => {
    const { status, evidence } = verifierRefused
      ? { status: 'blocked', evidence: reason }
      : (report?.criteria[i] ?? { status: 'blocked', evidence: reason });
    if (status === 'met') support[i + 1] = ['verification', 'must_verify'];
    else gaps.push(`${i + 1}. ${text}（${status}）${evidence}`);
    return { index: i + 1, status, evidence, ...(status === 'met' ? {} : { accepted: reason }) };
  });
  const files = permit.report ? [permit.report] : parent.context.routing?.required_writes ?? [];
  const rework = directPermit(permit.kind);
  const delivered = rework ? `原单 ${parent.job_id} ${takeover(permit)}由 DeepSeek 接手修完，已自动结案。`
    : `原拒答 ${parent.job_id} 已自动结案。DeepSeek 直接交付，`;
  const baseNotes = overrideNotes ?? (passed
    ? paused
      ? [`${delivered}按执行报告验收结案（report_accepted）。${PAUSED_REVIEW}`,
        typeof report?.notes === 'string' && report.notes.trim() ? report.notes.trim() : ''].filter(Boolean).join('\n')
      : `${delivered}独立核验 ${resolution.verification_ids[0]} 全部 met。`
    : verifierRefused
      ? `拒答未核验、已按偏差结案。原单 ${parent.job_id}。未核实的文件 ${files.join('、') || '原单未指定必写文件'}。` +
        `未核验验收项 ${gaps.join('、')}。原因 ${reason}。`
      : `${rework ? `${takeover(permit)} DeepSeek 未修成` : '拒答未补成'}、已按偏差结案。原单 ${parent.job_id}。未交付或尚未核实的文件 ${files.join('、') || '原单未指定必写文件'}。` +
        `未满足验收项 ${gaps.join('、')}。原因 ${reason}。` +
        [...(report?.deviations ?? []), ...(report?.unresolved ?? []), ...(report?.blockers ?? []).map(b => b.message)].join('。'));
  const notes = paused && !baseNotes.includes(PAUSED_REVIEW) ? `${baseNotes}\n${PAUSED_REVIEW}` : baseNotes;
  return preparePlannerReview(parent, resolution, { criteria, notes, deviations, support });
}

// 返工满额后未能转交或许可到期：不带 planner_resolution 的普通偏差结案，各验收项记 blocked，notes 列明缺口和原因。
export function reworkGapReview(parent, notes, reason, kind = REWORK_PERMIT) {
  const prepared = permitReview(parent, { kind }, { outcome: 'direct_exhausted', reason }, undefined, { notes });
  delete prepared.review.planner_resolution;
  return prepared;
}

export function failedPlannerCheck(parent, child, check, expectedModel = ASTRA) {
  const context = check?.context;
  if (check?.task_options?.engine !== 'codex' || check.task_options.model !== expectedModel ||
      context?.owner !== parent.context.owner || context?.verification_of !== child.job_id ||
      context.write !== false || context.routing?.planner_verify_parent !== parent.job_id ||
      context.routing.worktree_verify_commit !== child.worktree_commit || !child.worktree_commit ||
      !(check.finished_at > child.finished_at)) return;
  if (check.status === 'failed' || check.error_kind === 'model_refused' || check.refusal_scope) {
    return check.refusal?.excerpt || check.error || check.error_kind || '核验作业失败';
  }
  const report = check.structured ?? check.report;
  if (check.status !== 'completed' || !validReport(report)) return;
  return [...report.criteria.filter(row => row.status !== 'met').map(row => `${row.criterion}（${row.status}）${row.evidence}`),
    ...(report.blockers ?? []).map(row => row.message), ...report.unresolved, ...report.deviations].join('。');
}

// Read immutable blobs, never the former slot (it may already be assigned to another job).
export async function plannerSnapshot(repo, base, files, paths, signal) {
  if (!Array.isArray(paths) || paths.some(file => !files.includes(file))) throw new Error('仅允许读取原必写文件范围。');
  const results = [];
  for (const file of new Set(paths)) {
    const entry = await gitRun(repo, ['--literal-pathspecs', 'ls-tree', '-z', '-l', base, '--', file], { signal });
    if (entry.code) throw new Error('无法读取补交基线。');
    if (!entry.stdout) {
      results.push({ path: file, text: null });
      continue;
    }
    const match = /^100(?:644|755) blob ([0-9a-f]+)\s+(\d+)\t([^\0]+)\0$/.exec(entry.stdout);
    if (!match || match[3] !== file || Number(match[2]) > 512 * 1024) throw new Error('必写目标不是可读取的普通小文本文件。');
    const blob = await gitRun(repo, ['cat-file', 'blob', match[1]], { signal });
    if (blob.code || /[\0\ufffd]/.test(blob.stdout)) throw new Error('基线文本不可读取。');
    results.push({ path: file, text: blob.stdout });
  }
  return results;
}

function onlyKeys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error(`只允许参数 ${allowed.join('、')}。`);
  }
}

function validatePlannerChanges({ changes, criteria }, { files, source }) {
  if (!Array.isArray(changes) || !Array.isArray(criteria) || criteria.length !== source.context.acceptance.length) {
    throw new Error('补交需要文本变更和逐项结果。');
  }
  const pending = new Set(files);
  for (const change of changes) {
    onlyKeys(change, ['path', 'text']);
    if (!pending.delete(change.path) || typeof change.text !== 'string' || !change.text.length || change.text.includes('\0')) {
      throw new Error('补交文件重复、超出必写范围或文本无效。');
    }
  }
  for (const [i, row] of criteria.entries()) {
    onlyKeys(row, ['index', 'status', 'evidence']);
    if (row.index !== i + 1 || row.status !== 'met' || typeof row.evidence !== 'string' || !row.evidence.trim()) {
      throw new Error(`补交第 ${i + 1} 项仍有缺口，保留原单待处理。`);
    }
  }
  if (pending.size) throw new Error(`缺少必写文件 ${[...pending].join('、')}。`);
}

export function plannerTool({ authorize, start, endAttempt, decline }) {
  const handles = new Map();
  const active = new Map();
  const invalidate = owner => {
    for (const [key, entry] of handles) {
      if (entry.owner === owner || entry.expires <= Date.now()) {
        entry.lease.abort();
        handles.delete(key);
        active.delete(entry.job_id);
      }
    }
  };
  const tool = {
    name: 'codex_planner_fallback',
    description: '仅按补交通知操作。inspect 传原 job_id 和需要读取的必写文件 paths。submit 传一次性 handle、全部文件完整文本 changes 和按原顺序的 criteria。无法纯文本交付（例如需要运行命令/测试）或无法交付时提交空 changes（需要升级直接交付可传 fallback_to_permit=true）并在对应项说明原因。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['inspect', 'submit'] }, job_id: { type: 'string' }, handle: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' } },
      fallback_to_permit: { type: 'boolean' },
      changes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path', 'text'],
        properties: { path: { type: 'string' }, text: { type: 'string' } } } },
      criteria: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['index', 'status', 'evidence'],
        properties: { index: { type: 'integer' }, status: { type: 'string', enum: ['met', 'not_met', 'blocked'] }, evidence: { type: 'string' } } } },
    } },
    async execute(args, exec) {
      invalidate();
      const owner = exec?.agent?.id;
      if (!owner) throw new Error('缺少原会话身份。');
      if (args?.action === 'inspect') {
        onlyKeys(args, ['action', 'job_id', 'paths']);
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(args.job_id ?? '')) throw new Error('原 job_id 无效。');
        const request = await authorize(args.job_id, exec);
        const files = await plannerSnapshot(request.repo, request.base, request.files, args.paths ?? [], exec.signal);
        const prior = active.get(args.job_id);
        if (prior && (prior.pending || prior.binding !== request.binding)) throw new Error('原单已接手或授权变化。');
        const entry = prior ?? { job_id: args.job_id, owner, handle: randomUUID(), binding: request.binding,
          expires: Date.now() + 600_000, lease: new AbortController() };
        active.set(args.job_id, entry);
        handles.set(entry.handle, entry);
        return { job_id: args.job_id, allowed_files: request.files, files, base: request.base, handle: entry.handle,
          expires_at: entry.expires, reason: request.reason, acceptance: request.source.context.acceptance };
      }
      const entry = handles.get(args?.handle);
      if (args?.action !== 'submit' || !entry || entry.owner !== owner) throw new Error('补交句柄无效或已过期。');
      if (args.job_id !== undefined && args.job_id !== entry.job_id) throw new Error('job_id 与补交句柄绑定的原单不符。');
      const content = JSON.stringify(args);
      if (entry.pending) {
        if (entry.content !== content) throw new Error('句柄已消费。');
        return entry.pending;
      }
      entry.content = content;
      entry.pending = (async () => {
        const request = await authorize(entry.job_id, exec);
        if (entry.binding !== request.binding || !handles.has(entry.handle)) throw new Error('补交授权或原单已变化。');
        try {
          onlyKeys(args, ['action', 'job_id', 'handle', 'changes', 'criteria', 'fallback_to_permit']);
          if (request.reason === 'model_refused' && Array.isArray(args.changes) && !args.changes.length) {
            const gaps = (Array.isArray(args.criteria) ? args.criteria : [])
              .filter(row => ['not_met', 'blocked'].includes(row?.status) && typeof row.evidence === 'string')
              .map(row => row.evidence.trim()).filter(Boolean);
            return decline(request, ['DeepSeek 提交空 changes', ...gaps].join('。'), exec,
              { fallbackToPermit: args.fallback_to_permit === true });
          }
          validatePlannerChanges(args, request);
        } catch (error) {
          endAttempt(request, error.message);
          throw error;
        }
        return start(request, args, exec, entry.lease, entry.expires);
      })();
      return entry.pending;
    },
  };
  return { tool, invalidate };
}
