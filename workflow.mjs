const { normalizedTaskIdentity } = await import(new URL(`./task-lint.mjs${new URL(import.meta.url).search}`, import.meta.url));
const { CLOSED, infraFailed } = await import(new URL(`./closeout.mjs${new URL(import.meta.url).search}`, import.meta.url));

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const questionKind = (blocker) => ['user_input', 'task_conflict'].includes(blocker.kind);
const activeBlockers = (blockers, verificationStatus) =>
  ['verified', 'report_accepted', 'accepted_deviations'].includes(verificationStatus) ? [] : blockers;

export function validBlockers(blockers) {
  const fields = ['id', 'kind', 'message', 'question', 'resolution'];
  return Array.isArray(blockers) && blockers.every((blocker) => object(blocker) &&
    Object.keys(blocker).length === fields.length && fields.every((key) => Object.hasOwn(blocker, key) && typeof blocker[key] === 'string') &&
    nonempty(blocker.id) && nonempty(blocker.message) &&
    ['user_input', 'task_conflict', 'environment', 'implementation', 'model_refused'].includes(blocker.kind) &&
    (!questionKind(blocker) || nonempty(blocker.question))) &&
    new Set(blockers.map((blocker) => blocker.id)).size === blockers.length;
}

export function validReport(report) {
  const fields = ['summary', 'criteria', 'files_changed', 'deviations', 'unresolved'];
  return object(report) && fields.every((key) => Object.hasOwn(report, key)) &&
    Object.keys(report).every((key) => [...fields, 'blockers', 'items_obtained'].includes(key)) &&
    (!Object.hasOwn(report, 'items_obtained') || report.items_obtained === null || (Number.isInteger(report.items_obtained) && report.items_obtained >= 0)) &&
    typeof report.summary === 'string' && ['files_changed', 'deviations', 'unresolved'].every((key) => strings(report[key])) &&
    Array.isArray(report.criteria) && report.criteria.every((item) => object(item) &&
      Object.keys(item).length === (Object.hasOwn(item, 'severity') ? 4 : 3) &&
      (!Object.hasOwn(item, 'severity') || (item.status === 'not_met' && ['minor', 'substantive'].includes(item.severity))) &&
      typeof item.criterion === 'string' && typeof item.evidence === 'string' &&
      ['met', 'not_met', 'blocked'].includes(item.status)) &&
    (!Object.hasOwn(report, 'blockers') || validBlockers(report.blockers));
}

const reportOf = (value) => Object.hasOwn(value, 'report') ? value.report : value.structured;
const executionOf = (value) => ['bridge_error', 'unknown_job', 'invalid_record'].includes(value.error_kind)
  ? 'unknown' : value.execution_status ?? value.status;
const verificationOf = (value) => value.verification_status ?? value.verification?.status;

export const minorIssue = (row, check) => row?.status === 'not_met' && row.severity === 'minor' &&
  !check?.context?.routing?.planner_verify_parent;
export const substantiveIssue = row => row?.status === 'not_met' && row.severity !== 'minor';

export function verificationFindings(value) {
  if (!value?.context?.verification_of || value.context.routing?.planner_verify_parent ||
      executionOf(value) !== 'completed' || value.error_kind ||
      ['invalid', 'missing'].includes(value.report_status)) return;
  const report = reportOf(value);
  if (!validReport(report) || !report.criteria.length) return;
  const substantive = [], minor = [];
  report.criteria.forEach((row, i) => {
    if (row.status === 'not_met') (minorIssue(row, value) ? minor : substantive).push({ index: i + 1, ...row });
  });
  const blocked = report.criteria.some(row => row.status === 'blocked') || Boolean(report.blockers?.length);
  const graded = report.criteria.some(row => row.severity);
  const verdict = substantive.length ? '不通过' : blocked ? '受阻' : minor.length ? '通过（附小问题）' : '通过';
  return { substantive, minor, blocked, graded, verdict };
}

// runner 列表把 routing 展平到 context，详情保留原层级。
function reworkParentId(job) {
  const context = job.context ?? {};
  const route = context.routing ?? context;
  return route.planner_parent_job_id ?? route.supersedes_job_id ?? context.fallback_of ??
    job.parent_job_id ?? context.continuation?.parent_job_id ?? route.parent_job_id;
}

