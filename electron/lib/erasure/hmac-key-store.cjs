'use strict';
/**
 * D3b-4 · HMAC 密钥生命周期仓（设计 v0.2.1 §5.3）。
 *
 * gp-erasure-hmac-v1 的本机真实性凭证密钥：
 *   - 首次签发时生成随机 32B key，经 KeyProtector（safeStorage）包装存设备配置目录；
 *   - 登记 alg/key_id/created_at；v1 不轮换、不导出；
 *   - 密钥随 safeStorage 生命周期存在（换机/OS 密钥库重置即丢失 → key_unavailable 稳定态）；
 *   - 与备份 KEK、归档 DEK、PlanBody DEK 相互独立（域隔离）。
 *
 * 文件：hmac-keys.json（userData 根，与备份 KEK 同级；不进普通备份——D3b-3 备份
 * 框架按文件名排除；擦除覆盖 D3b-3b 扩展位置）。
 *
 * 本模块只做密钥存取，不做任何 HMAC 计算（计算在 kernel erasure-hmac 纯函数）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');
const { gcmEncrypt, gcmDecrypt } = require('../migration/key-protector.cjs');
const Efs = require('./erasure-fs.cjs');
const Gate = require('./persistence-gate.cjs');

const HMAC_FILE = 'erasure-hmac-keys.json';
const HMAC_ENVELOPE_VERSION = 1;
const HMAC_WRAP_ALG = 'gp-erasure-hmac-key-aes-256-gcm-v1';
const HMAC_WRAP_AAD_KIND = 'gp-erasure-hmac-key-wrap-v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hmacError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function hmacWrapAad() {
  return `${HMAC_WRAP_AAD_KIND}`;
}

/** 严格校验 keys 信封（.strict 字段集合） */
function validateKeysEnvelope(parsed) {
  if (!parsed || typeof parsed !== 'object' || parsed.version !== HMAC_ENVELOPE_VERSION) {
    return 'hmac keys 信封 version 非法';
  }
  const d = parsed.data;
  if (!d || typeof d !== 'object' || !Array.isArray(d.keys)) return 'hmac keys 信封缺 data.keys';
  if (d.keys.length > 8) return 'hmac keys 条目超上限（v1 不轮换，>8 即异常）';
  for (let i = 0; i < d.keys.length; i++) {
    const entry = d.keys[i];
    if (Object.keys(entry).sort().join(',') !== 'alg,created_at,key_id,wrapped_hmac') {
      return `keys[${i}] 字段集合非法（仅允许 key_id/alg/wrapped_hmac/created_at）`;
    }
    if (entry.alg !== HMAC_WRAP_ALG) return `keys[${i}].alg 非法`;
    if (!UUID_RE.test(entry.key_id)) return `keys[${i}].key_id 必须是 UUID`;
    if (typeof entry.wrapped_hmac !== 'string' || entry.wrapped_hmac.length < 1) {
      return `keys[${i}].wrapped_hmac 必须是非空字符串`;
    }
    if (!/^\d{4}-\d{2}-\d{2}T/.test(entry.created_at)) return `keys[${i}].created_at 必须是 ISO`;
  }
  return null;
}

