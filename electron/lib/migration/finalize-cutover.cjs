'use strict';
/**
 * staging → final 落位（M3·D2-5，D2 v0.2 §3/§9）。
 *
 * 新会话（受控重启后）才执行本模块：把 staging 已验证内容物化为 JsonFileStorage 文件格式
 * （{version:2,data:...}），并在最后从磁盘回读、重算校验和，与 CutoverManifest.final_checksum 对齐。
 *
 * 崩溃安全：prepared 标记 → 全部 tmp → fsync → 逐个 rename → committed 标记；
 * 重启时 recoverFinalize：文件齐全且哈希一致则收敛为 committed，否则清掉半成品报不完整（交 recovery）。
 * 正式 final 必须为空（target_not_empty 由 D2-0/D2-4 准入把关，这里再守一次）。
 */
const fs = require('fs');
const path = require('path');
const Gate = require('../erasure/persistence-gate.cjs');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');

const DATA_FILE_VERSION = 2; // 与 JsonFileStorage 保持一致
const FINALIZE_STATE_FILE = '.finalize-state.json';

function envelope(data) { return { version: DATA_FILE_VERSION, data }; }
function shaText(text) { return crypto.createHash('sha256').update(text, 'utf8').digest('hex'); }
function shaCanonical(value) { return shaText(B.canonicalJson(value)); }

function fsyncFile(file) {
  let fh;
  try { fh = fs.openSync(file, 'r'); fs.fsyncSync(fh); } catch { /* best effort */ } finally {
    if (fh != null) { try { fs.closeSync(fh); } catch { /* ignore */ } }
  }
}
function renameRetry(src, dst, attempts = 8) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { fs.renameSync(src, dst); return; } catch (e) {
      last = e;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      const until = Date.now() + 30 * (i + 1);
      // eslint-disable-next-line no-unmodified-loop-condition
      while (Date.now() < until) { /* ≤240ms 同步短等 */ }
    }
  }
  throw last;
}

function isoTimestamp(ts) {
  if (typeof ts === 'number') return new Date(ts).toISOString();
  return ts;
}

// RFC4122 v5（SHA-1 命名空间派生）：同一迁移内同一旧事件永远得到同一 target id，
// 这样 final 形态校验和在"提交凭证的当前会话"与"重启后落位的新会话"之间完全确定。
// D3a-3-1 hardening P0-1：禁止本地第二套算法，统一复用 kernel bundle 的唯一 RFC v5 实现
// （packages/kernel/src/schema/name-uuid.ts）；命名空间与 LEGACY_MIGRATION_ID_NAMESPACE 同值。
const V5_NAMESPACE = '9f1c3b7a-4d2e-4a6f-8b0c-1d2e3f405162';
function uuidv5(name) {
  return B.uuidV5(V5_NAMESPACE, name);
}

/**
 * 把 staging live 事件确定性映射为正式 LedgerEvent（v5 派生 target id、保物理序、旁存 legacy 索引）。
 * 任何一条过不了 LedgerEventSchema 都阻断落位（计数必须与 assembled 一致，不静默丢事件）。
 */
function buildFinalEvents(liveEvents, migrationId) {
  return liveEvents.map((e, i) => {
    const legacyKey = e.legacy_event_id != null ? String(e.legacy_event_id) : ('idx:' + i);
    const candidate = {
      id: uuidv5(String(migrationId) + ':' + legacyKey),
      event_type: e.event_type,
      object_id: e.object_id,
      object_type: e.object_type,
      timestamp: isoTimestamp(e.timestamp),
      actor: e.actor,
      source: e.source,
      payload: { migrated_from_legacy: true, legacy_event_id: e.legacy_event_id ?? null, legacy_index: e.legacy_index ?? null },
      idempotency_key: null,
      proposal_id: null,
    };
    const parsed = B.LedgerEventSchema.safeParse(candidate);
    if (!parsed.success) {
      const err = new Error('旧事件无法映射为正式 LedgerEvent，阻断 final 落位');
      err.code = 'ERR_FINAL_EVENT_INVALID';
      err.legacy_event_id = e.legacy_event_id ?? null;
      err.issues = parsed.error.issues.map((x) => ({ code: x.code, path: x.path.join('.'), message: x.message }));
      throw err;
    }
    return parsed.data;
  });
}

