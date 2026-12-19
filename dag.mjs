// 任务依赖图（DAG）自动派单：基于 @dagrejs/graphlib 4.0.8（MIT，零依赖）的纯图运算与持久化调度状态机。
// 遵循 dag_oss.md §2 / §3.3 / §3.4 / §4（12 项误派与丢单防护）。

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Graph, alg } from './vendor/graphlib/graphlib.esm.mjs';

const reloadQuery = new URL(import.meta.url).search;
const { writeJsonAtomic, lastSuccessor, validSessionId } = await import(new URL(`./handover.mjs${reloadQuery}`, import.meta.url));
const { validReport, minorIssue } = await import(new URL(`./workflow.mjs${reloadQuery}`, import.meta.url));
const { CLOSED, PAUSED_REVIEW, flaggedCriteria, reportRowOf } = await import(new URL(`./closeout.mjs${reloadQuery}`, import.meta.url));

export const DAG_DISPATCH_DEFAULTS = {
  enabled: false,
  maxNodes: 32,
  maxConcurrency: 4,
  reconcileIntervalSeconds: 30,
  queueOverlappingWrites: false,
};

export const DISPATCH_GRACE_MS = 30_000;
const MAX_ARCHIVED_DAGS = 5;
const RESERVED_NODE_IDS = new Set(['__proto__', 'prototype', 'constructor']);
const DAG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export const ACTIVE_DAG_STATUSES = new Set(['active', 'paused']);
export const TERMINAL_NODE_STATES = new Set(['passed', 'cancelled']);
export const UNFINISHED_GOAL_NODE_STATES = new Set(['pending', 'ready', 'dispatching', 'running', 'verifying', 'awaiting_review', 'failed', 'paused']);

export function normalizeDagDispatch(raw, unknownConfig = [], logger = null) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const key of Object.keys(input)) {
    if (Object.hasOwn(DAG_DISPATCH_DEFAULTS, key)) continue;
    unknownConfig.push(`dagDispatch.${key}`);
    logger?.warn?.(`[codex-conductor] 未知配置项 dagDispatch.${key} 已忽略，请核对拼写`);
  }
  return Object.fromEntries(Object.entries(DAG_DISPATCH_DEFAULTS).map(([key, fallback]) => {
    const value = input[key];
    const valid = key === 'enabled' || key === 'queueOverlappingWrites'
      ? typeof value === 'boolean'
      : key === 'maxNodes'
        ? Number.isSafeInteger(value) && value >= 1 && value <= 100
        : key === 'maxConcurrency'
          ? Number.isSafeInteger(value) && value >= 1 && value <= 16
          : Number.isFinite(value) && value >= 0 && value * 1000 <= 2_147_483_647;
    if (value !== undefined && !valid) {
      logger?.warn?.(`[codex-conductor] 忽略无效的配置 dagDispatch.${key}，使用默认值`);
    }
    return [key, valid ? value : fallback];
  }));
}

/**
 * 构建 codex_dag 单工具 JSON Schema。
 * 严格遵守 DeepSeek strict 模式规范：所有数组字段（含嵌套字段）一律不写 minItems / maxItems；
 * 所有对象声明 additionalProperties: false；数量与非空校验放在 JS 执行层。
 */
export function buildDagToolSchema(cfg, { engineParameter, efforts, effortReasons, taskTimeoutParameter }) {
  const acceptanceNeedsSchema = {
    type: 'array',
    description: '可选：声明验收条目依赖的步骤名称；每个对象的 steps 在执行层校验非空。',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        index: { type: 'integer', minimum: 1 },
        steps: { type: 'array', items: { type: 'string' } },
      },
      required: ['index', 'steps'],
    },
  };

  const nodeProperties = {
    id: { type: 'string', description: '图内唯一节点 ID（[A-Za-z0-9][A-Za-z0-9_-]{0,47}）。' },
    depends_on: { type: 'array', items: { type: 'string' }, description: '可选，前置节点 ID 列表；默认空数组。' },
    intent_id: { type: 'string', description: '可选，覆盖顶层 intent_id 指定本节点归属目的（如 I1）。' },
    high_risk: {
      type: 'boolean',
      description: '可选。true 强制走独立核验不跳过风险分级；作为其他节点前置的写节点默认按高风险强制核验。',
    },
    external_builds_on: {
      type: 'array',
      items: { type: 'string' },
      description: '可选，引用图外已派出的未验收 runner job_id（将并入 builds_on）。',
    },
    engine: engineParameter,
    task: { type: 'string', description: '完整任务书（≥10 字符），与 codex_run.task 同口径。' },
    acceptance: { type: 'array', items: { type: 'string' }, description: '必填验收标准数组（执行层校验至少 1 条、每条 ≥4 字符）。' },
    write: { type: 'boolean', description: '必填。true 可写，false 只读。' },
    scope: { type: 'array', items: { type: 'string' }, description: '可选，允许改动的路径列表（≤50 条）。' },
    cwd: { type: 'string', description: '可选，任务工作目录。' },
    writable_roots: { type: 'array', items: { type: 'string' }, description: '可选，沙箱内 cwd 以外的可写目录（需 write=true）。' },
    ...(cfg.dispatchConsistency ? {
      required_writes: { type: 'array', items: { type: 'string' }, description: '可选，执行必须写入的路径。' },
    } : {}),
    must_verify: { type: 'array', items: { type: 'integer', minimum: 1 }, description: '可选，必须实测的验收条目编号（从 1 起）。' },
    expect_blocked: { type: 'array', items: { type: 'integer', minimum: 1 }, description: '可选，预计在本环境受阻的验收条目编号。' },
    acceptance_needs: acceptanceNeedsSchema,
    ...(cfg.allowHostAccess === true ? {
      host_access: { type: 'boolean', description: '可选，是否在沙箱外运行。' },
    } : {}),
    model: { type: 'string', description: '可选，显式指定本次任务的模型。' },
    effort: { type: 'string', enum: efforts, description: '可选，推理强度。' },
    effort_reason: { type: 'string', enum: effortReasons, description: '可选，提高推理强度的原因。' },
    use_user_config: { type: 'boolean', description: '可选，是否加载用户级配置。' },
    timeout_seconds: taskTimeoutParameter,
  };

  return {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: ['submit', 'status', 'cancel', 'resume'],
        description: '操作类型：submit 提交任务图并立即派发首批就绪单；status 查看紧凑进度；cancel 取消节点或整图；resume 恢复暂停的图或节点。',
      },
      dag_id: { type: 'string', description: '可选，submit 时自定义图 ID；status/cancel/resume 时省略则操作当前会话活跃图。' },
      title: { type: 'string', description: '仅 submit：可选，任务图阶段标题（最多 120 字）。' },
      max_concurrency: { type: 'integer', minimum: 1, description: '仅 submit：可选，本图并发上限。' },
      intent_id: { type: 'string', description: '仅 submit：可选，本图默认归属目的编号（如 I1）。' },
      nodes: {
        type: 'array',
        description: `仅 submit：必填，1 至 ${cfg.dagDispatch?.maxNodes ?? 32} 个节点对象；校验无重名、无悬空依赖、无环。`,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'task', 'acceptance', 'write'],
          properties: nodeProperties,
        },
      },
      verbose: { type: 'boolean', description: '仅 status：可选，是否展开错误摘录与历史 job_id。' },
      node_ids: {
        type: 'array',
        items: { type: 'string' },
        description: '仅 status/cancel/resume：可选，限定操作的节点 ID 列表。',
      },
      cancel_running: {
        type: 'boolean',
        description: '仅 cancel：可选，默认 false 不强杀已在跑任务；传 true 逐个调用 runner 取消。',
      },
      wait_seconds: {
        type: 'integer',
        description: '仅 submit：可选，默认 0（派完立即返回）；传 3600 可在首批派发后直接同轮等待任一任务结束，省去额外一轮 codex_status 往返。',
      },
    },
  };
}

