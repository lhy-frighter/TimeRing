'use strict';
/**
 * 受控重启后的新会话引导（M3·D2-5，D2 v0.2 §3）。
 *
 * 只有这里能把会话冻结为 file：
 *  读 CutoverManifest（主进程独占、启动最早期可读）
 *  → 读 MigrationLedger 与 staging assembled
 *  → verifyCutoverTriple 三证一致
 *  → restart_required：materializeFinal 落位并回读校验，台账推进 cutover_verified
 *  → cutover_verified/legacy_retention/completed：校验磁盘 final 一致，幂等再启
 * 任一不符 → {status:'recovery'}，绝不猜用哪个数据源，绝不开放 file 写。
 */
const CM = require('./cutover-manifest.cjs');
const FC = require('./finalize-cutover.cjs');
const B = require('../../vendor/kernel-main.cjs');

const POST_CUTOVER_STAGES = new Set(['restart_required', 'cutover_verified', 'legacy_retention', 'completed']);

/**
 * @param {object} p
 *  dataDir：cutover manifest 所在目录
 *  finalDir：JsonFileStorage 正式数据目录
 *  stagingStore：已构造的 StagingStore（同 migration_id）
 *  ledger：migration_ledger 对象（由主进程从权威存储读出）
 */
function bootstrapAfterRestart(p) {
  const manifestRead = CM.readCutoverManifest(p.dataDir);
  if (!manifestRead.ok) {
    return { status: 'no_manifest', reason: manifestRead.reason }; // 未发生 cutover，调用方维持 legacy
  }
  const manifest = manifestRead.manifest;
  const ledger = p.ledger;
  if (!ledger || ledger.type !== 'migration_ledger') {
    return { status: 'recovery', mismatches: ['ledger_missing'] };
  }
  if (ledger.migration_id !== manifest.migration_id) {
    return { status: 'recovery', mismatches: ['migration_id'] };
  }
  if (!POST_CUTOVER_STAGES.has(ledger.current_stage)) {
    return { status: 'recovery', mismatches: ['ledger_stage:' + ledger.current_stage] };
  }

  const assembled = p.stagingStore.loadAssembled();
  if (!assembled || assembled.migration_id !== manifest.migration_id) {
    return { status: 'recovery', mismatches: ['staging_missing_or_mismatch'] };
  }
  // 凭证 final_checksum 是 final 形态（事件经确定性映射）；三证比较时 staging 侧也换算到 final 形态
  const liveForFinal = p.stagingStore.loadLiveEventsForFinal();
  const archiveForFinal = p.stagingStore.loadArchiveForFinal();
  const finalChecksum = FC.computeFinalChecksums(
    p.stagingStore.loadObjectsForFinal(),
    liveForFinal,
    manifest.migration_id,
  );
  // D3a-3-3A：A 类三层 shadow 期望文本哈希（正文来自 archive）；存在阻断项直接 recovery，绝不猜用
  let shadowHashes;
  try {
    const sh = FC.buildCutoverShadow(liveForFinal, archiveForFinal, manifest.migration_id);
    shadowHashes = FC.shadowTextHashes(FC.shadowTexts(sh));
  } catch (e) {
    return { status: 'recovery', mismatches: ['shadow_blocked:' + (e.code || e.message)] };
  }
  const stagingView = {
    objects_sha256: finalChecksum.objects_sha256,
    events_sha256: finalChecksum.events_sha256,
    object_count: assembled.object_count,
    event_count: assembled.event_count,
  };
  const triple = CM.verifyCutoverTriple(manifest, ledger, stagingView);
  if (!triple.ok) return { status: 'recovery', mismatches: triple.mismatches };

  if (ledger.current_stage === 'restart_required') {
    // 崩溃恢复：半成品收敛/清理（传入期望 migration_id；state 非法/伪 committed 时 recoverFinalize 抛错 → recovery，不猜源）
    let rec;
    try {
      rec = FC.recoverFinalize(p.finalDir, manifest.migration_id);
    } catch (e) {
      return { status: 'recovery', mismatches: ['finalize_state_invalid:' + (e.code || e.message)] };
    }
    const objects = p.stagingStore.loadObjectsForFinal();
    let materialized;
    if (rec.phase === 'committed') {
      const v = FC.verifyFinal(p.finalDir, manifest.final_checksum, shadowHashes);
      if (!v.ok) return { status: 'recovery', mismatches: v.mismatches };
      materialized = { idempotent: true };
    } else if (rec.phase === 'none' || rec.phase === 'incomplete_cleared') {
      // 只有「无 state（全新）」或「形状合法的 prepared 半成品已被安全清理」才允许重新落位；
      // unreadable（截断/损坏 JSON，recoverFinalize 刻意未触碰）绝不能自动 materialize 覆盖现场
      try {
        materialized = FC.materializeFinal(p.finalDir, objects, liveForFinal, assembled, {
          migrationId: manifest.migration_id, archive: archiveForFinal, at: p.at,
        });
      } catch (e) {
        return { status: 'recovery', mismatches: ['materialize_failed:' + (e.code || e.message)] };
      }
      // 落位后必须与凭证 final_checksum + 三层 shadow 一致
      const v = FC.verifyFinal(p.finalDir, manifest.final_checksum, shadowHashes);
      if (!v.ok) return { status: 'recovery', mismatches: v.mismatches };
    } else {
      // unreadable 等不可安全收敛状态：recovery，保持 state 原样、不新建/覆盖六文件
      return { status: 'recovery', mismatches: ['finalize_state_unreadable:' + (rec.code || rec.phase)] };
    }
    const cmd = B.advanceMigrationStage(ledger, 'cutover_verified', {
      expectedVersion: p.expectedVersion ?? ledger.expected_version, at: p.at,
    });
    return {
      status: 'file_session',
      advanced: ['cutover_verified'],
      ledger: cmd.objects[0],
      event: cmd.events[0],
      manifest,
      materialized,
    };
  }

  // 已 cutover_verified 及以后：校验磁盘 final 与凭证 + 三层 shadow 一致（幂等再启）
  const v = FC.verifyFinal(p.finalDir, manifest.final_checksum, shadowHashes);
  if (!v.ok) return { status: 'recovery', mismatches: v.mismatches };
  return { status: 'file_session', advanced: [], ledger, manifest };
}

module.exports = { bootstrapAfterRestart, POST_CUTOVER_STAGES };
