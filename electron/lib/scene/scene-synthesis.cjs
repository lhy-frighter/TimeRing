'use strict';
/**
 * P8：跨场景多视角汇总存储（应用侧 CRUD；契约 docs/MULTI-SCENE-SYNTHESIS-CONTRACT.md v1）。
 *
 * - 独立文件 growth-data/scene-synthesis.json（信封 {schema_version:1,syntheses:[]}）；
 *   不入 kernel 正式对象账本、不进 portable 导出。
 * - 单一写者：所有调用都必须在 main.cjs 的单写队列内串行执行；本模块不做自己的锁。
 * - 写盘走 erasure-fs 原子写原语；读取/校验与擦除侧共用 erasure-scene-synthesis.cjs
 *   的严格实现（同一口径，损坏 fail-closed，不静默修复）。
 * - 状态转换一律经 kernel 纯函数（buildSceneSynthesis/apply*），本模块不自行改字段。
 * - 视角卡由调用方（main.cjs）组装：它同时能读 Broker 运行记录与 scene-instances.json，
 *   而本模块只负责持久化与活体状态重算。
 */
const path = require('path');
const K = require('../../vendor/kernel-main.cjs');
const Ev = require('../erasure/erasure-scene-synthesis.cjs');
const { writeFileAtomicFsync } = require('../erasure/erasure-fs.cjs');

function assertDir(growthDataDir) {
  if (!growthDataDir || typeof growthDataDir !== 'string') {
    const e = new Error('缺少 growth-data 目录参数');
    e.code = 'ERR_SYNTHESIS_STORAGE_UNAVAILABLE';
    throw e;
  }
}

function readAll(growthDataDir) {
  const { present, syntheses } = Ev.readSynthesesStrict(growthDataDir);
  return present ? syntheses : [];
}

function writeAll(growthDataDir, syntheses) {
  const err = Ev.validateEnvelope({ schema_version: 1, syntheses });
  if (err) {
    const e = new Error('汇总信封校验失败：' + err);
    e.code = 'ERR_STORAGE_CORRUPT';
    throw e;
  }
  require('fs').mkdirSync(growthDataDir, { recursive: true });
  writeFileAtomicFsync(
    Ev.synthesesPath(growthDataDir),
    JSON.stringify({ schema_version: 1, syntheses }, null, 2),
  );
}

function mapKernelError(err) {
  if (err instanceof K.SceneSynthesisError) {
    const e = new Error(err.message);
    e.code = err.code;
    throw e;
  }
  if (err && Array.isArray(err.issues)) {
    const first = err.issues[0];
    const e = new Error('汇总输入不合法: ' + (first && first.message ? first.message : 'payload invalid'));
    e.code = 'ERR_PAYLOAD';
    throw e;
  }
  throw err;
}

function findIndex(syntheses, synthesisId) {
  return syntheses.findIndex((s) => s.synthesis_id === synthesisId);
}

/** 列出全部汇总（按 updated_at 倒序：最近动的在前）。 */
function listSyntheses(growthDataDir) {
  assertDir(growthDataDir);
  return readAll(growthDataDir)
    .slice()
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
}

/** 读单份；不存在返回 null。 */
function getSynthesis(growthDataDir, synthesisId) {
  assertDir(growthDataDir);
  const syntheses = readAll(growthDataDir);
  const idx = findIndex(syntheses, synthesisId);
  return idx < 0 ? null : syntheses[idx];
}

/**
 * 创建（或返回既有）一份汇总。
 * - 场景数 / 重复 / 存在性由调用方在 buildSceneSynthesis 前后校验；
 *   这里只做「同一问题同一组场景」的去重。
 * - 汇总数超上限 → ERR_SYNTHESIS_LIMIT。
 */
function createSynthesis(growthDataDir, input) {
  assertDir(growthDataDir);
  const syntheses = readAll(growthDataDir);
  const existing = syntheses.find((s) => s.synthesis_id === input.synthesisId);
  if (existing) return { synthesis: existing, existing: true };
  if (syntheses.length >= Ev.MAX_SYNTHESES) {
    const e = new Error(`汇总最多 ${Ev.MAX_SYNTHESES} 份`);
    e.code = 'ERR_SYNTHESIS_LIMIT';
    throw e;
  }
  let built;
  try {
    built = K.buildSceneSynthesis({
      synthesis_id: input.synthesisId,
      question_text: input.questionText,
      question_id: input.questionId ?? null,
      instance_ids: input.instanceIds,
      created_at: input.now,
    });
  } catch (err) {
    mapKernelError(err);
  }
  writeAll(growthDataDir, [...syntheses, built]);
  return { synthesis: built, existing: false };
}

/** 通用更新：读→纯函数→写。 */
function updateSynthesis(growthDataDir, synthesisId, mutate) {
  assertDir(growthDataDir);
  const syntheses = readAll(growthDataDir);
  const idx = findIndex(syntheses, synthesisId);
  if (idx < 0) {
    const e = new Error('这份汇总不存在');
    e.code = 'ERR_SYNTHESIS_NOT_FOUND';
    throw e;
  }
  let next;
  try {
    next = mutate(syntheses[idx]);
  } catch (err) {
    mapKernelError(err);
  }
  if (next === syntheses[idx]) return syntheses[idx];
  const copy = syntheses.slice();
  copy[idx] = next;
  writeAll(growthDataDir, copy);
  return next;
}

