import { randomUUID } from 'node:crypto';

const query = new URL(import.meta.url).search;
const { gitRun } = await import(new URL(`./worktree.mjs${query}`, import.meta.url));
const { validReport } = await import(new URL(`./workflow.mjs${query}`, import.meta.url));
const { mustVerifyCriteria, verifyCriterionItem, flaggedCriteria, reviewTargets, prepareReview } = await import(new URL(`./closeout.mjs${query}`, import.meta.url));

export const ASTRA = 'codex/gpt-6.3-astra';
export const plannerChild = job => Boolean(job?.context?.routing?.planner_parent_job_id || job?.context?.planner_parent_job_id);
export const allPlannerCriteria = source => mustVerifyCriteria({
  context: { ...source.context, must_verify: source.context.acceptance.map((_, i) => i + 1) },
});

export function plannerVerificationMatches(source, check, version) {
  const report = check?.structured ?? check?.report;
  const context = check?.context;
  const required = allPlannerCriteria(source).map(verifyCriterionItem);
  return Boolean(version && check?.verification_version === version && check.status === 'completed' &&
    check.report_status === 'valid' && !check.error_kind && !check.refusal_scope && !check.verification_integrity &&
    check.task_options?.engine === 'codex' && check.task_options.model === ASTRA &&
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
  const { acceptance, deviations } = reviewTargets(parent);
  const notes = delivery
    ? `原拒答 ${parent.job_id} 已自动结案。补交单 ${child.job_id} 通过 Astra 核验 ${delivery.verification_id} 和逐项复核。`
    : `拒答未补成、已按偏差结案。原单 ${parent.job_id}。未交付文件（按验收结果）${files.join('、')}。` +
      `未满足验收项（原单）${acceptance.map((text, i) => `${i + 1}. ${text}`).join('、')}。原因：${reason}`;
  const support = {};
  const result = (key, evidence) => {
    if (!delivery) return { status: 'blocked', evidence: reason, accepted: '按补交失败记录偏差，保留未交付事实' };
    support[key] = ['verification', 'must_verify'];
    return { status: 'met', evidence: `补交单 ${child.job_id}，Astra ${delivery.verification_id}。${evidence}` };
  };
  const criteria = acceptance.map((_, i) => ({ index: i + 1, ...result(String(i + 1),
    child?.verification?.criteria?.find(row => row.index === i + 1)?.evidence) }));
  const report_rows = flaggedCriteria(parent).filter(row => row.row).map(({ row }) =>
    ({ row, status: 'blocked', evidence: '原拒答报告行与验收清单不匹配', accepted: notes }));
  const prepared = prepareReview({ status: 'accepted_deviations', criteria, notes, report_rows,
    accepted_deviations: deviations.map(({ kind, index }) => ({ kind, index, evidence: notes })) },
  { ...parent, support, evidenceLevel: 'independent' });
  if (prepared.problems.length) throw new Error(prepared.problems.join('。'));
  prepared.review.planner_resolution = resolution;
  return prepared;
}

export function failedPlannerCheck(parent, child, check) {
  const context = check?.context;
  if (check?.task_options?.engine !== 'codex' || check.task_options.model !== ASTRA ||
      context?.owner !== parent.context.owner || context?.verification_of !== child.job_id ||
      context.write !== false || context.routing?.planner_verify_parent !== parent.job_id ||
      context.routing.worktree_verify_commit !== child.worktree_commit || !child.worktree_commit ||
      !(check.finished_at > child.finished_at)) return;
  if (check.status === 'failed') return check.error || check.error_kind || '核验作业失败';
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
    description: '仅按补交通知操作。inspect 传原 job_id 和需要读取的必写文件 paths。submit 传一次性 handle、全部文件完整文本 changes 和按原顺序的 criteria。无法交付时提交空 changes 并在对应项说明缺口。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['inspect', 'submit'] }, job_id: { type: 'string' }, handle: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' } },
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
      entry.pending = Promise.resolve().then(async () => {
        let request;
        try {
          request = await authorize(entry.job_id, exec);
          if (entry.binding !== request.binding || !handles.has(entry.handle)) throw new Error('补交授权或原单已变化。');
        } catch (error) {
          delete entry.pending;
          delete entry.content;
          throw error;
        }
        try {
          onlyKeys(args, ['action', 'job_id', 'handle', 'changes', 'criteria']);
          if (request.reason === 'model_refused' && Array.isArray(args.changes) && !args.changes.length) {
            const gaps = (Array.isArray(args.criteria) ? args.criteria : [])
              .filter(row => ['not_met', 'blocked'].includes(row?.status) && typeof row.evidence === 'string')
              .map(row => row.evidence.trim()).filter(Boolean);
            return decline(request, ['DeepSeek 提交空 changes', ...gaps].join('。'), exec);
          }
          validatePlannerChanges(args, request);
        } catch (error) {
          endAttempt(request, error.message);
          throw error;
        }
        return start(request, args, exec, entry.lease, entry.expires);
      });
      return entry.pending;
    },
  };
  return { tool, invalidate };
}
