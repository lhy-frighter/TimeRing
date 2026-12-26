'use strict';
/**
 * legacy 只读保留 + cutover 后补偿回滚（M3·D2-5，D2 v0.2 §6/§9）。
 *
 *  - 切换后 legacy localStorage 不立即删除：进入只读保留期，等真实自用与恢复演练后由用户在 D3b 后确认清理；
 *  - cutover 之前回滚 = pre_cutover（直接回 legacy，无新数据分叉）；
 *  - cutover 之后回滚 = post_cutover_compensation：若已产生新 file 数据，禁止"一键无损降级"回 legacy，
 *    必须先导出分叉新数据、再用加密备份恢复，方案显式化。
 */
const B = require('../../vendor/kernel-main.cjs');

const MAIN = B.MIGRATION_MAIN_STAGES;
const CUTOVER_IDX = MAIN.indexOf(B.CUTOVER_COMMITTED_STAGE);

function rollbackKind(stage) {
  if (stage === 'rolled_back' || stage === 'completed') return 'terminal';
  const idx = MAIN.indexOf(stage);
  if (idx < 0) return 'unknown';
  return idx >= CUTOVER_IDX ? 'post_cutover_compensation' : 'pre_cutover';
}

/** 进入 rollback_required（状态机严格转移；pre/post 由当前阶段自动标注 rollback_kind） */
function beginRollback(ledger, opts) {
  const kind = rollbackKind(ledger.current_stage);
  if (kind === 'terminal' || kind === 'unknown') {
    const e = new Error(`当前阶段 ${ledger.current_stage} 不可回滚`); e.code = 'ERR_INVALID_STATE'; throw e;
  }
  return B.advanceMigrationStage(ledger, 'rollback_required', {
    expectedVersion: (opts && opts.expectedVersion) ?? ledger.expected_version,
    at: opts && opts.at,
  });
}

/** 完成回滚到 rolled_back（终态） */
function finishRollback(ledger, opts) {
  return B.advanceMigrationStage(ledger, 'rolled_back', {
    expectedVersion: (opts && opts.expectedVersion) ?? ledger.expected_version,
    at: opts && opts.at,
  });
}

/**
 * cutover 后补偿方案。输入：
 *  cutoverGeneration：切换时 file generation（=0，迁移基线）
 *  currentGeneration：当前 file generation
 *  hasNewFileData：是否已有切换后新写入
 *  divergedExported：分叉新数据是否已导出
 *  backupId：用于恢复的加密备份 id
 */
function buildPostCutoverCompensation(p) {
  if (rollbackKind(p.stage) !== 'post_cutover_compensation') {
    const e = new Error('仅 cutover 之后使用补偿回滚方案'); e.code = 'ERR_INVALID_STATE'; throw e;
  }
  const diverged = p.hasNewFileData === true || (Number.isInteger(p.currentGeneration) && p.currentGeneration > (p.cutoverGeneration ?? 0));
  if (diverged && !p.divergedExported) {
    const e = new Error('cutover 后已有新 file 数据，禁止静默切回 legacy；必须先导出分叉数据');
    e.code = 'ERR_DIVERGED_REQUIRES_EXPORT'; throw e;
  }
  return {
    kind: 'post_cutover_compensation',
    diverged,
    forbidden: ['silent_switch_to_legacy', 'claim_lossless_downgrade'],
    steps: diverged ? [
      'export_new_file_data',      // 先导出切换后新数据，交用户人工决策
      'restore_encrypted_backup',  // 用 D2-3 加密备份恢复到切换点
      'verify_restored_checksum',
      'advance_to_rolled_back',
    ] : [
      'restore_encrypted_backup',
      'verify_restored_checksum',
      'advance_to_rolled_back',
    ],
    backup_id: p.backupId || null,
    note: 'legacy 处于只读保留期，可对照；恢复后新会话重新三证验证',
  };
}

/**
 * 生成 legacy 只读保留计划（不删除任何键）。
 * @param {string[]} retainedKeys 注册表中全部 legacy 键
 */
function buildLegacyRetentionPlan(retainedKeys, p) {
  return {
    schema: 'gp-legacy-retention-v1',
    migration_id: p.migrationId,
    entered_at: p.at || new Date().toISOString(),
    disposition: 'read_only_retain',
    cleanup_stage: 'after_d3b_user_confirmed',
    retained_keys: (retainedKeys || []).map((key) => ({
      key,
      writable: false,
      cleanup_requires_user_confirmation: true,
    })),
    note: '切换后 legacy 仅作只读恢复对照，不自动删除、不继续写入；清理是独立破坏性操作',
  };
}

/** cutover_verified → legacy_retention（同时绑定保留计划引用，不写正文） */
function enterLegacyRetention(ledger, opts) {
  return B.advanceMigrationStage(ledger, 'legacy_retention', {
    expectedVersion: (opts && opts.expectedVersion) ?? ledger.expected_version,
    at: opts && opts.at,
  });
}

module.exports = {
  rollbackKind,
  beginRollback,
  finishRollback,
  buildPostCutoverCompensation,
  buildLegacyRetentionPlan,
  enterLegacyRetention,
};
