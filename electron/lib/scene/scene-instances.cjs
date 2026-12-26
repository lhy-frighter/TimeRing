'use strict';
/**
 * P2-2：长期场景实例存储（应用侧 CRUD；契约 docs/SCENE-INSTANCE-CONTRACT.md v1）。
 *
 * - 独立文件 growth-data/scene-instances.json（信封 {schema_version:1,instances:[],run_summaries:[]}）；
 *   不入 kernel 正式对象账本、不进 portable 导出。
 * - **实例与运行摘要同档**：同一写者、同一次原子写、同一擦除闭包（避免两文件的写入顺序
 *   与擦除漂移）。
 * - 单一写者：所有调用都必须在 main.cjs 的单写队列内串行执行；本模块不做自己的锁。
 * - 写盘走 erasure-fs 原子写原语（tmp→fsync→回读→rename→父目录 fsync）；
 *   读取/校验与擦除侧共用 erasure-scene-instances.cjs 的严格实现（同一口径，
 *   损坏 fail-closed，不静默修复）。
 * - 状态转换一律经 kernel 纯函数（SceneInstanceSchema/applyScene*），本模块不自行改字段。
 * - 幂等：create 由调用方（main）按 idempotencyKey 派生确定性 instance_id 后传入；
 *   同 instance_id 重复创建返回原实例（existing:true）。运行摘要同理。
 * - 运行摘要保留上限：每次写入后按实例裁剪到最新 SCENE_RUN_SUMMARIES_PER_INSTANCE_MAX 条。
 */
const K = require('../../vendor/kernel-main.cjs');
const Si = require('../erasure/erasure-scene-instances.cjs');
const { writeFileAtomicFsync } = require('../erasure/erasure-fs.cjs');

function assertDir(growthDataDir) {
  if (!growthDataDir || typeof growthDataDir !== 'string') {
    const e = new Error('缺少 growth-data 目录参数');
    e.code = 'ERR_SCENE_STORAGE_UNAVAILABLE';
    throw e;
  }
}

function readAll(growthDataDir) {
  const { present, instances, run_summaries } = Si.readStoreStrict(growthDataDir);
  return { instances: present ? instances : [], runSummaries: present ? run_summaries : [] };
}

function writeAll(growthDataDir, instances, runSummaries) {
  const err = Si.validateStoreEnvelope({
    schema_version: 1,
    instances,
    run_summaries: runSummaries,
  });
  if (err) {
    const e = new Error('场景实例信封校验失败：' + err);
    e.code = 'ERR_STORAGE_CORRUPT';
    throw e;
  }
  fsMkdir(growthDataDir);
  writeFileAtomicFsync(
    Si.storePath(growthDataDir),
    JSON.stringify({ schema_version: 1, instances, run_summaries: runSummaries }, null, 2),
  );
}

function fsMkdir(dir) {
  // 目录由主进程启动时保证存在；此处防御性补建（mkdirSync 仅目录原语，无业务写点）。
  require('fs').mkdirSync(dir, { recursive: true });
}

function findIndex(instances, instanceId) {
  return instances.findIndex((item) => item.instance_id === instanceId);
}

function mapKernelError(err) {
  if (err instanceof K.SceneInstanceError) {
    const e = new Error(err.message);
    e.code = err.code;
    throw e;
  }
  if (err && Array.isArray(err.issues)) {
    // ZodError（kernel 输入 Schema strict 校验）→ 稳定错误码。
    const first = err.issues[0];
    const e = new Error('场景实例输入不合法: ' + (first && first.message ? first.message : 'payload invalid'));
    e.code = 'ERR_PAYLOAD';
    throw e;
  }
  throw err;
}

/** 裁剪运行摘要：每个实例只保留最新 N 条（按 started_at）。 */
function trimRunSummaries(runSummaries) {
  const instanceIds = [...new Set(runSummaries.map((item) => item.instance_id))];
  const keep = new Set();
  for (const instanceId of instanceIds) {
    for (const id of K.selectRetainedRunSummaries(runSummaries, instanceId)) keep.add(id);
  }
  return runSummaries.filter((item) => keep.has(item.summary_id));
}

/** 列出实例（无 TTL；按 updated_at 倒序，最近动的在前）。 */
function listInstances(growthDataDir) {
  assertDir(growthDataDir);
  const { instances } = readAll(growthDataDir);
  return instances.slice().sort((a, b) => {
    if (a.updated_at === b.updated_at) return 0;
    return a.updated_at < b.updated_at ? 1 : -1;
  });
}

/** 读取单条实例；不存在返回 null。 */
function getInstance(growthDataDir, instanceId) {
  assertDir(growthDataDir);
  const { instances } = readAll(growthDataDir);
  const idx = findIndex(instances, instanceId);
  return idx < 0 ? null : instances[idx];
}

