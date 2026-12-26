'use strict';
/**
 * D3b-2 growth-drafts.json 严格读写与草稿闭包双模式（设计 v0.2.2 §4.1.2/§4.1.3）。
 *
 * 替代 main.cjs 中带副作用的 loadDrafts()（吞损坏 JSON + 读取时顺带 TTL 重写）与
 * writeDrafts()（无父目录 fsync）。擦除协调器只允许引用本模块：
 *  - readDraftsStrict：不存在→{present:false,drafts:[]}；JSON 损坏/非数组/条目形状错
 *    一律 ERR_STORAGE_CORRUPT fail-closed，绝不自动重写、修复或 TTL 清理；
 *  - TTL 只在规划时只读排除（partitionLiveDrafts），不触发任何删除/重写；
 *  - rewriteDraftsStrict：严格形状校验后 tmp→fsync→回读→rename→父目录 fsync；
 *  - 归属判定（submission_idempotency_key / supersedes_submission_key 键链）属于
 *    coordinator 规划侧，本模块禁止读/匹配 title 自由文本，只提供双模式执行原语：
 *      subset_filter：按冻结 planned_ids 过滤删除，deleted+absent 必须恰为 planned；
 *        plan 时在、执行时文件缺失且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）；
 *      global_file_delete：unlink 整个文件，文件不存在（首次删/重放）都算幂等成功。
 */
const fs = require('fs');
const path = require('path');
const {
  erasureError,
  writeFileAtomicFsync,
  removeFileAtomic,
  fsyncDir,
} = require('./erasure-fs.cjs');

const DRAFTS_FILE = 'growth-drafts.json';
/** 与 main.cjs DRAFT_TTL_MS 保持一致（7 天）；仅用于规划时只读排除 */
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** 草稿条目固定键（与 main.cjs upsertDraft 写出形状一致），未知键拒绝。
 *  P7 复验 R4：新增 source_action_ref（来源依赖随草稿身份保留）。为兼容旧档，
 *  既接受 10 键旧形状（无 source_action_ref，视为 null），也接受 11 键新形状。*/
const DRAFT_KEYS = [
  'created_at',
  'draft_id',
  'due_date',
  'expires_at',
  'source_action_ref',
  'status',
  'submission_fingerprint',
  'submission_idempotency_key',
  'supersedes_submission_key',
  'title',
  'updated_at',
];
const LEGACY_DRAFT_KEYS = DRAFT_KEYS.filter((k) => k !== 'source_action_ref');

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}
function isIso(v) {
  return typeof v === 'string' && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
}
function isNullableString(v) {
  return v === null || typeof v === 'string';
}

/** 严格校验单条草稿；返回错误描述或 null */
function validateDraftItem(item, i) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return `drafts[${i}] 必须是对象`;
  }
  const keys = Object.keys(item).sort();
  const newKeys = DRAFT_KEYS.slice().sort().join(',');
  const oldKeys = LEGACY_DRAFT_KEYS.slice().sort().join(',');
  if (keys.join(',') !== newKeys && keys.join(',') !== oldKeys) {
    return `drafts[${i}] 字段集合非法（允许 ${LEGACY_DRAFT_KEYS.length} 键旧档或 ${DRAFT_KEYS.length} 键新档，未知键拒绝）`;
  }
  if (!isUuid(item.draft_id)) return `drafts[${i}].draft_id 必须是 UUID`;
  if (typeof item.title !== 'string') return `drafts[${i}].title 必须是字符串`;
  if (!isNullableString(item.due_date)) return `drafts[${i}].due_date 必须是字符串或 null`;
  if (typeof item.status !== 'string' || item.status.length < 1) {
    return `drafts[${i}].status 必须是非空字符串`;
  }
  if (!isNullableString(item.submission_idempotency_key)) {
    return `drafts[${i}].submission_idempotency_key 必须是字符串或 null`;
  }
  if (!isNullableString(item.submission_fingerprint)) {
    return `drafts[${i}].submission_fingerprint 必须是字符串或 null`;
  }
  if (!isNullableString(item.supersedes_submission_key)) {
    return `drafts[${i}].supersedes_submission_key 必须是字符串或 null`;
  }
  // P7 复验 R4：来源依赖随草稿身份保留；合法 UUID 或 null/undefined（旧 10 键档无此字段）
  if (item.source_action_ref !== undefined && item.source_action_ref !== null && !isUuid(item.source_action_ref)) {
    return `drafts[${i}].source_action_ref 必须是 UUID 或 null`;
  }
  if (!isIso(item.created_at)) return `drafts[${i}].created_at 必须是 ISO UTC 时间`;
  if (!isIso(item.updated_at)) return `drafts[${i}].updated_at 必须是 ISO UTC 时间`;
  if (item.expires_at !== null && !isIso(item.expires_at)) {
    return `drafts[${i}].expires_at 必须是 ISO UTC 时间或 null`;
  }
  return null;
}

/** 严格校验裸 JSON 数组（growth-drafts.json 无版本信封）；返回错误描述或 null */
function validateDraftList(raw) {
  if (!Array.isArray(raw)) return 'growth-drafts.json 顶层必须是数组';
  for (let i = 0; i < raw.length; i++) {
    const err = validateDraftItem(raw[i], i);
    if (err) return err;
  }
  const ids = new Set();
  for (const d of raw) {
    if (ids.has(d.draft_id)) return `draft_id 重复：${d.draft_id}`;
    ids.add(d.draft_id);
  }
  return null;
}

