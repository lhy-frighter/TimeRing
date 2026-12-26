'use strict';
/**
 * P5：growth-data/capability-evidence.json 严格读写与证据集擦除收敛
 * （契约 docs/CAPABILITY-EVIDENCE-CONTRACT.md v1；对齐 erasure-workbench-sessions.cjs 的 D3b 纪律）。
 *
 * 擦除协调器只允许引用本模块：
 *  - readSetsStrict：文件不存在→{present:false,sets:[]}；JSON 损坏/信封形状错/条目字段集合错
 *    一律 ERR_STORAGE_CORRUPT fail-closed，绝不自动重写或修复；
 *  - 证据集**无 TTL**（用户自己的判断不是临时物），所以没有 TTL 排除；
 *  - 集合引用（setReferences）用于子集归属：**只按 goal_id**。条目上的 practice_id
 *    不是归属依据——一条来源被擦不该让整份证据集消失（见 setReferences 注释）；
 *  - detachRemovedPractices：擦除摘引用。把指向被擦对象的 practice_id 置空，
 *    集合与条目都留在原位（与 knowledge_collection.member_unit_ids 同一语义）；
 *  - applySubsetFilter：按冻结 planned set_id 过滤删除，deleted+absent 恰为 planned；
 *    plan 时在、执行时缺且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）；
 *  - applyGlobalFileDelete：unlink 整个文件，幂等成功。
 *
 * 本模块不做任何业务写路径；应用侧 CRUD 在 electron/lib/evidence/capability-evidence.cjs，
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

const CAPABILITY_EVIDENCE_FILE = 'capability-evidence.json';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** 集合记录恰好 10 个固定键（与 kernel CapabilityEvidenceSetSchema 一致），未知键拒绝 */
const SET_KEYS = [
  'set_id',
  'goal_id',
  'title',
  'summary',
  'items',
  'created_at',
  'updated_at',
  'revision',
  'change_log',
];
/** 条目恰好 8 个固定键（与 kernel CapabilityEvidenceItemSchema 一致） */
const ITEM_KEYS = [
  'item_id',
  'practice_id',
  'capability_gap',
  'applicable_context',
  'selected',
  'added_at',
  'edited_at',
  'order',
];
const CHANGE_LOG_KEYS = ['seq', 'at', 'actor', 'intent', 'fields', 'detail'];

const INTENTS = ['create', 'update_set', 'add_item', 'edit_item', 'remove_item', 'set_selection', 'export', 'detach_source'];
const MAX_SETS = 50;
const MAX_ITEMS = 100;
const MAX_CHANGE_LOG = 200;

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}
function isIso(v) {
  return typeof v === 'string' && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
}
function hasExactKeys(obj, keys) {
  const actual = Object.keys(obj).sort();
  const expected = keys.slice().sort();
  if (actual.length !== expected.length) return false;
  return actual.every((k, i) => k === expected[i]);
}

/** 严格校验单条证据；返回错误描述或 null */
function validateItem(item, i) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return `items[${i}] 必须是对象`;
  if (!hasExactKeys(item, ITEM_KEYS)) {
    return `items[${i}] 字段集合非法（必须恰好 ${ITEM_KEYS.length} 个固定键，未知键拒绝）`;
  }
  if (!isUuid(item.item_id)) return `items[${i}].item_id 必须是 UUID`;
  // practice_id 可空：来源被擦后引用摘空，条目与用户判断保留
  if (item.practice_id !== null && !isUuid(item.practice_id)) {
    return `items[${i}].practice_id 必须是 UUID 或 null`;
  }
  if (typeof item.capability_gap !== 'string' || item.capability_gap.length > 1000) {
    return `items[${i}].capability_gap 必须是 ≤1000 字符`;
  }
  if (typeof item.applicable_context !== 'string' || item.applicable_context.length > 2000) {
    return `items[${i}].applicable_context 必须是 ≤2000 字符`;
  }
  if (typeof item.selected !== 'boolean') return `items[${i}].selected 必须是布尔`;
  if (!isIso(item.added_at)) return `items[${i}].added_at 必须是 ISO 时间`;
  if (item.edited_at !== null && !isIso(item.edited_at)) return `items[${i}].edited_at 必须是 ISO 或 null`;
  if (!Number.isInteger(item.order) || item.order < 0) return `items[${i}].order 必须是非负整数`;
  return null;
}

