'use strict';
/**
 * D3b-4 · ErasureEvidenceBody 密封仓（设计 v0.2.1 §5.2）。
 *
 * 证据体 = 全链路唯一允许保存"目标身份 ↔ 擦除动作"枚举的地方（可擦治理内容）：
 *   - 密封与归档同构：随机 32B DEK + AES-256-GCM + KeyProtector 包装（独立证据密钥登记）；
 *   - 每请求一个证据文件：erasure-evidence-<request_id>.enc（独立密封文件）；
 *   - 普通子集 erasure（hard_delete=false）：密封保留（回执凭 evidence_commitment 可验）；
 *   - hard_delete=true：Receipt HMAC 签署完成后立即 revokeEvidence —— DEK 条目移除
 *     （密文残留不可解）+ 尽力物理删除密文文件（失败只记诊断、不阻塞——密钥已吊销即闭包成立）；
 *   - 文件不进普通备份（D3b-3 备份框架按文件名前缀排除）、纳入擦除（D3b-3b 扩展位置）。
 *
 * 本模块只做密封/开封/吊销与文件原语；回执签发在 kernel 纯函数（issueErasureReceipt）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');
const { gcmEncrypt, gcmDecrypt } = require('../migration/key-protector.cjs');
const Efs = require('./erasure-fs.cjs');
const Gate = require('./persistence-gate.cjs');

const EVIDENCE_KEYS_FILE = 'erasure-evidence-keys.json';
const EVIDENCE_ENVELOPE_VERSION = 1;
const EVIDENCE_ENVELOPE_ALG = 'gp-erasure-evidence-dek-aes-256-gcm-v1';
const EVIDENCE_AAD_KIND = 'gp-erasure-evidence-v1';
const EVIDENCE_DEK_WRAP_AAD_KIND = 'gp-erasure-evidence-dek-wrap-v1';
const EVIDENCE_FILE_PREFIX = 'erasure-evidence-';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function erasureError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** 严格校验 evidence keys 信封 */
function validateKeysEnvelope(parsed) {
  if (!parsed || typeof parsed !== 'object' || parsed.version !== EVIDENCE_ENVELOPE_VERSION) {
    return 'evidence keys 信封 version 非法';
  }
  const d = parsed.data;
  if (!d || typeof d !== 'object' || !Array.isArray(d.keys)) return 'evidence keys 信封缺 data.keys';
  if (d.keys.length > 1000) return 'evidence keys 条目超上限';
  for (let i = 0; i < d.keys.length; i++) {
    const entry = d.keys[i];
    if (Object.keys(entry).sort().join(',') !== 'alg,created_at,erasure_request_id,key_id,wrapped_dek') {
      return `keys[${i}] 字段集合非法（仅允许 key_id/erasure_request_id/alg/wrapped_dek/created_at）`;
    }
    if (entry.alg !== EVIDENCE_ENVELOPE_ALG) return `keys[${i}].alg 非法`;
    if (!UUID_RE.test(entry.key_id) || !UUID_RE.test(entry.erasure_request_id)) {
      return `keys[${i}] key_id/erasure_request_id 必须是 UUID`;
    }
    if (typeof entry.wrapped_dek !== 'string' || entry.wrapped_dek.length < 1) {
      return `keys[${i}].wrapped_dek 必须是非空字符串`;
    }
    if (!/^\d{4}-\d{2}-\d{2}T/.test(entry.created_at)) return `keys[${i}].created_at 必须是 ISO`;
  }
  return null;
}

/** 严格校验密文信封（.strict；不含任何明文材料） */
function validateEvidenceEnvelope(parsed) {
  if (!parsed || typeof parsed !== 'object' || parsed.version !== EVIDENCE_ENVELOPE_VERSION) {
    return 'evidence 信封 version 非法';
  }
  const d = parsed.data;
  const required = ['alg', 'ciphertext', 'iv', 'auth_tag', 'erasure_request_id', 'key_id', 'created_at'].sort().join(',');
  if (!d || typeof d !== 'object' || Object.keys(d).sort().join(',') !== required) {
    return 'evidence 信封字段集合非法（仅允许 alg/ciphertext/iv/auth_tag/erasure_request_id/key_id/created_at）';
  }
  if (d.alg !== EVIDENCE_ENVELOPE_ALG) return 'evidence 信封 alg 非法';
  if (typeof d.ciphertext !== 'string' || d.ciphertext.length < 1) return 'ciphertext 必须是非空字符串';
  if (!UUID_RE.test(d.erasure_request_id) || !UUID_RE.test(d.key_id)) return '信封 erasure_request_id/key_id 必须是 UUID';
  return null;
}

