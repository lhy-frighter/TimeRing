'use strict';
/**
 * D3b-6-5b-2 hardening-4：**受控持久化写入门**（修 P0：declare 回调可绕过）。
 *
 * 复判实证的漏洞（hardening-3 仍未闭合）
 *   `declare` 是**公开** API，只校验令牌身份，随后直接执行调用方给的任意回调：
 *     const token = Gate.getTarget('authoritative_business_content');
 *     gate.declare(token, () => { /* 这里写 derived-index *\/ });
 *   实测 `wrote=true`、`violations=0`——回调完全绕过了 `assertTargetMatches`，
 *   且计数仍记作业务写。故"能力令牌让声明不可伪造"不成立。
 *
 * 修复思路：**根本不给回调**
 *   1. `declare` 变为**模块私有**，不再导出；
 *   2. 公开写入口只接受**封闭目标描述符**（closed target descriptor）：
 *      `writeAtomic(desc, file, text)` / `renameAtomic(desc, from, to)` /
 *      `removeAtomic(desc, file)` / `mkdirP(desc, dir)` / `appendText(desc, file, text)`；
 *      每个入口**自己执行**具体写操作，调用方无法插入任意代码；
 *   3. 描述符由 `getTarget(group, cacheKind?)` 签发（frozen + WeakSet 身份），
 *      四类 not_materialized kind **签发即抛错**；
 *   4. 每个写入口都先跑 `assertTargetMatches(desc, target)`，命中缓存类别
 *      即要求 desc 的 cacheKind 与之相等。
 *
 * 于是：
 *   - 调用方**没有**任何"传回调"的公开入口；
 *   - 持业务描述符写缓存目标 ⇒ 目标校验拒绝；
 *   - 四类非物化 kind 描述符根本拿不到。
 *   三者合起来，四类零写成为**构造性事实**。
 */

const PERSISTENCE_GATE_ERROR = 'ERR_ERASURE_PERSISTENCE_GATE_VIOLATION';

/** **已登记的持久化组**（封闭表；签发描述符时校验，未登记即拒绝） */
const REGISTERED_GROUPS = Object.freeze([
  'erasure_artifacts',
  'migration_artifacts',
  'backup_and_recovery',
  'activation_archive',
  'authoritative_business_content',
  'candidate_domain',
  'idempotency_and_execution_ledger',
  'workspace_derived',
  // 唯一物化缓存类（view_cache）：**唯一**可签发 cacheKind 描述符的缓存组
  'cache_view_cache',
]);

/**
 * **缓存目标特征表**：文件名/键名 → 缓存 kind。
 *
 * 目标校验的依据：写入目标命中某个缓存类别特征时，
 * 描述符的 cacheKind 必须与之相等，否则拒绝。
 */
const CACHE_TARGET_TOKENS = Object.freeze([
  { token: 'view-cache.json', kind: 'view_cache' },
  { token: 'gp:view-cache', kind: 'view_cache' },
  { token: 'session-projection', kind: 'session_projection' },
  { token: 'derived-index', kind: 'derived_index' },
  { token: 'export-cache', kind: 'export_cache' },
  { token: 'coordinator-temp', kind: 'coordinator_temp' },
]);

function gateError(message) {
  const e = new Error(message);
  e.code = PERSISTENCE_GATE_ERROR;
  return e;
}

/**
 * 创建受控写入门。
 *
 * @param {object} opt
 * @param {readonly string[]} opt.notMaterializedKinds 非物化缓存 kind（**不可签发描述符**）
 * @param {(record:object)=>void} [opt.onWrite] 写观测回调（仅审计，不参与判定）
 */
