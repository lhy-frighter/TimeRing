import { describe, it, expect } from 'vitest';
import {
  createMigrationLedger,
  advanceMigrationStage,
  failMigrationStage,
  classifyTransition,
  canTransition,
  canRetryTo,
  isTerminalMigrationStage,
  nextMigrationStages,
  MIGRATION_MAIN_STAGES,
  MIGRATION_TERMINAL_STAGES,
  CUTOVER_COMMITTED_STAGE,
} from '../schema/domain-migration';
import { isStorageError } from '../storage/errors';
import { isGovernanceRecordType } from '../schema/domains';
import type { AnyObject } from '../schema/objects';

type Ledger = Extract<AnyObject, { type: 'migration_ledger' }>;
const init = (): Ledger => createMigrationLedger().objects[0] as Ledger;
const pick = (r: { objects: AnyObject[] }): Ledger => r.objects[0] as Ledger;

/** 沿主链把台账推进到指定阶段（相邻前进，自动带 expected_version） */
function walkTo(start: Ledger, target: string): Ledger {
  let ledger: Ledger = start;
  const startIdx = MIGRATION_MAIN_STAGES.indexOf(ledger.current_stage as never);
  const targetIdx = MIGRATION_MAIN_STAGES.indexOf(target as never);
  for (let i = startIdx + 1; i <= targetIdx; i++) {
    ledger = pick(advanceMigrationStage(ledger, MIGRATION_MAIN_STAGES[i], { expectedVersion: ledger.expected_version }));
  }
  return ledger;
}