function evidenceFileName(requestId) {
  return `${EVIDENCE_FILE_PREFIX}${requestId}.enc`;
}

function createEvidenceBodyStore({ dataDir, protector, now }) {
  if (!dataDir || !protector) throw erasureError('ERR_BAD_INPUT', 'EvidenceBodyStore 需要 dataDir/protector');
  const keysFile = path.join(dataDir, EVIDENCE_KEYS_FILE);
  const at = now || (() => new Date().toISOString());

  function planAad(requestId) {
    return `${EVIDENCE_AAD_KIND}\u0000${requestId}`;
  }
  function dekWrapAad(requestId) {
    return `${EVIDENCE_DEK_WRAP_AAD_KIND}\u0000${requestId}`;
  }

  function readKeys() {
    if (!fs.existsSync(keysFile)) return { version: EVIDENCE_ENVELOPE_VERSION, data: { keys: [] } };
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(keysFile, 'utf-8'));
    } catch (e) {
      throw erasureError('ERR_STORAGE_CORRUPT', 'erasure-evidence-keys.json 损坏：' + (e instanceof Error ? e.message : String(e)));
    }
    const problem = validateKeysEnvelope(parsed);
    if (problem) throw erasureError('ERR_STORAGE_CORRUPT', 'erasure-evidence-keys.json ' + problem);
    return parsed;
  }

  function writeKeys(envelope) {
    const text = JSON.stringify(envelope, null, 2);
    const tmp = keysFile + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, text, null, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（erasure_artifacts 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('erasure_artifacts'), tmp, keysFile);
    Efs.fsyncDir(path.dirname(keysFile));
  }

  function evidenceFile(requestId) {
    return path.join(dataDir, evidenceFileName(requestId));
  }

  function writeEvidenceEnvelope(requestId, envelope) {
    const file = evidenceFile(requestId);
    const text = JSON.stringify(envelope, null, 2);
    const tmp = file + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, text, null, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（erasure_artifacts 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('erasure_artifacts'), tmp, file);
    Efs.fsyncDir(path.dirname(file));
    return file;
  }

  /**
   * 密封证据体：随机 DEK + AES-256-GCM（AAD 绑定 request_id）+ KeyProtector 包装 DEK。
   * 同请求重复 seal = ERR_ERASURE_EVIDENCE_EXISTS（幂等由调用方先 open 判定）。
   * @returns {{ evidence_ref: string, key_id: string, file: string }}
   */
  function sealEvidence({ requestId, evidence }) {
    if (!UUID_RE.test(requestId)) throw erasureError('ERR_PAYLOAD', 'requestId 必须是 UUID');
    const parsed = B.ErasureEvidenceBodySchema.parse(evidence);
    if (parsed.erasure_request_id !== requestId) {
      throw erasureError('ERR_ERASURE_EVIDENCE_MISMATCH', '证据体 erasure_request_id 与密封参数不一致');
    }
    const keys = readKeys();
    if (keys.data.keys.some((k) => k.erasure_request_id === requestId)) {
      throw erasureError('ERR_ERASURE_EVIDENCE_EXISTS', '该请求的证据体已密封（重复密封拒绝）');
    }
    if (fs.existsSync(evidenceFile(requestId))) {
      throw erasureError('ERR_ERASURE_EVIDENCE_EXISTS', '该请求的证据密文文件已存在');
    }
    const dek = crypto.randomBytes(32);
    const keyId = crypto.randomUUID();
    const createdAt = at();
    const iv = crypto.randomBytes(12);
    const aad = planAad(requestId);
    const plaintext = Buffer.from(B.canonicalJson(parsed), 'utf-8');
    const { ciphertext, authTag } = gcmEncryptWithParts(dek, plaintext, iv, aad);
    const wrappedDek = protector.protectBuffer(dek, dekWrapAad(requestId));
    if (typeof wrappedDek !== 'string' || wrappedDek.length < 1) {
      throw erasureError('ERR_ERASURE_DEK_INVALID', '保护器返回的 wrapped_dek 非法');
    }

    const envelope = {
      version: EVIDENCE_ENVELOPE_VERSION,
      data: {
        alg: EVIDENCE_ENVELOPE_ALG,
        ciphertext,
        iv: iv.toString('base64'),
        auth_tag: authTag.toString('base64'),
        erasure_request_id: requestId,
        key_id: keyId,
        created_at: createdAt,
      },
    };
    // 先写密文（fsync），再登记 DEK（fsync）——顺序保证：密文在场而 DEK 缺失 = 可修复重登记；
    // 反之 DEK 在场而密文缺失 = 悬空密钥（open 时报 absent，回执进 evidence_absent 合法态）。
    const file = writeEvidenceEnvelope(requestId, envelope);
    const updated = {
      version: EVIDENCE_ENVELOPE_VERSION,
      data: {
        keys: keys.data.keys.concat([{
          key_id: keyId,
          erasure_request_id: requestId,
          alg: EVIDENCE_ENVELOPE_ALG,
          wrapped_dek: wrappedDek,
          created_at: createdAt,
        }]),
      },
    };
    writeKeys(updated);
    return {
      evidence_ref: evidenceFileName(requestId),
      key_id: keyId,
      file,
    };
  }

  function gcmEncryptWithParts(key, plaintextBuf, iv, aad) {
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(aad, 'utf-8'));
    const ciphertext = Buffer.concat([c.update(plaintextBuf), c.final()]);
    return { ciphertext: ciphertext.toString('base64'), authTag: c.getAuthTag() };
  }

  /**
   * 开封证据体（验签重算用；回执验证不需要——见 verifyErasureReceipt）。
   * DEK 条目缺失（已吊销）→ 'revoked'；密文文件缺失 → null。
   */
  function openEvidence(requestId) {
    if (!UUID_RE.test(requestId)) throw erasureError('ERR_PAYLOAD', 'requestId 必须是 UUID');
    const keys = readKeys();
    const entry = keys.data.keys.find((k) => k.erasure_request_id === requestId);
    const file = evidenceFile(requestId);
    if (!entry) {
      return fs.existsSync(file) ? 'revoked' : null;
    }
    if (!fs.existsSync(file)) return null;
    const envelope = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const problem = validateEvidenceEnvelope(envelope);
    if (problem) throw erasureError('ERR_STORAGE_CORRUPT', 'evidence 信封 ' + problem);
    const dek = protector.unprotectBuffer(entry.wrapped_dek, dekWrapAad(requestId));
    const iv = Buffer.from(envelope.data.iv, 'base64');
    const authTag = Buffer.from(envelope.data.auth_tag, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(dek), iv);
    decipher.setAAD(Buffer.from(planAad(requestId), 'utf-8'));
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.data.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return B.ErasureEvidenceBodySchema.parse(JSON.parse(plaintext.toString('utf-8')));
  }

  /**
   * 吊销证据 DEK（hard_delete 终验后调用）：移除密钥条目（密文残留不可解），
   * 再尽力物理删除密文文件（失败只记诊断返回 deleted:false，不抛错——闭包已成立）。
   * 幂等：条目已不存在 → revoked:true。
   */
  function revokeEvidence(requestId) {
    if (!UUID_RE.test(requestId)) throw erasureError('ERR_PAYLOAD', 'requestId 必须是 UUID');
    const keys = readKeys();
    const before = keys.data.keys.length;
    const remaining = keys.data.keys.filter((k) => k.erasure_request_id !== requestId);
    let keysFileDeleted = false;
    if (remaining.length === before) {
      // 已吊销：若密文文件仍在且已无 DEK，尽力删除（幂等收敛）
      const file = evidenceFile(requestId);
      if (fs.existsSync(file)) {
        try { fs.unlinkSync(file); keysFileDeleted = true; } catch { /* 诊断不阻塞 */ }
      }
      return { revoked: false, evidence_file_deleted: keysFileDeleted };
    }
    keys.data.keys = remaining;
    writeKeys(keys);
    if (keys.data.keys.length === 0) {
      try { fs.unlinkSync(keysFile); keysFileDeleted = true; } catch { /* ignore */ }
    }
    const file = evidenceFile(requestId);
    let evidenceFileDeleted = false;
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); evidenceFileDeleted = true; } catch { /* 尽力物理删除：失败不阻塞（DEK 已吊销） */ }
    }
    return { revoked: true, evidence_file_deleted: evidenceFileDeleted, keys_file_deleted: keysFileDeleted };
  }

  return Object.freeze({
    sealEvidence,
    openEvidence,
    revokeEvidence,
    evidenceFileName,
  });
}

module.exports = {
  createEvidenceBodyStore,
  EVIDENCE_KEYS_FILE,
  EVIDENCE_ENVELOPE_VERSION,
  EVIDENCE_ENVELOPE_ALG,
};
