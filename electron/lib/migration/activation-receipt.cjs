'use strict';
/**
 * D3a-3-4 激活提交器薄封装（设计 v0.2.2 §3/§5/§7）：
 *
 *  - persistent activation-journal.json 的严格信封读写（解析复用 kernel
 *    parseActivationJournalEvidence，两后端共用同一严格 Schema，禁止 CJS 手工摘字段）；
 *  - prepared journal 原子落盘（tmp→fsync→回读→rename→fsyncDir），activation_id 在
 *    payload/stage 之前冻结，崩溃重跑复用盘上 id；
 *  - route 六源快照采集（hex64 无前缀，经 kernel SourceSnapshotSchema 严格校验）；
 *  - 激活后 storage-meta / 三层清单 / Receipt 封套 / committed journal 的确定性文本构造。
 *
 * 本模块不感知事务、不做密封、不做激活决策（决策在 activation-coordinator.cjs）。
 * 所有写盘函数同步 fsync；只允许写固定根文件名。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');

const JOURNAL_ENVELOPE_VERSION = 1; // 与 kernel ACTIVATION_JOURNAL_ENVELOPE_VERSION 一致
const DATA_FILE_VERSION = 2; // 与 JsonFileStorage / offline-shadow-reader 磁盘包装一致
const TRIPLE_LEDGER_FORMAT_VERSION = 2;

function activationError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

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
    // ENOTSUP/EACCES/EPERM（Windows）：rename 已落盘，目录 fsync 仅增强保证
  } finally {
    if (fh != null) { try { fs.closeSync(fh); } catch { /* ignore */ } }
  }
}

/**
 * 原子写固定根文件：tmp(open 'w'+write+fsync)→回读比对→rename→fsyncDir。
 * 回读内容必须与待写文本逐字节一致，否则删除 tmp 并抛错（不留半正式文件）。
 */
function writeFileAtomicFsync(file, text) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.activation.tmp';
  const fh = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fh, text);
    fs.fsyncSync(fh);
  } finally {
    fs.closeSync(fh);
  }
  const reread = fs.readFileSync(tmp, 'utf8');
  if (reread !== text) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw activationError('ERR_ACTIVATION_ATOMIC_WRITE', 'tmp 回读与待写文本不一致：' + path.basename(file));
  }
  renameWithRetry(tmp, file);
  fsyncDir(dir);
}

function removeFileAtomic(file) {
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  fsyncDir(path.dirname(file));
  return true;
}

/** persistent journal 信封文本：{version:1,data:{phase,activation_id}}（严格两键） */
function journalEnvelopeText(phase, activationId) {
  if (phase !== 'prepared' && phase !== 'committed') {
    throw activationError('ERR_ACTIVATION_INVALID_STATE', 'journal phase 仅允许 prepared/committed：' + String(phase));
  }
  if (typeof activationId !== 'string' || !activationId) {
    throw activationError('ERR_ACTIVATION_INVALID_STATE', 'journal 缺少 activation_id');
  }
  return JSON.stringify({ version: JOURNAL_ENVELOPE_VERSION, data: { phase, activation_id: activationId } }, null, 2);
}

/**
 * 只读解析 persistent activation journal。
 * @returns {null|{phase:'prepared'|'committed'|'malformed', activation_id:string|null}}
 *   null=文件不存在；malformed=文件存在但原文不合法（调用方须进入 recovery，不得删除）
 */
function readPersistentJournal(dataDir) {
  const file = path.join(dataDir, B.ACTIVATION_JOURNAL_FILE);
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { phase: 'malformed', activation_id: null };
  }
  const evidence = B.parseActivationJournalEvidence(raw, 'file');
  return { phase: evidence.phase, activation_id: evidence.activation_id };
}

