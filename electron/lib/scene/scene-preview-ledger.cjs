'use strict';

/**
 * P2-2 四次收口：场景预览依据（preview receipt）。
 *
 * 真机反例（三次收口后的残留）：主进程接受通用 Context Package 承诺，而承诺本身
 * 不绑定「属于哪个场景实例、哪一版配置、哪个窗口/会话、实际送达范围」。于是
 *   ① 用普通知识预览启动 B（B 自己没做过场景预览）
 *   ② 用 A 的预览启动 B
 *   ③ 对 B 预览后把 B 的配置修订号从 2 改到 3，再用旧预览启动 B
 * 三条都能返回 running，运行数各加一——因为两份资料范围相同，承诺校验照样通过。
 *
 * 收口方式与 W1 的场景确认单同构：主进程在**预览时**签发一张短期、一次性的
 * 预览依据，把「实例 + 配置修订 + 发起窗口 + 受信会话 + 用途/锚点 + 实际送达集合
 * 及其承诺」全部写进事实并参与 id 派生；启动时逐项核验，任一不符即拒绝，
 * 且拒绝发生在 broker.startRun 之前（零运行、零外发）。
 *
 * 本模块纯内存、零 IO：预览依据的生命周期就是这次交互（10 分钟 TTL），
 * 不落盘、不参与导出，也不需要擦除闭包。
 */

const crypto = require('node:crypto');

const PREVIEW_ID_PREFIX = 'scp-';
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

function previewError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * 归一化预览事实。缺失的字段一律折成确定值（空串/空数组/null），
 * 这样「签发时没有」与「核验时没有」仍然相等，只有真实差异才导致不符。
 */
function normalizeFacts(input) {
  const src = input && typeof input === 'object' ? input : {};
  return {
    instance_id: String(src.instance_id ?? ''),
    instance_revision: Number(src.instance_revision ?? 0) || 0,
    window_id: Number(src.window_id ?? -1),
    session_id: String(src.session_id ?? ''),
    purpose: String(src.purpose ?? ''),
    anchor_type: String(src.anchor_type ?? ''),
    anchor_id: String(src.anchor_id ?? ''),
    selected_ids: normalizeIdList(src.selected_ids),
    capability_ids: normalizeIdList(src.capability_ids),
    selection_commitment: String(src.selection_commitment ?? ''),
    projection_commitment: String(src.projection_commitment ?? ''),
    generation: Number(src.generation ?? 0) || 0,
    delivered_ids: normalizeIdList(src.delivered_ids),
  };
}

/**
 * @param {{ ttlMs?: number, now?: () => Date }} [options]
 */