/** 严格校验单套证据集；返回错误描述或 null */
function validateSet(set, i) {
  if (!set || typeof set !== 'object' || Array.isArray(set)) return `sets[${i}] 必须是对象`;
  if (!hasExactKeys(set, SET_KEYS)) {
    return `sets[${i}] 字段集合非法（必须恰好 ${SET_KEYS.length} 个固定键，未知键拒绝）`;
  }
  if (!isUuid(set.set_id)) return `sets[${i}].set_id 必须是 UUID`;
  if (!isUuid(set.goal_id)) return `sets[${i}].goal_id 必须是 UUID`;
  if (typeof set.title !== 'string' || set.title.length < 1 || set.title.length > 200) {
    return `sets[${i}].title 必须是 1..200 字符`;
  }
  if (typeof set.summary !== 'string' || set.summary.length > 2000) {
    return `sets[${i}].summary 必须是 ≤2000 字符`;
  }
  if (!Array.isArray(set.items) || set.items.length > MAX_ITEMS) {
    return `sets[${i}].items 必须是 ≤${MAX_ITEMS} 的数组`;
  }
  for (let j = 0; j < set.items.length; j += 1) {
    const err = validateItem(set.items[j], j);
    if (err) return `sets[${i}].${err}`;
  }
  if (!isIso(set.created_at)) return `sets[${i}].created_at 必须是 ISO 时间`;
  if (!isIso(set.updated_at)) return `sets[${i}].updated_at 必须是 ISO 时间`;
  if (!Number.isInteger(set.revision) || set.revision < 1) return `sets[${i}].revision 必须 ≥1`;
  if (!Array.isArray(set.change_log) || set.change_log.length > MAX_CHANGE_LOG) {
    return `sets[${i}].change_log 必须是 ≤${MAX_CHANGE_LOG} 的数组`;
  }
  for (let j = 0; j < set.change_log.length; j += 1) {
    const entry = set.change_log[j];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return `sets[${i}].change_log[${j}] 必须是对象`;
    }
    if (!hasExactKeys(entry, CHANGE_LOG_KEYS)) {
      return `sets[${i}].change_log[${j}] 字段集合非法`;
    }
    if (!Number.isInteger(entry.seq) || entry.seq < 1) return `sets[${i}].change_log[${j}].seq 非法`;
    if (!isIso(entry.at)) return `sets[${i}].change_log[${j}].at 非法`;
    if (entry.actor !== 'user' && entry.actor !== 'system') return `sets[${i}].change_log[${j}].actor 非法`;
    if (!INTENTS.includes(entry.intent)) return `sets[${i}].change_log[${j}].intent 非法`;
    if (!Array.isArray(entry.fields) || entry.fields.length > 32) {
      return `sets[${i}].change_log[${j}].fields 非法`;
    }
    if (typeof entry.detail !== 'string' || entry.detail.length > 500) {
      return `sets[${i}].change_log[${j}].detail 非法`;
    }
  }
  return null;
}

/** 严格校验信封；返回错误描述或 null */
function validateEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '信封必须是对象';
  if (!hasExactKeys(raw, ['schema_version', 'sets'])) {
    return '信封字段集合非法（只允许 schema_version 与 sets）';
  }
  if (raw.schema_version !== 1) return 'schema_version 必须是 1';
  if (!Array.isArray(raw.sets) || raw.sets.length > MAX_SETS) {
    return `sets 必须是 ≤${MAX_SETS} 的数组`;
  }
  for (let i = 0; i < raw.sets.length; i += 1) {
    const err = validateSet(raw.sets[i], i);
    if (err) return err;
  }
  return null;
}

function setsPath(growthDataDir) {
  return path.join(growthDataDir, CAPABILITY_EVIDENCE_FILE);
}

/** 严格读取；不存在→{present:false,sets:[]}；任何损坏 fail-closed */
function readSetsStrict(growthDataDir) {
  const file = setsPath(growthDataDir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { present: false, sets: [] };
    throw erasureError('ERR_STORAGE_CORRUPT', 'capability-evidence.json 无法读取：' + e.message);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw erasureError('ERR_STORAGE_CORRUPT', 'capability-evidence.json 无法解析：' + e.message);
  }
  const err = validateEnvelope(raw);
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', err);
  return { present: true, sets: raw.sets };
}

/** plan 时全量快照（无 TTL：证据集不是临时物，全部在盘集合都算存活） */
function snapshotSetIds(growthDataDir) {
  const { present, sets } = readSetsStrict(growthDataDir);
  if (!present) return { file_present: false, live_ids: [], expired_count: 0 };
  return { file_present: true, live_ids: sets.map((s) => s.set_id), expired_count: 0 };
}

/**
 * 集合归属依据：**只有** `goal_id`。
 *
 * 早先这里也收每条 `item.practice_id`，结果是「擦掉一条实践 → 整份证据集被判应删」，
 * 直接违背产品语义：证据集是用户对某个长期目标的判断，一条来源没了，
 * 同一套里其它条证据往往还活着、用户还要继续用。
 * 正确做法与 `knowledge_collection.member_unit_ids` 一致：集合存活、条目留在原位、
 * 只把 `practice_id` 摘空（见 `detachRemovedPractices`）。
 * 只收结构化 ID——禁止读 title/summary/capability_gap/applicable_context 自由文本。
 */
function setReferences(set) {
  const refs = [];
  if (set && set.goal_id) refs.push(set.goal_id);
  return refs.map((id) => String(id).toLowerCase());
}

/**
 * 擦除摘引用：把指向被擦对象的 `practice_id` 置空，集合与条目都留着。
 *
 * 与 `applySubsetFilter` 不同——这里不删任何 set，只改字段，
 * 因此幂等判定是「本次改了几条」，不是「删了几个文件」。
 * 返回 `{ changed_sets, detached_items }`，供回执如实记录。
 */
