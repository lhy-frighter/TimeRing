'use strict';
/**
 * 旧内联账本 + 迁移溯源双密文密封（M3·D3a-3-4；设计 v0.2.2 §6）。
 *
 * - 两份密文各用一把**相互独立的随机 DEK**（AES-256-GCM，随机 12B IV），
 *   AAD 绑定 activation_id + purpose，防密文串用/挪用；
 * - DEK 经 KeyProtector（生产 safeStorage / 测试内存 KEK）包装后，两把 wrapped DEK
 *   与 key entry 一起写入固定根文件 archive-keys.json；
 * - 三个固定根产物（两份 .enc + archive-keys.json）作为目标文本进入 ActivationFileTransaction
 *   的 stage；密封在 stage 之前**一次性完成**，崩溃恢复只收敛 stage 既有字节，
 *   绝不重新生成 DEK/IV（否则 keys 与密文失配）；
 * - .enc 文件外部元数据只有 alg/key_id/iv/tag/ciphertext，无可猜测正文指纹；
 *   正文级指纹不落在任何激活产物里，Receipt 只记密文级 sha256。
 *
 * 本模块只做密封/开封，不写盘、不感知事务；吊销（D3b）= 删除/标记 entry 的 wrapped DEK。
 */
const crypto = require('crypto');
const { gcmEncrypt, gcmDecrypt } = require('./key-protector.cjs');
// 共享严格解析：archive-keys v1/v2 的冻结 Schema 权威在 kernel（vendor bundle 导出）。
// 开封入口必须消费同一份严格解析——否则只做部分手工检查会让畸形 v2（未知字段、
// 重复 key、current/entry/requested activation 漂移）穿过 prepare 扫描门。
const kernelB = require('../../vendor/kernel-main.cjs');

const ARCHIVE_KEYS_VERSION = 1;
const CIPHER_ALG = 'AES-256-GCM';
const PURPOSE_INLINE = 'gp-legacy-inline-archive';
const PURPOSE_PROVENANCE = 'gp-migration-provenance';
const PURPOSES = [PURPOSE_INLINE, PURPOSE_PROVENANCE];

const INLINE_ARCHIVE_FILE = 'legacy-event-archive.enc';
const PROVENANCE_ARCHIVE_FILE = 'migration-provenance.enc';
const ARCHIVE_KEYS_FILE = 'archive-keys.json';

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function aadFor(activationId, purpose) {
  return activationId + '|' + purpose;
}

/**
 * 密封一份明文。
 * @returns {{enc:{alg,key_id,iv,tag,ciphertext}, entry:object, ciphertextSha256:string, dek:Buffer}}
 */
function sealOne(protector, activationId, purpose, plaintextBuf, createdAt) {
  if (!protector || typeof protector.protectBuffer !== 'function') {
    throw new Error('密封归档需要 KeyProtector');
  }
  if (typeof activationId !== 'string' || !activationId) throw new Error('sealOne 需要 activationId');
  if (!PURPOSES.includes(purpose)) throw new Error('未知归档 purpose: ' + purpose);
  if (!Buffer.isBuffer(plaintextBuf)) throw new Error('密封明文必须是 Buffer');

  const keyId = crypto.randomUUID();
  const dek = crypto.randomBytes(32); // 每份密文独立随机 DEK
  const parts = gcmEncrypt(dek, plaintextBuf, aadFor(activationId, purpose));
  const wrappedDek = protector.protectBuffer(dek, aadFor(activationId, purpose));

  const enc = {
    alg: CIPHER_ALG,
    key_id: keyId,
    iv: parts.iv,
    tag: parts.tag,
    ciphertext: parts.ct,
  };
  const entry = {
    key_id: keyId,
    purpose,
    activation_id: activationId,
    alg: protector.alg,
    wrapped_dek: wrappedDek,
    kek_ref: protector.alg,
    created_at: createdAt,
    status: 'active',
  };
  return {
    enc,
    entry,
    ciphertextSha256: sha256Buf(Buffer.from(parts.ct, 'base64')),
    dek,
  };
}

