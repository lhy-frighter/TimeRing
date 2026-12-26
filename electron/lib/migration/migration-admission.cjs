'use strict';
/**
 * 迁移准入分级（M3·D2-4，D2 v0.2 §13）。
 *
 * 三档（不允许用 N/A 掩盖）：
 *  - blocking：阻断 cutover，必须先解决（明文密钥、正式目标非空、备份不可恢复、
 *    块未齐、成长对象源整体损坏、事件顺序不可确定）；
 *  - user_accept_required：逐条展示，用户显式接受后才允许继续（单条对象损坏/非法枚举、
 *    工作空间源损坏、悬空关系 integrity_pending）；
 *  - non_blocking：记录在报告、可跳过（unknown_fields 已隔离且对象已迁入、重复事件去重、
 *    可重建展示态损坏）。
 *
 * 纯函数，不读盘、不写盘；用户接受由 applyUserAcceptance 显式逐条给出，不接受"全部默认同意"。
 */
const crypto = require('crypto');

const CORE_OBJECT_KEYS = ['gp:raw-materials']; // 人的成长对象当前态
const WORKSPACE_KEYS = ['gp:chat-threads', 'gp:context-snapshot'];
const REBUILDABLE_KEYS = ['gp:view-cache', 'gp:reminder-state', 'gp:storage-meta']; // 可重建/对账
// 需要用户逐条接受的隔离原因
const USER_ACCEPT_QUARANTINE_REASONS = new Set(['invalid_enum', 'schema_invalid', 'parse_fragment', 'oversize']);

function itemId(code, sourceKey, recordId) {
  return crypto.createHash('sha256').update([code, sourceKey || '', recordId || ''].join('|')).digest('hex').slice(0, 12);
}
function makeItem(severity, code, sourceKey, message, extra) {
  const it = {
    id: itemId(code, sourceKey, extra && extra.source_record_id),
    severity, code, source_key: sourceKey || null, message,
    accepted: false, accepted_at: null,
  };
  if (extra) Object.assign(it, extra);
  return it;
}

/**
 * @param {object} in
 *  secretFindings: [{key,path,match}] 明文密钥扫描结果（空才允许继续）
 *  finalStoreStatus: 'empty' | 'target_not_empty'
 *  backup: {verified:boolean, backup_id?} | null  恢复演练结果
 *  chunksComplete: boolean
 *  eventOrderDeterministic: boolean（D2-2 保物理顺序，默认 true）
 *  sourceParseFailures: [{source_key, note}]
 *  quarantine: [{reason, source_key, source_record_id, note}]
 *  integrityPending: [{record_id, type, missing_refs}]
 */
