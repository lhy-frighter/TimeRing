'use strict';
/**
 * M3·D4-5 Markdown 文件集**读取与预检**（主进程侧，只读）。
 *
 * D4-4/5 hardening 复核裁定后的三条硬性结构（缺一不可）：
 *
 * ① **单次有界字节快照**：整个目录只读一遍，得到 `Map<relPath, Buffer>`；
 *    完整性校验、对象解析、governance 解析、组包**全部消费这一份快照**。
 *    此前"先核 SHA 再各自重读文件"存在 TOCTOU：校验看旧字节、组包用新字节
 *    （已用可切换内容的虚拟文件系统探针复现 ok=true 的错误放行）。
 *
 * ② **目录的确定性文件集承诺（sourceDigest）**：对快照内全部文件按路径排序，
 *    取 `path + '\n' + sha256(file) + '\n'` 串联的总 SHA-256。目录没有单一字节
 *    摘要，但这个承诺与单文件摘要同样可复算——确认阶段重新快照后先比对
 *    sourceDigest（源变了即拒绝），再比对 content_digest（目标库变了即拒绝），
 *    最后把**本次快照解析出的包**交给 importer。校验的字节、预览的字节、
 *    导入的字节因此是同一份。
 *
 * ③ **有界 + 链接保护**：只接受普通文件（拒绝符号链接/特殊文件）、
 *    文件数 / 单文件 / 清单 / 总读取量全部有上限；整个读取发生在
 *    主进程串行队列内，绝不给异常目录阻塞或耗尽主进程的机会。
 *
 * 安全边界（延续）：只读用户通过原生对话框选择的目录；只消费 manifest
 * 声明与契约允许的路径，不扫描任意路径、不跟随外链；错误只回稳定码，
 * 不下发本地路径。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 资源上限（契约 §4：任何异常目录都不应阻塞或耗尽主进程） */
const LIMITS = Object.freeze({
  MAX_FILES: 5000,             // 目录内文件总数
  MAX_MANIFEST_BYTES: 4 * 1024 * 1024,
  MAX_FILE_BYTES: 32 * 1024 * 1024,
  MAX_TOTAL_BYTES: 256 * 1024 * 1024,
});