/** 计算 final 形态校验和（D2-4 凭证与 D2-5 落位共用，保证三证一致可复算） */
function computeFinalChecksums(objects, liveEvents, migrationId) {
  const finalEvents = buildFinalEvents(liveEvents, migrationId);
  return {
    objects_sha256: shaCanonical(objects),
    events_sha256: shaCanonical(finalEvents),
    object_count: objects.length,
    event_count: finalEvents.length,
  };
}

function finalTexts(objects, events) {
  const objectSeq = {};
  objects.forEach((o, i) => { objectSeq[o.id] = i; });
  return {
    'raw-materials.json': JSON.stringify(envelope(objects), null, 2),
    'event-ledger.json': JSON.stringify(envelope(events), null, 2),
    'storage-meta.json': JSON.stringify(envelope({
      generation: 0,
      nextEventSeq: events.length,
      nextObjectSeq: objects.length,
      objectSeq,
      idem: {},
    }), null, 2),
  };
}

// D3a-3-3A：A 类首次 cutover 同步生成三层 shadow/staging（只准备、不激活）。
// 正文只来自 D2 archive（内联 final 事件仅带迁移标记、无正文）；身份复用唯一 RFC v5，
// 因此三层信封 event_id 与内联 target id 逐字节一致，shadow 并行态加载可逐条闭合。
// 这里不写顶层 ledger_format_version、不写激活元组/activation journal/stubs/proposals。
const SHADOW_FILES = ['event-envelopes.json', 'event-links.json', 'event-bodies.json'];
// A 类 cutover 一次落位的全部六文件（三业务 + 三 shadow）；finalize state 只允许引用这些名字
const SIX_FILES = ['raw-materials.json', 'event-ledger.json', 'storage-meta.json', ...SHADOW_FILES];
const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// .finalize-state.json 允许的全部顶层字段（等价 .strict()）：materializeFinal 写
// phase/files/migration_id/at，prepared→committed 幂等收敛时额外写 recovered_at；其余一律拒绝。
const FINALIZE_STATE_KEYS = ['phase', 'files', 'migration_id', 'at', 'recovered_at'];
function finalizeStateError(code, msg) { const e = new Error(msg); e.code = code; return e; }
/**
 * 严格校验 .finalize-state.json 形状（fail-closed，校验本身零 FS 写入）。
 * 文件名白名单杜绝 ../、绝对路径与未知文件；哈希必须是 64 位小写十六进制；phase 仅 prepared/committed；
 * 顶层字段封闭（未知字段拒绝）；migration_id 必填且为合法 UUID（缺失/null 一律拒绝）。
 * 六文件集合必须与 SIX_FILES 精确相等：materializeFinal 在 rename 前就一次性算好全部六文件哈希写入
 * state，因此任何真实 state 都列全六文件；只列子集或多列都不可能由本写入器产生，一律判为损坏/伪造。
 * 返回 null 表示形状合法，否则返回稳定错误码字符串。
 */
function validateFinalizeStateShape(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return 'state_not_object';
  for (const k of Object.keys(state)) {
    if (!FINALIZE_STATE_KEYS.includes(k)) return 'unknown_state_field:' + k;
  }
  if (state.phase !== 'prepared' && state.phase !== 'committed') return 'bad_phase';
  if (!state.files || typeof state.files !== 'object' || Array.isArray(state.files)) return 'files_not_object';
  const keys = Object.keys(state.files);
  // 六文件集合精确相等：数量一致、每个 SIX_FILES 都在、无多余（多余由下面 illegal_file 再兜底）
  const exactSix = keys.length === SIX_FILES.length && SIX_FILES.every((f) => keys.includes(f));
  if (!exactSix) return 'files_set_mismatch';
  for (const k of keys) {
    if (!SIX_FILES.includes(k)) return 'illegal_file:' + k; // 同时拦截 ../、绝对路径、未知文件
    if (typeof state.files[k] !== 'string' || !SHA256_RE.test(state.files[k])) return 'bad_sha:' + k;
  }
  // migration_id 必填且必须是合法 UUID：缺失/null/空串/非法格式都拒绝，不允许无主 state 被恢复
  if (typeof state.migration_id !== 'string' || !UUID_RE.test(state.migration_id)) {
    return 'bad_migration_id';
  }
  return null;
}
function buildCutoverShadow(liveEvents, archive, migrationId) {
  // P0 closeout：CJS 公共入口必须显式拒绝 null/缺失/非数组，不能用 `|| []` 静默置空后
  // 让 kernel 的非数组 fail-closed 形同虚设（archive=null/liveEvents=null 必须在此被挡住）。
  if (!Array.isArray(liveEvents) || !Array.isArray(archive)) {
    throw finalizeStateError('ERR_FINAL_INPUT_INVALID',
      'buildCutoverShadow 要求 liveEvents 与 archive 都是数组（null/缺失/非数组一律拒绝，不静默置空）');
  }
  const shadow = B.buildFirstCutoverShadow({
    migrationId: String(migrationId),
    liveEvents,
    archive,
  });
  if (!shadow.ok) {
    const codes = Array.from(new Set(shadow.blocking.map((x) => x.reason_code))).join(',');
    const e = new Error('A 类首迁三层 shadow 存在阻断项，拒绝落位：' + codes);
    e.code = 'ERR_CUTOVER_SHADOW_BLOCKED';
    e.blocking = shadow.blocking.map((x) => ({
      legacy_index: x.legacy_index, stage: x.stage, reason_code: x.reason_code,
    }));
    throw e;
  }
  return shadow;
}
function shadowTexts(shadow) {
  return {
    'event-envelopes.json': JSON.stringify(envelope(shadow.envelopes), null, 2),
    'event-links.json': JSON.stringify(envelope(shadow.links), null, 2),
    'event-bodies.json': JSON.stringify(envelope(shadow.bodies), null, 2),
  };
}
function shadowTextHashes(texts) {
  return Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, shaText(v)]));
}

