'use strict';
/**
 * D3b-2 PlanBody 双槽密封存储（设计 v0.2.2 §2.1–§2.4）。
 *
 * 职责（纯存储原语，不含阶段编排；prepare/resume/abort 协调在 erasure-coordinator，步骤 6）：
 *  - 每次 prepare 生成独立随机 32B DEK（AES-256-GCM、12B 随机 IV），同一请求后续重密封
 *    复用同一 DEK（新 IV），DEK 经 KeyProtector 包装后登记进 erasure-keys.json；
 *  - A/B 双槽固定根文件 erasure-plan-a.enc / erasure-plan-b.enc，禁止单槽原地覆盖；
 *    journal 原子切换命名槽是唯一提交点（journal-store 负责），本模块只负责写新槽与
 *    尽力 GC 未被命名的旧槽（派生垃圾，删除结果不进 PlanBody/stage_result）；
 *  - 解封验证链：密文 SHA256 === journal.plan_body_commitment → 密文信封 strict
 *    → 解包 DEK（keys 严格信封）→ AAD/GCM → kernel assertErasurePlanBodyCommitment
 *    （ErasurePlanBodySchema.strict + execution 承诺重算），任一不符 fail-closed；
 *  - 吊销 = 重写/删除 erasure-keys.json 移除 entry，此后残留密文槽不可解密。
 *
 * 生产保护器 = createSafeStorageKeyProtector(safeStorage)；
 * 测试/恢复演练 = createTestKeyProtector(seed)（alg 显式 not-for-production）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');
const { gcmEncrypt, gcmDecrypt } = require('../migration/key-protector.cjs');
const {
  erasureError,
  sha256Bytes,
  writeFileAtomicFsync,
  removeFileAtomic,
  assertFixedRootName,
} = require('./erasure-fs.cjs');

const KEYS_FILE = 'erasure-keys.json';
const SLOT_A = 'erasure-plan-a.enc';
const SLOT_B = 'erasure-plan-b.enc';
const SLOT_FILES = { a: SLOT_A, b: SLOT_B };
const SLOT_NAMES = [SLOT_A, SLOT_B];
const KEYS_ENVELOPE_VERSION = 1;
const PLAN_ENVELOPE_ALG = 'gp-erasure-plan-dek-aes-256-gcm-v1';
/** 密文信封 AAD 域隔离（设计 §2.3）：kind \\0 request_id \\0 execution_version */
const PLAN_AAD_KIND = 'gp-erasure-plan-v1';
/** 被包装 DEK 的 AAD 域隔离：kind \\0 request_id（safeStorage 保护器忽略 AAD，测试保护器生效） */
const DEK_WRAP_AAD_KIND = 'gp-erasure-plan-dek-wrap-v1';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function planBodyAad(requestId, executionVersion) {
  return `${PLAN_AAD_KIND}\0${requestId}\0${String(executionVersion)}`;
}
function dekWrapAad(requestId) {
  return `${DEK_WRAP_AAD_KIND}\0${requestId}`;
}

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}
function isIso(v) {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

/** erasure-keys.json 严格信封：{version:1,data:{keys:[entry]}}，外层/内层/entry 全 strict */
function validateKeysEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'keys 信封必须是对象';
  const keys0 = Object.keys(raw).sort();
  if (keys0.join(',') !== 'data,version') return 'keys 信封只允许 version/data 两键';
  if (raw.version !== KEYS_ENVELOPE_VERSION) return `keys 信封 version 必须为 ${KEYS_ENVELOPE_VERSION}`;
  const data = raw.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'keys.data 必须是对象';
  if (Object.keys(data).sort().join(',') !== 'keys') return 'keys.data 只允许 keys 一键';
  if (!Array.isArray(data.keys)) return 'keys.keys 必须是数组';
  // 全库最多一个未收敛请求的 DEK entry：0 条（空信封残留）与多条均 fail-closed
  if (data.keys.length === 0) return 'keys.keys 不得为空（空信封属于残留，必须先收敛/删除）';
  if (data.keys.length > 1) return 'keys.keys 全库最多一个未收敛 DEK entry，多条即损坏/残留';
  const seenKeyIds = new Set();
  const seenRequestIds = new Set();
  for (const [i, entry] of data.keys.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `keys[${i}] 必须是对象`;
    if (Object.keys(entry).sort().join(',') !== 'alg,created_at,erasure_request_id,key_id,wrapped_dek') {
      return `keys[${i}] 字段集合非法（仅允许 key_id/erasure_request_id/alg/wrapped_dek/created_at）`;
    }
    if (!isUuid(entry.key_id)) return `keys[${i}].key_id 必须是 UUID`;
    if (!isUuid(entry.erasure_request_id)) return `keys[${i}].erasure_request_id 必须是 UUID`;
    if (seenKeyIds.has(entry.key_id)) return `keys[${i}].key_id 重复`;
    if (seenRequestIds.has(entry.erasure_request_id)) return `keys[${i}].erasure_request_id 重复`;
    seenKeyIds.add(entry.key_id);
    seenRequestIds.add(entry.erasure_request_id);
    if (typeof entry.alg !== 'string' || entry.alg.length < 1 || entry.alg.length > 120) {
      return `keys[${i}].alg 非法`;
    }
    if (typeof entry.wrapped_dek !== 'string' || entry.wrapped_dek.length < 1) {
      return `keys[${i}].wrapped_dek 必须是非空字符串`;
    }
    if (!isIso(entry.created_at)) return `keys[${i}].created_at 必须是 ISO 时间`;
  }
  return null;
}