function sha256Of(buf) {
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

/** lstat 且断言「普通文件、非符号链接」；失败返回 null（调用方按码拒绝） */
function statRegularFile(abs) {
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return null; // 拒绝符号链接（不跟随）
  if (!st.isFile()) return null;        // 拒绝目录/设备/FIFO 等
  return st;
}

/** 读取单个普通文件（含大小上限）；失败返回 {error}
 * 收紧（D4 复验）：不只在 lstat 时检查大小，更在**读取阶段**有界——
 * 使用 openSync + fstatSync 后 fs.readSync 只读 st2.size 字节，不以
 * readFileSync 整文件读入。若文件在第一次 stat 与 open 之间增长，fstat
 * 结果已反映增长 → st2.size > maxBytes 会被拒绝。**后面**读取也仅在相同
 * 有界窗口内进行（读 st2.size 字节，≤ maxBytes）；即便文件在 read 之
 * 前再次变化，fs.readSync 也只返回 st2.size 最多字节。没有任何路径能通
 * 过每次无界 readFileSync 触及超限内容。 */
function readBounded(abs, maxBytes) {
  const st = statRegularFile(abs);
  if (!st) {
    return { error: { ok: false, code: 'ERR_MD_NOT_REGULAR_FILE', message: '导出目录含非法文件项' } };
  }
  if (st.size > maxBytes) {
    return { error: { ok: false, code: 'ERR_MD_TOO_LARGE', message: '导出文件超过大小上限' } };
  }
  let fd;
  try {
    fd = fs.openSync(abs, 'r');
    // 二次 fstatSync：确认在 open 与 stat 之间如果增长超过上限，立即拒绝。
    const st2 = fs.fstatSync(fd);
    if (st2.size > maxBytes) {
      return { error: { ok: false, code: 'ERR_MD_TOO_LARGE', message: '导出文件超过大小上限' } };
    }
    // 只读 st2.size 字节（≤ maxBytes），绝不引入 readFileSync 的无界读取。
    const buf = Buffer.alloc(st2.size);
    const n = fs.readSync(fd, buf, 0, st2.size, 0);
    return { buf: buf.subarray(0, n) };
  } catch {
    return { error: { ok: false, code: 'ERR_MD_READ_FAILED', message: '无法读取导出文件' } };
  } finally {
    if (typeof fd === 'number') {
      try { fs.closeSync(fd); } catch { /* ignore close errors */ }
    }
  }
}

/** 递归列出目录下全部条目的相对路径（使用 `/`）；拒绝符号链接；受文件数上限约束 */
function listTree(root) {
  const out = [];
  const walk = (rel) => {
    if (out.length > LIMITS.MAX_FILES) {
      return { error: { ok: false, code: 'ERR_MD_TOO_MANY_FILES', message: '导出目录文件数超上限' } };
    }
    const base = rel ? path.join(root, rel) : root;
    let names;
    try {
      names = fs.readdirSync(base);
    } catch {
      return { error: { ok: false, code: 'ERR_MD_READ_FAILED', message: '无法读取导出目录' } };
    }
    for (const name of names) {
      const childRel = rel ? rel + '/' + name : name;
      let st;
      try {
        st = fs.lstatSync(path.join(root, childRel));
      } catch {
        return { error: { ok: false, code: 'ERR_MD_READ_FAILED', message: '无法读取导出条目' } };
      }
      if (st.isSymbolicLink()) {
        return { error: { ok: false, code: 'ERR_MD_LINK_REJECTED', message: '导出目录含链接，已拒绝' } };
      }
      if (st.isDirectory()) {
        const r = walk(childRel);
        if (r && r.error) return r;
        continue;
      }
      if (!st.isFile()) {
        return { error: { ok: false, code: 'ERR_MD_NOT_REGULAR_FILE', message: '导出目录含非法文件项' } };
      }
      out.push(childRel);
    }
    return { list: out };
  };
  const r = walk('');
  if (r && r.error) return r;
  return { list: r.list };
}

/**
 * 一次性把目录读成**字节快照**。
 *
 * @returns {{ok:true, snapshot:{files:Map<string,Buffer>, actualPaths:string[]}} |
 *           {ok:false, code:string, message:string}}
 */
function snapshotDirectory(dir) {
  let dirSt;
  try {
    dirSt = fs.lstatSync(dir);
  } catch {
    return { ok: false, code: 'ERR_MD_READ_FAILED', message: '无法读取所选文件夹' };
  }
  if (dirSt.isSymbolicLink()) {
    return { ok: false, code: 'ERR_MD_LINK_REJECTED', message: '所选位置是链接，已拒绝' };
  }
  if (!dirSt.isDirectory()) {
    return { ok: false, code: 'ERR_MD_NOT_DIRECTORY', message: '所选项目不是文件夹' };
  }

  const tree = listTree(dir);
  if (tree.error) return tree.error;
  if (tree.list.length > LIMITS.MAX_FILES) {
    return { ok: false, code: 'ERR_MD_TOO_MANY_FILES', message: '导出目录文件数超上限' };
  }

  const files = new Map();
  let total = 0;
  for (const rel of tree.list) {
    const max = rel === 'manifest.json' ? LIMITS.MAX_MANIFEST_BYTES : LIMITS.MAX_FILE_BYTES;
    const r = readBounded(path.join(dir, rel), max);
    if (r.error) return r.error;
    total += r.buf.length;
    if (total > LIMITS.MAX_TOTAL_BYTES) {
      return { ok: false, code: 'ERR_MD_TOO_LARGE', message: '导出目录总量超上限' };
    }
    files.set(rel, r.buf);
  }

  if (!files.has('manifest.json')) {
    return { ok: false, code: 'ERR_MD_MANIFEST_MISSING', message: '所选文件夹缺少导出清单' };
  }
  return { ok: true, snapshot: { files, actualPaths: tree.list } };
}

/**
 * 从**已有快照**解析出包（不做任何磁盘访问）。
 *
 * @param {{files:Map<string,Buffer>, actualPaths:string[]}} snapshot
 *        snapshotDirectory 返回的完整快照（字节 + 目录事实）
 * @param {{parseObjectFile:Function, parseManifest:Function, parseGovernance:Function,
 *          isSafeExportPath:Function}} parser kernel 侧解析器（单一权威）
 * @param {{growth:(t:string)=>boolean, workspace:(t:string)=>boolean,
 *          governance:(t:string)=>boolean}} partitioner kernel 域归属（同口径复用）
 */
function parseSnapshot(snapshot, parser, partitioner) {
  if (!parser || !partitioner) {
    return { ok: false, code: 'ERR_MD_PARTITION_UNAVAILABLE', message: '无法确定对象域归属' };
  }
  const snapshotFiles = snapshot.files;

  const decodeUtf8 = (buf) => {
    try {
      return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(buf) };
    } catch {
      return { ok: false, code: 'ERR_MD_ENCODING_INVALID', message: '导出文件不是合法 UTF-8' };
    }
  };

  // ① manifest（快照层已保证存在，这里再防御一次）
  const mBuf = snapshotFiles.get('manifest.json');
  if (!mBuf) {
    return { ok: false, code: 'ERR_MD_MANIFEST_MISSING', message: '所选文件夹缺少导出清单' };
  }
  const mDec = decodeUtf8(mBuf);
  if (!mDec.ok) return mDec;
  const m = parser.parseManifest(mDec.text, 'manifest.json');
  if (!m.ok) {
    return { ok: false, code: m.error.code, message: m.error.message };
  }
  const manifest = m.value;

  // ② 完整性：磁盘文件集必须恰好 = 清单 ∪ {manifest.json}（多、少都拒绝）
  const expectedPaths = new Set(manifest.files.map((f) => f.path));
  expectedPaths.add('manifest.json');
  const actual = new Set(snapshot.actualPaths);
  for (const p of actual) {
    if (!expectedPaths.has(p)) {
      return { ok: false, code: 'ERR_MD_EXTRA_FILE', message: '目录含清单之外的文件' };
    }
  }
  for (const p of expectedPaths) {
    if (!actual.has(p)) {
      return { ok: false, code: 'ERR_MD_MISSING_FILE', message: '清单声明的文件缺失' };
    }
  }

  // ③ 摘要逐文件核对（与后续解析消费**同一份快照字节**）
  for (const entry of manifest.files) {
    const buf = snapshotFiles.get(entry.path);
    if (!buf) {
      return { ok: false, code: 'ERR_MD_MISSING_FILE', message: '清单声明的文件缺失' };
    }
    if (buf.length !== entry.bytes) {
      return { ok: false, code: 'ERR_MD_INTEGRITY_FAILED', message: '导出文件字节数与清单不符' };
    }
    if (sha256Of(buf) !== entry.sha256) {
      return { ok: false, code: 'ERR_MD_INTEGRITY_FAILED', message: '导出文件摘要与清单不符' };
    }
  }

  // ④ 对象文件解析（同一快照）；文件名与 YAML 声明的 id 必须一致（契约 §3.3）
  const objects = [];
  for (const entry of manifest.files) {
    if (!entry.path.startsWith('objects/')) continue;
    const idFromName = entry.path.slice('objects/'.length, -'.md'.length);
    const text = decodeUtf8(snapshotFiles.get(entry.path));
    if (!text.ok) return text;
    const parsed = parser.parseObjectFile(text.text, entry.path);
    if (!parsed.ok) {
      return { ok: false, code: parsed.error.code, message: parsed.error.message };
    }
    if (parsed.value.declaredId !== idFromName) {
      return { ok: false, code: 'ERR_MD_ID_MISMATCH', message: '文件名与对象 id 不一致' };
    }
    if (entry.object_id && parsed.value.declaredId !== entry.object_id) {
      return { ok: false, code: 'ERR_MD_ID_MISMATCH', message: '清单 id 与对象 id 不一致' };
    }
    objects.push(parsed.value.object);
  }

  // ⑤ governance.json（同一快照；其摘要已在 ③ 里按清单核过）
  const gDec = decodeUtf8(snapshotFiles.get('governance.json'));
  if (!gDec.ok) return gDec;
  const g = parser.parseGovernance(gDec.text, 'governance.json');
  if (!g.ok) {
    return { ok: false, code: g.error.code, message: g.error.message };
  }

  // ⑥ 组包（与 exportAll 的形状对齐，供既有导入链路复用）
  const pkg = {
    schema_version: manifest.source_schema_version,
    export_format_version: manifest.source_export_format_version,
    export_mode: 'portable',
    growth_records: objects.filter((o) => partitioner.growth(o.type)),
    workspace_records: objects.filter((o) => partitioner.workspace(o.type)),
    governance_records: objects.filter((o) => partitioner.governance(o.type)),
    proposal_records: g.value.proposal_records,
    event_triples: g.value.event_triples,
  };

  // ⑦ 源承诺：目录的确定性文件集摘要（确认阶段用它绑定"同一份来源"）
  const sortedPaths = [...snapshot.actualPaths].sort();
  const commitmentText = sortedPaths
    .map((p) => p + '\n' + sha256Of(snapshotFiles.get(p)) + '\n')
    .join('');
  const sourceDigest = sha256Of(Buffer.from(commitmentText, 'utf8'));

  return {
    ok: true,
    pkg,
    sourceDigest,
    stats: {
      objects: objects.length,
      skipped: (manifest.skipped || []).length,
      generated_at: manifest.generated_at,
      format_version: manifest.format_version,
    },
  };
}

