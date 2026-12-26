'use strict';
/**
 * P5：能力证据集存储（应用侧 CRUD；契约 docs/CAPABILITY-EVIDENCE-CONTRACT.md v1）。
 *
 * - 独立文件 growth-data/capability-evidence.json（信封 {schema_version:1,sets:[]}）；
 *   不入 kernel 正式对象账本、不进 portable 导出。
 * - 单一写者：所有调用都必须在 main.cjs 的单写队列内串行执行；本模块不做自己的锁。
 * - 写盘走 erasure-fs 原子写原语（tmp→fsync→回读→rename→父目录 fsync）；
 *   读取/校验与擦除侧共用 erasure-capability-evidence.cjs 的严格实现（同一口径，
 *   损坏 fail-closed，不静默修复）。
 * - 状态转换一律经 kernel 纯函数（buildEvidenceSet/apply*），本模块不自行改字段。
 * - 一个目标一套：set_id 由主进程按 goal_id 派生确定性 UUID，重复创建返回原集合。
 */
const path = require('path');
const K = require('../../vendor/kernel-main.cjs');
const Ev = require('../erasure/erasure-capability-evidence.cjs');
const { writeFileAtomicFsync } = require('../erasure/erasure-fs.cjs');

function assertDir(growthDataDir) {
  if (!growthDataDir || typeof growthDataDir !== 'string') {
    const e = new Error('缺少 growth-data 目录参数');
    e.code = 'ERR_EVIDENCE_STORAGE_UNAVAILABLE';
    throw e;
  }
}

function readAll(growthDataDir) {
  const { present, sets } = Ev.readSetsStrict(growthDataDir);
  return present ? sets : [];
}

function writeAll(growthDataDir, sets) {
  const err = Ev.validateEnvelope({ schema_version: 1, sets });
  if (err) {
    const e = new Error('证据集信封校验失败：' + err);
    e.code = 'ERR_STORAGE_CORRUPT';
    throw e;
  }
  require('fs').mkdirSync(growthDataDir, { recursive: true });
  writeFileAtomicFsync(
    Ev.setsPath(growthDataDir),
    JSON.stringify({ schema_version: 1, sets }, null, 2),
  );
}

function mapKernelError(err) {
  if (err instanceof K.CapabilityEvidenceError) {
    const e = new Error(err.message);
    e.code = err.code;
    throw e;
  }
  if (err && Array.isArray(err.issues)) {
    const first = err.issues[0];
    const e = new Error('证据集输入不合法: ' + (first && first.message ? first.message : 'payload invalid'));
    e.code = 'ERR_PAYLOAD';
    throw e;
  }
  throw err;
}

function findIndex(sets, setId) {
  return sets.findIndex((s) => s.set_id === setId);
}

/** 列出全部证据集（按 updated_at 倒序：最近动的在前）。 */
function listSets(growthDataDir) {
  assertDir(growthDataDir);
  return readAll(growthDataDir)
    .slice()
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
}

/** 读单套；不存在返回 null。 */
function getSet(growthDataDir, setId) {
  assertDir(growthDataDir);
  const sets = readAll(growthDataDir);
  const idx = findIndex(sets, setId);
  return idx < 0 ? null : sets[idx];
}

/** 按目标读单套；不存在返回 null（一个目标一套）。 */
function getSetByGoal(growthDataDir, goalId) {
  assertDir(growthDataDir);
  const sets = readAll(growthDataDir);
  return sets.find((s) => s.goal_id === goalId) ?? null;
}

/**
 * 创建（或返回既有）一套证据集。
 * - 目标不存在 / 非 active → ERR_EVIDENCE_GOAL_UNAVAILABLE。
 * - 集合数超上限 → ERR_EVIDENCE_SET_LIMIT。
 * - 同一目标已有集合 → 返回既有（existing:true），不重复建。
 */
