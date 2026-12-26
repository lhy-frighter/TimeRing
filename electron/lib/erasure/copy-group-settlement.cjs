'use strict';
/**
 * D3b-4 §6.5 阶段 6–8：副本组结算（backups / archives / quarantine）主进程文件侧适配。
 *
 * 为什么单独成模块：这三组都不在 kernel 的对象/事件桶里，各自已有 D3b-3 交付的**严格
 * 文件事务**（备份 registry 事务、归档 commit-forward、quarantine 原子重写）。协调器
 * 只负责"持票 → 调事务 → 账实核对 → 重密封"，不复制这些事务的判定逻辑（CJS 不重写算法）。
 *
 * 三条共同纪律：
 *  1. **端口票据**：每次进入本模块必须先用 registry.verify 核对票据身份 + L1（活动槽字节承诺）
 *     + L2（execution 承诺/版本）。同形伪造对象、跨请求、跨阶段、旧槽票据全部 verify=false，
 *     一律 ERR_ERASURE_CAPABILITY 零 IO。
 *  2. **只消费冻结计划**：备份 ID 取 PlanBody.candidate_backup_ids，归档取 archive_plan，
 *     quarantine 取 quarantine_locators；现场枚举与冻结计划不一致 = 漂移（fail-closed），
 *     不允许"现场有什么就擦什么"。
 *  3. **重放幂等**：事务自身已是幂等状态机（备份 registry 收敛、归档 commit-forward、
 *     quarantine 重写），本模块额外做"已完成识别"以避免把已收敛现场重复计账。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Efs = require('./erasure-fs.cjs');
const ArchiveSettlement = require('../migration/archive-settlement-store.cjs');
const Legacy = require('../migration/legacy-event-archive.cjs');
const { createQuarantineSettlement } = require('../migration/quarantine-settlement-store.cjs');

const HEX64_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function settlementError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** 确定性 UUID（RFC 4122 v5 形态，SHA-1 命名空间派生）：冻结身份必须重放稳定 */
function deriveUuid(namespace, ...parts) {
  const h = crypto.createHash('sha1');
  h.update(namespace);
  for (const p of parts) {
    h.update('\u0000');
    h.update(String(p));
  }
  const b = h.digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 创建副本组结算器。
 * @param {object} deps
 * @param {string} deps.dataDir growth-data 根（归档/隔离区同在此树下）
 * @param {object} deps.protector KeyProtector
 * @param {object} deps.registry 能力登记处（verify 用）
 * @param {object} [deps.backupService] EncryptedBackupService 实例
 * @param {object} [deps.deletionRunner] ErasureDeletionRunner 实例（明文临时文件删除）
 * @param {object} [deps.quarantineStore] QuarantineStore 实例
 */
function createCopyGroupSettlement(deps) {
  const { dataDir, protector, registry } = deps;

  /** 端口票据核对：L1 活动槽 + L2 执行承诺/版本，任一不符即零 IO 拒绝 */
  function assertPortToken(input) {
    const { token, requestId, phase, port, planBodyCommitment, activeSlot, executionPlanCommitment, executionVersion } = input;
    const ok = registry.verify(token, {
      requestId,
      phase,
      port,
      expectPlanBodyCommitment: planBodyCommitment,
      expectActiveSlot: activeSlot,
      expectExecutionPlanCommitment: executionPlanCommitment,
      expectExecutionVersion: executionVersion,
    });
    if (!ok) {
      throw settlementError(
        'ERR_ERASURE_CAPABILITY',
        `副本组结算票据核对失败（${port}）：票据身份/阶段/端口/L1 槽承诺/L2 执行承诺与版本必须逐项相符`,
      );
    }
  }

  /* ───────────────────────── 阶段 6：backups_settled ───────────────────────── */

  /**
   * 批量吊销冻结候选备份 + 明文临时文件删除。
   * @returns {object} 与 kernel BackupsSettledResultSchema 对齐（completed_at 由协调器补）
   */
  function settleBackups(input) {
    const { token, ctx, body, at } = input;
    const requestId = body.erasure_request_id;
    assertPortToken({
      token, requestId, phase: 'committed', port: 'batchRevokeBackups',
      planBodyCommitment: ctx.commitment, activeSlot: ctx.slot,
      executionPlanCommitment: body.execution_plan_commitment, executionVersion: ctx.version,
    });
    const credentialId = body.erasure_credential_id;
    if (!credentialId || !UUID_RE.test(credentialId)) {
      throw settlementError('ERR_ERASURE_PLAN_CONFLICT', 'PlanBody 缺统一 erasure_credential_id，副本组结算拒绝');
    }
    const frozen = Array.isArray(body.candidate_backup_ids) ? body.candidate_backup_ids : [];
    if (deps.backupService) {
      const out = deps.backupService.batchRevokeForErasure({
        requestId,
        credentialId,
        executionPlanCommitment: body.execution_plan_commitment,
        at,
        backupIds: frozen,
      });
      if (out.active_remaining !== 0) {
        throw settlementError(
          'ERR_ERASURE_BLOCKING',
          `备份组仍有 ${out.active_remaining} 份 active：目标可恢复，拒绝封位`,
        );
      }
      if (!Array.isArray(out.revoked_backup_ids) || !HEX64_RE.test(out.backup_registry_committed_sha256)) {
        throw settlementError('ERR_ERASURE_RECOVERY', '备份组结算回执形状非法，拒绝封位');
      }
      const plaintext = runPlaintextDeletion({ requestId, credentialId, body, at });
      return {
        credential_id: credentialId,
        revoked_backup_ids: out.revoked_backup_ids,
        revoked_count: out.revoked_count,
        backup_registry_committed_sha256: out.backup_registry_committed_sha256,
        delete_manifest_commitment: plaintext.manifest_commitment,
        plaintext_deleted_count: plaintext.deleted_count,
        active_remaining: out.active_remaining,
      };
    }
    // 无备份服务（自用库尚无备份组件接线）：必须**证明**冻结候选集为空，
    // 不能以"没接线"冒充"已扫描为空"（与 prepare 的 fail-closed 同纪律）。
    if (frozen.length !== 0) {
      throw settlementError(
        'ERR_ERASURE_BLOCKING',
        '冻结候选备份非空但备份服务未接线：副本组不可扫描，阻断',
      );
    }
    return {
      credential_id: credentialId,
      revoked_backup_ids: [],
      revoked_count: 0,
      backup_registry_committed_sha256: Efs.sha256Bytes(Buffer.from('gp-backup-registry-absent', 'utf8')),
      delete_manifest_commitment: Efs.sha256Bytes(Buffer.from('gp-delete-manifest-empty', 'utf8')),
      plaintext_deleted_count: 0,
      active_remaining: 0,
    };
  }

  /** 明文临时文件删除（D3b-3 ErasureDeletionRunner；D3b-6-1 closeout P0-2 收紧） */
  function runPlaintextDeletion(input) {
    const { requestId, credentialId, body, at } = input;
    // closeout P0-2 验收⑥：**不再把字段缺失静默解释为空数组**。
    // D3b-3 §2 已签认该集合必须由可信扫描器冻结；缺失即"没有冻结证据"，
    // 执行期不得以"空"冒充"已证明为空"（prepare 已用同一 Schema fail-closed）。
    const raw = body.plaintext_temp_recovery_locators;
    if (raw === undefined || raw === null) {
      throw settlementError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        'PlanBody 缺 plaintext_temp_recovery_locators：明文副本组无冻结证据，阻断',
      );
    }
    const locators = Array.isArray(raw) ? raw : [];
    if (!deps.deletionRunner) {
      if (locators.length !== 0) {
        throw settlementError('ERR_ERASURE_BLOCKING', '冻结明文临时文件 locator 非空但删除器未接线：阻断');
      }
      return { deleted_count: 0, manifest_commitment: Efs.sha256Bytes(Buffer.from('gp-delete-manifest-empty', 'utf8')) };
    }
    const prepared = deps.deletionRunner.prepare({
      requestId,
      credentialId,
      executionPlanCommitment: body.execution_plan_commitment,
      locators,
      at,
    });
    const converged = deps.deletionRunner.converge({
      requestId,
      credentialId,
      executionPlanCommitment: body.execution_plan_commitment,
      locators,
      at,
    });
    const deleted = (converged.locators || prepared.locators || []).filter(
      (l) => l.state === 'deleted',
    ).length;
    // 删除 manifest 的字节承诺：身份 + 逐 locator 终态（无冻结 locator 集时即空集合承诺，重放稳定）
    const manifestText = JSON.stringify({
      erasure_request_id: requestId,
      erasure_credential_id: credentialId,
      execution_plan_commitment: body.execution_plan_commitment,
      locators: (converged.locators || prepared.locators || []).map((l) => [
        l.kind, l.rel, l.before_sha256, l.state,
      ]),
    });
    const manifest = Efs.sha256Bytes(Buffer.from(manifestText, 'utf8'));
    if (!HEX64_RE.test(manifest)) {
      throw settlementError('ERR_ERASURE_RECOVERY', '删除 manifest 承诺非法，拒绝封位');
    }
    return { deleted_count: deleted, manifest_commitment: manifest };
  }

  /* ───────────────────────── 阶段 7：archives_settled ───────────────────────── */

  /**
   * 归档双 purpose 结算：prepare → begin → commit-forward。
   * settlement_id / transaction_id 由冻结计划**确定性派生**（重放必得同一身份）。
   */
  function settleArchives(input) {
    const { token, ctx, body, at } = input;
    const requestId = body.erasure_request_id;
    assertPortToken({
      token, requestId, phase: 'committed', port: 'settleLegacyArchives',
      planBodyCommitment: ctx.commitment, activeSlot: ctx.slot,
      executionPlanCommitment: body.execution_plan_commitment, executionVersion: ctx.version,
    });
    const plan = Array.isArray(body.archive_plan) ? body.archive_plan : [];
    if (plan.length === 0) {
      // 归档组从未建立（未迁移的自用库）：如实记 absent 终态，
      // 而不是编两条 none 假装"已处置"——那会让"原文仍在"看起来像"已完成"。
      const formalNow = readArchiveFormalState(dataDir);
      if (formalNow) {
        throw settlementError(
          'ERR_ERASURE_SCOPE_DRIFT',
          '冻结计划无归档 purpose，但现场存在归档正式态：拒绝结算',
        );
      }
      return {
        archive_group: 'absent',
        settlement_id: null,
        settlement_manifest_sha256: null,
        per_purpose: [],
        double_revoked: false,
      };
    }
    if (plan.length !== 2) {
      throw settlementError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        '归档组只冻结了 ' + plan.length + ' 个 purpose：副本组不可结算，阻断',
      );
    }
    const commitment = body.execution_plan_commitment;
    const settlementId = deriveUuid('gp-archive-settlement', requestId, commitment);
    const transactionId = deriveUuid('gp-archive-txn', requestId, commitment);

    // 重放识别：pointer 已指向本次结算 → 事务已收敛，只从已落 manifest 重建结果（零 IO 写）。
    // D3b-6-2h（D2-B 崩溃窗实证）：**必须先恢复再识别**。崩溃后可能留下在途 archive-txn
    // 目录；若不先收敛，prepareArchiveSettlement 会因"txn 根非空"直接拒绝；而恢复后
    // pointer 已指向本次结算，此时 observeSettlement 才能识别为"已结算"并零写入返回。
    // 恢复器自身严格校验 PlanBody 承诺与 transaction 身份，外来/损坏 txn 一律 fail-closed。
    ArchiveSettlement.recoverArchiveSettlements({
      dir: dataDir, protector, planBody: body,
    });
    const settledAlready = observeSettlement(dataDir, settlementId, plan);
    if (settledAlready) return settledAlready;
    const acceptance0 = ArchiveSettlement.prepareArchiveSettlement({
      dir: dataDir, protector, planBody: body, at, settlementId, transactionId,
    });
    const begun = ArchiveSettlement.beginArchiveCommit({
      dir: dataDir, protector, planBody: body, acceptance: acceptance0.acceptance, at,
    });
    const done = ArchiveSettlement.commitArchiveSettlement({
      dir: dataDir, protector, planBody: body, acceptance: begun.acceptance,
    });
    if (!done || done.committed !== true) {
      throw settlementError('ERR_ERASURE_RECOVERY', '归档 commit-forward 未收敛，拒绝封位');
    }
    const after = observeSettlement(dataDir, settlementId, plan);
    if (!after) {
      throw settlementError('ERR_ERASURE_RECOVERY', '归档结算后 pointer 未指向本次 settlement，拒绝封位');
    }
    return after;
  }

  /** 归档正式态是否存在（只读；不存在 = 组从未建立） */
  function readArchiveFormalState(dir) {
    try {
      return ArchiveSettlement.readFormalState({ dir });
    } catch {
      return null;
    }
  }

  /** 从已落 manifest + pointer 重建阶段结果（幂等重建，不重跑事务） */
  function observeSettlement(dir, settlementId, plan) {
    let formal;
    try {
      formal = ArchiveSettlement.readFormalState({ dir });
    } catch {
      return null; // 归档组尚未建立（无 keys/enc）：非本阶段失败，重放识别交给调用方
    }
    if (!formal.pointer || formal.pointer.current_settlement_id !== settlementId) return null;
    const manifestPath = path.join(
      dir,
      ArchiveSettlement.SETTLEMENTS_DIR,
      settlementId + '.json',
    );
    if (!fs.existsSync(manifestPath)) {
      throw settlementError('ERR_ERASURE_RECOVERY', '归档 pointer 指向本次结算但 manifest 缺失，fail-closed');
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const perPurpose = Legacy.PURPOSES.map((purpose) => {
      const action = (manifest.actions || []).find((a) => a.purpose === purpose);
      if (!action) {
        // none：计划层已声明不处置该 purpose，但阶段结果要求 old_key_id 非空，
        // 取冻结计划条目里的旧前像 key_id（不是哈希冒充身份）
        const planned = (plan || []).find((p) => p.purpose === purpose);
        return {
          purpose,
          kind: 'none',
          old_key_id: planned ? planned.old_key_id : manifest.source_cas.archive_keys_sha256,
          new_key_id: null,
          new_ciphertext_sha256: null,
          removed_count: 0,
        };
      }
      return {
        purpose,
        kind: action.kind,
        old_key_id: action.old_key_id,
        new_key_id: action.new_key_id == null ? null : action.new_key_id,
        new_ciphertext_sha256:
          action.new_ciphertext_sha256 == null ? null : action.new_ciphertext_sha256,
        removed_count: action.removed_count,
      };
    });
    return {
      settlement_id: settlementId,
      settlement_manifest_sha256: Efs.sha256File(manifestPath),
      per_purpose: perPurpose,
      double_revoked: perPurpose.every((p) => p.kind === 'revoke_whole'),
    };
  }

  /* ─────────────────────── 阶段 8：quarantine_cleaned ─────────────────────── */

  /**
   * 隔离区清理：消费**冻结的 quarantine_plan**，经 D3b-3 §8.1 耐久事务
   * （stage → fsync → 回读 → rename 提交点 → 提交后按 records commitment 核收敛）。
   *
   * 这里不再有任何"直接删正式文件 / 直接改 live records 再 flush"的捷径：
   * 那种做法既没有 source CAS，也可能在磁盘写失败时留下内存/磁盘分叉——
   * 详见 quarantine-settlement-store.cjs 的四格恢复。
   */
  function cleanQuarantine(input) {
    const { token, ctx, body } = input;
    const requestId = body.erasure_request_id;
    assertPortToken({
      token, requestId, phase: 'committed', port: 'cleanQuarantine',
      planBodyCommitment: ctx.commitment, activeSlot: ctx.slot,
      executionPlanCommitment: body.execution_plan_commitment, executionVersion: ctx.version,
    });
    const plan = body.quarantine_plan;
    if (!plan) {
      throw settlementError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        '冻结计划缺 quarantine_plan：不得以"现场现算"替代前置像（设计 §8.1），阻断阶段 8',
      );
    }
    if (!deps.quarantineStore) {
      throw settlementError(
        'ERR_ERASURE_BLOCKING',
        '隔离区未接线：无法按冻结前像开封核对，阻断阶段 8',
      );
    }
    const out = quarantineSettlement().settle({
      plan,
      requestId,
      executionPlanCommitment: body.execution_plan_commitment,
    });
    return {
      records_removed: out.records_removed,
      remaining_count: out.remaining_count,
      whole_deleted: out.whole_deleted,
      group_absent: !!out.group_absent,
      resealed: out.resealed,
      expected_after_records_commitment:
        out.expected_after_records_commitment || plan.expected_after_records_commitment,
      quarantine_after: out.quarantine_after,
    };
  }

  /** 隔离区耐久事务（供协调器终验/收尾重验复用同一实例，避免两份状态机） */
  function quarantineSettlement() {
    if (!deps.__quarantineSettlement) {
      deps.__quarantineSettlement = createQuarantineSettlement({
        quarantineDir: path.dirname(deps.quarantineStore.file),
        store: deps.quarantineStore,
      });
    }
    return deps.__quarantineSettlement;
  }

  return Object.freeze({
    quarantineSettlement,
    settleBackups,
    settleArchives,
    cleanQuarantine,
    deriveUuid,
  });
}

module.exports = {
  createCopyGroupSettlement,
  deriveUuid,
};