function detachRemovedPractices(growthDataDir, removedIds) {
  const gone = new Set((Array.isArray(removedIds) ? removedIds : []).map((v) => String(v).toLowerCase()));
  if (gone.size === 0) return { changed_sets: 0, detached_items: 0 };
  const { present, sets } = readSetsStrict(growthDataDir);
  if (!present) return { changed_sets: 0, detached_items: 0 };
  const now = new Date().toISOString();
  let changedSets = 0;
  let detached = 0;
  const next = sets.map((set) => {
    let touched = 0;
    const items = (set.items || []).map((it) => {
      if (!it || !it.practice_id) return it;
      if (!gone.has(String(it.practice_id).toLowerCase())) return it;
      touched += 1;
      return { ...it, practice_id: null, edited_at: now };
    });
    if (touched === 0) return set;
    changedSets += 1;
    detached += touched;
    return {
      ...set,
      items,
      updated_at: now,
      revision: (set.revision || 1) + 1,
      change_log: nextDetachLog(set.change_log, now, touched),
    };
  });
  if (changedSets > 0) rewriteSetsStrict(growthDataDir, next);
  return { changed_sets: changedSets, detached_items: detached };
}

/** 摘引用写一条 change_log（保留尾部 200 条，与 kernel 同口径）。 */
function nextDetachLog(log, at, touched) {
  const prev = Array.isArray(log) ? log : [];
  const seq = prev.length === 0 ? 1 : prev[prev.length - 1].seq + 1;
  const next = [...prev, {
    seq,
    at,
    actor: 'system',
    intent: 'detach_source',
    fields: ['practice_id'],
    detail: `${touched} 条证据的来源已擦除，引用已摘除（判断保留）`,
  }];
  return next.length > MAX_CHANGE_LOG ? next.slice(next.length - MAX_CHANGE_LOG) : next;
}

/** 严格校验后原子重写信封（tmp→fsync→回读→rename→父目录 fsync） */
function rewriteSetsStrict(growthDataDir, sets) {
  const err = validateEnvelope({ schema_version: 1, sets });
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', '待写证据集列表不合法：' + err);
  writeFileAtomicFsync(setsPath(growthDataDir), JSON.stringify({ schema_version: 1, sets }, null, 2));
}

function assertUuidSet(ids, label) {
  if (!Array.isArray(ids)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 必须是数组');
  for (const id of ids) {
    if (!isUuid(id)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 含非 UUID：' + String(id));
  }
}

/**
 * subset_filter 执行：按冻结 planned set_id 过滤删除。
 * 成功判定 deleted_ids + already_absent_ids 恰为 planned_ids；
 * plan 时文件在、执行时缺失且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）。
 */
function applySubsetFilter(growthDataDir, plannedIds) {
  assertUuidSet(plannedIds, 'planned_ids');
  const planned = [...new Set(plannedIds)];
  const { present, sets } = readSetsStrict(growthDataDir);
  if (!present) {
    if (planned.length === 0) {
      return { file_present: false, deleted_ids: [], already_absent_ids: [] };
    }
    throw erasureError(
      'ERR_ERASURE_DRAFTS_DRIFT',
      'plan 时证据集文件存在但执行时缺失，且 planned_ids 非空，进入 recovery，不猜写文件',
    );
  }
  const presentIds = new Set(sets.map((s) => s.set_id));
  const deletedIds = [];
  const alreadyAbsentIds = [];
  for (const id of planned) {
    if (presentIds.has(id)) deletedIds.push(id);
    else alreadyAbsentIds.push(id);
  }
  if (deletedIds.length > 0) {
    const deletedSet = new Set(deletedIds);
    const remaining = sets.filter((s) => !deletedSet.has(s.set_id));
    rewriteSetsStrict(growthDataDir, remaining);
  }
  return { file_present: true, deleted_ids: deletedIds, already_absent_ids: alreadyAbsentIds };
}

/** global_file_delete 执行：unlink 整个文件 + 父目录 fsync，幂等成功。 */
function applyGlobalFileDelete(growthDataDir) {
  const file = setsPath(growthDataDir);
  const presentBefore = fs.existsSync(file);
  const deleted = removeFileAtomic(file);
  if (!deleted && presentBefore) {
    throw erasureError('ERR_WRITE_FAILED', 'capability-evidence.json 删除失败（global 闭包未完成）');
  }
  if (presentBefore) fsyncDir(growthDataDir);
  return { deleted, file_present_before: presentBefore };
}

module.exports = {
  CAPABILITY_EVIDENCE_FILE,
  SET_KEYS,
  ITEM_KEYS,
  MAX_SETS,
  MAX_ITEMS,
  validateItem,
  validateSet,
  validateEnvelope,
  setsPath,
  readSetsStrict,
  snapshotSetIds,
  setReferences,
  detachRemovedPractices,
  rewriteSetsStrict,
  applySubsetFilter,
  applyGlobalFileDelete,
};