/**
 * 基于 @dagrejs/graphlib 构建有向依赖图：边 u -> v 表示 v 依赖 u（u 是 v 的前置）。
 */
export function buildGraph(nodes) {
  const g = new Graph({ directed: true });
  for (const node of nodes) {
    g.setNode(node.id, node);
  }
  for (const node of nodes) {
    for (const dep of node.depends_on ?? []) {
      if (g.hasNode(dep)) g.setEdge(dep, node.id);
    }
  }
  return g;
}

/**
 * 从 graphlib alg.findCycles(g) 的环节点集合中提取一条按真实有向边顺序排列的环路径（A → B → A）。
 */
function formatCyclePath(g, cycleNodes) {
  const set = new Set(cycleNodes);
  if (cycleNodes.length === 1) {
    const id = cycleNodes[0];
    return `${id} → ${id}`;
  }
  const start = cycleNodes[0];
  const visited = new Map();
  const pathNodes = [];
  let cur = start;
  for (let step = 0; step <= cycleNodes.length + 1; step++) {
    if (visited.has(cur)) {
      const idx = visited.get(cur);
      return [...pathNodes.slice(idx), cur].join(' → ');
    }
    visited.set(cur, pathNodes.length);
    pathNodes.push(cur);
    const next = (g.successors(cur) ?? []).find(n => set.has(n));
    if (!next) break;
    cur = next;
  }
  const reversed = [...cycleNodes].reverse();
  return [...reversed, reversed[0]].join(' → ');
}

export function getDescendants(dagOrNodes, nodeId) {
  const nodes = Array.isArray(dagOrNodes) ? dagOrNodes : (dagOrNodes?.nodes ?? []);
  const g = buildGraph(nodes);
  if (!g.hasNode(nodeId)) return [];
  return alg.preorder(g, [nodeId]).slice(1);
}

const ACTION_ALLOWED_KEYS = {
  submit: ['action', 'dag_id', 'title', 'max_concurrency', 'intent_id', 'nodes', 'wait_seconds'],
  status: ['action', 'dag_id', 'verbose', 'node_ids'],
  cancel: ['action', 'dag_id', 'node_ids', 'cancel_running'],
  resume: ['action', 'dag_id', 'node_ids'],
};

export function validateDagActionKeys(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('codex_dag: 参数必须是对象。');
  }
  const action = args.action;
  if (!Object.hasOwn(ACTION_ALLOWED_KEYS, action)) {
    throw new Error('codex_dag: action 必须是 submit、status、cancel 或 resume。');
  }
  const allowed = ACTION_ALLOWED_KEYS[action];
  const extra = Object.keys(args).filter(k => !allowed.includes(k));
  if (extra.length) {
    throw new Error(`codex_dag(${action}): 不接受参数 ${extra.join('、')}；只允许 ${allowed.join('、')}。`);
  }
  return action;
}

export function validateDagSubmit(args, { maxNodes = 32, allowHostAccess = false, dispatchConsistency = true } = {}) {
  if (args.dag_id !== undefined && (typeof args.dag_id !== 'string' || !DAG_ID_RE.test(args.dag_id))) {
    throw new Error('codex_dag(submit): dag_id 无效（须匹配 [A-Za-z0-9][A-Za-z0-9_-]{0,63}）。');
  }
  if (args.title !== undefined && (typeof args.title !== 'string' || [...args.title.trim()].length > 120)) {
    throw new Error('codex_dag(submit): title 必须是最多 120 字的字符串。');
  }
  if (args.max_concurrency !== undefined && (!Number.isSafeInteger(args.max_concurrency) || args.max_concurrency < 1)) {
    throw new Error('codex_dag(submit): max_concurrency 必须是正整数。');
  }
  if (args.intent_id !== undefined && (typeof args.intent_id !== 'string' || !args.intent_id.trim())) {
    throw new Error('codex_dag(submit): intent_id 必须是非空字符串。');
  }
  if (args.wait_seconds !== undefined && (!Number.isSafeInteger(args.wait_seconds) || args.wait_seconds < 0)) {
    throw new Error('codex_dag(submit): wait_seconds 必须是非负整数。');
  }
  if (!Array.isArray(args.nodes) || args.nodes.length < 1 || args.nodes.length > maxNodes) {
    throw new Error(`codex_dag(submit): nodes 必须是包含 1–${maxNodes} 个节点的非空数组。`);
  }

  const allowedNodeKeys = new Set([
    'id', 'depends_on', 'intent_id', 'high_risk', 'external_builds_on',
    'engine', 'task', 'acceptance', 'write', 'scope', 'cwd', 'writable_roots',
    'must_verify', 'expect_blocked', 'acceptance_needs',
    'model', 'effort', 'effort_reason', 'use_user_config', 'timeout_seconds',
    ...(allowHostAccess ? ['host_access'] : []),
    ...(dispatchConsistency ? ['required_writes'] : []),
  ]);

  const seenIds = new Set();
  const normalizedNodes = [];

  for (let i = 0; i < args.nodes.length; i++) {
    const raw = args.nodes[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`codex_dag(submit): 第 ${i + 1} 个节点必须是对象。`);
    }
    const extraKeys = Object.keys(raw).filter(k => !allowedNodeKeys.has(k));
    if (extraKeys.length) {
      throw new Error(`codex_dag(submit): 节点 ${raw.id ?? `#${i + 1}`} 包含未知或当前配置禁用的参数：${extraKeys.join('、')}。`);
    }
    if (typeof raw.id !== 'string' || !NODE_ID_RE.test(raw.id)) {
      throw new Error(`codex_dag(submit): 第 ${i + 1} 个节点的 id 无效（须匹配 [A-Za-z0-9][A-Za-z0-9_-]{0,47}）。`);
    }
    if (RESERVED_NODE_IDS.has(raw.id) || Object.prototype.hasOwnProperty.call(Object.prototype, raw.id)) {
      throw new Error(`codex_dag(submit): 节点 id 不能使用保留关键字：${raw.id}。`);
    }
    if (seenIds.has(raw.id)) {
      throw new Error(`codex_dag(submit): 节点 id 重复：${raw.id}。`);
    }
    seenIds.add(raw.id);

    if (typeof raw.task !== 'string' || raw.task.trim().length < 10) {
      throw new Error(`codex_dag(submit): 节点 ${raw.id} 的 task 须至少 10 个字符。`);
    }
    if (!Array.isArray(raw.acceptance) || raw.acceptance.length < 1 ||
        raw.acceptance.some(item => typeof item !== 'string' || item.trim().length < 4)) {
      throw new Error(`codex_dag(submit): 节点 ${raw.id} 的 acceptance 须为至少 1 条、每条去空白不少于 4 字符的数组。`);
    }
    if (typeof raw.write !== 'boolean') {
      throw new Error(`codex_dag(submit): 节点 ${raw.id} 必须明确指定布尔值 write。`);
    }
    if (raw.depends_on !== undefined) {
      if (!Array.isArray(raw.depends_on) || raw.depends_on.some(d => typeof d !== 'string' || !d.trim())) {
        throw new Error(`codex_dag(submit): 节点 ${raw.id} 的 depends_on 必须是非空字符串数组。`);
      }
    }
    if (raw.high_risk !== undefined && typeof raw.high_risk !== 'boolean') {
      throw new Error(`codex_dag(submit): 节点 ${raw.id} 的 high_risk 必须是布尔值。`);
    }
    if (raw.intent_id !== undefined && (typeof raw.intent_id !== 'string' || !raw.intent_id.trim())) {
      throw new Error(`codex_dag(submit): 节点 ${raw.id} 的 intent_id 必须是非空字符串。`);
    }
    if (raw.scope !== undefined) {
      if (!Array.isArray(raw.scope) || raw.scope.length > 50 || raw.scope.some(s => typeof s !== 'string' || !s.trim())) {
        throw new Error(`codex_dag(submit): 节点 ${raw.id} 的 scope 必须是最多 50 条的非空路径数组。`);
      }
    }
    if (raw.external_builds_on !== undefined) {
      if (!Array.isArray(raw.external_builds_on) || raw.external_builds_on.some(id => typeof id !== 'string' || !JOB_ID_RE.test(id))) {
        throw new Error(`codex_dag(submit): 节点 ${raw.id} 的 external_builds_on 必须是 runner job_id 数组。`);
      }
    }
    if (raw.acceptance_needs !== undefined) {
      if (!Array.isArray(raw.acceptance_needs) || raw.acceptance_needs.some(entry =>
        !entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.index) || entry.index < 1 ||
        !Array.isArray(entry.steps) || entry.steps.length < 1 || entry.steps.some(s => typeof s !== 'string' || !s.trim()))) {
        throw new Error(`codex_dag(submit): 节点 ${raw.id} 的 acceptance_needs 每项须包含正整数 index 和非空 steps 数组。`);
      }
    }

    const deps = [...new Set(raw.depends_on ?? [])];
    if (deps.includes(raw.id)) {
      throw new Error(`codex_dag(submit): 节点 ${raw.id} 不能依赖自身（${raw.id} → ${raw.id}）。`);
    }

    const { id, depends_on: _d, high_risk, external_builds_on, intent_id: nodeIntentId, ...runSpec } = raw;
    normalizedNodes.push({
      id,
      depends_on: deps,
      intent_id: nodeIntentId?.trim() || args.intent_id?.trim() || undefined,
      high_risk,
      external_builds_on: external_builds_on ? [...new Set(external_builds_on)] : [],
      spec: runSpec,
    });
  }

  // 悬空依赖检查
  for (const node of normalizedNodes) {
    for (const dep of node.depends_on) {
      if (!seenIds.has(dep)) {
        throw new Error(`codex_dag(submit): 节点 ${node.id} 依赖不存在的前置节点 ${dep}。`);
      }
    }
  }

  // 用 @dagrejs/graphlib 建图、检测环并做拓扑排序
  const graph = buildGraph(normalizedNodes);
  if (!alg.isAcyclic(graph)) {
    const cycles = alg.findCycles(graph);
    const cycleDesc = cycles.length
      ? cycles.map(c => formatCyclePath(graph, c)).join('；')
      : '存在循环依赖';
    throw new Error(`codex_dag(submit): 任务依赖图存在环（${cycleDesc}），拒绝建图。`);
  }
  const topoOrder = alg.topsort(graph);

  // M5：作为下游前置条件的写节点一律强制独立核验，规划端传 high_risk=false 也不能关掉。
  for (const node of normalizedNodes) {
    const hasDownstream = (graph.successors(node.id) ?? []).length > 0;
    node.force_high_risk = node.high_risk === true || (node.spec.write === true && hasDownstream);
  }

  return {
    dag_id: args.dag_id ?? `dag-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 12)}-${randomUUID().slice(0, 4)}`,
    title: args.title?.trim() ?? '',
    max_concurrency: args.max_concurrency ?? null,
    intent_id: args.intent_id?.trim() || undefined,
    topo_order: topoOrder,
    nodes: normalizedNodes,
  };
}

