// 对话 worktree：配置里列出的仓库，新对话的写入单放进本对话专用的 git worktree 执行，核验通过后合并回原分支。
// 合并沿用 dsh-worktree-space 的做法：先试合并，冲突留在 worktree 里解决，原目录有重叠的未提交改动就不合并。
// 被 .gitignore 忽略的资料不进 worktree：忽略的目录用目录联接（junction）接进来，忽略的单个文件用硬链接，都与原目录共用。
import { execFile, spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as nodeFsPromises from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';

// Electron 对 node:fs 打了 ASAR 补丁，会把仓库中忽略的 *.asar 文件伪装成虚拟目录并分配自增假 inode，
// 还会把打开的归档句柄长期缓存在进程内导致 Windows 上删除硬链接报 EBUSY。
// 在 Electron 运行时优先使用 original-fs 访问真实文件系统（绝不修改全局 process.noAsar）；
// 若未能加载 original-fs，绝不静默降级为会误判的 fs，而是告警并强制走保守冲突保留路径。
export function loadRawFs({ versions = process.versions, requireFn = createRequire(import.meta.url), warn = console.warn } = {}) {
  if (versions?.electron) {
    let reason = '';
    try {
      const ofs = requireFn('original-fs');
      if (ofs && typeof ofs.lstatSync === 'function' && ofs.promises) {
        return { fs: ofs, fsp: ofs.promises, degraded: false, reason: null };
      }
      reason = 'original-fs 缺少 rawLstatSync 或 promises 接口';
    } catch (error) {
      reason = error?.message || String(error);
    }
    warn?.(`[codex-conductor] Electron 环境下未能加载 original-fs（${reason}），被忽略文件硬链接核对将按保守冲突路径保留槽位。`);
    return { fs: nodeFs, fsp: nodeFsPromises, degraded: true, reason };
  }
  return { fs: nodeFs, fsp: nodeFsPromises, degraded: false, reason: null };
}

const initialRawFs = loadRawFs();
let rawFs = initialRawFs.fs;
let rawFsp = initialRawFs.fsp;
let rawFsDegraded = initialRawFs.degraded;
let rawFsDegradedReason = initialRawFs.reason;
export { rawFs, rawFsp };
export const getRawFs = () => ({ fs: rawFs, fsp: rawFsp, degraded: rawFsDegraded, reason: rawFsDegradedReason });
export const rawFsStatus = () => ({ degraded: rawFsDegraded, reason: rawFsDegradedReason });
export function configureRawFs(override = null) {
  const next = override === null
    ? initialRawFs
    : (override && typeof override === 'object' && 'fs' in override)
      ? {
        fs: override.fs ?? nodeFs,
        fsp: override.fsp ?? override.fs?.promises ?? nodeFsPromises,
        degraded: Boolean(override.degraded),
        reason: override.reason ?? null,
      }
      : loadRawFs(override);
  rawFs = next.fs;
  rawFsp = next.fsp;
  rawFsDegraded = next.degraded;
  rawFsDegradedReason = next.reason;
  return rawFsStatus();
}

const rawExistsSync = (...args) => rawFs.existsSync(...args);
const rawLstatSync = (...args) => rawFs.lstatSync(...args);
const rawMkdirSync = (...args) => rawFs.mkdirSync(...args);
const rawReadFileSync = (...args) => rawFs.readFileSync(...args);
const rawReadlinkSync = (...args) => rawFs.readlinkSync(...args);
const rawRealpathSync = (...args) => rawFs.realpathSync(...args);
rawRealpathSync.native = (...args) => (rawFs.realpathSync?.native ?? rawFs.realpathSync)(...args);
const rawWriteFileSync = (...args) => rawFs.writeFileSync(...args);
const cp = (...args) => (rawFsp.cp ?? nodeFsPromises.cp)(...args);
const link = (...args) => (rawFsp.link ?? nodeFsPromises.link)(...args);
const readdir = (...args) => (rawFsp.readdir ?? nodeFsPromises.readdir)(...args);
const rename = (...args) => (rawFsp.rename ?? nodeFsPromises.rename)(...args);
const rm = (...args) => (rawFsp.rm ?? nodeFsPromises.rm)(...args);
const rmdir = (...args) => (rawFsp.rmdir ?? nodeFsPromises.rmdir)(...args);
const symlink = (...args) => (rawFsp.symlink ?? nodeFsPromises.symlink)(...args);
const unlink = (...args) => (rawFsp.unlink ?? nodeFsPromises.unlink)(...args);

const GIT_TIMEOUT_MS = 120_000;
// 槽位创建、切换和回收同样可能触发 Git 钩子。限制只随本次补交的异步调用传播。
const plannerGit = new AsyncLocalStorage();
export function withPlannerGit(work) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  return plannerGit.run({ ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }, work);
}
const plannerGitOptions = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'commit.gpgSign=false'];

// git -C <dir> ...：返回 { code, spawnError, stdout, stderr }，不抛错，由调用方判断。
// 超时、信号终止或进程启动失败等非数字退出错误返回 code: -1 且 spawnError: true，避免与 git 正常退出码 1（如引用不存在）混淆。
export function gitRun(dir, args, { timeout = GIT_TIMEOUT_MS, input, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      return resolve({ code: -1, spawnError: true, stdout: '', stderr: 'aborted' });
    }
    // DSH 给的 HOME 不是用户目录，读不到全局的 core.longpaths；worktree 路径更深，不开它会因 260 字符上限检出失败。
    const env = plannerGit.getStore();
    const child = execFile('git', ['-c', 'core.longpaths=true', ...(env ? plannerGitOptions : []), '-C', dir, ...args], {
      env,
      timeout,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      ...(signal ? { signal } : {}),
    }, (error, stdout, stderr) => {
      const spawnError = Boolean(error && (
        error.killed || error.signal || error.name === 'AbortError' || error.code === 'ABORT_ERR' ||
        typeof error.code !== 'number' || !Number.isInteger(error.code)
      ));
      resolve({
        code: error ? (spawnError ? -1 : error.code) : 0,
        spawnError,
        stdout: stdout ?? '',
        stderr: String(stderr || (spawnError ? error.message : '')).trim(),
      });
    });
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      if (typeof input === 'function') input(child);
      else child.stdin.end(input);
    }
  });
}

async function git(dir, args, options) {
  const result = await gitRun(dir, args, options);
  if (result.code) throw new Error(`git ${args[0]} 失败：${result.stderr || `退出码 ${result.code}`}`);
  return result.stdout;
}

const entries = (text) => text.split('\0').filter(Boolean);
export function skipIgnoredPath(rel, linked, dirs = linked) {
  if (linked.has(rel)) return true;
  for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
    if (dirs.has(rel.slice(0, slash))) return true;
  }
  return false;
}

function hasListedChild(sorted, rel) {
  const prefix = `${rel}/`;
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sorted[middle] < prefix) low = middle + 1;
    else high = middle;
  }
  return sorted[low]?.startsWith(prefix) ?? false;
}

const cleanRel = (p) => String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
const relKey = (p) => (process.platform === 'win32' ? cleanRel(p).toLowerCase() : cleanRel(p));

// 严格不跟随任何父级或自身链接，判断 rootDir 下的 rel 本身是否是直接的符号链接/junction。
function isDirectSymlinkInRoot(rootDir, rel, fsOps = rawFs) {
  const lstat = (p) => (fsOps?.lstatSync ? fsOps.lstatSync(p) : rawLstatSync(p));
  const parts = cleanRel(rel).split('/').filter(Boolean);
  if (!parts.length) return false;
  let cur = rootDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try { st = lstat(cur); } catch { return false; }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  const at = path.join(cur, parts[parts.length - 1]);
  try {
    return lstat(at).isSymbolicLink();
  } catch {
    return false;
  }
}

// 仅保留当前在 rootDir 下确实是直接符号链接/junction 的路径，避免已变为真实目录的旧登记路径被当作链接跳过。
function activeDirectLinks(rootDir, candidateLinks = [], fsOps = rawFs) {
  const unique = [...new Set((candidateLinks ?? []).map(cleanRel).filter(Boolean))];
  return unique.filter(rel => isDirectSymlinkInRoot(rootDir, rel, fsOps));
}

// 拆 junction/symlink 必须不跟随链接，绝不影响原仓库目标目录。
async function unlinkJunctionInRoot(rootDir, rel, signal) {
  if (!isDirectSymlinkInRoot(rootDir, rel)) return false;
  const at = path.join(rootDir, ...cleanRel(rel).split('/').filter(Boolean));
  await unlink(at).catch(() => {
    signal?.throwIfAborted();
    return rmdir(at);
  });
  return true;
}

// 判断 worktree 中 rel 的直接符号链接/junction 的目标是否严格落在原仓库 top 目录之内。
function symlinkTargetInsideRepo(top, worktree, rel) {
  if (!isDirectSymlinkInRoot(worktree, rel)) return { ok: false, target: '' };
  const at = path.join(worktree, ...cleanRel(rel).split('/').filter(Boolean));
  let rawTarget;
  try { rawTarget = rawReadlinkSync(at); } catch { return { ok: false, target: '' }; }
  const resolvedTarget = path.resolve(path.dirname(at), rawTarget);
  const ok = withinReal(resolvedTarget, top) && !sameRealPath(resolvedTarget, top);
  return { ok, target: resolvedTarget };
}

// 查 worktree 当前 HEAD 中 git 跟踪的符号链接（mode 120000），拆 junction 时绝不能碰。
async function trackedSymlinksInHead(worktreeDir, runGit = gitRun) {
  const symlinks = new Set();
  const res = await runGit(worktreeDir, ['ls-tree', '-r', '-z', 'HEAD']);
  if (res.code !== 0) return symlinks;
  for (const raw of entries(res.stdout)) {
    const tab = raw.indexOf('\t');
    if (tab < 0) continue;
    const meta = raw.slice(0, tab);
    if (!meta.startsWith('120000 ')) continue;
    const rel = cleanRel(raw.slice(tab + 1));
    if (rel) symlinks.add(relKey(rel));
  }
  return symlinks;
}

// 用 git ls-tree 汇总一个或多个目标提交中所有被跟踪文件路径及其目录前缀。
async function trackedTreeInfo(repo, refs = [], { worktreeDir = null, runGit = gitRun } = {}) {
  const files = new Set();
  const prefixes = new Set();
  const dirs = new Set();
  const seenRefs = new Set();
  const queries = [];
  for (const rawRef of refs) {
    if (!rawRef || typeof rawRef !== 'string') continue;
    const ref = rawRef.trim();
    if (!ref) continue;
    const targetDir = ref === 'WORKTREE_HEAD' && worktreeDir ? worktreeDir : repo;
    const gitRef = ref === 'WORKTREE_HEAD' ? 'HEAD' : ref;
    const qKey = `${targetDir}::${gitRef}`;
    if (seenRefs.has(qKey)) continue;
    seenRefs.add(qKey);
    queries.push({ targetDir, gitRef });
  }
  for (const { targetDir, gitRef } of queries) {
    const res = await runGit(targetDir, ['ls-tree', '-r', '--name-only', '-z', gitRef]);
    if (res.code !== 0) continue;
    for (const raw of entries(res.stdout)) {
      const rel = cleanRel(raw);
      if (!rel) continue;
      const k = relKey(rel);
      files.add(k);
      prefixes.add(k);
      const parts = rel.split('/');
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        prefixes.add(relKey(acc));
        dirs.add(acc);
      }
    }
  }
  return { files, prefixes, dirs };
}

function overlapsTracked(rel, tracked) {
  const cleaned = cleanRel(rel);
  if (!cleaned || !tracked) return false;
  if (tracked.prefixes.has(relKey(cleaned))) return true;
  const parts = cleaned.split('/');
  let acc = '';
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i];
    if (tracked.files.has(relKey(acc))) return true;
  }
  return false;
}

// scope 里 [用户@]主机:/绝对路径 的主机只给 runner 的写锁区分机器，其余检查按裸路径处理；与 runner 的 _REMOTE_PREFIX_RE 同口径。
const REMOTE_HOST = /^\s*([A-Za-z0-9][A-Za-z0-9._@-]{1,63}(?::[A-Za-z0-9][A-Za-z0-9._@-]{1,63})?):(?=\/(?!\/))/;
export const stripRemoteHost = p => typeof p === 'string' ? p.replace(REMOTE_HOST, '') : p;
export const remoteHost = p => REMOTE_HOST.exec(p)?.[1].split(/[:@]/).at(-1).toLowerCase();

export function resolveJobScope(repo, { scope, worktreePath, convPath, cwd, extraRoots = [] }) {
  const roots = [worktreePath, convPath, repo, ...extraRoots]
    .filter(root => typeof root === 'string' && root.trim())
    .map(root => path.resolve(toLocalPath(root)))
    .sort((left, right) => right.length - left.length);
  const directory = path.resolve(toLocalPath(worktreePath || convPath || repo), toLocalPath(cwd || '.'));
  const out = [];
  for (const item of scope?.length ? scope : ['.']) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const full = path.resolve(directory, toLocalPath(stripRemoteHost(item)));
    const root = roots.find(candidate => within(full, candidate));
    if (!root) continue;
    const relative = path.relative(root, full);
    if (relative && roots.some(candidate => within(candidate, full))) continue;
    out.push(cleanRel(relative) || '.');
  }
  return out;
}

function resolveAllowedDeletionSubpaths(repo, options) {
  return resolveJobScope(repo, options).filter(subpath => subpath !== '.');
}

export function matchesAnySubpath(rel, subpaths) {
  if (!Array.isArray(subpaths) || !subpaths.length) return false;
  const rk = relKey(rel);
  if (!rk) return false;
  for (const sub of subpaths) {
    const pk = relKey(sub);
    if (!pk || pk === '.') continue;
    if (rk === pk || rk.startsWith(`${pk}/`)) return true;
  }
  return false;
}

async function checkJobAdditions(repo, base, tip, { scope, jobPath, convPath, cwd, trustedMergeRefs = [] }) {
  const allowed = resolveJobScope(repo, { worktreePath: jobPath, convPath, cwd, scope });
  if (allowed.includes('.')) return null;
  const range = [tip, '--not', base, ...trustedMergeRefs, '--'];
  const names = ['--name-only', '-z', '--no-renames', '--diff-filter=AMT'];
  const failed = result => ({ status: 'merge_error', message: `无法核对任务新增和修改：${result.stderr || result.code}` });
  const changes = await gitRun(repo, ['log', '--format=', '--root', '--no-merges', ...names, ...range]);
  if (changes.code !== 0) return failed(changes);
  const files = new Set(entries(changes.stdout));
  const merges = await gitRun(repo, ['rev-list', '--merges', '--parents', ...range]);
  if (merges.code !== 0) return failed(merges);
  for (const line of merges.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const [commit, ...parents] = line.split(' ');
    let baseline = parents[0];
    if (parents.length === 2) {
      const tree = await gitRun(repo, ['merge-tree', '--write-tree', '--no-messages', ...parents]);
      baseline = tree.stdout.split('\n')[0].trim();
      if (![0, 1].includes(tree.code) || !HEX_OID_RE.test(baseline)) return failed(tree);
    }
    const diff = await gitRun(repo, ['diff', ...names, baseline, commit, '--']);
    if (diff.code !== 0) return failed(diff);
    for (const file of entries(diff.stdout)) files.add(file);
  }
  const outside = [...files].filter(file => !matchesAnySubpath(file, allowed));
  if (!outside.length) return null;
  return {
    status: 'blocked', reason: 'unexpected_changes', files: outside.slice(0, 50), count: outside.length,
    message: '任务提交含交付范围外的新增或修改，保留原分支，需人工复核',
  };
}

export function extractCommitJobId(subject) {
  const match = /^([A-Za-z0-9][A-Za-z0-9_.-]{1,80})(?:\s*[:：]|\s|$)/.exec(String(subject || '').trim());
  return match ? match[1] : null;
}

const HEX_OID_RE = /^[0-9a-f]{40,64}$/i;

async function isAncestorOfAny(repo, sha, refs, cache = new Map()) {
  for (const ref of refs) {
    if (!ref) continue;
    const key = `${sha}::${ref}`;
    if (cache.has(key)) {
      if (cache.get(key)) return true;
      continue;
    }
    const res = await gitRun(repo, ['merge-base', '--is-ancestor', sha, ref]);
    const ok = res.code === 0;
    cache.set(key, ok);
    if (ok) return true;
  }
  return false;
}

async function unionParentDeletions(repo, targetRef, parents) {
  const out = new Set();
  for (const p of parents) {
    const pd = await gitRun(repo, ['diff', '--name-only', '-z', '--diff-filter=D', '--no-renames', p, targetRef]);
    if (pd.code !== 0) {
      throw new Error(`无法检查合并提交 ${String(targetRef).slice(0, 8)} 相对父提交 ${String(p).slice(0, 8)} 的删除清单：${pd.stderr || `退出码 ${pd.code}`}`);
    }
    for (const rel of entries(pd.stdout).map(cleanRel).filter(Boolean)) out.add(rel);
  }
  return [...out];
}

// 用 git merge-tree --write-tree 计算合并提交 M 各父提交的纯合并树作为基准：
// 凡基准树里存在、M 里却缺失的文件，都是 M 本身新引入的删除（拦住 merge 时顺手删主线新增文件或 merge -s ours）。
// 孤立历史（merge-tree 失败）或多父合并（>2）按 fail-closed 退回所有父提交删除并集。
async function computeMergeBaselineDeletions(repo, msha, parents) {
  if (parents.length === 2) {
    const mt = await gitRun(repo, ['merge-tree', '--write-tree', '--no-messages', parents[0], parents[1]]);
    if (mt.code === 0 || mt.code === 1) {
      const baselineTree = (mt.stdout.split('\n')[0] || '').trim();
      if (HEX_OID_RE.test(baselineTree)) {
        const diff = await gitRun(repo, ['diff', '--name-only', '-z', '--diff-filter=D', '--no-renames', baselineTree, msha]);
        if (diff.code !== 0) {
          throw new Error(`无法对比合并基准树与提交 ${msha.slice(0, 8)} 的删除清单：${diff.stderr || `退出码 ${diff.code}`}`);
        }
        return entries(diff.stdout).map(cleanRel).filter(Boolean);
      }
    }
  }
  return unionParentDeletions(repo, msha, parents);
}

async function filterAbsentInTree(repo, ref, relPaths) {
  const unique = [...new Set(relPaths.filter(Boolean))];
  if (!unique.length) return [];
  const present = new Set();
  const chunkSize = 200;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const ls = await gitRun(repo, ['ls-tree', '-z', '--name-only', ref, '--', ...chunk]);
    if (ls.code !== 0) {
      throw new Error(`无法检查提交 ${String(ref).slice(0, 8)} 的文件树：${ls.stderr || `退出码 ${ls.code}`}`);
    }
    for (const rel of entries(ls.stdout).map(cleanRel).filter(Boolean)) present.add(rel);
  }
  return unique.filter(rel => !present.has(rel));
}

// 严格删除护栏（不做任何文本匹配）：
// - 删除仅允许本单 scope 内的非根路径，未声明 scope 时使用本单 cwd。
// - 对话并回 main 模式（传 jobsById）按每笔删除提交的归属判断，找不到对应单时挡下。
export async function findUnexpectedDeletions(repo, baseRef, tipRef, {
  worktreePath, convPath, cwd, roots = [], scope = [], jobsById = null, commitAttribution = null,
  excludeRefs = [],
} = {}) {
  const mbRes = await gitRun(repo, ['merge-base', baseRef, tipRef]);
  if (mbRes.code !== 0) {
    throw new Error(`无法计算 merge-base（${baseRef}..${tipRef}）：${mbRes.stderr || `退出码 ${mbRes.code}`}`);
  }
  const mergeBase = mbRes.stdout.trim();
  if (!mergeBase) return [];

  if (jobsById) {
    const lookupJob = (id) => {
      if (!id) return null;
      return jobsById instanceof Map ? (jobsById.get(id) ?? null) : (jobsById[id] ?? null);
    };
    const lookupAttr = (sha) => {
      if (!sha || !commitAttribution) return null;
      return commitAttribution instanceof Map ? (commitAttribution.get(sha) ?? null) : (commitAttribution[sha] ?? null);
    };
    const unexpected = [];
    const checkCommitDeletions = async (sha, deletedFiles) => {
      if (!deletedFiles.length) return;
      let jobId = null;
      if (commitAttribution) {
        jobId = lookupAttr(sha)?.job_id ?? null;
      } else {
        const subjRes = await gitRun(repo, ['show', '-s', '--format=%s', sha]);
        jobId = subjRes.code === 0 ? extractCommitJobId(subjRes.stdout) : null;
      }
      const job = lookupJob(jobId);
      if (!job) {
        unexpected.push(...deletedFiles);
        return;
      }
      const allowed = resolveAllowedDeletionSubpaths(repo, {
        scope: job.scope,
        worktreePath: job.worktreePath || worktreePath,
        convPath: job.convPath || convPath,
        cwd: job.cwd || job.worktreePath || worktreePath,
        extraRoots: [...(job.roots ?? []), ...roots],
      });
      for (const rel of deletedFiles) {
        if (!matchesAnySubpath(rel, allowed)) unexpected.push(rel);
      }
    };

    const revRes = await gitRun(repo, ['rev-list', '--no-merges', `${mergeBase}..${tipRef}`]);
    if (revRes.code !== 0) {
      throw new Error(`无法列出待并入提交：${revRes.stderr || `退出码 ${revRes.code}`}`);
    }
    const commits = revRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    for (const sha of commits) {
      const dt = await gitRun(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--diff-filter=D', '--no-renames', sha]);
      if (dt.code !== 0) {
        throw new Error(`无法检查提交 ${sha.slice(0, 8)} 的删除清单：${dt.stderr || `退出码 ${dt.code}`}`);
      }
      const del = entries(dt.stdout).map(cleanRel).filter(Boolean);
      await checkCommitDeletions(sha, del);
    }

    // 同步检查合并提交本身相对 merge-tree 纯合并基准树是否新引入了删除（防止合并时顺手删主线新增文件、merge -s ours 或孤立父提交绕过）。
    const mergeRevRes = await gitRun(repo, ['rev-list', '--merges', `${mergeBase}..${tipRef}`]);
    if (mergeRevRes.code !== 0) {
      throw new Error(`无法列出待并入合并提交：${mergeRevRes.stderr || `退出码 ${mergeRevRes.code}`}`);
    }
    const merges = mergeRevRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    for (const msha of merges) {
      const pRes = await gitRun(repo, ['rev-list', '--parents', '-n', '1', msha]);
      if (pRes.code !== 0) {
        throw new Error(`无法读取合并提交 ${msha.slice(0, 8)} 的父提交：${pRes.stderr || `退出码 ${pRes.code}`}`);
      }
      const parents = pRes.stdout.trim().split(/\s+/).slice(1);
      if (parents.length < 2) continue;
      const mergeNewDel = await computeMergeBaselineDeletions(repo, msha, parents);
      if (mergeNewDel.length) await checkCommitDeletions(msha, mergeNewDel);
    }
    return [...new Set(unexpected)];
  }

  const diffRes = await gitRun(repo, ['diff', '--name-only', '-z', '--diff-filter=D', '--no-renames', mergeBase, tipRef]);
  if (diffRes.code !== 0) {
    throw new Error(`无法检查待并入删除清单：${diffRes.stderr || `退出码 ${diffRes.code}`}`);
  }
  const rangeDeleted = entries(diffRes.stdout).map(cleanRel).filter(Boolean);
  let deleted = rangeDeleted;

  const hasMergeRes = await gitRun(repo, ['rev-list', '--merges', '-n', '1', `${mergeBase}..${tipRef}`]);
  if (hasMergeRes.code !== 0) {
    throw new Error(`无法检查待并入范围是否包含合并提交：${hasMergeRes.stderr || `退出码 ${hasMergeRes.code}`}`);
  }
  if (hasMergeRes.stdout.trim()) {
    const validExcludes = [];
    for (const ref of Array.isArray(excludeRefs) ? excludeRefs : []) {
      if (typeof ref !== 'string' || !ref.trim()) continue;
      const chk = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `${ref.trim()}^{commit}`]);
      if (chk.code === 0 && chk.stdout.trim()) validExcludes.push(chk.stdout.trim());
    }
    const candidateDeleted = new Set();
    if (!validExcludes.length) {
      // 未提供可信合并引用（旧 conv 路径等）：保持 466c203 严格口径（不豁免任何合并侧删除），同时补抓合并基准树里存在但 M 丢弃的文件（反例 A）。
      for (const rel of rangeDeleted) candidateDeleted.add(rel);
      const mergeRes = await gitRun(repo, ['rev-list', '--merges', `${mergeBase}..${tipRef}`]);
      if (mergeRes.code !== 0) {
        throw new Error(`无法列出待并入合并提交：${mergeRes.stderr || `退出码 ${mergeRes.code}`}`);
      }
      for (const msha of mergeRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        const pRes = await gitRun(repo, ['rev-list', '--parents', '-n', '1', msha]);
        if (pRes.code !== 0) {
          throw new Error(`无法读取合并提交 ${msha.slice(0, 8)} 的父提交：${pRes.stderr || `退出码 ${pRes.code}`}`);
        }
        const parents = pRes.stdout.trim().split(/\s+/).slice(1);
        if (parents.length < 2) continue;
        for (const rel of await computeMergeBaselineDeletions(repo, msha, parents)) {
          candidateDeleted.add(rel);
        }
      }
      deleted = await filterAbsentInTree(repo, tipRef, [...candidateDeleted]);
    } else {
      // 显式提供可信引用（如主线 baseBranch 或登记过的 sourceCommit）时：
      // 仅豁免确属可信引用祖先的历史删除；所有非可信侧非合并提交与所有合并提交（按 merge-tree 基准树 + 父来源可信校验）均严格检查。
      const notRefs = [mergeBase, ...validExcludes];
      const ancCache = new Map();

      const nonMergeRes = await gitRun(repo, ['rev-list', '--no-merges', tipRef, '--not', ...notRefs]);
      if (nonMergeRes.code !== 0) {
        throw new Error(`无法列出待并入非合并提交：${nonMergeRes.stderr || `退出码 ${nonMergeRes.code}`}`);
      }
      for (const sha of nonMergeRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        const dt = await gitRun(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--diff-filter=D', '--no-renames', sha]);
        if (dt.code !== 0) {
          throw new Error(`无法检查提交 ${sha.slice(0, 8)} 的删除清单：${dt.stderr || `退出码 ${dt.code}`}`);
        }
        for (const rel of entries(dt.stdout).map(cleanRel).filter(Boolean)) {
          candidateDeleted.add(rel);
        }
      }

      const mergeRes = await gitRun(repo, ['rev-list', '--merges', tipRef, '--not', ...notRefs]);
      if (mergeRes.code !== 0) {
        throw new Error(`无法列出待并入合并提交：${mergeRes.stderr || `退出码 ${mergeRes.code}`}`);
      }
      for (const msha of mergeRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        const pRes = await gitRun(repo, ['rev-list', '--parents', '-n', '1', msha]);
        if (pRes.code !== 0) {
          throw new Error(`无法读取合并提交 ${msha.slice(0, 8)} 的父提交：${pRes.stderr || `退出码 ${pRes.code}`}`);
        }
        const parents = pRes.stdout.trim().split(/\s+/).slice(1);
        if (parents.length < 2) continue;
        let allParentsTrusted = true;
        for (const p of parents) {
          const isDescOfBase = await isAncestorOfAny(repo, mergeBase, [p], ancCache);
          const isAncOfTrusted = isDescOfBase || await isAncestorOfAny(repo, p, notRefs, ancCache);
          if (!isAncOfTrusted) {
            allParentsTrusted = false;
            break;
          }
        }
        if (allParentsTrusted) {
          for (const rel of await computeMergeBaselineDeletions(repo, msha, parents)) {
            candidateDeleted.add(rel);
          }
        } else {
          // 合并父提交来源不可信（孤立提交/伪造分支）：一律不豁免该侧删除，fail-closed 检查所有父差异与总删除集。
          for (const rel of await unionParentDeletions(repo, msha, parents)) {
            candidateDeleted.add(rel);
          }
          for (const rel of rangeDeleted) {
            candidateDeleted.add(rel);
          }
        }
      }
      deleted = await filterAbsentInTree(repo, tipRef, [...candidateDeleted]);
    }
  }

  if (!deleted.length) return [];

  const allowed = resolveAllowedDeletionSubpaths(repo, {
    scope,
    worktreePath,
    convPath,
    cwd,
    extraRoots: roots,
  });
  return deleted.filter(rel => !matchesAnySubpath(rel, allowed));
}

// 本机没有全局提交身份；仓库自己也没配时，合并提交用一个固定身份，免得 git 拒绝提交。
async function identity(repo) {
  const email = (await gitRun(repo, ['config', 'user.email'])).stdout.trim();
  return email ? [] : ['-c', 'user.name=codex-conductor', '-c', 'user.email=codex-conductor@localhost'];
}

// 统一成 x:/a/b（WSL 的 /mnt/x/a/b 也转过来），只用于比较；大小写在调用处按需忽略。
function normalized(p) {
  let s = String(p).replace(/\\/g, '/');
  const mount = /^\/mnt\/([A-Za-z])(\/.*)?$/.exec(s);
  if (mount) s = `${mount[1]}:${mount[2] ?? '/'}`;
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}
export const pathKey = (p) => normalized(p).toLowerCase();
export const within = (p, root) => {
  const a = pathKey(p);
  const r = pathKey(root);
  return a === r || a.startsWith(r.endsWith('/') ? r : `${r}/`);
};

export function repoFor(repos, paths) {
  if (!Array.isArray(repos) || !repos.length || !Array.isArray(paths)) return undefined;
  const validPaths = paths.filter(p => typeof p === 'string' && p);
  if (!validPaths.length) return undefined;
  let best = undefined;
  let bestLen = -1;
  for (const repo of repos) {
    if (typeof repo !== 'string' || !repo.trim()) continue;
    if (!validPaths.some(p => withinReal(p, repo))) continue;
    const len = normalized(resolveRealPath(repo)).length;
    if (len > bestLen) {
      best = repo;
      bestLen = len;
    }
  }
  return best;
}

// 把原仓库下的路径换到 worktree 下，其余路径原样返回（兼容 Windows 8.3 短路径与长路径差异）。
export function relocate(p, repo, worktree) {
  if (typeof p !== 'string') return p;
  if (within(p, repo)) {
    const rest = normalized(p).slice(normalized(repo).length).split('/').filter(Boolean);
    return path.join(worktree, ...rest);
  }
  const realP = resolveRealPath(p);
  const realRepo = resolveRealPath(repo);
  if (within(realP, realRepo)) {
    const rest = normalized(realP).slice(normalized(realRepo).length).split('/').filter(Boolean);
    return path.join(worktree, ...rest);
  }
  return p;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const toMount = (p) => {
  const s = normalized(p);
  return /^[A-Za-z]:/.test(s) ? `/mnt/${s[0].toLowerCase()}${s.slice(2)}` : s;
};

// 任务书里写的原仓库路径（反斜杠、正斜杠、WSL 三种写法）换成 worktree 路径；后面紧跟路径名字符的不算（opsec2 不是 opsec）。
export function relocateText(text, repo, worktree) {
  if (typeof text !== 'string' || !text) return text;
  const forward = normalized(repo);
  const variants = [
    [forward.replace(/\//g, '\\'), normalized(worktree).replace(/\//g, '\\')],
    [forward, normalized(worktree)],
    [toMount(repo), toMount(worktree)],
  ];
  let out = text;
  for (const [from, to] of variants) {
    out = out.replace(new RegExp(`${escape(from)}(?![^\\s\\\\/"'\`)\\]}>,;:。，、；：）】」』])`, 'gi'), to);
  }
  return out;
}

export function missingWorktreeInputs(args, cwd, routing, snapshot) {
  const { worktree_repo: repo, worktree_path: target, worktree_lock_base: conversation } = routing ?? {};
  if (!repo || !target || pathKey(repo) === pathKey(target)) return [];
  const roots = [...new Set([target, conversation, repo].filter(Boolean).map(normalized))];
  const prefix = new RegExp(`(?:${roots.map(escape).join('|')})/`, 'giu');
  const task = [args.task, args.rerun_after_change, ...args.acceptance.filter((_, index) => !args.expect_blocked?.includes(index + 1))]
    .filter(Boolean).join('\n').replaceAll('\\', '/').replace(/\/mnt\/([a-z])\//giu, '$1:/')
    .split(/[\n。；;，,]/u).filter(part => !/(?:不得|不要|禁止|无需|不用|do not)\s*(?:读取|读|访问|使用|参考|read|use|access)/iu.test(part))
    .filter(part => !/^\s*(?:新建|写入|生成|输出到|保存到|create |write )/iu.test(part))
    .join('\n').replace(prefix, '\n\0/');
  const base = path.relative(toLocalPath(target), toLocalPath(cwd)).replaceAll('\\', '/');
  const outputs = new Set((args.required_writes ?? []).map(file => pathKey(path.resolve(toLocalPath(cwd), toLocalPath(file)))));
  const candidates = new Set();
  const original = snapshot?.repos?.find(entry => pathKey(entry.repo) === pathKey(repo));
  const text = task.toLowerCase();
  for (const file of Object.keys(original?.files ?? {})) {
    if (!text.includes(path.posix.basename(file).toLowerCase())) continue;
    const local = base ? path.posix.relative(base, file) : file;
    if ([`\0/${file}`, local].some(name => text.includes(name.toLowerCase()) &&
        new RegExp(`(?:^|[\\s"'“‘\\x60：:、（(\\[])(?:\\./)?${escape(name)}(?![a-z0-9_./-])`, 'imu').test(task))) candidates.add(file);
  }
  for (const match of task.matchAll(/(?:^|[\s"'“‘`：:、（(\[]|读取|参考|依据)(\0\/)?([^\0\s"'“”‘’`：:、（）()[\]<>]+?\.[a-z0-9]{1,12})(?![a-z0-9_./-])/gimu)) {
    if (match[2].startsWith('/')) continue;
    candidates.add(path.posix.join(match[1] ? '' : base, match[2]));
  }
  for (const match of task.matchAll(/["“‘'`]([^"”’'`\n]+\.[a-z0-9]{1,12})["”’'`]/giu)) {
    if (!/^(?:[a-z]:|\/)/iu.test(match[1])) candidates.add(path.posix.join(base, match[1]));
  }
  const missing = [];
  for (const file of candidates) {
    if (/[\0:*?]/u.test(file) || file.split('/').some(part => !part || part === '..' || part.toLowerCase() === '.git')) continue;
    const dest = path.join(toLocalPath(target), file);
    if (outputs.has(pathKey(dest))) continue;
    if (rawExistsSync(dest)) continue;
    const source = path.join(toLocalPath(repo), file);
    if (rawExistsSync(source) && rawLstatSync(source, { throwIfNoEntry: false })?.isFile()) missing.push(file);
  }
  return missing;
}

const GIT_WRITE_SUBCMDS_SET = new Set([
  'merge', 'checkout', 'switch', 'reset', 'commit', 'cherry-pick', 'rebase', 'pull',
  'revert', 'am', 'apply', 'stash', 'clean', 'restore', 'add', 'rm', 'mv',
  'update-index', 'checkout-index', 'read-tree', 'update-ref',
]);
const GIT_STASH_READONLY_SUBCMDS = new Set(['list', 'show']);
const GIT_GLOBAL_VALUE_OPTS = new Set([
  '-c', '--config-env', '--namespace', '--super-prefix', '--attr-source', '--list-cmds',
]);
const GIT_GLOBAL_BOOL_OPTS = new Set([
  '--no-optional-locks', '--no-pager', '-p', '--paginate', '-P', '--bare',
  '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs',
  '--noglob-pathspecs', '--icase-pathspecs', '--no-lazy-fetch',
  '--no-advice', '--no-git-fallback', '--exec-path', '--html-path',
  '--man-path', '--info-path',
]);
const CD_CMD_SET = new Set(['cd', 'set-location', 'sl', 'pushd']);
const CD_SKIP_FLAGS = new Set(['-literalpath', '-path', '/d', '-p', '-l', '--']);
const PS_WRAPPER_BOOL_FLAGS = new Set(['-noprofile', '-noninteractive', '-nologo', '-sta', '-mta', '-nop', '-noni']);
const PS_WRAPPER_VALUE_FLAGS = new Set(['-executionpolicy', '-ep', '-windowstyle', '-w', '-inputformat', '-outputformat']);
const PROHIBITION_RE = /(?:禁止|不得|不许|严禁|不要|切勿|do\s+not|don't|never)/iu;

function cmdBasename(raw) {
  const s = String(raw || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = s.lastIndexOf('/');
  return (idx >= 0 ? s.slice(idx + 1) : s).toLowerCase();
}

function tokenizeShellClause(clause) {
  const tokens = [];
  const n = clause.length;
  let i = 0;
  const isWhitespace = (ch) => /[\s`]/.test(ch);
  const isResetPunct = (ch) => /[：，、（()）【】「」『』]/.test(ch);
  while (i < n) {
    const ch = clause[i];
    if (isWhitespace(ch)) { i++; continue; }
    if (isResetPunct(ch)) {
      tokens.push({ sep: true, resetCd: ch !== '(', value: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      const start = i;
      if ((ch === '&' || ch === '|') && clause[i + 1] === ch) i += 2;
      else i += 1;
      tokens.push({ sep: true, resetCd: false, value: clause.slice(start, i), start, end: i });
      continue;
    }
    const start = i;
    let value = '';
    let quoted = false;
    while (i < n) {
      const c = clause[i];
      if (c === '"' || c === "'") {
        quoted = true;
        const quote = c;
        i++;
        while (i < n && clause[i] !== quote) {
          // 在双引号串内支持 \" 转义，仅当后续仍有未闭合双引号时视为转义引号，保留 Windows 尾斜杠如 "F:\repo\"。
          if (quote === '"' && clause[i] === '\\' && clause[i + 1] === '"' && clause.indexOf('"', i + 2) !== -1) {
            value += '"';
            i += 2;
            continue;
          }
          value += clause[i++];
        }
        if (i < n && clause[i] === quote) i++;
        continue;
      }
      if (isWhitespace(c) || isResetPunct(c) || c === ';' || c === '|' || c === '&') break;
      value += c;
      i++;
    }
    if (value) tokens.push({ sep: false, value, quoted, start, end: i });
  }
  return tokens;
}

function isAbsPathLike(p) {
  return typeof p === 'string' && /^(?:[A-Za-z]:[\\/]|\/)/.test(p.trim());
}

function pickMostSpecificRepo(targetPath, repos, fsOps = rawFs) {
  if (!targetPath || !Array.isArray(repos) || !repos.length) return null;
  let best = null;
  let bestLen = -1;
  for (const repo of repos) {
    if (typeof repo !== 'string' || !repo.trim()) continue;
    if (!withinReal(targetPath, repo, fsOps)) continue;
    const len = normalized(resolveRealPath(repo, fsOps)).length;
    if (len > bestLen) {
      best = repo;
      bestLen = len;
    }
  }
  return best;
}

function isLocalProhibition(clause, spanStart) {
  const prefix = clause.slice(0, Math.max(0, spanStart));
  const lastBreak = Math.max(
    prefix.lastIndexOf('，'),
    prefix.lastIndexOf(','),
    prefix.lastIndexOf(';'),
    prefix.lastIndexOf('。'),
    prefix.lastIndexOf('；'),
    prefix.lastIndexOf('&&'),
    prefix.lastIndexOf('||'),
  );
  let start = 0;
  if (lastBreak >= 0) {
    start = lastBreak + ((prefix.slice(lastBreak, lastBreak + 2) === '&&' || prefix.slice(lastBreak, lastBreak + 2) === '||') ? 2 : 1);
  }
  return PROHIBITION_RE.test(prefix.slice(start));
}

// 派单前跨仓/主检出写入检查：
// - 写入单（write=true）的 scope / writable_roots / required_writes 落入或覆盖另一个已配置 worktree.repos 仓时拒绝；
// - 三者均为空时，把 cwd 本身纳入检查：cwd 若包含任何已配置仓（祖先目录且非 worktree/槽位）同样拒绝；
// - 嵌套仓库配置下，对落在仓内的路径只取最具体（真实路径最长）的仓与当前仓比对，不再向祖先仓误报；包含子仓仍照常拦截；
// - 若 cwd 已处于某仓的对话 worktree/槽位内，直接指向本仓主检出或经 junction + `..` 逃回主检出非共享区域时拒绝（同时兼容 cwd 为 worktree 符号链接/8.3 别名）。
// 兼容 Windows 大小写、/mnt/<drive>、8.3 短路径、符号链接与尾斜杠；不影响只读单。
export function findCrossRepoMainCheckoutWrite({
  cwd = '',
  scope = [],
  writableRoots = [],
  requiredWrites = [],
  repos = [],
  currentRepo = null,
  worktreeRoots = [],
  fsOps = rawFs,
} = {}) {
  const validRepos = (Array.isArray(repos) ? repos : [])
    .filter(r => typeof r === 'string' && r.trim());
  if (!validRepos.length) return null;

  // 按真实路径长度降序检查，确保嵌套仓优先命中更具体的仓库。
  const sortedRepos = [...validRepos].sort((a, b) =>
    normalized(resolveRealPath(b, fsOps)).length - normalized(resolveRealPath(a, fsOps)).length,
  );
  const effectiveRepo = currentRepo || (cwd ? pickMostSpecificRepo(cwd, sortedRepos, fsOps) : null);
  const wtRoots = (Array.isArray(worktreeRoots) ? worktreeRoots : [])
    .filter(r => typeof r === 'string' && r.trim());
  const cwdReal = cwd ? resolveRealPath(cwd, fsOps) : '';

  const fields = [
    ['scope', Array.isArray(scope) ? scope : []],
    ['writable_roots', Array.isArray(writableRoots) ? writableRoots : []],
    ['required_writes', Array.isArray(requiredWrites) ? requiredWrites : []],
  ];
  const hasExplicitPaths = fields.some(([, list]) => list.some(p => typeof p === 'string' && p.trim()));
  if (!hasExplicitPaths && typeof cwd === 'string' && cwd.trim()) {
    fields.push(['cwd', [cwd]]);
  }

  for (const [field, list] of fields) {
    for (const rawPath of list) {
      if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
      const lexPath = cwd ? resolveUnderDir(rawPath, cwd) : collapseNormalized(rawPath);
      const lexPathNorm = (cwd && cwdReal && within(lexPath, cwd))
        ? relocate(lexPath, cwd, cwdReal)
        : lexPath;
      const physPath = cwdReal
        ? resolvePhysicalFromRealCwd(cwdReal, rawPath, fsOps)
        : resolveRealPath(rawPath, fsOps);

      // 1. 落在仓内（hitsRepo）：只取最具体（真实路径最长）的一个命中仓与 effectiveRepo 比对，不再向其祖先仓误报。
      let hitRepo = null;
      let hitRepoReal = null;
      for (const repo of sortedRepos) {
        const repoReal = resolveRealPath(repo, fsOps);
        const hitsRepo = within(lexPath, repo) || within(physPath, repoReal) || withinReal(lexPath, repo, fsOps);
        if (hitsRepo) {
          hitRepo = repo;
          hitRepoReal = repoReal;
          break;
        }
      }

      if (hitRepo) {
        const isSameRepo = Boolean(effectiveRepo && sameRealPath(hitRepo, effectiveRepo, fsOps));
        if (!isSameRepo) {
          return { reason: 'other_repo', repo: hitRepo, path: rawPath, field, currentRepo: effectiveRepo };
        }
        if (wtRoots.length > 0) {
          const lexInWt = wtRoots.some(wt => {
            const wtReal = resolveRealPath(wt, fsOps);
            return within(lexPath, wt) || within(lexPath, wtReal) || within(lexPathNorm, wt) || within(lexPathNorm, wtReal);
          });
          if (!lexInWt) {
            return { reason: 'main_checkout', repo: hitRepo, path: rawPath, field, currentRepo: effectiveRepo };
          }
          // 必须修 4：在 worktree/槽位内经 junction + .. 解析出的物理路径与词法路径真实目标不一致且落回本仓主检出时拒绝。
          const lexReal = resolveRealPath(lexPathNorm, fsOps);
          if (within(physPath, hitRepoReal) && !sameRealPath(physPath, lexReal, fsOps)) {
            return { reason: 'main_checkout', repo: hitRepo, path: rawPath, field, currentRepo: effectiveRepo };
          }
        }
      }

      // 2. 包含某子仓（enclosesRepo && !hitsRepo）：例如 cwd/scope 为包含已配置仓的父目录或外层仓覆盖嵌套子仓。
      for (const repo of sortedRepos) {
        if (hitRepo && sameRealPath(repo, hitRepo, fsOps)) continue;
        const repoReal = resolveRealPath(repo, fsOps);
        const enclosesRepo = within(repo, lexPath) || within(repoReal, physPath) || withinReal(repo, lexPath, fsOps);
        if (!enclosesRepo) continue;
        const isSameRepo = Boolean(effectiveRepo && sameRealPath(repo, effectiveRepo, fsOps));
        if (!isSameRepo) {
          return {
            reason: field === 'cwd' ? 'cwd_encloses_repo' : 'other_repo',
            repo,
            path: rawPath,
            field,
            currentRepo: effectiveRepo,
          };
        }
      }
    }
  }
  return null;
}

// 检测任务书或验收里是否出现对任意已配置主仓路径的 git 写操作
// （支持 --no-optional-locks、-c k=v、多个 -C、--git-dir、--work-tree、--literal-pathspecs 等全局选项，
// 完整路径 git/git.exe、同命令前缀 GIT_DIR=/GIT_WORK_TREE=、cmd /c / powershell -Command / bash -c 嵌套命令，
// 以及 cd/Set-Location/sl/pushd 后紧跟 git 写子命令；放行 stash list/show；支持传入单个 repo 或 repos 数组）。
// 局限：静态文本解析无法拦住 shell 脚本内任意写文件或通过 git worktree list 动态求路径再写入的行为，
// 因此需要由“写入单前后主检出审计（snapshotMainCheckouts / diffMainCheckoutSnapshots）”作为运行时兜底。
export function mainRepoGitWrite(texts, repos, fsOps = rawFs) {
  const repoList = (Array.isArray(repos) ? repos : [repos])
    .filter(r => typeof r === 'string' && r.trim());
  if (!repoList.length) return null;

  const matchesAnyRepo = (targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
    return repoList.some(repo => withinReal(targetPath, repo, fsOps));
  };

  const scanClause = (clause, depth = 0) => {
    if (!clause || depth > 4) return null;
    const tokens = tokenizeShellClause(clause);
    let cdDir = null;
    let cdStart = -1;
    let cmdEnvDirs = [];
    let cmdEnvStart = -1;
    let atCmdPos = true;

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.sep) {
        if (t.resetCd) {
          cdDir = null;
          cdStart = -1;
        }
        cmdEnvDirs = [];
        cmdEnvStart = -1;
        atCmdPos = true;
        continue;
      }

      const rawVal = t.value;
      const baseLower = cmdBasename(rawVal);

      // 中文/非 ASCII 说明词出现时重置 cdDir（防止跨自然语言说明残留前面 cd 的目录）
      if (/[^\x00-\x7f]/.test(rawVal) && !isAbsPathLike(rawVal) && !/[\\/]/.test(rawVal)) {
        if (atCmdPos) {
          cdDir = null;
          cdStart = -1;
        }
        cmdEnvDirs = [];
        cmdEnvStart = -1;
        atCmdPos = true;
        continue;
      }

      // 识别同一命令前缀中的环境变量赋值（GIT_DIR=... / GIT_WORK_TREE=... 等）
      if (atCmdPos && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawVal)) {
        const envDir = /^GIT_(?:DIR|WORK_TREE)=(.+)$/i.exec(rawVal);
        if (envDir) {
          if (cmdEnvStart < 0) cmdEnvStart = t.start;
          cmdEnvDirs.push(envDir[1]);
        }
        continue;
      }
      if (atCmdPos && baseLower === 'env') {
        if (cmdEnvStart < 0) cmdEnvStart = t.start;
        continue;
      }

      // Shell 包装器：cmd /c "..."、powershell/pwsh -Command/-c "..."、bash/sh/zsh -c/-lc "..."
      if (baseLower === 'cmd' || baseLower === 'cmd.exe') {
        let j = i + 1;
        while (j < tokens.length && !tokens[j].sep) {
          const fl = tokens[j].value.toLowerCase();
          if (fl === '/c' || fl === '/k') {
            if (j + 1 < tokens.length && !tokens[j + 1].sep && tokens[j + 1].quoted) {
              const nested = scanClause(tokens[j + 1].value, depth + 1);
              if (nested && !isLocalProhibition(clause, t.start)) return clause.slice(t.start, tokens[j + 1].end).trim();
              i = j + 1;
            }
            break;
          }
          if (!fl.startsWith('/')) break;
          j++;
        }
        cmdEnvDirs = [];
        cmdEnvStart = -1;
        atCmdPos = false;
        continue;
      }

      if (baseLower === 'powershell' || baseLower === 'powershell.exe' || baseLower === 'pwsh' || baseLower === 'pwsh.exe') {
        let j = i + 1;
        while (j < tokens.length && !tokens[j].sep) {
          const fl = tokens[j].value.toLowerCase();
          if (fl === '-command' || fl === '-c') {
            if (j + 1 < tokens.length && !tokens[j + 1].sep && tokens[j + 1].quoted) {
              const nested = scanClause(tokens[j + 1].value, depth + 1);
              if (nested && !isLocalProhibition(clause, t.start)) return clause.slice(t.start, tokens[j + 1].end).trim();
              i = j + 1;
            }
            break;
          }
          if (PS_WRAPPER_BOOL_FLAGS.has(fl)) { j++; continue; }
          if (PS_WRAPPER_VALUE_FLAGS.has(fl)) { j += 2; continue; }
          break;
        }
        cmdEnvDirs = [];
        cmdEnvStart = -1;
        atCmdPos = false;
        continue;
      }

      if (baseLower === 'bash' || baseLower === 'bash.exe' || baseLower === 'sh' || baseLower === 'sh.exe' || baseLower === 'zsh') {
        let j = i + 1;
        while (j < tokens.length && !tokens[j].sep) {
          const fl = tokens[j].value;
          if (/^-[a-z]*c[a-z]*$/i.test(fl)) {
            if (j + 1 < tokens.length && !tokens[j + 1].sep && tokens[j + 1].quoted) {
              const nested = scanClause(tokens[j + 1].value, depth + 1);
              if (nested && !isLocalProhibition(clause, t.start)) return clause.slice(t.start, tokens[j + 1].end).trim();
              i = j + 1;
            }
            break;
          }
          if (fl.startsWith('-')) { j++; continue; }
          break;
        }
        cmdEnvDirs = [];
        cmdEnvStart = -1;
        atCmdPos = false;
        continue;
      }

      if (CD_CMD_SET.has(baseLower)) {
        let j = i + 1;
        while (j < tokens.length && !tokens[j].sep && CD_SKIP_FLAGS.has(tokens[j].value.toLowerCase())) j++;
        if (j < tokens.length && !tokens[j].sep) {
          const target = tokens[j].value;
          cdDir = (cdDir && !isAbsPathLike(target)) ? resolveUnderDir(target, cdDir) : target;
          cdStart = t.start;
          i = j;
        }
        cmdEnvDirs = [];
        cmdEnvStart = -1;
        atCmdPos = false;
        continue;
      }

      if (baseLower !== 'git' && baseLower !== 'git.exe') {
        cmdEnvDirs = [];
        cmdEnvStart = -1;
        atCmdPos = false;
        continue;
      }

      const gitStart = cmdEnvStart >= 0 ? cmdEnvStart : t.start;
      let cDir = null;
      const explicitDirs = [...cmdEnvDirs];
      cmdEnvDirs = [];
      cmdEnvStart = -1;
      atCmdPos = false;

      let j = i + 1;
      while (j < tokens.length && !tokens[j].sep) {
        const val = tokens[j].value;
        const valLower = val.toLowerCase();
        if (val === '-C') {
          if (j + 1 < tokens.length && !tokens[j + 1].sep) {
            const dir = tokens[j + 1].value;
            cDir = (cDir && !isAbsPathLike(dir)) ? resolveUnderDir(dir, cDir) : dir;
            j += 2;
            continue;
          }
          j += 1;
          continue;
        }
        if (val.startsWith('-C') && val.length > 2) {
          const dir = val.slice(2);
          cDir = (cDir && !isAbsPathLike(dir)) ? resolveUnderDir(dir, cDir) : dir;
          j += 1;
          continue;
        }
        if (valLower === '--git-dir' || valLower === '--work-tree') {
          if (j + 1 < tokens.length && !tokens[j + 1].sep) {
            explicitDirs.push(tokens[j + 1].value);
            j += 2;
            continue;
          }
          j += 1;
          continue;
        }
        const eqDir = /^--(?:git-dir|work-tree)=(.+)$/i.exec(val);
        if (eqDir) {
          explicitDirs.push(eqDir[1]);
          j += 1;
          continue;
        }
        if (GIT_GLOBAL_VALUE_OPTS.has(valLower)) {
          j += (j + 1 < tokens.length && !tokens[j + 1].sep) ? 2 : 1;
          continue;
        }
        if (val.startsWith('-c') && val.length > 2) {
          j += 1;
          continue;
        }
        if (/^--(?:config-env|namespace|super-prefix|exec-path|list-cmds|attr-source)=/i.test(val)) {
          j += 1;
          continue;
        }
        if (GIT_GLOBAL_BOOL_OPTS.has(valLower)) {
          j += 1;
          continue;
        }
        break;
      }
      if (j >= tokens.length || tokens[j].sep) continue;
      const subcmdToken = tokens[j];
      const subcmd = subcmdToken.value.toLowerCase();
      if (!GIT_WRITE_SUBCMDS_SET.has(subcmd)) continue;
      // 放行只读 stash list / stash show
      if (subcmd === 'stash') {
        const nextSub = (j + 1 < tokens.length && !tokens[j + 1].sep) ? tokens[j + 1].value.toLowerCase() : '';
        if (GIT_STASH_READONLY_SUBCMDS.has(nextSub)) continue;
      }

      const baseDir = (cDir && !isAbsPathLike(cDir) && cdDir) ? resolveUnderDir(cDir, cdDir) : cDir;
      const targets = [];
      if (baseDir) targets.push(baseDir);
      for (const d of explicitDirs) {
        targets.push(!isAbsPathLike(d) && (baseDir || cdDir) ? resolveUnderDir(d, baseDir || cdDir) : d);
      }
      const matchedExplicit = targets.some(matchesAnyRepo);
      const matchedCd = !matchedExplicit && !baseDir && !explicitDirs.length && cdDir && matchesAnyRepo(cdDir);
      if (matchedExplicit || matchedCd) {
        const spanStart = matchedCd && cdStart >= 0 ? cdStart : gitStart;
        if (isLocalProhibition(clause, spanStart)) continue;
        return clause.slice(spanStart, subcmdToken.end).trim();
      }
    }
    return null;
  };

  for (const text of Array.isArray(texts) ? texts : [texts]) {
    if (typeof text !== 'string' || !text) continue;
    for (const clause of text.split(/[\r\n。；]/u)) {
      const hit = scanClause(clause, 0);
      if (hit) return hit;
    }
  }
  return null;
}

const MAIN_CHECKOUT_AUDIT_GIT_TIMEOUT_MS = 8_000;
const MAIN_CHECKOUT_AUDIT_MAX_FILES = 2_000;
const MAIN_CHECKOUT_AUDIT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAIN_CHECKOUT_AUDIT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAIN_CHECKOUT_AUDIT_YIELD_EVERY = 32;

async function hashDirtyCheckoutEntryAsync(repoDir, relPath, budget, fsOps = rawFs) {
  const localRepo = toLocalPath(repoDir);
  const fullPath = path.join(localRepo, ...cleanRel(relPath).split('/'));
  const fsp = (fsOps === rawFs ? rawFsp : fsOps?.promises) ?? null;
  let st;
  try {
    st = fsp?.lstat ? await fsp.lstat(fullPath) : (fsOps?.lstatSync ?? rawLstatSync)(fullPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    try {
      const target = fsp?.readlink ? await fsp.readlink(fullPath) : (fsOps?.readlinkSync ?? rawReadlinkSync)(fullPath);
      return `symlink:${createHash('sha256').update(String(target)).digest('hex')}`;
    } catch {
      return 'symlink:unreadable';
    }
  }
  if (st.isDirectory()) return 'dir';
  if (st.size > budget.maxFileHashBytes || (budget.hashedBytes + st.size) > budget.maxTotalHashBytes) {
    budget.truncated = true;
    return `meta:${st.size}:${Math.trunc(st.mtimeMs)}`;
  }
  try {
    const buf = fsp?.readFile ? await fsp.readFile(fullPath) : (fsOps?.readFileSync ?? rawReadFileSync)(fullPath);
    budget.hashedBytes += buf.length;
    return createHash('sha256').update(buf).digest('hex');
  } catch {
    return 'unreadable';
  }
}

// 写入单前后主检出只读快照（短超时、透传 signal、文件数与总字节预算、异步哈希并分批让出事件循环；不修改/回滚任何文件，出错不阻断）。
export async function snapshotMainCheckouts(repos, {
  runGit = gitRun,
  fsOps = rawFs,
  signal,
  gitTimeoutMs = MAIN_CHECKOUT_AUDIT_GIT_TIMEOUT_MS,
  maxFiles = MAIN_CHECKOUT_AUDIT_MAX_FILES,
  maxFileHashBytes = MAIN_CHECKOUT_AUDIT_MAX_FILE_BYTES,
  maxTotalHashBytes = MAIN_CHECKOUT_AUDIT_MAX_TOTAL_BYTES,
  yieldEvery = MAIN_CHECKOUT_AUDIT_YIELD_EVERY,
} = {}) {
  const repoList = (Array.isArray(repos) ? repos : [repos])
    .filter(r => typeof r === 'string' && r.trim());
  const existsFn = fsOps?.existsSync ?? rawExistsSync;
  const seen = new Set();
  const captured = [];

  for (const repo of repoList) {
    if (signal?.aborted) break;
    const key = realPathKey(repo, fsOps);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const localRepo = toLocalPath(repo);
    if (!existsFn(localRepo)) continue;

    try {
      const gitOpts = { timeout: gitTimeoutMs, ...(signal ? { signal } : {}) };
      const [headRes, stashRes, statusRes] = await Promise.all([
        runGit(localRepo, ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD'], gitOpts),
        runGit(localRepo, ['--no-optional-locks', 'stash', 'list'], gitOpts),
        runGit(localRepo, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], gitOpts),
      ]);
      if (signal?.aborted || statusRes.code !== 0) continue;
      const head = headRes.code === 0 ? headRes.stdout.trim() || null : null;
      const stashCount = stashRes.code === 0
        ? stashRes.stdout.split(/\r?\n/).filter(line => line.trim()).length
        : 0;
      const parsed = [];
      for (const raw of entries(statusRes.stdout)) {
        if (raw.length < 4) continue;
        const xy = raw.slice(0, 2);
        const rel = cleanRel(raw.slice(3));
        if (!rel) continue;
        parsed.push({ xy, rel });
      }
      const budget = {
        maxFileHashBytes,
        maxTotalHashBytes,
        hashedBytes: 0,
        truncated: parsed.length > maxFiles,
      };
      const limit = Math.min(parsed.length, maxFiles);
      const files = {};
      for (let idx = 0; idx < limit; idx++) {
        if (signal?.aborted) break;
        const { xy, rel } = parsed[idx];
        files[rel] = {
          status: xy,
          hash: await hashDirtyCheckoutEntryAsync(localRepo, rel, budget, fsOps),
        };
        if (yieldEvery > 0 && (idx + 1) % yieldEvery === 0) {
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      captured.push({
        key,
        repo: normalized(repo),
        head,
        stash_count: stashCount,
        files,
        ...(budget.truncated ? { truncated: true, total_dirty_files: parsed.length } : {}),
      });
    } catch {
      // 审计是兜底观测，单个仓不可访问或超时时跳过、绝不阻断任务。
    }
  }
  return { at: new Date().toISOString(), repos: captured };
}

export function classifyMainCheckoutFileDiff(beforeFile, afterFile) {
  // 强信号：干净文件变脏 / 新增未跟踪文件 / 脏文件变干净或被删除 / 状态码变化（如 M→D）
  if (!beforeFile && afterFile) return 'strong';
  if (beforeFile && !afterFile) return 'strong';
  if (!beforeFile || !afterFile) return 'weak';
  if ((beforeFile.status ?? null) !== (afterFile.status ?? null)) return 'strong';
  if (beforeFile.hash !== 'missing' && afterFile.hash === 'missing') return 'strong';
  // 弱信号：前后处于同一未提交状态、仅内容哈希变化（例如本就脏的常驻日志被追加）
  return 'weak';
}

export function diffMainCheckoutSnapshots(before, after) {
  if (!before?.repos?.length || !after?.repos?.length) return [];
  const afterByKey = new Map(after.repos.map(r => [r.key, r]));
  const diffs = [];
  for (const b of before.repos) {
    const a = afterByKey.get(b.key);
    if (!a) continue;
    const headChanged = (b.head ?? null) !== (a.head ?? null);
    const stashChanged = (b.stash_count ?? 0) !== (a.stash_count ?? 0);
    const beforeFiles = b.files && typeof b.files === 'object' ? b.files : {};
    const afterFiles = a.files && typeof a.files === 'object' ? a.files : {};
    const allPaths = [...new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])].sort();
    const changedFiles = [];
    for (const rel of allPaths) {
      const bf = beforeFiles[rel] ?? null;
      const af = afterFiles[rel] ?? null;
      if (!bf && af) {
        changedFiles.push({
          path: rel,
          change: 'added_dirty',
          signal: 'strong',
          before_hash: null,
          after_hash: af.hash ?? null,
          before_status: null,
          after_status: af.status ?? null,
        });
      } else if (bf && !af) {
        changedFiles.push({
          path: rel,
          change: 'cleared_dirty',
          signal: 'strong',
          before_hash: bf.hash ?? null,
          after_hash: null,
          before_status: bf.status ?? null,
          after_status: null,
        });
      } else if (bf && af && (bf.hash !== af.hash || bf.status !== af.status)) {
        const signal = classifyMainCheckoutFileDiff(bf, af);
        const statusChanged = (bf.status ?? null) !== (af.status ?? null);
        changedFiles.push({
          path: rel,
          change: statusChanged ? 'status_changed' : 'modified',
          signal,
          before_hash: bf.hash ?? null,
          after_hash: af.hash ?? null,
          before_status: bf.status ?? null,
          after_status: af.status ?? null,
        });
      }
    }
    if (headChanged || stashChanged || changedFiles.length > 0) {
      const strongFiles = changedFiles.filter(f => f.signal === 'strong');
      const weakFiles = changedFiles.filter(f => f.signal === 'weak');
      const signal = (headChanged || stashChanged || strongFiles.length > 0) ? 'strong' : 'weak';
      diffs.push({
        repo: a.repo || b.repo,
        signal,
        head_before: b.head ?? null,
        head_after: a.head ?? null,
        head_changed: headChanged,
        stash_before: b.stash_count ?? 0,
        stash_after: a.stash_count ?? 0,
        stash_changed: stashChanged,
        files: changedFiles,
        strong_files: strongFiles,
        weak_files: weakFiles,
      });
    }
  }
  return diffs;
}

export function ownerTag(owner) {
  const match = /session-([0-9a-f]{8})/i.exec(String(owner));
  return match ? match[1].toLowerCase() : String(owner).replace(/[^A-Za-z0-9]+/g, '-').slice(0, 16).toLowerCase() || 'conversation';
}

// 为一个对话开 worktree。原目录不满足条件时返回 { shared: 原因 }，本对话就留在原目录工作。
export async function openWorktree({ repo, root, owner, maxUntracked = 200 }) {
  const top = (await git(repo, ['rev-parse', '--show-toplevel'])).trim();
  // 比较真实路径：Windows 上同一目录可能写成 8.3 短名（C:\Users\RUNNER~1）或长名，字符串对不上。
  const real = (p) => { try { return pathKey((rawRealpathSync.native ?? rawRealpathSync)(p)); } catch { return pathKey(p); } };
  if (real(top) !== real(repo)) return { shared: `${repo} 不是 git 仓库的根目录（根目录是 ${top}）` };
  const branch = (await gitRun(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (!branch) return { shared: '原目录处于分离 HEAD，没有当前分支可以合并回去' };
  const untracked = await countUntracked(repo);
  if (untracked > maxUntracked) {
    return { shared: `原目录有 ${untracked} 个文件既没纳入 git 也没被 .gitignore 忽略，worktree 里看不到它们；` +
      '补全 .gitignore 或提交后，新对话才会用 worktree' };
  }
  const tag = ownerTag(owner);
  // 以下沿用配置里的写法（已确认与根目录是同一处），worktree 路径才和派单里的 cwd、scope 对得上。
  // 不用 worktree-space：dsh-worktree-space 插件的容器也叫这个名字（F:\渗透 时两边都落在 F:\worktree-space）。
  const parent = path.join(root || path.join(path.dirname(repo), 'conversation-worktrees'), path.basename(repo));
  let worktree = path.join(parent, tag);
  let name = `conv/${tag}`;
  for (let n = 2; rawExistsSync(worktree) || (await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).code === 0; n++) {
    worktree = path.join(parent, `${tag}-${n}`);
    name = `conv/${tag}-${n}`;
  }
  rawMkdirSync(parent, { recursive: true });
  const added = await gitRun(repo, ['worktree', 'add', '-b', name, worktree, 'HEAD'], { timeout: 600_000 });
  if (added.code) {
    // 检出失败时 git 撤掉了 worktree，分支却留着；上面挑名字时它还不存在，删掉不会碰到别人的分支。
    await gitRun(repo, ['branch', '-D', name]);
    throw new Error(`git worktree 失败：${added.stderr || `退出码 ${added.code}`}`);
  }
  const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  const linked = await syncIgnored(repo, worktree, [], { targetRef: base, cacheMs: 0 });
  return { path: worktree, branch: name, base_branch: branch, base, ...linked };
}

function countUntracked(repo) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.longpaths=true', '-C', repo, 'ls-files', '-z', '--others', '--exclude-standard'],
      { timeout: 600_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let count = 0, stderr = '';
    child.stdout.on('data', chunk => {
      for (let offset = chunk.indexOf(0); offset !== -1; offset = chunk.indexOf(0, offset + 1)) count++;
    });
    child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk; });
    child.on('error', reject);
    child.stdout.on('error', reject);
    child.stderr.on('error', reject);
    child.on('close', (code, signal) => code === 0 ? resolve(count)
      : reject(new Error(`git ls-files 失败：${stderr.trim() || signal || code}`)));
  });
}

async function onRegisteredBranch(directory, branch) {
  const head = await gitRun(directory, ['symbolic-ref', '--quiet', 'HEAD']);
  return head.code === 0 && head.stdout.trim() === toFullHeadRef(branch);
}

async function mainCheckoutOverlaps(repo, head, commit) {
  const changes = entries(await git(repo, ['diff', '--diff-filter=AD', '--no-renames', '--name-status', '-z', head, commit]));
  const added = [], removed = new Set(), removedDirs = new Set();
  for (let index = 0; index < changes.length; index += 2) {
    const file = changes[index + 1];
    if (changes[index] === 'A') added.push(file);
    else {
      removed.add(file);
      for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) removedDirs.add(dir);
    }
  }
  const replacements = new Set();
  const overlap = added.filter(file => {
    try {
      for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
        if (!removed.has(dir)) continue;
        if (!ignoredPathStat(repo, dir)?.isFile()) return true;
        replacements.add(dir);
        return false;
      }
      const existing = ignoredPathStat(repo, file);
      if (!existing) return false;
      if (!existing.isDirectory() || !removedDirs.has(file)) return true;
      replacements.add(file);
      return false;
    } catch { return true; }
  });
  for (const rel of replacements) {
    const local = await git(repo, ['--literal-pathspecs', 'status', '--porcelain', '-z', '--ignored', '--untracked-files=all', '--', rel]);
    if (local) overlap.push(rel);
  }
  return overlap;
}

async function applyMainTree(repo, target, ref, head, commit) {
  const current = await gitRun(repo, ['symbolic-ref', '--quiet', 'HEAD']);
  if (current.code || current.stdout.trim() !== ref) {
    return { status: 'blocked', reason: 'target_not_checked_out', target,
      current: current.stdout.trim().replace(/^refs\/heads\//, '') || '（分离 HEAD）' };
  }
  const overlap = await mainCheckoutOverlaps(repo, head, commit);
  if (overlap.length) return { status: 'blocked', reason: 'checkout_dirty_overlap', files: overlap.slice(0, 10), count: overlap.length };
  const merge = await checkGitMarker(repo, 'MERGE_HEAD');
  if (merge.failed) return { status: 'error', message: merge.error };
  if (merge.present) return { status: 'blocked', reason: 'main_merging', target };
  await git(repo, ['read-tree', '-u', '-m', head, commit]);
  return null;
}

async function advanceMain(repo, target, head, commit) {
  const ref = toFullHeadRef(target);
  let failure;
  const updated = await gitRun(repo, ['update-ref', '--stdin', '--no-deref', '-m', `merge ${commit}`], {
    input(child) {
      const replies = createInterface({ input: child.stdout });
      replies.on('line', async line => {
        if (line !== 'prepare: ok') return;
        failure = await applyMainTree(repo, target, ref, head, commit)
          .catch(error => ({ status: 'error', message: `合并没有完成，来源分支已保留：${error.message}` }));
        child.stdin.end(failure ? 'abort\n' : 'commit\n');
      });
      child.stdin.write(`start\nupdate ${ref} ${commit} ${head}\nprepare\n`);
    },
  });
  if (failure) return failure;
  if (updated.code || failure !== null) {
    return { status: 'error', message: `合并没有完成，来源分支已保留：${updated.stderr || '无法更新目标分支'}` };
  }
  clearIgnoredCache(repo);
  const after = await gitRun(repo, ['rev-parse', '--verify', ref]);
  if (after.code || after.stdout.trim() !== commit || !await onRegisteredBranch(repo, target)) {
    return { status: 'blocked', reason: 'ref_update_failed', message: `无法确认 ${target} 已更新到 ${commit}，来源分支已保留。` };
  }
  return null;
}

function sharedCommitOwners(jobsById, commits) {
  const owners = new Map();
  const pending = new Set(commits);
  for (const [id, job] of jobsById instanceof Map ? jobsById : Object.entries(jobsById)) {
    if (!id || id !== job?.job_id || !pending.has(job.worktree_commit)) continue;
    const shas = job.worktree_commits ?? [job.worktree_commit];
    if (!Array.isArray(shas) || shas.at(-1) !== job.worktree_commit) continue;
    for (const sha of shas) owners.set(sha, owners.has(sha) ? null : job);
  }
  return owners;
}

async function auditSharedCommits(repo, head, commits, owners) {
  for (const sha of commits) {
    const job = owners.get(sha);
    if (!job) {
      return { status: 'blocked', reason: 'unattributed_commits', blocked_commit: sha,
        message: `共享 worktree 的提交 ${sha.slice(0, 8)} 无法归属到唯一写入单，已保留现场，暂不合并。` };
    }
    if (job.write !== true ||
        (job.direct_delivered !== true && (job.status !== 'completed' || (job.execution_status ?? job.status) !== 'completed')) ||
        !PASSING_VERIFICATION.has(job.verification_status) || job.worktree_commit_error || job.needs_manual_review) {
      return { status: 'blocked', reason: 'unverified_commits', blocked_commit: sha, job_id: job.job_id,
        message: `共享 worktree 的提交 ${sha.slice(0, 8)} 所属写入单 ${job.job_id} 未成功结案或需要人工复核，暂不合并。` };
    }
    const violation = await checkJobAdditions(repo, head, `${sha}^!`, {
      scope: job.scope, cwd: job.cwd, jobPath: job.worktreePath, convPath: job.convPath,
    });
    if (violation) {
      return { ...violation, status: 'blocked', reason: violation.reason ?? 'audit_git_error', blocked_commit: sha,
        job_id: job.job_id, message: `共享 worktree 提交 ${sha.slice(0, 8)}（${job.job_id}）${violation.message}` };
    }
  }
}

// 合并回原分支。返回 status：merged | nothing | conflict | blocked | error。
export async function mergeWorktree(entry, deletionGuard = {}) {
  const { repo, path: worktree, branch, base_branch: target } = entry;
  if (!rawExistsSync(worktree)) return { status: 'error', message: `worktree ${worktree} 不存在` };
  if (isDotGitConfirmedMissing(worktree)) {
    const baseRef = toFullHeadRef(target);
    const branchRef = toFullHeadRef(branch);
    let ahead = null;
    if (baseRef && branchRef && !sameRefName(baseRef, branchRef)) {
      const aheadRes = await gitRun(repo, ['rev-list', '--count', `${baseRef}..${branchRef}`]);
      if (!isGitTransportError(aheadRes) && aheadRes.code === 0) {
        ahead = parseStrictNonNegativeInt(aheadRes.stdout);
      }
    }
    return {
      status: 'error',
      reason: 'missing_dot_git',
      ...(ahead !== null ? { ahead } : {}),
      message: `worktree ${worktree} 缺少 .git（可能在上次收尾中途失败），无法合并`,
    };
  }
  if (!await onRegisteredBranch(worktree, branch)) {
    return { status: 'blocked', reason: 'worktree_branch_mismatch', message: `对话工作区未签出登记分支 ${branch}` };
  }
  // 合并和状态检查之前先拆掉过期 junction（目标分支/主仓已出现被跟踪文件），并立即恢复 WORKTREE_HEAD 被跟踪文件。
  const pruned = await pruneStaleJunctions(repo, worktree, entry.links ?? [], {
    targetRefs: [branch, target, 'HEAD', 'WORKTREE_HEAD'].filter(Boolean),
    checkMainRepo: true,
    cacheMs: 0,
  });
  if (!pruned.ok) {
    return { status: 'blocked', reason: 'junction_restore_failed', files: pruned.failedPaths ?? [], count: (pruned.failedPaths ?? []).length, message: pruned.restoreError };
  }
  if ((await gitRun(worktree, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'])).code === 0) {
    const unmerged = entries((await gitRun(worktree, ['diff', '--name-only', '-z', '--diff-filter=U'])).stdout);
    return { status: 'conflict', pending: true, files: unmerged.slice(0, 10), count: unmerged.length };
  }
  const dirty = await pendingJobFiles(await git(worktree, ['status', '--porcelain', '-z', '--untracked-files=all']),
    repo, worktree, { copyPaths: entry.copy_paths, copyBaselines: entry.copy_baselines });
  if (dirty.length) return { status: 'blocked', reason: 'worktree_dirty', files: dirty.slice(0, 10).map(e => e.slice(3)), count: dirty.length };
  const current = (await gitRun(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (current !== target) return { status: 'blocked', reason: 'target_not_checked_out', current: current || '（分离 HEAD）', target };
  const baseRef = toFullHeadRef(target);
  const branchRef = toFullHeadRef(branch);
  if (!baseRef || !branchRef) return { status: 'error', message: `worktree 分支或目标分支名非法（${branch} / ${target}）` };
  const head = (await git(repo, ['rev-parse', baseRef])).trim();
  const tip = (await git(repo, ['rev-parse', branchRef])).trim();
  const { jobsById, perJob } = deletionGuard ?? {};
  const shared = perJob === false || (perJob == null && jobsById != null);
  const commits = shared ? (await git(repo, ['rev-list', `${head}..${tip}`])).split(/\r?\n/).filter(Boolean) : null;
  const ahead = commits?.length ?? Number((await git(repo, ['rev-list', '--count', `${head}..${tip}`])).trim());
  if (!ahead) {
    const synced = await gitRun(worktree, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', head]);
    if (synced.code) return { status: 'error', message: `对话分支快进失败：${synced.stderr || synced.stdout.trim()}` };
    return { status: 'nothing' };
  }
  const owners = shared ? sharedCommitOwners(jobsById ?? new Map(), commits) : null;
  const unexpectedDeletions = await findUnexpectedDeletions(repo, head, tip, {
    worktreePath: worktree,
    convPath: worktree,
    cwd: worktree,
    ...(deletionGuard ?? {}),
    ...(shared && { commitAttribution: owners }),
  });
  if (unexpectedDeletions.length) {
    return {
      status: 'blocked',
      reason: 'unexpected_deletions',
      files: unexpectedDeletions.slice(0, 50),
      count: unexpectedDeletions.length,
    };
  }
  if (shared) {
    const blocked = await auditSharedCommits(repo, head, commits, owners);
    if (blocked) return blocked;
  }
  // 试合并：不动任何工作区；有冲突就把它放进本对话的 worktree 里解决。
  const trial = await gitRun(repo, ['-c', 'core.quotepath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', head, tip]);
  if (trial.code === 1) {
    const files = trial.stdout.split('\n').slice(1).map(s => s.trim()).filter(Boolean);
    const started = await gitRun(worktree, [...await identity(repo), 'merge', '--no-overwrite-ignore', '--no-ff', '--no-commit', head]);
    if (started.code && (await gitRun(worktree, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'])).code) {
      return { status: 'error', message: `冲突没能放进 worktree：${started.stderr || started.stdout.trim()}` };
    }
    return { status: 'conflict', files: files.slice(0, 10), count: files.length };
  }
  if (trial.code) return { status: 'error', message: `试合并失败：${trial.stderr}` };
  if ((await gitRun(repo, ['diff', '--cached', '--quiet'])).code) return { status: 'blocked', reason: 'staged_changes' };
  const base = (await git(repo, ['merge-base', head, tip])).trim();
  const incoming = new Set(entries(await git(repo, ['diff', '--name-only', '-z', base, tip])));
  const local = entries(await git(repo, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], { timeout: 600_000 }))
    .map(e => e.slice(3)).filter(p => incoming.has(p));
  if (local.length) return { status: 'blocked', reason: 'checkout_dirty_overlap', files: local.slice(0, 10), count: local.length };
  // 不用 git merge --no-ff：它先跑 git stash create 存一份现场，原目录里有服务正在写的已跟踪文件（日志）时这一步会
  // 无提示退出，合并报 "stash failed"。改为拿试合并得到的树建合并提交，再快进过去；快进同样不覆盖本地改动。
  const tree = trial.stdout.split('\n')[0].trim();
  const commit = (await git(repo, [...await identity(repo), 'commit-tree', tree, '-p', head, '-p', tip,
    '-m', `合并对话 worktree ${branch}（${ahead} 个提交）`])).trim();
  const failure = await advanceMain(repo, target, head, commit);
  if (failure) return failure;
  // 合并后本对话的分支是目标分支的祖先，快进到最新，之后的单也能看到别的对话合并进来的改动。
  const synced = (await gitRun(worktree, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', commit])).code === 0;
  return { status: 'merged', commit, before_head: head, commits: ahead, synced };
}

// Read-only close check for a vanished worktree; never delete its surviving conversation branch.
export async function missingWorktreeCloseStatus(entry, { _gitRun = gitRun, _rawFs = rawFs } = {}) {
  try {
    _rawFs.lstatSync(entry.path);
    return { status: 'blocked', reason: 'worktree_exists', message: '工作区目录仍存在，请按正常流程关闭。' };
  } catch (error) {
    if (error.code !== 'ENOENT') return { status: 'blocked', reason: 'path_check_failed', message: error.message };
  }
  const registered = await _gitRun(entry.repo, ['worktree', 'list', '--porcelain', '-z']);
  if (isGitTransportError(registered) || registered.code !== 0) {
    return { status: 'blocked', reason: 'worktree_list_failed', message: registered?.stderr || '无法确认 git worktree 登记。' };
  }
  if (registered.stdout.split('\0').some(field => field.startsWith('worktree ') && sameRealPath(field.slice(9), entry.path))) {
    return { status: 'blocked', reason: 'worktree_registered', message: '目录已消失，但 git worktree 登记仍存在。' };
  }
  const base = toFullHeadRef(entry.base_branch);
  const branch = toFullHeadRef(entry.branch);
  if (!base || !branch || sameRefName(base, branch)) {
    return { status: 'blocked', reason: 'invalid_branch', message: '无法确认对话分支及基线分支。' };
  }
  const count = await _gitRun(entry.repo, ['rev-list', '--count', `${base}..${branch}`]);
  const ahead = !isGitTransportError(count) && count.code === 0 ? parseStrictNonNegativeInt(count.stdout) : null;
  if (ahead === null) return { status: 'blocked', reason: 'branch_check_failed', message: count?.stderr || '无法核验对话分支的独有提交。' };
  if (ahead > 0) return { status: 'blocked', reason: 'not_merged', ahead, message: `对话分支仍有 ${ahead} 个独有提交，拒绝关闭。` };
  return { status: 'closed', reason: 'worktree_missing', ahead: 0, branch_deleted: false };
}

export async function worktreeStatus(entry, { _gitRun = gitRun, _rawFs = rawFs } = {}) {
  if (!rawExistsSync(entry.path)) return { exists: false };
  const missingDotGit = isDotGitConfirmedMissing(entry.path, _rawFs);
  const baseRef = toFullHeadRef(entry.base_branch);
  const branchRef = toFullHeadRef(entry.branch);
  let ahead = -1;
  let aheadError = '';
  if (!baseRef || !branchRef) {
    aheadError = `worktree 分支或基线分支名非法（${entry.branch} / ${entry.base_branch}）`;
  } else {
    // Count the union: detached HEAD may contain work absent from the registered branch.
    const aheadRes = await _gitRun(missingDotGit ? entry.repo : entry.path,
      ['rev-list', '--count', `${baseRef}..${branchRef}`, ...(missingDotGit ? [] : [`${baseRef}..HEAD`])]);
    if (isGitTransportError(aheadRes) || aheadRes.code !== 0) {
      aheadError = aheadRes.stderr || aheadRes.stdout?.trim() || `git rev-list 退出码 ${aheadRes.code}`;
    } else {
      const parsed = parseStrictNonNegativeInt(aheadRes.stdout);
      if (parsed === null) {
        aheadError = `git rev-list 输出无效：${String(aheadRes.stdout ?? '').trim()}`;
      } else {
        ahead = parsed;
      }
    }
  }
  if (missingDotGit) {
    return {
      exists: true,
      broken: true,
      reason: 'missing_dot_git',
      dirty: -1,
      ahead,
      merging: false,
      ...(aheadError ? { ahead_error: aheadError } : {}),
    };
  }
  const statusRes = await _gitRun(entry.path, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (isGitTransportError(statusRes) || statusRes.code !== 0) {
    return {
      exists: true,
      broken: true,
      reason: 'git_status_failed',
      message: statusRes.stderr || statusRes.stdout?.trim() || `git status 退出码 ${statusRes.code}`,
      dirty: -1,
      ahead,
      merging: false,
      ...(aheadError ? { ahead_error: aheadError } : {}),
    };
  }
  const dirty = (await pendingJobFiles(statusRes.stdout, entry.repo, entry.path,
    { copyPaths: entry.copy_paths, copyBaselines: entry.copy_baselines })).length;
  const merging = (await _gitRun(entry.path, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'])).code === 0;
  if (aheadError) {
    return {
      exists: true,
      broken: true,
      reason: 'rev_list_failed',
      message: aheadError,
      dirty,
      ahead: -1,
      merging,
    };
  }
  return { exists: true, dirty, ahead, merging };
}

function isSameHardlink(mine, theirs) {
  return Boolean(
    mine?.isFile?.() && theirs?.isFile?.() &&
    typeof mine.dev === 'bigint' && typeof mine.ino === 'bigint' &&
    typeof theirs.dev === 'bigint' && typeof theirs.ino === 'bigint' &&
    mine.dev !== 0n && mine.ino !== 0n &&
    theirs.dev !== 0n && theirs.ino !== 0n &&
    mine.dev === theirs.dev && mine.ino === theirs.ino,
  );
}

function recyclePathSet(paths) {
  return new Set((Array.isArray(paths) ? paths : [])
    .filter(rel => typeof rel === 'string' && rel && !/^(?:[\\/]|[A-Za-z]:)/.test(rel))
    .map(relKey));
}

function inputBaselines(records) {
  return new Map(Object.entries(records ?? {}).map(([rel, value]) => [relKey(rel), value]));
}

async function fileSha256(file) {
  const digest = createHash('sha256');
  for await (const bytes of rawFs.createReadStream(file)) digest.update(bytes);
  return digest.digest('hex');
}

function recycleOwnership({ deliveryPaths, inheritedCommits, preservedUntracked, copyPaths, allowed = ['.'] }) {
  const deliveries = recyclePathSet(deliveryPaths);
  const inherited = new Map((inheritedCommits ?? []).flatMap(prior => Object.entries(prior.ignored ?? {})));
  const preserved = recyclePathSet(preservedUntracked);
  const copies = recyclePathSet(copyPaths);
  const deliver = rel => {
    const key = relKey(rel);
    return deliveries.has(key) && !preserved.has(key) && !copies.has(key) &&
      (allowed.includes('.') || matchesAnySubpath(key, allowed));
  };
  return { deliver, copies, preserved, inherited };
}

// 收尾：先拆联接（rmdir 对联接只删链接本身；对真目录只会删空目录），再 git worktree remove（不加 --force），最后 branch -d。
// 不跑 git worktree prune：在 Windows 上 prune 会把 WSL 那边建的 worktree 登记一起删掉。
// git worktree remove 会把 worktree 里被忽略的文件一起删掉（实测）。对话在 worktree 里新产出的忽略文件（扫描结果、日志等）
// 收尾前移回原目录同一位置；原目录那里已有另一份时不覆盖，整个收尾停下来交给用户。
async function keepIgnored(entry, { ownership, signal, rawFsDegradedOverride = rawFsDegraded, logger = console, lstatFn = rawLstatSync, readdirFn = readdir } = {}) {
  const listed = entries(await git(entry.path, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', ...(ownership ? [] : ['--directory'])], { timeout: 600_000, signal }));
  signal?.throwIfAborted();
  const linked = new Set(entry.links ?? []);
  const moves = [];
  const copies = [];
  const clashes = [];
  const unowned = [];
  const baselines = inputBaselines(entry.copy_baselines);
  const recorded = ownership?.copies ?? recyclePathSet(entry.copy_paths);
  if (baselines.size) {
    const visible = entries(await git(entry.path, ['ls-files', '-z', '--others', '--exclude-standard'], { signal }));
    signal?.throwIfAborted();
    listed.push(...visible.filter(rel => baselines.has(relKey(rel))));
  }
  const all = listed.map(item => item.replace(/\/$/, '')).sort();
  const skip = new Set(linked);
  const yieldBudget = { filesSinceYield: 0, bytesSinceYield: 0, signal };
  if (ownership?.preserved.size) {
    const dirty = [];
    for (const rel of all) {
      await maybeYieldBudget(yieldBudget, 1);
      const key = relKey(rel);
      if (ownership.preserved.has(key) && !baselines.has(key)) dirty.push(rel);
    }
    if (dirty.length) return { dirty };
  }
  if (rawFsDegradedOverride) {
    const affected = [];
    for (const rel of all) {
      await maybeYieldBudget(yieldBudget, 1);
      if (!skipIgnoredPath(rel, linked)) affected.push(rel);
    }
    const warnMsg = `[codex-conductor] Electron 环境下 original-fs 不可用${rawFsDegradedReason ? `（${rawFsDegradedReason}）` : ''}，` +
      `跳过被忽略文件搬移并按 ignored_clash 保留工作区 ${entry.path}。`;
    if (logger?.warn) logger.warn(warnMsg);
    else console.warn(warnMsg);
    return { clashes: affected.length ? affected : ['original-fs-unavailable'], degraded: true };
  }
  const inspectCollapsedDir = async (dirRel) => {
    const dirAt = path.join(entry.path, ...dirRel.split('/'));
    let names;
    try {
      names = await readdirFn(dirAt);
    } catch {
      clashes.push(dirRel);
      return;
    }
    signal?.throwIfAborted();
    for (const name of names) {
      await maybeYieldBudget(yieldBudget, 1);
      const childRel = `${dirRel}/${name}`;
      if (skipIgnoredPath(childRel, linked, skip)) continue;
      const childAt = path.join(entry.path, ...childRel.split('/'));
      const childHome = path.join(entry.repo, ...childRel.split('/'));
      let cMine;
      try { cMine = lstatFn(childAt, { bigint: true }); } catch { clashes.push(childRel); continue; }
      if (cMine.isSymbolicLink()) continue;
      let cTheirs;
      try { cTheirs = lstatFn(childHome, { bigint: true }); } catch (error) {
        if (error.code !== 'ENOENT') { clashes.push(childRel); continue; }
        moves.push({ rel: childRel, at: childAt, home: childHome, expected: cMine });
        skip.add(childRel);
        continue;
      }
      if (isSameHardlink(cMine, cTheirs)) continue;
      if (cMine.isDirectory() && cTheirs.isDirectory()) {
        await inspectCollapsedDir(childRel);
        signal?.throwIfAborted();
        continue;
      }
      clashes.push(childRel);
    }
  };
  for (const rel of all) {
    await maybeYieldBudget(yieldBudget, 1);
    // 联接里的东西本来就在原目录；整个移走的目录，里面的不再单独处理。
    if (skipIgnoredPath(rel, linked, skip)) continue;
    const at = path.join(entry.path, ...rel.split('/'));
    const home = path.join(entry.repo, ...rel.split('/'));
    if (ownership) {
      try {
        ignoredPathStat(entry.path, rel);
        ignoredPathStat(entry.repo, rel);
      } catch { clashes.push(rel); continue; }
    }
    let mine;
    try { mine = lstatFn(at, { bigint: true }); } catch (error) {
      if (error.code !== 'ENOENT') clashes.push(rel);
      continue;
    }
    if (ownership && !mine.isFile()) { clashes.push(rel); continue; }
    if (mine.isSymbolicLink()) continue;
    const key = relKey(rel);
    if (recorded.has(key) && !baselines.has(key)) return { dirty: [rel] };
    let theirs;
    try { theirs = lstatFn(home, { bigint: true }); } catch (error) {
      if (error.code !== 'ENOENT') { clashes.push(rel); continue; }
      if (ownership && !ownership.deliver(rel) &&
          (!ownership.inherited.has(key) || recorded.has(key))) { unowned.push(rel); continue; }
      moves.push({ rel, at, home, expected: mine });
      if (mine.isDirectory()) skip.add(rel);
      continue;
    }
    if (baselines.has(key)) {
      if (!await unchangedInput(entry.repo, entry.path, rel, baselines.get(key))) return { dirty: [rel] };
      signal?.throwIfAborted();
      copies.push({ rel, at, home, expected: mine, expectedHome: theirs });
      continue;
    }
    // 开 worktree 时建的硬链接没被替换过，原目录就是同一份（dev/ino 为 0n 时视为确认不了，按冲突处理）。
    if (isSameHardlink(mine, theirs)) continue;
    // 两边都是目录：git 已列出内部文件时跳过目录由子项逐个处理；被 --directory 折叠时递归核对每个子文件硬链接。
    if (mine.isDirectory() && theirs.isDirectory()) {
      if (hasListedChild(all, rel)) continue;
      await inspectCollapsedDir(rel);
      signal?.throwIfAborted();
      continue;
    }
    clashes.push(rel);
  }
  if (clashes.length) return { clashes };
  for (const { rel, at, home } of copies) {
    const compared = await filesByteEqual(at, home, { yieldBudget });
    signal?.throwIfAborted();
    if (!compared.ok || !compared.equal) return { clashes: [rel] };
  }
  for (const { rel, at, home, expected } of moves) {
    try {
      const current = rawLstatSync(at, { bigint: true, throwIfNoEntry: false });
      if (!current || current.isSymbolicLink() || current.dev !== expected.dev || current.ino !== expected.ino ||
          current.size !== expected.size || current.mtimeNs !== expected.mtimeNs) return { clashes: [rel] };
      const directory = current.isDirectory();
      if (ownership) {
        if (!ignoredPathStat(entry.path, rel)?.isFile()) return { clashes: [rel] };
        const digest = ownership.inherited.get(relKey(rel));
        if (digest && await fileSha256(at) !== digest) return { clashes: [rel] };
        if (ignoredPathStat(entry.repo, rel, true)) return { clashes: [rel] };
      } else {
        if (rawLstatSync(home, { throwIfNoEntry: false })) return { clashes: [rel] };
        rawMkdirSync(path.dirname(home), { recursive: true });
      }
      try {
        if (directory) {
          await rename(at, home);
          signal?.throwIfAborted();
          continue;
        }
        await link(at, home);
      } catch (error) {
        signal?.throwIfAborted();
        if (error.code !== 'EXDEV') throw error;
        await cp(at, home, { recursive: directory, errorOnExist: true, force: false, mode: nodeFs.constants.COPYFILE_EXCL, verbatimSymlinks: true });
      }
      signal?.throwIfAborted();
      await rm(at, { recursive: directory, force: true });
      signal?.throwIfAborted();
    } catch (error) {
      if (['EEXIST', 'ENOTEMPTY', 'ERR_FS_CP_EEXIST'].includes(error.code)) return { clashes: [rel] };
      throw error;
    }
  }
  const verifier = copies.length && createSlotHardlinkVerifier({ slotPath: entry.path });
  for (const item of copies) {
    const checked = verifier.ok && verifier.verifyUnchangedSlotFile({ ...item, homePath: item.home });
    if (!checked.ok || checked.missing) return { clashes: [item.rel] };
    try { await unlink(item.at); } catch { return { clashes: [item.rel] }; }
    signal?.throwIfAborted();
  }
  return { moved: moves.map(item => item.rel), ...(unowned.length ? { clashes: unowned } : {}) };
}

// 原目录有没有未提交的改动或未纳入 git 的文件；都没有时返回 undefined。
export async function checkoutDirty(repo) {
  const lines = entries(await git(repo, ['status', '--porcelain', '-z', '--untracked-files=normal'], { timeout: 600_000 }))
    .filter(line => /^.. /.test(line));
  const untracked = lines.filter(line => line.startsWith('?? ')).length;
  return lines.length ? { modified: lines.length - untracked, untracked } : undefined;
}

// 物理删除 worktree 前预拆已确认为原仓硬链接的被忽略文件（例如 Windows 尾点文件名、保留名 NUL、或被宿主锁住的 *.asar）。
// 若 ls-files 失败/超时、realpath 解析失败、或重试窗口内 TOCTOU 复核/unlink 失败，立即中止并保持原 worktree 完好。
async function preUnlinkIgnoredHardlinks({
  repo, worktreePath, allLinks = [], label = '槽位', signal,
  _gitRun = gitRun, _rawFs = rawFs, _rawFsp = rawFsp, _rawFsDegraded = rawFsDegraded,
}) {
  if (_rawFsDegraded) return { ok: true };
  const listedIgnored = await _gitRun(worktreePath, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'], { timeout: 600_000 });
  signal?.throwIfAborted();
  if (listedIgnored.code !== 0) {
    return {
      ok: false,
      message: `扫描${label}被忽略文件失败（退出码 ${listedIgnored.code}${listedIgnored.stderr ? `：${listedIgnored.stderr}` : ''}），已中止移除以保持原 worktree 完整。`,
    };
  }
  if (!listedIgnored.stdout) return { ok: true };
  const linkedSet = new Set(allLinks);
  const yieldBudget = { filesSinceYield: 0, bytesSinceYield: 0, signal };
  const ignoredRels = entries(listedIgnored.stdout).map(item => cleanRel(item)).filter(Boolean);
  const verifier = createSlotHardlinkVerifier({ slotPath: worktreePath, _rawFs });
  if (!verifier.ok) {
    return {
      ok: false,
      message: `解析${label}真实路径失败（${verifier.error}），已中止移除以保持原 worktree 完整。`,
    };
  }
  for (const rel of ignoredRels) {
    await maybeYieldBudget(yieldBudget, 1);
    if (skipIgnoredPath(rel, linkedSet)) continue;
    const at = path.join(worktreePath, ...rel.split('/'));
    const home = path.join(repo, ...rel.split('/'));
    const initial = verifier.verifyHardlinkFile({ rel, at, homePath: home });
    if (!initial.ok) {
      return {
        ok: false,
        reason: initial.kind === 'non_hardlink' ? 'ignored_non_hardlink' : 'remove_failed',
        message: initial.kind === 'non_hardlink'
          ? `检测到非原仓硬链接的被忽略文件 ${rel}（${initial.detail}），已中止移除以防永久丢失并保持原 worktree 完整。`
          : `核验${label}被忽略硬链接 ${rel} 失败（${initial.detail}），已中止移除以保持原 worktree 完整。`,
        files: [rel],
      };
    }
    try {
      await retryFsBusy(async () => {
        signal?.throwIfAborted();
        const recheck = verifier.verifyHardlinkFile({
          rel,
          at,
          homePath: home,
          expected: { dev: initial.dev, ino: initial.ino },
        });
        if (!recheck.ok) {
          const abort = new Error(recheck.detail);
          abort.__toctouAbort = true;
          throw abort;
        }
        if (recheck.missing) return;
        await _rawFsp.unlink(at);
      });
      signal?.throwIfAborted();
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return {
        ok: false,
        message: error?.__toctouAbort
          ? `删除${label}被忽略硬链接 ${rel} 前实时复核未通过（${error.message}），已中止移除以保持原 worktree 完整。`
          : `删除${label}被忽略硬链接 ${rel} 失败（${error?.code || error?.message || error}），已中止移除以保持原 worktree 完整。`,
        files: [rel],
      };
    }
  }
  return { ok: true };
}

export async function closeWorktree(entry, {
  _rawFs = rawFs, _rawFsp = rawFsp, _rawFsDegraded = rawFsDegraded, _logger = console, _gitRun = gitRun,
} = {}) {
  const closeBrokenConvWorktree = async (kept = {}, fallbackMessage = '') => {
    const cleaned = await cleanupBrokenHardlinkSlot({
      repo: entry.repo,
      slotPath: entry.path,
      convPath: null,
      convBranch: entry.base_branch,
      targetBranch: entry.base_branch,
      jobBranch: null,
      baseBranch: entry.base_branch,
      _rawFs,
      _rawFsp,
      _rawFsDegraded,
      _logger,
      _gitRun,
    });
    if (cleaned.status === 'cleaned') {
      const deleted = await _gitRun(entry.repo, ['branch', '-d', entry.branch]);
      return {
        status: 'closed',
        ...kept,
        branch_deleted: deleted.code === 0,
        ...(deleted.code ? { branch_note: deleted.stderr } : {}),
      };
    }
    return {
      status: 'error',
      reason: cleaned.reason || 'remove_failed',
      message: cleaned.message || fallbackMessage || '清理残缺 worktree 失败',
      ...(cleaned.files?.length ? { files: cleaned.files } : {}),
    };
  };

  if (isDotGitConfirmedMissing(entry.path, _rawFs)) {
    const brRef = toFullHeadRef(entry.branch);
    const baseRef = toFullHeadRef(entry.base_branch);
    if (!brRef || !baseRef || sameRefName(brRef, baseRef)) {
      return { status: 'error', reason: 'invalid_branch', message: 'worktree 分支或基线分支非法（或两者相同），无法安全清理残缺目录。' };
    }
    const baseCheck = await verifyRefExistsStrict(entry.repo, baseRef, _gitRun);
    if (!baseCheck.ok || !baseCheck.exists) {
      return {
        status: 'error',
        reason: 'base_branch_missing',
        message: `基线分支 ${entry.base_branch} 不存在或无法核验${baseCheck.error ? `（${baseCheck.error}）` : ''}，无法安全清理残缺目录。`,
      };
    }
    const brCheck = await verifyRefExistsStrict(entry.repo, brRef, _gitRun);
    if (!brCheck.ok) {
      return { status: 'error', reason: 'branch_check_failed', message: `无法核验分支 ${entry.branch}：${brCheck.error}` };
    }
    if (brCheck.exists) {
      const aheadRes = await _gitRun(entry.repo, ['rev-list', '--count', `${baseRef}..${brRef}`]);
      const aheadCount = (!isGitTransportError(aheadRes) && aheadRes.code === 0)
        ? parseStrictNonNegativeInt(aheadRes.stdout)
        : null;
      if (aheadCount !== 0) {
        return { status: 'blocked', reason: 'not_merged', exists: true, broken: true, ahead: aheadCount ?? -1 };
      }
    }
    return closeBrokenConvWorktree();
  }

  let prunedLinks = null;
  if (rawExistsSync(entry.path)) {
    const pruned = await pruneStaleJunctions(entry.repo, entry.path, entry.links ?? [], {
      targetRefs: [entry.branch, entry.base_branch, 'HEAD', 'WORKTREE_HEAD'].filter(Boolean),
      checkMainRepo: true,
      cacheMs: 0,
      logger: _logger,
      _gitRun,
    });
    if (!pruned.ok) {
      return { status: 'blocked', reason: 'junction_restore_failed', files: pruned.failedPaths ?? [], count: (pruned.failedPaths ?? []).length, message: pruned.restoreError };
    }
    prunedLinks = pruned.links;
  }
  const state = await worktreeStatus(entry, { _gitRun, _rawFs });
  if (state.exists && state.broken) {
    return { status: 'error', reason: state.reason || 'git_status_failed', message: state.message || 'worktree 状态异常，无法收尾' };
  }
  if (state.exists && (state.dirty !== 0 || state.merging)) return { status: 'blocked', reason: 'worktree_dirty', ...state };
  if (state.exists && state.ahead !== 0) return { status: 'blocked', reason: 'not_merged', ...state };
  let kept = {};
  if (state.exists) {
    const liveLinks = activeDirectLinks(
      entry.path,
      [...(prunedLinks ?? entry.links ?? []), ...(await readExcludeLinks(entry.path))],
      _rawFs,
    );
    const { clashes, moved, dirty } = await keepIgnored(
      { ...entry, links: liveLinks },
      {
        ownership: entry.delivery_paths === undefined ? undefined : recycleOwnership({
          deliveryPaths: entry.delivery_paths, copyPaths: entry.copy_paths,
        }),
        rawFsDegradedOverride: _rawFsDegraded,
        logger: _logger,
        lstatFn: (p, opts) => _rawFs.lstatSync(p, opts),
        readdirFn: _rawFs === rawFs ? readdir : dir => _rawFs.readdirSync(dir),
      },
    );
    if (dirty) return { status: 'blocked', reason: 'worktree_dirty', files: dirty, count: dirty.length };
    if (clashes) {
      return { status: 'blocked', reason: 'ignored_clash', count: clashes.length, files: clashes.slice(0, 20),
        note: '以下忽略文件缺少交付依据或无法安全搬回，已保留工作区，请核对文件后再 close。' };
    }
    if (moved.length) kept = { moved_back: moved.length, moved_examples: moved.slice(0, 10) };
    const activeLinksBeforeRemove = activeDirectLinks(entry.path, liveLinks, _rawFs);
    const preUnlink = await preUnlinkIgnoredHardlinks({
      repo: entry.repo,
      worktreePath: entry.path,
      allLinks: activeLinksBeforeRemove,
      label: '对话 worktree ',
      _gitRun,
      _rawFs,
      _rawFsp,
      _rawFsDegraded,
    });
    if (!preUnlink.ok) {
      return {
        status: 'error',
        reason: preUnlink.reason || 'remove_failed',
        message: preUnlink.message,
        ...(preUnlink.files?.length ? { files: preUnlink.files } : {}),
      };
    }
    for (const rel of activeLinksBeforeRemove) {
      await unlinkJunctionInRoot(entry.path, rel);
    }
    const removed = await retryOnBusy(() => _gitRun(entry.repo, ['worktree', 'remove', entry.path]));
    if (removed.code) {
      if (isDotGitConfirmedMissing(entry.path, _rawFs)) {
        return closeBrokenConvWorktree(kept, `git worktree remove 失败：${removed.stderr}`);
      }
      return { status: 'error', message: `git worktree remove 失败：${removed.stderr}` };
    }
  }
  const deleted = await _gitRun(entry.repo, ['branch', '-d', entry.branch]);
  return { status: 'closed', ...kept, branch_deleted: deleted.code === 0, ...(deleted.code ? { branch_note: deleted.stderr } : {}) };
}

// ============================================================================
// 每单独立 worktree（per-job worktree）池管理、并回对话分支、隔离核验与安全回收
// 严格不变量：全流程绝不使用 --force、git worktree prune 或 git branch -D。
// ============================================================================

const BUSY_ERROR = /(?:EBUSY|EPERM|unable to unlink|Permission denied|cannot unlink|failed to unlink|index\.lock|Device or resource busy|being used by another process)/i;
const BUSY_DELAYS_MS = [200, 500, 1000];
const DEFAULT_IGNORED_CACHE_MS = 30_000;
const ignoredListCache = new Map();
const IDLE_UNUSABLE_DEMOTE_MS = 300_000;
const idleUnusableCache = new Map();
const SHARED_IGNORED_DIR_HINTS = new Set([
  'node_modules', '.cache', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.next', '.nuxt', '.turbo', '.vite', 'dist', 'build', 'target', '.venv', 'venv',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function retryOnBusy(fn, signal) {
  signal?.throwIfAborted();
  let result = await fn();
  for (const delay of BUSY_DELAYS_MS) {
    // 先判结果再查中止：git 已经生效（如 update-ref 已前移目的分支）时必须把结果交回调用方记账，不能因卸载丢掉。
    if (!result.code || !BUSY_ERROR.test(`${result.stderr}\n${result.stdout}`)) return result;
    signal?.throwIfAborted();
    await sleep(delay);
    signal?.throwIfAborted();
    result = await fn();
  }
  return result;
}

export function clearIgnoredCache(repo) {
  if (!repo) ignoredListCache.clear();
  else ignoredListCache.delete(pathKey(repo));
}

async function listIgnoredEntries(top, { cacheMs = DEFAULT_IGNORED_CACHE_MS } = {}) {
  const key = pathKey(top);
  const now = Date.now();
  const cached = cacheMs > 0 ? ignoredListCache.get(key) : undefined;
  if (cached && now - cached.at < cacheMs) return cached;
  const all = entries(await git(top, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { timeout: 600_000 }));
  const dirs = all.filter(entry => entry.endsWith('/')).map(entry => entry.slice(0, -1));
  const snapshot = { at: now, dirs };
  if (cacheMs > 0) ignoredListCache.set(key, snapshot);
  return snapshot;
}

async function writeExcludeFile(worktreePath, links) {
  const gitDir = (await git(worktreePath, ['rev-parse', '--absolute-git-dir'])).trim();
  rawWriteFileSync(path.join(gitDir, 'conversation-links.exclude'),
    [...new Set(links)].sort().map(rel => `/${rel.replace(/[*?[\\]/g, '\\$&').replace(/ $/, '\\ ')}\n`).join(''));
}

async function readExcludeLinks(worktreePath) {
  try {
    const gitDir = (await git(worktreePath, ['rev-parse', '--absolute-git-dir'])).trim();
    const raw = rawReadFileSync(path.join(gitDir, 'conversation-links.exclude'), 'utf8');
    return raw.split('\n').map(line => line.trim()).filter(Boolean)
      .map(line => line.replace(/^\//, '').replace(/\\([*?[\]\\ ])/g, '$1'));
  } catch {
    return [];
  }
}

const lexists = (p) => { try { rawLstatSync(p); return true; } catch { return false; } };

function ignoredRelativePath(rel) {
  const value = cleanRel(rel);
  if (!value || path.isAbsolute(rel) || value.includes(':') ||
      value.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error(`ignored_path_invalid: ${rel}`);
  }
  return value;
}

// 拆除过期 junction：
// - 只拆插件自己建的（在 prevLinks 或 conversation-links.exclude 中）、非 git 跟踪符号链接（120000）、且 readlink/realpath 目标落在原仓库 top 之内的 junction；
// - 遇到用户手动外部 junction 或 git 跟踪符号链接一律不拆，只写警告日志；
// - 拆掉与 WORKTREE_HEAD 重叠的 junction 后，立刻执行 git checkout HEAD -- <dirs> 恢复被跟踪文件，并核对 git status 无因此冒出的 D。
export async function pruneStaleJunctions(top, worktree, prevLinks = [], {
  targetRefs = ['HEAD'], checkMainRepo = true, detachAll = false, cacheMs = 0, logger = console, _gitRun = gitRun, signal,
} = {}) {
  const runGit = _gitRun;
  const refs = [...new Set([...(targetRefs ?? []), ...(checkMainRepo ? ['HEAD'] : [])].filter(Boolean))];
  const tracked = await trackedTreeInfo(top, refs, { worktreeDir: worktree, runGit });
  signal?.throwIfAborted();
  const worktreeHead = await trackedTreeInfo(worktree, ['HEAD'], { runGit });
  signal?.throwIfAborted();
  const gitSymlinks = await trackedSymlinksInHead(worktree, runGit);
  signal?.throwIfAborted();
  const known = new Set([...(prevLinks ?? []), ...(await readExcludeLinks(worktree))].filter(Boolean).map(ignoredRelativePath));
  signal?.throwIfAborted();
  const desiredDirs = checkMainRepo && known.size > 0
    ? new Set((await listIgnoredEntries(top, { cacheMs })).dirs.map(relKey))
    : null;
  signal?.throwIfAborted();
  const knownKeys = new Set([...known].map(relKey));
  const removed = [];

  const warn = (msg) => (logger?.warn ? logger.warn(msg) : console.warn(msg));
  for (const rel of known) {
    const target = path.join(top, ...rel.split('/'));
    const stale = detachAll || overlapsTracked(rel, tracked) ||
      (checkMainRepo && (!desiredDirs.has(relKey(rel)) || !rawExistsSync(target)));
    if (!stale) continue;
    if (!isDirectSymlinkInRoot(worktree, rel)) continue;
    if (gitSymlinks.has(relKey(rel))) {
      warn(`[codex-conductor] 跳过拆除 git 跟踪的符号链接：${rel}（${worktree}）`);
      continue;
    }
    const tgt = symlinkTargetInsideRepo(top, worktree, rel);
    if (!tgt.ok || (detachAll && !sameRealPath(tgt.target, target))) {
      warn(`[codex-conductor] 跳过拆除目标不在原仓库内的链接：${rel} -> ${tgt.target || '未知'}（${worktree}）`);
      continue;
    }
    if (await unlinkJunctionInRoot(worktree, rel, signal)) removed.push(rel);
    signal?.throwIfAborted();
  }
  // 对于不在插件链接清单里、但与目标提交跟踪目录同名的外部手动 junction 或 git 跟踪符号链接，绝不拆除，只记日志。
  for (const dir of tracked.dirs) {
    if (knownKeys.has(relKey(dir))) continue;
    if (!isDirectSymlinkInRoot(worktree, dir)) continue;
    if (gitSymlinks.has(relKey(dir))) {
      warn(`[codex-conductor] 检测到与目标路径重叠的 git 跟踪符号链接，保留不拆：${dir}（${worktree}）`);
    } else {
      const tgt = symlinkTargetInsideRepo(top, worktree, dir);
      warn(`[codex-conductor] 检测到非插件管理的手动 junction/符号链接，保留不拆：${dir} -> ${tgt.target || '未知'}（${worktree}）`);
    }
  }

  const remaining = [];
  for (const rel of known) {
    if (isDirectSymlinkInRoot(worktree, rel)) remaining.push(rel);
  }
  remaining.sort();
  const uniqueRemoved = [...new Set(removed)];
  if (uniqueRemoved.length && !detachAll) {
    await writeExcludeFile(worktree, remaining).catch(() => {});
    signal?.throwIfAborted();
  }

  // 拆掉与 WORKTREE_HEAD 重叠的 junction 后，立即用 git checkout HEAD -- 恢复被跟踪文件并确认无 D 删除。
  const toRestore = uniqueRemoved.filter(rel => overlapsTracked(rel, worktreeHead));
  if (toRestore.length) {
    const restored = await retryOnBusy(() => runGit(worktree, ['checkout', 'HEAD', '--', ...toRestore]), signal);
    if (restored.code !== 0) {
      return {
        ok: false,
        restoreFailed: true,
        restoreError: restored.stderr || `git checkout HEAD 恢复失败（退出码 ${restored.code}）`,
        failedPaths: toRestore,
        links: remaining,
        removed: uniqueRemoved,
      };
    }
    const stCheck = await runGit(worktree, ['status', '--porcelain', '-z', '--untracked-files=no', '--', ...toRestore]);
    if (stCheck.code !== 0) {
      return {
        ok: false,
        restoreFailed: true,
        restoreError: stCheck.stderr || `恢复后 git status 校验失败（退出码 ${stCheck.code}）`,
        failedPaths: toRestore,
        links: remaining,
        removed: uniqueRemoved,
      };
    }
    const deletedAfter = entries(stCheck.stdout)
      .filter(line => line.length >= 4 && (line[0] === 'D' || line[1] === 'D'))
      .map(line => line.slice(3));
    if (deletedAfter.length) {
      return {
        ok: false,
        restoreFailed: true,
        restoreError: `拆旧 junction 恢复后仍有被删除文件：${deletedAfter.slice(0, 10).join(', ')}`,
        failedPaths: toRestore,
        deletedAfterRestore: deletedAfter,
        links: remaining,
        removed: uniqueRemoved,
      };
    }
  }

  return { ok: true, restoreFailed: false, links: remaining, removed: uniqueRemoved, ...(detachAll ? { tracked } : {}) };
}

async function legacyHardlinks(top, worktree) {
  const hardlinks = [];
  const inspect = async rel => {
    const at = path.join(worktree, rel);
    const mine = rawLstatSync(at, { bigint: true });
    if (mine.isSymbolicLink()) throw new Error(`ignored_link_unverified: ${rel}`);
    if (mine.isDirectory()) {
      if (!ignoredPathStat(top, rel)?.isDirectory()) return;
      if (lexists(path.join(at, '.git'))) throw new Error(`ignored_nested_repo: ${rel}`);
      for (const name of await readdir(at)) await inspect(ignoredRelativePath(`${rel}/${name}`));
    } else if (mine.isFile() && mine.nlink !== 1n) {
      hardlinks.push({ rel, at, homePath: path.join(top, rel), expected: { dev: mine.dev, ino: mine.ino } });
    }
  };
  const existing = await git(worktree, ['ls-files', '-z', '--others', '--directory'], { timeout: 600_000 });
  for (const entry of entries(existing)) await inspect(ignoredRelativePath(entry));
  return hardlinks;
}

function ignoredPathStat(root, rel, createParents = false) {
  let current = root;
  const parts = rel.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = rawLstatSync(current, { throwIfNoEntry: false, bigint: true });
    if (stat?.isSymbolicLink()) throw new Error(`ignored_link_unverified: ${rel}`);
    if (index === parts.length - 1) return stat;
    if (stat && !stat.isDirectory()) throw new Error(`ignored_parent_not_directory: ${rel}`);
    if (!stat && createParents) rawMkdirSync(current);
    else if (!stat) return null;
  }
}

async function inputFingerprint(repo, worktree, rel) {
  const at = path.join(worktree, rel);
  if (rawFsDegraded || ignoredRelativePath(rel) !== rel || !ignoredPathStat(repo, rel)?.isFile() ||
      !ignoredPathStat(worktree, rel)?.isFile()) return null;
  const home = rawLstatSync(path.join(repo, rel), { bigint: true });
  const copy = rawLstatSync(at, { bigint: true });
  if (copy.nlink !== 1n || !copy.dev || !copy.ino || !home.dev || !home.ino) return null;
  const digest = await computeGitBlobOid(at, { size: copy.size, algorithm: 'sha256' });
  if (!digest.ok) throw new Error(`input_hash_failed: ${rel}: ${digest.error}`);
  return `${home.dev}:${home.ino}:${copy.dev}:${copy.ino}:${copy.mode & 0o100n}:${digest.oid}`;
}

async function unchangedInput(repo, worktree, rel, baseline) {
  if (!baseline) return false;
  try { return await inputFingerprint(repo, worktree, rel) === baseline; }
  catch { return false; }
}

export async function syncIgnored(top, worktree, prevLinks = [], {
  targetRef = 'WORKTREE_HEAD', logger = console, _gitRun = gitRun,
  scope = [], inputPaths = [], copyPaths = [], copyBaselines = {}, cwd = worktree, convPath,
} = {}) {
  if (sameRealPath(top, worktree) || rawLstatSync(worktree).isSymbolicLink()) throw new Error('ignored_invalid_worktree');
  const targetRefs = [targetRef, 'WORKTREE_HEAD', 'HEAD'].filter(Boolean);
  const pruned = await pruneStaleJunctions(top, worktree, prevLinks, {
    targetRefs, checkMainRepo: false, detachAll: true, logger, _gitRun,
  });
  if (!pruned.ok) {
    throw new Error(`junction_restore_failed: ${pruned.restoreError}`);
  }

  if (pruned.links.length) throw new Error(`ignored_link_unverified: ${pruned.links[0]}`);
  const copies = new Map(copyPaths.map(ignoredRelativePath).map(rel => [relKey(rel), rel]));
  const baselines = inputBaselines(copyBaselines);
  const requested = scope => resolveJobScope(top, { worktreePath: worktree, cwd, convPath, scope })
    .filter(rel => rel !== '.' && !overlapsTracked(rel, pruned.tracked)).map(ignoredRelativePath);
  const paths = new Set([...requested(['.', ...(scope ?? [])]), ...requested(inputPaths)]);
  const legacy = await legacyHardlinks(top, worktree);
  const legacyKeys = new Set(legacy.map(item => relKey(item.rel)));
  if (paths.size || legacy.length) {
    const candidates = new Set([...paths, ...legacy.map(item => item.rel)]);
    const result = await _gitRun(top, ['check-ignore', '-z', '--stdin'], { input: [...candidates].join('\0') + '\0' });
    if (result.code !== 0 && result.code !== 1) {
      for (const rel of candidates) ignoredPathStat(top, rel);
      throw new Error(`git check-ignore 失败：${result.stderr}`);
    }
    const ignored = new Set(entries(result.stdout).map(relKey));
    if (legacy.length) {
      const local = await _gitRun(worktree, ['check-ignore', '-z', '--stdin'], { input: legacy.map(item => item.rel).join('\0') + '\0' });
      if (local.code !== 0 && local.code !== 1) throw new Error(`git check-ignore 失败：${local.stderr}`);
      const localIgnored = new Set(entries(local.stdout).map(relKey));
      const verifier = createSlotHardlinkVerifier({ slotPath: worktree });
      if (!verifier.ok) throw new Error(`ignored_link_unverified: ${verifier.error}`);
      for (const item of legacy) {
        const key = relKey(item.rel);
        if (!ignored.has(key) || !localIgnored.has(key) || copies.has(key)) {
          throw new Error(`ignored_link_unverified: ${item.rel}`);
        }
      }
      for (const item of legacy) {
        const checked = verifier.verifyHardlinkFile(item);
        if (!checked.ok || checked.missing || !ignoredPathStat(top, item.rel)?.isFile()) {
          throw new Error(`ignored_link_unverified: ${item.rel}`);
        }
        await unlink(item.at);
      }
    }
    for (const rel of paths) {
      if (!ignored.has(relKey(rel))) continue;
      const source = ignoredPathStat(top, rel);
      if (ignoredPathStat(worktree, rel, true) || !source) continue;
      const at = path.join(worktree, rel);
      if (source.isDirectory()) {
        rawMkdirSync(at);
      } else if (source.isFile()) {
        await rawFsp.copyFile(path.join(top, rel), at, nodeFs.constants.COPYFILE_EXCL | nodeFs.constants.COPYFILE_FICLONE);
        const key = relKey(rel);
        copies.set(key, rel);
        if (legacyKeys.has(key)) continue;
        const fingerprint = await inputFingerprint(top, worktree, rel);
        if (fingerprint) baselines.set(key, fingerprint);
      }
    }
  }
  await writeExcludeFile(worktree, []);
  return { links: [], hardlinks: 0, copyPaths: [...copies.values()].sort(), copyBaselines: Object.fromEntries(baselines),
    skipped: 0, skipped_examples: [] };
}

function collapseNormalized(p) {
  const s = normalized(p);
  if (/^[A-Za-z]:/.test(s)) {
    const drive = s.slice(0, 2);
    const rest = path.posix.normalize(s.slice(2) || '/');
    const clean = rest.length > 1 ? rest.replace(/\/+$/, '') : rest;
    return `${drive}${clean.startsWith('/') ? clean : `/${clean}`}`;
  }
  const clean = path.posix.normalize(s);
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

function resolveUnderDir(raw, dir) {
  const trimmed = raw.trim();
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(trimmed)) return collapseNormalized(trimmed);
  const base = collapseNormalized(dir);
  const rel = trimmed.replace(/\\/g, '/');
  return collapseNormalized(`${base.endsWith('/') ? base : `${base}/`}${rel}`);
}

function toLocalPath(p) {
  let input = String(p).trim();
  if (process.platform === 'win32') {
    const mount = /^\/mnt\/([A-Za-z])(\/.*)?$/.exec(input.replace(/\\/g, '/'));
    if (mount) input = `${mount[1]}:${mount[2] ?? '/'}`;
  }
  return input;
}

function isRealDirectory(dirPath, fsOps = rawFs) {
  try {
    const st = (fsOps?.lstatSync ?? rawLstatSync)(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  return pathKey(resolveRealPath(dirPath, fsOps)) === pathKey(dirPath);
}

// 同步读取槽位的 conversation-links.exclude（不启子进程；仅在 cwd 落入主仓且调用方未传 links 时调用）。
function readExcludeLinksSync(slotPath) {
  const localSlot = toLocalPath(slotPath);
  const gitMarker = path.join(localSlot, '.git');
  let text;
  try {
    const st = rawLstatSync(gitMarker);
    if (!st.isFile()) return null;
    text = rawReadFileSync(gitMarker, 'utf8').trim();
  } catch {
    return null;
  }
  if (!/^gitdir:\s*/i.test(text)) return null;
  const rawGitDir = toLocalPath(text.replace(/^gitdir:\s*/i, '').trim());
  const gitDir = /^(?:[A-Za-z]:[\\/]|\/)/.test(rawGitDir)
    ? rawGitDir
    : path.resolve(localSlot, rawGitDir);
  try {
    const raw = rawReadFileSync(path.join(gitDir, 'conversation-links.exclude'), 'utf8');
    return raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      .map(line => cleanRel(line.replace(/^\//, '').replace(/\\([*?[\]\\ ])/g, '$1')))
      .filter(Boolean);
  } catch {
    return null;
  }
}

// 以已 realpath 的 cwdReal（R）为基准，按 runner 实际解析方式求物理路径：
// 含 `..` 时逐级展开已存在祖先的 realpath 后再折叠 `..`，防止穿过 junction/symlink 前被词法折叠。
function resolvePhysicalFromRealCwd(cwdReal, raw, fsOps = rawFs) {
  const local = toLocalPath(raw);
  const isAbs = /^(?:[A-Za-z]:[\\/]|\/)/.test(local);
  if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(local)) {
    const joined = isAbs ? local : path.resolve(cwdReal, local);
    return resolveRealPath(joined, fsOps);
  }
  const norm = local.replace(/\\/g, '/');
  let cur;
  let rest;
  if (isAbs) {
    const winDrive = /^([A-Za-z]:)\/(.*)$/.exec(norm);
    if (winDrive) {
      cur = `${winDrive[1]}${path.sep}`;
      rest = winDrive[2];
    } else {
      cur = path.sep;
      rest = norm.replace(/^\/+/, '');
    }
  } else {
    cur = cwdReal;
    rest = norm;
  }
  const realFn = fsOps?.realpathSync?.native ?? fsOps?.realpathSync ?? rawRealpathSync.native ?? rawRealpathSync;
  const lstatFn = fsOps?.lstatSync ?? rawLstatSync;
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, seg);
    let exists = false;
    try { lstatFn(next); exists = true; } catch { exists = false; }
    if (exists) {
      try { cur = realFn(next); } catch { cur = next; }
    } else {
      cur = next;
    }
  }
  return resolveRealPath(cur, fsOps);
}

function ambiguousExternalLockRoot(raw) {
  if (!/^(?:[A-Za-z]:[\\/]|[\\/])/.test(raw)) return null;
  const device = /^[\\/]{2}[?.][\\/]/.test(raw);
  let absolute = raw.replace(/\\/g, '/');
  if (device && /^UNC\//i.test(absolute.slice(4))) absolute = '//' + absolute.slice(8);
  else if (device && /^[A-Za-z]:\//.test(absolute.slice(4))) absolute = absolute.slice(4);
  const parts = absolute.split('/');
  const ambiguous = parts.findIndex(part => part !== '.' && part !== '..' && /[. ]$/.test(part));
  if (ambiguous < 0 && !device) return null;
  // Lock the unambiguous ancestor too: an external-only writer has no lock beneath the conversation root.
  const root = parts.slice(0, ambiguous < 0 ? -1 : ambiguous).join('/');
  return /^[A-Za-z]:$/.test(root) ? root + '/' : root || '/';
}

// 统一窄豁免判定（与 runner/codex_runner.py:_own_ignored_dir_exempt 语义完全一致）：
// (1) R = realpath(cwd) 必须严格位于某条 link 在主仓中的目标目录 T 之下（R !== T），
//     且 T 本身是真实目录（非 junction/symlink，realpath(T) === T），且 R 不在 lockBase（conv_wt）之内；
// (2) 除独立的仓库外绝对路径外，scope / writable_roots 按 R 解析的物理路径（`..` 在 realpath 后解析）必须位于 R 之内。
// R 与 T 的 realpath 每次调用各算一次，按 R 在主仓中的严格祖先前缀 O(目录深度) 查 link 集合，绝不对每条 link 调 realpath。
function evaluateOwnIgnoredDirExemption({ repo, slotPath = null, cwd, links = null, paths = [], lockBase = null } = {}) {
  const workDir = (typeof cwd === 'string' && cwd.trim()) ? cwd.trim() : null;
  if (!workDir) return { exempt: false, cwdReal: null, repoReal: null, linkRel: null, targetDir: null, physicalPaths: [] };
  const cwdReal = resolveRealPath(workDir);
  const validPaths = Array.isArray(paths) ? paths.filter(p => typeof p === 'string' && p.trim()) : [];
  const physicalPath = p => {
    const local = toLocalPath(p);
    return process.platform === 'win32' && /^\/(?!\/)/.test(local)
      ? path.posix.normalize(local) : resolvePhysicalFromRealCwd(cwdReal, p);
  };
  let physicalPaths = validPaths.map(physicalPath);

  if (typeof repo !== 'string' || !repo.trim()) {
    return { exempt: false, cwdReal, repoReal: null, linkRel: null, targetDir: null, physicalPaths };
  }
  const repoReal = resolveRealPath(repo);
  // Independent absolute paths get their own locks; paths through repository/slot boundaries keep the existing guards.
  const boundaries = [repo, repoReal, slotPath, lockBase].filter(Boolean).flatMap(p => [p, resolveRealPath(p)]);
  physicalPaths = physicalPaths.filter((phys, i) => {
    const raw = validPaths[i].trim();
    // Windows aliases cannot safely claim an independent external path, even before the file exists.
    if (ambiguousExternalLockRoot(validPaths[i]) !== null) return true;
    if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(raw) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) return true;
    const lex = collapseNormalized(raw);
    return boundaries.some(root => [lex, phys].some(p => within(p, root) || within(root, p)) || lexPassesThrough(raw, root));
  });
  physicalPaths.push(...validPaths.map(ambiguousExternalLockRoot).filter(p => p !== null).map(physicalPath));
  if (!within(cwdReal, repoReal) || pathKey(cwdReal) === pathKey(repoReal)) {
    return { exempt: false, cwdReal, repoReal, linkRel: null, targetDir: null, physicalPaths };
  }
  if (typeof lockBase === 'string' && lockBase.trim()) {
    const lockBaseReal = resolveRealPath(lockBase);
    if (within(cwdReal, lockBaseReal)) {
      return { exempt: false, cwdReal, repoReal, linkRel: null, targetDir: null, physicalPaths };
    }
  }

  let linkKeySet = null;
  if (Array.isArray(links)) {
    linkKeySet = new Set(links.filter(r => typeof r === 'string' && r).map(relKey));
  } else if (typeof slotPath === 'string' && slotPath.trim()) {
    const excludeLinks = readExcludeLinksSync(slotPath);
    if (excludeLinks !== null) linkKeySet = new Set(excludeLinks.map(relKey));
  }

  const relR = normalized(cwdReal).slice(normalized(repoReal).length).replace(/^\/+/, '');
  const parts = relR.split('/').filter(Boolean);
  let matchedRel = null;
  let matchedTarget = null;
  let prefix = '';
  const localSlot = (typeof slotPath === 'string' && slotPath.trim()) ? toLocalPath(slotPath) : null;
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
    const candidateT = path.join(repoReal, ...prefix.split('/'));
    if (linkKeySet !== null) {
      if (!linkKeySet.has(relKey(prefix))) continue;
    } else if (localSlot) {
      if (!isDirectSymlinkInRoot(localSlot, prefix)) continue;
      if (pathKey(resolveRealPath(path.join(localSlot, ...prefix.split('/')))) !== pathKey(candidateT)) continue;
    } else {
      continue;
    }
    if (!isRealDirectory(candidateT)) continue;
    matchedRel = prefix;
    matchedTarget = candidateT;
    break;
  }

  if (!matchedRel) {
    return { exempt: false, cwdReal, repoReal, linkRel: null, targetDir: null, physicalPaths };
  }
  const allWithinR = physicalPaths.every(phys => within(phys, cwdReal));
  return {
    exempt: allWithinR,
    cwdReal,
    repoReal,
    linkRel: allWithinR ? matchedRel : null,
    targetDir: allWithinR ? matchedTarget : null,
    physicalPaths,
  };
}

// 低成本判断写单 scope 是否落入共享被忽略目录（junction 指向原仓库同一物理目录）。
// 先做词法短路，R/T 的 realpath 每次最多算一次，绝不在 links 循环内调 realpath。
export function sharedIgnoredOverlap(repo, baseDir, scope, links = [], { cwd, lockBase, allPaths } = {}) {
  if (!Array.isArray(scope) || !scope.length || !Array.isArray(links) || !links.length) return [];
  const validScope = scope.filter(p => typeof p === 'string' && p.trim());
  if (!validScope.length) return [];

  const workDir = (typeof cwd === 'string' && cwd.trim()) ? cwd.trim() : baseDir;
  const baseNorm = pathKey(baseDir);
  const repoNorm = pathKey(repo);
  const workDirNorm = pathKey(workDir);
  const needsExemptionCheck = workDirNorm !== baseNorm || within(workDir, repo);

  let exemptKey = null;
  let repoRealNorm = null;
  const candidateKeys = validScope.map(p => pathKey(resolveUnderDir(p, workDir)));

  if (needsExemptionCheck) {
    const checkPaths = Array.isArray(allPaths) && allPaths.length ? allPaths : validScope;
    const exemption = evaluateOwnIgnoredDirExemption({ repo, slotPath: baseDir, cwd: workDir, links, paths: checkPaths, lockBase });
    if (exemption.repoReal) repoRealNorm = pathKey(exemption.repoReal);
    if (exemption.exempt && exemption.linkRel) {
      exemptKey = relKey(exemption.linkRel);
    } else if (exemption.cwdReal) {
      for (const raw of validScope) {
        candidateKeys.push(pathKey(resolvePhysicalFromRealCwd(exemption.cwdReal, raw)));
      }
    }
  }

  const basePrefix = baseNorm.endsWith('/') ? baseNorm : `${baseNorm}/`;
  const repoPrefix = repoNorm.endsWith('/') ? repoNorm : `${repoNorm}/`;
  const repoRealPrefix = repoRealNorm && repoRealNorm !== repoNorm
    ? (repoRealNorm.endsWith('/') ? repoRealNorm : `${repoRealNorm}/`)
    : null;
  const uniqueKeys = [...new Set(candidateKeys)];

  const hits = [];
  for (const rel of links) {
    if (typeof rel !== 'string' || !rel) continue;
    const rk = relKey(rel);
    if (exemptKey && rk === exemptKey) continue;
    const baseTarget = `${basePrefix}${rk}`;
    const repoTarget = `${repoPrefix}${rk}`;
    const repoRealTarget = repoRealPrefix ? `${repoRealPrefix}${rk}` : null;
    const matched = uniqueKeys.some(pk =>
      pk === baseTarget || pk.startsWith(`${baseTarget}/`) ||
      pk === repoTarget || pk.startsWith(`${repoTarget}/`) ||
      (repoRealTarget !== null && (pk === repoRealTarget || pk.startsWith(`${repoRealTarget}/`))),
    );
    if (matched) hits.push(rel);
  }
  return [...new Set(hits)];
}

// 补充检测尚未建出目录、但已在 .gitignore 中忽略的常见共享依赖/缓存/构建目录（如 node_modules、dist、.cache）。
export async function checkSharedIgnoredScope(repo, baseDir, scope, links = [], options = {}) {
  const hits = sharedIgnoredOverlap(repo, baseDir, scope, links, options);
  if (hits.length || !Array.isArray(scope) || !scope.length) return hits;
  const suspects = [];
  for (const raw of scope) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const abs = /^(?:[A-Za-z]:[\\/]|\/)/.test(raw.trim()) ? raw.trim() : path.join(baseDir, raw.trim());
    let rel;
    if (within(abs, baseDir)) rel = normalized(abs).slice(normalized(baseDir).length).replace(/^\/+/, '');
    else if (within(abs, repo)) rel = normalized(abs).slice(normalized(repo).length).replace(/^\/+/, '');
    if (!rel) continue;
    const parts = rel.split('/').filter(Boolean);
    const hitIndex = parts.findIndex(seg => SHARED_IGNORED_DIR_HINTS.has(seg.toLowerCase()));
    if (hitIndex >= 0) suspects.push(parts.slice(0, hitIndex + 1).join('/'));
  }
  if (!suspects.length) return [];
  const unique = [...new Set(suspects)];
  const checked = await gitRun(repo, ['check-ignore', '-z', '--', ...unique]);
  if (checked.code !== 0) return [];
  return [...new Set(entries(checked.stdout).map(item => item.replace(/\/$/, '')))];
}

function jobPoolParent(repo, root) {
  return path.join(root || path.join(path.dirname(repo), 'conversation-worktrees'), path.basename(repo), '_j');
}

function sameDrive(a, b) {
  const da = /^([A-Za-z]):/.exec(normalized(a))?.[1]?.toLowerCase();
  const db = /^([A-Za-z]):/.exec(normalized(b))?.[1]?.toLowerCase();
  return !da || !db || da === db;
}

// 沿父目录向上找到最深存在节点做 realpath（优先 rawRealpathSync.native 以展开 Windows 8.3 短路径），再拼回尚不存在的后缀。
export function resolveRealPath(targetPath, fsOps = rawFs) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return targetPath;
  const input = toLocalPath(targetPath);
  const abs = path.resolve(input);
  const existsFn = fsOps?.existsSync ?? rawExistsSync;
  const realFn = fsOps?.realpathSync?.native ?? fsOps?.realpathSync ?? rawRealpathSync.native ?? rawRealpathSync;
  const tail = [];
  let cur = abs;
  for (let i = 0; i < 64; i++) {
    if (existsFn(cur)) {
      try {
        const real = realFn(cur);
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch {
        return abs;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return abs;
}

export const realPathKey = (p, fsOps = rawFs) => pathKey(resolveRealPath(p, fsOps));
export const withinReal = (p, root, fsOps = rawFs) => {
  if (typeof p !== 'string' || !p || typeof root !== 'string' || !root) return false;
  return within(p, root) || within(resolveRealPath(p, fsOps), resolveRealPath(root, fsOps));
};
export const sameRealPath = (a, b, fsOps = rawFs) => {
  if (typeof a !== 'string' || !a || typeof b !== 'string' || !b) return false;
  return pathKey(a) === pathKey(b) || pathKey(resolveRealPath(a, fsOps)) === pathKey(resolveRealPath(b, fsOps));
};

function lexPassesThrough(lexPath, targetReal) {
  const local = toLocalPath(lexPath);
  if (process.platform === 'win32' && /^\/(?!\/)/.test(local)) return false;
  let cur = path.resolve(local);
  for (let i = 0; i < 64; i++) {
    if (within(resolveRealPath(cur), targetReal)) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

// 换槽时同时核对原始写入参数和最终启动参数，避免路径映射掩盖显式指定的旧槽或主仓。
export function findSwitchedSlotEscapes(slot, previousSlot, cwd, args, requested) {
  const roots = [slot.repo, path.dirname(slot.conv_path), path.dirname(slot.path), previousSlot].filter(Boolean);
  const realRoots = roots.map(root => resolveRealPath(root));
  const slotReal = resolveRealPath(slot.path);
  const cwdReal = resolveRealPath(cwd);
  const escapes = [];
  const overlaps = (candidate, root) => within(candidate, root) || within(root, candidate);
  const check = (field, raw) => {
    // 盘符相对路径在 Windows 和 WSL runner 上的起点不同。
    if (/^[A-Za-z]:(?![\\/])/.test(raw.trim())) {
      escapes.push(`${field}（${raw}）`);
      return;
    }
    const lex = resolveUnderDir(raw, cwd);
    // 用本机路径先折叠 .. 再展开 junction，保留 WSL 的 /mnt 路径。
    const folded = path.resolve(toLocalPath(cwd), toLocalPath(raw).replaceAll('\\', '/'));
    const lexReal = resolveRealPath(folded);
    const physical = resolvePhysicalFromRealCwd(cwdReal, raw);
    if (within(lex, slot.path) && within(lexReal, slotReal) && within(physical, slotReal)) return;
    if (field === 'cwd' || roots.some(root => overlaps(lex, root)) ||
        realRoots.some(root => overlaps(lexReal, root) || overlaps(physical, root))) {
      escapes.push(`${field}（${raw}）`);
    }
  };
  check('cwd', cwd);
  for (const field of ['scope', 'writable_roots']) {
    for (const raw of new Set([...(requested[field] ?? []), ...(args[field] ?? [])])) check(field, raw);
  }
  return escapes;
}

// 检查词法上位于 slotPath 内的路径，经 realpath 解析后是否穿过 junction/符号链接落到槽位目录之外；返回逃逸后的物理路径。
// 当工作目录 cwd 自身真实路径落在槽位之外时，仅当严格满足统一窄豁免条件（R=realpath(cwd) 严格位于主仓某条 link 指向的真实目录 T 之下，
// 且全部路径按 R 解析的物理路径仍在 R 之内）时豁免；否则落到槽位之外的物理路径一律返回为逃逸并触发整锁。
export function findJunctionEscapes(slotPath, paths = [], { cwd, repo, links, lockBase } = {}) {
  if (!slotPath || !Array.isArray(paths) || !paths.length) return [];
  const slotReal = resolveRealPath(slotPath);
  const workDir = (typeof cwd === 'string' && cwd.trim()) ? cwd.trim() : null;
  if (!workDir) {
    const escapes = [];
    for (const raw of paths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const trimmed = raw.trim();
      const lex = /^(?:[A-Za-z]:[\\/]|\/)/.test(trimmed) ? path.resolve(trimmed) : path.resolve(slotReal, trimmed);
      if (!within(lex, slotPath) && !within(lex, slotReal) && !lexPassesThrough(lex, slotReal)) continue;
      const real = resolveRealPath(lex);
      if (!within(real, slotReal)) escapes.push(real);
    }
    return [...new Set(escapes)];
  }

  const cwdReal = resolveRealPath(workDir);
  if (within(cwdReal, slotReal)) {
    const escapes = [];
    for (const raw of paths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const local = toLocalPath(raw);
      const lex = /^(?:[A-Za-z]:[\\/]|\/)/.test(local) ? path.resolve(local) : path.resolve(cwdReal, local);
      if (!within(lex, slotPath) && !within(lex, slotReal) && !lexPassesThrough(lex, slotReal)) continue;
      const phys = resolvePhysicalFromRealCwd(cwdReal, raw);
      if (!within(phys, slotReal)) escapes.push(phys);
    }
    return [...new Set(escapes)];
  }

  const exemption = evaluateOwnIgnoredDirExemption({ repo, slotPath, cwd: workDir, links, paths, lockBase });
  if (exemption.exempt) return [];
  const escapes = [];
  for (const phys of exemption.physicalPaths) {
    if (!within(phys, slotReal)) escapes.push(phys);
  }
  return [...new Set(escapes)];
}

async function checkGitMarker(worktreePath, refName) {
  const res = await gitRun(worktreePath, ['rev-parse', '--quiet', '--verify', refName]);
  if (res.code === 0) return { present: true, failed: false };
  if (res.code === 1) return { present: false, failed: false };
  return { present: false, failed: true, error: res.stderr || `rev-parse ${refName} 退出码 ${res.code}` };
}

async function hasGitMarker(worktreePath, refName) {
  return (await checkGitMarker(worktreePath, refName)).present;
}

async function checkRebasing(worktreePath) {
  const marker = await checkGitMarker(worktreePath, 'REBASE_HEAD');
  if (marker.failed) return marker;
  if (marker.present) return { present: true, failed: false };
  const gd = await gitRun(worktreePath, ['rev-parse', '--absolute-git-dir']);
  if (gd.code !== 0) return { present: false, failed: true, error: gd.stderr || `rev-parse --absolute-git-dir 退出码 ${gd.code}` };
  const dir = gd.stdout.trim();
  return { present: rawExistsSync(path.join(dir, 'rebase-merge')) || rawExistsSync(path.join(dir, 'rebase-apply')), failed: false };
}

async function isRebasing(worktreePath) {
  return (await checkRebasing(worktreePath)).present;
}

async function pendingJobFiles(status, repo, worktree, { preservedUntracked, copyPaths, copyBaselines } = {}) {
  const files = entries(status);
  if (!preservedUntracked?.length && !copyPaths?.length) return files;
  const preserved = recyclePathSet(preservedUntracked);
  const copies = recyclePathSet(copyPaths);
  const baselines = inputBaselines(copyBaselines);
  const pending = [];
  for (const item of files) {
    if (item.startsWith('?? ')) {
      const rel = item.slice(3);
      const key = relKey(rel);
      if (copies.has(key)) {
        if (await unchangedInput(repo, worktree, rel, baselines.get(key))) continue;
      } else if (preserved.has(key)) {
        try {
          const stat = ignoredPathStat(worktree, rel);
          if (stat?.isFile() && stat.nlink === 1n && !ignoredPathStat(repo, rel)) continue;
        } catch {}
      }
    }
    pending.push(item);
  }
  return pending;
}

export async function slotState(repo, slotPath, options = {}) {
  const { convBranch, targetBranch, baseBranch, jobBranch, idleReuse } = options;
  let baselineBranch = targetBranch || convBranch;
  const exists = rawExistsSync(slotPath);
  const errors = [];
  if (!baselineBranch) {
    const mainRes = await resolveMainBranchRef(repo, baseBranch);
    if (!mainRes.ok || !mainRes.ref) errors.push(mainRes.error || '无法确定槽位的主线基线');
    else baselineBranch = mainRes.ref;
  }
  if (targetBranch && typeof targetBranch === 'string' && targetBranch.startsWith('intent/')) {
    const targetRef = toFullHeadRef(targetBranch);
    if (targetRef) {
      const targetCheck = await verifyRefExistsStrict(repo, targetRef);
      if (!targetCheck.ok) {
        errors.push(targetCheck.error || `rev-parse ${targetBranch} 失败`);
      } else if (!targetCheck.exists) {
        // 目的分支已合并进主线并被删除时，退回主线分支核验（绝不退回 HEAD）。
        const mainRes = await resolveMainBranchRef(repo, baseBranch);
        if (!mainRes.ok) errors.push(mainRes.error || '解析主线分支失败');
        else if (mainRes.ref) baselineBranch = mainRes.ref;
      }
    }
  }
  if (!exists) {
    let branchExists = false;
    let ahead = 0;
    if (jobBranch) {
      const br = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${jobBranch}`]);
      if (br.code === 0) branchExists = true;
      else if (br.code !== 1) errors.push(br.stderr || `rev-parse ${jobBranch} 退出码 ${br.code}`);
      if (branchExists && baselineBranch) {
        const count = await gitRun(repo, ['rev-list', '--count', `${baselineBranch}..${jobBranch}`]);
        if (count.code === 0) ahead = Number(count.stdout.trim()) || 0;
        else { ahead = -1; errors.push(count.stderr || `rev-list 退出码 ${count.code}`); }
      }
    }
    const unknown = errors.length > 0;
    return {
      exists: false, ok: !unknown, unknown, ...(unknown ? { error: errors.join('; ') } : {}),
      dirty: unknown ? -1 : 0, dirty_files: [], merging: false, cherry_picking: false, rebasing: false,
      in_progress: false, head: '', branch: '', branch_exists: branchExists, ahead, branch_ahead: ahead, head_ahead: -1,
    };
  }
  const [statusRes, mergeCheck, cherryCheck, rebaseCheck, headRes, branchRes] = await Promise.all([
    gitRun(slotPath, ['status', '--porcelain', '-z', '--untracked-files=all', ...(idleReuse ? ['--ignored'] : [])]),
    checkGitMarker(slotPath, 'MERGE_HEAD'),
    checkGitMarker(slotPath, 'CHERRY_PICK_HEAD'),
    checkRebasing(slotPath),
    gitRun(slotPath, ['rev-parse', '--verify', 'HEAD']),
    gitRun(slotPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  ]);
  if (statusRes.code !== 0) errors.push(statusRes.stderr || `git status 退出码 ${statusRes.code}`);
  if (mergeCheck.failed) errors.push(mergeCheck.error);
  if (cherryCheck.failed) errors.push(cherryCheck.error);
  if (rebaseCheck.failed) errors.push(rebaseCheck.error);
  if (headRes.code !== 0) errors.push(headRes.stderr || `rev-parse HEAD 退出码 ${headRes.code}`);
  if (branchRes.code !== 0 && branchRes.code !== 1) errors.push(branchRes.stderr || `symbolic-ref HEAD 退出码 ${branchRes.code}`);

  const liveLinks = idleReuse && new Set(activeDirectLinks(slotPath, idleReuse.links).map(relKey));
  const dirtyEntries = statusRes.code === 0 ? (await pendingJobFiles(statusRes.stdout, repo, slotPath, options))
    .filter(item => {
      if (!item.startsWith('!! ')) return true;
      const rel = item.slice(3);
      if (liveLinks?.has(relKey(rel))) return false;
      if (!idleReuse?.sync) return true;
      try { return !isSameHardlink(ignoredPathStat(slotPath, rel), ignoredPathStat(repo, rel)); }
      catch { return true; }
    }) : null;
  const head = headRes.code === 0 ? headRes.stdout.trim() : '';
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() : '';
  const checkBranch = jobBranch || branch;
  let branchExists = false;
  let ahead = 0;
  if (checkBranch) {
    const br = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${checkBranch}`]);
    if (br.code === 0) branchExists = true;
    else if (br.code !== 1) errors.push(br.stderr || `rev-parse ${checkBranch} 退出码 ${br.code}`);
    if (branchExists && baselineBranch) {
      const count = await gitRun(repo, ['rev-list', '--count', `${toFullHeadRef(baselineBranch)}..${toFullHeadRef(checkBranch)}`]);
      const parsed = count.code === 0 ? parseStrictNonNegativeInt(count.stdout) : null;
      if (parsed !== null) ahead = parsed;
      else { ahead = -1; errors.push(count.stderr || `rev-list 退出码 ${count.code}`); }
    }
  }
  const branchAhead = ahead;
  let headAhead = -1;
  if (baselineBranch) {
    const baseRef = toFullHeadRef(baselineBranch);
    const headBases = [baseRef];
    let headCount = await gitRun(slotPath, ['rev-list', '--count', 'HEAD', '--not', ...headBases]);
    if (headCount.code === 0 && parseStrictNonNegativeInt(headCount.stdout) > 0) {
      const mainRes = await resolveMainBranchRef(repo, baseBranch);
      if (!mainRes.ok) errors.push(mainRes.error || '无法核验槽位主线基线');
      else if (mainRes.ref && mainRes.ref !== baseRef) headBases.push(mainRes.ref);
      // Orphans and recycled detached idle slots (whose prior intent_branch was cleared on recycle)
      // may still sit on a commit safely preserved in a surviving conv/* or intent/* ref.
      if ((!targetBranch && !convBranch && !jobBranch && !branch) || (idleReuse && !branch)) {
        const refs = await gitRun(slotPath, ['for-each-ref', '--contains=HEAD', '--format=%(refname)', 'refs/heads/conv/', 'refs/heads/intent/']);
        if (refs.code !== 0) errors.push(refs.stderr || '无法核验孤儿槽位的合并引用');
        else headBases.push(...refs.stdout.trim().split(/\r?\n/).filter(ref => /^refs\/heads\/(?:conv|intent)\//.test(ref)));
      }
      if (headBases.length > 1) headCount = await gitRun(slotPath, ['rev-list', '--count', 'HEAD', '--not', ...headBases]);
    }
    const parsed = headCount.code === 0 ? parseStrictNonNegativeInt(headCount.stdout) : null;
    if (parsed !== null) headAhead = parsed;
    else errors.push(headCount.stderr || '无法核验槽位 HEAD 与基线的关系');
    const count = await gitRun(slotPath, ['rev-list', '--count', 'HEAD',
      ...(branchExists ? [toFullHeadRef(checkBranch)] : []), '--not', ...headBases]);
    ahead = count.code === 0 ? (parseStrictNonNegativeInt(count.stdout) ?? -1) : -1;
    if (ahead < 0) errors.push(count.stderr || '无法统计槽位未合并提交');
  }
  const unknown = errors.length > 0;
  const merging = mergeCheck.present;
  const cherryPicking = cherryCheck.present;
  const rebasing = rebaseCheck.present;
  return {
    exists: true,
    ok: !unknown,
    unknown,
    ...(unknown ? { error: errors.join('; ') } : {}),
    dirty: dirtyEntries ? dirtyEntries.length : -1,
    dirty_files: dirtyEntries ? dirtyEntries.slice(0, 10).map(e => e.slice(3)) : [],
    merging,
    cherry_picking: cherryPicking,
    rebasing,
    in_progress: merging || cherryPicking || rebasing,
    head,
    branch,
    branch_exists: branchExists,
    ahead,
    branch_ahead: branchAhead,
    head_ahead: headAhead,
  };
}

function slotHeadPreserved(state, borrowedCommit) {
  return state.head_ahead === 0 || (!state.branch && /^[a-f0-9]{40,64}$/i.test(borrowedCommit || '') && state.head === borrowedCommit);
}

export async function jobWorktreeStatus(slot, { baseBranch = null } = {}) {
  const st = await slotState(slot.repo, slot.path, {
    convBranch: slot.conv_branch,
    targetBranch: slot.intent_branch || slot.conv_branch,
    baseBranch: baseBranch || slot.base_branch || null,
    jobBranch: slot.branch,
    copyPaths: slot.copy_paths, copyBaselines: slot.copy_baselines,
  });
  return {
    exists: st.exists,
    ok: st.ok,
    unknown: st.unknown,
    ...(st.error ? { error: st.error } : {}),
    dirty: st.dirty,
    merging: st.merging,
    in_progress: st.in_progress,
    ahead: st.ahead,
    head: st.head,
    branch: st.branch,
  };
}

async function uniqueJobBranch(repo, preferred) {
  let name = preferred;
  for (let n = 2; (await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).code === 0; n++) {
    name = `${preferred}-${n}`;
  }
  return name;
}

const REUSABLE_RETAINED_STATUSES = new Set(['conflict', 'retained', 'merge_blocked', 'merge_error']);

async function headAlreadyMergedToTarget(repo, current, head, run = gitRun) {
  if (!HEX_OID_RE.test(head) || current.commit !== head) return false;
  const targetBranch = (typeof current.intent_branch === 'string' && current.intent_branch.trim())
    ? current.intent_branch.trim()
    : (typeof current.conv_branch === 'string' && current.conv_branch.trim() ? current.conv_branch.trim() : '');
  if (!targetBranch) return false;
  const inTarget = await run(repo, ['merge-base', '--is-ancestor', head, `refs/heads/${targetBranch}`]);
  if (inTarget.code !== 0) return false;
  if (HEX_OID_RE.test(current.base) && current.base !== head) {
    const fromBase = await run(repo, ['merge-base', '--is-ancestor', current.base, head]);
    if (fromBase.code !== 0) return false;
  }
  return true;
}

async function retainedDeliveryCommits(slot, parent, head) {
  const routing = parent.context?.routing ?? {};
  if (!parent.job_id || parent.job_id !== slot.job_id || routing.worktree_job_id !== slot.owner ||
      parent.context?.write !== true || parent.context.owner !== slot.session_owner || isOrphanRegisteredSlot(slot) ||
      routing.worktree_branch !== slot.branch || routing.worktree_base !== slot.base || !HEX_OID_RE.test(slot.base) ||
      (routing.worktree_intent_branch || null) !== (slot.intent_branch || null) ||
      pathKey(routing.worktree_path) !== pathKey(slot.path) || pathKey(routing.worktree_repo) !== pathKey(slot.repo) ||
      parent.worktree_commit !== head || slot.commit !== head || parent.worktree_head !== head || slot.worktree_head !== head ||
      parent.out_of_scope?.length || !Array.isArray(parent.worktree_delivery_paths) || !Array.isArray(parent.files_changed)) return null;
  const allowed = resolveJobScope(slot.repo, { worktreePath: slot.path, convPath: slot.conv_path,
    cwd: parent.cwd, scope: parent.scope_paths?.length ? parent.scope_paths : parent.scope });
  const delivered = new Set(parent.worktree_delivery_paths.map(file => relKey(ignoredRelativePath(file))));
  if (slot.worktree_delivery_paths && (slot.worktree_delivery_paths.length !== delivered.size ||
      slot.worktree_delivery_paths.some(file => !delivered.has(relKey(file))))) return null;
  const reported = new Map(parent.files_changed.map(item => [
    relKey(path.relative(slot.path, path.resolve(toLocalPath(parent.cwd), toLocalPath(item.path)))), item.change,
  ]));
  const additions = new Set();
  const history = await git(slot.repo, ['rev-list', '--parents', `${slot.base}..${head}`]);
  const claimed = parent.worktree_commits ?? [parent.worktree_commit];
  if (!Array.isArray(claimed)) return null;
  const commits = [];
  let expected = head;
  for (const line of history.trim().split('\n')) {
    const [commit, previous, other] = line.split(' ');
    if (commit !== expected || commit !== claimed.at(-1 - commits.length) || !previous || other) return null;
    const changes = entries(await git(slot.repo, ['diff-tree', '-r', '--name-status', '--no-renames', '-z', previous, commit, '--']));
    for (let index = 0; index < changes.length; index += 2) {
      const kind = changes[index];
      const file = relKey(changes[index + 1]);
      if (!matchesAnySubpath(file, allowed) && (kind === 'D' || !allowed.includes('.'))) return null;
      const change = reported.get(file);
      if (kind === 'A') {
        if (!((delivered.has(file) && ['added', 'add'].includes(change)) || change === 'modified')) return null;
        additions.add(file);
      } else if (kind === 'D') {
        if (!['deleted', 'delete'].includes(change)) return null;
      } else if (!['modified', 'update'].includes(change) && !(delivered.has(file) && ['added', 'add'].includes(change))) return null;
    }
    commits.push(commit);
    expected = previous;
  }
  if (expected !== slot.base || commits.length !== claimed.length) return null;
  const extra = [...delivered].filter(file => !additions.has(file));
  const ignored = new Map();
  if (extra.length) {
    if (extra.some(file => !['added', 'add'].includes(reported.get(file)) || (!allowed.includes('.') && !matchesAnySubpath(file, allowed)))) return null;
    const checked = await gitRun(slot.path, ['check-ignore', '-z', '--stdin'], { input: extra.join('\0') + '\0' });
    if (checked.code !== 0 || entries(checked.stdout).length !== extra.length) return null;
    for (const file of extra) {
      if (!ignoredPathStat(slot.path, file)?.isFile()) return null;
      ignored.set(file, await fileSha256(path.join(slot.path, file)));
    }
  }
  return { job_id: parent.job_id, commits, ...(ignored.size ? { ignored: Object.fromEntries(ignored) } : {}) };
}

// 分配一个物理槽位（热复用 LRU idle 槽位，或冷建 _j/<n>）。应在 withRepoLock(repo) 内调用；
// 若传 deferSync: true，调用方在释放 repo 锁后单独对独占槽位调用 syncIgnored。
export async function acquireJobWorktree({
  repo, root, convBranch, baseCommit, jobBranch, existingSlots = [],
  reuseSlot = null, expectedOwner = undefined, continuationJob, autoReuse = false, autoResolve = false,
  checkoutExistingBranch = false, deferSync = false, cacheMs = DEFAULT_IGNORED_CACHE_MS,
  ownerStateDir = '', _logger = null,
  _gitRun = gitRun,
}) {
  let retainedWarning;
  if (reuseSlot) {
    const current = existingSlots.find(s => s && s.slot_id === reuseSlot.slot_id) ?? reuseSlot;
    if (!current || !REUSABLE_RETAINED_STATUSES.has(current.status)) {
      throw new Error(`保留槽位 ${reuseSlot.slot_id} 当前状态为 ${current?.status ?? 'missing'}，已被占用或不可复用`);
    }
    if (expectedOwner !== undefined && current.owner !== expectedOwner) {
      throw new Error(`保留槽位 ${reuseSlot.slot_id} 归属不符（owner=${current.owner ?? 'null'}，期望 ${expectedOwner ?? 'null'}）`);
    }
    if (Array.isArray(current.verify_job_ids) && current.verify_job_ids.length > 0) {
      throw new Error(`保留槽位 ${reuseSlot.slot_id} 正在被核验任务占用，不可复用`);
    }
    if (!rawExistsSync(current.path)) throw new Error(`保留槽位 ${current.path} 已不存在`);
    const own = checkSlotOwnership({ slotPath: current.path, slot: current, stateDir: ownerStateDir, inRegistry: true });
    if (!own.allowed) {
      _logger?.warn?.(`[codex-conductor] acquireJobWorktree 拒绝复用保留槽位 ${current.slot_id}（${current.path}）：${formatOwnershipBlock(own)}。`);
      throw new Error(`保留槽位 ${reuseSlot.slot_id} 归属校验未通过（${formatOwnershipBlock(own)}），拒绝复用或覆写标记`);
    }
    const result = await _gitRun(current.path, ['rev-parse', '--verify', 'HEAD']);
    const head = result.code === 0 ? result.stdout.trim() : '';
    // ignored_clash 槽位承载与主仓冲突的忽略文件，未复核前不得由自动复用顺手改基线抢占；
    // 其余已并入目标分支的脏/保留槽位才在复用时把 base 推进到 HEAD，消除 0s missing_baseline 死锁。
    const mergedHeadRebased = !autoResolve && current.retained_reason !== 'ignored_clash' &&
      Boolean(head && head !== current.base) &&
      await headAlreadyMergedToTarget(repo, current, head, _gitRun);
    if (autoReuse && (!head || (head !== current.base && !mergedHeadRebased))) {
      retainedWarning = `已跳过保留槽位 ${current.path}（登记 base=${current.base || '缺失'}，实际 HEAD=${head || '无法读取'}），请人工复核。`;
      _logger?.warn?.(`[codex-conductor] ${retainedWarning}`);
    } else {
      if (!head) throw new Error(`git rev-parse 失败：${result.stderr || `退出码 ${result.code}`}`);
      const branch = current.branch;
      if (!await onRegisteredBranch(current.path, branch)) throw new Error(`保留槽位 ${current.slot_id} 未签出登记分支 ${branch}，拒绝复用`);
      let inherited = current.inherited_commits ?? [];
      let base = current.base || head;
      let rebasedFromMerged = false;
      if (continuationJob !== undefined && (head !== current.base || continuationJob?.worktree_commit)) {
        const prior = continuationJob && await retainedDeliveryCommits(current, continuationJob, head);
        if (prior) {
          inherited = [...inherited, prior];
          base = head;
        } else if (mergedHeadRebased) {
          inherited = [];
          base = head;
          rebasedFromMerged = true;
        } else {
          throw new Error(`保留槽位 ${current.slot_id} 的前单交付提交、清单或授权范围不符，未启动续接，需人工复核`);
        }
      } else if (mergedHeadRebased) {
        inherited = [];
        base = head;
        rebasedFromMerged = true;
      }
      let conflictHeadEligible = false;
      let retainedHeadEligible = false;
      if (!rebasedFromMerged && !autoResolve && !isOrphanRegisteredSlot(current) &&
          current.retained_reason !== 'ignored_clash' && base && head !== base &&
          HEX_OID_RE.test(current.commit) && head === current.commit) {
        if (current.status === 'conflict') {
          const mergeHead = await _gitRun(current.path, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD']);
          if (mergeHead.code === 0 && mergeHead.stdout.trim()) {
            const fromBase = await _gitRun(repo, ['merge-base', '--is-ancestor', base, head]);
            conflictHeadEligible = fromBase.code === 0;
          }
        } else if (current.status === 'merge_blocked' && current.retained_reason === 'job_dirty') {
          const fromBase = await _gitRun(repo, ['merge-base', '--is-ancestor', base, head]);
          retainedHeadEligible = fromBase.code === 0;
        }
      }
      if (ownerStateDir && own.needsBackfill) writeSlotOwnerMarker(current.path, ownerStateDir, current.slot_id);
      return {
        slot_id: current.slot_id,
        path: current.path,
        branch,
        base,
        head,
        inherited_commits: inherited,
        ...(rebasedFromMerged ? { merged_head_rebased: true } : {}),
        ...(conflictHeadEligible ? { conflict_head_eligible: true } : {}),
        ...(retainedHeadEligible ? { retained_head_eligible: true } : {}),
        reused: true,
        reused_retained: true,
        links: current.links ?? [],
      };
    }
  }

  const baseRef = checkoutExistingBranch ? jobBranch : (baseCommit || convBranch);
  const base = (await git(repo, ['rev-parse', '--verify', baseRef])).trim();
  const targetBranch = checkoutExistingBranch ? jobBranch : await uniqueJobBranch(repo, jobBranch);

  // 热路径：按 updated_at 升序（LRU）尝试 idle 且无 owner/核验占用的槽位，把最近刚完单的槽位留给紧随其后的核验快路径。
  // 近期实测不可复用（脏/未合并）的旧槽位排到队尾而非永久跳过，避免每单重复空扫十几张陈旧槽位，同时在其余槽位用尽时仍会复检。
  const nowMs = Date.now();
  const isDemoted = (slot) => {
    const exp = idleUnusableCache.get(pathKey(slot.path));
    if (!exp) return false;
    if (exp <= nowMs) { idleUnusableCache.delete(pathKey(slot.path)); return false; }
    return true;
  };
  const idleCandidates = existingSlots
    .filter(s => s && s.status === 'idle' && !s.owner && !(Array.isArray(s.verify_job_ids) && s.verify_job_ids.length) && s.path && rawExistsSync(s.path))
    .sort((a, b) => {
      const da = isDemoted(a) ? 1 : 0;
      const db = isDemoted(b) ? 1 : 0;
      if (da !== db) return da - db;
      return (Date.parse(a.updated_at || 0) || 0) - (Date.parse(b.updated_at || 0) || 0);
    });

  for (const candidate of idleCandidates) {
    const own = checkSlotOwnership({ slotPath: candidate.path, slot: candidate, stateDir: ownerStateDir, inRegistry: true });
    if (!own.allowed) {
      idleUnusableCache.set(pathKey(candidate.path), Date.now() + IDLE_UNUSABLE_DEMOTE_MS);
      _logger?.warn?.(`[codex-conductor] acquireJobWorktree 跳过槽位 ${candidate.slot_id}（${candidate.path}）：${formatOwnershipBlock(own)}，不复用、不覆写标记。`);
      continue;
    }
    // checkout 之前先拆掉过期插件 junction 并恢复与 WORKTREE_HEAD 重叠的被跟踪文件；恢复失败则保守跳过此槽位。
    const pruned = await pruneStaleJunctions(repo, candidate.path, candidate.links ?? [], {
      targetRefs: [base, 'HEAD'],
      checkMainRepo: true,
      cacheMs,
      _gitRun,
    });
    if (!pruned.ok) {
      idleUnusableCache.set(pathKey(candidate.path), Date.now() + IDLE_UNUSABLE_DEMOTE_MS);
      continue;
    }
    const st = await slotState(repo, candidate.path, {
      convBranch: candidate.conv_branch || convBranch,
      targetBranch: candidate.intent_branch || candidate.conv_branch || convBranch,
      jobBranch: candidate.branch,
      idleReuse: { links: pruned.links, sync: true },
    });
    if (!st.exists || st.unknown || st.in_progress || st.dirty !== 0) {
      idleUnusableCache.set(pathKey(candidate.path), Date.now() + IDLE_UNUSABLE_DEMOTE_MS);
      continue;
    }
    if (!slotHeadPreserved(st, candidate.commit)) {
      idleUnusableCache.set(pathKey(candidate.path), Date.now() + IDLE_UNUSABLE_DEMOTE_MS);
      continue;
    }
    if (candidate.branch && st.branch_exists && st.branch_ahead !== 0) {
      idleUnusableCache.set(pathKey(candidate.path), Date.now() + IDLE_UNUSABLE_DEMOTE_MS);
      continue;
    }

    const checkoutArgs = checkoutExistingBranch
      ? ['checkout', '--no-overwrite-ignore', '--quiet', targetBranch]
      : ['checkout', '--no-overwrite-ignore', '--quiet', '-B', targetBranch, base];
    const switched = await retryOnBusy(() => gitRun(candidate.path, checkoutArgs));
    if (switched.code) {
      idleUnusableCache.set(pathKey(candidate.path), Date.now() + IDLE_UNUSABLE_DEMOTE_MS);
      continue;
    }
    idleUnusableCache.delete(pathKey(candidate.path));

    if (candidate.branch && candidate.branch !== targetBranch) {
      await gitRun(repo, ['branch', '-d', candidate.branch]);
    }
    const synced = deferSync ? { links: pruned.links, needs_sync: true }
      : await syncIgnored(repo, candidate.path, pruned.links, { cacheMs, targetRef: base });
    if (ownerStateDir && own.needsBackfill) writeSlotOwnerMarker(candidate.path, ownerStateDir, candidate.slot_id);
    return {
      slot_id: candidate.slot_id,
      path: candidate.path,
      branch: targetBranch,
      base,
      reused: true,
      ...(retainedWarning ? { retained_warning: retainedWarning } : {}),
      ...synced,
    };
  }

  // 冷路径：创建新槽位 _j/<n>（先以 wx 独占预占归属标记，失败仅清理自己创建的标记，目录/标记碰撞时递增换号重试）。
  const parent = jobPoolParent(repo, root);
  const usedIds = new Set(existingSlots.map(s => s?.slot_id).filter(Boolean));
  rawMkdirSync(parent, { recursive: true });
  const crossVolumeWarning = !sameDrive(repo, parent)
    ? `worktree 目录 ${parent} 与原仓库 ${repo} 不在同一卷，被忽略文件的硬链接可能失败（EXDEV）。` : undefined;

  const COLD_SLOT_MAX_ATTEMPTS = 16;
  let n = 1;
  let slotId = '';
  let slotPath = '';
  let created = false;
  for (let attempt = 0; attempt < COLD_SLOT_MAX_ATTEMPTS; attempt++) {
    while (
      usedIds.has(`_j/${n}`) ||
      lexists(path.join(parent, String(n))) ||
      lexists(slotOwnerMarkerPath(path.join(parent, String(n))))
    ) {
      n++;
    }
    slotId = `_j/${n}`;
    slotPath = path.join(parent, String(n));
    let reservedMarker = false;
    if (ownerStateDir) {
      const reserved = reserveSlotOwnerMarker(slotPath, ownerStateDir, slotId);
      if (!reserved.ok) {
        if (reserved.exists) {
          n++;
          continue;
        }
        throw new Error(`预占槽位 ${slotId} 归属标记失败：${reserved.error?.message || reserved.error?.code || 'unknown'}`);
      }
      reservedMarker = reserved.reserved;
      if (lexists(slotPath)) {
        if (reservedMarker) removeSlotOwnerMarker(slotPath, rawFs, ownerStateDir);
        n++;
        continue;
      }
    }

    const addArgs = checkoutExistingBranch
      ? ['worktree', 'add', slotPath, targetBranch]
      : ['worktree', 'add', '-b', targetBranch, slotPath, base];
    const added = await _gitRun(repo, addArgs, { timeout: 600_000 });
    if (added.code) {
      const dirCollision = isSlotDirCollisionError(slotPath, added.stderr);
      if (reservedMarker && (dirCollision || !lexists(slotPath))) {
        removeSlotOwnerMarker(slotPath, rawFs, ownerStateDir);
      }
      if (!checkoutExistingBranch) await _gitRun(repo, ['branch', '-d', targetBranch]);
      if (dirCollision && attempt + 1 < COLD_SLOT_MAX_ATTEMPTS) {
        n++;
        continue;
      }
      throw new Error(`git worktree add 失败：${added.stderr || `退出码 ${added.code}`}`);
    }
    if (ownerStateDir && !reservedMarker) writeSlotOwnerMarker(slotPath, ownerStateDir, slotId);
    created = true;
    break;
  }
  if (!created) {
    throw new Error(`git worktree add 失败：连续 ${COLD_SLOT_MAX_ATTEMPTS} 次冷建槽位碰撞，未能预占可用槽位`);
  }
  const synced = deferSync ? { links: [], needs_sync: true }
    : await syncIgnored(repo, slotPath, [], { cacheMs, targetRef: base });
  return {
    slot_id: slotId,
    path: slotPath,
    branch: targetBranch,
    base,
    reused: false,
    ...(retainedWarning ? { retained_warning: retainedWarning } : {}),
    ...(crossVolumeWarning ? { cross_volume_warning: crossVolumeWarning } : {}),
    ...synced,
  };
}

// 为核验单准备固定在 commit 上的隔离只读槽位（快路径仅借 idle 且 HEAD===sha 槽位，慢路径借/建槽 detached checkout）。
export async function checkoutVerifyWorktree({
  repo, root, commit, existingSlots = [], preferredSlot = null, deferSync = false, cacheMs = DEFAULT_IGNORED_CACHE_MS,
  ownerStateDir = '', _logger = null, _gitRun = gitRun,
}) {
  const sha = (await git(repo, ['rev-parse', '--verify', commit])).trim();

  // 快路径：仅当原槽位在最新状态表中为 idle（无 owner 且无活跃核验）、通过归属白名单校验、磁盘干净且 HEAD 正好是 commit 时才借用。
  const preferred = preferredSlot
    ? (existingSlots.find(s => s && s.slot_id === preferredSlot.slot_id) ?? preferredSlot)
    : null;
  if (preferred && preferred.status === 'idle' && !preferred.owner &&
      !(Array.isArray(preferred.verify_job_ids) && preferred.verify_job_ids.length) &&
      preferred.path && rawExistsSync(preferred.path)) {
    const prefOwn = checkSlotOwnership({ slotPath: preferred.path, slot: preferred, stateDir: ownerStateDir, inRegistry: true });
    if (!prefOwn.allowed) {
      _logger?.warn?.(`[codex-conductor] checkoutVerifyWorktree 跳过优先槽位 ${preferred.slot_id}（${preferred.path}）：${formatOwnershipBlock(prefOwn)}，不复用、不覆写标记。`);
    } else {
      const prunedPref = await pruneStaleJunctions(repo, preferred.path, preferred.links ?? [], {
        targetRefs: [sha, 'HEAD'],
        checkMainRepo: true,
        cacheMs: 0,
      });
      if (prunedPref.ok) {
        const st = await slotState(repo, preferred.path, { idleReuse: { links: prunedPref.links, sync: false } });
        if (st.exists && !st.unknown && !st.in_progress && st.dirty === 0 && st.head === sha) {
          if (ownerStateDir && prefOwn.needsBackfill) writeSlotOwnerMarker(preferred.path, ownerStateDir, preferred.slot_id);
          return {
            slot_id: preferred.slot_id,
            path: preferred.path,
            commit: sha,
            reused_in_place: true,
            links: prunedPref.links,
          };
        }
      }
    }
  }

  // 慢路径：借 LRU idle 且无 owner/核验占用的槽位 detached 检出目标 commit。
  const idleCandidates = existingSlots
    .filter(s => s && s.status === 'idle' && !s.owner && !(Array.isArray(s.verify_job_ids) && s.verify_job_ids.length) && s.path && rawExistsSync(s.path))
    .sort((a, b) => (Date.parse(a.updated_at || 0) || 0) - (Date.parse(b.updated_at || 0) || 0));

  for (const candidate of idleCandidates) {
    const own = checkSlotOwnership({ slotPath: candidate.path, slot: candidate, stateDir: ownerStateDir, inRegistry: true });
    if (!own.allowed) {
      _logger?.warn?.(`[codex-conductor] checkoutVerifyWorktree 跳过槽位 ${candidate.slot_id}（${candidate.path}）：${formatOwnershipBlock(own)}，不复用、不覆写标记。`);
      continue;
    }
    const pruned = await pruneStaleJunctions(repo, candidate.path, candidate.links ?? [], {
      targetRefs: [sha, 'HEAD'],
      checkMainRepo: true,
      cacheMs: 0,
    });
    if (!pruned.ok) continue;
    const st = await slotState(repo, candidate.path, {
      convBranch: candidate.conv_branch,
      targetBranch: candidate.intent_branch || candidate.conv_branch,
      jobBranch: candidate.branch,
      idleReuse: { links: pruned.links, sync: true },
    });
    if (!st.exists || st.unknown || st.in_progress || st.dirty !== 0) continue;
    if (!slotHeadPreserved(st, candidate.commit)) continue;
    if (candidate.branch && st.branch_exists && st.branch_ahead !== 0) continue;
    const switched = await retryOnBusy(() => gitRun(candidate.path, ['checkout', '--no-overwrite-ignore', '--quiet', '--detach', sha]));
    if (switched.code) continue;
    if (candidate.branch) await gitRun(repo, ['branch', '-d', candidate.branch]);
    const synced = deferSync ? { links: pruned.links, needs_sync: true }
      : await syncIgnored(repo, candidate.path, pruned.links, { cacheMs, targetRef: sha });
    if (ownerStateDir && own.needsBackfill) writeSlotOwnerMarker(candidate.path, ownerStateDir, candidate.slot_id);
    return {
      slot_id: candidate.slot_id,
      path: candidate.path,
      commit: sha,
      reused_in_place: false,
      reused: true,
      ...synced,
    };
  }

  // 冷路径：新建 detached 槽位（先以 wx 独占预占归属标记，失败仅清理自己创建的标记，目录/标记碰撞时递增换号重试）。
  const parent = jobPoolParent(repo, root);
  const usedIds = new Set(existingSlots.map(s => s?.slot_id).filter(Boolean));
  rawMkdirSync(parent, { recursive: true });

  const COLD_SLOT_MAX_ATTEMPTS = 16;
  let n = 1;
  let slotId = '';
  let slotPath = '';
  let created = false;
  for (let attempt = 0; attempt < COLD_SLOT_MAX_ATTEMPTS; attempt++) {
    while (
      usedIds.has(`_j/${n}`) ||
      lexists(path.join(parent, String(n))) ||
      lexists(slotOwnerMarkerPath(path.join(parent, String(n))))
    ) {
      n++;
    }
    slotId = `_j/${n}`;
    slotPath = path.join(parent, String(n));
    let reservedMarker = false;
    if (ownerStateDir) {
      const reserved = reserveSlotOwnerMarker(slotPath, ownerStateDir, slotId);
      if (!reserved.ok) {
        if (reserved.exists) {
          n++;
          continue;
        }
        throw new Error(`预占核验槽位 ${slotId} 归属标记失败：${reserved.error?.message || reserved.error?.code || 'unknown'}`);
      }
      reservedMarker = reserved.reserved;
      if (lexists(slotPath)) {
        if (reservedMarker) removeSlotOwnerMarker(slotPath, rawFs, ownerStateDir);
        n++;
        continue;
      }
    }

    const added = await _gitRun(repo, ['worktree', 'add', '--detach', slotPath, sha], { timeout: 600_000 });
    if (added.code) {
      const dirCollision = isSlotDirCollisionError(slotPath, added.stderr);
      if (reservedMarker && (dirCollision || !lexists(slotPath))) {
        removeSlotOwnerMarker(slotPath, rawFs, ownerStateDir);
      }
      if (dirCollision && attempt + 1 < COLD_SLOT_MAX_ATTEMPTS) {
        n++;
        continue;
      }
      throw new Error(`核验槽位检出失败：${added.stderr || `退出码 ${added.code}`}`);
    }
    if (ownerStateDir && !reservedMarker) writeSlotOwnerMarker(slotPath, ownerStateDir, slotId);
    created = true;
    break;
  }
  if (!created) {
    throw new Error(`核验槽位检出失败：连续 ${COLD_SLOT_MAX_ATTEMPTS} 次冷建槽位碰撞，未能预占可用槽位`);
  }
  const synced = deferSync ? { links: [], needs_sync: true }
    : await syncIgnored(repo, slotPath, [], { cacheMs, targetRef: sha });
  return {
    slot_id: slotId,
    path: slotPath,
    commit: sha,
    reused_in_place: false,
    reused: false,
    ...synced,
  };
}

// 将单分支 job/<tag>/<id> 并回对话分支 conv/<tag>（必须在 withRepoLock(repo) 内串行执行）。
// 返回 status：merged | nothing | conflict | blocked | merge_error。任何异常都保留现场、绝不丢提交或改动。
export async function mergeJobToConv({
  repo, convPath, convBranch, jobPath, jobBranch, jobId, jobBase, hasActiveConvWriter = false,
  expectedCommit = undefined, requireExpectedCommit = false,
  jobLinks = [], convLinks = [], scope = [], cwd = undefined, preservedUntracked = [], copyPaths, copyBaselines,
  signal,
}) {
  if (!rawExistsSync(convPath)) return { status: 'blocked', reason: 'conv_missing', message: `对话 worktree ${convPath} 不存在` };
  const jobRef = jobBranch && await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${jobBranch}`]);
  if (!jobRef || jobRef.code !== 0) {
    return { status: 'merge_error', message: `任务分支 ${jobBranch || '（空）'} 不存在` };
  }
  const jobTip = jobRef.stdout.trim();
  const convRef = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${convBranch}`]);
  if (convRef.code !== 0) return { status: 'merge_error', message: `对话分支 ${convBranch} 不存在` };
  const convHead = convRef.stdout.trim();
  if (jobPath && rawExistsSync(jobPath)) {
    // mergeJobToConv 之前先重判并拆除槽位上的过期插件 junction 并恢复 WORKTREE_HEAD 被跟踪文件。
    const prunedJob = await pruneStaleJunctions(repo, jobPath, jobLinks, {
      targetRefs: [jobTip, convHead, 'HEAD', 'WORKTREE_HEAD'],
      checkMainRepo: true,
      cacheMs: 0,
    });
    if (!prunedJob.ok) {
      return { status: 'blocked', reason: 'junction_restore_failed', files: prunedJob.failedPaths ?? [], count: (prunedJob.failedPaths ?? []).length, message: prunedJob.restoreError };
    }
    if (await hasGitMarker(jobPath, 'MERGE_HEAD')) {
      const unmerged = entries((await gitRun(jobPath, ['diff', '--name-only', '-z', '--diff-filter=U'])).stdout);
      return { status: 'conflict', pending: true, files: unmerged.slice(0, 20), count: unmerged.length };
    }
    const jobDirty = await pendingJobFiles(await git(jobPath, ['status', '--porcelain', '-z', '--untracked-files=all']),
      repo, jobPath, { preservedUntracked, copyPaths, copyBaselines });
    if (jobDirty.length) {
      return { status: 'blocked', reason: 'job_dirty', files: jobDirty.slice(0, 10).map(e => e.slice(3)), count: jobDirty.length };
    }
  }

  const aheadRes = await gitRun(repo, ['rev-list', '--count', `${convHead}..${jobTip}`]);
  if (aheadRes.code) return { status: 'merge_error', message: `无法计算领先提交：${aheadRes.stderr}` };
  const ahead = Number(aheadRes.stdout.trim()) || 0;
  if (requireExpectedCommit || expectedCommit !== undefined) {
    const expected = typeof expectedCommit === 'string' ? expectedCommit.trim() : '';
    if ((ahead || expected) && jobTip !== expected) {
      return {
        status: 'merge_error', reason: 'commit_mismatch',
        message: `任务分支 ${jobBranch} 缺少匹配的 runner worktree_commit，已拒绝并入 ${convBranch} 并保留槽位。`,
      };
    }
  }
  if (!ahead) return { status: 'nothing', job_tip: jobTip };

  const unexpectedDeletions = await findUnexpectedDeletions(repo, convHead, jobTip, {
    worktreePath: jobPath,
    convPath,
    cwd: cwd || jobPath,
    scope,
  });
  if (unexpectedDeletions.length) {
    return {
      status: 'blocked',
      reason: 'unexpected_deletions',
      files: unexpectedDeletions.slice(0, 50),
      count: unexpectedDeletions.length,
    };
  }

  const additions = await checkJobAdditions(repo, convHead, jobTip, { scope, jobPath, convPath, cwd });
  if (additions) return additions;
  const convWriterRunning = typeof hasActiveConvWriter === 'function' ? await hasActiveConvWriter() : Boolean(hasActiveConvWriter);
  if (convWriterRunning) {
    return { status: 'blocked', reason: 'conv_writer_running', message: `对话 worktree ${convPath} 正有写入单在运行，暂不快进并回` };
  }

  // 快进/并回 convPath 之前同样先拆掉 convPath 上与 jobBranch/convBranch/HEAD 跟踪路径重叠的过期 junction 并恢复 HEAD 文件。
  const prunedConv = await pruneStaleJunctions(repo, convPath, convLinks, {
    targetRefs: [convHead, jobTip, 'HEAD', 'WORKTREE_HEAD'],
    checkMainRepo: true,
    cacheMs: 0,
  });
  if (!prunedConv.ok) {
    return { status: 'blocked', reason: 'junction_restore_failed', files: prunedConv.failedPaths ?? [], count: (prunedConv.failedPaths ?? []).length, message: prunedConv.restoreError };
  }

  const currentConv = (await gitRun(convPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (currentConv !== convBranch) {
    return { status: 'blocked', reason: 'conv_not_checked_out', current: currentConv || '（分离 HEAD）', target: convBranch };
  }
  if ((await hasGitMarker(convPath, 'MERGE_HEAD')) || (await hasGitMarker(convPath, 'CHERRY_PICK_HEAD')) || (await isRebasing(convPath))) {
    return { status: 'blocked', reason: 'conv_merging', target: convBranch };
  }
  if ((await gitRun(convPath, ['diff', '--cached', '--quiet'])).code !== 0) {
    return { status: 'blocked', reason: 'conv_staged_changes', target: convBranch };
  }
  const convDirty = entries(await git(convPath, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']));
  if (convDirty.length) {
    return { status: 'blocked', reason: 'conv_dirty', files: convDirty.slice(0, 10).map(e => e.slice(3)), count: convDirty.length };
  }

  if ((await git(convPath, ['rev-parse', '--verify', 'HEAD'])).trim() !== convHead) {
    return { status: 'blocked', reason: 'conv_head_changed', target: convBranch };
  }
  const isAncestor = convHead === jobBase || (await gitRun(repo, ['merge-base', '--is-ancestor', convHead, jobTip])).code === 0;

  if (isAncestor) {
    // 实例卸载后不再开始检出合并；已开始的合并不在中途打断，避免留下半截现场。
    signal?.throwIfAborted();
    const ff = await retryOnBusy(() => gitRun(convPath, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', jobTip]));
    if (ff.code) {
      return { status: 'blocked', reason: 'ff_failed', message: ff.stderr || ff.stdout.trim() };
    }
    return { status: 'merged', fast_forward: true, commit: jobTip, commits: ahead, job_tip: jobTip };
  }

  // 并行分叉：在 repo 上只读试合并，绝不动 conv_wt 工作区。
  const trial = await gitRun(repo, ['-c', 'core.quotepath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', convHead, jobTip]);
  if (trial.code === 1) {
    const files = trial.stdout.split('\n').slice(1).map(s => s.trim()).filter(Boolean);
    if (jobPath && rawExistsSync(jobPath)) {
      const started = await retryOnBusy(async () => gitRun(jobPath, [...await identity(repo), 'merge', '--no-overwrite-ignore', '--no-ff', '--no-commit', convHead]));
      if (started.code && !(await hasGitMarker(jobPath, 'MERGE_HEAD'))) {
        return { status: 'merge_error', files: files.slice(0, 20), count: files.length,
          message: `冲突没能落入任务 worktree：${started.stderr || started.stdout.trim()}` };
      }
    }
    return { status: 'conflict', files: files.slice(0, 20), count: files.length };
  }
  if (trial.code) return { status: 'merge_error', message: `试合并失败：${trial.stderr || `退出码 ${trial.code}`}` };

  const tree = trial.stdout.split('\n')[0].trim();
  const commit = (await git(repo, [...await identity(repo), 'commit-tree', tree, '-p', convHead, '-p', jobTip,
    '-m', `合并任务 ${jobId || jobBranch}（${jobBranch}）`])).trim();
  signal?.throwIfAborted();
  const merged = await retryOnBusy(() => gitRun(convPath, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', commit]));
  if (merged.code) {
    return { status: 'blocked', reason: 'ff_failed', commit, message: merged.stderr || merged.stdout.trim() };
  }
  return { status: 'merged', fast_forward: false, commit, commits: ahead, job_tip: jobTip };
}

// 安全删除已确认并入 targetBranch（或已退回主线）的 job/* 分支（绝不使用 git branch -D）。
async function safeDeleteMergedJobBranch(repo, jobBranch, { baselineBranch = null, convPath = null, slotPath = null, preferSlot = false, _gitRun = gitRun, _rawFs = rawFs, signal } = {}) {
  signal?.throwIfAborted();
  const existsFn = _rawFs?.existsSync ?? rawExistsSync;
  const delDir = preferSlot
    ? ((slotPath && existsFn(slotPath)) ? slotPath : ((convPath && existsFn(convPath)) ? convPath : repo))
    : ((convPath && existsFn(convPath)) ? convPath : ((slotPath && existsFn(slotPath)) ? slotPath : repo));
  const del = await _gitRun(delDir, ['branch', '-d', jobBranch]);
  signal?.throwIfAborted();
  if (!isGitTransportError(del) && del.code === 0) return true;
  if (!baselineBranch || typeof jobBranch !== 'string' || !jobBranch.startsWith('job/')) return false;
  const jobRef = toFullHeadRef(jobBranch);
  const baseRef = toFullHeadRef(baselineBranch);
  if (!jobRef || !baseRef) return false;
  const shaCheck = await verifyRefExistsStrict(repo, jobRef, _gitRun);
  signal?.throwIfAborted();
  if (!shaCheck.ok) return false;
  if (!shaCheck.exists) return true;
  const baseCheck = await verifyRefExistsStrict(repo, baseRef, _gitRun);
  signal?.throwIfAborted();
  if (!baseCheck.ok || !baseCheck.exists) return false;
  const anc = await _gitRun(repo, ['merge-base', '--is-ancestor', shaCheck.oid, baseRef]);
  signal?.throwIfAborted();
  if (isGitTransportError(anc) || anc.code !== 0) return false;
  const upd = await retryOnBusy(() => _gitRun(repo, ['update-ref', '-d', jobRef, shaCheck.oid]), signal);
  return !isGitTransportError(upd) && upd.code === 0;
}

export function slotBlockerMessage(slots, { owner, repo, intentId, intentBranch, baseBranch, verifyPaused, recent, delivered }) {
  const key = JSON.stringify([owner, repo, intentId, intentBranch, baseBranch]);
  if (!slots.length) {
    recent.delete(key);
    return '';
  }
  const details = slots.map(slot => {
    const reason = slot.retained_reason ? `:${slot.retained_reason}` : '';
    const count = slot.retained_detail?.count;
    return `${slot.slot_id}（${slot.status}${reason}${slot.job_id ? ` · ${slot.job_id}` : ''}${count ? ` · ${count} 个文件` : ''}）`;
  }).join('、');
  const dirty = slots.find(slot => slot.status === 'retained' && slot.retained_reason === 'dirty' && slot.path);
  const next = dirty
    ? ` 下一步用 codex_run(write: true, intent_id: ${JSON.stringify(intentId)}, cwd: ${JSON.stringify(dirty.path)}, ...) 原地复用该保留槽位收尾（保留有价值产物、恢复误删文件），${verifyPaused ? '按执行报告用 codex_review 记录验收结果' : '再核验结案'}。`
    : '';
  const message = `目的 ${intentId}（${intentBranch}）还有未并回或存在冲突/保留现场的独立槽位（${details}），暂不合并回 ${baseBranch}。${next}`;
  if (delivered) {
    if (recent.get(key) === message) return `目的 ${intentId} 仍有 ${slots.length} 个槽位受阻（${details}），暂不合并回 ${baseBranch}。`;
    recent.set(key, message);
    if (recent.size > 64) recent.delete(recent.keys().next().value);
  }
  return message;
}

export function retainedFilesChanged(slot, outcome) {
  if (outcome.reason === 'dirty' && ['unexpected_changes', 'unexpected_deletions'].includes(slot.retained_reason)) return false;
  const files = outcome.files;
  if (!Array.isArray(files) || !files.length) return false;
  const previous = slot.retained_detail;
  return (outcome.count ?? files.length) !== previous?.count ||
    JSON.stringify(previous?.files ?? []) !== JSON.stringify(files);
}

// 槽位回收（回池 idle 或物理删除 removed），强制校验 5 项安全不变量，任一不满足即中止并标 retained。
export async function recycleJobWorktree({
  repo, slotPath, convPath, convBranch, targetBranch = null, jobBranch, baseBranch = null, keepCommit, links = [], isRunning = false, activeVerifications = [], remove = false,
  discardAutoResolve = false, scope, cwd, deliveryPaths, inheritedCommits, preservedUntracked, copyPaths, copyBaselines, expectedCommit,
  ownerStateDir = '', signal,
  _rawFs = rawFs, _rawFsp = rawFsp, _rawFsDegraded, _logger, _lstatSync, _readdirSync, _gitRun = gitRun,
}) {
  signal?.throwIfAborted();
  let baselineBranch = targetBranch || convBranch;
  if (!baselineBranch) {
    const mainRes = await resolveMainBranchRef(repo, baseBranch, _gitRun);
    signal?.throwIfAborted();
    if (!mainRes.ok || !mainRes.ref) return { status: 'retained', reason: 'status_error', message: mainRes.error || '无法确定槽位的主线基线' };
    baselineBranch = mainRes.ref;
  }
  let effectiveBaseline = baselineBranch;
  if (targetBranch && typeof targetBranch === 'string' && targetBranch.startsWith('intent/')) {
    const targetRef = toFullHeadRef(targetBranch);
    if (targetRef) {
      const targetCheck = await verifyRefExistsStrict(repo, targetRef, _gitRun);
      signal?.throwIfAborted();
      if (!targetCheck.ok) {
        return { status: 'retained', reason: 'status_error', message: targetCheck.error || `无法核验目的分支 ${targetBranch}` };
      }
      if (!targetCheck.exists) {
        const mainRes = await resolveMainBranchRef(repo, baseBranch, _gitRun);
        signal?.throwIfAborted();
        if (!mainRes.ok) {
          return { status: 'retained', reason: 'status_error', message: mainRes.error || '无法解析主线分支' };
        }
        if (mainRes.ref) effectiveBaseline = mainRes.ref;
      }
    }
  }
  // 不变量 1：非运行态
  if (isRunning) return { status: 'retained', reason: 'running' };
  // 不变量 2：无核验占用
  if (Array.isArray(activeVerifications) && activeVerifications.length > 0) {
    return { status: 'retained', reason: 'verifying', verify_job_ids: [...activeVerifications] };
  }
  const st = await slotState(repo, slotPath, { convBranch, targetBranch, baseBranch, jobBranch, copyPaths, copyBaselines });
  signal?.throwIfAborted();
  // 状态检查失败一律当成未知/不干净，严禁回收。
  if (st.unknown) return { status: 'retained', reason: 'status_error', message: st.error || 'git status 检查失败' };
  if (expectedCommit !== undefined && (!st.head || st.head !== expectedCommit)) {
    return { status: 'retained', reason: 'commit_mismatch' };
  }
  const canDiscardAutoResolve = discardAutoResolve === true && st.branch === jobBranch && jobBranch?.startsWith('job/');
  // A verifier may retain exactly its recorded borrowed commit, never later detached work.
  if (st.exists && !slotHeadPreserved(st, jobBranch ? null : keepCommit) && !canDiscardAutoResolve) {
    return { status: 'retained', reason: 'unmerged', ahead: st.ahead };
  }
  if (st.in_progress) return { status: 'retained', reason: 'merging', merging: st.merging };
  const ownership = recycleOwnership({
    deliveryPaths, inheritedCommits, preservedUntracked, copyPaths,
    allowed: resolveJobScope(repo, { worktreePath: slotPath, convPath, cwd, scope }),
  });
  let retained;
  if (canDiscardAutoResolve && st.dirty) {
    const status = await _gitRun(slotPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
    signal?.throwIfAborted();
    if (isGitTransportError(status) || status.code !== 0) {
      return { status: 'retained', reason: 'status_error', message: status?.stderr };
    }
    const untracked = [];
    const unknown = [];
    const pending = await pendingJobFiles(status.stdout, repo, slotPath, { copyPaths, copyBaselines });
    signal?.throwIfAborted();
    for (const line of pending) {
      const rel = line.slice(3);
      if (line.startsWith('?? ') && ownership.deliver(rel)) untracked.push(rel);
      else unknown.push(rel);
    }
    if (unknown.length) return { status: 'retained', reason: 'dirty', count: unknown.length, files: unknown.slice(0, 20) };
    for (const rel of untracked) {
      try {
        if (!ignoredPathStat(slotPath, rel)?.isFile()) return { status: 'retained', reason: 'dirty', count: 1, files: [rel] };
        await _rawFsp.unlink(path.join(slotPath, rel));
        signal?.throwIfAborted();
      } catch (error) {
        return { status: 'retained', reason: 'discard_failed', message: error.message };
      }
    }
  } else {
    // 不变量 3：工作区干净且非中间态（MERGE_HEAD / CHERRY_PICK_HEAD / REBASE_HEAD）
    if (st.exists && st.dirty !== 0) {
      retained = { status: 'retained', reason: 'dirty', count: st.dirty, files: st.dirty_files };
      if (!preservedUntracked?.length || !deliveryPaths?.length) return retained;
      const status = await _gitRun(slotPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
      signal?.throwIfAborted();
      if (status.code !== 0 || (await pendingJobFiles(status.stdout, repo, slotPath,
        { preservedUntracked, copyPaths, copyBaselines })).length) return retained;
      signal?.throwIfAborted();
    }
    // 不变量 4：无未并回提交（绝不使用 git branch -D）
    if (!canDiscardAutoResolve && jobBranch && st.branch_exists) {
      if (!baselineBranch || st.branch_ahead !== 0) {
        return { status: 'retained', reason: 'unmerged', ahead: st.ahead };
      }
    }
  }
  // 不变量 5：无被忽略新产物冲突（将新产生的非链接被忽略文件移回原仓库）
  let movedBack = 0;
  let movedExamples = [];
  const rawLinks = [...new Set([...(links ?? []), ...(st.exists ? await readExcludeLinks(slotPath) : [])])];
  signal?.throwIfAborted();
  const liveLinksForKeep = st.exists ? activeDirectLinks(slotPath, rawLinks, _rawFs) : [];
  if (st.exists) {
    const kept = await keepIgnored(
      { path: slotPath, repo, links: liveLinksForKeep, copy_baselines: copyBaselines },
      {
        ownership, signal,
        rawFsDegradedOverride: _rawFsDegraded ?? rawFsDegraded,
        logger: _logger ?? console,
        lstatFn: _lstatSync ?? rawLstatSync,
        readdirFn: _readdirSync ?? readdir,
      },
    );
    signal?.throwIfAborted();
    if (kept.dirty) return { status: 'retained', reason: 'dirty', count: kept.dirty.length, files: kept.dirty.slice(0, 20) };
    if (kept.clashes) {
      return { status: 'retained', reason: 'ignored_clash', count: kept.clashes.length, files: kept.clashes.slice(0, 20) };
    }
    movedBack = kept.moved.length;
    movedExamples = kept.moved.slice(0, 10);
  }
  if (retained) return { ...retained, moved_back: movedBack };

  let prunedLinksAfterDetach = null;
  const detachToBaseline = async () => {
    if (!st.exists) return { ok: true };
    const preferred = !remove && keepCommit && (await gitRun(repo, ['rev-parse', '--verify', '--quiet', keepCommit])).code === 0
      ? keepCommit : null;
    signal?.throwIfAborted();
    const baseRef = toFullHeadRef(effectiveBaseline);
    const baseBranchRef = baseRef && (await gitRun(repo, ['rev-parse', '--verify', '--quiet', baseRef])).code === 0
      ? baseRef : null;
    signal?.throwIfAborted();
    const convBranchRef = !baseBranchRef && convBranch && (await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${convBranch}`])).code === 0
      ? convBranch : null;
    signal?.throwIfAborted();
    const targetRef = preferred || baseBranchRef || convBranchRef || 'HEAD';
    const detachSha = (await gitRun(repo, ['rev-parse', '--verify', targetRef])).stdout.trim() || st.head;
    signal?.throwIfAborted();
    if (!detachSha) return { ok: true };
    const pruned = await pruneStaleJunctions(repo, slotPath, rawLinks, {
      targetRefs: [detachSha, 'HEAD'],
      checkMainRepo: true,
      cacheMs: 0, signal,
    });
    signal?.throwIfAborted();
    if (!pruned.ok) {
      return { ok: false, reason: 'junction_restore_failed', message: pruned.restoreError, files: pruned.failedPaths };
    }
    prunedLinksAfterDetach = pruned.links;
    const detached = await retryOnBusy(() => gitRun(slotPath, ['checkout', '--quiet', '--detach', detachSha]), signal);
    return detached.code
      ? { ok: false, message: detached.stderr || detached.stdout.trim() }
      : { ok: true };
  };

  // 先把槽位切到 detached HEAD，再安全删除已并回基线分支（convBranch 或 intentBranch）的 job 分支：绝不使用 -D。
  const detachRes = await detachToBaseline();
  signal?.throwIfAborted();
  if (!detachRes.ok) {
    return {
      status: 'retained',
      reason: detachRes.reason || 'checkout_failed',
      message: detachRes.message,
      ...(detachRes.files?.length ? { files: detachRes.files } : {}),
    };
  }

  let branchDeleted = false;
  if (jobBranch && st.branch_exists) {
    if (canDiscardAutoResolve) {
      const jobRef = toFullHeadRef(jobBranch);
      if (jobRef) {
        const upd = await retryOnBusy(() => _gitRun(repo, ['update-ref', '-d', jobRef, st.head]), signal);
        branchDeleted = !isGitTransportError(upd) && upd.code === 0;
        if (!branchDeleted) return { status: 'retained', reason: 'discard_failed', message: upd?.stderr };
      }
    } else {
      branchDeleted = await safeDeleteMergedJobBranch(repo, jobBranch, {
        baselineBranch: effectiveBaseline,
        convPath,
        slotPath: st.exists ? slotPath : null,
        preferSlot: Boolean(targetBranch && targetBranch !== convBranch),
        signal,
        _gitRun,
        _rawFs,
      });
      signal?.throwIfAborted();
    }
  }

  if (!remove) {
    return { status: 'idle', moved_back: movedBack, ...(movedExamples.length ? { moved_examples: movedExamples } : {}), branch_deleted: branchDeleted };
  }

  // 物理删除：在动 junction 与 .git 之前，先预拆已确认为原仓硬链接的被忽略文件（例如被宿主锁住的 *.asar 或 Windows 尾点文件名），
  // 若 ls-files 失败/超时、realpath 解析失败、或重试窗口内 TOCTOU 复核/unlink 失败，立即中止并保持原 worktree 完好。
  if (st.exists) {
    const activeLinksBeforeRemove = activeDirectLinks(
      slotPath,
      [...(prunedLinksAfterDetach ?? rawLinks), ...(await readExcludeLinks(slotPath))],
      _rawFs,
    );
    signal?.throwIfAborted();
    const preUnlink = await preUnlinkIgnoredHardlinks({
      repo, signal,
      worktreePath: slotPath,
      allLinks: activeLinksBeforeRemove,
      label: '槽位',
      _gitRun,
      _rawFs,
      _rawFsp,
      _rawFsDegraded: _rawFsDegraded ?? rawFsDegraded,
    });
    signal?.throwIfAborted();
    if (!preUnlink.ok) {
      return {
        status: 'retained',
        reason: 'remove_failed',
        message: preUnlink.message,
        ...(preUnlink.files?.length ? { files: preUnlink.files } : {}),
      };
    }
    for (const rel of activeLinksBeforeRemove) {
      await unlinkJunctionInRoot(slotPath, rel, signal);
      signal?.throwIfAborted();
    }
    const removed = await retryOnBusy(() => _gitRun(repo, ['worktree', 'remove', slotPath]), signal);
    if (removed.code) {
      // 若 git worktree remove 中途失败且已删掉 .git（例如残留仅剩硬链接 .asar），交由残缺槽位硬链接安全清理。
      if (isDotGitConfirmedMissing(slotPath, _rawFs)) {
        const cleaned = await cleanupBrokenHardlinkSlot({
          repo, slotPath, convPath, convBranch, targetBranch: baselineBranch, jobBranch, baseBranch,
          ownerStateDir, signal,
          _rawFs, _rawFsp, _rawFsDegraded, _logger, _gitRun,
        });
        signal?.throwIfAborted();
        if (cleaned.status === 'cleaned') {
          removeSlotOwnerMarker(slotPath, _rawFs, ownerStateDir);
          return {
            status: 'removed',
            moved_back: movedBack,
            ...(movedExamples.length ? { moved_examples: movedExamples } : {}),
            branch_deleted: branchDeleted || Boolean(cleaned.branch_deleted),
          };
        }
        return {
          status: 'retained',
          reason: cleaned.reason || 'remove_failed',
          message: cleaned.message || removed.stderr || removed.stdout.trim(),
          ...(cleaned.content_verified === true ? { content_verified: true } : {}),
          ...(cleaned.first_unique_file ? { first_unique_file: cleaned.first_unique_file } : {}),
          ...(Number.isFinite(cleaned.first_unique_file_size) ? { first_unique_file_size: cleaned.first_unique_file_size } : {}),
          ...(Number.isFinite(cleaned.first_unique_file_mtime_ms) ? { first_unique_file_mtime_ms: cleaned.first_unique_file_mtime_ms } : {}),
          ...(cleaned.first_unique_file_mtime_ns ? { first_unique_file_mtime_ns: cleaned.first_unique_file_mtime_ns } : {}),
          ...(cleaned.broken_slot_repo_head ? { broken_slot_repo_head: cleaned.broken_slot_repo_head } : {}),
          ...(cleaned.content_verified_at ? { content_verified_at: cleaned.content_verified_at } : {}),
          ...(Number.isFinite(cleaned.broken_slot_mtime_ms) ? { broken_slot_mtime_ms: cleaned.broken_slot_mtime_ms } : {}),
          ...(Number.isFinite(cleaned.verified_file_count) ? { verified_file_count: cleaned.verified_file_count } : {}),
          ...(Array.isArray(cleaned.files) && cleaned.files.length ? { files: cleaned.files } : {}),
        };
      }
      return { status: 'retained', reason: 'remove_failed', message: removed.stderr || removed.stdout.trim() };
    }
  }
  removeSlotOwnerMarker(slotPath, _rawFs, ownerStateDir);
  return { status: 'removed', moved_back: movedBack, ...(movedExamples.length ? { moved_examples: movedExamples } : {}), branch_deleted: branchDeleted };
}

async function retryFsBusy(fn, delays = [50, 150]) {
  let lastError;
  for (let i = 0; i <= delays.length; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (i === delays.length || !BUSY_ERROR.test(`${error?.code || ''} ${error?.message || ''}`)) throw error;
      await sleep(delays[i]);
    }
  }
  throw lastError;
}

// 仅在槽位目录本身是普通目录且 <slotPath>/.git 的 lstat 明确返回 ENOENT 时判定 .git 缺失；
// 遇到 EACCES/EBUSY/EMFILE 等瞬时 stat 错误一律返回 false，避免把健康槽位误判为残缺。
export function isDotGitConfirmedMissing(slotPath, fsOps = rawFs) {
  if (!slotPath) return false;
  let dirStat;
  try {
    dirStat = fsOps.lstatSync(slotPath);
  } catch {
    return false;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
  try {
    fsOps.lstatSync(path.join(slotPath, '.git'));
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

// 槽位目录明确不存在（lstat 返回 ENOENT）；EACCES/EBUSY 等瞬时错误一律不算。
export function isSlotDirConfirmedGone(slotPath, fsOps = rawFs) {
  if (!slotPath) return false;
  try {
    fsOps.lstatSync(slotPath);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

// 目录里只剩符号链接/联接和空目录（不跟随链接）；有任何普通文件或读不出来都返回 false。
function onlyLinksLeft(dir, fsOps) {
  try {
    return fsOps.readdirSync(dir).every((name) => {
      const st = fsOps.lstatSync(path.join(dir, name));
      return st.isSymbolicLink() || (st.isDirectory() && onlyLinksLeft(path.join(dir, name), fsOps));
    });
  } catch {
    return false;
  }
}

// 人工释放判据：git 已不再登记这个 worktree（即 `git worktree remove` 之后的状态），并且槽位目录明确不存在，
// 或者 .git 已缺失且只剩联接骨架（Windows 上 `git worktree remove --force` 删不掉目录联接，会把它们留下）。
// 只是目录没了（误删、盘符掉线）时 git 登记还在，不算；目录里还有普通文件不算；git 查询失败也不算。
export async function isSlotWorktreeRemoved(repo, slotPath, { fsOps = rawFs, _gitRun = gitRun } = {}) {
  if (!repo || !slotPath) return false;
  const gone = isSlotDirConfirmedGone(slotPath, fsOps);
  if (!gone && !isDotGitConfirmedMissing(slotPath, fsOps)) return false;
  const res = await _gitRun(repo, ['worktree', 'list', '--porcelain']);
  if (res.code) return false;
  const key = pathKey(resolveRealPath(slotPath, fsOps));
  if (res.stdout.split(/\r?\n/).some(line =>
    line.startsWith('worktree ') && pathKey(resolveRealPath(line.slice(9).trim(), fsOps)) === key)) return false;
  return gone || onlyLinksLeft(slotPath, fsOps);
}

function createSlotHardlinkVerifier({ slotPath, _rawFs = rawFs }) {
  const rawRealFn = _rawFs.realpathSync?.native ?? _rawFs.realpathSync ?? rawRealpathSync.native ?? rawRealpathSync;
  let slotReal;
  try {
    slotReal = rawRealFn(slotPath);
  } catch (error) {
    return { ok: false, error: error?.code || error?.message || String(error) };
  }
  const slotPathAbs = path.resolve(slotPath);

  const verifyAncestorsInsideSlot = (dirPath, rel) => {
    let cur = path.resolve(dirPath);
    for (let i = 0; i < 128; i++) {
      let dirStat;
      try {
        dirStat = _rawFs.lstatSync(cur);
      } catch (error) {
        return { ok: false, kind: 'stat_failed', detail: `${rel}（读取父目录状态失败：${error?.code || error?.message || error}）` };
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { ok: false, kind: 'non_hardlink', detail: `${rel}（父目录被替换为符号链接/联接/reparse point）` };
      }
      if (pathKey(cur) === pathKey(slotPathAbs)) break;
      const parent = path.dirname(cur);
      if (parent === cur) {
        return { ok: false, kind: 'non_hardlink', detail: `${rel}（父目录不在槽位路径内）` };
      }
      cur = parent;
    }
    let parentReal;
    try {
      parentReal = rawRealFn(dirPath);
    } catch (error) {
      return { ok: false, kind: 'stat_failed', detail: `${rel}（解析父目录 realpath 失败：${error?.code || error?.message || error}）` };
    }
    if (!within(parentReal, slotReal)) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（父目录 realpath 越出槽位目录）` };
    }
    return { ok: true };
  };

  // 实时核验单个文件是否为原仓库同路径文件的硬链接（用于扫描与每次 unlink 紧前的 TOCTOU 复核）。
  const verifyHardlinkFile = ({ rel, at, homePath, expected = null }) => {
    const anc = verifyAncestorsInsideSlot(path.dirname(at), rel);
    if (!anc.ok) return anc;

    let mine;
    try {
      mine = _rawFs.lstatSync(at, { bigint: true });
    } catch (error) {
      if (expected && error?.code === 'ENOENT') return { ok: true, missing: true };
      return { ok: false, kind: 'stat_failed', detail: `${rel}（读取文件 ID 失败：${error?.code || error?.message || error}）` };
    }
    if (mine.isSymbolicLink()) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（符号链接/联接/reparse point 而非确认硬链接）` };
    }
    if (!mine.isFile()) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（非普通文件）` };
    }

    let theirs;
    try {
      theirs = _rawFs.lstatSync(homePath, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { ok: false, kind: 'non_hardlink', detail: `${rel}（原仓库同路径不存在）` };
      }
      return { ok: false, kind: 'stat_failed', detail: `${rel}（读取原仓库文件 ID 失败：${error?.code || error?.message || error}）` };
    }
    if (!theirs.isFile() || theirs.isSymbolicLink()) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（原仓库同路径不是普通文件）` };
    }
    if (typeof mine.ino !== 'bigint' || typeof theirs.ino !== 'bigint' ||
        typeof mine.dev !== 'bigint' || typeof theirs.dev !== 'bigint' ||
        mine.ino <= 0n || theirs.ino <= 0n || mine.dev <= 0n || theirs.dev <= 0n) {
      return { ok: false, kind: 'stat_failed', detail: `${rel}（文件 ID 或设备号无效：dev/ino 为 0 或不可读）` };
    }
    if (typeof mine.nlink !== 'bigint' || typeof theirs.nlink !== 'bigint') {
      return { ok: false, kind: 'stat_failed', detail: `${rel}（硬链接计数不可读）` };
    }
    if (mine.ino !== theirs.ino || mine.dev !== theirs.dev) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（文件 ID 与原仓库不一致，非硬链接）` };
    }
    if (expected && (mine.dev !== expected.dev || mine.ino !== expected.ino)) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（删除前文件 ID 已变化，拒绝误删）` };
    }
    if (mine.nlink < 2n || theirs.nlink < 2n || mine.nlink !== theirs.nlink) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（硬链接计数不足或与原仓库不一致）` };
    }
    if ((typeof mine.size === 'bigint' && typeof theirs.size === 'bigint' && mine.size !== theirs.size) ||
        (typeof mine.mtimeNs === 'bigint' && typeof theirs.mtimeNs === 'bigint' && mine.mtimeNs !== theirs.mtimeNs)) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（大小或修改时间与原仓库不一致）` };
    }
    let atReal;
    let homeReal;
    try {
      atReal = rawRealFn(at);
      homeReal = rawRealFn(homePath);
    } catch (error) {
      return { ok: false, kind: 'stat_failed', detail: `${rel}（解析文件 realpath 失败：${error?.code || error?.message || error}）` };
    }
    if (pathKey(atReal) === pathKey(homeReal)) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（与原仓库解析为同一物理路径）` };
    }
    return { ok: true, dev: mine.dev, ino: mine.ino, size: mine.size, mtimeNs: mine.mtimeNs };
  };

  // 删除前复核已通过内容核验（同字节/可达 blob）的文件未被替换或移出槽位；
  // same_bytes 额外要求主仓同路径文件仍是普通文件（非符号链接）且 dev/ino/size/mtimeNs 均未变化。
  const verifyUnchangedSlotFile = ({ rel, at, homePath = null, expected, expectedHome = null }) => {
    const anc = verifyAncestorsInsideSlot(path.dirname(at), rel);
    if (!anc.ok) return anc;
    let mine;
    try {
      mine = _rawFs.lstatSync(at, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, missing: true };
      return { ok: false, kind: 'stat_failed', detail: `${rel}（读取文件状态失败：${error?.code || error?.message || error}）` };
    }
    if (mine.isSymbolicLink() || !mine.isFile()) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（删除前已变为非普通文件或符号链接）` };
    }
    if (typeof mine.dev !== 'bigint' || typeof mine.ino !== 'bigint' || mine.dev <= 0n || mine.ino <= 0n) {
      return { ok: false, kind: 'stat_failed', detail: `${rel}（文件 ID 或设备号无效）` };
    }
    if (mine.dev !== expected.dev || mine.ino !== expected.ino ||
        mine.size !== expected.size || mine.mtimeNs !== expected.mtimeNs) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（删除前文件已变化，拒绝误删）` };
    }
    let atReal;
    try {
      atReal = rawRealFn(at);
    } catch (error) {
      return { ok: false, kind: 'stat_failed', detail: `${rel}（解析文件 realpath 失败：${error?.code || error?.message || error}）` };
    }
    if (!within(atReal, slotReal)) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（文件 realpath 越出槽位目录）` };
    }
    if (expectedHome) {
      if (!homePath) {
        return { ok: false, kind: 'stat_failed', detail: `${rel}（缺少原仓库同路径，无法复核 same_bytes 文件）` };
      }
      let theirs;
      try {
        theirs = _rawFs.lstatSync(homePath, { bigint: true });
      } catch (error) {
        if (error?.code === 'ENOENT') {
          return { ok: false, kind: 'non_hardlink', detail: `${rel}（删除前原仓库同路径文件已消失，拒绝误删）` };
        }
        return { ok: false, kind: 'stat_failed', detail: `${rel}（读取原仓库文件状态失败：${error?.code || error?.message || error}）` };
      }
      if (theirs.isSymbolicLink() || !theirs.isFile()) {
        return { ok: false, kind: 'non_hardlink', detail: `${rel}（删除前原仓库同路径已变为非普通文件或符号链接，拒绝误删）` };
      }
      if (typeof theirs.dev !== 'bigint' || typeof theirs.ino !== 'bigint' || theirs.dev <= 0n || theirs.ino <= 0n ||
          typeof theirs.size !== 'bigint' || typeof theirs.mtimeNs !== 'bigint') {
        return { ok: false, kind: 'stat_failed', detail: `${rel}（原仓库文件 ID 或设备号无效）` };
      }
      if (theirs.dev !== expectedHome.dev || theirs.ino !== expectedHome.ino ||
          theirs.size !== expectedHome.size || theirs.mtimeNs !== expectedHome.mtimeNs) {
        return { ok: false, kind: 'non_hardlink', detail: `${rel}（删除前原仓库同路径文件已变化，拒绝误删）` };
      }
      let homeReal;
      try {
        homeReal = rawRealFn(homePath);
      } catch (error) {
        return { ok: false, kind: 'stat_failed', detail: `${rel}（解析原仓库 realpath 失败：${error?.code || error?.message || error}）` };
      }
      if (pathKey(atReal) === pathKey(homeReal)) {
        return { ok: false, kind: 'non_hardlink', detail: `${rel}（与原仓库解析为同一物理路径）` };
      }
    } else if (homePath) {
      let homeExists = false;
      try {
        _rawFs.lstatSync(homePath);
        homeExists = true;
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          return { ok: false, kind: 'stat_failed', detail: `${rel}（读取原仓库路径失败：${error?.code || error?.message || error}）` };
        }
      }
      if (homeExists) {
        let homeReal;
        try {
          homeReal = rawRealFn(homePath);
        } catch (error) {
          return { ok: false, kind: 'stat_failed', detail: `${rel}（解析原仓库 realpath 失败：${error?.code || error?.message || error}）` };
        }
        if (pathKey(atReal) === pathKey(homeReal)) {
          return { ok: false, kind: 'non_hardlink', detail: `${rel}（与原仓库解析为同一物理路径）` };
        }
      }
    }
    return { ok: true };
  };

  return { ok: true, rawRealFn, slotReal, verifyAncestorsInsideSlot, verifyHardlinkFile, verifyUnchangedSlotFile };
}

const STREAM_CHUNK_BYTES = 65_536;
const YIELD_EVERY_FILES = 100;
const YIELD_EVERY_BYTES = 32 * 1024 * 1024;
const YIELD_EVERY_MS = 10;
export const BROKEN_SLOT_VERIFY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const BROKEN_SLOT_LIVE_RECHECK_MAX_FILES = 64;

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

async function maybeYieldBudget(budget, addedFiles = 0, addedBytes = 0) {
  if (!budget) return;
  budget.signal?.throwIfAborted();
  budget.filesSinceYield += addedFiles;
  budget.bytesSinceYield += addedBytes;
  const maxMs = Number.isFinite(budget.maxSliceMs) ? budget.maxSliceMs : YIELD_EVERY_MS;
  const now = performance.now();
  if (budget.lastYieldAt === undefined) budget.lastYieldAt = now;
  const elapsed = now - budget.lastYieldAt;
  if (budget.filesSinceYield >= YIELD_EVERY_FILES || budget.bytesSinceYield >= YIELD_EVERY_BYTES || elapsed >= maxMs) {
    budget.filesSinceYield = 0;
    budget.bytesSinceYield = 0;
    await yieldToEventLoop();
    budget.signal?.throwIfAborted();
    budget.lastYieldAt = performance.now();
  }
}

function readSlotDirMtimeMs(slotPath, fsOps = rawFs) {
  try {
    const st = fsOps.lstatSync(slotPath);
    return Number.isFinite(st?.mtimeMs) ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

// 异步、有界统计槽位内剩余条目数（文件和目录都计入），超过 maxEntries 立即停止。
export async function countSlotFilesUpTo(slotPath, maxEntries = BROKEN_SLOT_LIVE_RECHECK_MAX_FILES, fsOrOpts = rawFs, fspArg = undefined) {
  if (!slotPath) return { ok: false, count: 0, exceeded: false };
  const isOpts = Boolean(fsOrOpts && typeof fsOrOpts === 'object' && ('fsOps' in fsOrOpts || 'fspOps' in fsOrOpts));
  const fsOps = isOpts ? (fsOrOpts.fsOps ?? rawFs) : (fsOrOpts ?? rawFs);
  const fspOps = isOpts ? (fsOrOpts.fspOps ?? fsOps?.promises ?? rawFsp) : (fspArg ?? fsOps?.promises ?? rawFsp);
  const lstatAsync = typeof fspOps?.lstat === 'function'
    ? (p) => fspOps.lstat(p)
    : async (p) => fsOps.lstatSync(p);
  const readdirAsync = typeof fspOps?.readdir === 'function'
    ? (p) => fspOps.readdir(p)
    : async (p) => fsOps.readdirSync(p);

  let rootStat;
  try {
    rootStat = await lstatAsync(slotPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, count: 0, exceeded: false, missing: true };
    return { ok: false, count: 0, exceeded: false };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { ok: false, count: 0, exceeded: false };
  }

  let count = 0;
  let exceeded = false;
  const walk = async (dir) => {
    if (exceeded) return true;
    let names;
    try {
      names = await readdirAsync(dir);
    } catch {
      return false;
    }
    for (const name of names) {
      if (exceeded) return true;
      count++;
      if (count > maxEntries) {
        exceeded = true;
        return true;
      }
      const child = path.join(dir, name);
      let st;
      try {
        st = await lstatAsync(child);
      } catch {
        return false;
      }
      if (!st.isSymbolicLink() && st.isDirectory()) {
        if (!(await walk(child))) return false;
      }
    }
    return true;
  };
  const ok = await walk(slotPath);
  return { ok, count, exceeded };
}

async function filesByteEqual(pathA, pathB, { fsOps = rawFs, fspOps = rawFsp, yieldBudget = null } = {}) {
  const asyncFsp = fspOps ?? fsOps?.promises;
  if (typeof asyncFsp?.open === 'function') {
    let fhA = null;
    let fhB = null;
    try {
      fhA = await asyncFsp.open(pathA, 'r');
      fhB = await asyncFsp.open(pathB, 'r');
      const bufA = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      const bufB = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      for (;;) {
        const resA = await fhA.read(bufA, 0, STREAM_CHUNK_BYTES, null);
        const resB = await fhB.read(bufB, 0, STREAM_CHUNK_BYTES, null);
        const readA = resA.bytesRead;
        const readB = resB.bytesRead;
        await maybeYieldBudget(yieldBudget, 0, readA + readB);
        if (readA !== readB) return { ok: true, equal: false };
        if (readA === 0) return { ok: true, equal: true };
        if (!bufA.subarray(0, readA).equals(bufB.subarray(0, readB))) {
          return { ok: true, equal: false };
        }
      }
    } catch (error) {
      return { ok: false, error: error?.code || error?.message || String(error) };
    } finally {
      if (fhA) await fhA.close().catch(() => {});
      if (fhB) await fhB.close().catch(() => {});
    }
  }
  if (typeof asyncFsp?.readFile === 'function') {
    try {
      const a = await asyncFsp.readFile(pathA);
      const b = await asyncFsp.readFile(pathB);
      const bufA = Buffer.isBuffer(a) ? a : Buffer.from(a);
      const bufB = Buffer.isBuffer(b) ? b : Buffer.from(b);
      await maybeYieldBudget(yieldBudget, 0, bufA.length + bufB.length);
      return { ok: true, equal: bufA.equals(bufB) };
    } catch (error) {
      return { ok: false, error: error?.code || error?.message || String(error) };
    }
  }
  try {
    const a = fsOps.readFileSync(pathA);
    const b = fsOps.readFileSync(pathB);
    const bufA = Buffer.isBuffer(a) ? a : Buffer.from(a);
    const bufB = Buffer.isBuffer(b) ? b : Buffer.from(b);
    await maybeYieldBudget(yieldBudget, 0, bufA.length + bufB.length);
    return { ok: true, equal: bufA.equals(bufB) };
  } catch (error) {
    return { ok: false, error: error?.code || error?.message || String(error) };
  }
}

async function computeGitBlobOid(filePath, { fsOps = rawFs, fspOps = rawFsp, size = null, algorithm = 'sha1', yieldBudget = null } = {}) {
  const hashAlg = algorithm === 'sha256' ? 'sha256' : 'sha1';
  const asyncFsp = fspOps ?? fsOps?.promises;
  if (typeof asyncFsp?.open === 'function' && size !== null && size !== undefined) {
    let fh = null;
    try {
      const expectedSize = BigInt(size);
      const hash = createHash(hashAlg);
      hash.update(`blob ${expectedSize.toString()}\0`);
      fh = await asyncFsp.open(filePath, 'r');
      const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let total = 0n;
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, STREAM_CHUNK_BYTES, null);
        if (bytesRead === 0) break;
        total += BigInt(bytesRead);
        hash.update(buf.subarray(0, bytesRead));
        await maybeYieldBudget(yieldBudget, 0, bytesRead);
      }
      if (total !== expectedSize) {
        return { ok: false, error: '文件读取过程中大小发生变化' };
      }
      return { ok: true, oid: hash.digest('hex') };
    } catch (error) {
      return { ok: false, error: error?.code || error?.message || String(error) };
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }
  if (typeof asyncFsp?.readFile === 'function') {
    try {
      const raw = await asyncFsp.readFile(filePath);
      const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      await maybeYieldBudget(yieldBudget, 0, data.length);
      if (size !== null && size !== undefined && BigInt(data.length) !== BigInt(size)) {
        return { ok: false, error: '文件读取过程中大小发生变化' };
      }
      const hash = createHash(hashAlg);
      hash.update(`blob ${data.length}\0`);
      hash.update(data);
      return { ok: true, oid: hash.digest('hex') };
    } catch (error) {
      return { ok: false, error: error?.code || error?.message || String(error) };
    }
  }
  try {
    const raw = fsOps.readFileSync(filePath);
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    await maybeYieldBudget(yieldBudget, 0, data.length);
    const hash = createHash(hashAlg);
    hash.update(`blob ${data.length}\0`);
    hash.update(data);
    return { ok: true, oid: hash.digest('hex') };
  } catch (error) {
    return { ok: false, error: error?.code || error?.message || String(error) };
  }
}

const isGitTransportError = (res) => !res || res.spawnError === true || res.code === -1 || typeof res.code !== 'number';
const isLockedFsError = (error) => error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES';
const toFullHeadRef = (name) => {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('refs/heads/')) return trimmed.length > 'refs/heads/'.length ? trimmed : '';
  if (trimmed.startsWith('refs/')) return '';
  return `refs/heads/${trimmed}`;
};
const sameRefName = (a, b) => Boolean(a && b) && (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const DISALLOWED_STABLE_REF_PREFIXES = [
  'refs/heads/job/',
  'refs/heads/intent/',
  'refs/heads/conv/',
  'refs/conductor/',
  'refs/original/',
];
const isDisallowedStableRef = (ref) => {
  if (typeof ref !== 'string' || !ref) return true;
  const norm = process.platform === 'win32' ? ref.toLowerCase() : ref;
  if (norm === 'refs/stash' || norm.startsWith('refs/stash/')) return true;
  return DISALLOWED_STABLE_REF_PREFIXES.some(prefix => norm.startsWith(prefix));
};

// 严格区分“引用确认不存在”与 git 执行失败：仅当非 transport 错误、code === 1 且 stdout/stderr 均为空时才算引用不存在。
async function verifyRefExistsStrict(repo, fullRef, runGit = gitRun) {
  if (!fullRef) return { ok: true, exists: false };
  const res = await runGit(repo, ['rev-parse', '--verify', '--quiet', fullRef]);
  if (isGitTransportError(res)) {
    return { ok: false, exists: false, error: res?.stderr || `git rev-parse 执行失败（${fullRef}）` };
  }
  if (res.code === 0) {
    const oid = String(res.stdout ?? '').trim();
    if (!/^[0-9a-f]{40,64}$/i.test(oid)) {
      return { ok: false, exists: false, error: `git rev-parse 返回无效提交号（${fullRef}）` };
    }
    return { ok: true, exists: true, oid };
  }
  if (res.code === 1 && String(res.stdout ?? '') === '' && String(res.stderr ?? '') === '') {
    return { ok: true, exists: false };
  }
  return { ok: false, exists: false, error: res.stderr || `git rev-parse 异常退出（${fullRef}，退出码 ${res.code}）` };
}

function parseStrictNonNegativeInt(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

async function resolveMainBranchRef(repo, baseBranch = null, runGit = gitRun) {
  if (typeof baseBranch === 'string' && baseBranch.trim()) {
    const ref = toFullHeadRef(baseBranch);
    if (!ref || isDisallowedStableRef(ref)) return { ok: true, ref: '' };
    const check = await verifyRefExistsStrict(repo, ref, runGit);
    if (!check.ok) return { ok: false, ref: '', error: check.error };
    return { ok: true, ref: check.exists ? ref : '' };
  }
  for (const ref of ['refs/heads/main', 'refs/heads/master']) {
    const check = await verifyRefExistsStrict(repo, ref, runGit);
    if (!check.ok) return { ok: false, ref: '', error: check.error };
    if (check.exists) return { ok: true, ref };
  }
  return { ok: true, ref: '' };
}

// 仅从稳定引用（主线分支与 refs/tags/*）采集可达 blob；绝不使用 --all，不纳入 job/*、intent/*、conv/*、refs/stash、refs/conductor/*、refs/original/*。
async function loadReachableBlobOids(repo, { baseBranch = null, runGit = gitRun } = {}) {
  const fmtRes = await runGit(repo, ['rev-parse', '--show-object-format']);
  if (isGitTransportError(fmtRes)) {
    return { ok: false, error: fmtRes?.stderr || 'git rev-parse --show-object-format 执行失败' };
  }
  const algorithm = fmtRes.code === 0 && fmtRes.stdout.trim() === 'sha256' ? 'sha256' : 'sha1';

  const mainRes = await resolveMainBranchRef(repo, baseBranch, runGit);
  if (!mainRes.ok) {
    return { ok: false, error: mainRes.error || '解析主线分支失败' };
  }
  const mainRef = mainRes.ref;
  const refPatterns = [...(mainRef ? [mainRef] : []), 'refs/tags'];
  const listed = await runGit(repo, ['for-each-ref', '--format=%(refname)', ...refPatterns]);
  if (isGitTransportError(listed) || listed.code !== 0) {
    return { ok: false, error: listed?.stderr || `git for-each-ref 失败（退出码 ${listed?.code}）` };
  }
  const stableRefs = [...new Set(
    String(listed.stdout ?? '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(ref => ref && !isDisallowedStableRef(ref) && (sameRefName(ref, mainRef) || ref.startsWith('refs/tags/'))),
  )];
  if (!stableRefs.length) {
    return { ok: true, algorithm, hasBlob: async () => ({ ok: true, found: false }) };
  }
  const stdinText = `${stableRefs.join('\n')}\n`;

  const filtered = await runGit(repo, ['rev-list', '--objects', '--stdin', '--filter=object:type=blob'], { input: stdinText });
  if (isGitTransportError(filtered)) {
    return { ok: false, error: filtered?.stderr || 'git rev-list 执行失败' };
  }
  if (filtered.code === 0) {
    const blobs = new Set();
    for (const rawLine of filtered.stdout.split(/\r?\n/)) {
      const sp = rawLine.indexOf(' ');
      if (sp > 0) blobs.add(rawLine.slice(0, sp));
    }
    return { ok: true, algorithm, hasBlob: async (oid) => ({ ok: true, found: blobs.has(oid) }) };
  }

  // 兼容不支持 --filter=object:type=blob 的旧版 git：先取可达对象集，再按需用 cat-file -t 确认为 blob。
  const allRes = await runGit(repo, ['rev-list', '--objects', '--stdin'], { input: stdinText });
  if (isGitTransportError(allRes) || allRes.code !== 0) {
    return { ok: false, error: allRes?.stderr || `git rev-list 失败（退出码 ${allRes?.code}）` };
  }
  const candidates = new Set();
  for (const rawLine of allRes.stdout.split(/\r?\n/)) {
    const sp = rawLine.indexOf(' ');
    if (sp > 0) candidates.add(rawLine.slice(0, sp));
  }
  const typeCache = new Map();
  return {
    ok: true,
    algorithm,
    hasBlob: async (oid) => {
      if (!candidates.has(oid)) return { ok: true, found: false };
      if (typeCache.has(oid)) return { ok: true, found: typeCache.get(oid) };
      const tRes = await runGit(repo, ['cat-file', '-t', oid]);
      if (isGitTransportError(tRes)) {
        return { ok: false, error: tRes?.stderr || `git cat-file -t 执行失败（${oid}）` };
      }
      const isBlob = tRes.code === 0 && tRes.stdout.trim() === 'blob';
      typeCache.set(oid, isBlob);
      return { ok: true, found: isBlob };
    },
  };
}

async function findMatchingWorktreeMetadataDirs(repo, slotPath, { fsOps = rawFs, runGit = gitRun } = {}) {
  const common = await runGit(repo, ['rev-parse', '--git-common-dir']);
  if (isGitTransportError(common) || common.code !== 0 || !common.stdout.trim()) {
    return { ok: false, dirs: [], error: `git rev-parse --git-common-dir 失败：${common?.stderr || `退出码 ${common?.code}`}` };
  }
  const commonDir = path.resolve(repo, common.stdout.trim());
  const worktreesDir = path.join(commonDir, 'worktrees');
  let wtStat;
  try {
    wtStat = fsOps.lstatSync(worktreesDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, dirs: [] };
    return { ok: false, dirs: [], error: `读取 ${worktreesDir} 状态失败：${error?.code || error?.message || error}` };
  }
  if (!wtStat.isDirectory() || wtStat.isSymbolicLink()) return { ok: true, dirs: [] };

  let entriesList;
  try {
    entriesList = fsOps.readdirSync(worktreesDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, dirs: [] };
    return { ok: false, dirs: [], error: `读取 ${worktreesDir} 目录失败：${error?.code || error?.message || error}` };
  }

  const matched = [];
  for (const name of entriesList) {
    const metaDir = path.join(worktreesDir, name);
    if (path.dirname(metaDir) !== worktreesDir) continue;
    let metaStat;
    try {
      metaStat = fsOps.lstatSync(metaDir);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return { ok: false, dirs: [], error: `读取元数据目录 ${metaDir} 状态失败：${error?.code || error?.message || error}` };
    }
    if (!metaStat.isDirectory() || metaStat.isSymbolicLink()) continue;
    let rawGitdir = '';
    try {
      rawGitdir = fsOps.readFileSync(path.join(metaDir, 'gitdir'), 'utf8').trim();
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return { ok: false, dirs: [], error: `读取 ${path.join(metaDir, 'gitdir')} 失败：${error?.code || error?.message || error}` };
    }
    if (!rawGitdir) continue;
    const resolvedGitFile = path.isAbsolute(rawGitdir) ? rawGitdir : path.resolve(metaDir, rawGitdir);
    if (path.basename(resolvedGitFile).toLowerCase() !== '.git') continue;
    const recordedWorktree = path.dirname(resolvedGitFile);
    if (!sameRealPath(recordedWorktree, slotPath, fsOps)) continue;
    matched.push(metaDir);
  }
  return { ok: true, dirs: matched };
}

async function readWorktreeMetadataHeads(repo, slotPath, { fsOps = rawFs, runGit = gitRun } = {}) {
  const found = await findMatchingWorktreeMetadataDirs(repo, slotPath, { fsOps, runGit });
  if (!found.ok) {
    return { ok: false, error: found.error, branches: [], detachedCommits: [] };
  }
  const branches = [];
  const detachedCommits = [];
  for (const metaDir of found.dirs) {
    let headText = '';
    try {
      headText = fsOps.readFileSync(path.join(metaDir, 'HEAD'), 'utf8').trim();
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return { ok: false, error: `读取 ${path.join(metaDir, 'HEAD')} 失败：${error?.code || error?.message || error}`, branches: [], detachedCommits: [] };
    }
    if (!headText) continue;
    if (headText.startsWith('ref:')) {
      const ref = headText.slice(4).trim();
      if (ref.startsWith('refs/heads/')) branches.push(ref.slice('refs/heads/'.length));
    } else if (/^[0-9a-f]{7,64}$/i.test(headText)) {
      detachedCommits.push(headText);
    }
  }
  return { ok: true, branches: [...new Set(branches)], detachedCommits: [...new Set(detachedCommits)] };
}

// 仅清理与指定 slotPath 精确匹配的单个 .git/worktrees/<entry> 元数据目录；绝不运行 git worktree prune，绝不碰其他槽位。
async function removeSingleWorktreeMetadata(repo, slotPath, { fsOps = rawFs, fspOps = rawFsp, runGit = gitRun, signal } = {}) {
  const found = await findMatchingWorktreeMetadataDirs(repo, slotPath, { fsOps, runGit });
  signal?.throwIfAborted();
  if (!found.ok) {
    return { removed: false, count: 0, error: found.error };
  }
  let removedCount = 0;
  for (const metaDir of found.dirs) {
    await retryFsBusy(() => {
      signal?.throwIfAborted();
      return fspOps.rm(metaDir, { recursive: true, force: false });
    });
    signal?.throwIfAborted();
    removedCount++;
  }
  return { removed: removedCount > 0, count: removedCount };
}

// 纯只读核验残缺槽位（.git 缺失）是否可安全回收：
// 1) 关联分支与 .git/worktrees/<entry>/HEAD 指向的分支/提交均无未并回提交（目的槽位先按目的分支核验，目的分支已并入主线被删则退回主线，绝不退回 HEAD）；
// 2) 槽位目录中每个文件均满足以下任一条件：(a) 主仓同路径硬链接；(b) 与主仓同路径逐字节一致；(c) 主仓稳定引用可达提交中的 blob。
// 只要任一文件不满足或发生 stat/读取错误或 original-fs 降级，即返回 ok: false 并记下第一个独有文件路径。
export async function verifyBrokenSlotContent({
  repo, slotPath, convBranch = null, targetBranch = null, jobBranch = null, baseBranch = null,
  _rawFs = rawFs, _rawFsp = undefined, _rawFsDegraded = rawFsDegraded, _gitRun = gitRun,
} = {}) {
  const baselineBranch = targetBranch || convBranch;
  const fspOps = _rawFsp ?? _rawFs?.promises ?? rawFsp;
  if (!repo || !slotPath) {
    return { ok: false, reason: 'broken_slot_stat_failed', message: '缺少仓库或槽位路径，无法核验残缺槽位。', files: [] };
  }
  if (_rawFsDegraded) {
    return {
      ok: false,
      reason: 'broken_slot_rawfs_degraded',
      message: `Electron 环境下 original-fs 不可用${rawFsDegradedReason ? `（${rawFsDegradedReason}）` : ''}，无法确认残缺槽位文件硬链接与内容身份，未删除任何文件。`,
      files: [],
    };
  }
  if (sameRealPath(slotPath, repo, _rawFs) || withinReal(repo, slotPath, _rawFs) || withinReal(slotPath, repo, _rawFs)) {
    return { ok: false, reason: 'broken_slot_non_hardlink', message: '槽位路径与原仓库重叠，拒绝自动清理。', files: [] };
  }

  let rootStat;
  let slotDirMissing = false;
  try {
    rootStat = _rawFs.lstatSync(slotPath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      slotDirMissing = true;
    } else {
      return { ok: false, reason: 'broken_slot_stat_failed', message: `无法读取槽位目录状态：${error?.code || error?.message || error}`, files: [] };
    }
  }
  if (!slotDirMissing) {
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { ok: false, reason: 'broken_slot_non_hardlink', message: '槽位路径不是普通目录（可能是符号链接或文件），未删除任何文件。', files: [] };
    }
    try {
      _rawFs.lstatSync(path.join(slotPath, '.git'));
      return { ok: false, notBroken: true, files: [] };
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return { ok: false, reason: 'broken_slot_stat_failed', message: `无法确认 .git 状态：${error?.code || error?.message || error}`, files: [] };
      }
    }
  }

  // 无论槽位目录是否存在（含 ENOENT），只要槽位分支或 .git/worktrees/<entry>/HEAD 指向的分支/提交仍存在，
  // 都必须先确认已无未并回提交（绝不使用 git branch -D）；删除分支时仅允许删除以 job/ 开头且属于本槽位的分支。
  const metaHeads = await readWorktreeMetadataHeads(repo, slotPath, { fsOps: _rawFs, runGit: _gitRun });
  if (!metaHeads.ok) {
    return { ok: false, reason: 'broken_slot_stat_failed', message: `读取残缺槽位 worktree 元数据失败，未删除任何文件或元数据：${metaHeads.error}`, files: [] };
  }
  const canDeleteSlotBranch = (name) => {
    if (typeof name !== 'string' || !name.startsWith('job/')) return false;
    if (convBranch && name === convBranch) return false;
    if (baselineBranch && name === baselineBranch) return false;
    if (jobBranch && name !== jobBranch) return false;
    if (convBranch && convBranch.startsWith('conv/')) {
      const tag = convBranch.slice('conv/'.length);
      if (tag && !name.startsWith(`job/${tag}/`)) return false;
    }
    return true;
  };
  let resolvedBaseline = null;
  const resolveBaselineRef = async () => {
    if (resolvedBaseline !== null) return resolvedBaseline;
    if (!baselineBranch) {
      resolvedBaseline = { ok: true, ref: '' };
      return resolvedBaseline;
    }
    const baseRef = toFullHeadRef(baselineBranch);
    if (!baseRef) {
      resolvedBaseline = { ok: true, ref: '' };
      return resolvedBaseline;
    }
    const baseCheck = await verifyRefExistsStrict(repo, baseRef, _gitRun);
    if (!baseCheck.ok) {
      resolvedBaseline = { ok: false, ref: '', error: baseCheck.error };
      return resolvedBaseline;
    }
    if (baseCheck.exists) {
      resolvedBaseline = { ok: true, ref: baseRef };
      return resolvedBaseline;
    }
    // 目的分支（已并入主线删除）或对话分支（已被关闭删除）不存在时，绝不退回 HEAD；改用调用方传入的主线分支或 refs/heads/main|master。
    resolvedBaseline = await resolveMainBranchRef(repo, baseBranch, _gitRun);
    return resolvedBaseline;
  };

  const candidateBranches = [...new Set([jobBranch, ...metaHeads.branches].filter(Boolean))];
  const existingBranchesToDelete = [];
  for (const candBranch of candidateBranches) {
    const candRef = toFullHeadRef(candBranch);
    if (!candRef) {
      return { ok: false, reason: 'broken_slot_unmerged_branch', message: `残缺槽位分支名非法（${candBranch}），未删除任何文件或元数据。`, files: [] };
    }
    const br = await verifyRefExistsStrict(repo, candRef, _gitRun);
    if (!br.ok) {
      return { ok: false, reason: 'broken_slot_unmerged_branch', message: `无法核验残缺槽位分支 ${candBranch}：${br.error}`, files: [] };
    }
    if (br.exists) {
      const baseline = await resolveBaselineRef();
      if (!baseline.ok) {
        return { ok: false, reason: 'broken_slot_unmerged_branch', message: `无法核验基线分支：${baseline.error}`, files: [] };
      }
      if (!baseline.ref || sameRefName(baseline.ref, candRef)) {
        return { ok: false, reason: 'broken_slot_unmerged_branch', message: `残缺槽位分支 ${candBranch} 仍存在且缺少独立基线分支（或主线即候选分支本身），未删除任何文件或元数据。`, files: [] };
      }
      const ahead = await _gitRun(repo, ['rev-list', '--count', `${baseline.ref}..${candRef}`]);
      const aheadCount = (!isGitTransportError(ahead) && ahead.code === 0) ? parseStrictNonNegativeInt(ahead.stdout) : null;
      if (aheadCount !== 0) {
        return { ok: false, reason: 'broken_slot_unmerged_branch', message: `残缺槽位分支 ${candBranch} 相对 ${baseline.ref} 仍有未并回提交或无法核验，未删除任何文件或元数据。`, files: [] };
      }
      if (canDeleteSlotBranch(candBranch)) {
        existingBranchesToDelete.push(candBranch);
      }
    }
  }
  if (metaHeads.detachedCommits.length) {
    for (const sha of metaHeads.detachedCommits) {
      const baseline = await resolveBaselineRef();
      if (!baseline.ok) {
        return { ok: false, reason: 'broken_slot_unmerged_branch', message: `无法核验基线分支：${baseline.error}`, files: [] };
      }
      if (!baseline.ref) {
        return { ok: false, reason: 'broken_slot_unmerged_branch', message: `残缺槽位元数据 HEAD 指向提交 ${sha.slice(0, 8)} 且缺少独立基线分支，未删除任何文件或元数据。`, files: [] };
      }
      const anc = await _gitRun(repo, ['merge-base', '--is-ancestor', sha, baseline.ref]);
      if (isGitTransportError(anc) || anc.code !== 0) {
        return { ok: false, reason: 'broken_slot_unmerged_branch', message: `残缺槽位元数据 HEAD 提交 ${sha.slice(0, 8)} 不是 ${baseline.ref} 的祖先或无法核验，未删除任何文件或元数据。`, files: [] };
      }
    }
  }

  if (slotDirMissing) {
    return {
      ok: true,
      slotDirMissing: true,
      verifier: null,
      filesToUnlink: [],
      dirsToRemove: [],
      existingBranchesToDelete,
      baselineRef: resolvedBaseline?.ref || '',
      verifiedCounts: { hardlink: 0, same_bytes: 0, reachable_blob: 0 },
    };
  }

  const verifier = createSlotHardlinkVerifier({ slotPath, _rawFs });
  if (!verifier.ok) {
    return { ok: false, reason: 'broken_slot_stat_failed', message: `无法解析槽位真实路径：${verifier.error}`, files: [] };
  }
  const { rawRealFn, slotReal } = verifier;

  const useSyncLstatFallback = _rawFs !== rawFs && _rawFs.lstatSync !== rawFs.lstatSync && fspOps === rawFsp;
  const useSyncReaddirFallback = _rawFs !== rawFs && _rawFs.readdirSync !== rawFs.readdirSync && fspOps === rawFsp;
  const useSyncRealpathFallback = _rawFs !== rawFs && _rawFs.realpathSync !== rawFs.realpathSync && fspOps === rawFsp;
  const lstatAsync = (!useSyncLstatFallback && typeof fspOps?.lstat === 'function')
    ? (p, opts) => fspOps.lstat(p, opts)
    : async (p, opts) => _rawFs.lstatSync(p, opts);
  const readdirAsync = (!useSyncReaddirFallback && typeof fspOps?.readdir === 'function')
    ? (p) => fspOps.readdir(p)
    : async (p) => _rawFs.readdirSync(p);
  const realpathAsync = (!useSyncRealpathFallback && typeof fspOps?.realpath === 'function')
    ? (p) => fspOps.realpath(p)
    : async (p) => rawRealFn(p);

  const slotPathAbs = path.resolve(slotPath);
  const slotPathAbsKey = pathKey(slotPathAbs);
  const slotDirRealCache = new Map([[slotPathAbsKey, slotReal]]);
  const homeDirRealCache = new Map();

  const verifyDirInsideSlotCached = async (dirPath, rel) => {
    const resolvedDir = path.resolve(dirPath);
    const dirKey = pathKey(resolvedDir);
    if (slotDirRealCache.has(dirKey)) {
      return { ok: true, real: slotDirRealCache.get(dirKey) };
    }
    let cur = resolvedDir;
    for (let i = 0; i < 128; i++) {
      const curKey = pathKey(cur);
      if (slotDirRealCache.has(curKey)) break;
      let dirStat;
      try {
        dirStat = await lstatAsync(cur);
      } catch (error) {
        return { ok: false, kind: 'stat_failed', detail: `${rel}（读取父目录状态失败：${error?.code || error?.message || error}）` };
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { ok: false, kind: 'non_hardlink', detail: `${rel}（父目录被替换为符号链接/联接/reparse point）` };
      }
      if (curKey === slotPathAbsKey) break;
      const parent = path.dirname(cur);
      if (parent === cur) {
        return { ok: false, kind: 'non_hardlink', detail: `${rel}（父目录不在槽位路径内）` };
      }
      cur = parent;
    }
    let dirReal;
    try {
      dirReal = await realpathAsync(resolvedDir);
    } catch (error) {
      return { ok: false, kind: 'stat_failed', detail: `${rel}（解析父目录 realpath 失败：${error?.code || error?.message || error}）` };
    }
    if (!within(dirReal, slotReal)) {
      return { ok: false, kind: 'non_hardlink', detail: `${rel}（父目录 realpath 越出槽位目录）` };
    }
    slotDirRealCache.set(dirKey, dirReal);
    return { ok: true, real: dirReal };
  };

  const resolveHomeDirRealCached = async (homeDir) => {
    const homeDirKey = pathKey(path.resolve(homeDir));
    if (homeDirRealCache.has(homeDirKey)) {
      return homeDirRealCache.get(homeDirKey);
    }
    const homeDirReal = await realpathAsync(homeDir);
    homeDirRealCache.set(homeDirKey, homeDirReal);
    return homeDirReal;
  };

  const filesToUnlink = [];
  const dirsToRemove = [];
  const statErrors = [];
  const statErrorReasons = [];
  const uniqueFiles = [];
  const uniqueReasons = [];
  let firstUniqueMeta = null;
  const recordUnique = (rel, reasonText, statObj = null) => {
    if (uniqueFiles.length === 0 && statObj) {
      const size = typeof statObj.size === 'bigint' ? Number(statObj.size) : (Number.isFinite(statObj.size) ? statObj.size : null);
      const mtimeNs = typeof statObj.mtimeNs === 'bigint' ? String(statObj.mtimeNs) : (Number.isFinite(statObj.mtimeMs) ? String(statObj.mtimeMs) : null);
      const mtimeMs = typeof statObj.mtimeNs === 'bigint' ? Number(statObj.mtimeNs) / 1e6 : (Number.isFinite(statObj.mtimeMs) ? statObj.mtimeMs : null);
      firstUniqueMeta = {
        size: Number.isFinite(size) ? size : null,
        mtime_ns: mtimeNs,
        mtime_ms: Number.isFinite(mtimeMs) ? mtimeMs : null,
      };
    }
    uniqueFiles.push(rel);
    uniqueReasons.push(reasonText);
  };
  const verifiedCounts = { hardlink: 0, same_bytes: 0, reachable_blob: 0 };
  let reachableBlobs = null;
  const yieldBudget = { filesSinceYield: 0, bytesSinceYield: 0, lastYieldAt: performance.now(), maxSliceMs: YIELD_EVERY_MS };
  const slotDirMtimeMs = Number.isFinite(rootStat?.mtimeMs) ? rootStat.mtimeMs : readSlotDirMtimeMs(slotPath, _rawFs);

  const scanDir = async (curDir, relParts) => {
    if (statErrors.length > 0 || uniqueFiles.length > 0) return;
    const curDirRel = relParts.join('/') || '.';
    const dirCheck = await verifyDirInsideSlotCached(curDir, curDirRel);
    if (!dirCheck.ok) {
      if (dirCheck.kind === 'stat_failed') {
        statErrors.push(curDirRel);
        statErrorReasons.push(dirCheck.detail);
      } else {
        recordUnique(curDirRel, dirCheck.detail);
      }
      return;
    }
    const curDirReal = dirCheck.real;
    let names;
    try {
      names = await readdirAsync(curDir);
    } catch (error) {
      statErrors.push(curDirRel);
      statErrorReasons.push(`${curDirRel}（读取目录失败：${error?.code || error?.message || error}）`);
      return;
    }
    const sortedNames = [...names].sort();
    for (const name of sortedNames) {
      if (statErrors.length > 0 || uniqueFiles.length > 0) return;
      await maybeYieldBudget(yieldBudget, 1, 0);
      const childRelParts = [...relParts, name];
      const childRel = childRelParts.join('/');
      const childPath = path.join(curDir, name);
      let mine;
      try {
        mine = await lstatAsync(childPath, { bigint: true });
      } catch (error) {
        statErrors.push(childRel);
        statErrorReasons.push(`${childRel}（读取文件 ID 失败：${error?.code || error?.message || error}）`);
        return;
      }
      if (mine.isSymbolicLink()) {
        recordUnique(childRel, `${childRel}（符号链接/联接而非普通文件）`, mine);
        return;
      }
      if (mine.isDirectory()) {
        await scanDir(childPath, childRelParts);
        if (statErrors.length > 0 || uniqueFiles.length > 0) return;
        dirsToRemove.push(childPath);
        continue;
      }
      if (!mine.isFile()) {
        recordUnique(childRel, `${childRel}（非普通文件）`, mine);
        return;
      }
      if (typeof mine.ino !== 'bigint' || typeof mine.dev !== 'bigint' ||
          mine.ino <= 0n || mine.dev <= 0n || typeof mine.nlink !== 'bigint') {
        statErrors.push(childRel);
        statErrorReasons.push(`${childRel}（文件 ID 或设备号无效：dev/ino 为 0 或不可读）`);
        return;
      }
      const atReal = path.join(curDirReal, name);
      if (!within(atReal, slotReal)) {
        recordUnique(childRel, `${childRel}（文件 realpath 越出槽位目录）`, mine);
        return;
      }

      const homeDir = path.join(repo, ...relParts);
      const homePath = path.join(homeDir, name);
      let theirs = null;
      let matched = null;
      let homeExpected = null;
      try {
        theirs = await lstatAsync(homePath, { bigint: true });
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          statErrors.push(childRel);
          statErrorReasons.push(`${childRel}（读取原仓库文件 ID 失败：${error?.code || error?.message || error}）`);
          return;
        }
      }

      if (theirs && theirs.isFile() && !theirs.isSymbolicLink()) {
        if (typeof theirs.ino !== 'bigint' || typeof theirs.dev !== 'bigint' ||
            theirs.ino <= 0n || theirs.dev <= 0n || typeof theirs.nlink !== 'bigint' ||
            typeof theirs.size !== 'bigint' || typeof theirs.mtimeNs !== 'bigint') {
          statErrors.push(childRel);
          statErrorReasons.push(`${childRel}（原仓库文件 ID 或设备号无效：dev/ino 为 0 或不可读）`);
          return;
        }
        let homeReal;
        try {
          const homeDirReal = await resolveHomeDirRealCached(homeDir);
          homeReal = path.join(homeDirReal, name);
        } catch (error) {
          statErrors.push(childRel);
          statErrorReasons.push(`${childRel}（解析原仓库文件 realpath 失败：${error?.code || error?.message || error}）`);
          return;
        }
        if (pathKey(atReal) === pathKey(homeReal)) {
          recordUnique(childRel, `${childRel}（与原仓库解析为同一物理路径）`, mine);
          return;
        }
        // (a) 主仓同路径硬链接
        if (mine.ino === theirs.ino && mine.dev === theirs.dev &&
            mine.nlink >= 2n && theirs.nlink >= 2n && mine.nlink === theirs.nlink &&
            mine.size === theirs.size && mine.mtimeNs === theirs.mtimeNs) {
          matched = 'hardlink';
        } else if (mine.size === theirs.size) {
          // (b) 与主仓同路径文件逐字节一致（异步读取 original-fs.promises，不阻塞主线程）
          const eq = await filesByteEqual(childPath, homePath, { fsOps: _rawFs, fspOps, yieldBudget });
          if (!eq.ok) {
            statErrors.push(childRel);
            statErrorReasons.push(`${childRel}（逐字节比对读取失败：${eq.error}）`);
            return;
          }
          if (eq.equal) {
            matched = 'same_bytes';
            homeExpected = { dev: theirs.dev, ino: theirs.ino, size: theirs.size, mtimeNs: theirs.mtimeNs };
          }
        }
      }

      // (c) 内容等于主仓对象库里某个稳定可达提交中的 blob（异步读取 original-fs.promises，不阻塞主线程）
      if (!matched) {
        if (!reachableBlobs) {
          reachableBlobs = await loadReachableBlobOids(repo, { baseBranch, runGit: _gitRun });
        }
        if (!reachableBlobs.ok) {
          statErrors.push(childRel);
          statErrorReasons.push(`${childRel}（查询主仓可达提交对象库失败：${reachableBlobs.error}）`);
          return;
        }
        const blob = await computeGitBlobOid(childPath, {
          fsOps: _rawFs,
          fspOps,
          size: mine.size,
          algorithm: reachableBlobs.algorithm,
          yieldBudget,
        });
        if (!blob.ok) {
          statErrors.push(childRel);
          statErrorReasons.push(`${childRel}（计算文件 blob 哈希失败：${blob.error}）`);
          return;
        }
        const blobCheck = await reachableBlobs.hasBlob(blob.oid);
        if (!blobCheck.ok) {
          statErrors.push(childRel);
          statErrorReasons.push(`${childRel}（校验主仓可达提交 blob 失败：${blobCheck.error}）`);
          return;
        }
        if (blobCheck.found) {
          matched = 'reachable_blob';
        }
      }

      if (!matched) {
        recordUnique(childRel, `${childRel}（非主仓硬链接、与主仓同路径内容不一致且不在主仓可达提交 blob 中）`, mine);
        return;
      }
      verifiedCounts[matched]++;
      filesToUnlink.push({
        rel: childRel,
        at: childPath,
        homePath,
        matchKind: matched,
        dev: mine.dev,
        ino: mine.ino,
        size: mine.size,
        mtimeNs: mine.mtimeNs,
        homeExpected,
      });
    }
  };

  await scanDir(slotPath, []);
  dirsToRemove.push(slotPath);

  if (statErrors.length > 0) {
    const allFiles = [...new Set([...statErrors, ...uniqueFiles])];
    return {
      ok: false,
      reason: 'broken_slot_stat_failed',
      message: `残缺槽位无法核验文件状态，未删除任何文件：${statErrorReasons.join('；')}`,
      files: allFiles,
    };
  }
  if (uniqueFiles.length > 0) {
    const headRes = await _gitRun(repo, ['rev-parse', '--verify', 'HEAD']);
    const headOid = (!isGitTransportError(headRes) && headRes.code === 0 && /^[0-9a-f]{40,64}$/i.test(String(headRes.stdout ?? '').trim()))
      ? String(headRes.stdout).trim()
      : null;
    return {
      ok: false,
      reason: 'broken_slot_non_hardlink',
      first_unique_file: uniqueFiles[0],
      first_unique_file_size: firstUniqueMeta?.size ?? null,
      first_unique_file_mtime_ms: firstUniqueMeta?.mtime_ms ?? null,
      first_unique_file_mtime_ns: firstUniqueMeta?.mtime_ns ?? null,
      broken_slot_repo_head: headOid,
      broken_slot_mtime_ms: slotDirMtimeMs,
      verified_at: new Date().toISOString(),
      message: `残缺槽位存在独有残留文件（未通过硬链接/同字节/可达 blob 核验），未删除任何文件：${uniqueReasons.join('；')}`,
      files: uniqueFiles,
    };
  }

  return {
    ok: true,
    slotDirMissing: false,
    verifier,
    filesToUnlink,
    dirsToRemove,
    existingBranchesToDelete,
    baselineRef: resolvedBaseline?.ref || '',
    verifiedCounts,
    broken_slot_mtime_ms: slotDirMtimeMs,
    verified_at: new Date().toISOString(),
    verified_file_count: filesToUnlink.length,
  };
}

// 残缺槽位安全清理：记录与目录仍在但 .git 已缺失时，用 rawFs/rawFsp 遍历并按内容核验每个残留文件：
// (a) 主仓同路径硬链接；(b) 与主仓同路径逐字节一致；(c) 主仓稳定引用可达提交中的 blob。
// 只要有任何文件不满足、文件状态读不出、original-fs 降级或分支仍有未并回提交，一律保持 retained 且不删任何文件。
export async function cleanupBrokenHardlinkSlot({
  repo, slotId = '', slotPath, convPath = null, convBranch = null, targetBranch = null, jobBranch = null, baseBranch = null,
  ownerStateDir = '', signal,
  _rawFs = rawFs, _rawFsp = rawFsp, _rawFsDegraded = rawFsDegraded, _logger = console, _gitRun = gitRun,
} = {}) {
  const baselineBranch = targetBranch || convBranch;
  const label = slotId ? `${slotId}（${slotPath}）` : String(slotPath || '');
  const warn = (msg) => (_logger?.warn ? _logger.warn(msg) : console.warn(msg));
  const retain = (reason, message, files = [], extra = {}) => {
    warn(`[codex-conductor] 残缺槽位 ${label} 保持 retained（${reason}）：${message}`);
    return { status: 'retained', reason, message, files: files.slice(0, 20), ...extra };
  };

  signal?.throwIfAborted();
  const verified = await verifyBrokenSlotContent({
    repo, slotPath, convBranch, targetBranch, jobBranch, baseBranch,
    _rawFs, _rawFsp, _rawFsDegraded, _gitRun,
  });
  signal?.throwIfAborted();
  if (verified.notBroken) return { status: 'not_broken' };
  if (!verified.ok) {
    return retain(verified.reason, verified.message, verified.files ?? [], {
      content_verified: false,
      ...(verified.first_unique_file ? { first_unique_file: verified.first_unique_file } : {}),
      ...(Number.isFinite(verified.first_unique_file_size) ? { first_unique_file_size: verified.first_unique_file_size } : {}),
      ...(Number.isFinite(verified.first_unique_file_mtime_ms) ? { first_unique_file_mtime_ms: verified.first_unique_file_mtime_ms } : {}),
      ...(verified.first_unique_file_mtime_ns ? { first_unique_file_mtime_ns: verified.first_unique_file_mtime_ns } : {}),
      ...(verified.broken_slot_repo_head ? { broken_slot_repo_head: verified.broken_slot_repo_head } : {}),
      ...(verified.verified_at ? { content_verified_at: verified.verified_at } : {}),
      ...(Number.isFinite(verified.broken_slot_mtime_ms) ? { broken_slot_mtime_ms: verified.broken_slot_mtime_ms } : {}),
    });
  }

  const { slotDirMissing, verifier, filesToUnlink, dirsToRemove, existingBranchesToDelete, baselineRef, verifiedCounts } = verified;
  const jobBranchExists = existingBranchesToDelete.length > 0;
  const deleteBaseline = baselineRef || baselineBranch;

  if (slotDirMissing) {
    const meta = await removeSingleWorktreeMetadata(repo, slotPath, { fsOps: _rawFs, fspOps: _rawFsp, runGit: _gitRun, signal }).catch((error) => ({
      removed: false,
      error: error?.message || String(error),
    }));
    signal?.throwIfAborted();
    if (meta.error) {
      return retain('broken_slot_remove_failed', `清理残缺槽位 git worktree 元数据失败：${meta.error}`, [], { content_verified: true });
    }
    let branchDeleted = false;
    if (jobBranchExists) {
      for (const b of existingBranchesToDelete) {
        if (await safeDeleteMergedJobBranch(repo, b, {
          baselineBranch: deleteBaseline,
          signal,
          convPath: (convPath && _rawFs.existsSync(convPath)) ? convPath : null,
          _gitRun,
          _rawFs,
        })) {
          branchDeleted = true;
        }
        signal?.throwIfAborted();
      }
    }
    return {
      status: 'cleaned',
      content_verified: true,
      removed_files: 0,
      removed_dirs: 0,
      metadata_removed: Boolean(meta.removed),
      branch_deleted: branchDeleted,
      verified_counts: verifiedCounts,
    };
  }

  const { rawRealFn, slotReal, verifyHardlinkFile, verifyUnchangedSlotFile } = verifier;

  // 第二阶段（全部通过内容核验后）：每个文件在 unlink 紧前重新核验身份/未变化、非 symlink/reparse point 与父目录 realpath，
  // 任一项不符立即中止整个槽位并保持 retained；若仅因 EBUSY/EPERM/EACCES 句柄被锁删不掉，跳过该文件继续删其余已核验文件。
  const lockedFiles = [];
  const lockedDirs = [];
  const lockedFileKeys = new Set();
  const lockedAncestorDirKeys = new Set();
  const slotPathKey = pathKey(slotPath);
  const relFromSlot = (absPath) => {
    const rel = cleanRel(path.relative(slotPath, absPath));
    return rel || cleanRel(path.basename(absPath));
  };
  const markLockedAncestors = (startDir) => {
    let cur = startDir;
    for (;;) {
      const k = pathKey(cur);
      lockedAncestorDirKeys.add(k);
      if (k === slotPathKey) break;
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  };
  let removedFilesCount = 0;
  let removedDirsCount = 0;

  for (const { rel, at, homePath, matchKind, dev, ino, size, mtimeNs, homeExpected } of filesToUnlink) {
    try {
      await retryFsBusy(async () => {
        signal?.throwIfAborted();
        const recheck = matchKind === 'hardlink'
          ? verifyHardlinkFile({ rel, at, homePath, expected: { dev, ino } })
          : verifyUnchangedSlotFile({
            rel,
            at,
            homePath,
            expected: { dev, ino, size, mtimeNs },
            expectedHome: matchKind === 'same_bytes' ? homeExpected : null,
          });
        if (!recheck.ok) {
          const abort = new Error(recheck.detail);
          abort.__toctouAbort = true;
          abort.__kind = recheck.kind;
          throw abort;
        }
        if (recheck.missing) return;
        await _rawFsp.unlink(at);
        signal?.throwIfAborted();
        removedFilesCount++;
      });
    } catch (error) {
      if (error?.__toctouAbort) {
        const reason = error.__kind === 'stat_failed' ? 'broken_slot_stat_failed' : 'broken_slot_non_hardlink';
        return retain(
          reason,
          `删除前实时复核未通过，已跳过该文件并保持槽位 retained：${error.message}`,
          [rel],
          { content_verified: false, ...(reason === 'broken_slot_non_hardlink' ? { first_unique_file: rel } : {}) },
        );
      }
      if (error?.code === 'ENOENT') continue;
      if (isLockedFsError(error)) {
        lockedFiles.push({ rel, at, code: error.code, message: error.message });
        lockedFileKeys.add(pathKey(at));
        markLockedAncestors(path.dirname(at));
        continue;
      }
      return retain(
        'broken_slot_remove_failed',
        `删除残缺槽位已核验文件 ${rel} 失败（${error?.code || error?.message || error}），保持保留。`,
        [rel],
        {
          content_verified: false,
          remove_error_code: error?.code || null,
        },
      );
    }
  }
  for (const dir of dirsToRemove) {
    try {
      let dirStat;
      try {
        dirStat = _rawFs.lstatSync(dir);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !within(rawRealFn(dir), slotReal)) {
        return retain(
          'broken_slot_non_hardlink',
          `删除空目录前实时复核未通过，保持槽位 retained：${dir}（删除前校验不是槽位内普通目录）`,
          [],
          { content_verified: false },
        );
      }
      if (lockedAncestorDirKeys.has(pathKey(dir))) {
        let names;
        try {
          names = _rawFs.readdirSync(dir);
        } catch (readErr) {
          if (readErr?.code === 'ENOENT') continue;
          return retain(
            'broken_slot_stat_failed',
            `复核含锁定文件目录 ${relFromSlot(dir)} 内容失败（${readErr?.code || readErr?.message || readErr}），保持保留。`,
            [],
            { content_verified: false },
          );
        }
        const unexpected = [...names]
          .sort()
          .map(name => path.join(dir, name))
          .filter(childAbs => {
            const k = pathKey(childAbs);
            return !lockedFileKeys.has(k) && !lockedAncestorDirKeys.has(k);
          })
          .map(relFromSlot);
        if (unexpected.length > 0) {
          return retain(
            'broken_slot_non_hardlink',
            `删除残缺槽位目录 ${relFromSlot(dir)} 期间发现未核验的新增条目（${unexpected.slice(0, 5).join('、')}），保持保留。`,
            unexpected,
            { content_verified: false, first_unique_file: unexpected[0] },
          );
        }
        continue;
      }
      await retryFsBusy(async () => {
        signal?.throwIfAborted();
        let curStat;
        try {
          curStat = _rawFs.lstatSync(dir);
        } catch (err) {
          if (err?.code === 'ENOENT') return;
          throw err;
        }
        if (curStat.isSymbolicLink() || !curStat.isDirectory() || !within(rawRealFn(dir), slotReal)) {
          const abort = new Error(`${dir}（删除前校验不是槽位内普通目录）`);
          abort.__toctouAbort = true;
          abort.__kind = 'non_hardlink';
          throw abort;
        }
        await _rawFsp.rmdir(dir);
        signal?.throwIfAborted();
        removedDirsCount++;
      });
    } catch (error) {
      if (error?.__toctouAbort) {
        return retain('broken_slot_non_hardlink', `删除空目录前实时复核未通过，保持槽位 retained：${error.message}`, [], { content_verified: false });
      }
      if (error?.code === 'ENOENT') continue;
      if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') {
        let newEntries = [];
        try {
          newEntries = [..._rawFs.readdirSync(dir)]
            .sort()
            .map(name => relFromSlot(path.join(dir, name)));
        } catch {}
        return retain(
          'broken_slot_non_hardlink',
          `删除残缺槽位空目录 ${dir} 时目录非空（${error.code}${newEntries.length ? `，发现未核验条目：${newEntries.slice(0, 5).join('、')}` : ''}），保持保留。`,
          newEntries,
          {
            content_verified: false,
            ...(newEntries[0] ? { first_unique_file: newEntries[0] } : {}),
            remove_error_code: error.code,
          },
        );
      }
      if (isLockedFsError(error)) {
        lockedDirs.push({ dir, rel: relFromSlot(dir), code: error.code, message: error.message });
        markLockedAncestors(dir);
        continue;
      }
      return retain(
        'broken_slot_remove_failed',
        `删除残缺槽位空目录 ${dir} 失败（${error?.code || error?.message || error}），保持保留。`,
        [],
        {
          content_verified: false,
          remove_error_code: error?.code || null,
        },
      );
    }
  }

  if (lockedFiles.length > 0 || lockedDirs.length > 0) {
    const firstLocked = lockedFiles[0] || lockedDirs[0];
    const lockedRels = lockedFiles.map(item => item.rel);
    return retain(
      'broken_slot_remove_failed',
      lockedFiles.length > 0
        ? `删除残缺槽位已核验文件 ${firstLocked.rel} 失败（${firstLocked.code || firstLocked.message}），其余已核验文件已清理，剩余 ${lockedFiles.length} 个锁定文件保持保留。`
        : `删除残缺槽位空目录 ${firstLocked.dir} 失败（${firstLocked.code || firstLocked.message}），保持保留。`,
      lockedRels,
      {
        content_verified: true,
        content_verified_at: new Date().toISOString(),
        broken_slot_mtime_ms: readSlotDirMtimeMs(slotPath, _rawFs),
        verified_file_count: lockedFiles.length,
        remove_error_code: firstLocked.code || null,
      },
    );
  }

  const meta = await removeSingleWorktreeMetadata(repo, slotPath, { fsOps: _rawFs, fspOps: _rawFsp, runGit: _gitRun, signal }).catch((error) => ({
    removed: false,
    error: error?.message || String(error),
  }));
  signal?.throwIfAborted();
  if (meta.error) {
    return retain('broken_slot_remove_failed', `清理残缺槽位 git worktree 元数据失败：${meta.error}`, [], {
      content_verified: true,
      content_verified_at: new Date().toISOString(),
      broken_slot_mtime_ms: readSlotDirMtimeMs(slotPath, _rawFs),
      verified_file_count: 0,
    });
  }

  let branchDeleted = false;
  if (jobBranchExists) {
    for (const b of existingBranchesToDelete) {
      if (await safeDeleteMergedJobBranch(repo, b, {
        baselineBranch: deleteBaseline,
        signal,
        convPath: (convPath && _rawFs.existsSync(convPath)) ? convPath : null,
        _gitRun,
        _rawFs,
      })) {
        branchDeleted = true;
      }
      signal?.throwIfAborted();
    }
  }

  removeSlotOwnerMarker(slotPath, _rawFs, ownerStateDir);
  return {
    status: 'cleaned',
    content_verified: true,
    removed_files: removedFilesCount,
    removed_dirs: removedDirsCount,
    metadata_removed: Boolean(meta.removed),
    branch_deleted: branchDeleted,
    verified_counts: verifiedCounts,
  };
}

// 槽位归属标记文件：存放在 _j/ 目录下与槽位同级（<parent>/.dcc-owner-<n>.json），
// 既不在槽位 .git 内、也不进入槽位工作区目录（不干扰 git status / git clean / 硬链接清理），
// 记录创建该槽位的实例状态目录（state_dir / state_dir_key），用于防止共享 worktree.repos 的多实例互相认领或回收槽位。
export function slotOwnerMarkerPath(slotPath) {
  if (!slotPath || typeof slotPath !== 'string') return '';
  const cleaned = resolveRealPath(slotPath);
  const name = path.basename(cleaned);
  const parent = path.dirname(cleaned);
  if (!/^\d+$/.test(name) || !parent) return '';
  return path.join(parent, `.dcc-owner-${name}.json`);
}

export function readSlotOwnerMarker(slotPath, fsOps = rawFs) {
  const file = slotOwnerMarkerPath(slotPath);
  if (!file) {
    return { status: 'missing', file: '', state_dir: '', state_dir_key: '', slot_id: null, updated_at: null, error: null };
  }
  let raw;
  try {
    raw = fsOps.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { status: 'missing', file, state_dir: '', state_dir_key: '', slot_id: null, updated_at: null, error: null };
    }
    return {
      status: 'corrupt',
      file,
      state_dir: '',
      state_dir_key: '',
      slot_id: null,
      updated_at: null,
      error: error?.code || error?.message || 'read_error',
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'corrupt', file, state_dir: '', state_dir_key: '', slot_id: null, updated_at: null, error: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'corrupt', file, state_dir: '', state_dir_key: '', slot_id: null, updated_at: null, error: 'invalid_shape' };
  }
  const stateDir = typeof parsed.state_dir === 'string' && parsed.state_dir.trim() ? parsed.state_dir.trim() : '';
  const stateDirKey = stateDir
    ? pathKey(resolveRealPath(stateDir, fsOps))
    : (typeof parsed.state_dir_key === 'string' && parsed.state_dir_key.trim() ? parsed.state_dir_key.trim().toLowerCase() : '');
  if (!stateDir || !stateDirKey) {
    return { status: 'corrupt', file, state_dir: stateDir, state_dir_key: stateDirKey, slot_id: null, updated_at: null, error: 'missing_state_dir' };
  }
  return {
    status: 'valid',
    file,
    state_dir: stateDir,
    state_dir_key: stateDirKey,
    slot_id: typeof parsed.slot_id === 'string' ? parsed.slot_id : `_j/${path.basename(resolveRealPath(slotPath, fsOps))}`,
    updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null,
    error: null,
  };
}

function isSlotDirCollisionError(_slotPath, stderr = '') {
  const text = String(stderr || '');
  if (/a branch named .* already exists/i.test(text)) return false;
  return /(?:already exists|is already registered|not an empty directory)/i.test(text);
}

// 冷建槽位独占预占归属标记（O_CREAT | O_EXCL / flag: 'wx'），避免多实例同时冷建选中同一编号及崩溃产生无标记孤儿槽。
export function reserveSlotOwnerMarker(slotPath, stateDir, slotId = null, fsOps = rawFs) {
  const file = slotOwnerMarkerPath(slotPath);
  if (!file || !stateDir || typeof stateDir !== 'string' || !stateDir.trim()) {
    return { ok: true, reserved: false, exists: false, file: '' };
  }
  const resolvedStateDir = resolveRealPath(stateDir.trim(), fsOps);
  const payload = {
    state_dir: resolvedStateDir,
    state_dir_key: pathKey(resolvedStateDir),
    slot_id: slotId || `_j/${path.basename(resolveRealPath(slotPath, fsOps))}`,
    updated_at: new Date().toISOString(),
  };
  try {
    fsOps.mkdirSync(path.dirname(file), { recursive: true });
    fsOps.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx' });
    return { ok: true, reserved: true, exists: false, file };
  } catch (error) {
    if (error?.code === 'EEXIST') {
      return { ok: false, reserved: false, exists: true, file, error };
    }
    return { ok: false, reserved: false, exists: false, file, error };
  }
}

export function writeSlotOwnerMarker(slotPath, stateDir, slotId = null, fsOps = rawFs) {
  const file = slotOwnerMarkerPath(slotPath);
  if (!file || !stateDir || typeof stateDir !== 'string' || !stateDir.trim()) return false;
  const resolvedStateDir = resolveRealPath(stateDir.trim(), fsOps);
  const payload = {
    state_dir: resolvedStateDir,
    state_dir_key: pathKey(resolvedStateDir),
    slot_id: slotId || `_j/${path.basename(resolveRealPath(slotPath, fsOps))}`,
    updated_at: new Date().toISOString(),
  };
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fsOps.mkdirSync(path.dirname(file), { recursive: true });
    fsOps.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n');
    fsOps.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  } finally {
    try { fsOps.rmSync(tmp, { force: true }); } catch {}
  }
}

export function removeSlotOwnerMarker(slotPath, fsOps = rawFs, expectedStateDir = '') {
  const file = slotOwnerMarkerPath(slotPath);
  if (!file) return false;
  if (typeof expectedStateDir === 'string' && expectedStateDir.trim()) {
    const marker = readSlotOwnerMarker(slotPath, fsOps);
    const expectedKey = pathKey(resolveRealPath(expectedStateDir.trim(), fsOps));
    if (marker.status === 'valid' && marker.state_dir_key !== expectedKey) return false;
    if (marker.status === 'corrupt') return false;
  }
  try {
    fsOps.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

// 判定槽位记录是否来自孤儿扫描认领（而非本实例正常建槽登记）：
// 1. 显式孤儿字段：registered_via === 'orphan'、owner 匹配 /^(?:v-)?orphan-/、或 retained_reason 以 'orphan:' 开头；
// 2. <= 0.9.256 孤儿扫描将他实例干净槽位回收到 idle 时写下的极简记录：缺少所有正常建槽来源字段
//    （session_owner / conv_path / last_job_id / job_id / worktree_job_id / cwd / base / commit 均为空）。
export function isOrphanRegisteredSlot(slot) {
  if (!slot || typeof slot !== 'object') return true;
  if (slot.registered_via === 'orphan') return true;
  if (typeof slot.owner === 'string' && /^(?:v-)?orphan-/.test(slot.owner)) return true;
  if (typeof slot.retained_reason === 'string' && slot.retained_reason.startsWith('orphan:')) return true;
  const hasNormalProvenance = Boolean(
    (typeof slot.session_owner === 'string' && slot.session_owner.trim()) ||
    (typeof slot.conv_path === 'string' && slot.conv_path.trim()) ||
    (typeof slot.last_job_id === 'string' && slot.last_job_id.trim()) ||
    (typeof slot.job_id === 'string' && slot.job_id.trim()) ||
    (typeof slot.worktree_job_id === 'string' && slot.worktree_job_id.trim()) ||
    (typeof slot.cwd === 'string' && slot.cwd.trim()) ||
    (typeof slot.base === 'string' && slot.base.trim()) ||
    (typeof slot.commit === 'string' && slot.commit.trim()),
  );
  return !hasNormalProvenance;
}

// 槽位物理操作统一白名单校验（复用、写/覆写标记、回收、收缩、物理删除、close remove 均须通过）：
// 仅当以下二选一成立时放行：
//   (a) 归属标记有效且 marker.state_dir_key === selfStateKey；
//   (b) 归属标记文件缺失（missing），且该槽位登记在本实例 job-worktrees.json 中且非孤儿扫描来源（首次复用时补写标记）。
// 标记损坏、指向其他实例、或无标记且未登记/孤儿来源一律拒绝，绝不碰磁盘、不覆写标记。
export function checkSlotOwnership({ slotPath, slot = null, stateDir = '', inRegistry = false, fsOps = rawFs } = {}) {
  const marker = readSlotOwnerMarker(slotPath, fsOps);
  const selfStateKey = (typeof stateDir === 'string' && stateDir.trim())
    ? pathKey(resolveRealPath(stateDir.trim(), fsOps))
    : '';

  if (marker.status === 'corrupt') {
    return { allowed: false, reason: 'corrupt_marker', needsBackfill: false, marker, selfStateKey };
  }
  if (marker.status === 'valid') {
    if (selfStateKey && marker.state_dir_key === selfStateKey) {
      return { allowed: true, reason: 'marker_match', needsBackfill: false, marker, selfStateKey };
    }
    return {
      allowed: false,
      reason: selfStateKey ? 'foreign_marker' : 'missing_self_state_dir',
      needsBackfill: false,
      marker,
      selfStateKey,
    };
  }
  // marker.status === 'missing'
  if (!selfStateKey) {
    // 无状态目录的低层单测直接调用 worktree.mjs 且磁盘无标记时保持兼容
    return {
      allowed: Boolean(inRegistry && slot),
      reason: inRegistry && slot ? 'unmanaged_no_state_dir' : 'missing_self_state_dir',
      needsBackfill: false,
      marker,
      selfStateKey,
    };
  }
  if (!inRegistry || !slot) {
    return { allowed: false, reason: 'unregistered_missing_marker', needsBackfill: false, marker, selfStateKey };
  }
  if (isOrphanRegisteredSlot(slot)) {
    return { allowed: false, reason: 'orphan_missing_marker', needsBackfill: false, marker, selfStateKey };
  }
  return { allowed: true, reason: 'legacy_registered', needsBackfill: true, marker, selfStateKey };
}

export function formatOwnershipBlock(own) {
  if (!own) return '归属校验未通过';
  if (own.reason === 'corrupt_marker') return `归属标记损坏（${own.marker?.error || 'corrupt'}）`;
  if (own.reason === 'foreign_marker') return `归属标记指向其他实例（${own.marker?.state_dir || own.marker?.state_dir_key}）`;
  if (own.reason === 'orphan_missing_marker') return '无归属标记且登记来自孤儿扫描';
  if (own.reason === 'unregistered_missing_marker') return '无归属标记且未在本实例 job-worktrees.json 登记';
  return `归属校验未通过（${own.reason || 'unknown'}）`;
}

// 扫描 git 已登记的 _j/* 槽位（用于热重载/崩溃后的孤儿恢复；经 resolveRealPath 兼容 Windows 8.3 短路径）。
export async function listRegisteredJobWorktrees(repo, root) {
  const parent = jobPoolParent(repo, root);
  const parentReal = resolveRealPath(parent);
  const res = await gitRun(repo, ['worktree', 'list', '--porcelain']);
  if (res.code) return [];
  const results = [];
  const pushIfJobSlot = (entry) => {
    if (!entry?.path) return;
    const curReal = resolveRealPath(entry.path);
    if (!within(curReal, parentReal) || pathKey(curReal) === pathKey(parentReal)) return;
    const rel = normalized(curReal).slice(normalized(parentReal).length).replace(/^\/+/, '');
    if (/^\d+$/.test(rel)) results.push({ ...entry, path: path.join(parent, rel), slot_id: `_j/${rel}` });
  };
  let current = null;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      pushIfJobSlot(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) current = { path: line.slice(9).trim(), head: '', branch: '' };
    else if (current && line.startsWith('HEAD ')) current.head = line.slice(5).trim();
    else if (current && line.startsWith('branch ')) current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
  }
  pushIfJobSlot(current);
  return results;
}

// ============================================================================
// 轻量目的分支（refs/heads/intent/<convTag>/<intentId>）：
// 不新建物理 worktree，复用 _j/<n> 槽位池；单 -> 目的分支使用 merge-tree + commit-tree + CAS update-ref；
// 目的分支 -> 主线强制执行提交级审计（auditIntentCommits）与越界删除拦截（findUnexpectedDeletions）。
// ============================================================================

const CONDUCTOR_MERGE_SUBJECT_RE = /^合并(?:任务|前置目的|对话 worktree|目的)\s+/;
const CONDUCTOR_JOB_MERGE_RE = /^合并任务\s+([A-Za-z0-9][A-Za-z0-9_.-]{1,80})/;
const PASSING_VERIFICATION = new Set(['verified', 'report_accepted', 'accepted_deviations']);

export function intentBranchName(convBranch, intentId) {
  const convTag = String(convBranch || '').replace(/^conv\//, '').trim();
  const cleanIntent = String(intentId || '').trim();
  if (!convTag || !cleanIntent) return '';
  return `intent/${convTag}/${cleanIntent}`;
}

export async function listIntentBranches(repo, convBranch) {
  const convTag = String(convBranch || '').replace(/^conv\//, '').trim();
  if (!repo || !convTag) return [];
  const prefix = `refs/heads/intent/${convTag}/`;
  const res = await gitRun(repo, ['for-each-ref', '--format=%(refname:short)', prefix]);
  if (res.code !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(branch => ({ branch, intentId: branch.slice(`intent/${convTag}/`.length) }))
    .filter(item => Boolean(item.intentId));
}

// 懒创建目的分支 refs/heads/intent/<convTag>/<intentId>（应在 withRepoLock(repo) 内调用）：
// - 无未并主线的 depends_on 时，从 baseBranch 当前提交拉出；
// - depends_on 了同对话未并主线的目的时，过滤掉已作废的依赖，再从有效前置目的分支拉出（多前置未并目的时用 merge-tree 合成基线）。
export async function ensureIntentBranch({ repo, convBranch, intentId, baseBranch, dependsOn = [], droppedIntents = [] }) {
  const branch = intentBranchName(convBranch, intentId);
  if (!branch) throw new Error(`无效的目的分支参数（convBranch=${convBranch}，intentId=${intentId}）`);
  const existing = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (existing.code === 0) {
    return { branch, created: false, head: existing.stdout.trim(), baseRef: branch };
  }
  if (existing.code !== 1) {
    throw new Error(`查询目的分支 ${branch} 失败：${existing.stderr || `退出码 ${existing.code}`}`);
  }

  const normIntentKey = (v) => String(v || '').trim().toUpperCase();
  const droppedSet = new Set(
    (droppedIntents instanceof Set ? [...droppedIntents] : (Array.isArray(droppedIntents) ? droppedIntents : []))
      .map(normIntentKey)
      .filter(Boolean),
  );

  const unmergedDeps = [];
  for (const rawDep of Array.isArray(dependsOn) ? dependsOn : []) {
    if (rawDep && typeof rawDep === 'object') {
      if (rawDep.lifecycle === 'dropped') continue;
    }
    const depId = typeof rawDep === 'object' && rawDep ? String(rawDep.id || '').trim() : String(rawDep || '').trim();
    if (!depId || droppedSet.has(normIntentKey(depId))) continue;
    const depBranch = intentBranchName(convBranch, depId);
    if (!depBranch) continue;
    const depRef = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${depBranch}`]);
    if (isGitTransportError(depRef) || (depRef.code !== 0 && depRef.code !== 1)) {
      throw new Error(`查询前置目的分支 ${depBranch} 失败：${depRef?.stderr || `退出码 ${depRef?.code}`}`);
    }
    if (depRef.code === 1) continue;
    const aheadRes = await gitRun(repo, ['rev-list', '--count', `${baseBranch}..refs/heads/${depBranch}`]);
    if (isGitTransportError(aheadRes) || aheadRes.code !== 0) {
      throw new Error(`计算前置目的分支 ${depBranch} 领先提交失败：${aheadRes?.stderr || `退出码 ${aheadRes?.code}`}`);
    }
    if ((Number(aheadRes.stdout.trim()) || 0) > 0) {
      unmergedDeps.push({ depId, depBranch, sha: depRef.stdout.trim() });
    }
  }

  let startSha;
  let baseRef;
  if (unmergedDeps.length === 0) {
    startSha = (await git(repo, ['rev-parse', '--verify', `refs/heads/${baseBranch}`])).trim();
    baseRef = baseBranch;
  } else if (unmergedDeps.length === 1) {
    startSha = unmergedDeps[0].sha;
    baseRef = unmergedDeps[0].depBranch;
  } else {
    startSha = unmergedDeps[0].sha;
    baseRef = unmergedDeps.map(d => d.depBranch).join('+');
    for (let i = 1; i < unmergedDeps.length; i++) {
      const { depId, depBranch, sha: depSha } = unmergedDeps[i];
      const depAnc = await gitRun(repo, ['merge-base', '--is-ancestor', depSha, startSha]);
      if (isGitTransportError(depAnc) || (depAnc.code !== 0 && depAnc.code !== 1)) {
        throw new Error(`检查前置目的分支 ${depBranch} 祖先关系失败：${depAnc?.stderr || `退出码 ${depAnc?.code}`}`);
      }
      if (depAnc.code === 0) continue;
      const startAnc = await gitRun(repo, ['merge-base', '--is-ancestor', startSha, depSha]);
      if (isGitTransportError(startAnc) || (startAnc.code !== 0 && startAnc.code !== 1)) {
        throw new Error(`检查前置目的分支 ${depBranch} 祖先关系失败：${startAnc?.stderr || `退出码 ${startAnc?.code}`}`);
      }
      if (startAnc.code === 0) {
        startSha = depSha;
        continue;
      }
      const trial = await gitRun(repo, ['-c', 'core.quotepath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', startSha, depSha]);
      if (trial.code === 1) {
        const files = trial.stdout.split('\n').slice(1).map(s => s.trim()).filter(Boolean);
        throw new Error(`目的 ${intentId} 依赖的未合并前置目的分支存在冲突（${depBranch}，冲突文件：${files.slice(0, 10).join('、') || '未知'}），请先合并前置目的。`);
      }
      if (trial.code !== 0) {
        throw new Error(`合并前置目的分支 ${depBranch} 失败：${trial.stderr || `退出码 ${trial.code}`}`);
      }
      const tree = trial.stdout.split('\n')[0].trim();
      startSha = (await git(repo, [
        ...await identity(repo),
        'commit-tree', tree, '-p', startSha, '-p', depSha,
        '-m', `合并前置目的 ${depId}（${depBranch} -> ${branch}）`,
      ])).trim();
    }
  }

  const zeroOid = '0'.repeat(startSha.length);
  const created = await retryOnBusy(() => gitRun(repo, ['update-ref', `refs/heads/${branch}`, startSha, zeroOid]));
  if (created.code !== 0) {
    // 并发创建兜底：若已被并行建出则直接读取最新 SHA。
    const recheck = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (recheck.code === 0) {
      return { branch, created: false, head: recheck.stdout.trim(), baseRef: branch };
    }
    throw new Error(`创建目的分支 ${branch} 失败：${created.stderr || `退出码 ${created.code}`}`);
  }
  return { branch, created: true, head: startSha, baseRef };
}

// 将单分支 job/<tag>/<id> 并回目的分支 intent/<tag>/<intentId>（必须在 withRepoLock(repo) 内串行执行；不检出目的分支）。
// 使用 merge-tree --write-tree + commit-tree + 带旧值校验的 git update-ref；冲突时将现场留在任务槽位 jobPath。
export async function mergeJobToIntent({
  repo, intentBranch, baseBranch = null, convPath = null, jobPath, jobBranch, jobId, jobBase,
  sourceCommit = null, plannerBase = null,
  expectedCommit = undefined, requireExpectedCommit = false,
  jobLinks = [], scope = [], cwd = undefined, preservedUntracked = [], copyPaths, copyBaselines,
  signal,
}) {
  const intentRef = toFullHeadRef(intentBranch);
  if (!intentBranch || !intentRef) {
    return { status: 'merge_error', message: `目的分支 ${intentBranch || '（空）'} 不存在` };
  }
  const intentCheck = await verifyRefExistsStrict(repo, intentRef);
  if (!intentCheck.ok) {
    return { status: 'merge_error', message: `无法核验目的分支 ${intentBranch}：${intentCheck.error}` };
  }
  if (!intentCheck.exists) {
    if (plannerBase) return { status: 'merge_error', message: '补交目的分支已删除。' };
    if (!intentBranch.startsWith('intent/')) {
      return { status: 'merge_error', message: `目的分支 ${intentBranch} 不存在` };
    }
    const mainRes = await resolveMainBranchRef(repo, baseBranch);
    if (!mainRes.ok || !mainRes.ref) {
      return { status: 'merge_error', message: `目的分支 ${intentBranch} 不存在，且无法解析主线分支重建：${mainRes.error || '未找到主线分支'}` };
    }
    if (jobBase) {
      const mergedBase = await gitRun(repo, ['merge-base', '--is-ancestor', jobBase, mainRes.ref]);
      if (isGitTransportError(mergedBase) || (mergedBase.code !== 0 && mergedBase.code !== 1)) {
        return { status: 'merge_error', message: `目的分支 ${intentBranch} 不存在，且无法核验起始基线与主线关系：${mergedBase?.stderr || `退出码 ${mergedBase?.code}`}` };
      }
      if (mergedBase.code !== 0) {
        return { status: 'merge_error', message: `目的分支 ${intentBranch} 不存在，且起始基线 ${String(jobBase).slice(0, 8)} 尚未并入主线 ${mainRes.ref}，拒绝静默重建。` };
      }
    }
    const mainSha = (await git(repo, ['rev-parse', '--verify', mainRes.ref])).trim();
    const zeroOid = '0'.repeat(mainSha.length);
    const rebuilt = await retryOnBusy(() => gitRun(repo, ['update-ref', intentRef, mainSha, zeroOid]));
    if (rebuilt.code !== 0) {
      const recheck = await verifyRefExistsStrict(repo, intentRef);
      if (!recheck.ok || !recheck.exists) {
        return { status: 'merge_error', message: `目的分支 ${intentBranch} 已删除，从主线重建失败：${rebuilt.stderr || `退出码 ${rebuilt.code}`}` };
      }
    }
  }
  const jobRef = jobBranch && await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${jobBranch}`]);
  if (!jobRef || jobRef.code !== 0) {
    return { status: 'merge_error', message: `任务分支 ${jobBranch || '（空）'} 不存在` };
  }
  const jobTip = jobRef.stdout.trim();
  const intentHead = (await git(repo, ['rev-parse', '--verify', intentRef])).trim();
  if (plannerBase && intentHead !== plannerBase && intentHead !== expectedCommit) {
    return { status: 'merge_error', message: '补交目的基线已变化。' };
  }
  if (jobPath && rawExistsSync(jobPath)) {
    const prunedJob = await pruneStaleJunctions(repo, jobPath, jobLinks, {
      targetRefs: [jobTip, intentHead, 'HEAD', 'WORKTREE_HEAD'],
      checkMainRepo: true,
      cacheMs: 0,
    });
    if (!prunedJob.ok) {
      return { status: 'blocked', reason: 'junction_restore_failed', files: prunedJob.failedPaths ?? [], count: (prunedJob.failedPaths ?? []).length, message: prunedJob.restoreError };
    }
    if (await hasGitMarker(jobPath, 'MERGE_HEAD')) {
      const unmerged = entries((await gitRun(jobPath, ['diff', '--name-only', '-z', '--diff-filter=U'])).stdout);
      return { status: 'conflict', pending: true, files: unmerged.slice(0, 20), count: unmerged.length };
    }
    const jobDirty = await pendingJobFiles(await git(jobPath, ['status', '--porcelain', '-z', '--untracked-files=all']),
      repo, jobPath, { preservedUntracked, copyPaths, copyBaselines });
    if (jobDirty.length) {
      return { status: 'blocked', reason: 'job_dirty', files: jobDirty.slice(0, 10).map(e => e.slice(3)), count: jobDirty.length };
    }
  }

  // 入口校验：jobBase 必须是 jobTip 的祖先，防止执行端在槽位里 git reset --hard / --amend 改写历史丢弃已有提交。
  if (jobBase) {
    const baseAnc = await gitRun(repo, ['merge-base', '--is-ancestor', jobBase, jobTip]);
    if (isGitTransportError(baseAnc) || (baseAnc.code !== 0 && baseAnc.code !== 1)) {
      return {
        status: 'merge_error',
        message: `无法核验任务分支 ${jobBranch} 与起始基线 ${String(jobBase).slice(0, 8)} 的祖先关系：${baseAnc?.stderr || `退出码 ${baseAnc?.code}`}`,
      };
    }
    if (baseAnc.code !== 0) {
      return {
        status: 'merge_error',
        reason: 'history_rewritten',
        message: `任务分支 ${jobBranch}（${jobTip.slice(0, 8)}）不包含起始基线 ${String(jobBase).slice(0, 8)}（疑似被 reset/amend 改写历史），已拒绝并入 ${intentBranch} 并保留槽位。`,
      };
    }
  }

  const aheadRes = await gitRun(repo, ['rev-list', '--count', `${intentHead}..${jobTip}`]);
  if (aheadRes.code) return { status: 'merge_error', message: `无法计算领先提交：${aheadRes.stderr}` };
  const ahead = Number(aheadRes.stdout.trim()) || 0;

  // 可信提交一致性校验：并入前要求 jobTip 严格等于 runner 回报的 worktree_commit，不一致或缺失一律拒绝并入并保留槽位。
  if (requireExpectedCommit || expectedCommit !== undefined) {
    const expected = typeof expectedCommit === 'string' ? expectedCommit.trim() : '';
    if ((ahead || expected) && jobTip !== expected) {
      return {
        status: 'merge_error',
        reason: 'commit_mismatch',
        message: expected
          ? `任务分支 ${jobBranch} 当前提交 ${jobTip.slice(0, 8)} 与 runner 回报的 worktree_commit（${expected.slice(0, 8)}）不一致，已拒绝并入 ${intentBranch} 并保留槽位。`
          : `任务分支 ${jobBranch} 领先提交 ${jobTip.slice(0, 8)} 缺少 runner 回报的 worktree_commit，已拒绝并入 ${intentBranch} 并保留槽位。`,
      };
    }
  }

  if (!ahead) return { status: 'nothing', job_tip: jobTip };
  let validBaseRef = null;
  if (typeof baseBranch === 'string' && baseBranch.trim()) {
    const brChk = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${baseBranch.trim()}`]);
    if (brChk.code === 0 && brChk.stdout.trim()) validBaseRef = brChk.stdout.trim();
  }
  let validSourceCommit = null;
  if (typeof sourceCommit === 'string' && HEX_OID_RE.test(sourceCommit.trim())) {
    const scChk = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `${sourceCommit.trim()}^{commit}`]);
    if (scChk.code === 0 && scChk.stdout.trim() === sourceCommit.trim().toLowerCase()) {
      const scSha = scChk.stdout.trim();
      const scAnc = await gitRun(repo, ['merge-base', '--is-ancestor', scSha, jobTip]);
      if (scAnc.code === 0) validSourceCommit = scSha;
    }
  }
  const trustedMergeRefs = [validBaseRef, validSourceCommit].filter(Boolean);
  const notRefs = [intentHead, ...(jobBase ? [jobBase] : []), ...trustedMergeRefs];
  const mergedListRes = await gitRun(repo, ['rev-list', jobTip, '--not', ...notRefs]);
  if (mergedListRes.code !== 0) {
    return { status: 'merge_error', message: `无法列出待并入提交：${mergedListRes.stderr || `退出码 ${mergedListRes.code}`}` };
  }
  const mergedCommits = mergedListRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  let sourceMergedCommits = [];
  if (validSourceCommit) {
    const srcNot = [intentHead, ...(validBaseRef ? [validBaseRef] : [])];
    const srcListRes = await gitRun(repo, ['rev-list', validSourceCommit, '--not', ...srcNot]);
    if (srcListRes.code === 0) {
      sourceMergedCommits = srcListRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    }
  }

  const unexpectedDeletions = await findUnexpectedDeletions(repo, intentHead, jobTip, {
    worktreePath: jobPath,
    convPath: convPath || jobPath,
    cwd: cwd || jobPath,
    scope,
    excludeRefs: trustedMergeRefs,
  });
  if (unexpectedDeletions.length) {
    return {
      status: 'blocked',
      reason: 'unexpected_deletions',
      files: unexpectedDeletions.slice(0, 50),
      count: unexpectedDeletions.length,
    };
  }

  const additions = await checkJobAdditions(repo, intentHead, jobTip, { scope, jobPath, convPath, cwd, trustedMergeRefs });
  if (additions) return additions;

  // 严格快进条件：必须实测 intentHead 是 jobTip 的祖先，绝不使用 intentHead === jobBase 短路。
  const ancRes = await gitRun(repo, ['merge-base', '--is-ancestor', intentHead, jobTip]);
  if (isGitTransportError(ancRes) || (ancRes.code !== 0 && ancRes.code !== 1)) {
    return { status: 'merge_error', message: `无法核验目的分支与任务分支祖先关系：${ancRes?.stderr || `退出码 ${ancRes?.code}`}` };
  }
  const isAncestor = ancRes.code === 0;

  // 实例卸载后，已经开始的并回停在动目的分支和任务槽位之前，由新实例重做。
  signal?.throwIfAborted();
  if (isAncestor) {
    const opts = plannerBase ? ['-c', 'core.hooksPath=/dev/null'] : [];
    const upd = await retryOnBusy(() => gitRun(repo, [...opts, 'update-ref', `refs/heads/${intentBranch}`, jobTip, intentHead]), signal);
    if (upd.code !== 0) {
      return { status: 'blocked', reason: 'ref_update_failed', message: upd.stderr || upd.stdout.trim() };
    }
    return {
      status: 'merged', fast_forward: true, commit: jobTip, commits: ahead,
      merged_commits: mergedCommits, source_merged_commits: sourceMergedCommits, job_tip: jobTip,
    };
  }

  const trial = await gitRun(repo, ['-c', 'core.quotepath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', intentHead, jobTip]);
  if (trial.code === 1) {
    const files = trial.stdout.split('\n').slice(1).map(s => s.trim()).filter(Boolean);
    if (jobPath && rawExistsSync(jobPath)) {
      signal?.throwIfAborted();
      const started = await retryOnBusy(async () => gitRun(jobPath, [...await identity(repo), 'merge', '--no-overwrite-ignore', '--no-ff', '--no-commit', intentHead]));
      if (started.code && !(await hasGitMarker(jobPath, 'MERGE_HEAD'))) {
        return {
          status: 'merge_error',
          files: files.slice(0, 20),
          count: files.length,
          message: `冲突没能落入任务 worktree：${started.stderr || started.stdout.trim()}`,
        };
      }
    }
    return { status: 'conflict', files: files.slice(0, 20), count: files.length, merge_head: intentHead };
  }
  if (trial.code) return { status: 'merge_error', message: `试合并失败：${trial.stderr || `退出码 ${trial.code}`}` };

  const tree = trial.stdout.split('\n')[0].trim();
  const commit = (await git(repo, [
    ...await identity(repo),
    'commit-tree', tree, '-p', intentHead, '-p', jobTip,
    '-m', `合并任务 ${jobId || jobBranch}（${jobBranch} -> ${intentBranch}）`,
  ])).trim();
  signal?.throwIfAborted();
  const upd = await retryOnBusy(() => gitRun(repo, ['update-ref', `refs/heads/${intentBranch}`, commit, intentHead]), signal);
  if (upd.code !== 0) {
    return { status: 'blocked', reason: 'ref_update_failed', commit, message: upd.stderr || upd.stdout.trim() };
  }
  return {
    status: 'merged', fast_forward: false, commit, commits: ahead,
    merged_commits: mergedCommits, source_merged_commits: sourceMergedCommits, job_tip: jobTip,
  };
}

// 提交级硬闸审计（fail-closed）：
// 对 baseRef..tipRef 的每一个提交检查可信归属、目的归属与核验状态：
// - 非 conductor 合并提交：严禁信任提交说明，一律按 SHA 查 conductor 持久化的 commitAttribution 记录，要求：
//   (1) 在可信归属记录中查到 job_id 且找得到对应任务；
//   (2) 对应写单 status=completed 且 verification_status ∈ {verified, accepted_deviations}；
//   (3) 若传入 allowedIntents（本目的 + 未作废的传递依赖），要求该单当前归属目的及记录目的均在允许集合内；
//   提交说明里的 job_id 仅作展示参考，不参与归属判定。
// - conductor 自己生成的合并提交：校验 2 个父提交均在审计范围内或已是 baseRef 祖先，校验树与 merge-tree(p1,p2) 一致防私夹改动，
//   且若带“合并任务 <jobId>”则同时校验该任务已通过核验且当前目的在允许集合内。
export async function auditIntentCommits(repo, baseRef, tipRef, {
  jobsById = null,
  commitAttribution = null,
  allowedIntents = null,
  jobToIntent = null,
} = {}) {
  const lookupJob = (id) => {
    if (!id || !jobsById) return null;
    return jobsById instanceof Map ? (jobsById.get(id) ?? null) : (jobsById[id] ?? null);
  };
  const lookupAttribution = (sha) => {
    if (!sha || !commitAttribution) return null;
    return commitAttribution instanceof Map ? (commitAttribution.get(sha) ?? null) : (commitAttribution[sha] ?? null);
  };
  const normIntent = (v) => (typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : null);
  const allowedSet = allowedIntents == null
    ? null
    : new Set((allowedIntents instanceof Set ? [...allowedIntents] : (Array.isArray(allowedIntents) ? allowedIntents : []))
      .map(normIntent)
      .filter(Boolean));
  const lookupJobIntent = (jobId, job, attr) => {
    if (jobToIntent && jobId) {
      const mapped = jobToIntent instanceof Map ? jobToIntent.get(jobId) : jobToIntent[jobId];
      if (mapped) return normIntent(mapped);
    }
    if (job?.intent_id) return normIntent(job.intent_id);
    if (attr?.intent_id) return normIntent(attr.intent_id);
    return null;
  };
  const logRes = await gitRun(repo, ['log', '-z', '--format=%H%x1f%P%x1f%s', `${baseRef}..${tipRef}`]);
  if (logRes.code !== 0) {
    return {
      ok: false,
      reason: 'audit_git_error',
      unverified: [],
      unattributed: [],
      message: `无法列出待并入提交（${baseRef}..${tipRef}）：${logRes.stderr || `退出码 ${logRes.code}`}`,
    };
  }
  const commits = [];
  for (const raw of entries(logRes.stdout)) {
    const parts = raw.split('\x1f');
    const sha = (parts[0] || '').trim();
    if (!sha) continue;
    const parents = (parts[1] || '').trim().split(/\s+/).filter(Boolean);
    const subject = (parts.slice(2).join('\x1f') || '').trim();
    commits.push({ sha, parents, subject });
  }
  if (!commits.length) {
    return { ok: true, checked: 0, unverified: [], unattributed: [] };
  }

  const inRangeSet = new Set(commits.map(c => c.sha));
  const ancCache = new Map();
  const isBaseAncestor = async (sha) => {
    if (ancCache.has(sha)) return ancCache.get(sha);
    const res = await gitRun(repo, ['merge-base', '--is-ancestor', sha, baseRef]);
    const ok = res.code === 0;
    ancCache.set(sha, ok);
    return ok;
  };
  const isJobPassing = (job) => Boolean(
    job &&
    job.write !== false &&
    (!job.status || job.status === 'completed' || job.direct_delivered === true) &&
    PASSING_VERIFICATION.has(job.verification_status),
  );

  const isSupersededByPassingAutoResolve = async (sha, parents, job, { isConductorJobMerge = false } = {}) => {
    if (!(job?.auto_resolve === true && job.verification_status === 'needs_changes' && typeof job.superseded_by === 'string' && job.superseded_by)) {
      return false;
    }
    if (!Array.isArray(parents) || !parents.length) return false;
    const supJob = lookupJob(job.superseded_by);
    const supCommit = typeof supJob?.worktree_commit === 'string' && supJob.worktree_commit.trim()
      ? supJob.worktree_commit.trim()
      : (typeof job.superseded_by_commit === 'string' ? job.superseded_by_commit.trim() : '');
    const supVerifiedBase = typeof supJob?.verification_base === 'string' && supJob.verification_base.trim()
      ? supJob.verification_base.trim()
      : (typeof supJob?.worktree_base === 'string' && supJob.worktree_base.trim()
        ? supJob.worktree_base.trim()
        : (typeof job.superseded_by_verification_base === 'string' ? job.superseded_by_verification_base.trim() : ''));
    const supIntentOk = allowedSet === null || (supJob && allowedSet.has(lookupJobIntent(job.superseded_by, supJob, null)));
    if (!(supJob && supJob.auto_resolve === true && isJobPassing(supJob) && supIntentOk && supCommit && supVerifiedBase)) {
      return false;
    }
    const [ancSup, baseAncSup] = await Promise.all([
      gitRun(repo, ['merge-base', '--is-ancestor', sha, supCommit]),
      gitRun(repo, ['merge-base', '--is-ancestor', supVerifiedBase, supCommit]),
    ]);
    if (ancSup.code !== 0 || baseAncSup.code !== 0) return false;
    // 替代单的已核验基线必须不晚于被替代提交的父提交，确保被替代提交的改动确实落入替代单的核验范围内。
    const parentsToCover = isConductorJobMerge ? parents : [parents[0]];
    for (const p of parentsToCover) {
      const pRes = await gitRun(repo, ['merge-base', '--is-ancestor', supVerifiedBase, p]);
      if (pRes.code !== 0) return false;
    }
    return true;
  };

  const unverified = [];
  const unattributed = [];

  for (const { sha, parents, subject } of commits) {
    if (parents.length === 2 && CONDUCTOR_MERGE_SUBJECT_RE.test(subject)) {
      let parentsOk = true;
      for (const p of parents) {
        if (!inRangeSet.has(p) && !(await isBaseAncestor(p))) {
          parentsOk = false;
          break;
        }
      }
      if (!parentsOk) {
        unattributed.push({ sha, subject, job_id: null, detail: '合并提交父来源无法核实' });
        continue;
      }
      // 校验 conductor 合并提交的树严格等于两父提交的纯 merge-tree 结果，防止借合并标题私夹未归属改动。
      const [mtRes, treeRes] = await Promise.all([
        gitRun(repo, ['merge-tree', '--write-tree', '--no-messages', parents[0], parents[1]]),
        gitRun(repo, ['rev-parse', '--verify', `${sha}^{tree}`]),
      ]);
      const expectedTree = mtRes.code === 0 ? mtRes.stdout.split('\n')[0].trim() : '';
      const actualTree = treeRes.code === 0 ? treeRes.stdout.trim() : '';
      if (!expectedTree || !actualTree || expectedTree !== actualTree) {
        unattributed.push({ sha, subject, job_id: null, detail: '合并提交树内容与两侧纯合并结果不一致' });
        continue;
      }
      const jobMergeMatch = CONDUCTOR_JOB_MERGE_RE.exec(subject);
      if (jobMergeMatch) {
        const mergedJobId = jobMergeMatch[1];
        const job = lookupJob(mergedJobId);
        if (!job) {
          unattributed.push({ sha, subject, job_id: mergedJobId });
        } else {
          if (allowedSet !== null) {
            const curIntent = lookupJobIntent(mergedJobId, job, null);
            if (!curIntent || !allowedSet.has(curIntent)) {
              unattributed.push({
                sha,
                subject,
                job_id: mergedJobId,
                intent_id: curIntent,
                detail: `合并任务 ${mergedJobId} 归属目的 ${curIntent || '（未知）'} 不在允许集合（${[...allowedSet].join('、') || '无'}）内或已作废`,
              });
              continue;
            }
          }
          if (!isJobPassing(job)) {
            const superseded = await isSupersededByPassingAutoResolve(sha, parents, job, { isConductorJobMerge: true });
            if (!superseded) {
              unverified.push({
                sha,
                subject,
                job_id: mergedJobId,
                verification_status: job.verification_status || 'unreviewed',
                status: job.status || 'unknown',
              });
            }
          }
        }
      }
      continue;
    }

    const attr = lookupAttribution(sha);
    const jobId = typeof attr?.job_id === 'string' && attr.job_id.trim() ? attr.job_id.trim() : null;
    const displaySubjectJobId = extractCommitJobId(subject);
    if (!attr || !jobId) {
      unattributed.push({
        sha,
        subject,
        job_id: null,
        detail: displaySubjectJobId
          ? `提交不在 conductor 可信归属记录中（提交说明标注 ${displaySubjectJobId} 不可信）`
          : `提交不在 conductor 可信归属记录中（${subject.slice(0, 40)}）`,
      });
      continue;
    }
    const job = lookupJob(jobId);
    if (!job) {
      unattributed.push({ sha, subject, job_id: jobId, detail: `找不到任务 ${jobId}` });
      continue;
    }
    if (allowedSet !== null) {
      const currentIntent = lookupJobIntent(jobId, job, attr);
      const recordedIntent = normIntent(attr.intent_id);
      if (!currentIntent || !allowedSet.has(currentIntent)) {
        unattributed.push({
          sha,
          subject,
          job_id: jobId,
          intent_id: currentIntent,
          detail: `任务 ${jobId} 当前归属目的 ${currentIntent || '（未知）'} 不在允许集合（${[...allowedSet].join('、') || '无'}）内或已作废`,
        });
        continue;
      }
      if (recordedIntent && !allowedSet.has(recordedIntent)) {
        unattributed.push({
          sha,
          subject,
          job_id: jobId,
          intent_id: recordedIntent,
          detail: `提交记录归属目的 ${recordedIntent} 不在允许集合（${[...allowedSet].join('、') || '无'}）内或已作废`,
        });
        continue;
      }
    }
    if (!isJobPassing(job)) {
      const supersededByPassingAutoResolve = await isSupersededByPassingAutoResolve(sha, parents, job);
      if (!supersededByPassingAutoResolve) {
        unverified.push({
          sha,
          subject,
          job_id: jobId,
          verification_status: job.verification_status || 'unreviewed',
          status: job.status || 'unknown',
        });
      }
    }
  }

  if (!unverified.length && !unattributed.length) {
    return { ok: true, checked: commits.length, unverified: [], unattributed: [] };
  }

  const reason = unverified.length && !unattributed.length
    ? 'unverified_commits'
    : (!unverified.length && unattributed.length ? 'unattributed_commits' : 'audit_failed');
  const parts = [];
  if (unverified.length) {
    const desc = unverified.slice(0, 5).map(u => `${u.sha.slice(0, 8)}（${u.job_id}：${u.verification_status}）`).join('、');
    parts.push(`存在 ${unverified.length} 个未核验通过的提交：${desc}${unverified.length > 5 ? ' 等' : ''}`);
  }
  if (unattributed.length) {
    const desc = unattributed.slice(0, 5).map(u => `${u.sha.slice(0, 8)}（${u.detail || (u.job_id ? `找不到任务 ${u.job_id}` : `无归属记录：${u.subject.slice(0, 40)}`)}）`).join('、');
    parts.push(`存在 ${unattributed.length} 个归属异常或不被允许的提交：${desc}${unattributed.length > 5 ? ' 等' : ''}`);
  }
  return {
    ok: false,
    reason,
    unverified,
    unattributed,
    message: `提交审计未通过，已拒绝并入主线：${parts.join('；')}。`,
  };
}

// 将目的分支 intent/<tag>/<intentId> 合并回主线 baseBranch（必须在 withRepoLock(repo) 内调用）：
// 1. 强制执行提交级审计（auditIntentCommits）与越界删除检查（findUnexpectedDeletions）；
// 2. 沿用 mergeWorktree 主仓安全检查（目标分支已检出、暂存区空、无脏文件重叠）；
// 3. merge-tree 无冲突则 commit-tree + 主仓 merge --ff-only，成功后 git branch -d 删除已完全并入的目的分支。
export async function mergeIntentToMain({
  repo, intentBranch, baseBranch, intentId = '', convPath = null,
  jobsById = null, commitAttribution = null, allowedIntents = null, jobToIntent = null,
  deleteBranch = true,
}) {
  if (!repo || !intentBranch || !baseBranch) {
    return { status: 'error', message: '缺少仓库、目的分支或目标主线参数' };
  }
  const refCheck = await gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${intentBranch}`]);
  if (!isGitTransportError(refCheck) && refCheck.code === 1 && !refCheck.stdout && !refCheck.stderr) return { status: 'nothing' };
  if (isGitTransportError(refCheck) || refCheck.code !== 0) {
    return { status: 'error', message: `无法检查目的分支 ${intentBranch}：${refCheck?.stderr || `退出码 ${refCheck?.code}`}` };
  }

  const current = (await gitRun(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (current !== baseBranch) {
    return { status: 'blocked', reason: 'target_not_checked_out', current: current || '（分离 HEAD）', target: baseBranch };
  }

  const aheadRes = await gitRun(repo, ['rev-list', '--count', `${baseBranch}..refs/heads/${intentBranch}`]);
  if (aheadRes.code !== 0) {
    return { status: 'error', message: `无法计算目的分支领先提交：${aheadRes.stderr || `退出码 ${aheadRes.code}`}` };
  }
  const ahead = Number(aheadRes.stdout.trim()) || 0;
  if (!ahead) {
    const del = deleteBranch ? await gitRun(repo, ['branch', '-d', intentBranch]) : { code: 1 };
    return { status: 'nothing', branch_deleted: deleteBranch && del.code === 0 };
  }

  const head = (await git(repo, ['rev-parse', '--verify', `refs/heads/${baseBranch}`])).trim();
  const tip = (await git(repo, ['rev-parse', '--verify', `refs/heads/${intentBranch}`])).trim();

  // 硬闸 1：提交级血缘与核验审计
  const audit = await auditIntentCommits(repo, head, tip, {
    jobsById,
    commitAttribution,
    allowedIntents,
    jobToIntent,
  });
  if (!audit.ok) {
    return {
      status: 'blocked',
      reason: audit.reason,
      message: audit.message,
      unverified: audit.unverified ?? [],
      unattributed: audit.unattributed ?? [],
      files: [],
      count: (audit.unverified?.length ?? 0) + (audit.unattributed?.length ?? 0),
    };
  }

  // 硬闸 2：越界删除检查
  const unexpectedDeletions = await findUnexpectedDeletions(repo, head, tip, {
    worktreePath: convPath || repo,
    convPath: convPath || repo,
    cwd: convPath || repo,
    jobsById,
    commitAttribution,
  });
  if (unexpectedDeletions.length) {
    return {
      status: 'blocked',
      reason: 'unexpected_deletions',
      files: unexpectedDeletions.slice(0, 50),
      count: unexpectedDeletions.length,
    };
  }

  // 试合并：不动任何工作区；冲突时主仓保持原样，不自动解冲突。
  const trial = await gitRun(repo, ['-c', 'core.quotepath=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', head, tip]);
  if (trial.code === 1) {
    const files = trial.stdout.split('\n').slice(1).map(s => s.trim()).filter(Boolean);
    return { status: 'conflict', files: files.slice(0, 20), count: files.length };
  }
  if (trial.code) {
    return { status: 'error', message: `试合并失败：${trial.stderr || `退出码 ${trial.code}`}` };
  }

  // 主仓工作区安全检查（与 mergeWorktree 一致：不覆盖用户暂存区或未提交的重叠文件）
  if ((await gitRun(repo, ['diff', '--cached', '--quiet'])).code) {
    return { status: 'blocked', reason: 'staged_changes' };
  }
  const base = (await git(repo, ['merge-base', head, tip])).trim();
  const incoming = new Set(entries(await git(repo, ['diff', '--name-only', '-z', base, tip])));
  const local = entries(await git(repo, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], { timeout: 600_000 }))
    .map(e => e.slice(3)).filter(p => incoming.has(p));
  if (local.length) {
    return { status: 'blocked', reason: 'checkout_dirty_overlap', files: local.slice(0, 10), count: local.length };
  }

  const tree = trial.stdout.split('\n')[0].trim();
  const label = intentId ? `${intentId}（${intentBranch}，${ahead} 个提交）` : `${intentBranch}（${ahead} 个提交）`;
  const commit = (await git(repo, [
    ...await identity(repo),
    'commit-tree', tree, '-p', head, '-p', tip,
    '-m', `合并目的 ${label}`,
  ])).trim();
  const failure = await advanceMain(repo, baseBranch, head, commit);
  if (failure) return failure;
  const del = deleteBranch ? await gitRun(repo, ['branch', '-d', intentBranch]) : { code: 1 };
  return { status: 'merged', commit, before_head: head, commits: ahead, branch_deleted: deleteBranch && del.code === 0 };
}

// ============================================================================
// Windows 计划任务指向临时工作区检测（仅 win32，定期 + 写入单结案后低频异步巡检）
// ============================================================================
export const PERSIST_SCAN_INTERVAL_MS = 10 * 60_000;
export const PERSIST_SCAN_TIMEOUT_MS = 10_000;

const SCHEDULED_TASKS_PS_SCRIPT =
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ' +
  '@(Get-ScheduledTask -ErrorAction SilentlyContinue | ForEach-Object { ' +
  '$t=$_; foreach ($a in @($t.Actions)) { ' +
  'if ($a.Execute -or $a.Arguments -or $a.WorkingDirectory) { ' +
  '[pscustomobject]@{ TaskName=$t.TaskName; TaskPath=$t.TaskPath; Execute=$a.Execute; Arguments=$a.Arguments; WorkingDirectory=$a.WorkingDirectory } ' +
  '} } }) | ConvertTo-Json -Compress -Depth 3';

const PERSIST_ROOT_KIND_RANK = {
  session_worktree: 5,
  job_slot: 4,
  job_slot_root: 3,
  worktree_repo_root: 2,
  worktree_root: 1,
};

export function formatPersistIntoWorktreeMessage(taskName, matchedPath) {
  return `计划任务 ${taskName} 的命令指向临时工作区 ${matchedPath}。工作区合并清理或复用后它会失效，或把文件写回工作区挡住合并。请把脚本改成主仓库路径、输出放到仓库外。`;
}

function normalizePersistPath(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!s) return '';
  s = s.replace(/\\/g, '/');
  const wsl = /^\/mnt\/([A-Za-z])(\/.*)?$/.exec(s);
  if (wsl) s = `${wsl[1]}:${wsl[2] || '/'}`;
  const isUnc = s.startsWith('//');
  s = (isUnc ? '//' : '') + s.slice(isUnc ? 2 : 0).replace(/\/{2,}/g, '/');
  s = s.replace(/\/+$/, '');
  return s.toLowerCase();
}

function isUsablePersistRoot(normKey) {
  if (!normKey) return false;
  if (/^[a-z]:$/.test(normKey)) return false;
  if (normKey === '/' || normKey === '//') return false;
  if (normKey.startsWith('//')) {
    const parts = normKey.slice(2).split('/').filter(Boolean);
    return parts.length >= 2;
  }
  const parts = normKey.split('/').filter(Boolean);
  return parts.length >= 2;
}

function pathOpsFor(p) {
  return /^[A-Za-z]:[\\/]/.test(String(p || '').trim()) || String(p || '').includes('\\')
    ? path.win32
    : path.posix;
}

function escapeRegExpLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPersistRootRegex(normKey) {
  const drive = /^([a-z]):\/(.+)$/.exec(normKey);
  if (drive) {
    const segs = drive[2].split('/').filter(Boolean).map(escapeRegExpLiteral);
    if (!segs.length) return null;
    return new RegExp(`(?:${drive[1]}:[\\\\/]+|\\/mnt\\/${drive[1]}[\\\\/]+)${segs.join('[\\\\/]+')}`, 'giu');
  }
  if (normKey.startsWith('//')) {
    const segs = normKey.slice(2).split('/').filter(Boolean).map(escapeRegExpLiteral);
    if (segs.length < 2) return null;
    return new RegExp(`[\\\\/]{2}${segs.join('[\\\\/]+')}`, 'giu');
  }
  const segs = normKey.split('/').filter(Boolean).map(escapeRegExpLiteral);
  if (!segs.length) return null;
  return new RegExp(`\\/${segs.join('[\\\\/]+')}`, 'giu');
}

function isPersistLeftBoundary(text, index, matchedText) {
  if (index <= 0) return true;
  const prev = text[index - 1];
  if (matchedText.startsWith('/mnt/')) {
    return !/[A-Za-z0-9_\\/-]/.test(prev);
  }
  return !/[A-Za-z0-9_\\/]/.test(prev);
}

function isPersistRightBoundary(text, endIndex) {
  if (endIndex >= text.length) return true;
  const next = text[endIndex];
  return next === '/' || next === '\\' || /[\s"'`;,)|&<>]/.test(next);
}

function extractMatchedToken(text, startIndex, endIndex) {
  const quote = startIndex > 0 && (text[startIndex - 1] === '"' || text[startIndex - 1] === "'")
    ? text[startIndex - 1]
    : '';
  let i = endIndex;
  if (quote) {
    while (i < text.length && text[i] !== quote) i += 1;
    return text.slice(startIndex, i).trim();
  }
  while (i < text.length && !/[\s"'`;|&<>)]/.test(text[i])) i += 1;
  return text.slice(startIndex, i).replace(/[,;)]+$/, '').trim();
}

function matchPersistPathInField(rawText, normKey, regex, { singlePathField = false } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim() || !regex) return null;
  const trimmed = rawText.trim();
  if (singlePathField) {
    const unquoted = trimmed.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
    const unquotedNorm = normalizePersistPath(unquoted);
    if (unquotedNorm && (unquotedNorm === normKey || unquotedNorm.startsWith(`${normKey}/`))) {
      return unquoted;
    }
  }
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(trimmed)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (!isPersistLeftBoundary(trimmed, start, match[0])) continue;
    if (!isPersistRightBoundary(trimmed, end)) continue;
    const extracted = extractMatchedToken(trimmed, start, end);
    if (extracted) return extracted;
  }
  return null;
}

export function deriveManagedWorktreeRoots({
  repos = [],
  worktreeRoot = '',
  sessionWorktrees = {},
  jobSlots = [],
  resolveSlotSession = null,
} = {}) {
  const byKey = new Map();
  const addRoot = (rawPath, meta) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const normKey = normalizePersistPath(rawPath);
    if (!isUsablePersistRoot(normKey)) return;
    if (meta?.repo) {
      const repoNorm = normalizePersistPath(meta.repo);
      if (repoNorm && normKey === repoNorm) return;
    }
    const candidate = {
      path: rawPath.trim(),
      normKey,
      kind: meta.kind,
      sessionId: meta.sessionId || null,
      repo: meta.repo || null,
      slotId: meta.slotId || null,
    };
    const prev = byKey.get(normKey);
    if (!prev) {
      byKey.set(normKey, candidate);
      return;
    }
    const prevRank = PERSIST_ROOT_KIND_RANK[prev.kind] ?? 0;
    const nextRank = PERSIST_ROOT_KIND_RANK[candidate.kind] ?? 0;
    const preferNext = nextRank > prevRank || (nextRank === prevRank && !prev.sessionId && Boolean(candidate.sessionId));
    if (preferNext) {
      byKey.set(normKey, {
        ...candidate,
        sessionId: candidate.sessionId || prev.sessionId || null,
        repo: candidate.repo || prev.repo || null,
        slotId: candidate.slotId || prev.slotId || null,
      });
    } else if (!prev.sessionId && candidate.sessionId) {
      prev.sessionId = candidate.sessionId;
    } else if (!prev.repo && candidate.repo) {
      prev.repo = candidate.repo;
    }
  };

  const addDerivedRepoRoots = (repo) => {
    if (typeof repo !== 'string' || !repo.trim()) return;
    const ops = pathOpsFor(worktreeRoot || repo);
    const repoClean = repo.trim().replace(/[\\/]+$/, '');
    const repoBase = ops.basename(repoClean);
    if (!repoBase) return;
    const baseRoot = typeof worktreeRoot === 'string' && worktreeRoot.trim()
      ? worktreeRoot.trim()
      : ops.join(ops.dirname(repoClean), 'conversation-worktrees');
    const convParent = ops.join(baseRoot, repoBase);
    const slotParent = ops.join(convParent, '_j');
    addRoot(convParent, { kind: 'worktree_repo_root', repo });
    addRoot(slotParent, { kind: 'job_slot_root', repo });
  };

  if (sessionWorktrees && typeof sessionWorktrees === 'object') {
    for (const [key, entry] of Object.entries(sessionWorktrees)) {
      if (!entry || typeof entry !== 'object') continue;
      const sep = key.indexOf('::');
      const sessionId = sep > 0 ? key.slice(0, sep) : null;
      if (entry.repo) addDerivedRepoRoots(entry.repo);
      if (typeof entry.path === 'string' && entry.path.trim()) {
        const repoNorm = entry.repo ? normalizePersistPath(entry.repo) : '';
        const wtNorm = normalizePersistPath(entry.path);
        if (!repoNorm || wtNorm !== repoNorm) {
          addRoot(entry.path, { kind: 'session_worktree', sessionId, repo: entry.repo || null });
          const ops = pathOpsFor(entry.path);
          const parent = ops.dirname(entry.path.trim().replace(/[\\/]+$/, ''));
          addRoot(parent, { kind: 'worktree_repo_root', repo: entry.repo || null });
        }
      }
    }
  }

  const slotList = Array.isArray(jobSlots)
    ? jobSlots
    : (jobSlots && typeof jobSlots === 'object' ? Object.values(jobSlots) : []);
  for (const slot of slotList) {
    if (!slot || typeof slot !== 'object') continue;
    if (slot.repo) addDerivedRepoRoots(slot.repo);
    if (typeof slot.path === 'string' && slot.path.trim()) {
      const repoNorm = slot.repo ? normalizePersistPath(slot.repo) : '';
      const slotNorm = normalizePersistPath(slot.path);
      if (!repoNorm || slotNorm !== repoNorm) {
        const sid = (typeof resolveSlotSession === 'function' ? resolveSlotSession(slot) : null)
          || slot.session_owner || null;
        addRoot(slot.path, {
          kind: 'job_slot',
          sessionId: sid,
          repo: slot.repo || null,
          slotId: slot.slot_id || null,
        });
        const ops = pathOpsFor(slot.path);
        const slotParent = ops.dirname(slot.path.trim().replace(/[\\/]+$/, ''));
        addRoot(slotParent, { kind: 'job_slot_root', repo: slot.repo || null });
        if (ops.basename(slotParent).toLowerCase() === '_j') {
          addRoot(ops.dirname(slotParent), { kind: 'worktree_repo_root', repo: slot.repo || null });
        }
      }
    }
  }

  for (const repo of Array.isArray(repos) ? repos : []) {
    addDerivedRepoRoots(repo);
  }
  if (typeof worktreeRoot === 'string' && worktreeRoot.trim()) {
    addRoot(worktreeRoot, { kind: 'worktree_root' });
  }

  return [...byKey.values()].sort((a, b) =>
    (b.normKey.length - a.normKey.length) ||
    ((PERSIST_ROOT_KIND_RANK[b.kind] ?? 0) - (PERSIST_ROOT_KIND_RANK[a.kind] ?? 0)));
}

export function findPersistIntoWorktreeHits(tasks = [], roots = []) {
  if (!Array.isArray(tasks) || !tasks.length || !Array.isArray(roots) || !roots.length) return [];
  const compiled = roots
    .map((root) => {
      const normKey = root?.normKey || normalizePersistPath(root?.path || '');
      if (!isUsablePersistRoot(normKey)) return null;
      const regex = buildPersistRootRegex(normKey);
      return regex ? { ...root, normKey, regex } : null;
    })
    .filter(Boolean)
    .sort((a, b) =>
      (b.normKey.length - a.normKey.length) ||
      ((PERSIST_ROOT_KIND_RANK[b.kind] ?? 0) - (PERSIST_ROOT_KIND_RANK[a.kind] ?? 0)));
  if (!compiled.length) return [];

  const hitsByTask = new Map();
  const fields = [
    { key: 'Execute', singlePathField: true },
    { key: 'Arguments', singlePathField: false },
    { key: 'WorkingDirectory', singlePathField: true },
  ];

  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const rawName = String(task.TaskName ?? task.taskName ?? task.name ?? '').trim();
    if (!rawName) continue;
    const rawTaskPath = String(task.TaskPath ?? task.taskPath ?? '').trim();
    const cleanTaskPath = rawTaskPath.replace(/^[\\/]+|[\\/]+$/g, '').replace(/\//g, '\\');
    const taskName = cleanTaskPath ? `${cleanTaskPath}\\${rawName}` : rawName;
    const taskKey = taskName.toLowerCase();
    if (hitsByTask.has(taskKey)) continue;

    let matched = null;
    for (const root of compiled) {
      for (const field of fields) {
        const val = task[field.key] ?? task[field.key[0].toLowerCase() + field.key.slice(1)];
        const matchedPath = matchPersistPathInField(val, root.normKey, root.regex, { singlePathField: field.singlePathField });
        if (matchedPath) {
          matched = {
            taskName,
            matchedPath,
            matchedField: field.key,
            rootPath: root.path,
            kind: root.kind,
            sessionId: root.sessionId || null,
            repo: root.repo || null,
            slotId: root.slotId || null,
            message: formatPersistIntoWorktreeMessage(taskName, matchedPath),
          };
          break;
        }
      }
      if (matched) break;
    }
    if (matched) hitsByTask.set(taskKey, matched);
  }
  return [...hitsByTask.values()];
}

let realScheduledTasksCache = null; // { at, tasks }
let realScheduledTasksInFlight = null;
const REAL_SCHEDULED_TASKS_CACHE_MS = 10_000;

export function listWindowsScheduledTasks({
  timeoutMs = PERSIST_SCAN_TIMEOUT_MS,
  signal,
  platform = process.platform,
  execFileFn = execFile,
} = {}) {
  if (platform !== 'win32') return Promise.resolve([]);
  if (signal?.aborted) return Promise.reject(new Error('aborted'));
  const isRealOsCall = execFileFn === execFile;
  if (isRealOsCall) {
    if (realScheduledTasksCache && (Date.now() - realScheduledTasksCache.at) < REAL_SCHEDULED_TASKS_CACHE_MS) {
      return Promise.resolve(realScheduledTasksCache.tasks);
    }
    if (realScheduledTasksInFlight) {
      if (!signal) return realScheduledTasksInFlight;
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        realScheduledTasksInFlight.then(
          (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
          (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
        );
      });
    }
  }
  const run = new Promise((resolve, reject) => {
    execFileFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCHEDULED_TASKS_PS_SCRIPT], {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      ...(signal && !isRealOsCall ? { signal } : {}),
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || error).trim();
        return reject(new Error(detail || 'powershell.exe Get-ScheduledTask failed'));
      }
      const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
      if (!text) return resolve([]);
      try {
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : []);
        const normalized = list.map((item) => ({
          TaskName: typeof item?.TaskName === 'string' ? item.TaskName : '',
          TaskPath: typeof item?.TaskPath === 'string' ? item.TaskPath : '',
          Execute: typeof item?.Execute === 'string' ? item.Execute : '',
          Arguments: typeof item?.Arguments === 'string' ? item.Arguments : '',
          WorkingDirectory: typeof item?.WorkingDirectory === 'string' ? item.WorkingDirectory : '',
        }));
        if (isRealOsCall) realScheduledTasksCache = { at: Date.now(), tasks: normalized };
        resolve(normalized);
      } catch (parseError) {
        reject(new Error(`scheduled task JSON parse failed: ${parseError?.message ?? parseError}`));
      }
    });
  });
  if (!isRealOsCall) return run;
  realScheduledTasksInFlight = run.finally(() => { realScheduledTasksInFlight = null; });
  if (!signal) return realScheduledTasksInFlight;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    realScheduledTasksInFlight.then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

export function createPersistIntoWorktreeScanner({
  platform = process.platform,
  listTasks = listWindowsScheduledTasks,
  getRoots = () => [],
  mergeHealthStore = null,
  throttleMs = PERSIST_SCAN_INTERVAL_MS,
  timeoutMs = PERSIST_SCAN_TIMEOUT_MS,
  now = () => Date.now(),
  logger = null,
  isDisposed = () => false,
  signal = undefined,
} = {}) {
  let lastAttemptAt = -Infinity;
  let inFlight = null;

  const scan = ({ force = false } = {}) => {
    if (platform !== 'win32') {
      return Promise.resolve({ ok: true, skipped: true, reason: 'non_win32', hits: [] });
    }
    if (isDisposed() || signal?.aborted) {
      return Promise.resolve({ ok: true, skipped: true, reason: 'disposed', hits: [] });
    }
    if (inFlight) return inFlight;

    const currentMs = now();
    if (!force && (currentMs - lastAttemptAt) < throttleMs) {
      return Promise.resolve({ ok: true, skipped: true, reason: 'throttled', hits: [] });
    }

    const roots = typeof getRoots === 'function' ? getRoots() : [];
    if (!Array.isArray(roots) || !roots.length) {
      return Promise.resolve({ ok: true, skipped: true, reason: 'no_roots', hits: [] });
    }

    lastAttemptAt = currentMs;
    const run = (async () => {
      const localAbort = new AbortController();
      const onParentAbort = () => localAbort.abort();
      signal?.addEventListener?.('abort', onParentAbort, { once: true });
      let timer;
      try {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            localAbort.abort();
            reject(new Error(`timeout after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref?.();
        });
        const tasks = await Promise.race([
          Promise.resolve().then(() => listTasks({ timeoutMs, signal: localAbort.signal, platform })),
          timeoutPromise,
        ]);
        if (isDisposed() || signal?.aborted) {
          return { ok: false, skipped: true, reason: 'disposed', hits: [] };
        }
        const hits = findPersistIntoWorktreeHits(Array.isArray(tasks) ? tasks : [], roots);
        mergeHealthStore?.syncPersistIntoWorktree?.(hits, { nowMs: now() });
        return { ok: true, skipped: false, hits };
      } catch (error) {
        if (isDisposed() || signal?.aborted) {
          return { ok: false, skipped: true, reason: 'disposed', hits: [] };
        }
        const msg = String(error?.message ?? error ?? 'unknown error').replace(/\s+/g, ' ').trim();
        logger?.warn?.(`[codex-conductor] 计划任务临时工作区巡检失败（已跳过）：${msg}`);
        return { ok: false, skipped: true, reason: 'error', error: msg, hits: [] };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onParentAbort);
      }
    })().finally(() => {
      inFlight = null;
    });

    inFlight = run;
    return run;
  };

  return { scan };
}