function createScenePreviewLedger(options = {}) {
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  /** @type {Map<string, {preview_id: string, facts: object, issued_at: string, expires_at: string, consumed: boolean, discarded: boolean}>} */
  const entries = new Map();
  /** 单调签发序号：让同一毫秒内的两次签发也得到不同的依据 id（一次性令牌）。 */
  let seq = 0;

  function prune() {
    const current = now().getTime();
    for (const [id, entry] of entries) {
      if (Date.parse(entry.expires_at) <= current) entries.delete(id);
    }
  }

  function issue(rawFacts) {
    prune();
    const facts = normalizeFacts(rawFacts);
    // 同一窗口对同一实例重新预览 → 旧依据作废（界面「退出不启动」后再预览、
    // 或改了锚点再预览都属于这种情况）。一张依据只对最后一次看到的那份范围有效。
    for (const entry of entries.values()) {
      if (entry.consumed || entry.discarded) continue;
      if (entry.facts.window_id === facts.window_id && entry.facts.instance_id === facts.instance_id) {
        entry.discarded = true;
      }
    }
    const issuedAt = now();
    const expiresAt = new Date(issuedAt.getTime() + ttlMs);
    // 依据是一次性令牌：同一毫秒内对同一范围重新预览也必须拿到不同的 id，
    // 否则新依据会覆盖旧条目、旧 id 反而继续可用（一次预览授权多次启动）。
    // 用单调序号参与哈希——不引入随机源，仍是可复算的确定性 id。
    seq += 1;
    const previewId = PREVIEW_ID_PREFIX
      + sha256Hex(canonicalJson({ ...facts, issued_at: issuedAt.toISOString(), seq })).slice(0, 32);
    const entry = {
      preview_id: previewId,
      facts: Object.freeze(facts),
      issued_at: issuedAt.toISOString(),
      expires_at: expiresAt.toISOString(),
      consumed: false,
      discarded: false,
    };
    entries.set(previewId, entry);
    return { preview_id: previewId, expires_at: entry.expires_at, facts };
  }

  function findEntry(previewId) {
    prune();
    return entries.get(String(previewId ?? '')) || null;
  }

  /**
   * 核验并一次性消费。任一事实不符即抛稳定码，且**不消费**（同一张依据仍可用于
   * 它原本对应的那次启动，避免一次误试把用户的有效预览烧掉）。
   */
  function consume(previewId, rawFacts) {
    const entry = findEntry(previewId);
    if (!entry) {
      throw previewError('ERR_SCENE_PREVIEW_REQUIRED', '本次启动需要一张由主进程签发的场景预览依据（请先「查看实际范围」）');
    }
    if (entry.discarded) {
      throw previewError('ERR_SCENE_PREVIEW_DISCARDED', '这张预览已作废（已退出或已被替换），请重新「查看实际范围」');
    }
    if (entry.consumed) {
      throw previewError('ERR_SCENE_PREVIEW_CONSUMED', '这张预览已经用过了，一次预览只能授权一次启动（请重新「查看实际范围」）');
    }
    const expected = entry.facts;
    const actual = normalizeFacts(rawFacts);
    const mismatched = Object.keys(expected).filter((key) => canonicalJson(expected[key]) !== canonicalJson(actual[key]));
    if (mismatched.length > 0) {
      const first = mismatched[0];
      const detail = first === 'instance_revision'
        ? `场景配置已更新（修订号 ${expected.instance_revision} → ${actual.instance_revision}）`
        : first === 'instance_id'
          ? '这张预览属于另一个场景实例'
          : first === 'window_id' || first === 'session_id'
            ? '这张预览属于另一个窗口或会话'
            : first === 'selection_commitment' || first === 'projection_commitment' || first === 'generation'
              ? '外发范围已变化'
              : first === 'selected_ids' || first === 'delivered_ids'
                ? '实际送达集合已变化'
                : first === 'capability_ids'
                  ? '请求能力已变化'
                  : '预览内容与本次启动不一致';
      throw previewError(
        'ERR_SCENE_PREVIEW_MISMATCH',
        `${detail}，这张预览不能授权本次启动（请重新「查看实际范围」后确认）`,
      );
    }
    entry.consumed = true;
    return entry;
  }

  /** 显式作废（界面「退出（不启动）」或换了实例/锚点时的旧预览）。 */
  function discard(previewId) {
    const entry = findEntry(previewId);
    if (!entry) return false;
    entry.discarded = true;
    return true;
  }

  /**
   * 由主进程核验归属后作废：只有签发它的那个窗口（及受信会话）能作废，
   * 别的窗口拿着别人的依据既不能作废、也不能靠它启动。
   */
  function discardOwned(previewId, { windowId, sessionId } = {}) {
    const entry = findEntry(previewId);
    if (!entry) {
      throw previewError('ERR_SCENE_PREVIEW_REQUIRED', '这张预览依据不存在或已过期（可能已经用过了，请重新「查看实际范围」）');
    }
    const ownerWindow = Number(entry.facts.window_id);
    if (Number(windowId) !== ownerWindow || String(entry.facts.session_id) !== String(sessionId ?? '')) {
      throw previewError('ERR_SCENE_PREVIEW_MISMATCH', '这张预览属于另一个窗口或会话，不能在这里作废');
    }
    entry.discarded = true;
    return entry;
  }

  function size() {
    prune();
    return entries.size;
  }

  return { issue, consume, discard, discardOwned, findEntry, size, ttlMs };
}

module.exports = {
  PREVIEW_ID_PREFIX,
  DEFAULT_TTL_MS,
  canonicalJson,
  normalizeFacts,
  createScenePreviewLedger,
};