/**
 * 在 payload/stage 之前冻结 activation_id（v0.2.2 §3）。
 *  - journal 不存在：生成随机 UUID 并原子写 prepared；
 *  - 已存在 prepared：复用同一 id（崩溃重跑幂等）；expectedActivationId 给出时必须相等；
 *  - 已存在 committed：返回 already_committed，调用方不得重跑密封/事务；
 *  - malformed：fail-closed，交恢复协调器。
 * @returns {{activationId:string, reused:boolean, committed:boolean}}
 */
function acquirePreparedActivation(dataDir, expectedActivationId) {
  const existing = readPersistentJournal(dataDir);
  if (existing && existing.phase === 'malformed') {
    throw activationError('ERR_ACTIVATION_JOURNAL_MALFORMED',
      'activation-journal.json 原文不合法，进入恢复流程，不自动删除或覆盖');
  }
  if (existing && existing.phase === 'committed') {
    if (expectedActivationId && existing.activation_id !== expectedActivationId) {
      throw activationError('ERR_ACTIVATION_IDENTITY_CONFLICT',
        '已 committed 的 activation_id 与调用方期望不一致');
    }
    return { activationId: existing.activation_id, reused: true, committed: true };
  }
  if (existing && existing.phase === 'prepared') {
    if (expectedActivationId && existing.activation_id !== expectedActivationId) {
      throw activationError('ERR_ACTIVATION_IDENTITY_CONFLICT',
        `prepared activation_id=${existing.activation_id} 与期望 ${expectedActivationId} 冲突，零修改拒绝`);
    }
    return { activationId: existing.activation_id, reused: true, committed: false };
  }
  const activationId = (typeof expectedActivationId === 'string' && expectedActivationId)
    ? expectedActivationId
    : crypto.randomUUID();
  writeFileAtomicFsync(
    path.join(dataDir, B.ACTIVATION_JOURNAL_FILE),
    journalEnvelopeText('prepared', activationId),
  );
  return { activationId, reused: false, committed: false };
}

/** 删除 persistent journal（abort 最后一步；幂等），返回是否实际删除 */
function removePersistentJournal(dataDir) {
  return removeFileAtomic(path.join(dataDir, B.ACTIVATION_JOURNAL_FILE));
}

/** 读取 storage-meta.json 的 {version,data}（严格包装） */
function readStorageMetaWrap(dataDir) {
  const file = path.join(dataDir, B.META_FILE);
  if (!fs.existsSync(file)) {
    throw activationError('ERR_ACTIVATION_SOURCE_MISSING', `${B.META_FILE} 不存在，无法激活`);
  }
  let wrap;
  try {
    wrap = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw activationError('ERR_ACTIVATION_SOURCE_UNREADABLE', `${B.META_FILE} 无法解析: ${e.message}`);
  }
  if (!wrap || typeof wrap !== 'object' || Array.isArray(wrap) || wrap.version !== DATA_FILE_VERSION
    || !wrap.data || typeof wrap.data !== 'object' || Array.isArray(wrap.data)) {
    throw activationError('ERR_ACTIVATION_SOURCE_UNREADABLE', `${B.META_FILE} 不是 {version:2,data} 包装`);
  }
  return wrap;
}

/**
 * 采集 route 六源快照（只读、零修改）。
 * 世代头取自 storage-meta.data（generation/nextEventSeq）。结果经 kernel
 * SourceSnapshotSchema 严格校验：route 判别、恰好六键、hex64 无前缀、蛇形命名。
 * 唯一允许的缺失：B 路由的 event-alignment-stubs.json（hash=null）——空包装只能作为
 * 激活事务的目标产物生成，绝不在 prepared journal/事务之前预写权威源（hardening P0-1）。
 * 其余五源（B）/六源（A）缺失一律 ERR_ACTIVATION_SOURCE_MISSING。
 */
