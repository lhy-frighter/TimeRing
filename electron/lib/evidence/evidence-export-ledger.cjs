'use strict';

/**
 * P5 第三轮收口：导出预览凭据（export preview receipt）。
 *
 * 真机反例（第二轮收口后的残留）：
 *   ① 逐字比较预览原文与落盘文件，差一行「生成时间」——预览时渲染一次、写入时又渲染
 *      一次，两次的 `generated_at` 必然不同。用户看到的内容和拿到手的文件不是同一份。
 *   ② 直接请求导出、省略预览摘要，主进程仍返回成功并写出 Markdown——凭据是可选的，
 *      等于「先看后写」只是界面上的自觉，不是主进程的约束。
 *
 * 收口方式与 P2-2 的场景预览依据同构：**预览时**由主进程签发一张短期、一次性、
 * 绑定归属（窗口 + 受信会话）与内容身份的凭据，并把**渲染好的整段文本**存进凭据。
 * 确认写入时必须提交这张凭据；主进程重读集合与来源状态、重算内容身份，与凭据逐项
 * 核对后才落盘，且**写的就是凭据里那段文本**——所以字节必然与预览一致，含生成时间。
 *
 * 本模块纯内存、零 IO：凭据的生命周期就是这次交互（10 分钟 TTL），不落盘、
 * 不参与导出，也不需要擦除闭包。
 */

const crypto = require('node:crypto');

const RECEIPT_ID_PREFIX = 'pev-';
const DEFAULT_TTL_MS = 10 * 60 * 1000;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** 稳定序列化：键排序、数组保持调用方给定的顺序（调用方已规范化）。 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

/** 集合类事实统一排序去重，避免「同一集合、不同顺序」被误判为不一致。 */
function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out.sort();
}

function receiptError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * 归一化凭据事实。缺失字段折成确定值，这样「签发时没有」与「核验时没有」仍然相等，
 * 只有真实差异才导致不符。
 */
function normalizeFacts(input) {
  const src = input && typeof input === 'object' ? input : {};
  return {
    window_id: Number(src.window_id ?? -1),
    session_id: String(src.session_id ?? ''),
    set_id: String(src.set_id ?? ''),
    set_revision: Number(src.set_revision ?? 0) || 0,
    preview_digest: String(src.preview_digest ?? ''),
    exported_item_ids: normalizeIdList(src.exported_item_ids),
  };
}

/**
 * @param {{ ttlMs?: number, now?: () => Date }} [options]
 */
function createEvidenceExportLedger(options = {}) {
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  /** @type {Map<string, {receipt_id: string, facts: object, text: string, generated_at: string, skipped: object[], issued_at: string, expires_at: string, consumed: boolean}>} */
  const entries = new Map();
  /** 单调签发序号：让同一毫秒内的两次预览也得到不同凭据（一次性令牌）。 */
  let seq = 0;

  function prune() {
    const current = now().getTime();
    for (const [id, entry] of entries) {
      if (Date.parse(entry.expires_at) <= current) entries.delete(id);
    }
  }

  /**
   * 签发凭据。`text` 是**已经渲染好的整段 Markdown**（含生成时间）——确认写入时
   * 原样写它，不再重新渲染，这是「字节与预览一致」的唯一可靠做法。
   */
  function issue({ facts, text, generated_at, skipped }) {
    prune();
    const normalized = normalizeFacts(facts);
    if (!normalized.set_id) throw receiptError('ERR_PAYLOAD', '签发导出凭据缺少 set_id');
    if (typeof text !== 'string' || !text) throw receiptError('ERR_PAYLOAD', '签发导出凭据缺少内容');
    const issuedAt = now();
    const expiresAt = new Date(issuedAt.getTime() + ttlMs);
    // 同一窗口对同一集合重新预览 → 旧凭据作废：一张凭据只对最后一次看到的那份内容有效。
    for (const entry of entries.values()) {
      if (entry.consumed) continue;
      if (entry.facts.window_id === normalized.window_id && entry.facts.set_id === normalized.set_id) {
        entries.delete(entry.receipt_id);
      }
    }
    seq += 1;
    const receiptId = RECEIPT_ID_PREFIX
      + sha256Hex(canonicalJson({ ...normalized, issued_at: issuedAt.toISOString(), seq })).slice(0, 32);
    const entry = {
      receipt_id: receiptId,
      facts: Object.freeze(normalized),
      text,
      generated_at: String(generated_at ?? ''),
      skipped: Array.isArray(skipped) ? skipped : [],
      issued_at: issuedAt.toISOString(),
      expires_at: expiresAt.toISOString(),
      consumed: false,
    };
    entries.set(receiptId, entry);
    return { receipt_id: receiptId, expires_at: entry.expires_at, facts: normalized };
  }

  function findEntry(receiptId) {
    prune();
    return entries.get(String(receiptId ?? '')) || null;
  }

  /**
   * 核验并一次性消费。任一事实不符即抛稳定码，且**不消费**（避免一次误试把用户
   * 的有效预览烧掉）。缺失凭据 → `ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED`。
   */
  function consume(receiptId, rawFacts) {
    const id = String(receiptId ?? '').trim();
    if (!id) {
      throw receiptError(
        'ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED',
        '确认导出必须带上预览凭据（请先「预览导出」看到将写入的内容再确认）',
      );
    }
    const entry = findEntry(id);
    if (!entry) {
      throw receiptError(
        'ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED',
        '这张预览凭据不存在或已过期（可能已经用过了，请重新「预览导出」）',
      );
    }
    if (entry.consumed) {
      throw receiptError(
        'ERR_EVIDENCE_EXPORT_PREVIEW_CONSUMED',
        '这张预览凭据已经用过了，一次预览只能确认写入一次（请重新「预览导出」）',
      );
    }
    const expected = entry.facts;
    const actual = normalizeFacts(rawFacts);
    const mismatched = Object.keys(expected).filter((key) => canonicalJson(expected[key]) !== canonicalJson(actual[key]));
    if (mismatched.length > 0) {
      const first = mismatched[0];
      const detail = first === 'set_id'
        ? '这张预览凭据属于另一套证据集'
        : first === 'window_id' || first === 'session_id'
          ? '这张预览凭据属于另一个窗口或会话'
          : first === 'set_revision'
            ? `证据集在预览之后被修改过（修订号 ${expected.set_revision} → ${actual.set_revision}）`
            : first === 'preview_digest'
              ? '导出内容已经变了（选中范围或来源状态在预览之后有变化）'
              : first === 'exported_item_ids'
                ? '将要写入的条目已经变了'
                : '预览凭据与本次导出不一致';
      throw receiptError(
        'ERR_EVIDENCE_EXPORT_PREVIEW_STALE',
        `${detail}，请重新「预览导出」后再确认`,
      );
    }
    entry.consumed = true;
    return entry;
  }

  function size() {
    prune();
    return entries.size;
  }

  return { issue, consume, findEntry, size, ttlMs };
}

module.exports = {
  RECEIPT_ID_PREFIX,
  DEFAULT_TTL_MS,
  canonicalJson,
  normalizeFacts,
  createEvidenceExportLedger,
};