function createSet(growthDataDir, input) {
  assertDir(growthDataDir);
  const { setId, goalId, title, summary, now, goalAvailable } = input;
  if (!goalAvailable) {
    const e = new Error('这个长期目标已不可用，无法为它建证据集');
    e.code = 'ERR_EVIDENCE_GOAL_UNAVAILABLE';
    throw e;
  }
  const sets = readAll(growthDataDir);
  const existing = sets.find((s) => s.goal_id === goalId);
  if (existing) return { set: existing, existing: true };
  if (sets.length >= Ev.MAX_SETS) {
    const e = new Error(`证据集最多 ${Ev.MAX_SETS} 套`);
    e.code = 'ERR_EVIDENCE_SET_LIMIT';
    throw e;
  }
  let built;
  try {
    built = K.buildEvidenceSet({ set_id: setId, goal_id: goalId, title, summary, now });
  } catch (err) {
    mapKernelError(err);
  }
  writeAll(growthDataDir, [...sets, built]);
  return { set: built, existing: false };
}

/** 通用更新：读→纯函数→写。 */
function updateSet(growthDataDir, setId, mutate) {
  assertDir(growthDataDir);
  const sets = readAll(growthDataDir);
  const idx = findIndex(sets, setId);
  if (idx < 0) {
    const e = new Error('这套证据集不存在');
    e.code = 'ERR_EVIDENCE_SET_NOT_FOUND';
    throw e;
  }
  let next;
  try {
    next = mutate(sets[idx]);
  } catch (err) {
    mapKernelError(err);
  }
  if (next === sets[idx]) return sets[idx];
  const copy = sets.slice();
  copy[idx] = next;
  writeAll(growthDataDir, copy);
  return next;
}

/** 保存标题 / 说明（base_revision 冲突 → ERR_EVIDENCE_REVISION_CONFLICT）。 */
function editSet(growthDataDir, input) {
  return updateSet(growthDataDir, input.setId, (set) =>
    K.applyEvidenceSetEdit(set, {
      base_revision: input.baseRevision,
      title: input.title,
      summary: input.summary,
      now: input.now,
    }),
  );
}

/** 加一条证据（practice 重复 → ERR_EVIDENCE_PRACTICE_DUPLICATE）。 */
function addItem(growthDataDir, input) {
  return updateSet(growthDataDir, input.setId, (set) =>
    K.applyEvidenceItemAdd(set, {
      item_id: input.itemId,
      practice_id: input.practiceId,
      capability_gap: input.capabilityGap,
      applicable_context: input.applicableContext,
      now: input.now,
    }),
  );
}

/** 编辑一条证据的缺口 / 情境。 */
function editItem(growthDataDir, input) {
  return updateSet(growthDataDir, input.setId, (set) =>
    K.applyEvidenceItemEdit(set, {
      item_id: input.itemId,
      capability_gap: input.capabilityGap,
      applicable_context: input.applicableContext,
      now: input.now,
    }),
  );
}

/** 移除一条证据。 */
function removeItem(growthDataDir, input) {
  return updateSet(growthDataDir, input.setId, (set) =>
    K.applyEvidenceItemRemove(set, { item_id: input.itemId, now: input.now }),
  );
}

/** 设置选中（导出与召回的唯一切换点）。 */
function setSelection(growthDataDir, input) {
  return updateSet(growthDataDir, input.setId, (set) =>
    K.applyEvidenceSelection(set, { selected_item_ids: input.selectedItemIds, now: input.now }),
  );
}

/** 删除整套（用户主动删，不是擦除）。 */
function deleteSet(growthDataDir, setId) {
  assertDir(growthDataDir);
  const sets = readAll(growthDataDir);
  const idx = findIndex(sets, setId);
  if (idx < 0) {
    const e = new Error('这套证据集不存在');
    e.code = 'ERR_EVIDENCE_SET_NOT_FOUND';
    throw e;
  }
  writeAll(growthDataDir, sets.filter((s) => s.set_id !== setId));
  return { deleted: true, set_id: setId };
}

module.exports = {
  assertDir,
  readAll,
  writeAll,
  listSets,
  getSet,
  getSetByGoal,
  createSet,
  editSet,
  addItem,
  editItem,
  removeItem,
  setSelection,
  deleteSet,
};
