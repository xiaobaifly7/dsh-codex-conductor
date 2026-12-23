import { createHash } from 'node:crypto';
import path from 'node:path';

const reloadQuery = new URL(import.meta.url).search;
const { validReport, blockingState, withoutVerificationProduct, sameCriteria, minorIssue, verificationFindings } = await import(new URL(`./workflow.mjs${reloadQuery}`, import.meta.url));
const { unknownState, errorText } = await import(new URL(`./runner-bridge.mjs${reloadQuery}`, import.meta.url));
const { outOfScope, rawLstatSync } = await import(new URL(`./job-scope.mjs${reloadQuery}`, import.meta.url));
const { reportRowOf, PAUSED_REVIEW, CLOSED } = await import(new URL(`./closeout.mjs${reloadQuery}`, import.meta.url));
const { normPath } = await import(new URL(`./guard.mjs${reloadQuery}`, import.meta.url));
const { jobEngine } = await import(new URL(`./engines.mjs${reloadQuery}`, import.meta.url));
const { confirmedPeerChanges } = await import(new URL(`./task-prompts.mjs${reloadQuery}`, import.meta.url));
const { researchEngineTask } = await import(new URL(`./research.mjs${reloadQuery}`, import.meta.url));
const { name } = await import(new URL(`./settings.mjs${reloadQuery}`, import.meta.url));
const executorName = value => ({ gemini: 'Gemini', planner: 'DeepSeek 规划端' })[jobEngine(value)] ?? 'Codex';

// 执行完成不等于独立验收通过；模型自报全 met 仍需规划端核验。
export function reviewState(value) {
  const report = Object.hasOwn(value, 'structured') ? value.structured : value.report;
  const counts = { met: 0, not_met: 0, blocked: 0 };
  const criteria = Array.isArray(report?.criteria) ? report.criteria : [];
  for (const item of criteria) if (Object.hasOwn(counts, item?.status)) counts[item.status]++;
  const valid = validReport(report);
  const unknown = unknownState(value);
  const execution = unknown ? 'unknown' : value.error_kind === 'schema_invalid' ? 'completed' : value.status;
  const pending = execution === 'running';
  const reportStatus = unknown ? 'missing' : pending ? 'pending' : value.error_kind === 'schema_invalid' || value.report_status === 'invalid' ? 'invalid'
    : report === undefined ? 'missing' : valid ? 'valid' : 'invalid';
  const expected = value.acceptance ?? value.context?.acceptance;
  const minorCount = value.context?.verification_of ? criteria.filter(row => minorIssue(row, value)).length : 0;
  const attention = execution !== 'completed' || reportStatus !== 'valid' || counts.not_met > minorCount || counts.blocked > 0 ||
    report?.unresolved?.length > 0 || report?.deviations?.length > 0 || report?.blockers?.length > 0 || value.out_of_scope?.length > 0 ||
    Boolean(value.worktree_commit_error) || Boolean(value.needs_manual_review) || (Array.isArray(value.unexpected_deletions) && value.unexpected_deletions.length > 0) ||
    (Array.isArray(expected) && expected.length !== criteria.length);
  return { execution_status: execution, report_status: reportStatus,
    review_status: pending ? 'pending' : attention ? 'needs_attention' : 'needs_verification', criteria_counts: counts,
    ...(minorCount && { minor_count: minorCount }) };
}

// 将 runner 的规范化路径用于范围检查，并把 structured 汇报改名为 report。
// schema_invalid 的执行回合已结束，保留原始答复并把报告标为无效，等待独立核验。
export function withReport(value) {
  const { structured, ...rest } = value;
  if (rest.context?.acceptance) rest.acceptance = rest.context.acceptance;
  const outside = outOfScope(rest, rest.cwd, rest.scope_paths);
  if (outside) rest.out_of_scope = outside;
  Object.assign(rest, reviewState({ ...rest, ...(structured !== undefined ? { structured } : {}) }));
  if (rest.status === 'failed' && rest.error_kind === 'schema_invalid') {
    const { error_kind: _kind, error, retryable: _retryable, ...done } = rest;
    const prefix = 'Final message is not valid JSON: ';
    const detail = typeof error === 'string' && error.startsWith(prefix) ? `\nJSON 解析错误：${error.slice(prefix.length)}` : '';
    const value = { ...done, status: 'completed', report_note: 'Codex 没按 JSON 格式逐条汇报，核验时以 final_message 和实际文件为准。' + detail };
    return { ...value, blocking: blockingState(value) };
  }
  if (structured === undefined) return { ...rest, blocking: blockingState(rest) };
  const lists = ['criteria', 'files_changed', 'deviations', 'unresolved'];
  if (!structured || typeof structured !== 'object' || Array.isArray(structured) ||
      lists.some((key) => structured[key] !== undefined && !Array.isArray(structured[key])) ||
      (structured.criteria ?? []).some((c) => !c || typeof c !== 'object' || Array.isArray(c))) {
    return { ...rest, blocking: blockingState(rest), report_note: 'Codex 汇报字段格式不正确，核验时以 final_message 和实际文件为准。' };
  }
  const normalized = { ...rest, report: structured };
  return { ...normalized, blocking: blockingState(normalized) };
}

// 执行端只是停下来等规划端回答：阻塞全是会进 blocking.questions 的种类，没有 not_met，must_verify 条目都没报 met。
// 这时核验只能确认“在等回答”，还会让续接等它结束。
function awaitingAnswers(value) {
  const { blockers, questions } = blockingState(value);
  const rows = value.report.criteria;
  return blockers.length > 0 && questions.length === blockers.length && rows.every(row => row.status !== 'not_met') &&
    (value.context.must_verify ?? []).every(index => reportRowOf(value.context.acceptance, rows, index)?.status === 'blocked');
}

const RECORD_REVIEW = '核验后用 codex_review 按原验收标准逐条记录证据：全部通过用 verified，有明确差距用 needs_changes，逐条通过且用户明确接受已列出的偏差时用 accepted_deviations。';
const PLANNER_ANSWERS = '按用户原始目标和已有事实自行回答，并在给用户的汇报里写明替用户做了哪些决定；拿不准，或回答意味着删除数据、改动用户没提过的目录时，仍然先问用户。';
const USER_REPORT = '向用户汇报时先用大白话说明完成情况、核对结果和剩余问题，不必带任务号和内部状态名。';
const WAIT_GUIDANCE = '同一步用 wait_seconds: 0 派齐已就绪、写入不重叠的独立任务；核验期间可派只读其产物、写入不与之重叠的下一单（最多叠 2 层未验收），仍须通过收尾护栏；改变同一真机、虚拟机、服务状态的任务须串行。' +
  '留在本轮，先验收已收到的报告，再用 codex_status（wait_seconds: 3600，job_id 与 job_ids 用 runner 任务号）等任意一单完成。';
const VERIFY_PAUSED = '核验已按用户要求暂停';
const PAUSED_GUIDANCE = `${VERIFY_PAUSED}。本条优先于所有要求派核验、等待核验或补派核验的提示、工具说明和回执。不要调用 codex_verify 或传 verify_previous。` +
  `执行端仍须实测 must_verify 项。按执行报告逐条验收，用 codex_review 记录证据，全部满足时提交 verified，系统按 report_accepted 记录“${PAUSED_REVIEW}”。` +
  '未完成、阻塞和偏差照实记录，该返工时用 needs_changes。不得声称已独立核验。';
const PLANNER_WORKFLOW = `## 并行派单与核验

- 收到 API Key、令牌或密码，先用 codex_secret_stash(name, value) 暂存。派单、续接或批量每项的 secret_refs 只填 secret_id 或 NAME=pass://库/条目/字段。引用原话和留证也须脱敏，禁止在任务书或日志中写明文，禁止让执行器翻查 DSH 会话日志提取凭据。
- 派写入单前，本对话还没有目的就先调用 codex_intent(action="open") 引用用户原话；旧分支还有未合并改动时，先把旧单结案合并，再开新目的。
- 用户提出新需求或新一批目标时开新目的，不复用已完成的旧目的。
- 一句话里有两件及以上能各自独立完成的事（如“新建 A 文件，另外改 B 配置”），即使用户没说“目的 1/2”，也要分别调用 codex_intent(action="open") 开多个目的，避免一件事受阻连带卡住另一件；若同一句话里还有同时作用于多个目的的说明（例如冲突时怎么合并），开目的时要把这段原话分别调用 codex_intent(action="append") 追加到每个受影响的目的。
- 本会话有 2 个及以上未完成目的、且用 codex_run_batch 一次派 2 张及以上写入单时，必须给每张写入单分别写 jobs[i].intent_id（例如 jobs[0].intent_id="I1"、jobs[1].intent_id="I2"），不得只给顶层 intent_id。
- 目的因主检出未提交改动与合并重叠（checkout_dirty_overlap）等原因转为“等你”（waiting_user）时，严禁修改、stash、checkout、reset、clean 或提交主检出里的文件，严禁用 git worktree list 等方式找主仓路径去改；必须停下告诉用户哪些文件挡住了哪个目的，请用户自己提交或处理，处理后插件每 2 分钟自动重试合并。
- 注册计划任务、服务、开机启动或其他长期运行项时，脚本必须使用主仓库路径（等本单合并后再注册，或另开一单在合并后注册），输出、日志、状态写到仓库外的稳定目录；不得使用当前临时工作区或槽位（_j/<n>）路径。
- 同一步用 wait_seconds: 0 派出已就绪的独立任务，需要前一单结果、写入范围重叠或改变同一真机、虚拟机、服务状态时须串行。大任务能按独立结果和互不重叠的写入范围拆分时并行派出；不要拆得过碎，避免核验和协调开销。
- 先看当前核验开关，暂停指令优先。核验可用时，blocked、not_met 可触发插件自动核验，先查回执，已派不重复派，受阻且无可核验产出先解阻。按复核规则确需核验时，仅对有产出且无可复用核验的单用 codex_verify({job_id: "已完成的任务号", wait_seconds: 0})。must_verify、安全与数据完整性等强制核验仍须完成。回执标明「风险分级跳过核验」时不手动补派 codex_verify，核对报告无误后直接用 codex_review 结案。普通条目证据充分时可直接用 codex_review 记录。不等核验结束就推进：下一单（含链式任务的下一棒）只读上一单的产物、写入范围不与它的产物或 scope 重叠且通过收尾护栏时，同一步派出。下一单要改上一单的产物文件时，等核验结束再派，避免 verification_writes_running。下一单用到上一单的结果时，在任务书里写明上一单的任务号或产物路径（或用 builds_on 声明），这样派出的单记为建立在未验收任务之上，最多叠 2 层；互不相关的单不受层数限制。
- 核验的 not_met 只有 minor 时按通过结案，把小问题记入回执。blocked 仍按阻塞处理。只有 substantive（含未分级的 not_met）或需要修正的 needs_changes 才返工，达到返工上限时停下让用户决定。返工用 codex_continue 续接原单，再看回执列出的下游任务是否用到了受影响的内容：用到的等原单返工通过后重新核验，没用到的在它的 codex_review notes 写「upstream:原单任务号: 理由」（不必等原单返工结束）。向用户报告完成前，所需核验必须通过并用 codex_review 记录，既有质量和安全要求照常执行。
- 有单在跑时先推进其他获准的独立工作；需要等待时，用 codex_status({job_id: "J1", job_ids: ["J2", "J3"], wait_seconds: 3600}) 等任意一单完成，同时结束的会一起返回，其余继续跑。先处理已返回的报告，再等剩余任务，不零等待轮询或重复派单。有 DSH 后台任务服务时，空闲会话也会收到完成通知；用户叫停后不靠通知自动续跑。
`;
const waitForJob = (jobId) => `先派齐本批获准的独立任务，再留在本轮等结果，例如 codex_status(${JSON.stringify({ job_id: jobId, wait_seconds: 3600 })})；` +
  '本批还有别的单在跑时加上 job_ids 一起等，哪单先结束先返回。先验收已收到的报告，再等尚未完成的单，勿零等待轮询或重派。';