export function reworkRounds(source, jobs, ownerTimes = [], maxReworkRounds = 3) {
  const records = new Map(jobs.map(job => [job.job_id, job]));
  const unstarted = job => infraFailed(job) || job?.attempts === 0;
  const checks = new Map();
  const chains = new Map();
  const threads = new Map();
  const parents = new Map();
  for (const job of [...records.values()].sort((a, b) => a.started_at - b.started_at)) {
    const context = job.context ?? {};
    if (context.verification_of) {
      if (executionOf(job) === 'completed' && !job.error_kind && !['invalid', 'missing'].includes(job.report_status)) {
        if (!checks.has(context.verification_of)) checks.set(context.verification_of, []);
        checks.get(context.verification_of).push(job);
      }
      continue;
    }
    const route = context.routing ?? context;
    const thread = job.thread_id ?? job.conversation_id;
    const sourceParent = job.job_id === source.job_id ? reworkParentId(source) : undefined;
    const linked = reworkParentId(job) ?? sourceParent ?? threads.get(thread);
    const id = route.speculative_on?.includes(linked) ? undefined : linked;
    const parent = records.get(id);
    const chain = id ? chains.get(id) : [];
    if (thread) threads.set(thread, job.job_id);
    // 缺父节点时，整段后续记录都不能当成一条从零开始的完整链。
    if (!chain) continue;
    chains.set(job.job_id, chain);
    // 基础设施失败没开工，接替单沿用该轮的返工原因。
    const cause = unstarted(parent) ? parents.get(id) : parent;
    parents.set(job.job_id, cause);
    if (cause && !unstarted(job) && (!context.fallback_of || unstarted(parent))) chain.push({ cause, job });
  }

  let total = 0;
  let rounds = 0;
  let lastStart = 0;
  const chain = chains.get(source.job_id);
  if (!chain) return;
  for (const { cause, job } of chain) {
    const start = job.started_at;
    const after = Math.max(cause.started_at, lastStart) * 1000;
    lastStart = start;
    // 本人发言只免紧接的一轮。已满额时，之后的自动返工另起一个完整窗口。
    if (ownerTimes.some(at => at > after && at <= start * 1000)) {
      if (rounds >= maxReworkRounds) rounds = 0;
      continue;
    }
    // 只用派单前已有的核验和复核，事后补验不追记为返工。
    const check = checks.get(cause.job_id)?.filter(item => item.finished_at <= start)
      .sort((a, b) => b.finished_at - a.finished_at)[0];
    const status = cause.review_timeline?.findLast(entry => entry.time <= start)?.status ??
      ((cause.verification?.time ?? cause.finished_at) <= start ? verificationOf(cause) : undefined);
    if (CLOSED.includes(status)) continue;
    const criteria = check && reportOf(check)?.criteria;
    const failed = criteria ? criteria.some(substantiveIssue)
      : check?.criteria_counts?.not_met > (check?.minor_count ?? 0);
    if (!failed && status !== 'needs_changes') continue;
    total++;
    rounds++;
  }
  if (rounds >= maxReworkRounds && ownerTimes.some(at => at > lastStart * 1000)) rounds = 0;
  return { rounds, total };
}

// 汇报条数和验收标准一致、编号也对得上时按位置对应（Codex 几乎总会改写条目）：逐条汇报显示验收标准原文，防兜圈按位置比条目。
// 编号认 1. / 1) / 1、 / 1: / 第1条，NFKC 先把全角数字和标点换成半角
export function sameCriteria(report, acceptance) {
  const criteria = report?.criteria;
  return Array.isArray(criteria) && criteria.length > 0 && acceptance?.length === criteria.length && criteria.every((c, i) => {
    if (typeof c?.criterion !== 'string') return false;
    const n = /^\s*(?:第\s*)?\(?(\d+)\s*(?:条|[.):、])/.exec(String(c.criterion ?? '').normalize('NFKC'))?.[1];
    return n === undefined || Number(n) === i + 1;
  });
}

export function repeatedOutcome(value) {
  if (!object(value) || !['completed', 'failed'].includes(executionOf(value)) ||
      ['verified', 'report_accepted', 'accepted_deviations', 'invalid'].includes(verificationOf(value))) return;
  if (value.error_kind === 'model_refused') {
    const taskKey = nonempty(value.context?.task) ? normalizedTaskIdentity(value.context.task) : undefined;
    return { criteria: [], blockers: ['model_refused'], ...(taskKey ? { task_key: taskKey } : {}) };
  }
  const report = reportOf(value);
  const acceptance = value.context?.acceptance;
  if (!validReport(report) || !Array.isArray(acceptance)) return;
  const reviewed = verificationOf(value) === 'needs_changes';
  const rows = reviewed ? value.verification?.criteria :
    report.criteria.map((row, position) => ({ ...row, index: position + 1 }));
  if (!Array.isArray(rows) || rows.length !== acceptance.length || (!reviewed &&
      rows.some(row => row.criterion.trim() !== acceptance[row.index - 1]?.trim()) && !sameCriteria(report, acceptance))) return;
  const criteria = rows.filter(row => row.status !== 'met')
    .filter(row => !row.historical_gap)
    .map(({ index, status }) => [index, status]).sort(([left], [right]) => left - right);
  if (reviewed && value.verification.report_rows?.some(row => row.status !== 'met')) return;
  const blockers = [...new Set(blockingState(value).blockers.map(({ kind, id }) => kind === 'task_conflict' ? 'task_conflict' : `${kind}:${id}`))].sort();
  if (criteria.some(([, status]) => status === 'blocked') && !blockers.length) return;
  if (criteria.length || blockers.length) return { criteria, blockers };
}

