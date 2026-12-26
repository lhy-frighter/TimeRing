'use strict';
/**
 * D3b-3 §8.1 quarantine 结算的文件端耐久事务（补 3-3-3 切片）。
 *
 * 纪律与其它 D3b-3 事务一致（备份 registry 事务、归档 commit-forward）：
 *  1. 严格开封 → 按**冻结计划**的逐 locator 处置过滤（不"现场看情况"）；
 *  2. 密封输出写固定 stage `quarantine.stage` → fsync → 回读逐字比对；
 *  3. rename stage → 正式 `quarantine.json` = **唯一提交点** → fsync 目录；
 *  4. 提交后**开封正式文件**重算 records commitment 判定收敛——绝不重新随机密封
 *     （重密封 = 身份漂移 = 一次崩溃变成两份不同的治理事实）。
 *
 * 崩溃恢复四格（与备份事务同构）：
 *  - formal 仍是旧前像 + stage 存在/缺失 → 回滚：删 stage，不碰 formal；
 *  - formal === 期望终态（重算 records commitment 相符）→ commit-forward：删 stage；
 *  - formal 缺失（整包删除已提交）→ commit-forward：删 stage；
 *  - formal 是第三方内容（既非前像也非终态）→ ERR_ERASURE_RECOVERY，fail-closed 保持锁。
 *
 * 无独立 DEK：整包删除就是物理删除正式文件（幂等），**不谎称密钥吊销**。
 */
const fs = require('fs');
const path = require('path');
const Efs = require('../erasure/erasure-fs.cjs');
const Gate = require('../erasure/persistence-gate.cjs');
const B = require('../../vendor/kernel-main.cjs');

const STAGE_SUFFIX = '.stage';

function settlementError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function sha256Text(text) {
  return Efs.sha256Bytes(Buffer.from(text, 'utf8'));
}

/**
 * 构造结算器。
 * @param {object} deps
 * @param {string} deps.quarantineDir 隔离区目录
 * @param {object} deps.store QuarantineStore 实例（提供 file/seal/open 适配器）
 */