function createHmacKeyStore({ configDir, protector, now }) {
  if (!configDir || !protector) throw hmacError('ERR_BAD_INPUT', 'HmacKeyStore 需要 configDir/protector');
  // 配置目录可能尚未创建（首签时）：mkdir 后再落盘，避免 ENOENT 把收口阶段打断
  // D3b-6-5b-2 hardening-2：经 PersistenceGate 入口声明归属（erasure_artifacts 组）
  Gate.getDefaultPersistenceGate().mkdirP(
      Gate.getTarget('erasure_artifacts'), configDir);
  const file = path.join(configDir, HMAC_FILE);
  const at = now || (() => new Date().toISOString());

  function read() {
    if (!fs.existsSync(file)) return { version: HMAC_ENVELOPE_VERSION, data: { keys: [] } };
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (e) {
      throw hmacError('ERR_STORAGE_CORRUPT', 'hmac-keys.json 损坏：' + (e instanceof Error ? e.message : String(e)));
    }
    const problem = validateKeysEnvelope(parsed);
    if (problem) throw hmacError('ERR_STORAGE_CORRUPT', 'hmac-keys.json ' + problem);
    return parsed;
  }

  function write(envelope) {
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
  }

  /**
   * 取当前签名密钥（Uint8Array）。存在即解包返回；不存在则生成 32B 随机、
   * 经 protector 包装落盘（首次签发生成语义）。
   * @returns {{ key: Uint8Array, keyRecord: { key_id: string, created_at: string } }}
   */
  function loadOrCreate() {
    const envelope = read();
    if (envelope.data.keys.length > 0) {
      const entry = envelope.data.keys[envelope.data.keys.length - 1]; // v1 单密钥
      let keyBuf;
      try {
        const unwrapped = protector.unprotectBuffer(entry.wrapped_hmac, hmacWrapAad());
        keyBuf = new Uint8Array(unwrapped);
      } catch (e) {
        // safeStorage 密钥库重置/换机 → 稳定 key_unavailable（不报错、不重建——重建会使旧回执永久无法验签）
        const err = hmacError('ERR_HMAC_KEY_UNAVAILABLE', 'HMAC 密钥解包失败（safeStorage 生命周期丢失）');
        err.code = 'ERR_HMAC_KEY_UNAVAILABLE';
        throw err;
      }
      return { key: keyBuf, keyRecord: { key_id: entry.key_id, created_at: entry.created_at } };
    }
    // 首次生成
    const raw = crypto.randomBytes(32);
    const keyId = crypto.randomUUID();
    const createdAt = at();
    const wrapped = protector.protectBuffer(raw, hmacWrapAad());
    if (typeof wrapped !== 'string' || wrapped.length < 1) {
      throw hmacError('ERR_HMAC_KEY_UNAVAILABLE', '保护器返回的 wrapped_hmac 非法');
    }
    const entry = {
      key_id: keyId,
      alg: HMAC_WRAP_ALG,
      wrapped_hmac: wrapped,
      created_at: createdAt,
    };
    envelope.data.keys.push(entry);
    write(envelope);
    return { key: new Uint8Array(raw), keyRecord: { key_id: keyId, created_at: createdAt } };
  }

  /**
   * **只读**取当前签名密钥：D3b-4 hardening P1。
   *
   * 恢复/重验路径（阶段 11 验既有 Receipt、启动核验器）必须走这里：
   * 缺文件或 keys 为空 → 稳定 ERR_HMAC_KEY_UNAVAILABLE，**绝不生成新密钥**。
   * 理由：生成新密钥会让旧回执永久验签失败，而且是在"恢复"这种最不该有副作用的
   * 操作里悄悄改了磁盘状态。新密钥只允许由 loadOrCreate（首次签发）产生。
   *
   * @returns {{ key: Uint8Array, keyRecord: { key_id: string, created_at: string } }}
   */
  function loadExisting() {
    let envelope;
    try {
      envelope = read();
    } catch (e) {
      const err = hmacError('ERR_HMAC_KEY_UNAVAILABLE', 'HMAC 密钥信封损坏/不可读：' + e.message);
      throw err;
    }
    if (!envelope.data.keys || envelope.data.keys.length === 0) {
      throw hmacError(
        'ERR_HMAC_KEY_UNAVAILABLE',
        'HMAC 密钥不在场（未签发或已丢失）：只读路径不生成新密钥',
      );
    }
    const entry = envelope.data.keys[envelope.data.keys.length - 1]; // v1 单密钥
    let keyBuf;
    try {
      keyBuf = new Uint8Array(protector.unprotectBuffer(entry.wrapped_hmac, hmacWrapAad()));
    } catch (e) {
      throw hmacError('ERR_HMAC_KEY_UNAVAILABLE', 'HMAC 密钥解包失败（safeStorage 生命周期丢失）');
    }
    return { key: keyBuf, keyRecord: { key_id: entry.key_id, created_at: entry.created_at } };
  }

  /** 密钥是否在场（不解包——key_unavailable 判定用只读探测） */
  function hasKeyMaterial() {
    try {
      return read().data.keys.length > 0;
    } catch {
      return false;
    }
  }

  return Object.freeze({ loadOrCreate, loadExisting, hasKeyMaterial, file });
}

module.exports = {
  createHmacKeyStore,
  HMAC_KEYS_FILE: HMAC_FILE,
  HMAC_ENVELOPE_VERSION,
  HMAC_WRAP_ALG,
};