/**
 * 一次性密封两份固定根密文 + keys 登记。
 * @param {object} protector KeyProtector（生产 safeStorage，测试 createTestKeyProtector）
 * @param {object} p
 * @param {string} p.activationId
 * @param {Buffer|string} p.inlineLedger 旧内联账本 event-ledger.json 的原始字节/文本
 * @param {Buffer|string} p.provenance  MigrationProvenanceBody 的规范 JSON 文本（协调器用 canonicalJson 生成）
 * @param {()=>Date} [p.now]
 * @returns {{files: Object<string,string>, inline:{keyId,ciphertextSha256}, provenance:{keyId,ciphertextSha256}, purposes:string[]}}
 */
function sealArchiveBundle(protector, p) {
  if (!p || typeof p.activationId !== 'string' || !p.activationId) {
    throw new Error('sealArchiveBundle 需要 activationId');
  }
  const now = p.now || (() => new Date());
  const createdAt = now().toISOString();
  const inlineBuf = Buffer.isBuffer(p.inlineLedger) ? p.inlineLedger : Buffer.from(String(p.inlineLedger), 'utf8');
  const provenanceBuf = Buffer.isBuffer(p.provenance) ? p.provenance : Buffer.from(String(p.provenance), 'utf8');

  const inlineSeal = sealOne(protector, p.activationId, PURPOSE_INLINE, inlineBuf, createdAt);
  // 两把 DEK 必须相互独立
  const provenanceSeal = sealOne(protector, p.activationId, PURPOSE_PROVENANCE, provenanceBuf, createdAt);
  if (inlineSeal.dek.equals(provenanceSeal.dek)) {
    throw new Error('两把归档 DEK 不得相同（随机性异常）');
  }
  if (inlineSeal.enc.key_id === provenanceSeal.enc.key_id) {
    throw new Error('两个归档 key_id 不得相同');
  }

  const keysDoc = {
    version: ARCHIVE_KEYS_VERSION,
    entries: [inlineSeal.entry, provenanceSeal.entry],
  };

  return {
    files: {
      [INLINE_ARCHIVE_FILE]: JSON.stringify(inlineSeal.enc, null, 2),
      [PROVENANCE_ARCHIVE_FILE]: JSON.stringify(provenanceSeal.enc, null, 2),
      [ARCHIVE_KEYS_FILE]: JSON.stringify(keysDoc, null, 2),
    },
    inline: { keyId: inlineSeal.enc.key_id, ciphertextSha256: inlineSeal.ciphertextSha256 },
    provenance: { keyId: provenanceSeal.enc.key_id, ciphertextSha256: provenanceSeal.ciphertextSha256 },
    purposes: PURPOSES.slice(),
  };
}

function assertEncShape(enc) {
  if (!enc || typeof enc !== 'object') throw new Error('.enc 不是对象');
  if (enc.alg !== CIPHER_ALG) throw new Error('归档密文 alg 非 AES-256-GCM');
  for (const k of ['key_id', 'iv', 'tag', 'ciphertext']) {
    if (typeof enc[k] !== 'string' || !enc[k]) throw new Error('归档密文字段缺失: ' + k);
  }
}

/**
 * 开封单个密文（仅供恢复演练/迁移恢复导出/测试；format2 loader 绝不调用）。
 * @returns {Buffer} 明文
 */
function openOne(protector, activationId, purpose, enc, keysDoc) {
  assertEncShape(enc);
  const entry = findEntry(keysDoc, enc.key_id, purpose, activationId);
  const dek = protector.unprotectBuffer(entry.wrapped_dek, aadFor(activationId, purpose));
  return gcmDecrypt(dek, { iv: enc.iv, tag: enc.tag, ct: enc.ciphertext }, aadFor(activationId, purpose));
}

/**
 * 统一严格解析 archive-keys 文档（v1/v2 都走 kernel 冻结 Schema，fail-closed）：
 * - 未知字段/缺字段 → 抛错（Schema .strict()）；
 * - v1：双 purpose 恰各一条 active entry、key_id 唯一、同 activation_id；
 * - v2：key_id 全局唯一、每 purpose current 逐字匹配唯一 entry（key/status/activation_id）、
 *       每 purpose 至多一个 active（Schema .refine）。
 * 解析结果与调用方传入的 activationId 的绑定在 findEntry 里再核。
 */