const RERUN_AFTER_CHANGE = { type: 'string', minLength: 1,
  description: '外部条件已经改变时填写具体变化（例如用户修好了虚拟机），允许本次重新运行此前反复失败的步骤。' };
const minutes = seconds => Math.round(seconds / 60);
const EXPECT_BLOCKED = { type: 'array', items: { type: 'integer', minimum: 1 },
  description: '预计在本环境无法完成的验收条目编号（从 1 起）。执行端直接标 blocked 并说明环境原因。' };
const ACCEPTANCE_NEEDS = { type: 'array', items: { type: 'object', additionalProperties: false,
  properties: { index: { type: 'integer', minimum: 1 }, steps: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } },
  required: ['index', 'steps'] }, description: '显式声明验收条目依赖的步骤名称（Verb-Noun 或脚本文件名），派单时提示本目录的近期重复失败。' };
const SCRIPT_EXTENSIONS = new Set('ps1 psm1 psd1 py pyi sh bash zsh fish js mjs cjs ts jsx tsx bat cmd rb pl php lua'.split(' '));
const stepWords = step => (step.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(word => !SCRIPT_EXTENSIONS.has(word));
function predispatchWarnings(args, cwd, parent, repeat) {
  if (repeat?.status !== 'completed') return [];
  const warnings = new Set();
  const report = parent?.report ?? parent?.structured;
  const previous = parent?.predispatch ?? (validReport(report) && report.blockers?.some(blocker => blocker.kind === 'environment')
    ? { acceptance: parent.context?.acceptance, criteria: report.criteria } : undefined);
  if (parent?.cwd && normPath(parent.cwd) === normPath(cwd) && previous && Number.isFinite(parent.finished_at) &&
      Number.isFinite(repeat._changed_at) && repeat._changed_at <= parent.finished_at) {
    args.acceptance.forEach((criterion, i) => {
      if (criterion === previous.acceptance?.[i] && reportRowOf(previous.acceptance, previous.criteria, i + 1)?.status === 'blocked') {
        warnings.add(`第 ${i + 1} 条在本环境上一轮已受阻且之后无改动：要么改验收项，要么先解决环境，要么在派单时用 expect_blocked 标出这一条`);
      }
    });
  }
  for (const { index, steps } of args.acceptance_needs ?? []) {
    for (const word of new Set(steps.flatMap(stepWords))) {
      const hash = createHash('sha1').update(word).digest('hex').slice(0, 8);
      const failure = repeat.standing?.find(entry => entry.words?.includes(hash));
      if (failure) warnings.add(`第 ${index} 条依赖的步骤 ${word} 在本目录近期反复失败（${failure.failures} 次、约 ${minutes(failure.seconds)} 分钟）：先解决环境、改验收项，或用 expect_blocked 标出这一条`);
    }
  }
  return [...warnings];
}
function repeatStandingLine(standing) {
  if (!standing?.length) return '';
  const failures = standing.reduce((sum, step) => sum + step.failures, 0);
  const seconds = standing.reduce((sum, step) => sum + step.seconds, 0);
  return `这个目录有 ${standing.length} 个步骤近期反复失败（共 ${failures} 次、约 ${minutes(seconds)} 分钟），环境问题未解决前，依赖它们的工作会被拦下。`;
}
function repeatBlockLine(blocks) {
  if (!blocks?.length) return '';
  // 整理报告时同一步骤还可能被拦一次，此前的失败只计一份。
  const prior = [...new Map(blocks.map(block => [block.step, block])).values()];
  const failures = prior.reduce((sum, block) => sum + block.prior_failures, 0);
  const seconds = prior.reduce((sum, block) => sum + block.prior_seconds, 0);
  return `runner 拦下了重复运行同一个失败步骤 ${blocks.length} 次（此前已失败 ${failures} 次、约 ${minutes(seconds)} 分钟）；` +
    '依赖它的验收项应记 blocked（environment 或 user_input），不要再派同样依赖它的任务；外部情况已经改变时，下一单带 rerun_after_change 写明改变了什么。';
}
// 核验任务里记抽查结论是否属实的那一条验收的开头；收尾护栏按它找这一行。
const SAMPLE_VERDICT = '每条写明核对的结论、出处、是否属实';
const SERVICE_FAILURE = new Map([
  ['reconnect_timeout', 'Codex 重连超时'], ['router_down', 'Codex 本地路由不可达'],
  ['idle_timeout', 'Codex 执行空闲超时'], ['transient', '模型服务或连接暂时异常'],
  ['timeout', 'Codex 执行达到总超时，runner 不自动重试'],
  ['command_hung','一条命令开着却长时间没有任何输出，runner 判定卡死并结束了这次运行、不自动重试；' +
    '不要原样重派同一条命令，改成自带超时或放到后台，或把依赖它的验收记 blocked'],
  ['sandbox_setup_failed', 'Windows Codex 沙箱初始化失败，命令未启动'],
]);

export function permissionDeniedCause(value) {
  const error = errorText(value.error);
  if (/\b(?:command|run_command|shell|terminal|unsandboxed)\b|终端命令/i.test(error)) {
    return '命令执行被拒绝。仅在本单权限内用只读文件工具核对已有产物';
  }
  if (/\b(?:write_file|edit_file|write to file)\b|写文件/i.test(error)) {
    return value.context?.verification_of ? '只读核验禁止写入文件，结论写入报告'
      : '文件写入被拒绝。只读调查将结论写进报告，确需落盘且已获授权时用 write=true 并声明 scope';
  }
  if (/\b(?:read_file|view_file|list_dir|read|outside (?:the )?workspace)\b|non[-_ ]?workspace|工作区外|读取/i.test(error)) {
    return '文件读取被拒绝。仅核对工作区内可读的文件，依赖外部证据的条目记 blocked';
  }
  return '操作超出本单权限，查看原始错误确认被拒绝的操作';
}

function failureReceipt(value, cause) {
  const attempts = value.attempts ?? value.attempt;
  const files = value.files_changed_total ?? value.files_changed?.length;
  return `${cause}。${attempts == null ? '尝试次数未记录' : `runner 共尝试 ${attempts} 次`}，` +
    (files == null ? '文件改动数未记录。' : `记录的文件改动共 ${files} 个。`) +
    (files > 0 ? '先用 git status 或对比文件确认现状。' : '');
}

// 核验员把原验收条目改写着报、没按核验清单逐条回报时，必验条目对不上任何一行，codex_review 会拒绝；结束时就说清，免得规划端以为插件没关联上。
function unmappedVerificationAdvice(value) {
  const acceptance = value.context?.acceptance;
  const rows = (value.structured ?? value.report)?.criteria;
  if (!Array.isArray(acceptance) || !Array.isArray(rows)) return '';
  const missing = acceptance.flatMap((item, i) => /^原验收第 \d+ 条（必须实测）/.test(item) && !reportRowOf(acceptance, rows, i + 1) ? [i + 1] : []);
  return missing.length ? `\n这份核验报告 ${rows.length} 行、核验清单 ${acceptance.length} 条，没有逐条对应：清单第 ${missing.join('、')} 条（必验）找不到对应行，` +
    `不能作为原任务必验条目的依据。需要时对 ${value.context.verification_of} 再派 codex_verify，focus 写明“criteria 按核验清单逐条回报，条数与清单相同”。` : '';
}

function blockedVerificationAdvice(value) {
  const source = value.context?.verification_of;
  if (!source) return '';
  const groups = new Map(['缺证据', '环境', '需用户', '需改状态'].map(label => [label, []]));
  (value.structured?.criteria ?? value.report?.criteria ?? []).forEach((row, index) => {
    const label = row.status === 'blocked' && /^\[(缺证据|环境|需用户|需改状态)\]/.exec(String(row.evidence).trimStart())?.[1];
    if (label) groups.get(label).push(index + 1);
  });
  const actions = {
    缺证据: `在原线程 codex_continue ${source}，让执行端补采完整原始输出存进证据目录（见执行任务书），再对 ${source} codex_verify。`,
    环境: `稍后对 ${source} 重新 codex_verify，或下一单用 expect_blocked 声明预计受阻项。`,
    需用户: '按现有授权记 accepted_deviations 并写明原因（可用 owner_only 保留开放项），或者问用户。',
    需改状态: '按现有授权记 accepted_deviations 并写明原因（可用 owner_only 保留开放项），或者问用户。',
  };
  return [...groups].filter(([, rows]) => rows.length)
    .map(([label, rows]) => `\n[${label}] 第 ${rows.join('、')} 条：${actions[label]}`).join('');
}

const PRODUCTS_VERIFY_NUDGE = '任务结束后只做机械核对：产物在不在、结论有没有带出处、数字对不对得上；内容是否属实用 codex_verify 交给独立 Codex 核验。';
function stripProductsVerifyNudge(text) {
  if (typeof text !== 'string' || !text.includes(PRODUCTS_VERIFY_NUDGE)) return text;
  return text.split('\n').filter(line => line.trim() !== PRODUCTS_VERIFY_NUDGE).join('\n');
}

export function plannerFallbackNotice(decision) {
  if (!decision || decision.action === 'skip') return '';
  const { action, reason, parent_job_id, child_job_id } = decision;
  const hint = {
    observe: '只计入观察统计。',
    assess: '等待独立裁决，保留拒答范围和原因。',
    review: '先复查原槽、已有产物和证据，保留交付缺口。',
    wait: '等待输入、约束或环境发生变化。',
    inspect: '由当前 DeepSeek 调用 codex_planner_fallback(action="inspect") 核对可补交文件。',
  }[action];
  return `Gemini 父单 ${parent_job_id}${child_job_id ? `，DeepSeek 补交单 ${child_job_id}` : ''}（${reason}）。${hint ?? ''}`;
}

// resumed：这次是否带了 resume；codex_status 不知道时传 undefined，按 runner 有没有给 thread_id 判断
// readOnly：这次是不是只读任务；host_access=true、write=false 的任务沙箱是 danger-full-access，只能由调用方告知
export function nextStep(value, acceptance, resumed, options) {
  const step = receiptStep(value, acceptance, resumed, options);
  if (value.status === 'failed' && value.task_options?.has_secrets && jobEngine(value) === 'codex' &&
      value.error_kind !== 'model_refused') {
    return step + '\n带凭据的任务不自动转交 Gemini。如需再派单或续接，先重新指定 secret_refs。';
  }
  return step;
}

function receiptStep(value, acceptance, resumed, { readOnly = value.context?.write === false || value.sandbox === 'read-only', plannerAnswers = false, plannerReads = 'open', ownerDecisions, lockEngine = false, verifyPaused = false, plannerFallback } = {}) {
  const resolution = value.verification?.planner_resolution;
  if (resolution && value.verification_status === 'accepted_deviations') {
    return ['delivered', 'direct_delivered'].includes(resolution.outcome)
      ? value.verification.notes : `请向用户如实汇报：${value.verification.notes}`;
  }
  const blocking = blockingState(value);
  if (blocking.next_action === 'done' && reportOnly(value)) {
    return `${PAUSED_REVIEW}。已按执行报告结案，完整依据可用 codex_output artifact=review 重读。` +
      (emptyResult(value) ? '结果为空，须如实说明缺少的内容。' : '');
  }
  if (blocking.next_action === 'done') return `独立核验已记录（${value.verification_status}）。本轮已关闭；完整依据可用 codex_output artifact=review 重读。` +
    (emptyResult(value) ? `注意：这一单交付的是空结果（报告：「${String(emptyResult(value)).slice(0, 80)}」），核验确认的是空结果属实，不是取到了内容。` +
      '向用户汇报写“核验通过但结果为空”，并说明缺了什么，不要说成验收全部通过。'
      : emptyState(value)?.unclear ? `注意：报告概述里既有取到 0 的说法又有其他计数（「${emptyState(value).unclear.slice(0, 80)}」），插件判断不了这一单是不是空结果；` +
        '向用户汇报前先核对产物里实际取到的条数。' : '');
  if (jobEngine(value) === 'planner') {
    const relation = `DeepSeek 补交单 ${value.job_id}，原单 ${value.context?.routing?.planner_parent_job_id}。`;
    if (value.status === 'running') return relation + waitForJob(value.job_id);
    if (value.status !== 'completed' || value.worktree_commit_error || value.needs_manual_review) {
      return relation + '补交未完成，保留现场，转人工复核。';
    }
    return relation + (verifyPaused
      ? `核验已暂停，按执行报告用 codex_review 逐项复核子单（将按 report_accepted 结案并标注${PAUSED_REVIEW}）。`
      : '核对该提交的独立 Astra 核验结果，再逐项复核子单。') +
      (value.context?.routing?.planner_reason === 'model_refused' && plannerFallback === 'guarded' ? '复核通过后原拒答自动结案。' : '');
  }
  if (value.error_kind === 'model_refused' && value.refusal_scope) {
    const canFallback = plannerFallback === 'guarded' && value.context?.routing?.planner_authorized !== undefined;
    return failureReceipt(value, `${REFUSAL_LABELS[value.refusal_scope] ?? '模型拒绝'}，未验收`) +
      (value.refusal_scope === 'partial' ? '保留已完成部分和原始逐项结果，另行核对可交付内容。'
        : value.refusal_scope === 'filtered' && !canFallback ? FILTERED_REFUSAL_GUIDANCE : '') +
      (canFallback
        ? (value.refusal_scope === 'filtered'
          ? '本单输出流触发安全过滤，可按补交通知由当前 DeepSeek 补交；若无法补交再向用户如实汇报交付缺口。'
          : '按补交通知处理，向用户如实汇报交付缺口。')
        : '不要原样重派或自动续接。偏差结案须由原会话用户本人确认。');
  }
  const verificationTreeChanged = value.error_kind === 'verification_tree_changed' ||
    value.verification_integrity === 'verification_tree_changed';
  if (verifyPaused && value.context?.verification_of && (value.status === 'failed' || verificationTreeChanged ||
      (value.status === 'completed' && ['invalid', 'missing'].includes(value.report_status)))) {
    const issue = verificationTreeChanged
      ? '核验期间工作树有变化，先确认改动归属，勿使用本轮结论' : `核验未取得有效依据（${value.error_kind ?? value.report_status}）`;
    return `${issue}。${VERIFY_PAUSED}。对原任务 ${value.context.verification_of} 核对执行报告，缺少依据时保留缺口并记 needs_changes。`;
  }
  const providerRetry = (jobEngine(value) === 'gemini' ? value.conversation_id : value.thread_id) &&
    validReport(Object.hasOwn(value, 'report') ? value.report : value.structured) &&
    value.report_status !== 'invalid' && value.verification_status !== 'invalid'
    ? `用 codex_continue ${value.job_id ?? ''} 续接，只补缺项。`
    : '先核对已有产物，保留原任务书、验收标准、cwd、scope 和原授权，用 codex_run 重新派单' +
      `（builds_on: ${JSON.stringify(value.job_id ? [value.job_id] : [])}），只补缺项，不传 resume。`;
  if ((value.status === 'running' && ['retry_wait', 'waiting_proxy'].includes(value.phase)) ||
      (value.status === 'failed' && ((value.error_kind === 'provider_permanent' &&
        (value.provider_not_started === true || value.retry_after_ms != null || value.recovery_at)) || value.lease_code ||
        (value.error_kind === 'transient' && (value.provider_not_started || value.retry_after_ms != null || value.recovery_at))))) {
    const engine = jobEngine(value);
    const label = executorName(value);
    const model = value.task_options?.model ?? value.context?.routing?.model ?? value.context?.model;
    const target = value.context?.verification_of;
    const waiting = value.status === 'running';
    const recoveryDate = typeof value.recovery_at === 'number' ? new Date(value.recovery_at) : null;
    const recovery = recoveryDate ? (Number.isNaN(recoveryDate.getTime()) ? null : recoveryDate.toISOString()) : value.recovery_at;
    const receipt = `${label}${model ? `（模型 ${model}）` : ''}${waiting ? ` 任务 ${value.job_id} 正在等待重试` : ' 提供方无法执行'}：` +
      `${errorText(value.error ?? value.last_error_kind ?? '请核对账号、模型和额度').slice(0, 300)}。` +
      (value.lease_code ? `租约代码：${value.lease_code}。` : '') +
      (value.lease_reason != null ? `租约详情：${JSON.stringify(value.lease_reason)}。` : '') +
      (value.provider_not_started ? '提供方尚未启动。' : '') +
      (Number.isFinite(value.retry_after_ms) ? `重试等待：${value.retry_after_ms} 毫秒。` : '') +
      (recovery ? `预计恢复时间：${recovery}。` : '恢复时间未知。') +
      (value.lease_code === 'no_account' ? '恢复时间前不要再按同引擎、同模型、同原因派单；' +
        (recovery ? '到时先确认账号恢复可用。' : '等待条件改变或账号恢复并确认可用后再派单。') : '');
    if (waiting) return receipt + waitForJob(value.job_id);
    const retry = target ? `再对原任务 ${target} 重新 codex_verify。`
      : providerRetry;
    // 锁定引擎时改传 engine 不生效；缺少会话或有效报告时只能重新派单。
    if (lockEngine) return receipt + `执行端已锁定为 ${label}，改传 engine 不会生效。` +
      '故障解除前不要再派新任务：先向用户说明原因，恢复后' + retry;
    if (value.error_kind === 'provider_permanent') {
      const fallback = engine === 'gemini' ? 'codex' : 'gemini';
      return receipt + `若 ${fallback === 'gemini' ? 'Gemini' : 'Codex'} 可用，` +
        (target ? `用 codex_verify 对 ${target} 显式传 engine: "${fallback}" 重新核验。`
          : `先核对已有产物，再按原授权用 codex_run 显式传 engine: "${fallback}" 重新派单，只补缺项。`);
    }
    return receipt + '先确认故障解除并核对已有产物，恢复后' + retry;
  }
  if (value.error_kind === 'provider_permanent') {
    const target = value.context?.verification_of;
    // 执行端锁定 Gemini 时改传 engine 不生效，照旧建议换 Codex 只会让规划端接着派注定失败的 Gemini 任务。
    if (lockEngine) return `Gemini 提供方无法执行：${errorText(value.error ?? '请核对账号、模型和额度').slice(0, 300)}。` +
      '执行端已锁定为 Gemini，改传 engine 不会生效。额度或账号恢复前不要再派新任务：先向用户说明原因，' +
      (target ? `恢复后再对原任务 ${target} 重新 codex_verify。` : `恢复后${providerRetry}`);
    return `Gemini 提供方无法执行：${errorText(value.error ?? '请核对账号、模型和额度').slice(0, 300)}。` +
      (target ? `用 codex_verify 对 ${target} 显式传 engine: "codex" 重新核验。`
        : '先核对已有产物，再按原授权用 codex_run 显式传 engine: "codex" 重新派单，只补缺项。');
  }
  if (jobEngine(value) === 'gemini' && value.error_kind === 'bad_arguments') {
    const error = errorText(value.error ?? '请核对 agy 参数和任务权限').slice(0, 300);
    return `Gemini 启动参数无效：${error}。` + (/local Windows drive path/.test(error)
      ? '该目录不在 Windows 盘符下，Windows 上的 agy 进不去；改用 engine: "codex" 重新派单或核验。' : '');
  }
  if (value.error_kind === 'executor_lost') {
    const resume = value.thread_id ? `，或用 codex_continue ${value.job_id} 在原线程续接（fresh=false）` : '';
    return `任务 ${value.job_id} 的执行环境中断（${value.lost_reason}：WSL 重启或执行进程退出），没有生成报告。` +
      `先核对已有产物（codex_output artifact=diff/events），再按原任务重新派单${resume}；不要当作失败结论处理。`;
  }
  if (verificationTreeChanged) {
    const names = Array.isArray(value.verification_changed_paths) ? value.verification_changed_paths : [];
    if (value.cleanup_pending) {
      return '核验期间工作树有变化，勿使用本轮核验结论。' + (names.length ? '变化的文件：' + names.join('、') + '。' : '') +
        '进程清理尚未确认，先用 codex_status 核对任务状态。';
    }
    const total = Number.isInteger(value.verification_changed_total) ? value.verification_changed_total : undefined;
    const target = value.context?.verification_of ? `对原任务 ${value.context.verification_of} ` : '';
    return '主机核验期间受核验范围的 Git 状态、索引或文件内容发生变化，核验失败，勿使用本轮核验结论。' + (names.length
      ? `变化的文件（相对仓库根目录）：${names.join('、')}${total > names.length ? ` 等 ${total} 个` : ''}。` +
        `若只是检查自己生成的缓存、日志或构建产物，${target}重新派 codex_verify 即可；若是代码改动，先等改动来源（同目录的写任务）结束再核验。`
      : total === 0 ? '没有可列出的文件内容变化，变的是 Git 的 HEAD、暂存区或被删除的文件（期间有人提交、暂存或删除了文件）；确认改动来源后再核验。'
        : '请核对仓库改动来源和现状。');
  }
  const findings = verificationFindings(value);
  if (value.status === 'completed' && value.context?.verification_of && !['invalid', 'missing'].includes(value.report_status)) return `对原任务 ${value.context.verification_of} 的独立核验已结束。` +
    (findings?.graded ? `${findings.verdict}。` : '') +
    (findings?.minor.length && !findings.substantive.length && !findings.blocked
      ? '按通过结案，把小问题记入回执，不要返工。' : '') +
    (value.verification_integrity === 'concurrent_changes' ? (Array.isArray(value.verification_changed_paths) && value.verification_changed_paths.length
      ? `核验期间 ${value.verification_changed_paths.join('、')}${value.verification_changed_total > value.verification_changed_paths.length ? ` 等 ${value.verification_changed_total} 个文件` : ''}` +
        '有变化；它们核验前就已改动，也不是原任务的产物，只是被追加了内容' +
        (value.verification_append_check === 'size' ? '（项目里改动的文件太多，这次只核对了文件变大，没有逐字核对原有内容）' : '') +
        '，按其他进程（如常驻程序写日志）处理，核验结论照常可用；若验收依赖这些文件，请核对对应证据。'
      : '检测到范围外或与其他任务重叠的仓库变化，请核对验收证据。')
      : value.verification_integrity === 'unavailable' ? 'Git 状态完整性比对不可用（例如非 Git 目录或查询超时）。' : '') +
    (value.verification_unchecked_files > 0 ? `有 ${value.verification_unchecked_files} 个文件的内容未比对，请核对对应验收证据。` : '') +
    `先机械核对抽查条数、出处与证据是否齐全，再按原任务验收标准用 codex_review 记录原任务 ${value.context.verification_of}（核验任务本身不复核、不再核验）；发现不属实或无法确认的结论时记录差距，不把核验结束当作全部通过。` + blockedVerificationAdvice(value) + unmappedVerificationAdvice(value);
  const noProduct = ['completed', 'failed'].includes(value.status) && withoutVerificationProduct(value) &&
    (value.report ?? value.structured)?.criteria?.some(c => c.status === 'blocked');
  const productNotice = noProduct ? (verifyPaused ? '本单无可核验产出，保留缺口。\n' : '本单无可核验产出，不要 codex_verify，也不要 verify_previous。\n') : '';
  if (!verifyPaused && plannerReads === 'products' && !noProduct) return receiptStep(value, acceptance, resumed, { readOnly, plannerAnswers, ownerDecisions })
    .replace('用只读检查逐条核验', '先对产物做机械核对，逐条检查')
    .replace('先用 git status 或对比文件确认现状', '先用 git status 核对文件列表，内容核对交给 codex_verify')
    .replace('再用 git status 或对比文件核对已有产物', '再用 git status 核对产物列表，内容核对交给 codex_verify') +
    `\n${PRODUCTS_VERIFY_NUDGE}`;
  acceptance ??= value.acceptance ?? value.context?.acceptance;
  const recordReview = verifyPaused ? `${VERIFY_PAUSED}。按执行报告逐条用 codex_review 记录验收结果和缺口。` : plannerAnswers
    ? RECORD_REVIEW.replace('用户明确接受已列出的偏差时', '已列出的偏差符合用户原始目标和已有事实时') + PLANNER_ANSWERS : RECORD_REVIEW;
  if (!value.job_id && unknownState(value)) {
    return productNotice + '这次未取得任务编号，无法确认 Codex 是否已经启动。先用 codex_jobs 按相同任务目录和原任务核对近期记录，找回 job_id 后再查状态，不要直接重派。';
  }
  if (value.job_id && unknownState(value)) {
    return productNotice + `当前未取得可信状态或报告，Codex 任务 ${value.job_id} 可能仍在运行。` +
      `用 codex_jobs 核对正确 job_id；先用 codex_status 查询，不要直接重派。`;
  }
  if (value.status === 'failed' && value.error_kind === 'repeated_failure') {
    return productNotice + failureReceipt(value, 'runner 拦下了重复失败的步骤（repeated_failure，不自动重试）') +
      '不要原样重派。可用 codex_review 验收已有结果，把依赖项记为 blocked（environment 或 user_input）。' +
      '需要继续时先修复环境，外部条件改变后在下一单用 rerun_after_change 写明变化。';
  }
  if (value.status === 'running') {
    if (value.phase === 'engine_wait') return `任务 ${value.job_id} 正在排队等 Gemini ${value.last_error_kind === 'no_account' ? '可用账号（号池暂时无可选账号）' : '名额（同时运行的 Gemini 任务已满）'}，尚未启动。${waitForJob(value.job_id)}不要重复派活。`;
    if (value.phase === 'lock_wait') {
      const upstream = value.context?.routing?.speculative_on ?? value.context?.speculative_on;
      const hint = Array.isArray(upstream) && upstream.length ? `本单依赖尚未验收的上游 ${upstream.join('、')}，避免继续派入相同写入范围。` : '';
      return `任务 ${value.job_id} 正在等待写锁（写入范围与在跑的写任务重叠），尚未启动 ${jobEngine(value) === 'gemini' ? 'Gemini' : 'Codex'}。${hint}${waitForJob(value.job_id)}需要退出队列时用 codex_cancel，只取消本任务，不要重复派活。`;
    }
    if (value.phase === 'codex_reconnecting') return `任务 ${value.job_id} 正在重连模型服务。${waitForJob(value.job_id)}不要重复派活。`;
    return `任务 ${value.job_id} 仍在执行。${waitForJob(value.job_id)}不要自己动手补做。`;
  }
  // 取消会保留恢复信息，但不会重建中断前的改动清单。
  if (value.status === 'cancelled') {
    if (value.phase === 'lock_wait') return `已取消排队，尚未启动 ${jobEngine(value) === 'gemini' ? 'Gemini' : 'Codex'}；没有取消持锁任务。不要自行恢复或重派。`;
    if (value.phase === 'engine_wait') return '已取消排队，Gemini 尚未启动；没有取消其他任务。不要自行恢复或重派。';
    return 'Codex 任务已取消（用户停止、会话归档或调用中止）：不要自行续跑或重派，先问用户。' +
      '如果这是可写任务，取消前可能已改了部分文件且没有改动清单，核验前先用 git status 或对比文件确认现状。';
  }
  const report = value.report ?? {};
  const original = sameCriteria(report, acceptance);
  const list = !original && Array.isArray(acceptance) ? acceptance.map((a, i) => `${i + 1}. ${a}`).join('\n') : '';
  const reportIssue = value.error_kind === 'incomplete' ||
      (value.status === 'completed' && value.context?.verification_of && value.report_status === 'missing') ? '缺少任务完成报告（incomplete）'
    : value.error_kind === 'schema_invalid' || (value.status === 'completed' && value.report_status === 'invalid') ? '报告格式不合格（schema_invalid）' : '';
  if (reportIssue && value.context?.verification_of) return failureReceipt(value, reportIssue) +
    '缺内容时用 codex_output（artifact=report）补读核验原文。' +
    `仍缺有效依据时，对原任务 ${value.context.verification_of} 调用 codex_verify；核验任务本身不复核、不再核验。`;
  if (reportIssue) return productNotice + failureReceipt(value, reportIssue) +
    '工作可能已做。缺内容时用 codex_output（artifact=report）补读，' +
    (noProduct || verifyPaused ? '' : '再用 codex_verify 按原验收标准核验已有产物，') + '不要原样重派。' +
    recordReview + (list ? `\n原验收标准：\n${list}` : '');
  if (value.status === 'completed' && value.manual_review_reason === 'unexpected_changes' && Array.isArray(value.unexpected_changes)) {
    const count = value.unexpected_changes_total ?? value.unexpected_changes.length;
    return productNotice + `任务 ${value.job_id ?? ''} 检测到超出交付范围的改动（unexpected_changes，${count} 个文件），未自动提交。请保留分支和工作区，人工复核交付范围。`;
  }
  if (value.status === 'completed' && (value.needs_manual_review || (Array.isArray(value.unexpected_deletions) && value.unexpected_deletions.length > 0))) {
    if (value.manual_review_reason && value.manual_review_reason !== 'unexpected_deletions') {
      return productNotice + `任务 ${value.job_id ?? ''} 需要人工复核：${value.worktree_commit_error || value.manual_review_reason}。请保留分支和工作区，确认交付范围后再处理。`;
    }
    const delList = Array.isArray(value.unexpected_deletions) && value.unexpected_deletions.length
      ? value.unexpected_deletions.slice(0, 3).join('、') + (value.unexpected_deletions.length > 3 ? ` 等 ${value.unexpected_deletions.length} 个文件` : '')
      : '（见 git status）';
    return productNotice + `任务 ${value.job_id ?? ''} 检测到超出范围的被跟踪文件删除（${delList}），runner 已拒绝自动提交并标记为需要人工复核。` +
      '请先向用户确认这些删除是否符合预期、或恢复误删文件后再提交并合并，切勿盲目自动提交或合并。';
  }
  if (value.status === 'completed' || blocking.blockers.length || [...CLOSED, 'needs_changes', 'invalid'].includes(value.verification_status)) {
    if (blocking.next_action === 'ask_user') {
      const environment = blocking.blockers.some((b) => b.kind === 'environment');
      const guidance = ownerDecisions === 'planner'
        ? '按所有者的常设授权，依据当前目标选方案，用 codex_continue 提交 answers（包含选定方案、理由及放弃的方案）或 resolution。' +
          '不可逆数据变更、对外动作、花钱、账号凭据及扩大安全边界留给所有者。' +
          (environment ? '同时用 resolution 说明环境条件已满足的证据。' : '') + '\n'
        : plannerAnswers
        ? PLANNER_ANSWERS + (environment
          ? '同时核实报告里的环境解除条件；答案齐全且条件已满足后，用 codex_continue 同时提交 answers 和 resolution，resolution 写明条件已满足的具体证据。条件未齐备时先不要续接；不要重复派活：\n'
          : '用 codex_continue 提交 answers；不要重复派活：\n')
        : environment
        ? '先向用户提出以下具体问题，同时核实报告里的环境解除条件。取得回答且条件已满足后，用 codex_continue 同时提交 answers 和 resolution，resolution 写明条件已满足的具体证据。条件未齐备时先不要续接；不要重复派活或替用户决定：\n'
        : '先向用户提出以下具体问题，取得回答后用 codex_continue 提交 answers；不要重复派活或替用户决定：\n';
      return productNotice + guidance + blocking.questions.map((q) => `${q.id}: ${q.question}`).join('\n');
    }
    if (blocking.next_action === 'wait_condition') return productNotice + '当前受环境条件阻塞。先说明 blockers 中的解除条件；条件改变并取得证据后，用 codex_continue 的 resolution 说明事实再续跑，不要原样重试。';
    if (blocking.next_action === 'inspect_report') {
      const complete = value.status === 'completed' && original && validReport(report) && !value.truncated &&
        !report.criteria.some(row => row.evidence.length > EVIDENCE_LIMIT);
      return productNotice + '报告或任务状态仍需核对。' + (complete
        ? '按本回执的完整报告与实际产物逐条核对。' : '先读完整报告和实际状态，按原验收标准逐条核对。') +
        '对照原任务范围区分真实缺口与已说明的验证边界；边界说明本身不自动增加补做要求。确有遗留问题时，再查清需要用户回答、环境变化还是实现修正；不能把未知原因当实现问题重复派活。\n' +
        recordReview +
        (value.out_of_scope?.length ? `\n范围外改动待核实：${value.out_of_scope.join('、')}。快照也可能包含其他进程写的文件，先核实归属，不能仅凭快照认定 Codex 越界。` : '') +
        (list ? `\n原验收标准：\n${list}` : '');
    }
    if (blocking.next_action === 'resume_fix') return productNotice + '已有明确实现差距。用 codex_continue 续接原任务，它会保留原目录、验收、write、scope 和主机权限；不得借修正扩大授权。';
  }
  if (value.status !== 'completed') {
    if (value.error_kind === 'model_refused') {
      return productNotice + failureReceipt(value, '执行模型拒绝了这单（model_refused，终态）') +
        (plannerFallback === 'guarded' && value.context?.routing?.planner_authorized !== undefined
          ? '按补交通知处理，向用户如实汇报交付缺口。'
          : '不要原样重派或自动续接。可回看任务书有无与目标无关的内容、有无显式目的交代（M1 已自动拦这类），或是否将高敏输出/脚本正文带入上下文（此类须补加「只留证、不转述」、远端脚本改走 cp -p / scp / curl -o 流外投递并拆离独立只读评审单）。向用户说明影响，由用户决定下一步，偏差结案须由原会话用户本人确认。');
    }
    if (value.error_kind === 'upstream_rejected') {
      return productNotice + failureReceipt(value, '模型服务拒收请求（upstream_rejected，runner 不自动重试）') +
        '先查明拒收原因并核对完成情况，确认有缺项再按原授权补做。不要用 resume 续这条线程或原样重派。';
    }
    if (value.error_kind === 'lock_timeout') {
      if (value.lease_code === 'no_account') {
        return productNotice + failureReceipt(value, '排队等待可用 Gemini 账号超时，尚未启动 Gemini') +
          '请先推进其他获准工作，待账号冷却或额度恢复后再派单；不要立刻原样重派。';
      }
      return productNotice + failureReceipt(value, `等待写锁超时，尚未启动 ${jobEngine(value) === 'gemini' ? 'Gemini' : 'Codex'}`) +
        '先用 codex_jobs 查询同目录正在运行的任务，再决定等待还是用 codex_cancel 取消持锁任务；不要直接重派。';
    }
    // 只读任务用 --ephemeral 运行；只有它续跑的持久线程还能续。
    const thread = (value.sandbox !== 'read-only' || resumed !== false) && value.thread_id;
    const resume = value.conversation_id ? '沿用原授权，用 codex_continue(job_id) 续接，只补缺项。'
      : thread ? '沿用原授权，用 codex_run 的 resume 填原 thread_id，传 fresh=false 续接，只补缺项。' : '按原授权补做缺项。';
    if (value.error_kind === 'worker_died') {
      const check = readOnly ? '先按原验收核对已有产物。'
        : '退出前可能已改了部分文件。先用 codex_output（artifact=context）取回原验收标准，再用 git status 或对比文件核对已有产物。';
      return productNotice + failureReceipt(value, '执行进程已中断（worker_died）') + check +
        (value.residual_codex_pid ? '先确认残留的 Codex 进程已结束，再决定下一步。' : `确认有缺项后，${resume}`);
    }
    const cause = value.error_kind === 'permission_denied' ? permissionDeniedCause(value)
      : SERVICE_FAILURE.get(value.error_kind) ?? `Codex 任务失败（${value.error_kind ?? '原因未记录'}）`;
    if (value.retryable) return productNotice + failureReceipt(value, cause) +
      `先确认故障解除并核对已有产物。确认有缺项后，${resume}不要原样重派。`;
    return productNotice + failureReceipt(value, cause) +
      '先用大白话说明哪一步没做成和实际影响，必要时附原始错误。核对已完成项后再决定下一步，不要原样重派。' +
      (value.error_kind === 'timeout'
        ? '先核对已有产物，把剩余工作拆成可独立验收的小批次，在任务正文里写明每批的数量或时间预算；长命令自带超时并预留收尾时间。报告有效且满足续接条件时用 codex_continue；报告缺失时，核实已有产物后只为当前这一小批新建任务。'
        : '');
  }
  const alerts = [
    report.deviations?.length ? `Codex 自报偏离计划：${report.deviations.join('；')}` : '',
    value.out_of_scope?.length ? `改动超出 scope：${value.out_of_scope.join('、')}。这份清单来自目录快照，可能含同时段其他进程写的文件（如定期日志）；` +
      '不在 Codex 自报 files_changed 里、明显来自其他进程的，只需一句说明，不算 Codex 越界，也不用请用户决定；其余的先核实是否应保留；' +
      '总是由其他进程写的文件，可以请用户写进插件配置 ignoreChanges，以后不再列出' : '',
  ].filter(Boolean);
  const where = original ? '上面逐条汇报里的验收标准' : list ? '下面的验收标准' : '验收标准';
  return productNotice + (alerts.length ? `${alerts.join('\n')}\n${plannerAnswers ? PLANNER_ANSWERS : '偏离或冲突需要用户取舍的，先向用户说明，不要替用户选。'}\n` : '') +
    (verifyPaused ? '' : `Codex 的答复不是完成证据。用只读检查逐条核验${where}，给出每条的证据；`) +
    recordReview +
    `有差距时先记录 needs_changes，再用 codex_continue 在原权限内修正。${list ? `\n${list}` : ''}`;
}

const reportOnly = value => value.verification_status === 'report_accepted' || value.verification?.notes?.includes(PAUSED_REVIEW);
function reviewRecord(value, receipt = false) {
  if (!value?.verification_status) return '';
  const paused = reportOnly(value);
  const label = paused ? '按执行报告验收（核验已暂停）' : '独立核验';
  const reviewer = value.verification?.reviewer;
  const by = reviewer && `${paused ? '记录人' : '核验人'}：${reviewer}`;
  return `${receipt ? '已记录' : ''}${label}：${value.verification_status}` +
    (by ? (receipt ? `（${by}）` : `；${by}`) : '');
}
const MARK = { met: '✓', not_met: '✗', blocked: '⛔' };
const REFUSAL_LABELS = { full: '整体拒绝', partial: '部分拒绝', filtered: '无末答（请求被过滤）' };
const FILTERED_REFUSAL_GUIDANCE = '本单输出流触发安全过滤，换同义词或改编码重派无效；请检查任务书是否要求把输出正文、脚本源码或参数字面量带进上下文，补加「只留证、不转述」直接重定向落盘，远端或高敏脚本改走 cp -p / scp / curl -o 流外投递，静态高敏内容评审拆为独立只读单或改交 Codex 引擎。';
// 每条证据最多显示的字数：Codex 的答复本来就不是完成证据，全文留在 runner 任务目录的 last_message.txt
const EVIDENCE_LIMIT = 800;

// 空结果（11-30 4148c8e6：取得正文 0 篇、评论 0 条的单核验通过，被规划端汇报成“所有验收条目都通过”）。
// 报告的 items_obtained（report.v2 新字段，执行端自报取到的条数）是整数时只看它：0 为空；null 或缺这个字段按措辞判断。
// 没有这个字段的旧报告按分句判断：有一句说取到 0（或未取得、结果为空），其余分句都没有内容计数才算空；
// 另有分句带正数计数（“帖子 50 条”“沿用已有 3 个文件”）时判断不了，不标空，回执提示规划端核对（PR #141 两轮审查的误判句）。
// “访问 3 个页面”“尝试 2 个账号”“写入 1 个空文件”这类计数不算取到内容。
const EMPTY_CLAUSE = /空结果|零记录|结果为空|(?:取得|采到|拿到|获取|读到|共)(?:(?!失败|去重|缺失|重复|错误|异常)[^\d]){0,12}?(?<![\d.])(?:0|零)\s*(?:(?:条|篇|个|帖|项)(?!失败|不属实|缺失|重复|错误|异常|无法)|$)|未(?:能)?(?:取得|采到|拿到|获取)[^\d]{0,10}(?:正文|评论|帖子|数据|内容|记录|结果)/;
const COUNT_CLAUSE = /[1-9]\d*\s*(?:条|篇|个|帖|项)/;
const NOT_CONTENT = /访问|尝试|搜索|检索|请求|关键词|页面|账号|空文件|失败|缺失|去重|重复|错误|异常|不属实|无法确认/;
export function emptyState(value) {
  // A continuation that got 0 stays "结果为空": a parent id doesn't prove earlier rounds had content (PR #144 review).
  return reportedEmpty(value?.structured ?? value?.report);
}
function reportedEmpty(report) {
  // null 也可能是采集单填错了，退回按措辞判断（PR #144 审查建议）。
  if (Number.isInteger(report?.items_obtained)) return report.items_obtained === 0 ? { empty: 'items_obtained: 0' } : undefined;
  if (typeof report?.summary !== 'string') return;
  const clauses = report.summary.split(/[。；;，,、\n]+/).map(c => c.trim()).filter(Boolean);
  const content = (c) => COUNT_CLAUSE.test(c) && !NOT_CONTENT.test(c);
  // 同一句里带内容计数的（“未能取得正文的 3 篇已单独标注”）是部分缺失，不算这一句为空。
  const empty = clauses.map(c => !content(c) && c.match(EMPTY_CLAUSE)?.[0]).find(Boolean);
  if (!empty) return;
  const counted = clauses.find(content);
  return counted ? { unclear: `${empty}…${counted}` } : { empty };
}
export const emptyResult = (value) => emptyState(value)?.empty;
// 同一完成任务已完成几次独立核验（自动核验也算）后，不再接受手动 codex_verify。
const VERIFY_LIMIT = 3;
const READBACK_TASK = /(?:原样|逐字|全文|原文|正文|内容要点)[^。\n]{0,20}(?:贴|带回|搬|打印|交回|回报)|(?:贴|带回|搬运|交回)[^。\n]{0,12}(?:正文|全文|原文|内容)/;
// 任务书里有读回以外的动作（对照、翻译、汇总……）就不是读回单。
const BEYOND_READBACK = /对照|比对|核对|核实|翻译|改写|重写|汇总|总结|统计|分析|整理|转换|生成|修改|修正|补采|补充|计算|筛选|去重|校对|检查|评估/;
// 动作词只算交给执行端做的：说明规划端自己要做什么（“我要检查一下”“供我汇总时使用”）或禁止做的（“不要总结”）分句不算（PR #141 第二轮审查建议）。
const NOT_EXECUTOR_ACTION = /供我|我要|我来|我会|我自己|我再|不要|不用|不必|无需|勿|别/;
const beyondReadback = (task) => task.split(/[。；;，,\n]+/).some(clause => !NOT_EXECUTOR_ACTION.test(clause) && BEYOND_READBACK.test(clause));
const TASK_PATH = /(?:[A-Za-z]:[\\/]|\/)?[\w.-]+(?:[\\/][\w.-]+)+\.[A-Za-z0-9]+/g;
// 续接链（从父单到根，新的在前）上各单写过的产物，在链上最晚结束的写单之后有没有被改过（别的写单、脚本都算）。
// 每条路径按最近一次改动核对；任何一单清单不全、来源不是快照，或合起来一个产物都没有、文件读不到时判断不了，按改过处理。
// 只核对最近写过文件的那一单不够：G1 写 summary.md、G2 返工只改 b.md 时，summary.md 被改也看不出来（PR #144 审查）。
// 时间取 max(mtime, ctime)：cp -p、shutil.copy2、robocopy 会把 mtime 改回旧值，但改时间本身会更新 ctime（ext4 和 NTFS 实测都会）。
// shortcut: 不维护 ctime 的文件系统（如 FAT、部分网络盘）上保留时间戳的覆盖仍看不出来；要可靠得比对内容哈希。
function productsUntouchedSince(chain) {
  const products = new Map();
  for (const job of chain) {
    const files = job.files_changed;
    if (!Array.isArray(files) || (job.files_changed_total ?? files.length) !== files.length || typeof job.finished_at !== 'number' ||
        typeof job.cwd !== 'string' || !String(job.files_changed_source ?? '').includes('snapshot')) return false;
    const cwd = process.platform === 'win32' ? job.cwd.replace(/^\/mnt\/([a-z])(?=\/|$)/i, (_m, d) => `${d}:`) : job.cwd;
    for (const { path: file, change } of files) {
      if (typeof file !== 'string') return false;
      const full = path.resolve(cwd, file);
      if (!products.has(full)) products.set(full, change);
    }
  }
  // 只取写过文件的单的结束时间：0 文件续接的核验是沿用来的，不能为它结束前的改动作保。
  const since = Math.max(...chain.filter(job => job.files_changed.length).map(job => job.finished_at));
  return products.size > 0 && [...products].every(([file, change]) => {
    const info = rawLstatSync(file, { throwIfNoEntry: false });
    return change === 'deleted' ? !info : info?.isFile() && Math.max(info.mtimeMs, info.ctimeMs) / 1000 <= since;
  });
}
// 0 文件只在来自快照、且没有改动挪给并行写单时可信：只有补丁事件时，shell 或脚本覆盖的产物不计数（PR #141 审查）。
const changedNothing = (job) => job.files_changed_total === 0 && !job.files_changed?.length && !job.write_paths?.length &&
  String(job.files_changed_source ?? '').includes('snapshot') && !job.files_changed_elsewhere_total && !job.files_changed_elsewhere?.length;
// 核验上限：原任务结束后完成的核验满 VERIFY_LIMIT 次后不再派；有条目受阻（环境原因等）的不计入，环境恢复后还能再核验。
// 但受阻的也计入总数上限 VERIFY_TOTAL_LIMIT，免得核验端每次都受阻时规划端换 focus 无限重派（PR #141 第二轮审查：8 次受阻后第 9 次仍派出）。
// 选总数上限而不是“只豁免第一次受阻”：环境恢复往往要试一两次，第一次恢复后再受阻仍有余地。
const VERIFY_TOTAL_LIMIT = 5;
const completedVerification = (job, source) => job.context?.verification_of === source.job_id && job.execution_status === 'completed' &&
  job.finished_at > (source.finished_at ?? 0);
// 达到上限时返回计入的核验单，否则 undefined。
function verifyLimitReached(jobs, source) {
  const done = jobs.filter(job => completedVerification(job, source));
  const counted = done.filter(job => !(job.criteria_counts?.blocked > 0));
  return counted.length >= VERIFY_LIMIT ? counted : done.length >= VERIFY_TOTAL_LIMIT ? done : undefined;
}
function continuationError(message) {
  return new Error(`续接未启动：${message}\ncontinuation_ready=false`);
}

// 一行摘要，任务表的 detail 和结果第一行都以它开头，如 completed · 12 met / 1 blocked · 3 files · 148 s
export function summaryLine(value) {
  const criteria = value.report?.criteria ?? [];
  const findings = verificationFindings(value);
  const counts = Object.keys(MARK).map((s) => [s, criteria.filter((c) => c.status === s).length])
    .filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(' / ');
  const files = value.files_changed_total ?? value.files_changed?.length;
  const done = value.status === 'completed';
  const refusal = value.error_kind === 'model_refused' && REFUSAL_LABELS[value.refusal_scope];
  const summary = [String(value.status), findings?.graded && findings.verdict, done ? counts : value.error_kind,
    refusal && `${refusal}，未验收`, refusal && counts,
    refusal && Number.isInteger(value.commands_run) && `${value.commands_run} 条命令`,
    done && files !== undefined && `${files} files`,
    typeof value.duration_s === 'number' && `${Math.round(value.duration_s)} s`,
    CLOSED.includes(value.verification_status) && `${reportOnly(value) ? PAUSED_REVIEW : '已核验'} ${value.verification_status}${emptyResult(value) ? '（结果为空）' : ''}`,
    done && !CLOSED.includes(value.verification_status) && value.review_status === 'needs_attention' && '待关注',
    done && !findings?.graded && !CLOSED.includes(value.verification_status) && value.review_status === 'needs_verification' && '待核验',
    done && value.verification_status === 'needs_changes' && '核验待修',
    done && value.report_status === 'invalid' && '报告异常'].filter(Boolean).join(' · ');
  return value.continuation_ready === false
    ? `续接未启动：${value.next?.split('\n')[0]} · continuation_ready=false\n原任务状态：${summary}` : summary;
}

// 结果文字里列出的改动文件数上限；一单常有上百个证据文件，全列会让每次 codex_status 多出上万字
const FILES_SHOWN = 30;

// 非完成态回执里只留规划端做决策用得上的字段（错误/进度/产物与日志路径/复核异常/续接状态），
// 去掉与首行、逐条汇报、阻塞区重复或仅 runner 内部使用的字段（task_options、pid、blocking、structured 等）。
const NON_COMPLETED_DETAIL_KEYS = new Set([
  'error_kind', 'error', 'retryable', 'last_error_kind', 'retry_at', 'attempts', 'secret_cleanup_error',
  'phase', 'attempt', 'seconds_since_last_event', 'last_activity',
  'background_job_id', 'note',
  'cwd', 'log_dir', 'output', 'out_of_scope',
  'verification_error', 'report_note', 'ignore_warnings',
  'reused_existing_child', 'submitted', 'blocking_jobs', 'unchanged',
]);

// 已完成的结果只留核验用得上的：任务目录和一行改动清单；失败、取消、仍在执行的也只留决策与排查字段。
// 用量、日志目录等完整字段在 runner 的 result.json（runnerHome/jobs/<job_id>/）里
function details(rest) {
  if (rest.status !== 'completed') {
    const value = {};
    const statusMismatch = Boolean(rest.execution_status && rest.execution_status !== rest.status);
    for (const [key, entry] of Object.entries(rest)) {
      if (entry === undefined || entry === null) continue;
      if (NON_COMPLETED_DETAIL_KEYS.has(key)) value[key] = entry;
      else if (key === 'execution_status' && statusMismatch) value[key] = entry;
      else if (key === 'report_status' && (entry === 'invalid' || statusMismatch || (rest.status !== 'running' && entry === 'missing'))) value[key] = entry;
      else if (key === 'review_status' && statusMismatch) value[key] = entry;
      else if (key === 'verification_status' && entry !== 'unreviewed') value[key] = entry;
      else if (key === 'files_changed' && Array.isArray(entry) && entry.length) {
        value.files_changed = entry.slice(0, FILES_SHOWN);
        if ((rest.files_changed_total ?? entry.length) > value.files_changed.length) {
          value.files_changed_total = rest.files_changed_total ?? entry.length;
        }
      }
    }
    if (rest.context?.verification_of) value.verification_of = rest.context.verification_of;
    return Object.keys(value).length ? [JSON.stringify(value, null, 2)] : [];
  }
  // runner 最多列 300 条，总数照实给；文字里只列前 FILES_SHOWN 条，超出 scope 的改动由 outOfScope 单独列出
  const shown = rest.files_changed?.length;
  const total = rest.files_changed_total ?? shown;
  const listed = rest.files_changed?.slice(0, FILES_SHOWN);
  const files = Array.isArray(rest.files_changed) && `改动文件（${rest.files_changed_source ?? '来源未知'}，共 ${total} 个` +
    `${total > shown ? `，只列出前 ${shown} 个，超出 scope 的检查也只看这些，其余的到任务目录里核对` : ''}）：` +
    (listed.map((f) => `${f.path}(${f.change})`).join('、') || '无') +
    (shown > listed.length ? `；此处只显示前 ${listed.length} 个，完整清单用 codex_output（artifact: "result"）查看` +
      (rest.out_of_scope?.length ? `；其中超出 scope 的：${rest.out_of_scope.join('、')}` : '') : '');
  // runner 按派单记录归给同时运行的写单的快照改动：照样列出，免得那一单没报时没人看见。
  const elsewhere = confirmedPeerChanges(rest) || rest.files_changed_elsewhere?.length && `未算进本单的快照改动（共 ${rest.files_changed_elsewhere_total ?? rest.files_changed_elsewhere.length} 个，` +
    '位于同时运行的写单 scope 内，按派单记录归给它们；不在那一单报告里的，按本单范围外改动核实）：' +
    rest.files_changed_elsewhere.slice(0, FILES_SHOWN).map((f) => `${f.path}(${f.change}) → ${f.job_id}`).join('、');
  return [rest.cwd && `任务目录：${rest.cwd}`, files, elsewhere,
    rest.secret_cleanup_error && `凭据清理未确认：${rest.secret_cleanup_error}`,
    rest.context?.verification_of && `独立核验任务；核验对象：${rest.context.verification_of}`,
    rest.execution_status && `执行：${rest.execution_status}；报告：${rest.report_status}；执行端自报检查：${rest.review_status}`,
    reviewRecord(rest),
    rest.verification_error && `核验记录异常：${errorText(rest.verification_error)}`,
    rest.verification?.notes && `${reportOnly(rest) ? '验收' : '核验'}说明：${rest.verification.notes}`,
    ...(rest.verification?.criteria ?? []).map((c) => `${reportOnly(rest) ? '验收' : '核验'}第 ${c.index} 条 ${c.status}：${c.evidence}`),
    rest.usage && `用量（${rest.usage_scope ?? '统计范围未知'}，不是费用）：${JSON.stringify(rest.usage)}`,
    ...(rest.ignore_warnings ?? []),
    rest.final_message_repaired?.length && `报告的 JSON 经转义修复（${[rest.final_message_repaired].flat().join('、')}）后才解析成功：` +
      `证据里带反斜杠的路径或正则可能与原文不同，以 ${rest.log_dir ? `${rest.log_dir}/last_message.txt` : 'last_message.txt'} 原文为准。`,
    rest.report_note].filter(Boolean);
}

export const fallbackSummary = route => route.verify_fallback_history
  .map(item => `${item.target}（${item.reason}${item.skipped ? '，冷却跳过' : ''}）`).join(' → ');

function fallbackLine(route) {
  if (!route?.verify_fallback_target) return '';
  return `verify_fallback_from: ${route.verify_fallback_from}  verify_fallback_target: ${route.verify_fallback_target}  ` +
    `verify_fallback_reason: ${route.verify_fallback_reason}  ${fallbackSummary(route)} → ${route.verify_fallback_target}`;
}

function render(value) {
  // 后台任务结算时存下的成品文字，原样交回
  if (typeof value?.rendered === 'string') return [{ type: 'text', text: value.rendered }];
  // acceptance 已在逐条汇报或下一步里列出，continuation_ready=false 已在首行。
  const { final_message: answer, report, next, acceptance, resubmit, continuation_ready, ...rest } = value ?? {};
  const executor = executorName(rest);
  const blockers = value?.blocking ?? blockingState(value);
  const header = `${summaryLine(value ?? {})}${rest.job_id ? `  job_id: ${rest.job_id}` : ''}${rest.thread_id ? `  thread_id: ${rest.thread_id}` : ''}` +
    (executor === 'Gemini' ? `  engine: gemini${rest.conversation_id ? `  conversation_id: ${rest.conversation_id}` : ''}` : '') +
    (jobEngine(rest) === 'planner' ? `  engine: planner  DeepSeek 补交，父单 ${rest.context?.routing?.planner_parent_job_id}（${rest.context?.routing?.planner_reason}）` : '');
  // 续接被拒回执：规划端已看过原报告，不再重复整份逐条汇报与完成态明细，只留状态、错误、路径、阻塞、重提模板和下一步。
  if (continuation_ready === false) {
    const errorLine = rest.error_kind || rest.error
      ? `错误${rest.error_kind ? `（${rest.error_kind}）` : ''}：${errorText(rest.error ?? rest.error_kind)}` : '';
    const paths = [rest.cwd && `任务目录：${rest.cwd}`, rest.log_dir && `日志目录：${rest.log_dir}`, rest.output && `产物：${rest.output}`]
      .filter(Boolean).join('；');
    return [{ type: 'text', text: [
      header, errorLine, paths,
      ...(blockers.blockers.length ? ['--- 阻塞与待回答问题 ---', ...blockers.blockers.map((b) =>
        `${b.id} [${b.kind}] ${b.message}${b.question ? `\n需要回答：${b.question}` : ''}${b.resolution ? `\n解除条件/已有信息：${b.resolution}` : ''}`)] : []),
      ...(resubmit ? [`可填好后提交：codex_continue ${JSON.stringify(resubmit)}`] : []),
      ...(next ? ['--- 下一步 ---', next] : []),
    ].filter(Boolean).join('\n') }];
  }
  const full = rest.log_dir ? `${rest.log_dir}/last_message.txt` : 'runner 任务目录里的 last_message.txt';
  // 不合 schema 的汇报（如 evidence 为 null）也要能显示；截断处不留半个代理对
  const clip = (v) => {
    const s = typeof v === 'string' ? v : String(v ?? '');
    return s.length > EVIDENCE_LIMIT ? `${s.slice(0, EVIDENCE_LIMIT).replace(/[\uD800-\uDBFF]$/, '')}…（已截断，全文见 ${full}）` : s;
  };
  const original = sameCriteria(report, acceptance);
  const findings = verificationFindings(value);
  const rowLine = (c, i) => `${MARK[c.status] ?? '?'} ${i + 1}. ${original ? acceptance[i] : c.criterion} —— ${clip(c.evidence)}`;
  const issueLines = (title, issues) => issues.length ? [`--- ${title} ---`, ...issues.map(c => rowLine(c, c.index - 1))] : [];
  const reportLines = report ? [
    `--- ${executor} 逐条汇报（保留原记录）---`, `概述：${report.summary ?? ''}`,
    ...(findings?.graded ? [
      ...report.criteria.flatMap((c, i) => c.status === 'not_met' ? [] : [rowLine(c, i)]),
      ...issueLines('实质问题', findings.substantive), ...issueLines('小问题', findings.minor),
    ] : (report.criteria ?? []).map(rowLine)),
    `自报改动：${report.files_changed?.join('、') || '无'}`,
    `偏离计划：${report.deviations?.join('；') || '无'}`,
    `未解决：${report.unresolved?.join('；') || '无'}`,
  ] : [];
  const extra = details(rest);
  return [{ type: 'text', text: [
    header,
    ...[fallbackLine(rest.verify_fallback ?? rest.context?.routing), fallbackLine(rest.fallback), fallbackLine(rest.verification)].filter(Boolean),
    ...(report ? reportLines
      : answer ? [`--- ${executor} 最终答复${rest.truncated ? `（超过 8000 字已截断，全文见 ${full}）` : ''} ---`, answer] : []),
    ...(extra.length ? ['--- 详细字段 ---', ...extra] : []),
    ...(blockers.blockers.length ? ['--- 阻塞与待回答问题 ---', ...blockers.blockers.map((b) =>
      `${b.id} [${b.kind}] ${b.message}${b.question ? `\n需要回答：${b.question}` : ''}${b.resolution ? `\n解除条件/已有信息：${b.resolution}` : ''}`)] : []),
    ...(resubmit ? [`可填好后提交：codex_continue ${JSON.stringify(resubmit)}`] : []),
    ...(next ? ['--- 下一步 ---', next, USER_REPORT] : []),
  ].join('\n') }];
}

// 这一轮的最后一条回复文字，以及调用过的工具名（tool_call 间接调用按其参数里的真实工具名算）
export function turnSummary(log, turn) {
  let text = '';
  const tools = [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    const t = e?.data?.turn;
    if (t === undefined) continue;
    if (t < turn) break;
    if (t !== turn) continue;
    if (e.type === 'tool/call') {
      tools.push(e.data.name);
      if (e.data.name === 'tool_call') tools.push(...(String(e.data.arguments).match(/codex_\w+/g) ?? []));
    } else if (e.type === 'assistant/message' && !text) {
      text = (e.data.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    }
  }
  return { text, tools };
}

// 助手有时把后续同级参数一起写入数组或对象字符串。调用卡片和日志也读取这份原始参数。
export function parseToolField(key, value) {
  try { return { [key]: JSON.parse(value) }; }
  catch {
    // 最后一项是字符串时，有些回执还缺少外层对象的右括号。
    const end = value.trimEnd().endsWith('"') ? '}' : '';
    try { return JSON.parse(`{${JSON.stringify(key)}:${value}${end}`); }
    catch { return; }
  }
}

function batchJobs(value, decodeRunItem) {
  const jobs = typeof value === 'string' ? parseToolField('jobs', value)?.jobs : value;
  if (!Array.isArray(jobs)) return [];
  return decodeRunItem ? jobs.map(decodeRunItem) : jobs;
}

// 当前这一步（最后一条带工具调用的助手消息）里有没有 last30days 引擎单：宿主按顺序执行同一步的调用，
// 社交补采单排在引擎单前面时引擎单还没派出，只能从这条消息看出来（e2e5 seq 42 两单同一步）。
export function sameStepEngine(log, decodeRunItem) {
  for (let i = (log?.length ?? 0) - 1; i >= 0; i--) {
    const e = log[i];
    if (e?.type !== 'assistant/message') continue;
    const calls = (e.data?.message?.content ?? []).filter(c => c?.type === 'tool-call');
    if (!calls.length) continue;
    return calls.some(c => {
      if (c.name !== 'codex_run' && c.name !== 'codex_run_batch' && c.name !== 'tool_call') return false;
      const raw = typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {});
      if (c.name === 'tool_call') return (raw.includes('codex_run') || raw.includes('codex_run_batch')) && researchEngineTask(raw);
      try {
        const parsed = typeof c.arguments === 'string' ? JSON.parse(raw) : c.arguments;
        if (c.name === 'codex_run_batch') return batchJobs(parsed?.jobs, decodeRunItem).some(j => researchEngineTask(j?.task));
        return researchEngineTask(parsed?.task);
      } catch { return false; }
    });
  }
  return false;
}

// 调研最终答复的退回提示：回合结束时插进来的消息，或拒绝 ask_user_question 的工具结果。
const RESEARCH_BOUNCE = /^(?:\[codex-conductor\] |Error: ask_user_question: )本会话派过调研采集单/;
const researchBounce = (e) => (e?.type === 'user/message' && e.data?.source?.kind === `plugin:${name}` ? e.data.content
  : e?.type === 'tool/result' && e.data?.message?.isError ? e.data.message.content : [])?.some?.(c => RESEARCH_BOUNCE.test(c?.text ?? ''));
// 这一回合从最近一条用户消息起、助手发出的全部文字，按时间顺序拼接：报告和后面的一句引导语分在两步写时一起算（PR #148 审查）。
// 被退回过的，只算最后一次退回之后重写的答复：同一回合的几份答复拼在一起时，前一份里的小标题、状态和原话会替后一份过关（e2e11 必须修 2）。
export function turnText(log, turn) {
  const parts = [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e?.type === 'user/message' && e.data?.source?.kind === 'user' && !e.data.source.via) break;
    if (researchBounce(e)) break;
    const t = e?.data?.turn;
    if (t !== undefined && t < turn) break;
    if (e?.type === 'assistant/message' && t === turn) {
      parts.push((e.data.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));
    }
  }
  return parts.reverse().join('\n');
}