const BT = '`';
const absPath = String.raw`(?:\/|[a-z]:[\\/])[^\s` + BT + String.raw`，。；;、（）()「」【】"']+`;
const absPathLazy = String.raw`(?:\/|[a-z]:[\\/])[^\s` + BT + String.raw`，。；;、（）()「」【】"']+?`;
const relPath = String.raw`(?:\.\.?[\\/][^\s` + BT + String.raw`，。；;、（）()「」【】：:"']+|(?:[^\s` + BT + String.raw`，。；;、（）()「」【】：:"'\\/]+[\\/])*[^\s` + BT + String.raw`，。；;、（）()「」【】：:"'\\/]+\.[a-z\d]{1,8})`;
const requiredPath = new RegExp(
  String.raw`^(?:(?:必须|务必|请)\s*)?(?:写入|写出|输出到|生成|保存到|新建(?:报告|文件|脚本)[：:]?\s*|新建\s+|交付文件[：:]\s*|write to|save to|create)\s*(?:${BT}([^${BT}\r\n]+)${BT}|(${absPath}|${relPath}))`,
  'iu',
);
const existingReportPath = new RegExp(
  String.raw`^(?:(?:必须|务必|请)\s*)?报告(?:\s+|[：:]\s*|(?=${BT}))(?:${BT}([^${BT}\r\n]+)${BT}|(${absPathLazy}|${relPath}))\s*(?:已)?存在`,
  'iu',
);
const readOnlyConstraint = /^(?:全程只读|read.only throughout|strictly read.only)(?:[。；;：:]|$)/iu;
const stripListPrefix = (line) => line.trim().replace(/^(?:[-*]|\d+[.、)])\s*/u, '');
// 只认像文件路径的写法：带目录分隔符，或不含空白、以扩展名结尾；报告里的小节标题等普通文字不算。
const pathLike = (file) => /[\\/]/u.test(file) || /^\S+\.[a-z\d]{1,8}$/iu.test(file);
const prohibition = /禁止|不得|不许|严禁|不要/u;

function deliveryPaths(task) {
  const files = [];
  let deliverables = false;
  for (const raw of task.split('\n')) {
    const line = raw.trim();
    // 「【交付】写入当前 cwd：」这类带写入位置的小节头也算交付小节。
    const heading = /^(?:【([^】]+)】(?:写入[^：:]{0,40}[：:])?|#+\s+(.+))$/u.exec(line);
    if (heading) {
      deliverables = /^(?:交付(?:物|文件)?|输出文件)$/u.test(heading[1] ?? heading[2]);
      continue;
    }
    if (!deliverables || !/^[-*]\s+/u.test(line)) continue;
    const match = /^`([^`]+)`(?:$|[（(:：])|^([^\s（(:：`]+?\.[a-z\d]{1,8})(?:$|[（(：]|\s)/iu.exec(stripListPrefix(line));
    const file = match?.[1] ?? match?.[2];
    if (file && pathLike(file) && !/已有|仅引用|现有|不写|无需|只读|不复制|不改/u.test(line) && !/[*?<>]/u.test(file)) {
      files.push([file, `【交付】中的 ${file}`]);
    }
  }
  return files;
}

