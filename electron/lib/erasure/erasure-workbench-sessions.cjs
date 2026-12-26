'use strict';
/**
 * W4：growth-data/workbench-sessions.json 严格读写与临时会话擦除收敛
 * （契约 docs/WORKBENCH-SESSION-CONTRACT.md v2.1；对齐 erasure-drafts.cjs 的 D3b 纪律）。
 *
 * 擦除协调器只允许引用本模块：
 *  - readSessionsStrict：文件不存在→{present:false,sessions:[]}；JSON 损坏/信封形状错/
 *    条目字段集合错一律 ERR_STORAGE_CORRUPT fail-closed，绝不自动重写或修复；
 *  - TTL 只读排除（partitionLiveSessions）不触发任何删除/重写；W4 收口 4 起，
 *    擦除归属与规划覆盖**全部在盘会话（含 TTL 过期未删的）**，不留磁盘残留；
 *  - 会话引用（sessionReferences）用于子集归属：会话引用了被擦对象 → 会话随行收敛；
 *    引用集含 keep_plan/archived_refs/选择集与 confirmed_snapshot 的知识与锚点；
 *  - applySubsetFilter：按冻结 planned session_id 过滤删除，deleted+absent 恰为 planned；
 *    plan 时在、执行时缺且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）；
 *  - applyGlobalFileDelete：unlink 整个文件，幂等成功。
 *
 * 本模块不做任何业务写路径；应用侧 CRUD 在 electron/lib/workbench/workbench-sessions.cjs，
 * 两者共用同一文件与同一校验口径。
 */
const fs = require('fs');
const path = require('path');
const {
  erasureError,
  writeFileAtomicFsync,
  removeFileAtomic,
  fsyncDir,
} = require('./erasure-fs.cjs');

const WORKBENCH_SESSIONS_FILE = 'workbench-sessions.json';
/** 与 kernel WORKBENCH_SESSION_TTL_MS 一致（30 天，契约 v2）；仅用于规划时只读排除 */
const WORKBENCH_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const SESSION_PHASES = ['draft', 'awaiting_confirmation', 'running', 'action_created', 'archived', 'abandoned'];
const SESSION_ORIGINS = ['chat', 'workbench'];

/** 会话记录恰好 25 个固定键（V5 增来源 thread/message 身份；不含回复正文），未知键拒绝 */
const SESSION_KEYS = [
  'session_id',
  'title',
  'request_text',
  'origin',
  'source_thread_id',
  'source_message_id',
  'phase',
  'selected_material_ids',
  'selected_capability_ids',
  'confirmed_snapshot',
  'run_status',
  'pending_action',
  'saved_action_id',
  'reflection_ids',
  'keep_plan',
  'archived_refs',
  'archive_receipt_id',
  'created_at',
  'updated_at',
  'revision',
  'change_log',
  'expires_at',
  'failure_note',
];

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}
function isIso(v) {
  return typeof v === 'string' && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
}
function isUuidArray(v, max) {
  return Array.isArray(v) && v.length <= max && v.every(isUuid);
}
/** 能力 ID 放宽（W4 收口 1）：内置能力 'builtin.*' 等非 UUID 标识，1..120 字符 */
function isCapabilityArray(v, max) {
  return (
    Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && x.trim().length >= 1 && x.length <= 120)
  );
}
/** pending_action 形状（W4 收口 1）：{title 1..200, due_date string≤40|null} 或 null */
function isValidPendingAction(v) {
  if (v === null) return true;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v).sort().join(',');
  if (keys !== 'due_date,title') return false;
  if (typeof v.title !== 'string' || v.title.length < 1 || v.title.length > 200) return false;
  if (v.due_date !== null && (typeof v.due_date !== 'string' || v.due_date.length > 40)) return false;
  return true;
}