function draftsPath(userDataDir) {
  return path.join(userDataDir, DRAFTS_FILE);
}

/**
 * 严格只读草稿文件（无任何副作用）。
 * @returns {{present:false,drafts:[]}|{present:true,drafts:object[]}}
 */
function readDraftsStrict(userDataDir) {
  const file = draftsPath(userDataDir);
  if (!fs.existsSync(file)) return { present: false, drafts: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw erasureError('ERR_STORAGE_CORRUPT', 'growth-drafts.json 无法解析：' + e.message);
  }
  const err = validateDraftList(raw);
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', err);
  return { present: true, drafts: raw };
}

/**
 * 规划时只读 TTL 排除（不重写文件、不删除过期条目）。
 * expires_at 已过的草稿不进 planned 计数，也不触发协调器删除（7 天 TTL 自然清除，
 * 不宣称已擦）。
 */
function partitionLiveDrafts(drafts, now) {
  const t = now instanceof Date ? now.getTime() : Date.parse(now);
  const live = [];
  const expired = [];
  for (const d of drafts) {
    if (d.expires_at && Date.parse(d.expires_at) <= t) expired.push(d);
    else live.push(d);
  }
  return { live, expired };
}

/** plan 时全量/存活快照（global 记全量 live IDs；subset 由规划侧按键链命中集合另算） */
function snapshotDraftIds(userDataDir, now = new Date()) {
  const { present, drafts } = readDraftsStrict(userDataDir);
  if (!present) return { file_present: false, live_ids: [], expired_count: 0 };
  const { live, expired } = partitionLiveDrafts(drafts, now);
  return { file_present: true, live_ids: live.map((d) => d.draft_id), expired_count: expired.length };
}

/** 严格校验后原子重写完整数组（tmp→fsync→回读→rename→父目录 fsync） */
function rewriteDraftsStrict(userDataDir, drafts) {
  const err = validateDraftList(drafts);
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', '待写草稿列表不合法：' + err);
  writeFileAtomicFsync(draftsPath(userDataDir), JSON.stringify(drafts, null, 2));
}

function assertUuidSet(ids, label) {
  if (!Array.isArray(ids)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 必须是数组');
  for (const id of ids) {
    if (!isUuid(id)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 含非 UUID：' + String(id));
  }
}

/**
 * subset_filter 执行：按冻结 planned_ids 从文件中过滤删除。
 * 成功判定 deleted_ids + already_absent_ids 恰为 planned_ids（保持冻结顺序）；
 * 首次执行 deleted 命中，重放全部 already_absent。
 * plan 时文件在、执行时缺失且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）；
 * planned 为空且文件缺失合法（plan 时即无草稿文件）。
 */
function applySubsetFilter(userDataDir, plannedIds) {
  assertUuidSet(plannedIds, 'planned_ids');
  const planned = [...new Set(plannedIds)];
  const { present, drafts } = readDraftsStrict(userDataDir);
  if (!present) {
    if (planned.length === 0) {
      return { file_present: false, deleted_ids: [], already_absent_ids: [] };
    }
    throw erasureError(
      'ERR_ERASURE_DRAFTS_DRIFT',
      'plan 时草稿文件存在但执行时缺失，且 planned_ids 非空，进入 recovery，不猜写文件',
    );
  }
  const presentIds = new Set(drafts.map((d) => d.draft_id));
  const deletedIds = [];
  const alreadyAbsentIds = [];
  for (const id of planned) {
    if (presentIds.has(id)) deletedIds.push(id);
    else alreadyAbsentIds.push(id);
  }
  if (deletedIds.length > 0) {
    const deletedSet = new Set(deletedIds);
    const remaining = drafts.filter((d) => !deletedSet.has(d.draft_id));
    rewriteDraftsStrict(userDataDir, remaining);
  }
  return { file_present: true, deleted_ids: deletedIds, already_absent_ids: alreadyAbsentIds };
}

/**
 * global_file_delete 执行：unlink 整个 growth-drafts.json + 父目录 fsync。
 * 幂等成功 = 文件不存在（首次删除或重放已删除都成功），global 不产生"文件缺失即 recovery"。
 */
function applyGlobalFileDelete(userDataDir) {
  const file = draftsPath(userDataDir);
  const presentBefore = fs.existsSync(file);
  const deleted = removeFileAtomic(file);
  if (!deleted && presentBefore) {
    // existsSync 为真但删除失败：removeFileAtomic 内部 rmSync 已尽力，显式抛错而非静默
    throw erasureError('ERR_WRITE_FAILED', 'growth-drafts.json 删除失败（global 闭包未完成）');
  }
  if (presentBefore) fsyncDir(userDataDir);
  return { deleted, file_present_before: presentBefore };
}

module.exports = {
  DRAFTS_FILE,
  DRAFT_TTL_MS,
  DRAFT_KEYS,
  LEGACY_DRAFT_KEYS,
  validateDraftItem,
  validateDraftList,
  draftsPath,
  readDraftsStrict,
  partitionLiveDrafts,
  snapshotDraftIds,
  rewriteDraftsStrict,
  applySubsetFilter,
  applyGlobalFileDelete,
};