/** 创建实例（幂等：同 instance_id 返回原实例）。input 为 kernel Create 输入（含注入的 id/时间）。 */
function createInstance(growthDataDir, input) {
  assertDir(growthDataDir);
  const { instances, runSummaries } = readAll(growthDataDir);
  let candidate;
  try {
    candidate = K.buildSceneInstanceCreate(input);
  } catch (err) {
    mapKernelError(err);
  }
  const idx = findIndex(instances, candidate.instance_id);
  if (idx >= 0) return { instance: instances[idx], existing: true };
  const err = Si.validateInstanceItem(candidate, instances.length);
  if (err) {
    const e = new Error('新场景实例记录不合法：' + err);
    e.code = 'ERR_STORAGE_CORRUPT';
    throw e;
  }
  instances.push(candidate);
  writeAll(growthDataDir, instances, runSummaries);
  return { instance: candidate, existing: false };
}

function loadForChange(growthDataDir, instanceId) {
  const { instances, runSummaries } = readAll(growthDataDir);
  const idx = findIndex(instances, instanceId);
  if (idx < 0) {
    const e = new Error('场景实例不存在：' + instanceId);
    e.code = 'ERR_SCENE_INSTANCE_NOT_FOUND';
    throw e;
  }
  return { instances, runSummaries, idx };
}

/** 更新实例（标题/目标/追加资料授权与能力版本引用/周期/追加成果引用；base_revision 乐观并发）。 */
function updateInstance(growthDataDir, input) {
  assertDir(growthDataDir);
  const { instances, runSummaries, idx } = loadForChange(growthDataDir, input.instance_id);
  try {
    const next = K.applySceneInstanceUpdate(instances[idx], input);
    if (next === instances[idx]) return { instance: next, changed: false }; // 空更新无操作
    instances[idx] = next;
    writeAll(growthDataDir, instances, runSummaries);
    return { instance: next, changed: true };
  } catch (err) {
    mapKernelError(err);
  }
}

/** 进入实例（draft→active 或 active 再进入；调用方须先完成运行前复核）。 */
function enterInstance(growthDataDir, input) {
  assertDir(growthDataDir);
  const { instances, runSummaries, idx } = loadForChange(growthDataDir, input.instance_id);
  try {
    const next = K.applySceneInstanceEnter(instances[idx], input);
    instances[idx] = next;
    writeAll(growthDataDir, instances, runSummaries);
    return { instance: next };
  } catch (err) {
    mapKernelError(err);
  }
}

/** 暂停实例（active→paused；暂停期间拒绝新运行）。 */
function pauseInstance(growthDataDir, input) {
  assertDir(growthDataDir);
  const { instances, runSummaries, idx } = loadForChange(growthDataDir, input.instance_id);
  try {
    const next = K.applySceneInstancePause(instances[idx], input);
    instances[idx] = next;
    writeAll(growthDataDir, instances, runSummaries);
    return { instance: next };
  } catch (err) {
    mapKernelError(err);
  }
}

/** 重开实例（paused→active；不自动恢复运行授权，须重新进入复核）。 */
function resumeInstance(growthDataDir, input) {
  assertDir(growthDataDir);
  const { instances, runSummaries, idx } = loadForChange(growthDataDir, input.instance_id);
  try {
    const next = K.applySceneInstanceResume(instances[idx], input);
    instances[idx] = next;
    writeAll(growthDataDir, instances, runSummaries);
    return { instance: next };
  } catch (err) {
    mapKernelError(err);
  }
}

/** 关闭实例（任意非终态→closed；收敛目标与资料授权引用；幂等）。 */
function closeInstance(growthDataDir, input) {
  assertDir(growthDataDir);
  const { instances, runSummaries, idx } = loadForChange(growthDataDir, input.instance_id);
  try {
    const { instance, existing } = K.applySceneInstanceClose(instances[idx], input);
    if (!existing) {
      instances[idx] = instance;
      writeAll(growthDataDir, instances, runSummaries);
    }
    return { instance, existing };
  } catch (err) {
    mapKernelError(err);
  }
}

/** 列出运行摘要（按 started_at 倒序；可按实例过滤）。 */
function listRunSummaries(growthDataDir, options = {}) {
  assertDir(growthDataDir);
  const { runSummaries } = readAll(growthDataDir);
  const rows = options.instanceId
    ? runSummaries.filter((item) => item.instance_id === options.instanceId)
    : runSummaries.slice();
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : rows.length;
  return rows
    .sort((a, b) => (a.started_at === b.started_at ? 0 : a.started_at < b.started_at ? 1 : -1))
    .slice(0, limit);
}

/** 读取单条运行摘要；不存在返回 null。 */
function getRunSummary(growthDataDir, summaryId) {
  assertDir(growthDataDir);
  const { runSummaries } = readAll(growthDataDir);
  return runSummaries.find((item) => item.summary_id === summaryId) || null;
}

/**
 * 记一条运行摘要的「开始」（幂等：同 summary_id 返回原记录）。
 * 调用方须已确认实例存在且可发起运行（运行前复核在 main 侧完成）。
 */