/** 严格校验单条会话；返回错误描述或 null */
function validateSessionItem(item, i) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return `sessions[${i}] 必须是对象`;
  }
  const keys = Object.keys(item).sort();
  if (keys.length > SESSION_KEYS.length || keys.some((k) => !SESSION_KEYS.includes(k))) {
    return `sessions[${i}] 字段集合非法（最多允许 ${SESSION_KEYS.length} 个固定键，未知键拒绝）`;
  }
  // W4 收口 4（二次退回·升级兼容）：契约 v2.0 旧档（同 schema_version:1）缺
  // pending_action 键——按契约升级规则读入时归一补 null（就地补齐，信封校验照常
  // 走后续逐字段校验），其余字段仍严格校验；V5 新档 25 键。
  if (!Object.prototype.hasOwnProperty.call(item, 'pending_action')) {
    item.pending_action = null;
  }
  // V5 旧档兼容：只补来源身份，不生成或回填任何回复正文。
  if (!Object.prototype.hasOwnProperty.call(item, 'source_thread_id')) item.source_thread_id = null;
  if (!Object.prototype.hasOwnProperty.call(item, 'source_message_id')) item.source_message_id = null;
  for (const key of ['source_thread_id', 'source_message_id']) {
    const value = item[key];
    if (value !== null && (typeof value !== 'string' || value.length < 1 || value.length > 120)) {
      return `sessions[${i}].${key} 必须是 1..120 字符或 null`;
    }
  }
  if (!isUuid(item.session_id)) return `sessions[${i}].session_id 必须是 UUID`;
  if (typeof item.title !== 'string' || item.title.length < 1 || item.title.length > 200) {
    return `sessions[${i}].title 必须是 1..200 字符`;
  }
  if (typeof item.request_text !== 'string' || item.request_text.length > 16000) {
    return `sessions[${i}].request_text 必须是 ≤16000 字符（归档清理后允许空串）`;
  }
  if (!SESSION_ORIGINS.includes(item.origin)) return `sessions[${i}].origin 非法`;
  if (!SESSION_PHASES.includes(item.phase)) return `sessions[${i}].phase 非法`;
  if (!isUuidArray(item.selected_material_ids, 100)) return `sessions[${i}].selected_material_ids 必须是 UUID 数组`;
  if (!isCapabilityArray(item.selected_capability_ids, 100)) {
    return `sessions[${i}].selected_capability_ids 必须是 1..120 字符数组`;
  }
  if (item.confirmed_snapshot !== null && (typeof item.confirmed_snapshot !== 'object' || Array.isArray(item.confirmed_snapshot))) {
    return `sessions[${i}].confirmed_snapshot 必须是对象或 null`;
  }
  if (item.run_status !== null && (typeof item.run_status !== 'object' || Array.isArray(item.run_status))) {
    return `sessions[${i}].run_status 必须是对象或 null`;
  }
  if (!isValidPendingAction(item.pending_action)) {
    return `sessions[${i}].pending_action 必须是 {title,due_date} 或 null`;
  }
  if (item.saved_action_id !== null && !isUuid(item.saved_action_id)) {
    return `sessions[${i}].saved_action_id 必须是 UUID 或 null`;
  }
  if (!isUuidArray(item.reflection_ids, 100)) return `sessions[${i}].reflection_ids 必须是 UUID 数组`;
  const kp = item.keep_plan;
  if (
    !kp || typeof kp !== 'object' || Array.isArray(kp) ||
    !isUuidArray(kp.action_ids, 50) || !isUuidArray(kp.reflection_ids, 50) || !isUuidArray(kp.knowledge_ids, 50)
  ) {
    return `sessions[${i}].keep_plan 形状非法`;
  }
  if (!Array.isArray(item.archived_refs) || item.archived_refs.length > 150) {
    return `sessions[${i}].archived_refs 必须是 ≤150 的数组`;
  }
  if (item.archive_receipt_id !== null && typeof item.archive_receipt_id !== 'string') {
    return `sessions[${i}].archive_receipt_id 必须是字符串或 null`;
  }
  if (!isIso(item.created_at)) return `sessions[${i}].created_at 必须是 ISO UTC 时间`;
  if (!isIso(item.updated_at)) return `sessions[${i}].updated_at 必须是 ISO UTC 时间`;
  if (!Number.isInteger(item.revision) || item.revision < 1) return `sessions[${i}].revision 必须是 ≥1 整数`;
  if (!Array.isArray(item.change_log) || item.change_log.length > 200) {
    return `sessions[${i}].change_log 必须是 ≤200 的数组`;
  }
  if (!isIso(item.expires_at)) return `sessions[${i}].expires_at 必须是 ISO UTC 时间`;
  if (item.failure_note !== null && typeof item.failure_note !== 'string') {
    return `sessions[${i}].failure_note 必须是字符串或 null`;
  }
  return null;
}

