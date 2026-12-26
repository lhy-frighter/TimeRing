'use strict';
/**
 * CutoverManifest（M3·D2-1）——主进程独占的最小"切换启动凭证"。
 *
 * 关键边界（D2 v0.2 §3）：
 *  - 它不是业务对象、不依赖 JsonFileStorage/业务治理记录即可在启动最早期读取；
 *  - 当前 legacy 会话只把状态推进到 restart_required 并原子提交本凭证，**绝不在线改存储模式**；
 *  - 受控重启后，新主进程用本凭证 + MigrationLedger + staging/final 校验和做"三证一致"，
 *    全部一致才冻结为 file 会话；任一不符进入 recovery，不猜用哪个数据源。
 *
 * 落盘纪律：tmp → 写完 flush/close → 回读重算 SHA-256 → rename（Windows 有限重试）
 *           → 父目录 fsync（尽力）→ 重新读取正式文件再验签，全部通过才返回回执。
 * 规范化与校验和复用内核 canonicalJson/checksumOf（canonicalization_version=1）。
 */
const fs = require('fs');
const path = require('path');
const B = require('../../vendor/kernel-main.cjs');

const CUTOVER_MANIFEST_FILE = 'gp-cutover-manifest.json';
const MANIFEST_SCHEMA = 'gp-cutover-manifest-v1';
const ENVELOPE_SCHEMA = 'gp-cutover-envelope-v1';

function digestOf(manifest) {
  return B.checksumOf(manifest); // canonicalJson + sha256，canonicalization_version=1
}

/** 归一化为裸小写 64 位 hex（兼容内核 checksumOf 的 'sha256:' 前缀） */
function normSha(s) {
  return String(s).replace(/^sha256:/i, '').toLowerCase();
}
function isSha(s) { return /^[a-f0-9]{64}$/.test(normSha(s)); }

/**
 * 构造切换凭证（纯函数，不落盘）。finalChecksum 是 staging→final 的权威校验：
 * { objects_sha256, events_sha256, object_count, event_count }。
 */
function buildCutoverManifest(input) {
  const required = ['migrationId', 'sourceSnapshotId', 'sourceManifestHash', 'finalChecksum'];
  for (const k of required) {
    if (input[k] == null) throw new Error('CutoverManifest 缺字段：' + k);
  }
  const fc = input.finalChecksum;
  for (const k of ['objects_sha256', 'events_sha256', 'object_count', 'event_count']) {
    if (fc[k] == null) throw new Error('finalChecksum 缺字段：' + k);
  }
  if (!isSha(input.sourceManifestHash)) throw new Error('sourceManifestHash 应为 sha256');
  if (!isSha(fc.objects_sha256) || !isSha(fc.events_sha256)) {
    throw new Error('finalChecksum 应为 sha256');
  }
  const now = input.now || new Date().toISOString();
  return {
    schema: MANIFEST_SCHEMA,
    checksum_algorithm: B.CHECKSUM_ALGORITHM,       // 'sha256'
    canonicalization_version: B.CANONICALIZATION_VERSION, // 1
    migration_id: input.migrationId,
    source_snapshot_id: input.sourceSnapshotId,
    source_manifest_hash: normSha(input.sourceManifestHash),
    staging_sha256: input.stagingSha256 ? normSha(input.stagingSha256) : null,
    final_checksum: {
      objects_sha256: normSha(fc.objects_sha256),
      events_sha256: normSha(fc.events_sha256),
      object_count: fc.object_count,
      event_count: fc.event_count,
    },
    policy_version: 'gp-migration-v1',
    created_at: now,
    committed_at: now,
  };
}

/** 封套：凭证 + 对规范化凭证计算的 digest（验签用，自包含） */
function sealManifest(manifest) {
  return { schema: ENVELOPE_SCHEMA, manifest, digest: digestOf(manifest) };
}

/** Windows 下 rename 可能遇 EPERM/EBUSY/EACCES（杀软/索引器短暂占用），有限重试 */
function renameWithRetry(src, dst, attempts = 8) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { fs.renameSync(src, dst); return; }
    catch (e) {
      lastErr = e;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      const wait = 30 * (i + 1);
      const until = Date.now() + wait;
      // 同步短等待（迁移维护态，主进程阻塞可接受）
      // eslint-disable-next-line no-unmodified-loop-condition
      while (Date.now() < until) { /* busy wait ≤240ms */ }
    }
  }
  throw lastErr;
}

/** 尽力 fsync 父目录（Windows 不支持目录 fsync，忽略已知错误） */
function fsyncDir(dir) {
  let fh;
  try {
    fh = fs.openSync(dir, 'r');
    fs.fsyncSync(fh);
  } catch {
    // ENOTSUP/EACCES/EPERM（Windows）等：rename 已落盘，目录 fsync 仅增强保证
  } finally {
    if (fh != null) { try { fs.closeSync(fh); } catch { /* ignore */ } }
  }
}

