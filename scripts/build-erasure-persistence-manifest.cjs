'use strict';
/**
 * D3b-6-5b-2 hardening-3：**构建期持久化写点清单生成器**（修 P0-1 / P0-3）。
 *
 * 复判 P0-1 的三处缺陷与修复
 *   ① 承诺不绑定嵌套内容（`JSON.stringify(v, Object.keys(v).sort())` 只过滤顶层键，
 *      实测不同 registry 得到同一 SHA）⇒ 改用**深层规范 JSON**（deep-canonical.cjs）；
 *   ② 提交的 vendor 清单是 `ok:false` 且 `--verify` 立即失败 ⇒ 重新生成真实清单；
 *   ③ 专项只验证临时文件、打包未接入 ⇒ 本模块导出 `assertManifestCurrent()`，
 *      由专项与打包脚本共同调用真实 vendor 清单。
 *
 * 复判 P0-3 的范围裁决（用户已选"整组豁免"的替代方案：**范围限定**）
 *   N-6 证明范围**只覆盖 file / triple-authoritative 生产路径**：
 *     - `electron` 根（Node 主进程与库）
 *     - `packages` 下各 src（kernel/存储层）
 *   `apps/web`（Browser 后端：localStorage/IndexedDB）**不进入本清单**。
 *   理由：hardDelete 只在 triple_authoritative 文件端开放；Browser 后端由既有的
 *   Browser hardDelete 禁入门保证永不作为执行后端。
 *   因此不再需要"文件头标记整文件豁免"——那是未证明的旁路（P0-3），已移除。
 *
 * 产物：`electron/vendor/erasure-persistence-manifest.json`
 *   - matrix_version
 *   - scope：明确记录扫描范围与排除范围（审计可见）
 *   - files[]：每个被扫描文件的 相对路径 + 内容 SHA-256 + 分类结果（裸写/逐行豁免/命中行）
 *   - registry_commitment / files_commitment / manifest_commitment（深层承诺）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { deepCommitment } = require('./deep-canonical.cjs');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const PWC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'persistence-write-classifier.cjs'));

/**
 * 扫描范围（**封闭**，逐个显式列出；新增根必须同时更新本表与清单）。
 * 注意：`apps` 被**有意排除**（见文件头 P0-3 裁决）。
 */
const SCAN_SCOPE = Object.freeze({
  roots: Object.freeze(['electron', 'packages']),
  excludedRoots: Object.freeze(['apps', 'docs', 'scripts']),
  excludedDirs: Object.freeze(['vendor', 'node_modules', 'dist', 'build', 'out',
    'coverage', 'docs', '__tests__', '__mocks__', 'fixtures', 'test', 'tests']),
  rationale: 'N-6 证明范围限于 file/triple-authoritative 生产路径；Browser 后端由既有禁入门保证',
});

/** 清单输出路径（随包固化） */
const MANIFEST_PATH = path.join(ROOT, 'electron', 'vendor', 'erasure-persistence-manifest.json');