export function createDagRecord(validated, { owner, now = Date.now() } = {}) {
  const nodes = validated.nodes.map((n, index) => ({
    id: n.id,
    order: index,
    depends_on: [...n.depends_on],
    intent_id: n.intent_id ?? null,
    high_risk: n.high_risk ?? null,
    force_high_risk: Boolean(n.force_high_risk),
    external_builds_on: [...(n.external_builds_on ?? [])],
    spec: structuredClone(n.spec),
    state: n.depends_on.length === 0 ? 'ready' : 'pending',
    active_job_id: null,
    job_history: [],
    verify_job_id: null,
    verify_status: null,
    reviewed_status: null,
    pass_reason: null,
    blocked_reason: null,
    failure_reason: null,
    last_error: null,
    dispatch_token: null,
    dispatch_attempt_at: null,
    worktree_settled: false,
    source_has_attention: false,
    updated_at: now,
  }));
  return {
    dag_id: validated.dag_id,
    owner,
    title: validated.title ?? '',
    status: 'active',
    paused_reason: null,
    max_concurrency: validated.max_concurrency ?? null,
    intent_id: validated.intent_id ?? null,
    topo_order: [...(validated.topo_order ?? nodes.map(n => n.id))],
    revision: 1,
    created_at: now,
    resumed_at: null,
    updated_at: now,
    nodes,
  };
}

export function hasSourceAttention(job, outOfScopeFn) {
  if (!job || typeof job !== 'object') return false;
  if (job.review_status === 'needs_attention') return true;
  if (job.worktree_commit_error || job.needs_manual_review) return true;
  if (job.report_status === 'invalid' || job.report_status === 'missing') return true;
  const report = job.report ?? job.structured;
  if (!validReport(report)) return true;
  if (flaggedCriteria(job).length > 0) return true;
  if (Array.isArray(report?.blockers) && report.blockers.length > 0) return true;
  if (Array.isArray(report?.deviations) && report.deviations.length > 0) return true;
  if (Array.isArray(report?.unresolved) && report.unresolved.length > 0) return true;
  const oos = Array.isArray(job.out_of_scope)
    ? job.out_of_scope
    : (typeof outOfScopeFn === 'function' ? (outOfScopeFn(job) ?? []) : []);
  if (oos.length > 0) return true;
  return false;
}

/**
 * 核验单是否“严格全 met 通过”（fail-closed，防 §4.1 #3 误派）。
 * 检查：
 *  1) verifyJob execution_status === 'completed' 且 report_status === 'valid'；
 *  2) verifyJob criteria 非空且逐条全为 'met'（含抽查结论行）；
 *  3) verifyJob 无 blockers / deviations / unresolved；
 *  4) 原执行单 sourceJob 完成、报告有效且无 needs_attention / worktree_commit_error / needs_manual_review / out_of_scope / flaggedCriteria / blockers / deviations / unresolved；
 *  5) 当前无活跃自动解冲突。
 */
export function isVerifyJobCleanPass(verifyJob, sourceJob, { hasActiveAutoResolve = false, outOfScopeFn } = {}) {
  if (hasActiveAutoResolve) return { ok: false, verifyClean: false, reason: 'auto_resolve_active' };
  if (!verifyJob || typeof verifyJob !== 'object') return { ok: false, verifyClean: false, reason: 'missing_verify_job' };
  const execStatus = verifyJob.execution_status ?? verifyJob.status;
  if (execStatus !== 'completed') return { ok: false, verifyClean: false, reason: `verify_${execStatus ?? 'unknown'}` };
  if (verifyJob.report_status === 'invalid' || verifyJob.report_status === 'missing') {
    return { ok: false, verifyClean: false, reason: `verify_report_${verifyJob.report_status}` };
  }
  const vReport = verifyJob.report ?? verifyJob.structured;
  if (!validReport(vReport)) return { ok: false, verifyClean: false, reason: 'verify_invalid_report' };
  if (!Array.isArray(vReport.criteria) || vReport.criteria.length === 0) {
    return { ok: false, verifyClean: false, reason: 'verify_empty_criteria' };
  }
  const badRow = vReport.criteria.find(item => item.status !== 'met' && !minorIssue(item, verifyJob));
  if (badRow) {
    return { ok: false, verifyClean: false, reason: `verify_criterion_${badRow.status ?? 'unknown'}` };
  }
  if (Array.isArray(vReport.blockers) && vReport.blockers.length > 0) {
    return { ok: false, verifyClean: false, reason: 'verify_has_blockers' };
  }
  if (Array.isArray(vReport.deviations) && vReport.deviations.length > 0) {
    return { ok: false, verifyClean: false, reason: 'verify_has_deviations' };
  }
  if (Array.isArray(vReport.unresolved) && vReport.unresolved.length > 0) {
    return { ok: false, verifyClean: false, reason: 'verify_has_unresolved' };
  }
  if (!sourceJob || typeof sourceJob !== 'object') {
    return { ok: false, verifyClean: true, reason: 'missing_source_job' };
  }
  const srcExec = sourceJob.execution_status ?? sourceJob.status;
  if (srcExec !== 'completed') return { ok: false, verifyClean: true, reason: `source_${srcExec ?? 'unknown'}` };
  if (hasSourceAttention(sourceJob, outOfScopeFn)) {
    return { ok: false, verifyClean: true, reason: 'source_needs_attention' };
  }
  return { ok: true, verifyClean: true, reason: 'verify_passed' };
}