/** 严格校验信封 {schema_version:1, sessions:[]}；返回错误描述或 null */
function validateSessionEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'workbench-sessions.json 顶层必须是对象';
  if (raw.schema_version !== 1) return 'workbench-sessions.json schema_version 必须 === 1';
  if (!Array.isArray(raw.sessions)) return 'workbench-sessions.json sessions 必须是数组';
  if (raw.sessions.length > 200) return 'workbench-sessions.json sessions 超过上限 200';
  for (let i = 0; i < raw.sessions.length; i++) {
    const err = validateSessionItem(raw.sessions[i], i);
    if (err) return err;
  }
  const ids = new Set();
  for (const s of raw.sessions) {
    if (ids.has(s.session_id)) return `session_id 重复：${s.session_id}`;
    ids.add(s.session_id);
  }
  return null;
}

function sessionsPath(growthDataDir) {
  return path.join(growthDataDir, WORKBENCH_SESSIONS_FILE);
}

/**
 * 严格只读会话文件（无任何副作用）。
 * @returns {{present:false,sessions:[]}|{present:true,sessions:object[]}}
 */
function readSessionsStrict(growthDataDir) {
  const file = sessionsPath(growthDataDir);
  if (!fs.existsSync(file)) return { present: false, sessions: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw erasureError('ERR_STORAGE_CORRUPT', 'workbench-sessions.json 无法解析：' + e.message);
  }
  const err = validateSessionEnvelope(raw);
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', err);
  return { present: true, sessions: raw.sessions };
}

/** 规划时只读 TTL 排除（不重写文件、不删除过期条目）。 */
function partitionLiveSessions(sessions, now) {
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  const live = [];
  const expired = [];
  for (const s of sessions) {
    if (s.expires_at && Date.parse(s.expires_at) <= t) expired.push(s);
    else live.push(s);
  }
  return { live, expired };
}

/** plan 时全量/存活快照（global 记全量 live IDs；subset 由规划侧按引用归属另算） */
function snapshotSessionIds(growthDataDir, now = new Date()) {
  const { present, sessions } = readSessionsStrict(growthDataDir);
  if (!present) return { file_present: false, live_ids: [], expired_count: 0 };
  const { live, expired } = partitionLiveSessions(sessions, now);
  return { file_present: true, live_ids: live.map((s) => s.session_id), expired_count: expired.length };
}

/**
 * 会话引用的对象 ID 全集（子集归属依据）：保存的行动/复盘、保留计划、归档快照、
 * 追加的材料与能力，以及 confirmed_snapshot 里的知识与锚点（W4 收口 4：
 * 仅存在于快照的知识/锚点也必须进入归属集合，否则擦除后残留会话）。
 * id 统一小写比较。
 */
