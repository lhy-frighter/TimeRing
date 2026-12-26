'use strict';
/**
 * Cutover 提交编排（M3·D2-4，D2 v0.2 §3/§10/§13）。
 *
 * 不可破坏的边界：
 *  - 当前 legacy 会话最多推进到 restart_required：凭证原子落盘后**本会话仍处维护态、绝不开放 file 业务写**；
 *    file 会话只能由受控重启后的新主进程在"三证一致"（D2-5）后冻结；
 *  - staging_ready → verification_passed 的前提是准入报告 ready（无 blocking、待接受项全部接受）
 *    且加密备份通过恢复演练；
 *  - 凭证写入走 D2-1 的 tmp→回读验签→rename→正式文件再验签；
 *  - 重复提交幂等：已到 cutover_manifest_committed/restart_required 且磁盘凭证一致时原样返回，不重写。
 */
const B = require('../../vendor/kernel-main.cjs');
const CM = require('./cutover-manifest.cjs');
const Sess = require('./migration-session.cjs');

function asLedger(ledger) {
  if (!ledger || ledger.type !== 'migration_ledger') {
    const e = new Error('需要 migration_ledger'); e.code = 'ERR_NOT_LEDGER'; throw e;
  }
  return ledger;
}

/**
 * 验证通过推进：staging_ready → verification_passed。
 * @param {object} p.ledger 台账（staging_ready）
 * @param {object} p.admissionReport gradeMigrationReadiness + applyUserAcceptance 后的报告
 * @param {object} p.assembled StagingStore.assemble 的结果
 * @param {object} p.backup {backup_id, verified, meta} 恢复演练通过的加密备份
 */
function prepareVerification(p) {
  const ledger = asLedger(p.ledger);
  if (ledger.current_stage !== 'staging_ready') {
    const e = new Error(`verification 只能从 staging_ready 推进，当前 ${ledger.current_stage}`);
    e.code = 'ERR_INVALID_STATE'; throw e;
  }
  const report = p.admissionReport;
  if (!report || report.grade !== 'ready') {
    const e = new Error('准入报告未就绪（仍有 blocking 或待用户接受项），不能进入 verification_passed');
    e.code = 'ERR_ADMISSION_NOT_READY'; e.report = report; throw e;
  }
  if (!p.backup || p.backup.verified !== true || !p.backup.backup_id) {
    const e = new Error('加密备份未通过恢复演练'); e.code = 'ERR_BACKUP_NOT_VERIFIED'; throw e;
  }
  const a = p.assembled;
  if (!a || a.object_count == null || a.event_count == null) {
    const e = new Error('缺少 staging 装配结果'); e.code = 'ERR_ASSEMBLED_MISSING'; throw e;
  }
  const cmd = B.advanceMigrationStage(ledger, 'verification_passed', {
    expectedVersion: p.expectedVersion ?? ledger.expected_version,
    backupRefs: Array.from(new Set([...(ledger.backup_refs || []), p.backup.backup_id])),
    counts: {
      objects: a.object_count,
      events: a.event_count,
    },
    at: p.at,
  });
  return { ledger: cmd.objects[0], event: cmd.events[0], assembled: a };
}

/**
 * 原子提交切换凭证并推进到 restart_required（本会话不切模式）。
 */
function commitCutover(p) {
  const ledger0 = asLedger(p.ledger);
  const stage = ledger0.current_stage;
  if (!['verification_passed', 'cutover_manifest_committed', 'restart_required'].includes(stage)) {
    const e = new Error(`cutover 提交只能从 verification_passed 起，当前 ${stage}`);
    e.code = 'ERR_INVALID_STATE'; throw e;
  }
  // 幂等：已提交过且磁盘凭证一致 → 原样返回，不重写
  if (stage !== 'verification_passed') {
    const existing = CM.readCutoverManifest(p.dataDir);
    if (existing.ok && existing.manifest.migration_id === ledger0.migration_id) {
      return { idempotent: true, ledger: ledger0, manifest: existing.manifest, digest: existing.digest,
        restart_required: true, file_writable_in_this_session: false };
    }
    const e = new Error('台账已过 verification_passed 但缺少一致的磁盘凭证，进入 recovery');
    e.code = 'ERR_CUTOVER_MANIFEST_MISSING'; throw e;
  }

  const a = p.assembled;
  const sourceManifestHash = p.sourceManifestHash || ledger0.source_manifest_hash;
  if (!sourceManifestHash) { const e = new Error('缺 source_manifest_hash'); e.code = 'ERR_SOURCE_MANIFEST'; throw e; }
  // finalChecksum 为 final 形态（D2-5 落位后可复算）；未提供时退回 assembled（测试/未映射场景）
  const fc = p.finalChecksum || {
    objects_sha256: a.objects_sha256,
    events_sha256: a.events_sha256,
    object_count: a.object_count,
    event_count: a.event_count,
  };
  const manifest = CM.buildCutoverManifest({
    migrationId: ledger0.migration_id,
    sourceSnapshotId: ledger0.source_snapshot_id,
    sourceManifestHash,
    stagingSha256: p.stagingSha256 || null,
    finalChecksum: fc,
    now: p.at,
  });
  const written = CM.writeCutoverManifestAtomic(p.dataDir, manifest);

  const c1 = B.advanceMigrationStage(ledger0, 'cutover_manifest_committed', {
    expectedVersion: p.expectedVersion ?? ledger0.expected_version,
    cutoverManifestId: written.digest,
    at: p.at,
  });
  const c2 = B.advanceMigrationStage(c1.objects[0], 'restart_required', {
    expectedVersion: c1.objects[0].expected_version,
    at: p.at,
  });
  const ledger = c2.objects[0];

  // 关键断言：restart_required 仍在维护门内，本会话业务写继续被拒（file 会话只能重启后由 D2-5 开启）
  const gate = Sess.assertBusinessWriteAllowed(ledger.current_stage);
  if (gate.allowed) throw new Error('内部错误：restart_required 不应允许业务写');

  return {
    idempotent: false,
    ledger,
    events: [c1.events[0], c2.events[0]],
    manifest,
    digest: written.digest,
    file: written.file,
    restart_required: true,
    file_writable_in_this_session: false,
  };
}

module.exports = { prepareVerification, commitCutover };