export function classifyDispatchError(message) {
  if (message?.code === 'GEMINI_QUOTA_5H') return 'capacity_or_lock';
  const text = String(message?.message ?? message ?? '');
  if (/codex_review|待收尾|未验收|层未验收|SPECULATIVE_DEPTH|needs_changes|收尾护栏|验收前|尚未验收/.test(text)) {
    return 'closeout_guard';
  }
  if (/同时运行|maxRunningJobs|并发上限|名额|冷却|额度已用完|gemini_write|写锁|bridge_error|排队|正在运行.*核验|核验.*正在跑/.test(text)) {
    return 'capacity_or_lock';
  }
  return 'guard_refusal';
}

function nodeById(dag, id) {
  return dag?.nodes?.find(n => n.id === id) ?? null;
}

export function findExecNodeByJobId(dag, jobId) {
  if (!dag || !jobId) return null;
  return dag.nodes.find(n => n.active_job_id === jobId ||
    (Array.isArray(n.job_history) && n.job_history.includes(jobId))) ?? null;
}

export function findNodeByJobId(dag, jobId) {
  if (!dag || !jobId) return null;
  return findExecNodeByJobId(dag, jobId) ?? dag.nodes.find(n => n.verify_job_id === jobId) ?? null;
}

export function findNodeByToken(dag, token) {
  if (!dag || !token) return null;
  return dag.nodes.find(n => n.dispatch_token === token) ?? null;
}

function isNodeReviewed(node) {
  return node?.pass_reason === 'reviewed' || node?.pass_reason === 'report_accepted' || CLOSED.includes(node?.reviewed_status);
}

function pauseDescendants(dag, sourceNodeId, reason, now = Date.now()) {
  const desc = getDescendants(dag, sourceNodeId);
  const pausedIds = [];
  for (const id of desc) {
    const target = nodeById(dag, id);
    if (!target) continue;
    if (target.state === 'pending' || target.state === 'ready') {
      target.state = 'paused';
      target.blocked_reason = reason;
      target.updated_at = now;
      pausedIds.push(id);
    }
  }
  return pausedIds;
}

function unlockUpstreamPausedNodes(dag, passedNodeId, now = Date.now()) {
  const desc = getDescendants(dag, passedNodeId);
  const byId = new Map(dag.nodes.map(n => [n.id, n]));
  const g = buildGraph(dag.nodes);
  const unlocked = [];
  for (const id of desc) {
    const node = byId.get(id);
    if (!node || node.state !== 'paused') continue;
    if (node.blocked_reason !== `upstream_failed:${passedNodeId}` &&
        node.blocked_reason !== `upstream_cancelled:${passedNodeId}`) continue;
    // 检查所有祖先是否仍有 failed / cancelled 节点
    const ancestors = new Set();
    const stack = [...(g.predecessors(id) ?? [])];
    while (stack.length) {
      const a = stack.pop();
      if (ancestors.has(a)) continue;
      ancestors.add(a);
      for (const p of g.predecessors(a) ?? []) stack.push(p);
    }
    const blockingAnc = [...ancestors].map(a => byId.get(a)).find(a => a && (a.state === 'failed' || a.state === 'cancelled'));
    if (blockingAnc) {
      node.blocked_reason = blockingAnc.state === 'cancelled'
        ? `upstream_cancelled:${blockingAnc.id}`
        : `upstream_failed:${blockingAnc.id}`;
      node.updated_at = now;
      continue;
    }
    node.state = 'pending';
    node.blocked_reason = null;
    node.updated_at = now;
    unlocked.push(id);
  }
  return unlocked;
}

export function recomputeDagStates(dag, now = Date.now()) {
  if (!dag || !Array.isArray(dag.nodes)) return dag;
  const byId = new Map(dag.nodes.map(n => [n.id, n]));
  for (const node of dag.nodes) {
    if (node.state !== 'pending' && !(node.state === 'paused' && String(node.blocked_reason ?? '').startsWith('cross_intent_review_required:'))) {
      continue;
    }
    const deps = node.depends_on.map(id => byId.get(id)).filter(Boolean);
    const failedDep = deps.find(d => d.state === 'failed');
    if (failedDep) {
      node.state = 'paused';
      node.blocked_reason = `upstream_failed:${failedDep.id}`;
      node.updated_at = now;
      continue;
    }
    const cancelledDep = deps.find(d => d.state === 'cancelled');
    if (cancelledDep) {
      node.state = 'paused';
      node.blocked_reason = `upstream_cancelled:${cancelledDep.id}`;
      node.updated_at = now;
      continue;
    }
    if (!deps.every(d => d.state === 'passed')) continue;
    const crossIntentUnreviewed = deps.find(d =>
      d.intent_id && node.intent_id && d.intent_id !== node.intent_id && !isNodeReviewed(d));
    if (crossIntentUnreviewed) {
      node.state = 'paused';
      node.blocked_reason = `cross_intent_review_required:${crossIntentUnreviewed.id}`;
      node.updated_at = now;
      continue;
    }
    node.state = 'ready';
    if (String(node.blocked_reason ?? '').startsWith('cross_intent_review_required:')) {
      node.blocked_reason = null;
    }
    node.updated_at = now;
  }

  if (dag.status !== 'cancelled') {
    const allTerminal = dag.nodes.length > 0 && dag.nodes.every(n => TERMINAL_NODE_STATES.has(n.state));
    if (allTerminal) {
      dag.status = dag.nodes.some(n => n.state === 'passed') ? 'completed' : 'cancelled';
      dag.paused_reason = null;
    }
  }
  dag.updated_at = now;
  return dag;
}

function failNode(dag, node, reason, now = Date.now()) {
  node.state = 'failed';
  node.failure_reason = reason;
  node.blocked_reason = null;
  node.updated_at = now;
  const paused = pauseDescendants(dag, node.id, `upstream_failed:${node.id}`, now);
  recomputeDagStates(dag, now);
  return { changed: true, paused };
}

function passNode(dag, node, passReason, now = Date.now()) {
  node.state = 'passed';
  node.pass_reason = passReason;
  node.blocked_reason = null;
  node.failure_reason = null;
  node.updated_at = now;
  const unlocked = unlockUpstreamPausedNodes(dag, node.id, now);
  recomputeDagStates(dag, now);
  return { changed: true, unlocked };
}

