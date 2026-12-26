'use strict';
/**
 * Quarantine 密封适配器工厂（M3·D2-3）。
 * QuarantineStore 只认 {alg, seal(records)->string, open(string)->records}；
 * 生产用 KeyProtector（safeStorage 支撑）密封隔离区，测试用 key-protector 的内存保护器。
 * 隔离区内容可能含未知字段/坏片段，同样不允许明文落盘。
 */
function createProtectedSeal(protector) {
  if (!protector || typeof protector.protectBuffer !== 'function') {
    throw new Error('createProtectedSeal 需要 KeyProtector');
  }
  return {
    alg: 'quarantine::' + protector.alg,
    seal(records) {
      // protectBuffer 约定返回字符串（测试=GCM JSON；生产=safeStorage base64）
      return protector.protectBuffer(Buffer.from(JSON.stringify(records), 'utf8'), 'gp-quarantine');
    },
    open(sealed) {
      const buf = protector.unprotectBuffer(sealed, 'gp-quarantine');
      const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      return JSON.parse(text);
    },
  };
}

module.exports = { createProtectedSeal };
