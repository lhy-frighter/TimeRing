'use strict';
/**
 * M6B-1 Builder 隔离（开工卡 §4）。
 *
 * 定位：worktree / 一次性复制**只提供回滚与差异隔离，不是安全沙箱**。
 * 真正的安全边界由「宿主受限工具网关 + Node permission model + 无网络/无凭据」提供。
 *
 * 本模块只负责：
 * - 在专用 Builder 根下创建一次性隔离副本（随机 run_id，绝不复用）；
 * - 所有相对路径经 resolve 后必须仍在隔离仓内（含 reparse point 检查）；
 * - 真实清理（先删后查，绝不先写 cleanup_verified=true）；
 * - 崩溃遗留只扫专用 Builder 根，按可验证 marker 清理。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

/** 专用 Builder 根（唯一允许被递归清理的目录）。 */
const BUILDER_ROOT = path.join(os.tmpdir(), 'gp-builder-runs');

/** 隔离目录 marker 文件名（用于崩溃遗留的可验证清理）。 */
const ISOLATION_MARKER_NAME = '.gp-builder-isolation.json';

/** 崩溃遗留判据：目录年龄超过该阈值才允许清理。 */
const ORPHAN_MIN_AGE_MS = 6 * 60 * 60 * 1000;

function builderError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/** 确保专用根存在（仅创建本根，绝不触碰其他临时目录）。 */
function ensureBuilderRoot() {
  if (!fs.existsSync(BUILDER_ROOT)) {
    fs.mkdirSync(BUILDER_ROOT, { recursive: true });
  }
  return BUILDER_ROOT;
}

/**
 * 路径包含性检查：child 必须严格位于 parent 内（不接受相等）。
 * 两端都用 realpathSync.native 解析，解析失败视为不通过。
 */
function isPathInside(parent, child) {
  let realParent;
  let realChild;
  try {
    realParent = fs.realpathSync.native(parent);
    realChild = fs.realpathSync.native(child);
  } catch {
    return false;
  }
  const parentWithSep = realParent.endsWith(path.sep) ? realParent : realParent + path.sep;
  return realChild.startsWith(parentWithSep);
}

/**
 * 逐段检查 reparse point（junction / symlink）。
 *
 * Windows 实测（见 M6B-1 交付报告的停线条件核验）：
 * - junction 的 `stat.isSymbolicLink()` 为 false，**必须**用 `lstat`；
 * - junction 的 `lstat.isSymbolicLink()` 为 true 且 `readlink` 可读出真实目标。
 * 因此这里逐段 lstat，任何一段是符号链接即拒绝。
 */
function assertNoReparsePoint(absPath, stopAt) {
  const resolvedStop = stopAt ? path.resolve(stopAt) : null;
  let current = path.resolve(absPath);
  const segments = [];
  while (current && current !== path.dirname(current)) {
    segments.push(current);
    if (resolvedStop && current === resolvedStop) break;
    current = path.dirname(current);
  }
  for (const segment of segments) {
    let st;
    try {
      st = fs.lstatSync(segment);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw builderError('ERR_BUILDER_ISOLATION_FAILED', 'isolation path unreadable');
    }
    if (st.isSymbolicLink()) {
      throw builderError('ERR_BUILDER_REPARSE_POINT', 'reparse point detected');
    }
  }
}

/**
 * 把安全相对路径解析为隔离仓内的绝对路径，并执行三层闸门：
 * 1) 语法层（调用方已用 kernel isSafeRelativePath/isControlPath 校验）；
 * 2) 逐段 reparse point 检查；
 * 3) realpath 包含性检查（父目录必须存在且仍在仓内）。
 */
function resolveInsideRepo(repoRoot, relativePath, { allowMissing = false } = {}) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw builderError('ERR_BUILDER_PATH_ESCAPE', 'empty path');
  }
  if (relativePath.includes('\\') || path.isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
    throw builderError('ERR_BUILDER_PATH_ESCAPE', 'absolute or backslash path');
  }
  if (relativePath.startsWith('//') || relativePath.startsWith('\\\\')) {
    throw builderError('ERR_BUILDER_PATH_ESCAPE', 'unc path');
  }
  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw builderError('ERR_BUILDER_PATH_ESCAPE', 'dot segment');
    }
  }
  const repoReal = fs.realpathSync.native(repoRoot);
  const target = path.resolve(repoReal, ...segments);
  const targetWithSep = repoReal.endsWith(path.sep) ? repoReal : repoReal + path.sep;
  if (!target.startsWith(targetWithSep)) {
    throw builderError('ERR_BUILDER_PATH_ESCAPE', 'resolved outside repo');
  }
  // 逐段 reparse 检查（从仓根往下走，遇到不存在的段即止）
  let cursor = repoReal;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let st;
    try {
      st = fs.lstatSync(cursor);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        if (allowMissing) break;
        throw builderError('ERR_BUILDER_PATH_NOT_ALLOWED', 'path missing');
      }
      throw builderError('ERR_BUILDER_PATH_NOT_ALLOWED', 'path unreadable');
    }
    if (st.isSymbolicLink()) {
      throw builderError('ERR_BUILDER_REPARSE_POINT', 'reparse point in path');
    }
  }
  // realpath 包含性（防御 reparse 漏检与 8.3 短名等边界）
  if (fs.existsSync(target)) {
    if (!isPathInside(repoReal, target)) {
      throw builderError('ERR_BUILDER_PATH_ESCAPE', 'realpath outside repo');
    }
  } else if (allowMissing) {
    const parent = path.dirname(target);
    if (fs.existsSync(parent) && !isPathInside(repoReal, parent)) {
      throw builderError('ERR_BUILDER_PATH_ESCAPE', 'parent realpath outside repo');
    }
  }
  return target;
}

