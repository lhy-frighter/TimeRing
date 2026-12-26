'use strict';
/**
 * D3b-6-5b-2 hardening-3：**深层规范 JSON + 承诺**（修 P0-1）。
 *
 * 复判实证：旧实现 `canonicalJson = (v) => JSON.stringify(v, Object.keys(v).sort())`
 * 只把**顶层**键当 replacer 白名单——嵌套对象的字段会被 JSON.stringify 过滤掉。
 * 后果：
 *   commitmentOf([{kind:'a',status:'x'}]) === commitmentOf([{kind:'b',status:'y'}])
 * 两个不同 registry 得到同一 SHA，承诺完全不绑定内部内容，过期检测形同虚设。
 *
 * 本模块提供**深层**规范序列化：递归排序对象键，数组保持顺序，
 * 标量按 JSON 语义输出。承诺 = sha256(深层规范 JSON)。
 */

/**
 * 深层规范 JSON：递归排序对象键；数组保序；undefined 字段省略。
 *
 * @param {any} value
 * @returns {string}
 */
function deepCanonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

/** 递归规范化（返回可 JSON 序列化的新结构） */
function canonicalize(value) {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'number') {
    // NaN/Infinity 不是合法 JSON；归一为 null 以免静默丢失
    return Number.isFinite(value) ? value : null;
  }
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'undefined') return undefined;
  if (t === 'bigint') return String(value);
  if (t === 'function' || t === 'symbol') return undefined;
  if (Array.isArray(value)) {
    return value.map((v) => {
      const c = canonicalize(v);
      return c === undefined ? null : c;
    });
  }
  if (t === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      const c = canonicalize(value[k]);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return undefined;
}

/** 深层承诺（sha256 over 深层规范 JSON） */
function deepCommitment(value) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(deepCanonicalJson(value)).digest('hex');
}

module.exports = { deepCanonicalJson, canonicalize, deepCommitment };
