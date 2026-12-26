/**
 * 迁移台账领域模块（M3·D2-1）。
 *
 * MigrationLedger 是 **GovernanceRecord（治理域）**：记录一次 legacy→file 迁移的权威状态，
 * 不进成长投影/工作空间列表，导出独立 governance_records 分区。
 *
 * 本模块只负责**严格状态机与纯构造**（不触文件、不触 localStorage、不起 Electron）：
 *  - 主链 14 段单向相邻推进（v0.2 §5）；
 *  - 任何非终态可 → failed；failed 可重试回上一主链段或 → rollback_required；
 *  - 任何非终态可 → rollback_required（cutover 之后记为补偿式回退，不改写历史）；
 *  - completed / rolled_back 为终态，终态不可再转移；
 *  - 每次转移必须带 expected_version（乐观锁），ledger.expected_version 每步 +1。
 *
 * 错误只存稳定 code + step + 脱敏摘要（≤200 字），文件路径/正文/校验失败原值不进 ledger
 * （进入本地受保护诊断区，由 D2-2/D2-4 处理）。
 */
import { z } from 'zod';
import { AnyObjectSchema, type AnyObject } from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import { StorageError } from '../storage/errors';

export interface BuiltMigrationCommand {
  objects: AnyObject[];
  events: LedgerEvent[];
}

/** 迁移策略版本（状态机/台账结构变化时升版；历史台账固定在创建时版本） */
export const MIGRATION_POLICY_VERSION = 'gp-migration-v1';

/**
 * 主链状态（严格有序，只允许相邻前进）。
 * 与 docs/M3-D2-MIGRATION-DESIGN.md v0.2 §5 对齐：
 * not_started 初始；previewed 可变预检估算；awaiting_confirmation 等用户确认；
 * maintenance_entered 进入维护态；source_frozen 冻结 legacy 并出最终快照（同一 snapshot/manifest）；
 * snapshot_received 分块传输完成；backup_verified 加密备份+恢复演练通过；
 * staging_ready；verification_passed；cutover_manifest_committed 原子写切换凭证；
 * restart_required 当前会话只保持维护态、等待受控重启；cutover_verified 新会话三证一致；
 * legacy_retention 旧库只读保留；completed 终态。
 */
export const MIGRATION_MAIN_STAGES = [
  'not_started',
  'previewed',
  'awaiting_confirmation',
  'maintenance_entered',
  'source_frozen',
  'snapshot_received',
  'backup_verified',
  'staging_ready',
  'verification_passed',
  'cutover_manifest_committed',
  'restart_required',
  'cutover_verified',
  'legacy_retention',
  'completed',
] as const;
export type MigrationMainStage = (typeof MIGRATION_MAIN_STAGES)[number];

/** 异常状态 */
export const MIGRATION_EXCEPTION_STAGES = ['failed', 'rollback_required', 'rolled_back'] as const;
export type MigrationExceptionStage = (typeof MIGRATION_EXCEPTION_STAGES)[number];

export const MigrationStageEnum = z.enum(
  [...MIGRATION_MAIN_STAGES, ...MIGRATION_EXCEPTION_STAGES] as unknown as [string, ...string[]],
);
export type MigrationStage = z.infer<typeof MigrationStageEnum>;

/** 终态：completed（成功收口）、rolled_back（回退收口），均不可再转移 */
export const MIGRATION_TERMINAL_STAGES = ['completed', 'rolled_back'] as const;
const TERMINAL = new Set<string>(MIGRATION_TERMINAL_STAGES);
/** cutover 凭证提交点：其后回退属于补偿式新事务，而非原地撤销 */
export const CUTOVER_COMMITTED_STAGE = 'cutover_manifest_committed';

const MAIN_INDEX = new Map<string, number>(MIGRATION_MAIN_STAGES.map((s, i) => [s, i]));

export function isMigrationStage(s: unknown): s is MigrationStage {
  return typeof s === 'string' && (MAIN_INDEX.has(s) || TERMINAL.has(s) || s === 'failed' || s === 'rollback_required');
}
export function isTerminalMigrationStage(stage: string): boolean { return TERMINAL.has(stage); }

/**
 * 严格转移表。返回允许原因或 null（null=非法）。
 *  - forward：主链相邻前进；
 *  - fail：非终态 → failed；
 *  - retry：failed → 上一主链段（由调用方指定 target，且必须紧邻失败前阶段）；
 *  - rollback：非终态 → rollback_required；rollback_required → rolled_back。
 */
export type MigrationTransitionKind = 'forward' | 'fail' | 'retry' | 'rollback' | 'finish-rollback';
export function classifyTransition(from: string, to: string): MigrationTransitionKind | null {
  if (from === to) return null;
  if (TERMINAL.has(from)) return null;
  // 主链相邻前进
  if (MAIN_INDEX.has(from) && MAIN_INDEX.has(to) && MAIN_INDEX.get(to)! === MAIN_INDEX.get(from)! + 1) {
    return 'forward';
  }
  if (MAIN_INDEX.has(from) && to === 'failed') return 'fail';
  if (from === 'failed' && MAIN_INDEX.has(to)) return 'retry';
  if (from !== 'rolled_back' && to === 'rollback_required' && from !== 'rollback_required') return 'rollback';
  if (from === 'rollback_required' && to === 'rolled_back') return 'finish-rollback';
  return null;
}
export function canTransition(from: string, to: string): boolean { return classifyTransition(from, to) !== null; }