export function applyExecutionSettled(dag, nodeId, job, {
  settled = null,
  autoVerifyMode = 'flagged',
  verifyPaused = false,
  hasActiveAutoResolve = false,
  hasWorktreeConflict = false,
  outOfScopeFn = null,
  now = Date.now(),
} = {}) {
  const node = nodeById(dag, nodeId);
  if (!node) return { changed: false };
  // M4a：终态节点（cancelled）绝不复活
  if (node.state === 'cancelled') {
    return { changed: false, ignored: 'terminal_cancelled' };
  }
  const parentId = job?.context?.continuation?.parent_job_id ?? job?.parent_job_id ?? null;
  // M8b：同步完工的新返工轮次可能在 onDagContinuationStarted 之前到达，按父子链认领为新轮次
  const isNewContinuation = Boolean(
    job?.job_id && node.active_job_id && node.active_job_id !== job.job_id &&
    !node.job_history.includes(job.job_id) && parentId &&
    (parentId === node.active_job_id || node.job_history.includes(parentId)),
  );
  // 忽略已被后续返工轮次替代的旧 job
  if (node.active_job_id && job?.job_id && node.active_job_id !== job.job_id && !isNewContinuation) {
    return { changed: false, ignored: 'superseded_job' };
  }
  const directDelivered = job?.error_kind === 'model_refused' && job?.verification_status === 'accepted_deviations' &&
    job?.verification?.planner_resolution?.outcome === 'direct_delivered';
  // M4a / M4d：同一轮次已过执行结算态（verifying / awaiting_review / passed / failed）后，重放事件不得回退或破坏状态
  if (!isNewContinuation && node.active_job_id === job?.job_id && !(verifyPaused && node.state === 'awaiting_review') &&
      !(directDelivered && node.state === 'failed') &&
      ['verifying', 'awaiting_review', 'passed', 'failed'].includes(node.state)) {
    return { changed: false, ignored: node.state === 'passed' ? 'already_passed' : 'already_settled' };
  }
  if (isNewContinuation) {
    node.verify_job_id = null;
    node.verify_status = null;
    node.reviewed_status = null;
    node.worktree_settled = false;
  }
  if (job?.job_id) {
    node.active_job_id = job.job_id;
    if (!node.job_history.includes(job.job_id)) node.job_history.push(job.job_id);
  }
  node.dispatch_token = null;
  node.dispatch_attempt_at = null;
  node.updated_at = now;

  const status = job?.execution_status ?? job?.status;
  if (status === 'cancelled') {
    node.state = 'cancelled';
    node.failure_reason = 'cancelled';
    const paused = pauseDescendants(dag, node.id, `upstream_cancelled:${node.id}`, now);
    recomputeDagStates(dag, now);
    return { changed: true, paused };
  }
  if (status === 'failed') {
    if (job?.fallback?.job_id) {
      return applyContinuationStarted(dag, job.job_id, job.fallback.job_id, now);
    }
    if (directDelivered) {
      return applyReviewRecorded(dag, job.job_id, job.verification_status, {
        hasWorktreeConflict,
        hasActiveAutoResolve,
        reportAccepted: job.verification.planner_resolution.report_accepted === true,
        now,
      });
    }
    return failNode(dag, node, String(job?.error_kind || job?.error || 'execution_failed'), now);
  }
  if (status !== 'completed') {
    return { changed: false };
  }

  // 防护 §4.1 #4 / M3：并回冲突 / 提交错误 / 合并错误 / 保留槽位 / 自动解冲突进行中，绝不放行下游！
  const settleBlocked = Boolean(hasWorktreeConflict) || Boolean(hasActiveAutoResolve) ||
    settled?.skipAutoVerify === true || Boolean(settled?.autoResolveTrigger) || Boolean(settled?.autoResolveFailure) ||
    Boolean(job?.worktree_commit_error) || Boolean(job?.needs_manual_review) ||
    (typeof settled?.line === 'string' && settled.line.includes('并回出错'));
  if (settleBlocked) {
    node.worktree_settled = false;
    const reason = hasActiveAutoResolve || settled?.autoResolveTrigger
      ? 'worktree_conflict_auto_resolving'
      : (job?.worktree_commit_error ? 'worktree_commit_error' : 'worktree_conflict');
    return failNode(dag, node, reason, now);
  }
  node.worktree_settled = true;

  const report = job?.report ?? job?.structured;
  if (job?.report_status === 'invalid' || job?.report_status === 'missing' || !validReport(report)) {
    return failNode(dag, node, `invalid_report:${job?.report_status ?? 'malformed'}`, now);
  }

  const attention = hasSourceAttention(job, outOfScopeFn);
  node.source_has_attention = attention;

  if (verifyPaused && !job.auto_verify?.job_id) {
    node.verify_status = PAUSED_REVIEW;
    const acceptance = job.context?.acceptance ?? node.spec.acceptance;
    if (attention || !acceptance.every((_, index) => reportRowOf(acceptance, report.criteria, index + 1)?.status === 'met')) {
      return failNode(dag, node, 'needs_attention_or_blocked', now);
    }
    return passNode(dag, node, 'report_accepted', now);
  }

  // 若此前核验单已全 met 到达且在等待执行单并回结算（M3a 乱序），并回干净且原单干净时直接通过
  if (node.verify_status === 'passed_awaiting_settle' && !attention && !job?.auto_verify?.job_id) {
    node.verify_status = 'passed';
    return passNode(dag, node, 'verify_passed', now);
  }

  // 若已自动派出独立核验单，进入 verifying 等待核验结果
  if (job?.auto_verify?.job_id) {
    node.state = 'verifying';
    node.verify_job_id = job.auto_verify.job_id;
    node.verify_status = 'running';
    node.blocked_reason = null;
    node.failure_reason = null;
    recomputeDagStates(dag, now);
    return { changed: true, verifying: node.verify_job_id };
  }

  // 低风险分级跳过核验（仅当未标 force_high_risk、全局 autoVerify 未关闭且原单干净）
  if (job?.auto_verify?.risk_tier_skipped === true) {
    if (!node.force_high_risk && autoVerifyMode !== 'off' && !attention) {
      return passNode(dag, node, 'risk_tier_skipped', now);
    }
    node.state = 'awaiting_review';
    node.blocked_reason = 'awaiting_review';
    recomputeDagStates(dag, now);
    return { changed: true };
  }

  // 只读单：无 must_verify、无自标问题/阻塞即直接放行；有 flagged/blocker 则暂停下游
  if (node.spec.write === false) {
    const hasHardFlag = flaggedCriteria(job).length > 0 || (Array.isArray(report?.blockers) && report.blockers.length > 0);
    if (hasHardFlag) return failNode(dag, node, 'readonly_flagged_or_blocked', now);
    if ((Array.isArray(node.spec.must_verify) && node.spec.must_verify.length > 0) || attention) {
      node.state = 'awaiting_review';
      node.blocked_reason = 'awaiting_review';
      recomputeDagStates(dag, now);
      return { changed: true };
    }
    return passNode(dag, node, 'readonly_completed', now);
  }

  // 写单但未派出核验单（如 autoVerify=off 或受阻无产物）：fail-closed，不自动放行下游
  const hasHardFlag = flaggedCriteria(job).length > 0 || (Array.isArray(report?.blockers) && report.blockers.length > 0);
  if (hasHardFlag) return failNode(dag, node, 'needs_attention_or_blocked', now);
  node.state = 'awaiting_review';
  node.blocked_reason = 'awaiting_review';
  recomputeDagStates(dag, now);
  return { changed: true };
}