function parseArchiveKeysDoc(keysDoc) {
  if (!keysDoc || typeof keysDoc !== 'object') {
    throw new Error('archive-keys.json 结构非法');
  }
  // 注意：本模块的 ARCHIVE_KEYS_VERSION 常量 = 1（sealArchiveBundle 写入的版本）；
  // v2 是 D3b-3 结算后由 archive-settlement-store 升级的文档版本（字面量 2）。
  if (keysDoc.version === ARCHIVE_KEYS_VERSION) {
    return kernelB.ArchiveKeysV1DocSchema.parse(keysDoc);
  }
  if (keysDoc.version === 2) {
    return kernelB.ArchiveKeysV2DocSchema.parse(keysDoc);
  }
  throw new Error('archive-keys.json 版本不支持: ' + keysDoc.version);
}

function findEntry(keysDoc, keyId, purpose, activationId) {
  // 先执行冻结的严格 Schema，再按 version 走匹配——畸形 v2 在这里 fail-closed，
  // 而不是靠零散手工检查放过（hardening-7 P0：v2 current/entry/requested activation 漂移）。
  const doc = parseArchiveKeysDoc(keysDoc);
  if (doc.version === 2) {
    const cur = doc.current[purpose];
    if (cur.key_id !== keyId) {
      throw new Error('archive-keys v2 current 与密文 key_id 不符: ' + purpose);
    }
    if (cur.activation_id !== activationId) {
      throw new Error('archive-keys v2 current 与请求 activation_id 不符: ' + purpose);
    }
    // Schema.refine 已保证 current 逐字匹配唯一 entry（key/status/activation_id）；
    // 这里防御性再取一次（取不到即结构被绕过，实际不可达）。
    const entry = doc.entries.find(
      (e) => e && e.key_id === cur.key_id && e.purpose === purpose,
    );
    if (!entry) throw new Error('未找到匹配的归档 key entry(v2): ' + purpose);
    if (cur.status === 'key_revoked' || (entry.status && entry.status !== 'active')) {
      throw new Error('归档 DEK 已吊销，密码学不可恢复: ' + purpose);
    }
    return entry;
  }
  // v1：恒 active；仍按 key_id/purpose/activation_id 逐字匹配
  const entry = doc.entries.find(
    (e) => e && e.key_id === keyId && e.purpose === purpose && e.activation_id === activationId,
  );
  if (!entry) throw new Error('未找到匹配的归档 key entry: ' + purpose);
  if (entry.status && entry.status !== 'active') {
    throw new Error('归档 DEK 已' + entry.status + '，密码学不可恢复');
  }
  return entry;
}

/**
 * 用 archive-keys.json 开封两份密文（恢复演练/测试）。
 * @param {object} protector 与密封时同一 KEK 支撑的保护器
 * @param {object} p {activationId, files:{...三个文件文本}} 或显式 {inlineEnc, provenanceEnc, keysDoc}
 * @returns {{inlineLedger:Buffer, provenance:Buffer}}
 */
function openArchiveBundle(protector, p) {
  let inlineEnc;
  let provenanceEnc;
  let keysDoc;
  if (p.files) {
    inlineEnc = JSON.parse(p.files[INLINE_ARCHIVE_FILE]);
    provenanceEnc = JSON.parse(p.files[PROVENANCE_ARCHIVE_FILE]);
    keysDoc = JSON.parse(p.files[ARCHIVE_KEYS_FILE]);
  } else {
    inlineEnc = p.inlineEnc;
    provenanceEnc = p.provenanceEnc;
    keysDoc = p.keysDoc;
  }
  assertEncShape(inlineEnc);
  assertEncShape(provenanceEnc);
  // 入口先执行冻结的严格 Schema：畸形 v2/未知字段/重复 key/current-entry 漂移
  // 在创建任何持久维护现场之前 fail-closed（erasure-coordinator prepare 扫描门依赖此路径）。
  parseArchiveKeysDoc(keysDoc);

  return {
    inlineLedger: openOne(protector, p.activationId, PURPOSE_INLINE, inlineEnc, keysDoc),
    provenance: openOne(protector, p.activationId, PURPOSE_PROVENANCE, provenanceEnc, keysDoc),
  };
}

module.exports = {
  CIPHER_ALG,
  ARCHIVE_KEYS_VERSION,
  PURPOSE_INLINE,
  PURPOSE_PROVENANCE,
  PURPOSES,
  INLINE_ARCHIVE_FILE,
  PROVENANCE_ARCHIVE_FILE,
  ARCHIVE_KEYS_FILE,
  sealArchiveBundle,
  sealOne,
  aadFor,
  openArchiveBundle,
  openOne,
};
