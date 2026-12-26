'use strict';
/**
 * D3b-2 erasure 专用耐久写盘原语（设计 v0.2.2 §2.1/§2.3）。
 *
 * erasure-journal.json / erasure-plan-{a,b}.enc / erasure-keys.json 三类固定根文件
 * 不进通用 FileTransaction 白名单，统一走这里的严格写盘序列：
 *   tmp(open 'w' + write + fsync) → 回读比对 → rename（Windows 有限重试）→ 父目录 fsync。
 * 本模块只做文件原语，不感知 journal/槽/keys 语义，也不引用通用 FileTransaction。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function erasureError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(file) {
  return sha256Bytes(fs.readFileSync(file));
}

/** Windows 下 rename 可能瞬时 EPERM/EBUSY/EACCES（杀软/索引器句柄延迟释放），有限重试 */
function renameWithRetry(src, dst, attempts = 8) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (e) {
      lastErr = e;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      const wait = 30 * (i + 1);
      const until = Date.now() + wait;
      // 同步短等待（擦除维护态，主进程阻塞可接受）
      // eslint-disable-next-line no-unmodified-loop-condition
      while (Date.now() < until) {
        /* busy wait ≤240ms */
      }
    }
  }
  throw lastErr;
}

/**
 * fsync 父目录。POSIX 打开目录 fd fsync；Windows 不支持目录 fsync，错误可能在
 * openSync（EPERM/EACCES/ENOTSUP）或随后的 fsyncSync（实测 Node 在 Windows 上
 * open 成功但 fsync 抛 EPERM）处暴露——这三个码在 win32 是唯一允许的降级
 * （以 rename 有限重试作为等价耐久约定）。其他错误（EIO/EBADF/真实 IO 故障等）
 * 无论发生在哪一步都必须原样传播，绝不吞掉后误报 durable。
 */
const DIR_FSYNC_WINDOWS_OK = ['EPERM', 'EACCES', 'ENOTSUP'];
function fsyncDir(dir) {
  let fh;
  try {
    fh = fs.openSync(dir, 'r');
  } catch (e) {
    if (process.platform === 'win32' && DIR_FSYNC_WINDOWS_OK.includes(e.code)) {
      return;
    }
    throw e;
  }
  try {
    fs.fsyncSync(fh);
  } catch (e) {
    if (process.platform === 'win32' && DIR_FSYNC_WINDOWS_OK.includes(e.code)) {
      return;
    }
    throw e;
  } finally {
    if (fh != null) {
      // close 始终尽力：fsync/open 抛出的错误必须原样传播，不能被 close 错误掩盖
      try {
        fs.closeSync(fh);
      } catch {
        /* ignore close error */
      }
    }
  }
}

/**
 * 原子写固定根文件：tmp(open 'w'+write+fsync) → 回读逐字节比对 → rename → fsyncDir。
 * 回读不一致时删除 tmp 并抛错（不留半正式文件）。tmp 后缀固定，调用方不得传目录穿越名。
 */
function writeFileAtomicFsync(file, text) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.erasure.tmp';
  const fh = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fh, text);
    fs.fsyncSync(fh);
  } finally {
    fs.closeSync(fh);
  }
  const reread = fs.readFileSync(tmp, 'utf8');
  if (reread !== text) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw erasureError('ERR_ERASURE_ATOMIC_WRITE', 'tmp 回读与待写文本不一致：' + path.basename(file));
  }
  renameWithRetry(tmp, file);
  fsyncDir(dir);
}

/** 尽力删除固定根文件 + 父目录 fsync；返回是否实际删除（ENOENT 视为 false，不抛） */
function removeFileAtomic(file) {
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  fsyncDir(path.dirname(file));
  return true;
}

/**
 * 固定根文件名守卫：只允许白名单内的纯文件名（无分隔符、无 ..、无盘符/绝对路径）。
 * erasure 三类文件永远位于 growth-data 根，任何动态路径一律拒绝。
 */
function assertFixedRootName(name, allowed) {
  if (typeof name !== 'string' || !allowed.includes(name)) {
    throw erasureError(
      'ERR_ERASURE_INVALID_PATH',
      '非法 erasure 固定根文件名（仅允许 ' + allowed.join(' / ') + '）：' + String(name),
    );
  }
  if (name.includes('/') || name.includes('\\') || name.includes('..') || path.isAbsolute(name)) {
    throw erasureError('ERR_ERASURE_INVALID_PATH', 'erasure 文件名禁止分隔符/.. /绝对路径：' + name);
  }
}

module.exports = {
  erasureError,
  sha256Bytes,
  sha256File,
  renameWithRetry,
  fsyncDir,
  writeFileAtomicFsync,
  removeFileAtomic,
  assertFixedRootName,
};