/**
 * 刷新视角卡。
 * `views` 由调用方组装（含每个场景的运行摘要与候选快照）。
 * 部分完成允许：调用方给不出的场景不必出现在 views 里，纯函数会补 no_run 空视角。
 *
 * `baseRevision` 是界面手上的版本号：过期页面不能覆盖别人刚写的结果。
 */
function refreshSynthesis(growthDataDir, input) {
  return updateSynthesis(growthDataDir, input.synthesisId, (synthesis) =>
    K.applySynthesisRefresh(synthesis, {
      views: input.views,
      now: input.now,
      base_revision: input.baseRevision,
    }),
  );
}

/**
 * 指定运行：用户为这个问题挑「每个场景用哪一次运行」。
 * 整批覆盖；`baseRevision` 必须对得上。
 */
function bindRuns(growthDataDir, input) {
  return updateSynthesis(growthDataDir, input.synthesisId, (synthesis) =>
    K.applySynthesisRunBinding(synthesis, {
      bindings: input.bindings,
      now: input.now,
      base_revision: input.baseRevision,
    }),
  );
}

/**
 * 选择性采纳（整批覆盖；非 live → ERR_SYNTHESIS_REF_UNAVAILABLE）。
 *
 * `base` 是调用方按当前活体重算过的同一份汇总（resolveSynthesis 的结果）。
 * 必须传：落盘快照里的 state 是**刷新那一刻**的，之后来源被擦除它仍然写着 live，
 * 于是失效条目照样能被采纳——这正是 P8 第五段反例要拦的行为。
 *
 * `baseRevision` 是界面手上的版本号，过期提交返回 ERR_SYNTHESIS_REVISION_CONFLICT。
 */
function adoptRefs(growthDataDir, input) {
  return updateSynthesis(growthDataDir, input.synthesisId, (synthesis) => {
    const base =
      input.base && input.base.synthesis_id === synthesis.synthesis_id ? input.base : synthesis;
    // 校验用 `base`（按当前活体与**当前有效绑定**重算过的视角），但落盘只接采纳结果。
    // 不能把 `base.views` 一起写回去：解绑后那些视角是被清空的投影，写回磁盘等于
    // 把用户的旧快照抹掉，之后重新绑定同一次运行就再也读不回来了。
    const validated = K.applySynthesisAdoption(base, {
      adopted_refs: input.adoptedRefs,
      adoption_note: input.adoptionNote,
      now: input.now,
      base_revision: input.baseRevision,
    });
    return {
      ...synthesis,
      adopted_refs: validated.adopted_refs,
      adoption_note: validated.adoption_note,
      revision: validated.revision,
      updated_at: validated.updated_at,
    };
  });
}

/** 删除整份（用户主动删，不是擦除）。 */
function deleteSynthesis(growthDataDir, synthesisId) {
  assertDir(growthDataDir);
  const syntheses = readAll(growthDataDir);
  const idx = findIndex(syntheses, synthesisId);
  if (idx < 0) {
    const e = new Error('这份汇总不存在');
    e.code = 'ERR_SYNTHESIS_NOT_FOUND';
    throw e;
  }
  writeAll(growthDataDir, syntheses.filter((s) => s.synthesis_id !== synthesisId));
  return { deleted: true, synthesis_id: synthesisId };
}

/**
 * 读取时重算活体状态（不改盘）。
 *
 * `readObject(id)` 返回 {id,type,status}|null；`readInstance(id)` 返回 {phase}|null。
 * 实例没了 → 视角 unavailable_reason='instance_missing'；已关闭 → 'instance_closed'
 * （关闭不删历史，但不再产生新视角，这里只标注，不清空已存快照）。
 *
 * 先过一遍**当前有效绑定**（`K.applyBindingToViews`）：解绑或换绑之后，旧运行的
 * 视角立即不再参与这个问题——读取时就清成 `run_unbound`，不等到下一次刷新。
 * 落盘的旧快照仍在文件里（不替用户删历史），但读出来已经不是这个问题的内容。
 */
function resolveSynthesis(synthesis, readObject, readInstance) {
  const bound = K.applyBindingToViews(synthesis);
  const views = bound.map((view) => {
    const instance = typeof readInstance === 'function' ? readInstance(view.instance_id) : null;
    if (!instance) {
      return {
        ...view,
        unavailable_reason: 'instance_missing',
        evidence: [],
        judgment: [],
      };
    }
    const resolved = K.resolveSynthesisViewState(view, readObject);
    return {
      ...resolved,
      unavailable_reason:
        resolved.unavailable_reason === 'no_run' && String(instance.phase ?? '') === 'closed'
          ? 'instance_closed'
          : resolved.unavailable_reason,
    };
  });
  return { ...synthesis, views };
}

/** 列表投影：只给列表要用的字段（不搬视角卡全文）。 */
function listView(synthesis) {
  // 可用视角数按**当前绑定**算：解绑之后那份视角不再算「有内容」。
  const bound = K.applyBindingToViews(synthesis);
  return {
    synthesis_id: synthesis.synthesis_id,
    question_text: synthesis.question_text,
    question_id: synthesis.question_id,
    instance_count: (synthesis.instance_ids || []).length,
    view_count: bound.filter((v) => v.unavailable_reason === null).length,
    adopted_count: (synthesis.adopted_refs || []).length,
    revision: synthesis.revision,
    refreshed_at: synthesis.refreshed_at,
    updated_at: synthesis.updated_at,
  };
}

module.exports = {
  assertDir,
  readAll,
  writeAll,
  listSyntheses,
  listView,
  getSynthesis,
  createSynthesis,
  refreshSynthesis,
  bindRuns,
  adoptRefs,
  deleteSynthesis,
  resolveSynthesis,
};
