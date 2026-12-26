'use strict';
/**
 * M3·D4-4b：Markdown 文件集写盘的**纯规划层**（不做任何 fs 写操作）。
 *
 * 为什么把 fs 写移出去：
 * 本仓库有一条冻结的静态门（scripts/build-erasure-persistence-manifest.cjs +
 * persistence-write-classifier.cjs）证明"生产源中不存在绕过 PersistenceGate 的裸写"。
 * 该门的模块级白名单是**封闭的**（子片 5b-2 的 N-6e6 断言硬编码其成员与数量），
 * 为导出功能去扩充它等于削弱门的证明力。
 *
 * 而 Markdown 导出写的是**用户通过原生对话框选择的外部目录**，不是内核持久化
 * 数据（growth-data / 事件三层 / 擦除资产）——它本就不该混进那张"持久化写点"表。
 *
 * 因此拆成两层：
 *  - 本模块：**纯规划 + 纯校验**（路径安全、目标检查、清单自洽核对），零 fs 写；
 *  - 调用方（main.cjs，已登记的原语宿主）：执行实际的 mkdir/write/rename。
 *
 * 这样既保持门的封闭性，又让可测逻辑留在可单测的纯函数里。
 */
const crypto = require('crypto');

/** 导出目录的四个顶层项（契约 §1） */
const TOP_LEVEL = Object.freeze(['index.md', 'manifest.json', 'governance.json', 'objects']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function sha256Of(buf) {
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 只允许契约声明的路径形状（防路径穿越）。
 * 放行：三个顶层文件名 + `objects/<严格 UUID>.md`。
 */
function isSafeRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0) return false;
  if (p.includes('..') || p.includes('\\') || p.startsWith('/')) return false;
  if (TOP_LEVEL.includes(p)) return true;
  return /^objects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.md$/.test(p);
}

/**
 * 规划写入：把文件集转成「目录创建 + 文件写入」的有序指令列表。
 * 调用方按序执行即可（幂等、可审计、可按指令断言）。
 *
 * @returns {{ok:true, dirs:string[], writes:Array<{path:string, bytes:Buffer}>}
 *   | {ok:false, code:string, message:string}}
 */
function planWrite(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, code: 'ERR_EXPORT_WRITE_FAILED', message: '导出文件集为空' };
  }
  const writes = [];
  for (const f of files) {
    if (!f || typeof f.path !== 'string') {
      return { ok: false, code: 'ERR_EXPORT_WRITE_FAILED', message: '导出文件项不合法' };
    }
    if (!isSafeRelativePath(f.path)) {
      return { ok: false, code: 'ERR_EXPORT_WRITE_FAILED', message: '导出文件路径不合法' };
    }
    if (!Buffer.isBuffer(f.bytes)) {
      return { ok: false, code: 'ERR_EXPORT_WRITE_FAILED', message: '导出文件内容不合法' };
    }
    writes.push({ path: f.path, bytes: f.bytes });
  }
  // 需要创建的子目录（objects/）；按路径深度排序保证父目录先建
  const dirs = [...new Set(
    writes.map((w) => (w.path.includes('/') ? w.path.split('/')[0] : ''))
      .filter((d) => d !== ''),
  )].sort();
  // 写入顺序确定：先三个顶层的小文件后对象？不——统一按 path 升序，与清单一致
  writes.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, dirs, writes };
}

/**
 * 校验「磁盘事实」是否与清单一致（**纯函数**：调用方把磁盘内容读好传进来）。
 *
 * @param {Array<{path:string, bytes:Buffer, sha256:string}>} files 清单
 * @param {number} objectsCount 对象数
 * @param {{actualPaths:string[], readFile:(rel:string)=>Buffer}} disk 磁盘视图
 */
function verifyAgainstDisk(files, objectsCount, disk) {
  const expectedPaths = files.map((f) => f.path).sort();
  const actualPaths = disk.actualPaths.slice().sort();

  if (JSON.stringify(expectedPaths) !== JSON.stringify(actualPaths)) {
    return { ok: false, code: 'ERR_EXPORT_VERIFY_FAILED', message: '导出文件清单与实际文件不一致' };
  }
  // 文件数 = 对象数 + 3（index/manifest/governance）
  if (actualPaths.length !== objectsCount + 3) {
    return { ok: false, code: 'ERR_EXPORT_VERIFY_FAILED', message: '导出文件数量与对象数不符' };
  }

  for (const f of files) {
    let buf;
    try {
      buf = disk.readFile(f.path);
    } catch {
      return { ok: false, code: 'ERR_EXPORT_VERIFY_FAILED', message: '导出文件缺失' };
    }
    if (buf.length !== f.bytes.length) {
      return { ok: false, code: 'ERR_EXPORT_VERIFY_FAILED', message: '导出文件字节数不符' };
    }
    if (sha256Of(buf) !== f.sha256) {
      return { ok: false, code: 'ERR_EXPORT_VERIFY_FAILED', message: '导出文件摘要不符' };
    }
  }

  // manifest 自洽：它列出的文件必须真实存在，且不含 manifest 自身
  let manifest;
  try {
    manifest = JSON.parse(disk.readFile('manifest.json').toString('utf8'));
  } catch {
    return { ok: false, code: 'ERR_EXPORT_VERIFY_FAILED', message: '清单文件无法解析' };
  }
  const listed = (manifest.files || []).map((x) => x.path).sort();
  const shouldList = expectedPaths.filter((p) => p !== 'manifest.json');
  if (JSON.stringify(listed) !== JSON.stringify(shouldList)) {
    return { ok: false, code: 'ERR_EXPORT_VERIFY_FAILED', message: '清单内容与实际文件不匹配' };
  }

  return { ok: true };
}

/** 目标目录名（含日期，便于用户识别；重名由调用方拒绝，不自动加序号） */
function targetDirName(nowIso) {
  return '成长合伙人-导出-' + String(nowIso).slice(0, 10) + '-markdown';
}

/** 临时目录名（与目标同级；随机后缀避免并发冲突） */
function tempDirName() {
  return '.gp-md-export-tmp-' + crypto.randomBytes(6).toString('hex');
}

module.exports = {
  TOP_LEVEL,
  isSafeRelativePath,
  planWrite,
  verifyAgainstDisk,
  targetDirName,
  tempDirName,
  sha256Of,
};