const OUTPUT = { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => render(value) };

// codex_review 写入后的回执：规划端刚看过报告、刚写完验收，不再把整份报告、改动清单和它自己的核验证据原样回显，
// 只留结案状态、仍待回答的阻塞和下一步。完整内容仍可用 codex_status / codex_output 读取。
function renderReview(value) {
  if (typeof value?.rendered === 'string') return [{ type: 'text', text: value.rendered }];
  const blockers = value?.blocking ?? blockingState(value);
  const recorded = reviewRecord(value, true);
  return [{ type: 'text', text: [
    `${summaryLine(value ?? {})}${value?.job_id ? `  job_id: ${value.job_id}` : ''}${value?.thread_id ? `  thread_id: ${value.thread_id}` : ''}`,
    recorded, fallbackLine(value?.verification), value?.verification_error && `核验记录异常：${errorText(value.verification_error)}`,
    value?.status !== 'completed' && value?.error && `错误：${errorText(value.error)}`,
    ...(blockers.blockers.length ? ['--- 阻塞与待回答问题 ---', ...blockers.blockers.map((b) =>
      `${b.id} [${b.kind}] ${b.message}${b.question ? `\n需要回答：${b.question}` : ''}${b.resolution ? `\n解除条件/已有信息：${b.resolution}` : ''}`)] : []),
    ...(value?.next ? ['--- 下一步 ---', value.next, USER_REPORT] : []),
  ].filter(Boolean).join('\n') }];
}
const REVIEW_OUTPUT = { schema: OUTPUT.schema, render: (_args, value) => renderReview(value) };
function renderBatch(value) {
  if (typeof value?.rendered === 'string') return [{ type: 'text', text: value.rendered }];
  const results = Array.isArray(value?.results) ? value.results : [];
  const total = value?.total ?? results.length;
  const succeeded = value?.succeeded ?? results.filter(r => r?.job_id).length;
  const failed = value?.failed ?? results.filter(r => !r?.job_id).length;
  const queuedByIndex = new Map((value?.write_lock_queued ?? []).map(q => [q.index, q]));
  const lines = [`批量派单：共 ${total} 项，成功 ${succeeded} 项，失败 ${failed} 项`];
  for (const item of results) {
    if (item?.job_id) {
      const q = queuedByIndex.get(item.index);
      const qNote = q
        ? ` · 写锁排队${q.behind_job_ids?.length ? `（排在 ${q.behind_job_ids.join('、')} 后）` : '（排在已有运行中写单后）'}`
        : '';
      lines.push(`[${item.index}] job_id: ${item.job_id} (${item.status ?? 'dispatched'})${item.background_job_id !== undefined ? ` · 后台 ${item.background_job_id}` : ''}${qNote}`);
    } else {
      lines.push(`[${item?.index ?? '?'}] 失败：${errorText(item?.error ?? '未知错误')}`);
    }
  }
  if (value?.next) lines.push('--- 下一步 ---', value.next);
  return [{ type: 'text', text: lines.join('\n') }];
}
const BATCH_OUTPUT = { schema: OUTPUT.schema, render: (_args, value) => renderBatch(value) };
const DATA_OUTPUT = { schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };

// 任务列表只用来找回编号、看状态：核验明细约占一页的四成，和空字段、执行端目录一起不放进列表，
// 规划端每次查列表都要把整页留在上下文里。核验明细用 codex_status 或 codex_output（artifact: "review"）读取。
export function listedJob(job) {
  const { verification, task_options: options, context, ...rest } = job ?? {};
  const kept = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null));
  if (verification?.reviewer) kept.verification_reviewer = verification.reviewer;
  if (options) {
    const { agy_home: _home, ...used } = options;
    kept.task_options = Object.fromEntries(Object.entries(used).filter(([, v]) => v !== null));
  }
  if (context) {
    const { dispatcher, ...task } = context;
    kept.context = dispatcher ? { ...task, dispatcher: { version: dispatcher.version, pid: dispatcher.pid } } : task;
  }
  return kept;
}

// 工具卡片和任务表用的短标题：任务的第一行，截到 n 个字
export function taskLine(args, n) {
  const line = typeof args?.task === 'string' ? args.task.trim().split('\n')[0].trim() : '';
  return line.length > n ? `${line.slice(0, n)}…` : line;
}
// 结果第一行里 job_id 之前的一行摘要
const resultSummary = (result) =>
  (result?.content?.find((c) => c?.type === 'text')?.text ?? '').split('\n')[0].split('  job_id')[0].trim();