describe('MigrationLedger 状态机（D2-1）', () => {
  it('初始台账：not_started、版本 1、属治理域、终态 false', () => {
    const { objects, events } = createMigrationLedger();
    const l = objects[0] as Ledger;
    expect(l.type).toBe('migration_ledger');
    expect(l.current_stage).toBe('not_started');
    expect(l.expected_version).toBe(1);
    expect(l.terminal).toBe(false);
    expect(isGovernanceRecordType(l.type)).toBe(true);
    expect(l.stage_history).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe('created');
    expect(events[0].payload).not.toHaveProperty('error');
  });

  it('主链可一路相邻推进到 completed，每步版本 +1、事件有序', () => {
    let l = init();
    let version = 1;
    for (let i = 1; i < MIGRATION_MAIN_STAGES.length; i++) {
      const r = advanceMigrationStage(l, MIGRATION_MAIN_STAGES[i], { expectedVersion: version });
      l = pick(r);
      version += 1;
      expect(l.expected_version).toBe(version);
      expect(r.events[0].payload.from).toBe(MIGRATION_MAIN_STAGES[i - 1]);
      expect(r.events[0].payload.to).toBe(MIGRATION_MAIN_STAGES[i]);
    }
    expect(l.current_stage).toBe('completed');
    expect(l.terminal).toBe(true);
    expect(l.completed_at).toBeTruthy();
    expect(l.stage_history).toHaveLength(MIGRATION_MAIN_STAGES.length);
  });

  it('禁止跨阶段跳跃（not_started 不能直接到 source_frozen）', () => {
    const l = init();
    try {
      advanceMigrationStage(l, 'source_frozen', { expectedVersion: 1 });
      throw new Error('应抛错');
    } catch (e) {
      expect(isStorageError(e)).toBe(true);
      expect((e as { code: string }).code).toBe('ERR_INVALID_STATE');
    }
  });

  it('expected_version 不符 → ERR_VERSION_CONFLICT，且状态不变', () => {
    const l = init();
    expect(() => advanceMigrationStage(l, 'previewed', { expectedVersion: 99 })).toThrow();
    expect(l.current_stage).toBe('not_started');
    expect(l.expected_version).toBe(1);
  });

  it('非终态可失败：记录稳定错误码+脱敏摘要，可 retry 回失败前阶段并累计 retries', () => {
    const at = walkTo(init(), 'staging_ready');
    const v = at.expected_version;
    const f = pick(failMigrationStage(at, {
      expectedVersion: v, code: 'ERR_BACKUP_UNREADABLE', step: 'backup_verify',
      sanitizedSummary: '备份回读校验不一致（已脱敏，无路径）',
    }));
    expect(f.current_stage).toBe('failed');
    expect(f.error?.code).toBe('ERR_BACKUP_UNREADABLE');
    expect(f.error?.resume_to).toBe('staging_ready');
    expect(f.expected_version).toBe(v + 1);
    // retry 回 staging_ready
    const r = pick(advanceMigrationStage(f, 'staging_ready', { expectedVersion: f.expected_version }));
    expect(r.current_stage).toBe('staging_ready');
    expect(r.retries).toBe(1);
    expect(r.error).toBeNull();
  });

  it('failed 只能回失败前阶段，不能借 retry 跳到后面任意主链段', () => {
    const at = walkTo(init(), 'staging_ready');
    const failed = pick(failMigrationStage(at, {
      expectedVersion: at.expected_version, code: 'ERR_X', step: 's', sanitizedSummary: 'x',
    }));
    expect(failed.current_stage).toBe('failed');
    expect(canRetryTo(failed, 'staging_ready')).toBe(true);
    expect(canRetryTo(failed, 'verification_passed')).toBe(false);
    expect(classifyTransition('failed', 'staging_ready')).toBe('retry');
    expect(() => advanceMigrationStage(failed, 'verification_passed', {
      expectedVersion: failed.expected_version,
    })).toThrow(/失败前阶段/);
  });

  it('cutover 前回退记 pre_cutover，cutover 后回退记 post_cutover_compensation', () => {
    const pre = walkTo(init(), 'source_frozen');
    const rb1 = pick(advanceMigrationStage(pre, 'rollback_required', { expectedVersion: pre.expected_version }));
    expect(rb1.stage_history.at(-1)?.rollback_kind).toBe('pre_cutover');
    const fin1 = pick(advanceMigrationStage(rb1, 'rolled_back', { expectedVersion: rb1.expected_version }));
    expect(fin1.terminal).toBe(true);
    expect(fin1.rolled_back_at).toBeTruthy();

    const post = walkTo(init(), CUTOVER_COMMITTED_STAGE);
    const rb2 = pick(advanceMigrationStage(post, 'rollback_required', { expectedVersion: post.expected_version }));
    expect(rb2.stage_history.at(-1)?.rollback_kind).toBe('post_cutover_compensation');
  });

  it('终态 completed / rolled_back 不可再转移', () => {
    for (const term of MIGRATION_TERMINAL_STAGES) {
      expect(isTerminalMigrationStage(term)).toBe(true);
    }
    const done = walkTo(init(), 'completed');
    expect(() => advanceMigrationStage(done, 'legacy_retention', { expectedVersion: done.expected_version })).toThrow();
    expect(() => failMigrationStage(done, {
      expectedVersion: done.expected_version, code: 'ERR_X', step: 's', sanitizedSummary: 'x',
    })).toThrow();
  });

  it('失败错误摘要超长被截断到 200，错误码必须稳定形式', () => {
    const l = init();
    const f = pick(failMigrationStage(l, {
      expectedVersion: 1, code: 'ERR_WRITE_FAILED', step: 'snapshot', sanitizedSummary: 'x'.repeat(500),
    }));
    expect(f.error?.sanitized_summary.length).toBe(200);
    expect(() => failMigrationStage(init(), {
      expectedVersion: 1, code: 'bad-code', step: 's', sanitizedSummary: 'x',
    })).toThrow();
  });

  it('失败事件只带稳定码与步骤，不带脱敏摘要正文', () => {
    const at = walkTo(init(), 'source_frozen');
    const r = failMigrationStage(at, {
      expectedVersion: at.expected_version, code: 'ERR_X', step: 's', sanitizedSummary: '秘密摘要 SECRETNOTE',
    });
    expect(r.events[0].payload).toEqual(expect.objectContaining({
      to: 'failed', error_code: 'ERR_X', error_step: 's',
    }));
    expect(JSON.stringify(r.events)).not.toContain('SECRETNOTE');
  });

  it('推进时可绑定 snapshot/manifest/backup/counts 引用（不含正文）', () => {
    const l = walkTo(init(), 'source_frozen');
    const r = pick(advanceMigrationStage(l, 'snapshot_received', {
      expectedVersion: l.expected_version,
      sourceSnapshotId: 'snap-1', sourceManifestHash: 'a'.repeat(64),
      counts: { objects: 12, events: 30 },
    }));
    expect(r.source_snapshot_id).toBe('snap-1');
    expect(r.counts).toEqual({ objects: 12, events: 30 });
  });

  it('nextMigrationStages 严格：not_started 只能 previewed/failed/rollback_required', () => {
    const n = nextMigrationStages('not_started');
    expect(n).toContain('previewed');
    expect(n).toContain('failed');
    expect(n).toContain('rollback_required');
    expect(n).not.toContain('completed');
    expect(n).not.toContain('source_frozen');
    expect(canTransition('completed', 'failed')).toBe(false);
  });
});