/**
 * failed → 主链段只允许回到失败前记录的 resume_to（通常是当前步骤起点），
 * 不能借 retry 跳到任意阶段（防止绕过中间步骤）。ledger 无 resume_to 时只允许回上一主链段。
 */
export function canRetryTo(ledger: { current_stage: string; error?: { resume_to: string | null } | null }, target: string): boolean {
  if (ledger.current_stage !== 'failed') return false;
  if (classifyTransition('failed', target) !== 'retry') return false;
  const resume = ledger.error?.resume_to;
  if (resume) return target === resume;
  return MAIN_INDEX.has(target);
}

/** 从某状态可合法到达的下一状态集合（测试/文档用） */
export function nextMigrationStages(from: string, previousMainStage?: string): string[] {
  const out: string[] = [];
  const candidates = [...MIGRATION_MAIN_STAGES, ...MIGRATION_EXCEPTION_STAGES];
  for (const to of candidates) {
    if (classifyTransition(from, to) !== null) out.push(to);
  }
  if (from === 'failed' && previousMainStage && !out.includes(previousMainStage)) out.push(previousMainStage);
  return [...new Set(out)].sort();
}

const MigrationErrorSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{2,60}$/, '错误码必须是稳定大写下划线形式'),
  step: z.string().min(1).max(80),
  sanitized_summary: z.string().max(200),
  occurred_at: z.string().datetime(),
  resume_to: z.string().nullable().default(null),
}).strict();
export type MigrationError = z.infer<typeof MigrationErrorSchema>;

const StageHistoryItemSchema = z.object({
  from: z.string(),
  to: z.string(),
  kind: z.enum(['forward', 'fail', 'retry', 'rollback', 'finish-rollback', 'init']),
  version: z.number().int().positive(),
  at: z.string().datetime(),
  rollback_kind: z.enum(['pre_cutover', 'post_cutover_compensation']).nullable().optional(),
}).strict();

const MigrationCountsSchema = z.object({
  objects: z.number().int().nonnegative().nullable(),
  events: z.number().int().nonnegative().nullable(),
  workspace: z.number().int().nonnegative().nullable(),
  governance: z.number().int().nonnegative().nullable(),
}).partial().nullable().optional();

/** 创建初始台账（current_stage=not_started, expected_version=1） */
export function createMigrationLedger(nowIso?: string): BuiltMigrationCommand {
  const now = nowIso ?? new Date().toISOString();
  const id = crypto.randomUUID();
  const record = {
    id,
    created_at: now,
    updated_at: now,
    source: 'system' as const,
    confidence: null,
    tags: [] as string[],
    type: 'migration_ledger' as const,
    status: 'active' as const,
    migration_id: id,
    policy_version: MIGRATION_POLICY_VERSION,
    current_stage: 'not_started' as const,
    expected_version: 1,
    stage_history: [{ from: '', to: 'not_started', kind: 'init' as const, version: 1, at: now }],
    source_snapshot_id: null,
    source_manifest_hash: null,
    cutover_manifest_id: null,
    backup_refs: [] as string[],
    counts: null,
    error: null,
    retries: 0,
    started_at: now,
    completed_at: null,
    rolled_back_at: null,
    terminal: false,
  };
  const obj = AnyObjectSchema.parse(record);
  const ev = LedgerEventSchema.parse(
    createEvent('created', id, 'migration_ledger', 'system', 'system', {
      current_stage: 'not_started',
      policy_version: MIGRATION_POLICY_VERSION,
    }),
  );
  return { objects: [obj], events: [ev] };
}

interface AdvanceOpts {
  /** 乐观锁：必须等于 ledger.expected_version */
  expectedVersion: number;
  /** 转移时可绑定/更新的不可变引用（只进台账，不含正文） */
  sourceSnapshotId?: string | null;
  sourceManifestHash?: string | null;
  cutoverManifestId?: string | null;
  backupRefs?: string[];
  counts?: z.infer<typeof MigrationCountsSchema>;
  at?: string;
}

function asLedger(obj: AnyObject) {
  if (obj.type !== 'migration_ledger') {
    throw new StorageError('ERR_INVALID_STATE', '不是 migration_ledger 对象');
  }
  return obj;
}

function checkVersion(ledger: { expected_version: number }, expected: number) {
  if (!Number.isInteger(expected) || expected <= 0) {
    throw new StorageError('ERR_VERSION_CONFLICT', 'expectedVersion 必须是正整数');
  }
  if (ledger.expected_version !== expected) {
    throw new StorageError('ERR_VERSION_CONFLICT',
      `迁移台账版本冲突：期望 ${expected}，实际 ${ledger.expected_version}`);
  }
}

/**
 * 推进迁移状态（主链前进 / 回退）。严格校验转移合法性与乐观锁，返回新台账+事件，不改入参。
 */