/** 密文槽信封 strict：恰好 alg/key_id/iv/tag/ct 五键 */
function validatePlanEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '密文信封必须是对象';
  if (Object.keys(raw).sort().join(',') !== 'alg,ct,iv,key_id,tag') {
    return '密文信封只允许 alg/key_id/iv/tag/ct 五键';
  }
  if (raw.alg !== PLAN_ENVELOPE_ALG) return `密文信封 alg 必须为 ${PLAN_ENVELOPE_ALG}`;
  if (!isUuid(raw.key_id)) return '密文信封 key_id 必须是 UUID';
  for (const k of ['iv', 'tag', 'ct']) {
    if (typeof raw[k] !== 'string' || !B64_RE.test(raw[k])) return `密文信封 ${k} 必须是 base64`;
  }
  return null;
}

function otherSlot(slot) {
  return slot === 'a' ? 'b' : 'a';
}

/**
 * kernel 严格 Schema + execution 承诺校验在 CJS 边界统一错误码：
 * 承诺不符的 refine 以 ZodError 抛出（无 .code），统一归一为 ERR_ERASURE_PLAN_CONFLICT。
 */
function assertPlanBody(raw) {
  try {
    return B.assertErasurePlanBodyCommitment(raw);
  } catch (e) {
    if (e && e.code === 'ERR_ERASURE_PLAN_CONFLICT') throw e;
    throw erasureError(
      'ERR_ERASURE_PLAN_CONFLICT',
      'PlanBody 未通过 kernel 严格 Schema/execution 承诺校验：' + (e && e.message ? e.message : String(e)),
    );
  }
}

/**
 * @param {string} dataDir growth-data 根目录（与 storage-meta.json、三层桶同级）
 * @param {{alg:string, protectBuffer:function, unprotectBuffer:function}} protector KeyProtector
 */