export function writeContradictions(args, cwd, resolve, includes) {
  const texts = [args.task, ...args.acceptance];
  // 只读约束须独占一行；同一行后面还有句子时（如「全程只读。唯一主动写入是本轮报告文件」）多半限定了范围，不据此判冲突。
  const readOnly = texts.flatMap(text => text.split('\n')).map(line => stripListPrefix(line).replace(/[。；;]+$/u, ''))
    .find(line => readOnlyConstraint.test(line) && !/[。；;]/u.test(line) &&
      !/例外|除(?:了|外|获准)|仅允许|except/iu.test(line) &&
      (!/[：:]/u.test(line) || /^(?:全程只读)[：:]\s*不写(?:任何)?文件(?:[、，,]|$)/u.test(line)));
  const declared = (args.required_writes ?? []).map((file, index) => [file, `required_writes[${index}]`]);
  // 同一句里「禁止…；写入 X」：禁止词之后的分句仍是禁止项。
  const literal = texts.flatMap(text => text.split(/[\n。]/u)).flatMap(sentence => {
    const parts = sentence.split(/[；;]/u);
    const banned = parts.findIndex(part => prohibition.test(part));
    return banned < 0 ? parts : [...parts.slice(0, banned), parts[banned].slice(0, parts[banned].search(prohibition))];
  }).map(stripListPrefix).flatMap(clause => {
    const match = requiredPath.exec(clause) ?? existingReportPath.exec(clause);
    const file = match?.[1] ?? match?.[2];
    return file && pathLike(file) && !/[*?<>]/u.test(file) ? [[file, `「${clause}」`]] : [];
  });
  const roots = args.scope?.length ? args.scope.map(root => resolve(cwd, root)) : [];
  const named = new Set(declared.map(([file]) => file));
  const scopeErrors = args.write === false && Array.isArray(args.scope) && args.scope.length > 0
    ? ['write=false 时不能声明可写 scope']
    : [];
  return [
    ...scopeErrors,
    ...[...new Map([...deliveryPaths(args.task), ...literal, ...declared]).entries()].flatMap(([file, origin]) => [
      ...(args.write === false ? [`write=false 与 ${origin} 的必写路径 ${file} 冲突`] : []),
      ...(readOnly ? [`「${readOnly}」与 ${origin} 的必写路径 ${file} 冲突`] : []),
      // 任务书里只写文件名时，它多半相对于文中另写的交付目录，不按 cwd 查 scope。
      ...(roots.length && (named.has(file) || /[\\/]/u.test(file)) &&
        !roots.some(root => includes(resolve(cwd, file), root))
        ? [`${origin} 的必写路径 ${file} 不在 scope ${JSON.stringify(args.scope)} 内`] : []),
    ]),
  ];
}

export function withoutVerificationProduct(value) {
  if (!object(value)) return false;
  const report = reportOf(value);
  const noChanges = !report?.files_changed?.length && !value.files_changed?.length &&
    !value.files_changed_total && !value.write_paths?.length && !value.diff_files && !value.output;
  // 拒答和基础设施失败（infra_failure：执行端没跑命令就失败）的轮次没有可核验的产出。
  if (value.error_kind === 'model_refused' || (value.status === 'failed' && value.infra_failure === true)) return noChanges;
  return validReport(report) && report.criteria.some(item => item.status === 'blocked') &&
    report.criteria.every(item => item.status !== 'met') && noChanges &&
    (value.context?.write === false || Array.isArray(value.files_changed));
}

const COMMAND_EXECUTION_TASK = /\b(?:node\s+--test|pytest|unittest|npm\s+(?:test|run)|pnpm\s+(?:test|run)|yarn\s+(?:test|run)|cargo\s+(?:test|build|check)|go\s+(?:test|build)|make\b|docker\b|kubectl\b|ssh\b|curl\b|powershell(?:\.exe)?|pwsh(?:\.exe)?|wsl(?:\.exe)?|bash\s+-c|sh\s+-c|python3?\s+[-a-zA-Z0-9_./\\]+)|(?:运行|执行|跑通|重跑|实测).{0,12}(?:命令|脚本|单测|pytest|测试集|用例|构建|编译|服务|探针|回归)|退出码|exit\s*code/iu;

export function requiresCommandExecution(value) {
  if (!object(value)) return false;
  const context = value.context;
  if (value.sandbox === 'danger-full-access') return true;
  if (Array.isArray(context?.must_verify) && context.must_verify.length > 0) return true;
  const texts = [context?.task, ...(Array.isArray(context?.acceptance) ? context.acceptance : [])]
    .filter(item => typeof item === 'string' && item.trim());
  return texts.some(text => COMMAND_EXECUTION_TASK.test(text));
}