/**
 * 原子提交切换凭证。返回 { ok, file, digest, bytes }；任一步失败抛错且不留半正式文件。
 */
function writeCutoverManifestAtomic(dataDir, manifest) {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  const finalPath = path.join(dataDir, CUTOVER_MANIFEST_FILE);
  const tmpPath = path.join(dataDir, CUTOVER_MANIFEST_FILE + '.tmp');
  const envelope = sealManifest(manifest);
  const body = B.canonicalJson(envelope); // 确定性序列化，避免键序漂移

  // 1) 写 tmp 并 flush/close
  const fh = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fh, body);
    fs.fsyncSync(fh);
  } finally {
    fs.closeSync(fh);
  }
  // 2) 回读 tmp 并验证封套 digest
  const reread = fs.readFileSync(tmpPath, 'utf8');
  let parsed;
  try { parsed = JSON.parse(reread); } catch { throw new Error('cutover tmp 回读不是合法 JSON'); }
  if (digestOf(parsed.manifest) !== envelope.digest) {
    throw new Error('cutover tmp 回读校验不一致');
  }
  // 3) 原子替换 + 父目录 fsync
  renameWithRetry(tmpPath, finalPath);
  fsyncDir(dataDir);
  // 4) 重新读取正式文件再验签（rename 后、回执前）
  const finalRaw = fs.readFileSync(finalPath, 'utf8');
  const finalEnv = JSON.parse(finalRaw);
  if (digestOf(finalEnv.manifest) !== envelope.digest) {
    throw new Error('cutover 正式文件回读验签失败');
  }
  return { ok: true, file: finalPath, digest: envelope.digest, bytes: Buffer.byteLength(body, 'utf8') };
}

/**
 * 读取并验签切换凭证。永不抛错（启动路径），返回 {ok,reason} / {ok,manifest,digest}。
 */
function readCutoverManifest(dataDir) {
  const p = path.join(dataDir, CUTOVER_MANIFEST_FILE);
  if (!fs.existsSync(p)) return { ok: false, reason: 'absent' };
  let env;
  try { env = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return { ok: false, reason: 'unreadable' }; }
  if (!env || env.schema !== ENVELOPE_SCHEMA || !env.manifest) return { ok: false, reason: 'bad_envelope' };
  if (env.manifest.schema !== MANIFEST_SCHEMA) return { ok: false, reason: 'bad_manifest_schema' };
  let recomputed;
  try { recomputed = digestOf(env.manifest); } catch { return { ok: false, reason: 'undigestable' }; }
  if (recomputed !== env.digest) return { ok: false, reason: 'digest_mismatch' };
  return { ok: true, manifest: env.manifest, digest: env.digest };
}

/**
 * 三证一致校验（新会话启动）：凭证 vs MigrationLedger vs staging/final 校验和。
 * @param {object} manifest readCutoverManifest 通过的 manifest
 * @param {object} ledger   migration_ledger 对象（新会话时应为 restart_required）
 * @param {object} staging  {objects_sha256,events_sha256,object_count,event_count}
 * @returns {{ok:boolean,mismatches:string[]}}
 */
function verifyCutoverTriple(manifest, ledger, staging) {
  const mismatches = [];
  if (!ledger || ledger.type !== 'migration_ledger') mismatches.push('ledger_missing');
  if (ledger) {
    if (ledger.migration_id !== manifest.migration_id) mismatches.push('migration_id');
    if (ledger.source_snapshot_id !== manifest.source_snapshot_id) mismatches.push('source_snapshot_id');
    if ((ledger.source_manifest_hash || '').toLowerCase() !== manifest.source_manifest_hash) {
      mismatches.push('source_manifest_hash');
    }    // 新会话承接：当前会话停在 restart_required；已验证过的 cutover_verified 也允许（幂等再启）
    if (!['restart_required', 'cutover_verified', 'legacy_retention', 'completed'].includes(ledger.current_stage)) {
      mismatches.push('ledger_stage:' + ledger.current_stage);
    }
  }
  if (staging) {
    const fc = manifest.final_checksum;
    if (staging.objects_sha256 != null && normSha(staging.objects_sha256) !== fc.objects_sha256) mismatches.push('objects_checksum');
    if (staging.events_sha256 != null && normSha(staging.events_sha256) !== fc.events_sha256) mismatches.push('events_checksum');
    if (staging.object_count != null && staging.object_count !== fc.object_count) mismatches.push('object_count');
    if (staging.event_count != null && staging.event_count !== fc.event_count) mismatches.push('event_count');
  } else {
    mismatches.push('staging_missing');
  }
  return { ok: mismatches.length === 0, mismatches };
}

module.exports = {
  CUTOVER_MANIFEST_FILE,
  MANIFEST_SCHEMA,
  ENVELOPE_SCHEMA,
  buildCutoverManifest,
  sealManifest,
  writeCutoverManifestAtomic,
  readCutoverManifest,
  verifyCutoverTriple,
  digestOf,
};
