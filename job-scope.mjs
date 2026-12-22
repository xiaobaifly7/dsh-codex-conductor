import { existsSync, lstatSync, realpathSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const reloadQuery = new URL(import.meta.url).search;
const { getRawFs, rawFs, rawFsp, withinReal, relocate, resolveRealPath, findJunctionEscapes, within, remoteHost } = await import(new URL(`./worktree.mjs${reloadQuery}`, import.meta.url));
const { taskScopePath } = await import(new URL(`./task-prompts.mjs${reloadQuery}`, import.meta.url));
const { under, normPath, wslPath } = await import(new URL(`./guard.mjs${reloadQuery}`, import.meta.url));
const { flaggedCriteria } = await import(new URL(`./closeout.mjs${reloadQuery}`, import.meta.url));

const currentRawFs = () => getRawFs?.().fs ?? rawFs;
const currentRawFsp = () => getRawFs?.().fsp ?? rawFsp;
const rawExistsSync = (p) => (currentRawFs()?.existsSync ?? existsSync)(p);
const rawLstatSync = (...args) => (currentRawFs()?.lstatSync ?? lstatSync)(...args);
const rawRealpathSync = (...args) => (currentRawFs()?.realpathSync ?? realpathSync)(...args);
const rawReadFileSync = (...args) => (currentRawFs()?.readFileSync ?? readFileSync)(...args);

// 不在 scope 内的改动；没给 scope 或 runner 没给出改动清单时返回 undefined
export function outOfScope(value, cwd, scope) {
  if (!scope?.length || !Array.isArray(value.files_changed)) return undefined;
  const roots = scope.map(p => taskScopePath(cwd, p));
  const outside = value.files_changed.map(f => f.path).filter(p => !roots.some(r => under(taskScopePath(cwd, p), r)));
  return Array.isArray(value.out_of_scope) ? [...new Set([...value.out_of_scope, ...outside])] : outside;
}

function logicalLockPath(p, routing) {
  if (typeof p !== 'string' || !routing?.worktree_path || !routing?.worktree_lock_base) return p;
  return withinReal(p, routing.worktree_path) ? normPath(relocate(p, routing.worktree_path, routing.worktree_lock_base)) : p;
}

// 写锁根的主机写成 kali:/etc/x；与 runner 的 _lock_overlap 同口径：两边都写了主机且不同才算不同位置，没写主机的可能在任何机器上。
const withLockHost = (raw, root) => remoteHost(raw) ? `${remoteHost(raw)}:${root}` : root;
const splitLockHost = root => /^([^/:]{2,}):(.+)$/.exec(root)?.slice(1) ?? [undefined, root];
function lockUnder(p, r) {
  const [pHost, pPath] = splitLockHost(p);
  const [rHost, rPath] = splitLockHost(r);
  return !(pHost && rHost && pHost !== rHost) && under(pPath, rPath);
}
// runner 的 scope_paths 与 scope 逐条对应，但不带主机；算写锁时补回来。
const jobLockScope = (job, scope = job.scope) =>
  job.scope_paths?.map((p, i) => remoteHost(scope?.[i]) ? scope[i] : p) ?? scope;

// 与 runner 的 write_lock_roots 同口径：主机访问写单（以及 per-job worktree 下声明了 scope 的沙箱写单）按逻辑路径只锁 scope；
// 共享被忽略目录（worktree_lock_all）、路径穿过 junction 逃出槽位或未写 scope 时锁整个逻辑对话目录；
// writable_roots 和仓库外的 scope 路径不论走哪个分支都并入写锁根目录。
function writeLockRoots(cwd, sandbox, scope, writableRoots, routing = null) {
  const hasLockBase = Boolean(routing?.worktree_path && routing?.worktree_lock_base);
  const declared = (scope ?? []).filter(p => typeof p === 'string' && p.trim());
  const rawScope = declared.filter(p => !remoteHost(p));
  const rawWritable = (writableRoots ?? []).filter(p => typeof p === 'string' && p.trim());
  const physicalLockPath = p => {
    const absolute = taskScopePath(cwd, p);
    const local = process.platform === 'win32' ? absolute : wslPath(absolute);
    return process.platform === 'win32' && /^\/(?!\/)/.test(local)
      ? normPath(local) : normPath(resolveRealPath(local));
  };
  const lockPath = p => {
    const physical = physicalLockPath(p);
    return process.platform === 'win32' && /^\/(?!\/)/.test(physical)
      ? physical : logicalLockPath(physical, routing);
  };
  const extraWritable = [...rawWritable.map(lockPath),
    ...declared.filter(remoteHost).map(p => withLockHost(p, physicalLockPath(p)))];

  if (hasLockBase) {
    const wtPath = routing.worktree_path;
    const wtReal = resolveRealPath(wtPath);
    const escapes = findJunctionEscapes(wtPath, [...rawScope, ...rawWritable], {
      cwd,
      repo: routing.worktree_repo,
      lockBase: routing.worktree_lock_base,
    });
    if (routing.worktree_lock_all === true || escapes.length > 0) {
      const roots = [
        normPath(routing.worktree_lock_base),
        ...(routing.worktree_shared_ignored_roots ?? []).map(normPath),
        ...escapes.map(normPath),
      ];
      for (const p of rawScope) {
        const real = physicalLockPath(p);
        if (!within(real, wtReal)) roots.push(normPath(real));
      }
      roots.push(...extraWritable);
      return [...new Set(roots)];
    }
  }
  if (declared.length && (sandbox === 'danger-full-access' || (sandbox === 'workspace-write' && hasLockBase))) {
    return [...new Set([
      ...rawScope.map(lockPath),
      ...extraWritable,
    ])];
  }
  const cwdReal = resolveRealPath(process.platform === 'win32' ? cwd : wslPath(cwd));
  const externalScope = [];
  for (const p of rawScope) {
    const real = physicalLockPath(p);
    if (!within(real, cwdReal)) externalScope.push(logicalLockPath(normPath(real), routing));
  }
  return [...new Set([
    logicalLockPath(normPath(cwd), routing),
    ...extraWritable,
    ...externalScope,
  ])];
}

const rootsOverlap = (a, b) => Boolean(a && b) && (lockUnder(a, b) || lockUnder(b, a));

// 公共临时/系统根目录：多个不相关并行写单若笼统把裸 `/tmp` 等写进 scope，会在主机写锁上沦为全局互斥串行。
const SHARED_SYSTEM_BROAD_ROOTS = new Set([
  '/tmp', '/var/tmp', '/private/tmp',
  '/etc', '/etc/systemd', '/etc/systemd/system',
  '/var', '/var/backups', '/opt',
  'c:/windows/temp',
]);

// 计算写入单的写锁根与宽根（等于 cwd 或其上级目录，或裸公共临时/系统根目录）。
// 复用 writeLockRoots 的路径规范化与逻辑映射；workspace-write 无 per-job worktree（或 worktree_lock_all）时
// writeLockRoots 会固定锁整个 cwd，此时仅当未写 scope 或显式在 scope/writable_roots 写了宽路径才算宽根。
function broadWriteLockRoots(cwd, sandbox, scope, writableRoots, routing = null) {
  const cwdRoot = logicalLockPath(normPath(cwd), routing);
  if (!cwdRoot) return { roots: [], broadRoots: [] };
  const roots = writeLockRoots(cwd, sandbox, scope, writableRoots, routing);
  const rawScope = (scope ?? []).filter(p => typeof p === 'string' && p.trim());
  const rawWritable = (writableRoots ?? []).filter(p => typeof p === 'string' && p.trim());
  const hasLockBase = Boolean(routing?.worktree_path && routing?.worktree_lock_base);
  const declaredImplicitCwd = rawScope.length > 0 &&
    ((sandbox === 'workspace-write' && !hasLockBase) || routing?.worktree_lock_all === true);
  const isSharedBroad = r => Boolean(r) && SHARED_SYSTEM_BROAD_ROOTS.has(splitLockHost(r)[1].toLowerCase());
  let broadRoots;
  if (declaredImplicitCwd) {
    const declared = [...rawScope, ...rawWritable].map(p => logicalLockPath(taskScopePath(cwd, p), routing));
    broadRoots = roots.filter(r => r && (isSharedBroad(r) || (lockUnder(cwdRoot, r) && declared.some(d => d && under(cwdRoot, d) && lockUnder(d, r)))));
  } else {
    broadRoots = roots.filter(r => r && (isSharedBroad(r) || lockUnder(cwdRoot, r)));
  }
  return { roots, broadRoots };
}

function widensOverlappingScope(previousCwd, original, cwd, requested) {
  if (!original?.length) return false;
  if (!requested?.length && normPath(previousCwd) === normPath(cwd)) return true;
  const before = original.map(p => taskScopePath(previousCwd, p));
  const after = requested?.length ? requested.map(p => taskScopePath(cwd, p)) : [normPath(cwd)];
  return after.some(p => before.some(r => under(p, r) || under(r, p))) &&
    after.some(p => !before.some(r => under(p, r)));
}

const LOW_RISK_DOC_DATA_EXTS = new Set([
  '.md', '.markdown', '.txt', '.rst', '.adoc',
  '.csv', '.tsv', '.pdf', '.docx', '.xlsx', '.pptx',
  '.png', '.jpg', '.jpeg',
]);
export const RISK_TIER_MAX_LOW_RISK_FILES = 5;
export const RISK_TIER_MAX_LOW_RISK_DIFF_BYTES = 100_000;

function isHighRiskJob(job) {
  if (!job || typeof job !== 'object') return false;
  const routing = job.context?.routing;
  return job.high_risk === true || job.risk === 'high' || job.risk_tier === 'high' ||
    job.context?.high_risk === true || job.context?.risk === 'high' || job.context?.risk_tier === 'high' ||
    routing?.high_risk === true || routing?.risk === 'high' || routing?.risk_tier === 'high';
}

function hasDeletedFiles(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.needs_manual_review === true) return true;
  if (Array.isArray(job.unexpected_deletions) && job.unexpected_deletions.length > 0) return true;
  if (Array.isArray(job.files_changed) && job.files_changed.some(f => {
    if (!f || typeof f !== 'object') return false;
    const change = String(f.change ?? f.status ?? f.kind ?? '').toLowerCase();
    return change === 'deleted' || change === 'removed' || change === 'd';
  })) return true;
  return false;
}