/**
 * 便捷入口：快照 + 解析一次完成（预览阶段用）。
 * 确认阶段应分别调用 snapshotDirectory / parseSnapshot，
 * 以便在两次快照之间做 sourceDigest 比对。
 */
function readMarkdownExportDir(dir, parser, partitioner) {
  const snap = snapshotDirectory(dir);
  if (!snap.ok) return snap;
  // 修复（审查发现 P0）：必须传**完整快照对象**（files + actualPaths）——
  // parseSnapshot 内部的 sourceDigest 承诺依赖 actualPaths；此前误传 .files（Map）
  // 会让便捷入口在真机上直接 TypeError（Markdown 导入预览生产入口不可用）。
  const parsed = parseSnapshot(snap.snapshot, parser, partitioner);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    pkg: parsed.pkg,
    sourceDigest: parsed.sourceDigest,
    stats: parsed.stats,
  };
}

/**
 * 类型分组：**必须**与 kernel 的 partitionByDomain 完全同口径。
 * 本文件刻意不维护第二份类型清单（会随 kernel 新增类型漂移），
 * 由调用方传入 kernel 侧判定函数；缺失即 fail-closed。
 */
function makePartitioner(isWorkspace, isGovernance) {
  if (typeof isWorkspace !== 'function' || typeof isGovernance !== 'function') {
    return null;
  }
  return {
    growth: (t) => !isWorkspace(t) && !isGovernance(t),
    workspace: (t) => isWorkspace(t),
    governance: (t) => isGovernance(t),
  };
}

module.exports = {
  LIMITS,
  snapshotDirectory,
  parseSnapshot,
  readMarkdownExportDir,
  makePartitioner,
  sha256Of,
  UUID_RE,
};