function createPlanBodyStore(dataDir, protector) {
  if (!protector || typeof protector.protectBuffer !== 'function'
    || typeof protector.unprotectBuffer !== 'function') {
    throw erasureError('ERR_ERASURE_KEY_PROTECTOR', 'PlanBodyStore 需要 KeyProtector');
  }
  const slotPath = (slot) => {
    const name = SLOT_FILES[slot];
    if (name !== SLOT_A && name !== SLOT_B) {
      throw erasureError('ERR_ERASURE_INVALID_PATH', '槽位仅允许 a/b：' + String(slot));
    }
    assertFixedRootName(name, SLOT_NAMES);
    return path.join(dataDir, name);
  };
  const keysPath = () => path.join(dataDir, KEYS_FILE);

  /** 生成独立随机 32B DEK（每次 prepare 恰好一次） */
  function generateDek() {
    return crypto.randomBytes(32);
  }

  function sealEnvelope(body, opts) {    const { dek, keyId, requestId, executionVersion } = opts;
    if (!Buffer.isBuffer(dek) || dek.length !== 32) {
      throw erasureError('ERR_ERASURE_DEK_INVALID', 'DEK 必须是 32 字节 Buffer');
    }
    if (!isUuid(keyId)) throw erasureError('ERR_ERASURE_DEK_INVALID', 'key_id 必须是 UUID');
    if (body.erasure_request_id !== requestId || body.execution_version !== executionVersion) {
      throw erasureError(
        'ERR_ERASURE_PLAN_CONFLICT',
        'AAD 绑定的 request_id/execution_version 必须与 PlanBody 本体一致',
      );
    }
    const plaintext = Buffer.from(B.canonicalJson(body), 'utf8');
    const sealed = gcmEncrypt(dek, plaintext, planBodyAad(requestId, executionVersion));
    return { alg: PLAN_ENVELOPE_ALG, key_id: keyId, iv: sealed.iv, tag: sealed.tag, ct: sealed.ct };
  }

  /**
   * 密封并写入指定槽（tmp→fsync→rename→fsyncDir）。
   * 目标槽文件已存在（活动槽或残留槽）一律 ERR_ERASURE_PLAN_SLOT_RESIDUE 拒绝；
   * reseal 另强制 toSlot !== fromSlot。覆盖前必须先经 bootstrap 分类清理。
   * @returns {{slot:'a'|'b', ref:string, commitment:string, bytes_length:number}}
   */
  function sealToSlot(args) {
    const { slot, body, dek, keyId, requestId, executionVersion } = args;
    const file = slotPath(slot);
    // 禁止覆盖：无论目标槽是当前活动槽还是未收敛残留槽，都必须先经 bootstrap 分类清理，
    // 存储原语自身绝不原地重写（崩溃窗口下覆盖会让旧密文失去最后证据）。
    if (fs.existsSync(file)) {
      throw erasureError(
        'ERR_ERASURE_PLAN_SLOT_RESIDUE',
        '目标槽已存在（活动槽或残留槽），禁止覆盖：' + SLOT_FILES[slot]
          + '；必须先经 bootstrap 分类清理',
      );
    }
    // kernel 严格 Schema + execution 承诺重算（任何冻结字段变异在此失败）
    const validated = assertPlanBody(body);
    const envelope = sealEnvelope(validated, { dek, keyId, requestId, executionVersion });
    const text = JSON.stringify(envelope, null, 2);
    writeFileAtomicFsync(file, text);
    const bytes = fs.readFileSync(file);
    return {
      slot,
      ref: SLOT_FILES[slot],
      commitment: sha256Bytes(bytes),
      bytes_length: bytes.length,
    };
  }

  /** 阶段重密封：必须写到另一槽（禁止单槽原地覆盖），同一 DEK、新 IV */
  function reseal(args) {
    const { fromSlot, toSlot, body, dek, keyId, requestId, executionVersion } = args;
    if (fromSlot === toSlot) {
      throw erasureError('ERR_ERASURE_SLOT_IN_PLACE', '重密封必须切换 A/B 槽，禁止原地覆盖活动槽');
    }
    if (!SLOT_FILES[fromSlot] || !SLOT_FILES[toSlot]) {
      throw erasureError('ERR_ERASURE_INVALID_PATH', '重密封槽位仅允许 a/b');
    }
    return sealToSlot({ slot: toSlot, body, dek, keyId, requestId, executionVersion });
  }

  /** 严格读 erasure-keys.json；不存在返回 null；形状损坏 fail-closed */
  function readKeys() {
    const file = keysPath();
    if (!fs.existsSync(file)) return null;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw erasureError('ERR_ERASURE_KEYS_MALFORMED', 'erasure-keys.json 无法解析：' + e.message);
    }
    const err = validateKeysEnvelope(raw);
    if (err) throw erasureError('ERR_ERASURE_KEYS_MALFORMED', err);
    return raw;
  }

  function writeKeys(entries) {
    const envelope = { version: KEYS_ENVELOPE_VERSION, data: { keys: entries } };
    const err = validateKeysEnvelope(envelope);
    if (err) throw erasureError('ERR_ERASURE_KEYS_MALFORMED', '待写 keys 信封不合法：' + err);
    writeFileAtomicFsync(keysPath(), JSON.stringify(envelope, null, 2));
  }

  /**
   * 登记被包装 DEK（prepare 有序提交步骤 2）。
   * 同一时刻全库最多一个未收敛请求的 entry：erasure-keys.json 文件存在即拒绝
   * （包括空信封 keys:[] 残留，原文件逐字节保留），prepare 前必须先经 bootstrap
   * 分类清理，绝不覆盖；createdAt 必须由调用方显式提供合法 ISO 时间，不取时钟补值。
   * @returns {{key_id:string, alg:string, created_at:string, wrapped_dek:string}}
   */
  function registerKeyEntry(args) {
    const { requestId, dek, createdAt, keyId } = args;
    if (!isUuid(requestId)) throw erasureError('ERR_ERASURE_DEK_INVALID', 'requestId 必须是 UUID');
    if (!Buffer.isBuffer(dek) || dek.length !== 32) {
      throw erasureError('ERR_ERASURE_DEK_INVALID', 'DEK 必须是 32 字节 Buffer');
    }
    // 严格存储层不使用时钟补值：非法/缺失 createdAt 直接拒绝，避免崩溃重试时证据时间漂移
    if (!isIso(createdAt)) {
      throw erasureError('ERR_ERASURE_DEK_INVALID', 'createdAt 必须是合法 ISO 时间字符串，不得缺省');
    }
    const id = keyId || crypto.randomUUID();
    if (!isUuid(id)) throw erasureError('ERR_ERASURE_DEK_INVALID', 'key_id 必须是 UUID');
    const keysFile = keysPath();
    if (fs.existsSync(keysFile)) {
      // 文件存在即残留：空信封（0 entry）同样拒绝，原文件逐字节保留，绝不覆盖
      throw erasureError(
        'ERR_ERASURE_KEYS_RESIDUE',
        'erasure-keys.json 已存在（含空信封残留），prepare 前必须先经 bootstrap 分类，禁止覆盖',
      );
    }
    const wrappedDek = protector.protectBuffer(dek, dekWrapAad(requestId));
    if (typeof wrappedDek !== 'string' || wrappedDek.length < 1) {
      throw erasureError('ERR_ERASURE_DEK_INVALID', '保护器返回的 wrapped_dek 非法');
    }
    const entry = {
      key_id: id,
      erasure_request_id: requestId,
      alg: protector.alg,
      wrapped_dek: wrappedDek,
      created_at: createdAt,
    };
    writeKeys([entry]);
    return entry;
  }

  function findKeyEntry(keys, requestId, keyId) {
    if (!keys) return null;
    const matches = keys.data.keys.filter(
      (e) => e.erasure_request_id === requestId && e.key_id === keyId,
    );
    if (matches.length > 1) {
      throw erasureError('ERR_ERASURE_KEYS_MALFORMED', '同一 request/key_id 存在多个 entry');
    }
    return matches[0] || null;
  }

  /**
   * 吊销 DEK entry（abort 步骤 3 / 完成收敛）。移除后无剩余 entry 时删除整个 keys 文件
   * （orphan/or abort 终态要求盘上无 keys 残留）；返回是否实际吊销与文件是否删除。
   */
  function revokeKeyEntry(requestId) {
    const keys = readKeys();
    if (!keys) return { revoked: false, keys_file_deleted: false };
    const before = keys.data.keys.length;
    const remaining = keys.data.keys.filter((e) => e.erasure_request_id !== requestId);
    if (remaining.length === before) return { revoked: false, keys_file_deleted: false };
    if (remaining.length === 0) {
      const deleted = removeFileAtomic(keysPath());
      return { revoked: true, keys_file_deleted: deleted };
    }
    writeKeys(remaining);
    return { revoked: true, keys_file_deleted: false };
  }

  /**
   * 打开并校验 journal 命名的活动槽（解封验证链见模块头注释）。
   * @param {{slot:'a'|'b', requestId:string, executionVersion:number, commitment:string}} p
   * @returns {{body:object, envelope:object, commitment:string, bytes:Buffer, keyId:string, dek:Buffer}}
   */
  function openSlot(p) {
    const { slot, requestId, executionVersion, commitment } = p;
    if (!isUuid(requestId)) throw erasureError('ERR_ERASURE_PLAN_SLOT_INVALID', 'requestId 必须是 UUID');
    if (!HEX64_RE.test(commitment || '')) {
      throw erasureError('ERR_ERASURE_PLAN_SLOT_INVALID', 'plan_body_commitment 必须是 64hex');
    }
    const file = slotPath(slot);
    if (!fs.existsSync(file)) {
      throw erasureError('ERR_ERASURE_PLAN_SLOT_MISSING', 'journal 命名槽缺失：' + SLOT_FILES[slot]);
    }
    const bytes = fs.readFileSync(file);
    const actualCommitment = sha256Bytes(bytes);
    if (actualCommitment !== commitment) {
      // 密文意外损坏检测（完整性，非真实性证明）；fail-closed 保留现场，不猜另一槽
      throw erasureError(
        'ERR_ERASURE_PLAN_SLOT_MISMATCH',
        '活动槽密文承诺与 journal.plan_body_commitment 不一致，fail-closed',
      );
    }
    let envelope;
    try {
      envelope = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
      throw erasureError('ERR_ERASURE_PLAN_ENVELOPE_INVALID', '活动槽密文信封无法解析：' + e.message);
    }
    const envErr = validatePlanEnvelope(envelope);
    if (envErr) throw erasureError('ERR_ERASURE_PLAN_ENVELOPE_INVALID', envErr);

    const keys = readKeys();
    const entry = findKeyEntry(keys, requestId, envelope.key_id);
    if (!entry) {
      throw erasureError('ERR_ERASURE_DEK_MISSING', '活动槽对应的 wrapped DEK entry 缺失，密文不可解封');
    }
    if (entry.alg !== protector.alg) {
      throw erasureError(
        'ERR_ERASURE_DEK_UNWRAP_FAILED',
        'keys entry alg 与当前保护器不匹配（' + entry.alg + ' vs ' + protector.alg + '）',
      );
    }
    let dek;
    try {
      dek = protector.unprotectBuffer(entry.wrapped_dek, dekWrapAad(requestId));
    } catch (e) {
      throw erasureError('ERR_ERASURE_DEK_UNWRAP_FAILED', 'DEK 解包失败（保护器不匹配或已吊销）：' + e.message);
    }
    if (!Buffer.isBuffer(dek) || dek.length !== 32) {
      throw erasureError('ERR_ERASURE_DEK_UNWRAP_FAILED', '解包出的 DEK 不是 32 字节');
    }
    let plaintext;
    try {
      plaintext = gcmDecrypt(dek, { iv: envelope.iv, tag: envelope.tag, ct: envelope.ct },
        planBodyAad(requestId, executionVersion));
    } catch (e) {
      throw erasureError(
        'ERR_ERASURE_PLAN_DECRYPT_FAILED',
        '密文验签/解密失败（AAD 绑定 request_id+execution_version，跨请求/跨版本复用即失败）',
      );
    }
    let rawBody;
    try {
      rawBody = JSON.parse(plaintext.toString('utf8'));
    } catch (e) {
      throw erasureError('ERR_ERASURE_PLAN_DECRYPT_FAILED', '解密结果不是合法 JSON：' + e.message);
    }
    const body = assertPlanBody(rawBody);
    return { body, envelope, commitment: actualCommitment, bytes, keyId: envelope.key_id, dek };
  }

  /** 尽力删除指定槽（存在即删 + 父目录 fsync）；返回是否实际删除 */
  function deleteSlot(slot) {
    return removeFileAtomic(slotPath(slot));
  }

  /**
   * 派生 GC：删除未被 journal 命名的另一槽（bootstrap 验证活动槽后幂等调用）。
   * 旧槽是派生垃圾，删除结果不进 PlanBody/stage_result；删除失败不抛（下次 bootstrap 重试），
   * 只返回稳定诊断。
   */
  function collectInactiveSlot(activeSlot) {
    if (!SLOT_FILES[activeSlot]) {
      throw erasureError('ERR_ERASURE_INVALID_PATH', '活动槽仅允许 a/b');
    }
    const inactive = otherSlot(activeSlot);
    const removed = (() => {
      try {
        return deleteSlot(inactive);
      } catch {
        return false;
      }
    })();
    return { removed, slot: inactive, ref: SLOT_FILES[inactive] };
  }

  /** 只读清点 erasure 持久化产物（供 bootstrap/协调器判断残留，不修改任何文件） */
  function listArtifacts() {
    return {
      slot_a: fs.existsSync(slotPath('a')),
      slot_b: fs.existsSync(slotPath('b')),
      keys: fs.existsSync(keysPath()),
    };
  }

  return {
    alg: PLAN_ENVELOPE_ALG,
    keysFile: KEYS_FILE,
    slotFiles: SLOT_FILES,
    generateDek,
    sealToSlot,
    reseal,
    readKeys,
    registerKeyEntry,
    revokeKeyEntry,
    openSlot,
    deleteSlot,
    collectInactiveSlot,
    listArtifacts,
  };
}

module.exports = {
  KEYS_FILE,
  SLOT_A,
  SLOT_B,
  SLOT_FILES,
  KEYS_ENVELOPE_VERSION,
  PLAN_ENVELOPE_ALG,
  PLAN_AAD_KIND,
  DEK_WRAP_AAD_KIND,
  planBodyAad,
  dekWrapAad,
  validateKeysEnvelope,
  validatePlanEnvelope,
  createPlanBodyStore,
};