export function advanceMigrationStage(current: AnyObject, target: string, opts: AdvanceOpts): BuiltMigrationCommand {
  const ledger = asLedger(current);
  checkVersion(ledger, opts.expectedVersion);
  const from = ledger.current_stage;
  const kind = classifyTransition(from, target);
  if (!kind) {
    throw new StorageError('ERR_INVALID_STATE', `非法迁移状态转移：${from} → ${target}`);
  }
  if (kind === 'retry' && !canRetryTo(ledger, target)) {
    throw new StorageError('ERR_INVALID_STATE',
      `failed 后只允许回到失败前阶段 ${ledger.error?.resume_to ?? '(上一主链段)'}，不能跳到 ${target}`);
  }
  if (isTerminalMigrationStage(from)) {
    throw new StorageError('ERR_INVALID_STATE', `迁移已终态（${from}），不可再转移`);
  }
  const now = opts.at ?? new Date().toISOString();
  const nextVersion = ledger.expected_version + 1;
  const historyItem: z.infer<typeof StageHistoryItemSchema> = {
    from, to: target, kind, version: nextVersion, at: now,
  };
  if (kind === 'rollback') {
    historyItem.rollback_kind =
      MAIN_INDEX.has(from) && MAIN_INDEX.get(from)! >= MAIN_INDEX.get(CUTOVER_COMMITTED_STAGE)!
        ? 'post_cutover_compensation' : 'pre_cutover';
  }
  const updated = {
    ...ledger,
    current_stage: target,
    expected_version: nextVersion,
    updated_at: now,
    stage_history: [...ledger.stage_history, StageHistoryItemSchema.parse(historyItem)],
    source_snapshot_id: opts.sourceSnapshotId !== undefined ? opts.sourceSnapshotId : ledger.source_snapshot_id,
    source_manifest_hash: opts.sourceManifestHash !== undefined ? opts.sourceManifestHash : ledger.source_manifest_hash,
    cutover_manifest_id: opts.cutoverManifestId !== undefined ? opts.cutoverManifestId : ledger.cutover_manifest_id,
    backup_refs: opts.backupRefs ?? ledger.backup_refs,
    counts: opts.counts !== undefined ? opts.counts : ledger.counts,
    retries: kind === 'retry' ? ledger.retries + 1 : ledger.retries,
    completed_at: target === 'completed' ? now : ledger.completed_at,
    rolled_back_at: target === 'rolled_back' ? now : ledger.rolled_back_at,
    terminal: isTerminalMigrationStage(target),
    // 前进/回退收口时清错误；进入 failed 由 failMigrationStage 写入
    error: target === 'failed' ? ledger.error : (kind === 'fail' ? ledger.error : null),
  };
  const obj = AnyObjectSchema.parse(updated);
  const ev = LedgerEventSchema.parse(
    createEvent('updated', ledger.id, 'migration_ledger', 'system', 'system', {
      from, to: target, kind, version: nextVersion,
      rollback_kind: historyItem.rollback_kind ?? null,
    }),
  );
  return { objects: [obj], events: [ev] };
}

export interface FailOpts {
  expectedVersion: number;
  code: string;
  step: string;
  /** 已脱敏摘要：不得含路径/正文/密钥/校验原值，≤200 字 */
  sanitizedSummary: string;
  /** 失败后允许重试回到的主链阶段（通常是当前步骤起点） */
  resumeTo?: string | null;
  at?: string;
}

/** 进入 failed：记录稳定错误（脱敏），不丢历史；可 retry 或 rollback。 */
export function failMigrationStage(current: AnyObject, opts: FailOpts): BuiltMigrationCommand {
  const ledger = asLedger(current);
  checkVersion(ledger, opts.expectedVersion);
  const from = ledger.current_stage;
  if (isTerminalMigrationStage(from)) {
    throw new StorageError('ERR_INVALID_STATE', `迁移已终态（${from}），不可标记失败`);
  }
  if (from === 'failed') {
    throw new StorageError('ERR_INVALID_STATE', '已处于 failed，重复失败无意义');
  }
  const now = opts.at ?? new Date().toISOString();
  const nextVersion = ledger.expected_version + 1;
  const err = MigrationErrorSchema.parse({
    code: opts.code,
    step: opts.step,
    sanitized_summary: String(opts.sanitizedSummary ?? '').slice(0, 200),
    occurred_at: now,
    resume_to: opts.resumeTo ?? (MAIN_INDEX.has(from) ? from : null),
  });
  const updated = {
    ...ledger,
    current_stage: 'failed' as const,
    expected_version: nextVersion,
    updated_at: now,
    stage_history: [...ledger.stage_history,
      StageHistoryItemSchema.parse({ from, to: 'failed', kind: 'fail', version: nextVersion, at: now })],
    error: err,
  };
  const obj = AnyObjectSchema.parse(updated);
  const ev = LedgerEventSchema.parse(
    createEvent('updated', ledger.id, 'migration_ledger', 'system', 'system', {
      from, to: 'failed', kind: 'fail', version: nextVersion,
      error_code: err.code, error_step: err.step,
    }),
  );
  return { objects: [obj], events: [ev] };
}