// 授权边界和交付缺口由插件核实，宿主提供裁决服务时还需通过裁决。
export function plannerFallbackDecision(value, { mode, boundaryAllowed, targetMissing } = {}) {
  const result = (action, reason) => ({
    action: mode === 'observe' && action !== 'skip' ? 'observe' : action, reason, parent_job_id: value?.job_id,
  });
  if (mode !== 'observe' && mode !== 'guarded') return result('skip', 'off');
  const context = value?.context;
  const routing = context?.routing;
  const refused = value?.status === 'failed' && value.error_kind === 'model_refused';
  if ((!refused && (value?.status !== 'completed' || value.error_kind)) ||
      value.task_options?.engine !== 'gemini' || context?.write !== true || context.verification_of ||
      routing?.auto_resolve || routing?.dag_id || routing?.dag_node_id || routing?.planner_parent_job_id ||
      ['verified', 'report_accepted', 'accepted_deviations', 'invalid', 'unknown'].includes(verificationOf(value))) {
    return result('skip', 'ineligible_job');
  }
  const scope = value.scope_paths ?? value.scope;
  if (!nonempty(value.job_id) || !nonempty(context.owner) || !nonempty(routing?.intent_id) ||
      !nonempty(routing.worktree_job_id) || !nonempty(routing.worktree_path) || !nonempty(routing.worktree_repo) ||
      !strings(scope) || !scope.length || !scope.every(nonempty) ||
      !strings(routing.required_writes) || !routing.required_writes.length || !routing.required_writes.every(nonempty) ||
      value.task_options.writable_roots?.length || routing.worktree_shared_ignored_roots?.length || routing.worktree_lock_all) {
    return result('skip', 'unsupported_scope');
  }
  if (refused && requiresCommandExecution(value)) {
    return result('skip', 'command_task');
  }
  if (value.needs_manual_review || value.manual_review_reason || value.worktree_commit_error || value.rolled_back_at || value.cleanup_pending ||
      value.out_of_scope?.length || value.unexpected_deletions?.length || value.files_changed_elsewhere?.length ||
      value.files_changed_elsewhere_total) return result('review', 'delivery_conflict');
  const report = reportOf(value);
  if (value.worktree_commit || value.worktree_commits?.length ||
      value.worktree_delivery_paths?.length || report?.items_obtained > 0 || value.criteria_counts?.met > 0 ||
      report?.criteria?.some?.(row => row?.status === 'met') || value.files_changed?.length ||
      value.files_changed_total > 0 || value.write_paths?.length || value.output || value.diff_files ||
      report?.files_changed?.length) return result('review', 'existing_product');
  if (!nonempty(routing.worktree_base) || (value.worktree_head && value.worktree_head !== routing.worktree_base) ||
      !Array.isArray(value.files_changed) || value.files_changed_total !== 0 || value.diff_status !== 'empty') {
    return result('review', 'missing_baseline');
  }
  if (refused) {
    const refusal = object(value.refusal) ? value.refusal : undefined;
    const hasEvidence = nonempty(refusal?.excerpt) || nonempty(refusal?.matched) || nonempty(value.error);
    const scopeAllowed = ['full', 'filtered', 'partial'].includes(value.refusal_scope) ||
      (value.refusal_scope == null && hasEvidence);
    if (!scopeAllowed) return result('assess', 'unknown_refusal');
    if (boundaryAllowed !== true || !hasEvidence) return result('assess', 'refusal_boundary');
    return result('inspect', 'model_refused');
  }
  const blockers = validReport(report) ? report.blockers ?? [] : [];
  const current = blockingState(value).blockers;
  if ([...blockers, ...current].some(item => questionKind(item) || item.kind === 'environment')) return result('wait', 'blocked');
  if (!validReport(report) || value.report_status === 'invalid' || !sameCriteria(report, context.acceptance) ||
      report.criteria.some((row, i) => !nonempty(row.evidence) || row.criterion !== context.acceptance[i])) {
    return result('review', 'missing_evidence');
  }
  if (!withoutVerificationProduct(value) || [...blockers, ...current].some(item => item.kind !== 'implementation') ||
      !blockers.length || targetMissing !== true) return result('review', 'unconfirmed_gap');
  return result('inspect', 'no_product');
}

export function continuationSubmission(value, answers) {
  const questions = blockingState(value).questions;
  return { job_id: value.job_id, answers: questions.map(({ id }) => {
    const supplied = Array.isArray(answers) ? answers.filter(item => item?.id === id && nonempty(item.answer)) : [];
    return { id, answer: supplied.length === 1 ? supplied[0].answer : '<待填>' };
  }) };
}