/**
 * 崩溃恢复：收敛或清理半成品。
 * 严格 fail-closed：state 形状非法（../、绝对路径、未知文件、非法 SHA、错误 migration id、伪 committed）
 * 时**不做任何 FS 修改**直接抛错（交恢复协调器），绝不按 state 里的名字删除正式文件；
 * phase==='committed' 必须重新核验全部六文件齐备且哈希一致，不能仅凭状态字段放行。
 * @param {string} finalDir
 * @param {string=} expectedMigrationId 若提供，state.migration_id 必须与之相等
 */
function recoverFinalize(finalDir, expectedMigrationId) {
  const stateFile = path.join(finalDir, FINALIZE_STATE_FILE);
  if (!fs.existsSync(stateFile)) return { recovered: false, phase: 'none' };
  let state;
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch {
    // 截断/损坏 JSON：不删除、不改写任何文件，稳定返回 unreadable 交恢复协调器（零修改）
    return { recovered: false, phase: 'unreadable', code: 'ERR_FINALIZE_STATE_UNREADABLE' };
  }
  // 形状非法：零修改 fail-closed（不删任何正式文件、也不改写 state）
  const shapeErr = validateFinalizeStateShape(state);
  if (shapeErr) throw finalizeStateError('ERR_FINALIZE_STATE_INVALID', 'finalize state 非法，拒绝自动恢复（正式文件保持不变）：' + shapeErr);
  if (expectedMigrationId && state.migration_id !== expectedMigrationId) {
    throw finalizeStateError('ERR_FINALIZE_STATE_INVALID', 'finalize state migration_id 与当前迁移不一致，拒绝自动恢复');
  }
  // validateFinalizeStateShape 已保证 names 恰好是 SIX_FILES 全集（安全 basename、哈希格式合法）
  const names = Object.keys(state.files);
  // 磁盘上六文件是否全部存在且哈希与 state 一致（缺件/哈希不符即 false）
  const allMatch = names.every((name) => {
    const p = path.join(finalDir, name);
    return fs.existsSync(p) && shaText(fs.readFileSync(p, 'utf8')) === state.files[name];
  });
  if (state.phase === 'committed') {
    // committed 是最后一步，必须六文件齐备且全部哈希一致；否则是损坏/伪 committed，零修改抛错
    if (allMatch) return { recovered: true, phase: 'committed' };
    throw finalizeStateError('ERR_FINALIZE_COMMITTED_INVALID',
      'committed 状态未通过全部六文件重核（缺件/哈希不符），拒绝凭状态字段放行，正式文件保持不变');
  }
  if (allMatch) {
    // prepared 且六文件已全部 rename 到位：幂等收敛为 committed
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（migration_artifacts 组）
    Gate.getDefaultPersistenceGate().writeAtomic(
      Gate.getTarget('migration_artifacts'),
      stateFile,
      JSON.stringify({ ...state, phase: 'committed', recovered_at: new Date().toISOString() }),
    );
    return { recovered: true, phase: 'committed' };
  }
  // 形状合法（state 列全六文件）但磁盘只有部分/哈希不符：这是 materialize 中途崩溃留下的合法半成品，
  // 清理这些已知文件与 tmp 后可重落。注意：state 只列子集的情形已在 shape 校验阶段零修改拒绝，不会到这里。
  for (const name of names) {
    for (const f of [name, name + '.finalize.tmp']) { try { fs.rmSync(path.join(finalDir, f), { force: true }); } catch { /* ignore */ } }
  }
  fs.rmSync(stateFile, { force: true });
  return { recovered: false, phase: 'incomplete_cleared' };
}