/** 递归复制 fixture 到隔离目录（不跟随 reparse point，不复制 .git 之外的控制面）。 */
function copyTreeSafe(sourceDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(sourceDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      // 源 fixture 内出现 reparse point 本身就是不合法输入
      throw builderError('ERR_BUILDER_REPARSE_POINT', 'fixture contains reparse point');
    }
    if (st.isDirectory()) {
      copyTreeSafe(srcPath, destPath);
    } else if (st.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
    // 其他类型（设备/管道）一律跳过并视为不可信
  }
}

/** 宿主 Git 操作（Builder 工具不接触 .git）。 */
function runGit(repoRoot, args) {
  const env = {
    PATH: process.env.PATH || '',
    SYSTEMROOT: process.env.SYSTEMROOT || '',
    TEMP: process.env.TEMP || '',
    TMP: process.env.TMP || '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: repoRoot,
    USERPROFILE: repoRoot,
  };
  return execFileSync('git', args, {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20000,
  });
}

/** 读取隔离仓当前 HEAD（宿主复核用）。 */
function readHeadCommit(repoRoot) {
  return String(runGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
}

/**
 * P0-1：在创建隔离副本**之前**即可确定本次 run 的预期隔离根。
 * 控制器用它保证：即使 createIsolation 中途失败且内部清理也失败，
 * finally 仍能对这个根做存在性检查与兜底清理，绝不把残留谎报成已清理。
 */
function isolationRootFor(runId) {
  if (!/^[a-z0-9][a-z0-9-]{7,63}$/.test(String(runId || ''))) {
    throw builderError('ERR_BUILDER_ISOLATION_FAILED', 'invalid run id');
  }
  return path.join(BUILDER_ROOT, String(runId));
}

/**
 * 创建一次性隔离副本。
 *
 * 顺序刻意如此：fixture 源目录只是普通文件（不是 git 仓库）；基线 commit 由**宿主**
 * 在隔离副本内创建（见 ensureBaselineCommit），Builder 自身不得 commit。
 *
 * @returns {{runId, root, repoRoot, markerPath, createdAt}}
 */
function createIsolation({ fixtureSourceDir, runId }) {
  if (!/^[a-z0-9][a-z0-9-]{7,63}$/.test(String(runId || ''))) {
    throw builderError('ERR_BUILDER_ISOLATION_FAILED', 'invalid run id');
  }
  if (!fs.existsSync(fixtureSourceDir) || !fs.statSync(fixtureSourceDir).isDirectory()) {
    throw builderError('ERR_BUILDER_ISOLATION_FAILED', 'fixture source missing');
  }
  // 源 fixture 必须在专用 Builder 根之外（禁止自我嵌套与真实业务仓库混用）
  if (isPathInside(BUILDER_ROOT, fixtureSourceDir)) {
    throw builderError('ERR_BUILDER_ISOLATION_FAILED', 'fixture source inside builder root');
  }
  ensureBuilderRoot();
  const root = path.join(BUILDER_ROOT, runId);
  if (fs.existsSync(root)) {
    // 每次运行必须使用全新目录，绝不复用
    throw builderError('ERR_BUILDER_ISOLATION_FAILED', 'isolation dir already exists');
  }
  fs.mkdirSync(root, { recursive: false });
  const repoRoot = path.join(root, 'repo');
  const markerPath = path.join(root, ISOLATION_MARKER_NAME);
  const createdAt = new Date().toISOString();
  // P0-5：marker 必须在创建根后立即写入（creating 状态）——即使后续 copy 或
  // 清理失败，盘上也留有可续办清理事实，scanOrphans 永远能识别这个目录。
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ run_id: runId, created_at: createdAt, kind: 'disposable_copy', status: 'creating' }),
    'utf8',
  );
  try {
    copyTreeSafe(fixtureSourceDir, repoRoot);
    fs.writeFileSync(
      markerPath,
      JSON.stringify({ run_id: runId, created_at: createdAt, kind: 'disposable_copy', status: 'ready' }),
      'utf8',
    );
    return { runId, root, repoRoot, markerPath, createdAt };
  } catch (err) {
    // 创建失败必须不留残留；若清理本身也失败，creating marker 已在盘上，
    // scanOrphans 可按 marker 续办清理（绝不产生无 marker 的盲区孤儿）。
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* 残留由 scanOrphans 兜底 */
    }
    throw err;
  }
}