function startRunSummary(growthDataDir, input) {
  assertDir(growthDataDir);
  const { instances, runSummaries } = readAll(growthDataDir);
  if (findIndex(instances, input.instance_id) < 0) {
    const e = new Error('场景实例不存在：' + input.instance_id);
    e.code = 'ERR_SCENE_INSTANCE_NOT_FOUND';
    throw e;
  }
  let candidate;
  try {
    candidate = K.buildSceneRunSummary(input);
  } catch (err) {
    mapKernelError(err);
  }
  const existingIdx = runSummaries.findIndex((item) => item.summary_id === candidate.summary_id);
  if (existingIdx >= 0) return { summary: runSummaries[existingIdx], existing: true };
  const err = Si.validateRunSummaryItem(candidate, runSummaries.length);
  if (err) {
    const e = new Error('新运行摘要记录不合法：' + err);
    e.code = 'ERR_STORAGE_CORRUPT';
    throw e;
  }
  const next = trimRunSummaries([...runSummaries, candidate]);
  writeAll(growthDataDir, instances, next);
  return { summary: candidate, existing: false };
}

/** 结算运行摘要（running→终态；同终态幂等、异终态冲突）。 */
function finishRunSummary(growthDataDir, input) {
  assertDir(growthDataDir);
  const { instances, runSummaries } = readAll(growthDataDir);
  const idx = runSummaries.findIndex((item) => item.summary_id === input.summary_id);
  if (idx < 0) {
    const e = new Error('运行摘要不存在：' + input.summary_id);
    e.code = 'ERR_SCENE_RUN_SUMMARY_NOT_FOUND';
    throw e;
  }
  try {
    const { summary, existing } = K.applySceneRunSummaryFinish(runSummaries[idx], input);
    if (!existing) {
      runSummaries[idx] = summary;
      writeAll(growthDataDir, instances, runSummaries);
    }
    return { summary, existing };
  } catch (err) {
    mapKernelError(err);
  }
}

/**
 * 补写运行摘要的使用范围（定向收口第 1 项）：结算前把「实际送达 / 实际调用」写进去。
 * 只补不覆盖；摘要不存在 → ERR_SCENE_RUN_SUMMARY_NOT_FOUND。
 */
function patchRunSummaryScope(growthDataDir, summaryId, patch) {
  assertDir(growthDataDir);
  const { instances, runSummaries } = readAll(growthDataDir);
  const idx = runSummaries.findIndex((item) => item.summary_id === summaryId);
  if (idx < 0) {
    const e = new Error('运行摘要不存在：' + summaryId);
    e.code = 'ERR_SCENE_RUN_SUMMARY_NOT_FOUND';
    throw e;
  }
  try {
    const next = K.applySceneRunSummaryScope(runSummaries[idx], patch);
    if (JSON.stringify(next) === JSON.stringify(runSummaries[idx])) return { summary: next, changed: false };
    runSummaries[idx] = next;
    writeAll(growthDataDir, instances, runSummaries);
    return { summary: next, changed: true };
  } catch (err) {
    mapKernelError(err);
  }
}

/**
 * 该实例仍在运行的摘要（关闭与启动的权威层交错控制用）。
 * 返回 running 摘要列表（按 started_at 升序）。
 */
function listRunningSummaries(growthDataDir, instanceId) {
  assertDir(growthDataDir);
  const { runSummaries } = readAll(growthDataDir);
  return runSummaries
    .filter((item) => item.instance_id === instanceId && item.status === 'running')
    .sort((a, b) => (a.started_at === b.started_at ? 0 : a.started_at < b.started_at ? -1 : 1));
}

/**
 * 冷重启扫描：仍为 running 的运行摘要按「未结算」记为 interrupted。
 * 返回被改记的摘要列表（界面据此显示「上次中断」）。幂等：已结算的不动。
 */
function interruptStaleRuns(growthDataDir, options = {}) {
  assertDir(growthDataDir);
  const at = typeof options.at === 'string' ? options.at : new Date().toISOString();
  const note = typeof options.note === 'string' ? options.note : undefined;
  const { instances, runSummaries } = readAll(growthDataDir);
  const interrupted = [];
  let changed = false;
  const next = runSummaries.map((item) => {
    if (K.isSceneRunSummaryTerminal(item)) return item;
    const result = K.applySceneRunSummaryInterrupt(item, note ? { at, note } : { at });
    if (result.existing) return item;
    interrupted.push(result.summary);
    changed = true;
    return result.summary;
  });
  if (changed) writeAll(growthDataDir, instances, next);
  return { interrupted, changed };
}

module.exports = {
  listInstances,
  getInstance,
  createInstance,
  updateInstance,
  enterInstance,
  pauseInstance,
  resumeInstance,
  closeInstance,
  listRunSummaries,
  listRunningSummaries,
  getRunSummary,
  startRunSummary,
  finishRunSummary,
  patchRunSummaryScope,
  interruptStaleRuns,
};