/**
 * 物化 final。入参 objects/events 为 staging 装载结果；assembled 为 assemble 报告（计数/校验和基准）。
 * 幂等：已落位且与 assembled 一致时直接返回 {idempotent:true}。
 */
function materializeFinal(finalDir, objects, liveEvents, assembled, opts) {
  // P0 closeout：公共入口显式拒绝 null/缺失/非数组入参（不依赖 .map 抛原生 TypeError），
  // 且 A 类 cutover 必须携带合法 UUID migrationId（state 不允许写 null migration_id）。
  if (!Array.isArray(objects) || !Array.isArray(liveEvents)) {
    throw finalizeStateError('ERR_FINAL_INPUT_INVALID', 'materializeFinal 要求 objects 与 liveEvents 都是数组');
  }
  const archive = opts && opts.archive;
  if (!Array.isArray(archive)) {
    throw finalizeStateError('ERR_FINAL_INPUT_INVALID', 'materializeFinal 要求 opts.archive 为数组（null/缺失拒绝）');
  }
  const migId = opts && opts.migrationId;
  if (typeof migId !== 'string' || !UUID_RE.test(migId)) {
    throw finalizeStateError('ERR_FINAL_INPUT_INVALID', 'materializeFinal 要求合法 UUID migrationId（缺失/null 拒绝）');
  }
  // D3b-6-5b-2 hardening-2：经 PersistenceGate mkdir 入口（migration_artifacts 组）
  Gate.getDefaultPersistenceGate().mkdirP(
      Gate.getTarget('migration_artifacts'), finalDir);
  // final 必须为空：六文件任一已存在非空数据（数组非空，或对象含键）即 target_not_empty，
  // 不隐式合并、不被单个残留 shadow/meta 文件绕过（.finalize-state 是本模块自身状态，不在此列）
  for (const name of SIX_FILES) {
    const p = path.join(finalDir, name);
    if (fs.existsSync(p)) {
      try {
        const env = JSON.parse(fs.readFileSync(p, 'utf8'));
        const d = env.data;
        const nonEmpty = Array.isArray(d) ? d.length > 0
          : (d && typeof d === 'object' && Object.keys(d).length > 0);
        if (nonEmpty) {
          const e = new Error('final 已存在业务数据，拒绝落位（正式迁移不做隐式合并）：' + name);
          e.code = 'target_not_empty'; throw e;
        }
      } catch (e) {
        if (e.code === 'target_not_empty') throw e;
        const x = new Error('final 存在无法解析的业务文件：' + name); x.code = 'ERR_FINAL_UNREADABLE'; throw x;
      }
    }
  }
  const events = buildFinalEvents(liveEvents, migId);
  if (events.length !== assembled.event_count) {
    const e = new Error(`final 事件数 ${events.length} 与 assembled ${assembled.event_count} 不一致`);
    e.code = 'ERR_FINAL_COUNT_MISMATCH'; throw e;
  }
  if (objects.length !== assembled.object_count) {
    const e = new Error(`final 对象数 ${objects.length} 与 assembled ${assembled.object_count} 不一致`);
    e.code = 'ERR_FINAL_COUNT_MISMATCH'; throw e;
  }
  const texts = finalTexts(objects, events);
  // D3a-3-3A：三层 shadow 与对象/内联/meta 在同一个 prepared→tmp→rename→committed 周期落位
  const shadow = buildCutoverShadow(liveEvents, archive, migId);
  const sTexts = shadowTexts(shadow);
  // 身份对齐硬断言：每条三层信封 event_id 必须等于同位置内联 target id（无 stubs、不重不缺）
  events.forEach((ev, i) => {
    const env = shadow.envelopes[i];
    if (!env || env.event_id !== ev.id) {
      const e = new Error('A 类首迁三层信封与内联 target id 未逐一对齐，拒绝落位');
      e.code = 'ERR_CUTOVER_SHADOW_MISALIGNED'; throw e;
    }
  });
  if (shadow.envelopes.length !== events.length) {
    const e = new Error('A 类首迁三层信封数与内联事件数不一致');
    e.code = 'ERR_CUTOVER_SHADOW_MISALIGNED'; throw e;
  }
  Object.assign(texts, sTexts);
  const shadowHashes = shadowTextHashes(sTexts);
  const hashes = Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, shaText(v)]));

  // 1) prepared
  const stateFile = path.join(finalDir, FINALIZE_STATE_FILE);
  const stateBase = { files: hashes, migration_id: migId, at: (opts && opts.at) || new Date().toISOString() };
  // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（migration_artifacts 组）
  Gate.getDefaultPersistenceGate().writeAtomic(
      Gate.getTarget('migration_artifacts'), stateFile, JSON.stringify({ phase: 'prepared', ...stateBase }),
  );
  // 2) tmp + fsync
  for (const [name, text] of Object.entries(texts)) {
    const tmp = path.join(finalDir, name + '.finalize.tmp');
    const fh = fs.openSync(tmp, 'w');
    try { fs.writeSync(fh, text); fs.fsyncSync(fh); } finally { fs.closeSync(fh); }
  }
  // 3) rename
  for (const name of Object.keys(texts)) {
    renameRetry(path.join(finalDir, name + '.finalize.tmp'), path.join(finalDir, name));
    fsyncFile(path.join(finalDir, name));
  }
  // 4) committed
  // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（migration_artifacts 组）
  Gate.getDefaultPersistenceGate().writeAtomic(
      Gate.getTarget('migration_artifacts'), stateFile, JSON.stringify({ phase: 'committed', ...stateBase }),
  );

  const finalChecksum = {
    objects_sha256: shaCanonical(objects),
    events_sha256: shaCanonical(events),
    object_count: objects.length,
    event_count: events.length,
  };
  const verify = verifyFinal(finalDir, finalChecksum, shadowHashes);
  if (!verify.ok) { const e = new Error('final 落位后回读校验失败：' + verify.mismatches.join(',')); e.code = 'ERR_FINAL_VERIFY'; throw e; }
  return {
    idempotent: false,
    files: Object.keys(texts),
    checksums: { objects_sha256: finalChecksum.objects_sha256, events_sha256: finalChecksum.events_sha256 },
    shadow_counts: shadow.counts,
  };
}