/** 文件内容 SHA-256 */
function fileSha256(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

/**
 * 收集生产源文件；**根缺失/读失败/零文件必须报错**（不复用静默跳过的实现）。
 */
function collectProductionSources() {
  const scannedRoots = [];
  const files = [];
  for (const root of SCAN_SCOPE.roots) {
    const abs = path.join(ROOT, root);
    if (!fs.existsSync(abs)) {
      throw new Error('生产根缺失，拒绝生成清单（fail-closed）：' + root);
    }
    const before = files.length;
    const walk = (dir) => {
      const names = fs.readdirSync(dir); // 读失败直接抛出，不静默
      for (const n of names) {
        const p = path.join(dir, n);
        const st = fs.statSync(p);
        if (st.isDirectory()) { if (!SCAN_SCOPE.excludedDirs.includes(n)) walk(p); }
        else if (/\.(?:cjs|mjs|js|ts|tsx)$/.test(n)) files.push(p);
      }
    };
    walk(abs);
    if (files.length === before) {
      throw new Error('生产根未扫描到任何源文件，拒绝生成清单（fail-closed）：' + root);
    }
    scannedRoots.push({ root, files: files.length - before });
  }
  return { scannedRoots, files };
}

/**
 * 生成随包固化的写点清单（**每个文件一条记录**：路径 + 内容 SHA + 分类结果）。
 */
function generateManifest() {
  const { scannedRoots, files } = collectProductionSources();
  const records = [];
  const violations = [];

  for (const abs of files) {
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    const source = fs.readFileSync(abs, 'utf8');
    const res = PWC.findBareWrites(source, rel);
    const exemptLines = PWC.primitiveWrapperLines(source, path.basename(rel));
    const record = {
      path: rel,
      sha256: fileSha256(abs),
      bare_writes: res.bare.map((b) => ({ id: b.id, line: b.line })),
      primitive_exempt_lines: [...exemptLines].sort((a, b) => a - b),
      exempted: res.exempted === true,
    };
    records.push(record);
    for (const b of res.bare) violations.push({ path: rel, id: b.id, line: b.line });
  }

  records.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const registry = [...B.CACHE_PROVIDER_REGISTRY];
  const manifest = {
    schema: 'gp-erasure-persistence-manifest/v2',
    matrix_version: B.ERASURE_MATRIX_VERSION,
    scope: {
      roots: [...SCAN_SCOPE.roots],
      excluded_roots: [...SCAN_SCOPE.excludedRoots],
      excluded_dirs: [...SCAN_SCOPE.excludedDirs],
      rationale: SCAN_SCOPE.rationale,
      scanned_roots: scannedRoots,
      scanned_files: records.length,
    },
    not_materialized_kinds: [...B.CACHE_NOT_MATERIALIZED_KINDS],
    materialized_kinds: [...B.CACHE_MATERIALIZED_KINDS],
    registry_commitment: deepCommitment(registry),
    files_commitment: deepCommitment(records),
    ok: violations.length === 0,
    violations,
    files: records,
    generator: 'scripts/build-erasure-persistence-manifest.cjs',
  };
  manifest.manifest_commitment = deepCommitment({
    matrix_version: manifest.matrix_version,
    scope: manifest.scope,
    registry_commitment: manifest.registry_commitment,
    files_commitment: manifest.files_commitment,
    ok: manifest.ok,
  });
  return { manifest, verdict: { ok: violations.length === 0, violations } };
}

/** 写清单到随包固化路径 */
function writeManifest() {
  const { manifest, verdict } = generateManifest();
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
  return { manifest, verdict, path: MANIFEST_PATH };
}

/**
 * 校验**真实随包清单**是否仍然有效（过期即失败）。
 *
 * 与旧实现的差别：默认校验 `MANIFEST_PATH`（随包那份），不再只验临时文件。
 *
 * @param {string} [manifestPath]
 */

/**
 * D1 诊断：文件承诺不一致时，区分「内容真的改了」与「只是换行符不同」。
 *
 * 背景：仓库以 LF 存字节（`.gitattributes` 的 `eol=lf`），清单也记 LF 字节的 SHA。
 * 若某个编辑器/工具把工作区文件写成 CRLF，字节变了而逻辑没变 —— 旧报错只说
 * 「文件承诺过期」，看不出根因，干净克隆构建排障要花很久。这里**只做诊断**：
 * 逐字节比对这条闸门一个字节都不放松，仍然 fail-closed。
 */
function diagnoseFileCommitmentDrift(manifest, fresh) {
  const before = new Map((manifest.files || []).map((f) => [f.path, f.sha256]));
  const drifted = [];
  const changed = [];
  for (const rec of fresh.files || []) {
    const prev = before.get(rec.path);
    if (!prev || prev === rec.sha256) continue;
    const abs = path.join(ROOT, rec.path.split('/').join(path.sep));
    let lfSha = null;
    try {
      const buf = fs.readFileSync(abs);
      lfSha = crypto.createHash('sha256')
        .update(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
        .digest('hex');
    } catch (_) { /* 读不到就按内容变化处理 */ }
    if (lfSha === prev) drifted.push(rec.path);
    else changed.push(rec.path);
  }
  const added = (fresh.files || []).filter((f) => !before.has(f.path)).map((f) => f.path);
  const removed = [...before.keys()].filter((p) => !(fresh.files || []).some((f) => f.path === p));
  return { drifted, changed, added, removed };
}

function verifyManifest(manifestPath) {
  const p = manifestPath || MANIFEST_PATH;
  if (!fs.existsSync(p)) {
    throw new Error('写点清单缺失，拒绝放行（fail-closed）：' + p);
  }
  const manifest = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (manifest.ok !== true) {
    throw new Error('写点清单记录生成时存在违规（ok=false），拒绝放行');
  }
  if (manifest.matrix_version !== B.ERASURE_MATRIX_VERSION) {
    throw new Error('写点清单矩阵版本过期：清单=' + manifest.matrix_version
      + ' 当前=' + B.ERASURE_MATRIX_VERSION);
  }
  // 重算当前仓库的清单并逐项比对（深层承诺）
  const fresh = generateManifest().manifest;
  if (manifest.registry_commitment !== fresh.registry_commitment) {
    throw new Error('写点清单的 registry 承诺过期（provider registry 已变，请重生成清单）');
  }
  if (manifest.files_commitment !== fresh.files_commitment) {
    const d = diagnoseFileCommitmentDrift(manifest, fresh);
    let hint = '写点清单的文件承诺过期（生产写点/内容已变，请重生成清单）';
    if (d.drifted.length) {
      hint += '\n诊断：其中 ' + d.drifted.length + ' 个文件只是**换行符**不同（仓库以 LF 存字节，'
        + '工作区被写成了 CRLF）。这些文件不需要重新生成清单，把它们恢复成 LF 即可：\n  '
        + d.drifted.slice(0, 20).join('\n  ')
        + (d.drifted.length > 20 ? '\n  …共 ' + d.drifted.length + ' 个' : '')
        + '\n  修复：git checkout -- <上面这些路径>（或运行 node scripts/verify-line-endings.cjs --fix）';
    }
    if (d.changed.length) {
      hint += '\n诊断：' + d.changed.length + ' 个文件内容确有变化，需要重生成清单：\n  '
        + d.changed.slice(0, 20).join('\n  ');
    }
    if (d.added.length) hint += '\n诊断：新增生产源文件 ' + d.added.length + ' 个：' + d.added.slice(0, 10).join(', ');
    if (d.removed.length) hint += '\n诊断：清单里 ' + d.removed.length + ' 个文件已不存在：' + d.removed.slice(0, 10).join(', ');
    throw new Error(hint);
  }
  if (manifest.manifest_commitment !== fresh.manifest_commitment) {
    throw new Error('写点清单的整体承诺过期（范围或矩阵已变，请重生成清单）');
  }
  // 自洽性：清单内记录的承诺必须能被其自身内容重算
  const recomputed = deepCommitment({
    matrix_version: manifest.matrix_version,
    scope: manifest.scope,
    registry_commitment: manifest.registry_commitment,
    files_commitment: manifest.files_commitment,
    ok: manifest.ok,
  });
  if (recomputed !== manifest.manifest_commitment) {
    throw new Error('写点清单内部自洽性失败（manifest_commitment 无法由自身内容重算）');
  }
  return { manifest, fresh };
}

/**
 * **打包/CI 强制门**：清单必须存在、ok、且未过期。
 * 供 `--verify` CLI 与打包脚本共同调用；任一项不满足即抛错。
 */
function assertManifestCurrent(manifestPath) {
  return verifyManifest(manifestPath);
}

module.exports = {
  SCAN_SCOPE,
  MANIFEST_PATH,
  fileSha256,
  collectProductionSources,
  generateManifest,
  writeManifest,
  verifyManifest,
  assertManifestCurrent,
};

/* CLI：`node scripts/build-erasure-persistence-manifest.cjs [--verify]` */
if (require.main === module) {
  const verifyOnly = process.argv.includes('--verify');
  try {
    if (verifyOnly) {
      const r = assertManifestCurrent();
      console.log('MANIFEST_OK files=' + r.manifest.scope.scanned_files
        + ' roots=' + r.manifest.scope.scanned_roots.map((x) => x.root).join(',')
        + ' commitment=' + r.manifest.manifest_commitment.slice(0, 16));
    } else {
      const r = writeManifest();
      console.log('MANIFEST_WRITTEN ' + r.path
        + ' ok=' + r.verdict.ok
        + ' files=' + r.manifest.scope.scanned_files
        + ' violations=' + r.verdict.violations.length);
      if (!r.verdict.ok) {
        console.error('存在绕过门的裸持久化写点：');
        for (const v of r.verdict.violations.slice(0, 20)) {
          console.error('  ' + v.path + ':' + v.line + '  ' + v.id);
        }
        process.exit(1);
      }
    }
  } catch (e) {
    console.error('MANIFEST_FAIL: ' + (e && e.message ? e.message : String(e)));
    process.exit(1);
  }
}