export function applyVerificationSettled(dag, nodeId, verifyJob, sourceJob, {
  hasActiveAutoResolve = false,
  hasWorktreeConflict = false,
  outOfScopeFn = null,
  now = Date.now(),
} = {}) {
  const node = nodeById(dag, nodeId);
  if (!node) return { changed: false };
  // M4a / M4c：终态（cancelled / passed）、已 failed 或已记 needs_changes 的节点绝不被核验单覆盖
  if (node.state === 'cancelled') return { changed: false, ignored: 'terminal_cancelled' };
  if (node.state === 'passed') return { changed: false, ignored: 'already_passed' };
  if (node.reviewed_status === 'needs_changes') {
    return { changed: false, ignored: 'review_needs_changes' };
  }
  if (node.state === 'failed') return { changed: false, ignored: 'node_already_failed' };
  const targetJobId = verifyJob?.context?.verification_of;
  if (targetJobId && node.active_job_id && targetJobId !== node.active_job_id) {
    return { changed: false, ignored: 'stale_verification' };
  }
  if (node.verify_job_id && verifyJob?.job_id && node.verify_job_id !== verifyJob.job_id) {
    return { changed: false, ignored: 'stale_verification' };
  }
  if (!sourceJob || (sourceJob.execution_status ?? sourceJob.status) === 'unknown') {
    return { changed: false, ignored: 'source_unavailable' };
  }
  if (sourceJob.job_id && sourceJob.job_id === node.active_job_id &&
      [...CLOSED, 'needs_changes'].includes(sourceJob.verification_status)) {
    return applyReviewRecorded(dag, sourceJob.job_id, sourceJob.verification_status, { hasActiveAutoResolve, hasWorktreeConflict, now });
  }
  if (verifyJob?.job_id) node.verify_job_id = verifyJob.job_id;
  node.updated_at = now;

  // M3：任何 worktree 冲突/未并回/保留槽位或活跃自动解冲突均阻断放行
  if (hasWorktreeConflict || hasActiveAutoResolve) {
    node.verify_status = hasActiveAutoResolve ? 'blocked_auto_resolve' : 'blocked_worktree';
    const reason = hasActiveAutoResolve ? 'worktree_conflict_auto_resolving' : 'worktree_conflict';
    return { ...failNode(dag, node, reason, now), verdict: { ok: false, verifyClean: false, reason } };
  }

  const verdict = isVerifyJobCleanPass(verifyJob, sourceJob, { hasActiveAutoResolve, outOfScopeFn });
  if (verdict.ok) {
    // M3a：写单尚未完成执行/并回结算（仍处 running 且 worktree_settled !== true）时，绝不提前放行下游
    if (node.spec.write === true && node.state === 'running' && node.worktree_settled !== true) {
      node.verify_status = 'passed_awaiting_settle';
      node.updated_at = now;
      return { changed: true, verdict, deferred: 'awaiting_worktree_settle' };
    }
    node.verify_status = 'passed';
    return { ...passNode(dag, node, 'verify_passed', now), verdict };
  }
  if (verdict.verifyClean && verdict.reason === 'source_needs_attention') {
    node.state = 'awaiting_review';
    node.verify_status = 'passed_needs_review';
    node.blocked_reason = 'awaiting_review';
    recomputeDagStates(dag, now);
    return { changed: true, verdict };
  }
  node.verify_status = 'failed';
  return { ...failNode(dag, node, verdict.reason, now), verdict };
}

export function applyReviewRecorded(dag, jobId, status, optsOrNow = {}) {
  const opts = typeof optsOrNow === 'number' ? { now: optsOrNow } : (optsOrNow ?? {});
  const { hasWorktreeConflict = false, hasActiveAutoResolve = false, reportAccepted = false, now = Date.now() } = opts;
  const node = findExecNodeByJobId(dag, jobId);
  const unlocked = [];
  let changed = false;

  // M4a / M4b：cancelled 节点不可复活；非当前活跃轮次（active_job_id !== jobId）的旧复核一律忽略
  const activeMatch = Boolean(node && node.state !== 'cancelled' && (!node.active_job_id || node.active_job_id === jobId));

  if (activeMatch && CLOSED.includes(status)) {
    // M3c：存在 worktree 冲突/未并回/保留槽位或活跃自动解冲突时，codex_review 不得放行下游
    if (hasWorktreeConflict || hasActiveAutoResolve) {
      const reason = hasActiveAutoResolve ? 'worktree_conflict_auto_resolving' : 'worktree_conflict';
      failNode(dag, node, reason, now);
      changed = true;
    } else {
      node.reviewed_status = status;
      if (status === 'report_accepted' || reportAccepted) node.verify_status = PAUSED_REVIEW;
      const res = passNode(dag, node, 'reviewed', now);
      unlocked.push(...res.unlocked);
      changed = true;
    }
  } else if (activeMatch && status === 'needs_changes') {
    node.reviewed_status = 'needs_changes';
    failNode(dag, node, 'review_needs_changes', now);
    changed = true;
  }

  // 规划端完成任意 codex_review（含图外旧单）都可能解除 closeout_guard / SPECULATIVE_DEPTH 暂停
  if (CLOSED.includes(status)) {
    for (const candidate of dag.nodes) {
      if (candidate.state === 'paused' && candidate.blocked_reason === 'closeout_guard') {
        candidate.state = 'pending';
        candidate.blocked_reason = null;
        candidate.last_error = null;
        candidate.updated_at = now;
        unlocked.push(candidate.id);
        changed = true;
      }
    }
  }

  if (changed) recomputeDagStates(dag, now);
  return { changed, nodeId: node?.id ?? null, unlocked };
}

export function applyContinuationStarted(dag, parentJobId, newJobId, now = Date.now()) {
  if (!dag || !parentJobId || !newJobId) return { changed: false };
  // M8a：仅匹配执行单（active_job_id / job_history），绝不匹配 verify_job_id
  const node = findExecNodeByJobId(dag, parentJobId);
  if (!node) return { changed: false };
  if (node.state === 'cancelled') return { changed: false, ignored: 'terminal_cancelled' };
  // M8b：若同步完工的返工单已先一步由 applyExecutionSettled 推进到终态/核验态，不得覆写回 running
  if (node.active_job_id === newJobId && node.job_history.includes(newJobId) && !['running', 'dispatching'].includes(node.state)) {
    return { changed: false, ignored: 'already_settled', nodeId: node.id };
  }
  if (!node.job_history.includes(parentJobId)) node.job_history.push(parentJobId);
  if (!node.job_history.includes(newJobId)) node.job_history.push(newJobId);
  node.active_job_id = newJobId;
  node.state = 'running';
  node.verify_job_id = null;
  node.verify_status = null;
  node.reviewed_status = null;
  node.worktree_settled = false;
  node.failure_reason = null;
  node.blocked_reason = null;
  node.dispatch_token = null;
  node.dispatch_attempt_at = null;
  node.updated_at = now;
  dag.updated_at = now;
  return { changed: true, nodeId: node.id };
}

export function applyVerificationFallbackStarted(dag, targetExecJobId, oldVerifyJobId, newVerifyJobId, now = Date.now()) {
  if (!dag || !newVerifyJobId) return { changed: false };
  const node = dag.nodes.find(n => (targetExecJobId && n.active_job_id === targetExecJobId) ||
    (oldVerifyJobId && n.verify_job_id === oldVerifyJobId));
  if (!node) return { changed: false };
  if (node.state === 'cancelled' || node.state === 'passed') return { changed: false, ignored: 'terminal' };
  if (targetExecJobId && node.active_job_id && node.active_job_id !== targetExecJobId) {
    return { changed: false, ignored: 'stale_verification' };
  }
  node.verify_job_id = newVerifyJobId;
  node.verify_status = 'running';
  node.state = 'verifying';
  node.failure_reason = null;
  node.blocked_reason = null;
  node.updated_at = now;
  dag.updated_at = now;
  return { changed: true, nodeId: node.id };
}

export function applyCancelDag(dag, nodeIds = null, now = Date.now()) {
  const runningToCancel = [];
  if (Array.isArray(nodeIds) && nodeIds.length > 0) {
    const byId = new Map(dag.nodes.map(n => [n.id, n]));
    for (const id of nodeIds) {
      if (!byId.has(id)) throw new Error(`codex_dag(cancel): 找不到节点 ${id}。`);
    }
    for (const id of nodeIds) {
      const node = byId.get(id);
      if (node.state === 'passed' || node.state === 'cancelled') continue;
      if ((node.state === 'running' || node.state === 'verifying') && node.active_job_id) {
        runningToCancel.push(node.state === 'verifying' && node.verify_job_id ? node.verify_job_id : node.active_job_id);
      }
      node.state = 'cancelled';
      node.blocked_reason = 'cancelled_by_planner';
      node.updated_at = now;
      pauseDescendants(dag, node.id, `upstream_cancelled:${node.id}`, now);
    }
    recomputeDagStates(dag, now);
    return { runningToCancel };
  }

  for (const node of dag.nodes) {
    if (node.state === 'passed' || node.state === 'cancelled') continue;
    if ((node.state === 'running' || node.state === 'verifying') && node.active_job_id) {
      runningToCancel.push(node.active_job_id);
      if (node.state === 'verifying' && node.verify_job_id) runningToCancel.push(node.verify_job_id);
    }
    node.state = 'cancelled';
    node.blocked_reason = 'dag_cancelled';
    node.updated_at = now;
  }
  dag.status = 'cancelled';
  dag.paused_reason = null;
  dag.updated_at = now;
  return { runningToCancel: [...new Set(runningToCancel)] };
}