/** 从磁盘回读 final，重算并与 finalChecksum（=CutoverManifest.final_checksum，final 形态）对齐 */
function verifyFinal(finalDir, finalChecksum, shadowHashes) {
  const mismatches = [];
  const readEnv = (name) => JSON.parse(fs.readFileSync(path.join(finalDir, name), 'utf8'));
  let objs; let evts;
  try {
    objs = readEnv('raw-materials.json').data;
    evts = readEnv('event-ledger.json').data;
  } catch (e) {
    return { ok: false, mismatches: ['final_unreadable:' + e.message] };
  }
  if (objs.length !== finalChecksum.object_count) mismatches.push('object_count');
  if (evts.length !== finalChecksum.event_count) mismatches.push('event_count');
  if (shaCanonical(objs) !== finalChecksum.objects_sha256) mismatches.push('objects_sha256');
  if (shaCanonical(evts) !== finalChecksum.events_sha256) mismatches.push('events_sha256');
  // D3a-3-3A：三层 shadow 回读逐字节对账；shadow 态信封清单不得带顶层 ledger_format_version
  if (shadowHashes) {
    for (const [name, want] of Object.entries(shadowHashes)) {
      let raw;
      try { raw = fs.readFileSync(path.join(finalDir, name), 'utf8'); }
      catch (e) { mismatches.push('shadow_missing:' + name); continue; }
      if (shaText(raw) !== want) mismatches.push('shadow_sha:' + name);
    }
    try {
      const envFile = JSON.parse(fs.readFileSync(path.join(finalDir, 'event-envelopes.json'), 'utf8'));
      if (Object.prototype.hasOwnProperty.call(envFile, 'ledger_format_version')) {
        mismatches.push('shadow_must_not_carry_ledger_format_version');
      }
    } catch (e) { mismatches.push('shadow_envelopes_unreadable'); }
  }
  return { ok: mismatches.length === 0, mismatches, object_count: objs.length, event_count: evts.length };
}

module.exports = {
  DATA_FILE_VERSION,
  SHADOW_FILES,
  SIX_FILES,
  FINALIZE_STATE_KEYS,
  validateFinalizeStateShape,
  uuidv5,
  buildFinalEvents,
  buildCutoverShadow,
  shadowTexts,
  shadowTextHashes,
  computeFinalChecksums,
  materializeFinal,
  verifyFinal,
  recoverFinalize,
  shaCanonical,
};