function createPersistenceGate(opt) {
  const notMat = new Set(opt.notMaterializedKinds || []);
  const issued = new WeakSet();   // 只认身份，结构伪造无效
  const meta = new WeakMap();
  const counts = new Map();
  let violations = 0;

  /** 描述符身份校验 */
  function assertDescriptor(desc, where) {
    if (!desc || typeof desc !== 'object' || !issued.has(desc)) {
      throw gateError(where + ' 需要由本门签发的目标描述符（拒绝字符串/伪造对象）');
    }
    return meta.get(desc);
  }

  /** 目标校验：命中缓存类别 ⇒ 描述符 cacheKind 必须相等 */
  function assertTargetMatches(desc, target) {
    const m = assertDescriptor(desc, 'assertTargetMatches');
    if (typeof target !== 'string' || target === '') {
      throw gateError('写目标路径必须是非空字符串');
    }
    const normalized = String(target).replace(/\\/g, '/');
    for (const c of CACHE_TARGET_TOKENS) {
      if (normalized.indexOf(c.token) < 0) continue;
      if (m.cacheKind !== c.kind) {
        violations += 1;
        throw gateError('写目标命中缓存类别 ' + c.kind + '，但描述符为 '
          + (m.cacheKind || m.group) + '（target=' + normalized + '）');
      }
      return;
    }
  }

  /** 记账（**模块私有**，不导出） */
  function record(desc) {
    const m = assertDescriptor(desc, 'record');
    const key = m.group + '|' + (m.cacheKind || '');
    counts.set(key, (counts.get(key) || 0) + 1);
    if (typeof opt.onWrite === 'function') opt.onWrite({ ...m });
  }

  /**
   * **签发目标描述符**。唯一能产生可用写目标的入口。
   *
   * @param {string} group 持久化组（必须在 REGISTERED_GROUPS 内）
   * @param {string} [cacheKind] 仅 `cache_view_cache` + `view_cache` 组合允许
   * @returns {Readonly<object>} 冻结描述符（只能作为写入口第一参使用）
   */
  function getTarget(group, cacheKind) {
    if (typeof group !== 'string' || group === '') {
      throw gateError('getTarget 需要非空 group');
    }
    if (REGISTERED_GROUPS.indexOf(group) < 0) {
      throw gateError('getTarget 收到未登记的持久化组：' + group);
    }
    if (cacheKind !== undefined) {
      if (typeof cacheKind !== 'string' || cacheKind === '') {
        throw gateError('cacheKind 必须是非空字符串');
      }
      // **构造性判据**：非物化缓存 kind 根本没有描述符可签发
      if (notMat.has(cacheKind)) {
        violations += 1;
        throw gateError('非物化缓存类别不可签发写目标：' + cacheKind + '（group=' + group + '）');
      }
      if (group !== 'cache_view_cache' || cacheKind !== 'view_cache') {
        throw gateError('cacheKind 与组不匹配（group=' + group + '，cacheKind=' + cacheKind + '）');
      }
    }
    const desc = Object.freeze({
      __persistenceTarget: true,
      group,
      cacheKind: cacheKind === undefined ? null : cacheKind,
    });
    issued.add(desc);
    meta.set(desc, { group, cacheKind: cacheKind === undefined ? null : cacheKind });
    return desc;
  }

  /* ── 公开写入口：每个入口自己执行写，**不接受回调** ── */

  function writeAtomic(desc, file, text) {
    assertTargetMatches(desc, file);
    const Efs = require('./erasure-fs.cjs');
    record(desc);
    return Efs.writeFileAtomicFsync(file, text);
  }

  function renameAtomic(desc, from, to) {
    assertTargetMatches(desc, to);
    const Efs = require('./erasure-fs.cjs');
    record(desc);
    return Efs.renameWithRetry(from, to);
  }

  function removeAtomic(desc, file) {
    assertTargetMatches(desc, file);
    const Efs = require('./erasure-fs.cjs');
    record(desc);
    return Efs.removeFileAtomic(file);
  }

  function mkdirP(desc, dir) {
    assertTargetMatches(desc, dir);
    const fs = require('fs');
    record(desc);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  function appendText(desc, file, text) {
    assertTargetMatches(desc, file);
    const fs = require('fs');
    record(desc);
    return fs.appendFileSync(file, text);
  }

  /** 已声明写点清单快照（审计用） */
  function snapshot() {
    const out = {};
    for (const [k, v] of [...counts.entries()].sort()) out[k] = v;
    return { groups: out, violations };
  }

  // 注意：**不导出 `record`/`assertTargetMatches`/任何接受回调的入口**。
  return {
    getTarget,
    writeAtomic,
    renameAtomic,
    removeAtomic,
    mkdirP,
    appendText,
    snapshot,
    PERSISTENCE_GATE_ERROR,
  };
}

/* ------------------------------ 进程级默认门 ------------------------------ */

let defaultGate = null;
const defaultDescs = new Map();

function getDefaultPersistenceGate() {
  if (!defaultGate) {
    // 延迟 require，避免与 kernel bundle 形成加载环
    const B = require('../../vendor/kernel-main.cjs');
    defaultGate = createPersistenceGate({
      notMaterializedKinds: [...B.CACHE_NOT_MATERIALIZED_KINDS],
    });
  }
  return defaultGate;
}

/**
 * 取得默认门的目标描述符（按 (group, cacheKind) 复用）。
 *
 * @param {string} group
 * @param {string} [cacheKind]
 */
function getTarget(group, cacheKind) {
  const key = group + '|' + (cacheKind || '');
  if (!defaultDescs.has(key)) {
    defaultDescs.set(key, getDefaultPersistenceGate().getTarget(group, cacheKind));
  }
  return defaultDescs.get(key);
}

module.exports = {
  PERSISTENCE_GATE_ERROR,
  REGISTERED_GROUPS,
  CACHE_TARGET_TOKENS,
  createPersistenceGate,
  getDefaultPersistenceGate,
  getTarget,
};