function createQuarantineSettlement(deps) {
  const { quarantineDir, store } = deps;
  const formalFile = store.file;
  const stageFile = formalFile + STAGE_SUFFIX;
  // hardening-4 P1：事务身份的**独立 sidecar journal**——stage 文件本身保持与正式
  // 相同的 5 字段信封，身份绑定不再塞进密封制品（上一版把 erasure_request_id /
  // execution_plan_commitment 直接 rename 进了正式文件，正式格式永久带上执行身份）。
  const sidecarFile = formalFile + '.settle-id.json';

  function writeSidecar(identity) {
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（migration_artifacts 组）
    Gate.getDefaultPersistenceGate().writeAtomic(
      Gate.getTarget('migration_artifacts'), sidecarFile, JSON.stringify({
      schema: 'gp-quarantine-settle-id-v1',
      erasure_request_id: identity.requestId,
      execution_plan_commitment: identity.executionPlanCommitment,
    }, null, 2));
  }

  /**
   * 读取并**严格校验** sidecar（hardening-5 P0）。
   * 固定字段集（schema/erasure_request_id/execution_plan_commitment），UUID 与 64hex
   * 逐项校验；调用方须提供期望身份（expect），sidecar 与其**逐字 CAS**——
   * "同 expected-after 的外来 sidecar+stage" 不能被本请求采用或删除。
   * @returns {object|null} 合法且匹配时返回 {requestId, executionPlanCommitment}；
   *          合法但不匹配时**抛错**（fail-closed，零修改——不删任何东西）；
   *          文件不存在返回 null。
   */
  const SIDECAR_REQUIRED_KEYS = ['schema', 'erasure_request_id', 'execution_plan_commitment'];
  const SIDECAR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const SIDECAR_HEX_RE = /^[0-9a-f]{64}$/;

  function readSidecar(expect) {
    if (!fs.existsSync(sidecarFile)) return null;
    let d;
    try {
      d = JSON.parse(fs.readFileSync(sidecarFile, 'utf8'));
    } catch (e) {
      throw settlementError('ERR_ERASURE_RECOVERY', 'quarantine sidecar JSON 损坏，fail-closed');
    }
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      throw settlementError('ERR_ERASURE_RECOVERY', 'quarantine sidecar 不是对象，fail-closed');
    }
    const keys = Object.keys(d).sort();
    if (keys.join(',') !== SIDECAR_REQUIRED_KEYS.slice().sort().join(',')) {
      throw settlementError(
        'ERR_ERASURE_RECOVERY',
        'quarantine sidecar 字段集不符：' + keys.join(','),
      );
    }
    if (d.schema !== 'gp-quarantine-settle-id-v1') {
      throw settlementError('ERR_ERASURE_RECOVERY', 'quarantine sidecar schema 不符');
    }
    if (!SIDECAR_UUID_RE.test(String(d.erasure_request_id))) {
      throw settlementError('ERR_ERASURE_RECOVERY', 'quarantine sidecar erasure_request_id 非法');
    }
    if (!SIDECAR_HEX_RE.test(String(d.execution_plan_commitment))) {
      throw settlementError('ERR_ERASURE_RECOVERY', 'quarantine sidecar execution_plan_commitment 非法');
    }
    if (expect) {
      if (d.erasure_request_id !== expect.requestId
        || d.execution_plan_commitment !== expect.executionPlanCommitment) {
        throw settlementError(
          'ERR_ERASURE_RECOVERY',
          'quarantine sidecar 属于另一请求/执行（request 或 commitment 不符）：'
            + '既不采用也不删除，fail-closed',
        );
      }
      return { requestId: d.erasure_request_id, executionPlanCommitment: d.execution_plan_commitment };
    }
    return { requestId: d.erasure_request_id, executionPlanCommitment: d.execution_plan_commitment };
  }

  function removeSidecar() {
    if (fs.existsSync(sidecarFile)) {
      // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子删入口（migration_artifacts 组）
      Gate.getDefaultPersistenceGate().removeAtomic(
      Gate.getTarget('migration_artifacts'), sidecarFile);
    }
  }

  /** stage 的身份 = sidecar（不存在 = 无在途事务身份，stage 不可信） */
  function stageIdentity() {
    const sc = readSidecar();
    return sc ? { requestId: sc.erasure_request_id, executionPlanCommitment: sc.execution_plan_commitment } : null;
  }

  function readFormalText() {
    if (!fs.existsSync(formalFile)) return null;
    return fs.readFileSync(formalFile, 'utf8');
  }

  function readStageText() {
    if (!fs.existsSync(stageFile)) return null;
    return fs.readFileSync(stageFile, 'utf8');
  }

  /** 严格开封正式/暂存文件为 records（损坏即 fail-closed，不返回半个对象） */
  function openRecordsFromText(text, which, identity) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} 文件 JSON 损坏：${e.message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} 文件不是对象`);
    }
    // hardening-3 P1-2：严格信封。上一版只要求 sealed + migration_id，缺 schema/alg/count
    // 与未知字段都能通过——那不叫"严格开封"。正式文件固定 5 字段；stage 额外携带
    // 请求与执行计划身份（同内容的跨请求 stage 不得被采用或删除）。
    // 正式与暂存**同一**严格 5 字段信封（hardening-4 P1）：事务身份在 sidecar，
    // 不进密封制品。缺一/多一即拒。
    const baseKeys = ['schema', 'migration_id', 'alg', 'count', 'sealed'];
    const keys = Object.keys(raw).sort();
    const missing = baseKeys.filter((k) => !keys.includes(k));
    const extra = keys.filter((k) => !baseKeys.includes(k));
    if (missing.length > 0 || extra.length > 0) {
      throw settlementError(
        'ERR_ERASURE_RECOVERY',
        `quarantine ${which} 信封字段集不符`
          + `（缺 ${missing.join(',') || '无'} / 多 ${extra.join(',') || '无'}）`,
      );
    }
    if (raw.schema !== 'gp-migration-quarantine-v1') {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} schema 不符`);
    }
    if (raw.migration_id !== store.migrationId) {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} migration_id 不符`);
    }
    if (typeof raw.alg !== 'string' || raw.alg.length === 0) {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} alg 缺失或非法`);
    }
    if (!Number.isInteger(raw.count) || raw.count < 0) {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} count 缺失或非法`);
    }
    if (typeof raw.sealed !== 'string') {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} sealed 缺失或非法`);
    }
    if (which === '暂存') {
      if (!identity || !identity.requestId) {
        throw settlementError(
          'ERR_ERASURE_RECOVERY',
          'quarantine stage 在场但无 sidecar 事务身份：跨请求 stage 不得被采用或删除',
        );
      }
    }
    let records;
    try {
      records = store.open(raw.sealed);
    } catch (e) {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} 解封失败：${e.message}`);
    }
    if (!Array.isArray(records)) {
      throw settlementError('ERR_ERASURE_RECOVERY', `quarantine ${which} 解封结果非数组`);
    }
    if (raw.count !== records.length) {
      throw settlementError(
        'ERR_ERASURE_RECOVERY',
        `quarantine ${which} count(${raw.count}) 与解封条数(${records.length}) 不符`,
      );
    }
    return records;
  }

  function formalRecords(identity) {
    const text = readFormalText();
    return text === null ? null : openRecordsFromText(text, '正式', identity);
  }

  function stageRecords(identity) {
    const text = readStageText();
    return text === null ? null : openRecordsFromText(text, '暂存', identity);
  }

  function removeStage() {
    if (fs.existsSync(stageFile)) {
      // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子删入口（migration_artifacts 组）
      Gate.getDefaultPersistenceGate().removeAtomic(
      Gate.getTarget('migration_artifacts'), stageFile);
    }
  }

  /**
   * 执行结算。返回 stage8 结果所需字段（不含 completed_at，由协调器补）。
   * @param {object} input {plan, requestId, hardDelete, now}
   */
  function settle(input) {
    const plan = B.ErasureQuarantinePlanSchema.parse(input.plan);
    const identity = {
      requestId: input.requestId,
      executionPlanCommitment: input.executionPlanCommitment || '',
    };

    // ── 恢复先行：先收敛任何在途事务，再判当前态 ──
    // D3b-6-2h（D2-C 崩溃窗实证）：recover 的返回值**必须被消费**。
    // `commit_forward`（formal 已是终态 / whole_delete 已提交）之后，正式文件已不是
    // 冻结前像；若无视该结果继续用 `plan.quarantine_before_file_sha256` 对账，
    // 会把"崩溃后 resume"误判成前像漂移（ERR_ERASURE_SCOPE_DRIFT），
    // 使现场永久无法收敛。正确行为：commit_forward ⇒ 直接返回收敛终态。
    const recovery = recover(plan, identity);
    if (recovery && recovery.action === 'commit_forward') {
      if (recovery.reason === 'formal_absent_after_whole_delete'
        || recovery.reason === 'formal_absent_whole_delete_sidecar_only') {
        return {
          mode: 'delete_whole',
          records_removed: 0,
          remaining_count: 0,
          whole_deleted: true,
          group_absent: false,
          resealed: false,
          quarantine_after: { kind: 'absence', quarantine_absence_marker: plan.absence_marker },
        };
      }
      // formal_already_converged：store.records 已被 recover 设为正式记录
      const after = formalRecords(null) || [];
      return {
        mode: 'reseal_filtered',
        records_removed: plan.record_total - after.length,
        remaining_count: after.length,
        whole_deleted: false,
        group_absent: false,
        resealed: false,
        quarantine_after: {
          kind: 'file',
          quarantine_file_sha256: Efs.sha256File(formalFile),
        },
      };
    }
    // sidecar 只在**真正需要事务身份的路径**（reseal_filtered）写入——
    // absent/noop/delete_whole 不产生 stage，多写一个身份文件就是永久残留
    //（hardening-6 P0：上一版三条提前返回都不清理，happy path 后隔离目录带着
    // request_id 与 execution commitment，且下一个请求会被它判为跨请求事务）。
    // 耐久顺序不变：sidecar **先于** stage 落盘——崩溃后"有 stage 必有 sidecar"，
    // 恢复可判定归属；"只有 sidecar"= stage 尚未写，同请求可清掉重试（W1 窗口）。
    const liveRecords = formalRecords(null);
    if (liveRecords === null) {
      // 正式文件不在场：只有"组不存在"或"整包删除已提交"两种合法解释
      if (!plan.whole_delete) {
        throw settlementError(
          'ERR_ERASURE_SCOPE_DRIFT',
          'quarantine 正式文件缺失，但冻结计划不是整包删除：现场与计划不符',
        );
      }
      return {
        mode: plan.group_present ? 'delete_whole' : 'absent',
        records_removed: 0,
        remaining_count: 0,
        whole_deleted: plan.group_present,
        group_absent: !plan.group_present,
        resealed: false,
        quarantine_after: { kind: 'absence', quarantine_absence_marker: plan.absence_marker },
      };
    }
    if (!plan.group_present) {
      throw settlementError(
        'ERR_ERASURE_SCOPE_DRIFT',
        'quarantine 冻结为不存在，但现场出现了正式文件：拒绝结算',
      );
    }

    const accepted = B.acceptQuarantineSettlement({
      plan,
      liveRecords,
      // 冻结的 before SHA 是对**文件字节**的承诺；这里按同一口径重算
      beforeFileSha256: Efs.sha256File(formalFile),
      sha256: sha256Text,
    });

    if (accepted.mode === 'noop') {
      // 无可删记录：零写入。终态凭据就是当前正式文件 SHA
      return {
        mode: 'noop',
        records_removed: 0,
        remaining_count: accepted.keptRecords.length,
        whole_deleted: false,
        group_absent: false,
        resealed: false,
        quarantine_after: { kind: 'file', quarantine_file_sha256: Efs.sha256File(formalFile) },
      };
    }

    if (accepted.mode === 'delete_whole') {
      // 整包删除：物理删除正式文件（幂等），清 stage/sidecar 残留
      removeStage();
      removeSidecar();
      // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子删入口（migration_artifacts 组）
      Gate.getDefaultPersistenceGate().removeAtomic(
      Gate.getTarget('migration_artifacts'), formalFile);
      return {
        mode: 'delete_whole',
        records_removed: liveRecords.length,
        remaining_count: 0,
        whole_deleted: true,
        group_absent: false,
        resealed: false,
        quarantine_after: { kind: 'absence', quarantine_absence_marker: accepted.absenceMarker },
      };
    }

    // ── 子集：sidecar → 严格重密封 → stage → fsync → 回读 → rename（提交点）→ fsyncDir ──
    writeSidecar(identity);
    const sealedRecords = accepted.keptRecords;
    const body = JSON.stringify({
      schema: 'gp-migration-quarantine-v1',
      migration_id: store.migrationId,
      alg: store.alg,
      count: sealedRecords.length,
      sealed: store.seal(sealedRecords),
    }, null, 2);
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（migration_artifacts 组）
    Gate.getDefaultPersistenceGate().writeAtomic(
      Gate.getTarget('migration_artifacts'), stageFile, body);
    // 回读逐字比对（写盘成功 ≠ 内容正确）
    const stageBack = fs.readFileSync(stageFile, 'utf8');
    if (stageBack !== body) {
      throw settlementError('ERR_ERASURE_RECOVERY', 'quarantine 暂存文件回读不一致，未提交');
    }
    // 提交点：rename → 正式（正式 = 与迁移期完全相同的 5 字段格式）
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（migration_artifacts 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('migration_artifacts'), stageFile, formalFile);
    removeSidecar();
    Efs.fsyncDir(quarantineDir);
    // 提交后核：开封正式文件重算 records commitment（不重新密封）
    const afterRecords = formalRecords(null);
    const verified = B.verifyQuarantineConverged({ plan, liveRecords: afterRecords || [], sha256: sha256Text });
    if (!verified.converged) {
      throw settlementError('ERR_ERASURE_RECOVERY', 'quarantine 提交后终态核验失败：' + verified.reason);
    }
    // live 视图同步（store.records 必须在提交成功后才换，避免内存/磁盘分叉）
    store.records = sealedRecords;
    return {
      mode: 'reseal_filtered',
      records_removed: accepted.deleteRecordIds.length,
      remaining_count: sealedRecords.length,
      whole_deleted: false,
      group_absent: false,
      resealed: true,
      expected_after_records_commitment: accepted.expectedAfterCommitment,
      quarantine_after: { kind: 'file', quarantine_file_sha256: Efs.sha256File(formalFile) },
    };
  }

  /**
   * 崩溃恢复：四格分类。formal 前像→回滚；formal 终态/缺失→commit-forward；第三方→拒绝。
   */
  /**
   * 崩溃恢复（hardening-2 P0-3）：**先认后动**。
   *
   * 上一版只要 formal ≠ expected-after 就按"仍是前像"回滚并删 stage——这等于把
   * "我没认出它"当成"它是旧版本"。第三方 formal 现场（别人改过、或另一次执行的产物）
   * 会被静默删掉合法 stage，属于破坏性误判。
   *
   * 现在按四格判定，每格都要求**正向证据**，无法判定即 fail-closed（零修改）：
   *  1. stage 不在场 → noop（没有在途事务）；
   *  2. stage 必须先通过自身校验：开箱合法 + records commitment === 冻结的
   *     expected_after（否则它不是本次执行的产物，删不得 → ERR_ERASURE_RECOVERY）；
   *  3. formal ∈ {冻结前像（文件 SHA + records commitment 双符）, 已收敛终态}；
   *  4. formal 缺席只对 whole_delete 合法（子集路径的 formal 消失 = 数据丢失，不是提交）。
   */
  /**
   * 崩溃恢复（hardening-5 P0：四窗口协议）。
   * @param {object} plan 冻结计划
   * @param {object} expect 当前请求的权威身份 {requestId, executionPlanCommitment}
   *   ——来自冻结 PlanBody，sidecar 必须与其逐字相等才允许动任何文件。
   *
   * 窗口判定（每格都要**正向证据**，无法判定即零修改 fail-closed）：
   *  W1 无 sidecar 无 stage → noop（无在途事务）；
   *  W2 sidecar-only（无 stage）→ 首次 stage 写入尚未发生：身份匹配则清 sidecar 重试；
   *     身份不符 → 拒绝（别人的在途事务，不碰）；
   *  W3 stage-only（无 sidecar）→ 拒绝（上一版会永久 fail-closed；现按"sidecar 写盘
   *     先于 stage"的耐久顺序，此窗口只剩非法现场：第三方伪造 stage，不采用不删除）；
   *  W4 sidecar+stage → stage 自证（records commitment === expected_after）后按
   *     formal 三分（前像回滚 / 已收敛 commit-forward / 第三方拒绝）。
   */
  function recover(plan, expect) {
    const stageText = readStageText();
    const formalText = readFormalText();
    const hasSidecar = fs.existsSync(sidecarFile);
    if (!stageText && !hasSidecar) {
      return { action: 'noop', stage_present: false };
    }
    // sidecar 必须与冻结身份逐字相等（严格 Schema 在 readSidecar 内）
    const identity = readSidecar(expect);
    if (!stageText) {
      // W2：sidecar-only。身份已由 readSidecar(?) 与 expect 逐字核对通过。
      // D3b-6-2h（D2-C 崩溃窗实证）：此窗口有两种成因，必须区分：
      //  ① stage 尚未写（真正 W1 窗口）⇒ 清 sidecar 重试；
      //  ② stage 已被 rename 消耗成 formal、sidecar 未清（清理窗口）⇒ formal 已是
      //     终态，应 commit_forward，否则 settle 会用冻结前像对账新 formal 误报漂移。
      const formalText2 = readFormalText();
      // 仅在"本次确实要删记录"（expected_after 与冻结前像承诺不同）时才可能已终态。
      // 全保留/noop 计划下两者承诺相同，盘面不可区分，必须保持 noop 语义
      // （清 sidecar 让调用方重走正常路径），不得滥用 commit_forward。
      const willFilter = plan.expected_after_records_commitment !== plan.records_commitment;
      if (willFilter && formalText2 !== null && !plan.whole_delete) {
        const formalRecs2 = openRecordsFromText(formalText2, '正式', null);
        const formalAfter2 = B.computeQuarantineRecordsCommitment(formalRecs2, sha256Text);
        if (formalAfter2 === plan.expected_after_records_commitment) {
          removeSidecar();
          store.records = formalRecs2;
          return { action: 'commit_forward', reason: 'formal_converged_sidecar_only' };
        }
      }
      if (formalText2 === null && plan.whole_delete) {
        // 整包删除已提交（formal 被删）、sidecar 未清
        removeSidecar();
        return { action: 'commit_forward', reason: 'formal_absent_whole_delete_sidecar_only' };
      }
      // 本请求在途事务死在 stage 写入之前，清 sidecar 即可重试；
      // 不符时 readSidecar 已抛。
      removeSidecar();
      return { action: 'noop', reason: 'sidecar_only_window_cleaned' };
    }
    if (!identity) {
      // W3：stage-only。sidecar 写盘先于 stage（耐久顺序），此窗口只能是伪造/第三方。
      throw settlementError(
        'ERR_ERASURE_RECOVERY',
        'quarantine stage 在场但无 sidecar：耐久顺序下不可能，拒绝采用或删除',
      );
    }

    // W4：stage 自证（身份 + records commitment）
    const stageRecs = openRecordsFromText(stageText, '暂存', identity);
    const stageCommitment = B.computeQuarantineRecordsCommitment(stageRecs, sha256Text);
    if (stageCommitment !== plan.expected_after_records_commitment) {
      throw settlementError(
        'ERR_ERASURE_RECOVERY',
        'quarantine stage 的 records commitment 不等于冻结 expected_after：'
          + '它不是本次执行的产物，拒绝删除（零修改）',
      );
    }

    // 4) formal 缺席：只有整包删除才成立
    if (formalText === null) {
      if (!plan.whole_delete) {
        throw settlementError(
          'ERR_ERASURE_RECOVERY',
          'quarantine 子集结算中 formal 消失：这不是提交而是数据丢失，拒绝 commit-forward',
        );
      }
      removeStage();
      removeSidecar();
      return { action: 'commit_forward', reason: 'formal_absent_after_whole_delete' };
    }

    const formalRecs = openRecordsFromText(formalText, '正式', null);
    // 3a) formal 已是终态 → 采用正式文件（不重新随机密封），删 stage
    const formalAfter = B.computeQuarantineRecordsCommitment(formalRecs, sha256Text);
    if (formalAfter === plan.expected_after_records_commitment) {
      removeStage();
      removeSidecar();
      store.records = formalRecs;
      return { action: 'commit_forward', reason: 'formal_already_converged' };
    }
    // 3b) formal 是冻结前像（文件 SHA 与 records commitment **双符**）→ 回滚：删 stage，正式不动
    const formalSha = Efs.sha256File(formalFile);
    if (formalSha === plan.quarantine_before_file_sha256) {
      const formalBefore = B.computeQuarantineRecordsCommitment(formalRecs, sha256Text);
      if (formalBefore === plan.records_commitment) {
        removeStage();
        removeSidecar();
        return { action: 'rollback', reason: 'formal_still_before_image' };
      }
    }
    // 3c) 既非前像也非终态 → 第三方现场，零修改拒绝
    throw settlementError(
      'ERR_ERASURE_RECOVERY',
      'quarantine formal 既非冻结前像也非本次终态（第三方现场）：'
        + '保留 stage 与 formal，fail-closed 等人工诊断',
    );
  }

  /**
   * 终态活体验证（hardening-3 P0-2）：重开正式文件，核
   *  - 文件字节 SHA === 调用方冻结/记录的终态 SHA（同内容被重新随机密封成另一份文件会露馅）；
   *  - 开箱 records commitment === 冻结的 expected_after。
   * whole_delete 计划则核文件确已不存在。
   */
  function verifyConverged(input) {
    const plan = B.ErasureQuarantinePlanSchema.parse(input.plan);
    const exists = fs.existsSync(formalFile);
    if (plan.whole_delete) {
      if (exists) return { ok: false, reason: 'whole_delete_but_file_present' };
      return { ok: true, absence_marker: plan.absence_marker || null };
    }
    if (!plan.group_present) {
      if (exists) return { ok: false, reason: 'absent_but_file_present' };
      return { ok: true, absence_marker: plan.absence_marker || null };
    }
    if (!exists) return { ok: false, reason: 'file_missing' };
    const fileSha = Efs.sha256File(formalFile);
    if (input.expectedFileSha256 && fileSha !== input.expectedFileSha256) {
      return { ok: false, reason: 'file_sha_mismatch', got: fileSha };
    }
    let recs;
    try {
      recs = formalRecords(null);
    } catch (e) {
      return { ok: false, reason: 'open_failed', detail: String(e.message) };
    }
    const after = B.computeQuarantineRecordsCommitment(recs || [], sha256Text);
    if (after !== plan.expected_after_records_commitment) {
      return { ok: false, reason: 'records_commitment_mismatch', got: after };
    }
    return { ok: true, file_sha256: fileSha, records_commitment: after };
  }

  return Object.freeze({
    settle,
    recover,
    verifyConverged,
    formalFile,
    stageFile,
  });
}

module.exports = {
  createQuarantineSettlement,
  QUARANTINE_STAGE_SUFFIX: STAGE_SUFFIX,
};