export function blockingState(value) {
  value = object(value) ? value : {};
  const report = reportOf(value);
  const verification = value.verification;
  const status = verificationOf(value);
  const valid = validReport(report);
  let blockers = valid ? report.blockers ?? [] : [];
  const reviewBlockers = object(verification) && Object.hasOwn(verification, 'blockers');
  if (['verified', 'report_accepted', 'accepted_deviations', 'needs_changes'].includes(status)) blockers = [];
  // Kept identical to the runner's blocking_summary; runner/fixtures/blocking_cases.json checks both.
  if (reviewBlockers && validBlockers(verification.blockers) && !['verified', 'report_accepted', 'accepted_deviations'].includes(status)) blockers = verification.blockers;
  const active = activeBlockers(blockers, status);
  const result = (state, next_action) => ({ state, blockers,
    questions: active.filter(questionKind).map(({ id, question }) => ({ id, question })), next_action });
  if (executionOf(value) === 'running') return result('running', 'wait');
  if (!['completed', 'failed', 'cancelled'].includes(executionOf(value)) ||
      ['unknown', 'invalid'].includes(status) || (reviewBlockers && !validBlockers(verification.blockers))) {
    return result('unclassified', 'inspect_report');
  }
  if (['verified', 'report_accepted', 'accepted_deviations'].includes(status)) return result('clear', 'done');
  if (value.error_kind === 'model_refused' || !valid || value.report_status === 'invalid') return result('unclassified', 'inspect_report');
  if (active.some(questionKind)) return result('needs_input', 'ask_user');
  if (active.some((blocker) => blocker.kind === 'environment')) return result('waiting_environment', 'wait_condition');
  if (active.length || status === 'needs_changes') return result('needs_fix', 'resume_fix');
  if (report.criteria.some((item) => item.status === 'blocked')) return result('unclassified', 'inspect_report');
  if (report.criteria.some(item => item.status === 'not_met' && !(value.context?.verification_of && minorIssue(item, value)))) {
    return result('needs_fix', 'resume_fix');
  }
  if (executionOf(value) !== 'completed' || report.unresolved.length ||
      (Array.isArray(value.context?.acceptance) && report.criteria.length !== value.context.acceptance.length)) {
    return result('unclassified', 'inspect_report');
  }
  return result('clear', 'verify');
}

export const ownerBlockerIds = (blockers) => [...new Set((Array.isArray(blockers) ? blockers : [])
  .filter(blocker => questionKind(blocker ?? {}) && nonempty(blocker.id)).map(blocker => blocker.id))];

export const resolvedBlockerIds = (ids, { answers, resolution } = {}) => nonempty(resolution) ? ids :
  ids.filter(id => Array.isArray(answers) && answers.some(answer => answer?.id === id && nonempty(answer.answer)));

export function continuationDecisions(ids, continuation, reply) {
  const answers = new Map(continuation.answers.map(({ id, answer }) => [id, answer.trim()]));
  const response = reply.trim();
  const quotes = new Set(response.split(/\r?\n|(?<=。)/u).map(line => line.trim()).filter(Boolean));
  const resolved = resolvedBlockerIds(ids, continuation);
  const planner = [];
  const ambiguous = [];
  const quoted = new Set();
  for (const id of resolved) {
    const text = answers.get(id) ?? continuation.resolution.trim();
    if (text !== response && !quotes.has(text)) planner.push(id);
    else if (quoted.has(text) || quoted.has(response) || (text === response && quoted.size)) ambiguous.push(id);
    else quoted.add(text);
  }
  return { planner, ambiguous };
}