/** 固定提交身份与时间：让基线 commit SHA 成为 fixture 内容的纯函数（可复核、可测漂移）。 */
const BASELINE_GIT_IDENTITY = Object.freeze({
  name: 'gp-builder-host',
  email: 'gp-builder-host@localhost',
  date: '2026-01-01T00:00:00+0000',
});

/**
 * 宿主在隔离副本内创建基线 commit，返回冻结基线 SHA。
 * Builder 自身不得 commit（网关不提供任何 Git 写操作）。
 *
 * 时间与身份固定 → 基线 SHA 只取决于 fixture 内容；内容一变，SHA 必变，
 * 从而让「基线漂移」成为可决定性检测的条件。
 */
function ensureBaselineCommit(repoRoot) {
  const { name, email, date } = BASELINE_GIT_IDENTITY;
  const gitArgs = ['-c', `user.name=${name}`, '-c', `user.email=${email}`];
  const env = {
    PATH: process.env.PATH || '',
    SYSTEMROOT: process.env.SYSTEMROOT || '',
    TEMP: process.env.TEMP || '',
    TMP: process.env.TMP || '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
    GIT_COMMITTER_DATE: date,
    HOME: repoRoot,
    USERPROFILE: repoRoot,
  };
  const run = (args) =>
    execFileSync('git', args, { cwd: repoRoot, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
  try {
    run([...gitArgs, 'init', '--quiet', '--initial-branch=main']);
    run([...gitArgs, 'add', '--all']);
    run([...gitArgs, 'commit', '--quiet', '--no-gpg-sign', '--no-verify', '-m', 'baseline']);
    return readHeadCommit(repoRoot);
  } catch {
    throw builderError('ERR_BUILDER_ISOLATION_FAILED', 'baseline commit failed');
  }
}

/**
 * 真实清理：先删后查。返回是否确认目录已消失。
 * 绝不先返回 true 再删。
 */
function cleanupIsolation(root) {
  if (!root || !isPathInside(BUILDER_ROOT, root)) {
    return false;
  }
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    return false;
  }
  return !fs.existsSync(root);
}

/**
 * 扫描专用 Builder 根下的崩溃遗留，按可验证 marker 清理。
 *
 * 安全约束：
 * - 只遍历 BUILDER_ROOT 的直接子项，绝不递归到根之外；
 * - 只清理「有合法 marker 且年龄超阈值」的目录；
 * - 无 marker 的目录一律不删（避免误删）。
 */
function scanOrphans({ now = Date.now(), minAgeMs = ORPHAN_MIN_AGE_MS } = {}) {
  if (!fs.existsSync(BUILDER_ROOT)) return { scanned: 0, cleaned: [], kept: [] };
  const cleaned = [];
  const kept = [];
  const entries = fs.readdirSync(BUILDER_ROOT, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(BUILDER_ROOT, entry.name);
    const markerPath = path.join(dir, ISOLATION_MARKER_NAME);
    let marker = null;
    try {
      marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    } catch {
      marker = null;
    }
    if (!marker || marker.run_id !== entry.name) {
      kept.push(entry.name);
      continue;
    }
    const createdAt = Date.parse(marker.created_at);
    if (!Number.isFinite(createdAt) || now - createdAt < minAgeMs) {
      kept.push(entry.name);
      continue;
    }
    if (cleanupIsolation(dir)) cleaned.push(entry.name);
    else kept.push(entry.name);
  }
  return { scanned: entries.length, cleaned, kept };
}

/** 逐文件 SHA-256 快照（用于证明主仓库零写入）。 */
function snapshotTreeHashes(rootDir, { ignoreDirs = ['.git', 'node_modules'] } = {}) {
  const result = {};
  function walk(dir, relPrefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        result[rel] = `reparse:${fs.readlinkSync(abs)}`;
        continue;
      }
      if (st.isDirectory()) {
        if (ignoreDirs.includes(entry.name)) continue;
        walk(abs, rel);
        continue;
      }
      if (st.isFile()) {
        result[rel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      }
    }
  }
  if (fs.existsSync(rootDir)) walk(rootDir, '');
  return result;
}

module.exports = {
  BUILDER_ROOT,
  ISOLATION_MARKER_NAME,
  ORPHAN_MIN_AGE_MS,
  builderError,
  ensureBuilderRoot,
  isPathInside,
  assertNoReparsePoint,
  resolveInsideRepo,
  isolationRootFor,
  createIsolation,
  ensureBaselineCommit,
  cleanupIsolation,
  scanOrphans,
  readHeadCommit,
  runGit,
  snapshotTreeHashes,
  copyTreeSafe,
};