function isBulkRewriteJob(job) {
  if (!job || typeof job !== 'object') return false;
  const files = Array.isArray(job.files_changed) ? job.files_changed : [];
  if (Number.isFinite(job.files_changed_total) && job.files_changed_total > files.length) return true;
  if (files.length > RISK_TIER_MAX_LOW_RISK_FILES) return true;
  if (Number.isFinite(job.files_changed_total) && job.files_changed_total > RISK_TIER_MAX_LOW_RISK_FILES) return true;
  if (Number.isFinite(job.diff_files) && job.diff_files > RISK_TIER_MAX_LOW_RISK_FILES) return true;
  if (Number.isFinite(job.diff_bytes) && job.diff_bytes > RISK_TIER_MAX_LOW_RISK_DIFF_BYTES) return true;
  return false;
}

function hasAnyChangedFiles(job) {
  if (!job || typeof job !== 'object') return false;
  if (Array.isArray(job.files_changed) && job.files_changed.length > 0) return true;
  if (Number.isFinite(job.files_changed_total) && job.files_changed_total > 0) return true;
  if (Number.isFinite(job.diff_files) && job.diff_files > 0) return true;
  if (Array.isArray(job.write_paths) && job.write_paths.length > 0) return true;
  if (Array.isArray(job.out_of_scope) && job.out_of_scope.length > 0) return true;
  return false;
}