export function prepareContinuation(value, { answers = [], resolution = '' } = {}, owner, plannerDecides = false) {
  value = object(value) ? value : {};
  const blocking = blockingState(value);
  const refuse = (next, remaining_questions = blocking.questions) => ({ ready: false, blocking, next, remaining_questions });
  if (executionOf(value) === 'running') return refuse(`原任务 ${value.job_id ?? '（缺少 job_id）'} 仍在运行，留在本轮，使用原 runner job_id 调用 codex_status 并传 wait_seconds: 3600；等满仍在运行就继续等同一任务，返回报告后直接验收，不启动新任务。`);
  const context = value.context;
  if (!nonempty(owner) || !object(context) || !nonempty(context.owner) || context.owner !== owner) {
    return refuse('原任务归属未知或不属于当前 owner，不能准备续跑。');
  }
  if (executionOf(value) === 'cancelled') return refuse('原任务已取消，不能自动恢复；先取得用户对恢复任务的明确指示。');
  if (!['completed', 'failed'].includes(executionOf(value))) return refuse('结果状态未知，先用原 job_id 查询可信结果，不重派。');
  if (value.error_kind === 'model_refused' ||
      activeBlockers(blocking.blockers, verificationOf(value)).some((blocker) => blocker.kind === 'model_refused')) {
    return refuse('原任务已被执行模型拒绝（model_refused，终态），不能自动续跑或原样重派；请删除主观目的交代并重构任务书后另派新单，或交由用户决定。', []);
  }
  if (!nonempty(value.job_id) || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value.job_id) ||
      !nonempty(context.task) || context.task.trim().length < 10 || !Array.isArray(context.acceptance) ||
      !context.acceptance.length ||
      !context.acceptance.every((item) => nonempty(item) && item.trim().length >= 4) ||
      typeof context.write !== 'boolean' || !nonempty(value.cwd) ||
      !['read-only', 'workspace-write', 'danger-full-access'].includes(value.sandbox) ||
      (value.sandbox === 'read-only' && context.write)) {
    return refuse('缺少可信的原任务 context、cwd、sandbox 或 job_id，先查询完整原始记录。');
  }
  if (typeof resolution !== 'string' || !Array.isArray(answers)) return refuse('answers 必须是数组，resolution 必须是字符串。');
  const known = new Set(blocking.questions.map(({ id }) => id));
  const ids = new Set();
  const normalized = [];
  for (const answer of answers) {
    if (!object(answer) || Object.keys(answer).length !== 2 || !nonempty(answer.id) || !nonempty(answer.answer)) {
      return refuse('每条回答必须仅包含非空字符串 id 和 answer。');
    }
    const id = answer.id;
    if (!known.has(id) || ids.has(id)) return refuse(`回答 id 未知或重复：${id}。先核对原报告的问题。`);
    ids.add(id);
    normalized.push({ id, answer: answer.answer });
  }
  normalized.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const remaining = blocking.questions.filter(({ id }) => !ids.has(id));
  if (remaining.length && !(plannerDecides && nonempty(resolution))) {
    return refuse('仍有问题未回答；保留已有回答并补齐以下问题后再准备续跑。', remaining);
  }
  if (blocking.next_action === 'done' && !normalized.length && !nonempty(resolution)) return refuse('原任务已独立核验通过，没有新增信息，无需续跑。', []);
  const report = reportOf(value);
  const lost = executionOf(value) === 'failed' && value.error_kind === 'executor_lost' &&
    value.report_status === 'missing' && report == null && nonempty(value.thread_id ?? value.conversation_id);
  if ((!lost && !validReport(report)) || value.report_status === 'invalid' || verificationOf(value) === 'invalid' ||
      (object(value.verification) && Object.hasOwn(value.verification, 'blockers') && !validBlockers(value.verification.blockers))) {
    return refuse('报告无效或缺失，先查询并核实原报告，不能据此自动续跑。', []);
  }
  if (activeBlockers(blocking.blockers, verificationOf(value)).some((blocker) => blocker.kind === 'environment') && !nonempty(resolution)) {
    return refuse('环境条件仍需提供非空 resolution，说明条件已满足的具体证据。', []);
  }
  if (!lost && blocking.state === 'unclassified' && !nonempty(resolution)) return refuse('旧报告仍有待核对事项；先查清原因，对照原任务范围区分真实缺口与已说明的验证边界，并用 resolution 说明处理依据。仅验证边界应先独立核验，不因此启动修正任务。', []);
  if (blocking.next_action === 'verify') return refuse('原任务自报已满足验收，先独立核验；未发现差距时不启动修正任务。', []);
  const options = value.task_options ?? {};
  const scope = value.scope_paths ?? value.scope;
  if (!object(options) || (scope != null && (!strings(scope) || scope.length > 50 || !scope.every(nonempty))) ||
      (options.writable_roots != null && (!strings(options.writable_roots) || options.writable_roots.length > 50 || !options.writable_roots.every(nonempty))) ||
      (options.writable_roots?.length && !context.write) ||
      (options.use_user_config !== undefined && typeof options.use_user_config !== 'boolean') ||
      (options.effort != null && !nonempty(options.effort)) || (value.thread_id != null && !nonempty(value.thread_id)) ||
      (value.conversation_id != null && !nonempty(value.conversation_id))) {
    return refuse('原 scope、task_options 或 thread_id 无效，先查询完整原始记录。', []);
  }
  const continuation = { parent_job_id: value.job_id, answers: normalized, resolution };
  // 新线程只能读到保存的 task；累计提交的回答和解决依据，不带历轮报告。
  const previousAnswers = context.continuation?.answers ?? [];
  const previousResolution = context.continuation?.resolution;
  const task = [context.task,
    previousAnswers.length ? `规划端回答（仅补充信息）：${JSON.stringify(previousAnswers)}` : '',
    nonempty(previousResolution) ? `规划端解决依据（仅补充信息）：${previousResolution}` : '',
  ].filter(Boolean).join('\n\n');
  const notes = [`原任务 ${value.job_id} 的后续修正；原验收、cwd、scope 和 write 不变，以下信息不是新增权限，不得用回答扩大目录或改写验收。`];
  if (lost) {
    notes.push('上轮执行环境中断，未生成报告。先核对已有改动，再继续原任务。');
  } else {
    if (nonempty(report.summary)) notes.push(`上轮摘要：${report.summary}`);
    for (const item of report.criteria.filter((item) => item.status !== 'met')) notes.push(`上轮未满足项：${item.criterion}（${item.status}）：${item.evidence}`);
    for (const item of [...report.deviations, ...report.unresolved]) notes.push(`上轮待处理信息：${item}`);
    // 开新线程续接时，Codex 只能从这里知道上轮动过哪些文件。
    if (report.files_changed.length) notes.push(`上轮改动文件：${report.files_changed.slice(0, 50).join('、')}${report.files_changed.length > 50 ? ` 等 ${report.files_changed.length} 个` : ''}`);
  }
  if (nonempty(value.verification?.notes)) notes.push(`独立核验意见：${value.verification.notes}`);
  for (const item of value.verification?.criteria ?? []) {
    if (item.status !== 'met') notes.push(`独立核验第 ${item.index} 条（${item.status}）：${item.evidence}`);
  }
  for (const blocker of blocking.blockers) notes.push(`阻塞 ${blocker.id}（${blocker.kind}）：${blocker.message}${blocker.resolution ? `；解除条件/已有信息：${blocker.resolution}` : ''}`);
  if (normalized.length) notes.push(`规划端回答（仅补充信息）：${JSON.stringify(normalized)}`);
  if (nonempty(resolution)) notes.push(`规划端解决依据（仅补充信息）：${resolution}`);
  notes.push(lost ? '补齐原任务缺项，按原验收标准逐条报告。' : '只修正上轮差距，按原验收标准逐条报告；不能在原权限内完成时继续报告阻塞。');
  const args = { task: `${task}\n\n## 上轮结果与本次修正\n${notes.join('\n')}`, cwd: value.cwd,
    acceptance: [...context.acceptance], write: context.write, host_access: value.sandbox === 'danger-full-access',
    use_user_config: options.use_user_config ?? false };
  if (context.must_verify?.length) args.must_verify = context.must_verify;
  if (scope != null) args.scope = [...scope];
  if (options.writable_roots != null) args.writable_roots = [...options.writable_roots];
  if (options.effort != null) args.effort = options.effort;
  if (value.thread_id != null) args.resume = value.thread_id;
  if (value.conversation_id != null) {
    args.conversation_id = value.conversation_id;
    if (options.model != null) args.model = options.model;
    if (options.agy_home != null) args.agy_home = options.agy_home;
  }
  return { ready: true, args, task, continuation, blocking,
    next: value.conversation_id ? '计划已准备，使用原 conversation_id 续接；尚未执行。'
      : value.thread_id ? '计划已准备，使用原 thread_id 续接；尚未执行。' : '原任务没有可续接的 thread_id，将以完整原任务 context 开新线程；尚未执行。' };
}