// 聊天里 codex_* 调用卡片的标题：进行中显示派了什么，结束后换成一行摘要；只依赖参数和结果，重放时也一样
const PRESENT = {
  codex_run: {
    presentCall: (a) => ({ card: 'generic', kind: a?.write === true || a?.host_access === true ? 'execute' : 'read', rawInput: a,
      title: [`${a?.resume ? 'Codex 返工' : 'Codex'}${a?.host_access === true ? '（主机）' : ''}`, taskLine(a, 60)].filter(Boolean).join(' · ') }),
    presentResult: (a, r) => r?.isError || !resultSummary(r) ? undefined
      : { card: 'generic', title: [`Codex ${resultSummary(r)}`, taskLine(a, 40)].filter(Boolean).join(' · ') },
  },
  codex_run_batch: {
    presentCall(a, decodeRunItem) {
      const jobs = batchJobs(a?.jobs, decodeRunItem);
      const kind = jobs.some(j => j?.write === true || j?.host_access === true) ? 'execute' : 'read';
      return { card: 'generic', kind, rawInput: a, title: `Codex 批量派单（${jobs.length} 项）` };
    },
    presentResult: (_a, r) => r?.isError || !resultSummary(r) ? undefined
      : { card: 'generic', title: `Codex ${resultSummary(r)}` },
  },
  codex_status: {
    presentCall: (a) => ({ card: 'generic', kind: 'read', title: `Codex 状态 ${a?.job_id ?? ''}` }),
    presentResult: (a, r) => r?.isError || !resultSummary(r) ? undefined
      : { card: 'generic', title: `Codex 状态 ${a?.job_id ?? ''} · ${resultSummary(r)}` },
  },
  codex_cancel: {
    presentCall: (a) => ({ card: 'generic', kind: 'execute', title: `取消 Codex ${a?.job_id ?? ''}` }),
  },
};

export {
  SAMPLE_VERDICT, changedNothing, reportOnly, productsUntouchedSince, verifyLimitReached, waitForJob,
  details, minutes, PLANNER_WORKFLOW, PAUSED_GUIDANCE, awaitingAnswers, stripProductsVerifyNudge,
  VERIFY_PAUSED, repeatBlockLine, repeatStandingLine, render, continuationError, PLANNER_ANSWERS,
  predispatchWarnings, WAIT_GUIDANCE, PRESENT, ACCEPTANCE_NEEDS, EXPECT_BLOCKED, RERUN_AFTER_CHANGE, OUTPUT,
  BATCH_OUTPUT, DATA_OUTPUT, REVIEW_OUTPUT, READBACK_TASK, beyondReadback, TASK_PATH,
};
