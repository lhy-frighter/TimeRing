import { z } from 'zod';
import { createHash } from 'node:crypto';

/**
 * M6B-3 · Builder 运行记录契约（单一 owner：builder 模块）。
 *
 * 运行记录平面把一次 Builder 作业的全生命周期落成可审计的持久化事实：
 * - record_id 从运行事实（run_id / fixture / task / 基线 / 测试计划 / started_at）
 *   确定性派生——同一运行重放、重读得到同一个 id，绝不使用时钟或随机数；
 * - 状态覆盖中间态与终态：running / testing / cleaning_up 为中间态，
 *   cleanup_pending / completed / failed / cancelled 为终态——测试失败、
 *   清理失败也如实落盘，不丢失败现场；
 * - clock_source 恒为 builder-controller：记录里的每一个时间戳都来自控制器
 *   的单一受信时钟，杜绝多层各自看表导致 finish 早于 start；
 * - 本契约只定义数据形状、确定性 id 与只读投影；落盘与读取的唯一 owner 是
 *   builder 模块（electron/lib/builder/builder-run-records.cjs），UI/IPC 只能
 *   经 owner 的 record view 只读消费，不得各自拼装字段。
 *
 * Pi 只是适配器：本文件不出现任何供应商字段。
 */

export const BUILDER_RUN_RECORD_VERSION = 'gp-builder-run-record-v1';

/** 运行记录全生命周期状态（中间态 + 终态，与 BuilderReceipt 状态兼容）。 */
export const BUILDER_RUN_RECORD_STATUSES = [
  'running',
  'testing',
  'cleaning_up',
  'cleanup_pending',
  'completed',
  'failed',
  'cancelled',
] as const;
export type BuilderRunRecordStatus = (typeof BUILDER_RUN_RECORD_STATUSES)[number];

/** 中间态：只要作业还在推进，持久化平面就能看到这些阶段。 */
export const BUILDER_RUN_RECORD_INTERMEDIATE_STATUSES = [
  'running',
  'testing',
  'cleaning_up',
] as const;

/** 终态：cleanup_pending 也是终态（清理失败必须如实封存，不允许静默重试掩盖）。 */
export const BUILDER_RUN_RECORD_TERMINAL_STATUSES = [
  'cleanup_pending',
  'completed',
  'failed',
  'cancelled',
] as const;

/** 单一时钟事实：运行记录的时间戳只能由 Builder 控制器的受信时钟生成。 */
export const BUILDER_RUN_RECORD_CLOCK_SOURCE = 'builder-controller';

const isoSchema = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)), 'invalid iso datetime');
const runIdSchema = z
  .string()
  .min(8)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'run id must be lowercase kebab');
const commitShaSchema = z.string().regex(/^[0-9a-f]{40}$/, 'git commit sha required');

/** 派生 record_id 的运行事实（全部来自作业与启动时刻，不含任何时钟读数）。 */
export const BuilderRunRecordIdentitySchema = z
  .object({
    run_id: runIdSchema,
    fixture_id: z.string().min(1).max(80),
    task_id: z.string().min(1).max(80),
    source_snapshot_commit: commitShaSchema,
    test_plan_id: z.string().min(1).max(80),
    started_at: isoSchema,
  })
  .strict();
export type BuilderRunRecordIdentity = z.infer<typeof BuilderRunRecordIdentitySchema>;

export const BuilderRunRecordSchema = z
  .object({
    version: z.literal(BUILDER_RUN_RECORD_VERSION),
    record_id: z.string().regex(/^brr-[0-9a-f]{32}$/, 'builder run record id required'),
    run_id: runIdSchema,
    status: z.enum(BUILDER_RUN_RECORD_STATUSES),
    /** 同一 run 内单调递增的阶段序号（0=running 起）。 */
    sequence: z.number().int().min(0),
    fixture_id: z.string().min(1).max(80),
    task_id: z.string().min(1).max(80),
    source_snapshot_commit: commitShaSchema,
    test_plan_id: z.string().min(1).max(80),
    clock_source: z.literal(BUILDER_RUN_RECORD_CLOCK_SOURCE),
    started_at: isoSchema,
    updated_at: isoSchema,
    error_code: z.string().min(1).max(80).nullable(),
    cleanup_verified: z.boolean().nullable(),
  })
  .strict()
  .superRefine((record, ctx) => {
    // ① record_id 必须绑定运行事实：对（run_id/fixture/task/基线/测试计划/started_at）
    //    重新派生并与携带的 record_id 比对——冒用他人 id 或事后改写事实即拒绝。
    let expectedId: string;
    try {
      expectedId = computeBuilderRunRecordId({
        run_id: record.run_id,
        fixture_id: record.fixture_id,
        task_id: record.task_id,
        source_snapshot_commit: record.source_snapshot_commit,
        test_plan_id: record.test_plan_id,
        started_at: record.started_at,
      });
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['record_id'], message: 'record identity invalid' });
      return;
    }
    if (record.record_id !== expectedId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['record_id'], message: 'record_id does not match run facts' });
    }
    // ② 单一时钟事实：updated_at 不得早于 started_at（杜绝 finish 早于 start）。
    if (Date.parse(record.updated_at) < Date.parse(record.started_at)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['updated_at'], message: 'updated_at before started_at' });
    }
    // ③ 中间态不得预支终态事实；终态必须携带与状态一致的稳定事实。
    if ((BUILDER_RUN_RECORD_INTERMEDIATE_STATUSES as readonly string[]).includes(record.status)) {
      if (record.error_code !== null || record.cleanup_verified !== null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'intermediate stage must not carry terminal facts' });
      }
      return;
    }
    if (record.status === 'completed') {
      if (record.error_code !== null || record.cleanup_verified !== true) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'completed requires verified cleanup and no error code' });
      }
    } else if (record.status === 'cleanup_pending') {
      if (record.error_code !== 'ERR_BUILDER_CLEANUP_FAILED' || record.cleanup_verified !== false) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'cleanup_pending must carry cleanup failure facts' });
      }
    } else if (record.status === 'failed') {
      if (record.error_code === null || record.cleanup_verified !== true) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'failed requires a stable error code and verified cleanup' });
      }
    } else if (record.status === 'cancelled') {
      if (record.error_code !== 'ERR_BUILDER_CANCELLED' || record.cleanup_verified !== true) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'cancelled requires ERR_BUILDER_CANCELLED and verified cleanup' });
      }
    }
  });
