'use strict';
/**
 * DEK 密钥保护器（M3·D2-3）。
 *
 * 备份内容用每份随机生成的 DEK 做 AES-256-GCM（AEAD）对称加密；DEK 本身不落明文，
 * 经"密钥保护器"包装后保存。两种实现：
 *  - createSafeStorageKeyProtector(safeStorage)：生产，接 Electron safeStorage（OS 密钥库）；
 *  - createTestKeyProtector(seed?)：纯 node 测试/恢复演练，用内存 KEK 做 AES-256-GCM 包装，
 *    alg 显式标 test-only，禁止用于正式用户数据。
 *
 * 吊销原理：备份密文保留，但删除/标记 registry 中被包装的 DEK 后，任何人都无法解出 DEK，
 * 密文即永久不可恢复（D3b 擦除传播）。
 */
const crypto = require('crypto');

function gcmEncrypt(key, plaintextBuf, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}
function gcmDecrypt(key, parts, aad) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts.iv, 'base64'));
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(parts.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(parts.ct, 'base64')), decipher.final()]);
}

/** 纯 node 测试保护器：实例持有随机内存 KEK（可注入 seed 复现），alg 显式 test-only */
function createTestKeyProtector(seed) {
  const kek = seed ? crypto.createHash('sha256').update('test-kek::' + seed).digest() : crypto.randomBytes(32);
  return {
    alg: 'test-memory-kek-aes-256-gcm-not-for-production',
    protectBuffer(buf, aad) { return JSON.stringify(gcmEncrypt(kek, buf, aad)); },
    unprotectBuffer(wrapped, aad) { return gcmDecrypt(kek, JSON.parse(wrapped), aad); },
  };
}

/** 生产保护器：包装 Electron safeStorage（encryptString/decryptString，由主进程注入） */
function createSafeStorageKeyProtector(safeStorage) {
  if (!safeStorage || typeof safeStorage.encryptString !== 'function') {
    throw new Error('生产密钥保护器需要 Electron safeStorage');
  }
  return {
    alg: 'electron-safeStorage',
    protectBuffer(buf) { return safeStorage.encryptString(buf.toString('base64')).toString('base64'); },
    unprotectBuffer(wrapped) {
      return Buffer.from(safeStorage.decryptString(Buffer.from(wrapped, 'base64')).toString('utf8'), 'base64');
    },
  };
}

module.exports = { createTestKeyProtector, createSafeStorageKeyProtector, gcmEncrypt, gcmDecrypt };