function sessionReferences(session) {
  const refs = [];
  if (session.saved_action_id) refs.push(session.saved_action_id);
  for (const id of session.reflection_ids || []) refs.push(id);
  const kp = session.keep_plan || {};
  for (const id of kp.action_ids || []) refs.push(id);
  for (const id of kp.reflection_ids || []) refs.push(id);
  for (const id of kp.knowledge_ids || []) refs.push(id);
  for (const ref of session.archived_refs || []) {
    if (ref && ref.id) refs.push(ref.id);
  }
  for (const id of session.selected_material_ids || []) refs.push(id);
  for (const id of session.selected_capability_ids || []) refs.push(id);
  const snap = session.confirmed_snapshot;
  if (snap && typeof snap === 'object' && !Array.isArray(snap)) {
    for (const id of Array.isArray(snap.knowledge_ids) ? snap.knowledge_ids : []) refs.push(id);
    const anchor = snap.anchor;
    if (anchor && typeof anchor === 'object' && !Array.isArray(anchor) && anchor.id) refs.push(anchor.id);
    else if (typeof anchor === 'string' && anchor) refs.push(anchor);
  }
  return refs.map((id) => String(id).toLowerCase());
}

/** 严格校验后原子重写信封（tmp→fsync→回读→rename→父目录 fsync） */
function rewriteSessionsStrict(growthDataDir, sessions) {
  const err = validateSessionEnvelope({ schema_version: 1, sessions });
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', '待写会话列表不合法：' + err);
  writeFileAtomicFsync(sessionsPath(growthDataDir), JSON.stringify({ schema_version: 1, sessions }, null, 2));
}

function assertUuidSet(ids, label) {
  if (!Array.isArray(ids)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 必须是数组');
  for (const id of ids) {
    if (!isUuid(id)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 含非 UUID：' + String(id));
  }
}

/**
 * subset_filter 执行：按冻结 planned session_id 过滤删除。
 * 成功判定 deleted_ids + already_absent_ids 恰为 planned_ids；
 * plan 时文件在、执行时缺失且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）。
 */
function applySubsetFilter(growthDataDir, plannedIds) {
  assertUuidSet(plannedIds, 'planned_ids');
  const planned = [...new Set(plannedIds)];
  const { present, sessions } = readSessionsStrict(growthDataDir);
  if (!present) {
    if (planned.length === 0) {
      return { file_present: false, deleted_ids: [], already_absent_ids: [] };
    }
    throw erasureError(
      'ERR_ERASURE_DRAFTS_DRIFT',
      'plan 时工作台会话文件存在但执行时缺失，且 planned_ids 非空，进入 recovery，不猜写文件',
    );
  }
  const presentIds = new Set(sessions.map((s) => s.session_id));
  const deletedIds = [];
  const alreadyAbsentIds = [];
  for (const id of planned) {
    if (presentIds.has(id)) deletedIds.push(id);
    else alreadyAbsentIds.push(id);
  }
  if (deletedIds.length > 0) {
    const deletedSet = new Set(deletedIds);
    const remaining = sessions.filter((s) => !deletedSet.has(s.session_id));
    rewriteSessionsStrict(growthDataDir, remaining);
  }
  return { file_present: true, deleted_ids: deletedIds, already_absent_ids: alreadyAbsentIds };
}

/** global_file_delete 执行：unlink 整个文件 + 父目录 fsync，幂等成功。 */
function applyGlobalFileDelete(growthDataDir) {
  const file = sessionsPath(growthDataDir);
  const presentBefore = fs.existsSync(file);
  const deleted = removeFileAtomic(file);
  if (!deleted && presentBefore) {
    throw erasureError('ERR_WRITE_FAILED', 'workbench-sessions.json 删除失败（global 闭包未完成）');
  }
  if (presentBefore) fsyncDir(growthDataDir);
  return { deleted, file_present_before: presentBefore };
}

module.exports = {
  WORKBENCH_SESSIONS_FILE,
  WORKBENCH_SESSION_TTL_MS,
  SESSION_KEYS,
  validateSessionItem,
  validateSessionEnvelope,
  sessionsPath,
  readSessionsStrict,
  partitionLiveSessions,
  snapshotSessionIds,
  sessionReferences,
  rewriteSessionsStrict,
  applySubsetFilter,
  applyGlobalFileDelete,
};