export type BuilderRunRecord = z.infer<typeof BuilderRunRecordSchema>;

/** record view：owner 导出的唯一合法读法（字段全集 = 记录全集，冻结投影）。 */
export type BuilderRunRecordView = Readonly<BuilderRunRecord>;

/** 规范化 JSON：键递归排序、数组保序、剔除 undefined——id 派生的唯一输入形态。 */
export function canonicalBuilderRunRecordJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalBuilderRunRecordJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, val]) => `${JSON.stringify(key)}:${canonicalBuilderRunRecordJson(val)}`)
    .join(',')}}`;
}

/**
 * 从运行事实确定性派生 record_id。
 *
 * 同一运行（相同 run_id + 基线 + 测试计划 + started_at）无论重放、重读多少次，
 * 得到的 id 都相同；不同运行事实必然不同 id。派生绝不读取时钟或随机源。
 */
export function computeBuilderRunRecordId(identity: BuilderRunRecordIdentity): string {
  const parsed = BuilderRunRecordIdentitySchema.parse(identity);
  const hex = createHash('sha256')
    .update(canonicalBuilderRunRecordJson(parsed))
    .digest('hex');
  return `brr-${hex.slice(0, 32)}`;
}

/** 构造一条运行记录：Schema 校验失败即抛错，绝不落半合法记录。 */
export function buildBuilderRunRecord(input: {
  record_id: string;
  run_id: string;
  status: BuilderRunRecordStatus;
  sequence: number;
  fixture_id: string;
  task_id: string;
  source_snapshot_commit: string;
  test_plan_id: string;
  started_at: string;
  updated_at: string;
  error_code?: string | null;
  cleanup_verified?: boolean | null;
}): BuilderRunRecord {
  const record = BuilderRunRecordSchema.parse({
    version: BUILDER_RUN_RECORD_VERSION,
    record_id: input.record_id,
    run_id: input.run_id,
    status: input.status,
    sequence: input.sequence,
    fixture_id: input.fixture_id,
    task_id: input.task_id,
    source_snapshot_commit: input.source_snapshot_commit,
    test_plan_id: input.test_plan_id,
    clock_source: BUILDER_RUN_RECORD_CLOCK_SOURCE,
    started_at: input.started_at,
    updated_at: input.updated_at,
    error_code: input.error_code === undefined ? null : input.error_code,
    cleanup_verified: input.cleanup_verified === undefined ? null : input.cleanup_verified,
  });
  return Object.freeze(record);
}

/** 严格解析（owner 读回盘上记录时使用）：不合法即抛错。 */
export function parseBuilderRunRecord(input: unknown): BuilderRunRecord {
  return BuilderRunRecordSchema.parse(input);
}

/**
 * 唯一的 record view 投影：UI/IPC 消费运行记录只能拿到这个冻结视图。
 * 投影逻辑单点维护——任何新增对外字段都必须改这里，而不是在消费方拼装。
 */
export function projectBuilderRunRecordView(record: BuilderRunRecord): BuilderRunRecordView {
  const parsed = BuilderRunRecordSchema.parse(record);
  return Object.freeze({
    version: parsed.version,
    record_id: parsed.record_id,
    run_id: parsed.run_id,
    status: parsed.status,
    sequence: parsed.sequence,
    fixture_id: parsed.fixture_id,
    task_id: parsed.task_id,
    source_snapshot_commit: parsed.source_snapshot_commit,
    test_plan_id: parsed.test_plan_id,
    clock_source: parsed.clock_source,
    started_at: parsed.started_at,
    updated_at: parsed.updated_at,
    error_code: parsed.error_code,
    cleanup_verified: parsed.cleanup_verified,
  });
}