function gradeMigrationReadiness(input) {
  const blocking = [];
  const userAccept = [];
  const nonBlocking = [];

  for (const f of input.secretFindings || []) {
    blocking.push(makeItem('blocking', 'plaintext_secret_present', f.key,
      '历史存储存在明文密钥，必须先迁入 safeStorage 并清除（设计 §7）', { path: f.path }));
  }
  if (input.finalStoreStatus && input.finalStoreStatus !== 'empty') {
    blocking.push(makeItem('blocking', 'target_not_empty', null,
      '正式 file 目标已存在独立业务数据，正式迁移不做隐式两库合并'));
  }
  if (!input.backup || input.backup.verified !== true) {
    blocking.push(makeItem('blocking', 'backup_not_verified', null,
      '缺少已通过恢复演练的加密备份，不得切换'));
  }
  if (input.chunksComplete === false) {
    blocking.push(makeItem('blocking', 'chunks_incomplete', null, '迁移分块未齐，不能装配/切换'));
  }
  if (input.eventOrderDeterministic === false) {
    blocking.push(makeItem('blocking', 'event_order_undeterminable', 'gp:event-ledger',
      '旧事件物理顺序无法确定，不能重排迁入'));
  }
  for (const fail of input.sourceParseFailures || []) {
    if (CORE_OBJECT_KEYS.includes(fail.source_key)) {
      blocking.push(makeItem('blocking', 'core_source_unparseable', fail.source_key,
        '成长对象源整体无法解析，禁止带损切换', { note: fail.note || null }));
    } else if (WORKSPACE_KEYS.includes(fail.source_key)) {
      userAccept.push(makeItem('user_accept_required', 'workspace_source_unparseable', fail.source_key,
        '工作空间记录源无法解析，需用户明确接受缺失后继续', { note: fail.note || null }));
    } else if (REBUILDABLE_KEYS.includes(fail.source_key)) {
      nonBlocking.push(makeItem('non_blocking', 'rebuildable_source_skipped', fail.source_key,
        '可重建/对账的展示态源损坏，迁移时跳过并重建', { note: fail.note || null }));
    } else {
      userAccept.push(makeItem('user_accept_required', 'unknown_source_unparseable', fail.source_key,
        '未登记来源无法解析，需用户明确处置', { note: fail.note || null }));
    }
  }
  for (const q of input.quarantine || []) {
    if (q.reason === 'unknown_fields') {
      nonBlocking.push(makeItem('non_blocking', 'unknown_fields_quarantined', q.source_key,
        '未知字段已隔离，正式对象按已知 schema 迁入', { source_record_id: q.source_record_id || null }));
    } else if (q.reason === 'duplicate_event') {
      nonBlocking.push(makeItem('non_blocking', 'duplicate_event_deduped', q.source_key,
        '重复旧事件按物理顺序确定性去重', { source_record_id: q.source_record_id || null }));
    } else if (USER_ACCEPT_QUARANTINE_REASONS.has(q.reason)) {
      const bucket = CORE_OBJECT_KEYS.includes(q.source_key) || WORKSPACE_KEYS.includes(q.source_key)
        ? userAccept : nonBlocking;
      // 核心/工作空间对象的单条损坏需用户接受；其余降为非阻断
      const severity = bucket === userAccept ? 'user_accept_required' : 'non_blocking';
      bucket.push(makeItem(severity, 'quarantine_' + q.reason, q.source_key,
        '记录未通过内核校验，已隔离不迁入正式对象', { source_record_id: q.source_record_id || null, note: q.note || null }));
    }
  }
  for (const ip of input.integrityPending || []) {
    userAccept.push(makeItem('user_accept_required', 'integrity_pending_link', null,
      '存在悬空引用，关系修复前不被 Context Compiler/AI 使用', {
        source_record_id: ip.record_id, object_type: ip.type || null, missing_refs: ip.missing_refs || [],
      }));
  }

  const all = [...blocking, ...userAccept, ...nonBlocking];
  const grade = blocking.length ? 'blocked'
    : userAccept.some((i) => !i.accepted) ? 'awaiting_user_acceptance' : 'ready';
  return {
    grade,
    blocking,
    user_accept_required: userAccept,
    non_blocking: nonBlocking,
    summary: {
      blocking: blocking.length,
      user_accept_required: userAccept.length,
      accepted: userAccept.filter((i) => i.accepted).length,
      non_blocking: nonBlocking.length,
      total: all.length,
    },
  };
}

/**
 * 用户逐条显式接受。acceptedIds 必须精确命中 user_accept_required 项；
 * 不提供"一键全收"之外的隐式默认（调用方若要全收必须显式传全部 id）。
 */
function applyUserAcceptance(report, acceptedIds, nowIso) {
  const ids = new Set(acceptedIds || []);
  const accept = report.user_accept_required.map((it) => {
    if (it.accepted) return it;
    if (!ids.has(it.id)) return it;
    return { ...it, accepted: true, accepted_at: nowIso || new Date().toISOString() };
  });
  const stillPending = accept.filter((i) => !i.accepted);
  const next = {
    ...report,
    user_accept_required: accept,
    grade: report.blocking.length ? 'blocked' : (stillPending.length ? 'awaiting_user_acceptance' : 'ready'),
  };
  next.summary = {
    ...report.summary,
    user_accept_required: accept.length,
    accepted: accept.filter((i) => i.accepted).length,
  };
  // 未知 id 报错，防止 UI 传错被静默吞掉
  const known = new Set(report.user_accept_required.map((i) => i.id));
  for (const id of ids) if (!known.has(id)) { const e = new Error('未知的待接受项：' + id); e.code = 'ERR_UNKNOWN_ACCEPT_ITEM'; throw e; }
  return next;
}

module.exports = {
  gradeMigrationReadiness,
  applyUserAcceptance,
  CORE_OBJECT_KEYS,
  WORKSPACE_KEYS,
  REBUILDABLE_KEYS,
};