export function applyResumeDag(dag, nodeIds = null, { now = Date.now() } = {}) {
  if (dag.status === 'completed' || dag.status === 'cancelled') {
    throw new Error(`codex_dag(resume): DAG ${dag.dag_id} 已终结（${dag.status}），无法恢复。`);
  }
  const resumed = [];
  if (dag.status === 'paused') {
    dag.status = 'active';
    dag.paused_reason = null;
    dag.resumed_at = now;
  }
  const targets = Array.isArray(nodeIds) && nodeIds.length > 0
    ? nodeIds.map(id => {
      const n = nodeById(dag, id);
      if (!n) throw new Error(`codex_dag(resume): 找不到节点 ${id}。`);
      return n;
    })
    : dag.nodes;

  for (const node of targets) {
    if (node.state === 'ready' && node.retry_at) {
      delete node.retry_at;
      delete node.quota_retry_engine;
      resumed.push(node.id);
      continue;
    }
    if (node.state !== 'paused') continue;
    if (String(node.blocked_reason ?? '').startsWith('upstream_failed:') ||
        String(node.blocked_reason ?? '').startsWith('upstream_cancelled:')) {
      // 上游仍未通过时不允许跳过依赖直接放行
      const upId = node.blocked_reason.split(':')[1];
      const up = nodeById(dag, upId);
      if (up && up.state !== 'passed') continue;
    }
    node.state = 'pending';
    node.blocked_reason = null;
    node.last_error = null;
    node.updated_at = now;
    resumed.push(node.id);
  }
  recomputeDagStates(dag, now);
  return { resumed };
}

/**
 * 格式化 `codex_dag(action="status")` 输出（紧凑单行表，不回传冗长 task 正文）。
 */
export function formatDagStatus(dag, { verbose = false, nodeIds = null, recentlyDispatched = [] } = {}) {
  if (!dag) return '当前会话没有活跃的任务依赖图（DAG）。';
  const counts = {};
  for (const n of dag.nodes) counts[n.state] = (counts[n.state] ?? 0) + 1;
  const header = `DAG ${dag.dag_id}${dag.title ? ` · ${dag.title}` : ''} [${dag.status}${dag.paused_reason ? `:${dag.paused_reason}` : ''}] (rev ${dag.revision}, 共 ${dag.nodes.length} 节点)`;
  const dist = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' · ');
  const filter = Array.isArray(nodeIds) && nodeIds.length ? new Set(nodeIds) : null;
  const selected = filter ? dag.nodes.filter(n => filter.has(n.id)) : dag.nodes;
  const lines = [header, `分布：${dist}`];
  for (const n of selected) {
    const deps = n.depends_on.length ? `deps=[${n.depends_on.join(',')}]` : 'root';
    const jobPart = n.active_job_id ? `job=${n.active_job_id}` : '-';
    const verifyPart = n.verify_status === PAUSED_REVIEW ? PAUSED_REVIEW :
      n.verify_job_id ? `verify=${n.verify_job_id}(${n.verify_status ?? 'running'})` : (n.pass_reason ? `via=${n.pass_reason}` : '-');
    const reason = n.blocked_reason || n.failure_reason || '';
    const extra = verbose && n.job_history.length > 1 ? ` history=[${n.job_history.join('→')}]` : '';
    const errPart = verbose && n.last_error ? ` err=${n.last_error.slice(0, 120)}` : '';
    lines.push(`- ${n.id} | ${n.state} | ${jobPart} | ${verifyPart} | ${deps}${reason ? ` | ${reason}` : ''}${extra}${errPart}`);
  }
  const paused = dag.nodes.filter(n => n.state === 'paused').map(n => n.id);
  if (paused.length) {
    lines.push(`暂停节点 [${paused.join(', ')}]：勿在图外重复手工派发，不需要时用 codex_dag(action="cancel") 取消对应节点。`);
  }
  return [...lines, ...dispatchWarnings(recentlyDispatched)].join('\n');
}

function dispatchWarnings(dispatched) {
  return dispatched.filter(d => d.retained_warning).map(d => `节点 ${d.node_id}（${d.job_id}）${d.retained_warning}`);
}

/**
 * 附在任务完成回执末尾的紧凑 DAG 进度块（≤10 行、≤600 字符，含防重复手工派发提示）。
 */
export function formatDagCompactProgress(dag, { recentlyDispatched = [] } = {}) {
  if (!dag) return '';
  const count = (states) => dag.nodes.filter(n => states.includes(n.state)).length;
  const passed = count(['passed']);
  const verifying = count(['verifying']);
  const running = count(['running', 'dispatching']);
  const waiting = count(['pending', 'ready']);
  const attention = count(['failed', 'paused', 'awaiting_review']);

  const lines = [
    `--- DAG 进度 (${dag.dag_id}${dag.title ? ` · ${dag.title}` : ''}) ---`,
    `进度 ${dag.nodes.length}：通过 ${passed} · 核验中 ${verifying} · 运行中 ${running} · 待派 ${waiting} · 暂停/异常 ${attention}`,
  ];
  if (recentlyDispatched.length) {
    lines.push(`刚派发：${recentlyDispatched.map(d => `${d.node_id}→${d.job_id}`).join('、')}`);
  }
  const failedNodes = dag.nodes.filter(n => n.state === 'failed');
  for (const fn of failedNodes.slice(0, 3)) {
    const pausedDown = getDescendants(dag, fn.id).filter(id => nodeById(dag, id)?.state === 'paused');
    const downPart = pausedDown.length ? `，已暂停下游 [${pausedDown.join(', ')}]` : '';
    const act = fn.active_job_id ? `用 codex_continue("${fn.active_job_id}") 返工` : '检查后重试或取消';
    lines.push(`需处理：${fn.id}(${fn.active_job_id ?? '-'}) ${fn.failure_reason ?? 'failed'}${downPart} → ${act}`);
  }
  const awaitingNodes = dag.nodes.filter(n => n.state === 'awaiting_review');
  if (awaitingNodes.length) {
    lines.push(`待复核：${awaitingNodes.slice(0, 3).map(n => `${n.id}(${n.active_job_id ?? '-'})`).join('、')} → 请调 codex_review 结案后继续`);
  }
  const pausedNodes = dag.nodes.filter(n => n.state === 'paused');
  if (pausedNodes.length) {
    const closeoutPaused = pausedNodes.filter(n => n.blocked_reason === 'closeout_guard');
    if (closeoutPaused.length) {
      lines.push(`收尾护栏暂缓：[${closeoutPaused.map(n => n.id).join(', ')}] → 先完成待收尾单的 codex_review 后自动续派`);
    }
    lines.push(`已暂停：[${pausedNodes.map(n => n.id).join(', ')}]；勿在图外重复手工派发，不需要时用 codex_dag(action='cancel') 取消对应节点`);
  }
  if (dag.status === 'paused' && dag.paused_reason === 'user_stopped') {
    lines.push('整图已因用户叫停暂停：确认继续后调 codex_dag(action="resume") 恢复。');
  }
  const clipped = lines.slice(0, 10).join('\n');
  const progress = clipped.length <= 600 ? clipped : `${clipped.slice(0, 597)}...`;
  return [progress, ...dispatchWarnings(recentlyDispatched)].join('\n');
}

/**
 * 持久化存储：`<stateDirectory>/dags/<owner>.json`，原子写盘 + 单会话串行内存锁 + 交接别名迁移 + revision 单调递增。
 */