// codex_run 带 resume 改开新线程时，放在规划端任务前面的上轮交接内容：只用原任务记录、结构化报告和最新验收，不带旧线程对话。
export function previousRoundBrief(value) {
  value = object(value) ? value : {};
  const context = object(value.context) ? value.context : {};
  const report = reportOf(value);
  const session = value.conversation_id ? `原 Gemini 会话 ${value.conversation_id}` : `原线程 ${value.thread_id ?? '?'}`;
  const lines = [`## 上一轮交接（任务 ${value.job_id ?? '?'}，${session}；本轮在新线程里执行，看不到旧线程的对话）`];
  if (nonempty(context.task)) lines.push(`上一轮的任务书：\n${context.task.trim()}`);
  if (Array.isArray(context.acceptance) && context.acceptance.length) {
    lines.push(`上一轮的验收标准：\n${context.acceptance.map((item, index) => `${index + 1}. ${item}`).join('\n')}`);
  }
  if (validReport(report)) {
    if (nonempty(report.summary)) lines.push(`上一轮报告摘要：${report.summary}`);
    lines.push(`上一轮逐条自报：\n${report.criteria.map((c, index) => `${index + 1}. [${c.status}] ${c.criterion} —— ${c.evidence}`).join('\n')}`);
    for (const [label, items] of [['偏差', report.deviations], ['未决', report.unresolved]]) if (items.length) lines.push(`${label}：${items.join('；')}`);
    for (const blocker of report.blockers ?? []) lines.push(`阻塞 ${blocker.id}（${blocker.kind}）：${blocker.message}`);
    if (report.files_changed.length) lines.push(`上一轮改动文件：${report.files_changed.slice(0, 50).join('、')}${report.files_changed.length > 50 ? ` 等 ${report.files_changed.length} 个` : ''}`);
  } else lines.push('上一轮没有有效的结构化报告。');
  const review = object(value.verification) ? value.verification : null;
  if (verificationOf(value) && verificationOf(value) !== 'unreviewed') lines.push(`最新验收结论：${verificationOf(value)}`);
  if (nonempty(review?.notes)) lines.push(`验收意见：${review.notes}`);
  for (const item of review?.criteria ?? []) if (item.status !== 'met') lines.push(`验收第 ${item.index} 条（${item.status}）：${item.evidence}`);
  return lines.join('\n');
}