function captureRouteSnapshot(dataDir, route) {
  const files = route === 'a_first_cutover' ? B.A_ROUTE_SOURCE_FILES : B.B_ROUTE_SOURCE_FILES;
  const hashes = {};
  for (const name of files) {
    const p = path.join(dataDir, name);
    if (!fs.existsSync(p)) {
      if (route === 'b_shadow_promotion' && name === B.STUBS_FILE) {
        hashes[name] = null;
        continue;
      }
      throw activationError('ERR_ACTIVATION_SOURCE_MISSING', `激活六源缺少 ${name}`);
    }
    hashes[name] = sha256Bytes(fs.readFileSync(p));
  }
  const meta = readStorageMetaWrap(dataDir).data;
  if (!Number.isInteger(meta.generation) || meta.generation < 0
    || !Number.isInteger(meta.nextEventSeq) || meta.nextEventSeq < 0) {
    throw activationError('ERR_ACTIVATION_SOURCE_UNREADABLE',
      'storage-meta 缺少合法 generation/nextEventSeq');
  }
  const snapshot = {
    route,
    generation: meta.generation,
    next_event_seq: meta.nextEventSeq,
    hashes,
  };
  const parsed = B.SourceSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    throw activationError('ERR_ACTIVATION_SNAPSHOT_INVALID',
      'source_snapshot 未通过严格 Schema：' + (parsed.error.issues[0]?.message ?? ''));
  }
  return parsed.data;
}

/** 普通 {version:2,data} 磁盘包装文本（links/bodies/stubs） */
function wrappedDataText(data) {
  return JSON.stringify({ version: DATA_FILE_VERSION, data }, null, 2);
}

/** 信封清单文本：triple 权威态必须带信封层 ledger_format_version=2（一致性副本） */
function envelopesText(envelopes) {
  return JSON.stringify({
    version: DATA_FILE_VERSION,
    data: envelopes,
    ledger_format_version: TRIPLE_LEDGER_FORMAT_VERSION,
  }, null, 2);
}

/** committed journal 文本（激活事务 10 个写目标之一） */
function committedJournalText(activationId) {
  return journalEnvelopeText('committed', activationId);
}

/** Receipt 封套文本（digest 对不含 digest 的 receipt 计算，无自引用） */
function receiptEnvelopeText(envelope) {
  return JSON.stringify(envelope, null, 2);
}

/**
 * 构造激活后的 storage-meta 文本：
 *  - 世代头 generation=g+1、nextEventSeq=n（不变）；
 *  - 完整激活元组全有、旧 dual_body_* 两字段置 null；
 *  - ledger_format_version=2、ledger_mode='triple_authoritative'、receipt_ref 落位；
 *  - 其余业务字段（nextObjectSeq/objectSeq/idem/idemErased 及同版本既有键）原样保留。
 */
function buildPostActivationMetaText(currentWrap, input) {
  const data = Object.assign({}, currentWrap.data);
  data.generation = input.generation;
  data.nextEventSeq = input.nextEventSeq;
  data.dual_body_activation_generation = null;
  data.dual_body_activated_at = null;
  data.activation_id = input.activationId;
  data.activated_at = input.activatedAt;
  data.activation_generation_exclusive = input.activationGenerationExclusive;
  data.activation_event_seq_exclusive = input.activationEventSeqExclusive;
  data.receipt_ref = input.receiptRef;
  data.ledger_format_version = TRIPLE_LEDGER_FORMAT_VERSION;
  data.ledger_mode = 'triple_authoritative';
  return JSON.stringify({ version: DATA_FILE_VERSION, data }, null, 2);
}

module.exports = {
  DATA_FILE_VERSION,
  TRIPLE_LEDGER_FORMAT_VERSION,
  activationError,
  sha256Bytes,
  renameWithRetry,
  fsyncDir,
  writeFileAtomicFsync,
  readPersistentJournal,
  acquirePreparedActivation,
  removePersistentJournal,
  readStorageMetaWrap,
  captureRouteSnapshot,
  wrappedDataText,
  envelopesText,
  committedJournalText,
  receiptEnvelopeText,
  buildPostActivationMetaText,
};