const MIGRATED_FROM = Symbol('dagMigratedFrom');

export function createDagStore({ directory, aliases, logger = null, isDisposed = null } = {}) {
  const dagsDir = directory ? path.join(directory, 'dags') : null;
  const locks = new Map();
  const activeOwners = new Set();

  const canonicalOwner = (owner) => {
    if (!owner) return null;
    return (aliases ? lastSuccessor(aliases, owner) : undefined) ?? owner;
  };

  const fileFor = (owner) => {
    if (!dagsDir || !validSessionId(owner)) return null;
    return path.join(dagsDir, `${owner}.json`);
  };

  const readFileSafe = (file) => {
    if (!file) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (error) {
      if (error.code !== 'ENOENT') logger?.warn?.(`[codex-conductor] 读取 DAG 文件 ${file} 失败：${error.message}`);
    }
    return null;
  };

  // 启动时扫描一次 dags/ 初始化 activeOwners 缓存，无活跃图时定时器零 I/O。
  const refreshActiveOwnersCache = () => {
    activeOwners.clear();
    if (!dagsDir) return;
    let names = [];
    try { names = fs.readdirSync(dagsDir); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const owner = name.slice(0, -5);
      if (!validSessionId(owner)) continue;
      const doc = readFileSafe(path.join(dagsDir, name));
      if (doc?.active && ACTIVE_DAG_STATUSES.has(doc.active.status)) {
        activeOwners.add(canonicalOwner(owner) ?? owner);
      }
    }
  };
  refreshActiveOwnersCache();

  const withLock = (owner, fn) => {
    const key = canonicalOwner(owner) ?? '__default__';
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    locks.set(key, next.catch(() => {}));
    return next;
  };

  const loadRawForOwner = (owner) => {
    const canon = canonicalOwner(owner);
    if (!canon) return { owner: null, doc: { active: null, archived: [] }, migratedFrom: null };
    const ownFile = fileFor(canon);
    const ownDoc = readFileSafe(ownFile);
    if (ownDoc) {
      return { owner: canon, doc: { active: ownDoc.active ?? null, archived: Array.isArray(ownDoc.archived) ? ownDoc.archived : [] }, migratedFrom: null };
    }
    // 沿交接链查找前任的 DAG 文件（防 §4.2 #3 孤儿图）
    const chain = aliases?.owners?.(canon) ?? [canon];
    for (const prev of chain) {
      if (prev === canon) continue;
      const prevFile = fileFor(prev);
      const prevDoc = readFileSafe(prevFile);
      if (prevDoc) {
        if (prevDoc.active) prevDoc.active.owner = canon;
        const doc = { active: prevDoc.active ?? null, archived: Array.isArray(prevDoc.archived) ? prevDoc.archived : [] };
        doc[MIGRATED_FROM] = prevFile;
        return { owner: canon, doc, migratedFrom: prevFile };
      }
    }
    return { owner: canon, doc: { active: null, archived: [] }, migratedFrom: null };
  };

  const saveDoc = (owner, doc, { expectedRevision, migratedFrom = null } = {}) => {
    // M7：已卸载旧实例绝不允许写盘
    if (isDisposed?.()) return doc;
    const canon = canonicalOwner(owner);
    const file = fileFor(canon);
    if (!file) throw new Error('codex_dag: 缺少有效的会话 ID 或插件状态目录，无法持久化 DAG。');
    const sourceFile = migratedFrom ?? doc?.[MIGRATED_FROM] ?? null;
    if (expectedRevision !== undefined && doc.active) {
      const currentOnDisk = readFileSafe(file) ?? (sourceFile ? readFileSafe(sourceFile) : null);
      const diskRev = currentOnDisk?.active?.revision;
      if (Number.isFinite(diskRev) && diskRev > expectedRevision) {
        throw new Error(`codex_dag: 检测到并发状态修订冲突（期望 rev ${expectedRevision}，磁盘已为 rev ${diskRev}）。`);
      }
    }
    if (doc.active) {
      doc.active.owner = canon;
      doc.active.revision = (Number.isFinite(doc.active.revision) ? doc.active.revision : 0) + 1;
      doc.active.updated_at = Date.now();
    }
    fs.mkdirSync(dagsDir, { recursive: true });
    writeJsonAtomic(file, { owner: canon, active: doc.active ?? null, archived: (doc.archived ?? []).slice(-MAX_ARCHIVED_DAGS) });
    if (sourceFile && sourceFile !== file) {
      try { fs.rmSync(sourceFile, { force: true }); } catch {}
      if (doc && Object.prototype.hasOwnProperty.call(doc, MIGRATED_FROM)) delete doc[MIGRATED_FROM];
    }
    if (doc.active && ACTIVE_DAG_STATUSES.has(doc.active.status)) {
      activeOwners.add(canon);
    } else {
      activeOwners.delete(canon);
      for (const prev of aliases?.owners?.(canon) ?? []) activeOwners.delete(prev);
    }
    return doc;
  };

  // M10b：纯只读 load() 绝不写盘、绝不删旧文件、绝不递增 revision；交接迁移只在持锁 saveDoc 时落盘。
  const load = (owner) => loadRawForOwner(owner).doc;

  const getActive = (owner) => {
    const doc = load(owner);
    if (!doc.active || !ACTIVE_DAG_STATUSES.has(doc.active.status)) return null;
    return doc.active;
  };

  const getByIdOrActive = (owner, dagId = null) => {
    const doc = load(owner);
    if (!dagId) return doc.active ?? doc.archived.at(-1) ?? null;
    if (doc.active?.dag_id === dagId) return doc.active;
    return doc.archived.find(d => d.dag_id === dagId) ?? null;
  };

  /**
   * M9：同步检查该会话活跃 DAG 中归属 intentId 的全部未终结节点（含 pending/ready/dispatching/running/verifying/awaiting_review/failed/paused），供 mergeIntentGate 使用。
   */
  const pendingNodesForIntent = (owner, intentId, jobs = null) => {
    if (!owner || !intentId) return [];
    const active = getActive(owner);
    if (!active) return [];
    const reviewedIds = Array.isArray(jobs)
      ? new Set(jobs.filter(j => CLOSED.includes(j?.verification_status)).map(j => j.job_id))
      : null;
    return active.nodes
      .filter(n => n.intent_id === intentId && UNFINISHED_GOAL_NODE_STATES.has(n.state) &&
        !(n.state === 'awaiting_review' && n.active_job_id && reviewedIds?.has(n.active_job_id)))
      .map(n => n.id);
  };

  /**
   * 结案检查：update_goal(action="complete") 前检查是否有未终结的活跃 DAG。
   */
  const goalRefusal = (owner) => {
    if (!owner) return '';
    const active = getActive(owner);
    if (!active) return '';
    const open = active.nodes.filter(n => UNFINISHED_GOAL_NODE_STATES.has(n.state));
    if (!open.length) return '';
    return `update_goal: 会话目标暂不能标记完成。活跃 DAG ${active.dag_id} 仍有 ${open.length} 个未终结节点（${open.slice(0, 6).map(n => `${n.id}:${n.state}`).join('、')}${open.length > 6 ? ' 等' : ''}）；` +
      '请等待完成或用 codex_dag(action="cancel") 取消不再需要的节点。';
  };

  const listActiveOwners = ({ rescan = false } = {}) => {
    if (rescan) refreshActiveOwnersCache();
    // 交接后把旧 owner 映射到继任 owner 去重
    const resolved = new Set();
    for (const owner of activeOwners) {
      resolved.add(canonicalOwner(owner) ?? owner);
    }
    return [...resolved];
  };

  return {
    dagsDir,
    canonicalOwner,
    withLock,
    load,
    loadRawForOwner,
    saveDoc,
    getActive,
    getByIdOrActive,
    pendingNodesForIntent,
    goalRefusal,
    listActiveOwners,
    refreshActiveOwnersCache,
  };
}