function jobOutOfScope(job) {
  if (!job || typeof job !== 'object') return [];
  if (Array.isArray(job.out_of_scope)) return job.out_of_scope;
  if (job.cwd && Array.isArray(job.scope_paths)) return outOfScope(job, job.cwd, job.scope_paths) ?? [];
  return [];
}

function allLowRiskDocOrDataFiles(job) {
  if (!Array.isArray(job?.files_changed)) return false;
  if (hasDeletedFiles(job) || isBulkRewriteJob(job)) return false;
  const rawPaths = [
    ...job.files_changed.map(f => typeof f === 'string' ? f : f?.path),
    ...(Array.isArray(job.write_paths) ? job.write_paths : []),
    ...jobOutOfScope(job),
  ];
  if (!rawPaths.length) return false;
  return rawPaths.every(raw => {
    if (typeof raw !== 'string' || !raw.trim()) return false;
    const normalized = raw.trim().replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    if (!parts.length) return false;
    const dirParts = parts.slice(0, -1);
    if (dirParts.some(seg => seg.toLowerCase() === 'test' || seg.toLowerCase() === 'tests')) return false;
    const ext = path.posix.extname(parts[parts.length - 1]).toLowerCase();
    return LOW_RISK_DOC_DATA_EXTS.has(ext);
  });
}

export function autoVerifyRiskSkipReason(job) {
  if (!job || typeof job !== 'object') return '';
  if ((job.execution_status ?? job.status) !== 'completed') return '';
  if (job.worktree_commit_error || job.needs_manual_review) return '';
  if (job.report_status === 'invalid' || job.report_status === 'missing') return '';
  if (Array.isArray(job.context?.must_verify) && job.context.must_verify.length > 0) return '';
  if (isHighRiskJob(job)) return '';
  const report = job.structured ?? job.report;
  if (flaggedCriteria(job).length > 0) return '';
  if (Array.isArray(report?.blockers) && report.blockers.length > 0) return '';
  if (Array.isArray(report?.deviations) && report.deviations.length > 0) return '';
  if (Array.isArray(report?.unresolved) && report.unresolved.length > 0) return '';
  if (jobOutOfScope(job).length > 0) return '';
  if (hasDeletedFiles(job)) return '';
  if (isBulkRewriteJob(job)) return '';
  if (job.context?.write === false) return hasAnyChangedFiles(job) ? '' : '只读单（write=false）';
  if (allLowRiskDocOrDataFiles(job)) return '改动文件全部为非测试目录下的低风险文档或数据产物';
  return '';
}

export function riskTierSampled(jobId, sampleRate) {
  if (typeof jobId !== 'string' || !jobId) return false;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return false;
  if (sampleRate >= 1) return true;
  const fraction = createHash('sha256').update(jobId).digest().readUInt32BE(0) / 0x1_0000_0000;
  return fraction < sampleRate;
}

export {
  rawLstatSync, jobOutOfScope, hasDeletedFiles, isBulkRewriteJob, isHighRiskJob, hasAnyChangedFiles,
  widensOverlappingScope, currentRawFs, writeLockRoots, broadWriteLockRoots, rootsOverlap, lockUnder, withLockHost, jobLockScope, currentRawFsp,
  rawExistsSync, rawRealpathSync, rawReadFileSync,
};
