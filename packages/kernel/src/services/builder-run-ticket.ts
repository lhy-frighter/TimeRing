import { z } from 'zod';
import { createHash } from 'node:crypto';
import {
  BUILDER_MAX_ALLOWED_PATHS,
  isSafeRelativePath,
  isControlPath,
} from './builder-contract';

/**
 * M6B-2 · Builder 运行票据契约（主进程私有、一次性）。
 *
 * 票据是真实 Agent Builder Worker 的唯一 spawn 授权：
 * - 绑定 run / job 承诺 / 基线 / 引擎文件承诺 / 工具白名单 / 有效期
 *   （issued_at/expires_at）；Schema 没有调用方绑定字段——本片只有宿主
 *   spawn 链这一个消费入口，票据不绑定（也不需要绑定）调用方；
 * - TTL 不超过 BUILDER_RUN_TICKET_MAX_TTL_MS（10 分钟）；
 * - 消费一次即失效；取消、超时、Worker 崩溃后不可重放（broker 侧 state 机）；
 * - renderer 不接触票据原文；本契约只定义数据形状与纯校验，状态机在宿主 broker。
 *
 * Pi 只是适配器：本文件不出现任何供应商字段。
 */

export const BUILDER_RUN_TICKET_VERSION = 'gp-builder-run-ticket-v1';

/** 票据 TTL 上限：10 分钟（严于作业 TTL 上限，Worker 生命周期更短）。 */
export const BUILDER_RUN_TICKET_MAX_TTL_MS = 10 * 60 * 1000;

/** Worker 工具白名单的元素与上限（Worker 只允许这三种交互）。 */
export const BUILDER_WORKER_TOOL_NAMES = [
  'read_file',
  'emit_builder_plan',
  'emit_builder_patch',
] as const;
export type BuilderWorkerToolName = (typeof BUILDER_WORKER_TOOL_NAMES)[number];
export const BUILDER_TICKET_MAX_TOOL_ALLOWLIST = BUILDER_WORKER_TOOL_NAMES.length;

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'sha256 hex required');
const commitShaSchema = z.string().regex(/^[0-9a-f]{40}$/, 'git commit sha required');
const isoSchema = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)), 'invalid iso datetime');
const runIdSchema = z
  .string()
  .min(8)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'run id must be lowercase kebab');
const safePathSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => isSafeRelativePath(value), 'unsafe relative path')
  .refine((value) => !isControlPath(value), 'control path forbidden');

export const BuilderRunTicketSchema = z
  .object({
    version: z.literal(BUILDER_RUN_TICKET_VERSION),
    ticket_id: z.string().uuid(),
    run_id: runIdSchema,
    /** job 承诺：run/fixture/task/baseline/paths/test plan 的规范化 JSON SHA-256。 */
    job_commitment: sha256HexSchema,
    source_snapshot_commit: commitShaSchema,
    allowed_paths: z.array(safePathSchema).min(1).max(BUILDER_MAX_ALLOWED_PATHS),
    test_plan_id: z.string().min(3).max(80),
    /** Worker 引擎文件承诺（入口 + 协议等 Worker 侧文件的组合 SHA-256）。 */
    worker_engine_commitment: sha256HexSchema,
    tool_allowlist: z
      .array(z.enum(BUILDER_WORKER_TOOL_NAMES))
      .min(0)
      .max(BUILDER_TICKET_MAX_TOOL_ALLOWLIST),
    issued_at: isoSchema,
    expires_at: isoSchema,
    consumed_at: isoSchema.nullable(),
  })
  .strict()
  .superRefine((ticket, ctx) => {
    const issuedMs = Date.parse(ticket.issued_at);
    const expiresMs = Date.parse(ticket.expires_at);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ticket window not parseable' });
      return;
    }
    if (issuedMs >= expiresMs) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ticket issued_at must be before expires_at' });
      return;
    }
    if (expiresMs - issuedMs > BUILDER_RUN_TICKET_MAX_TTL_MS) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ticket ttl exceeds BUILDER_RUN_TICKET_MAX_TTL_MS' });
    }
  });

export type BuilderRunTicket = z.infer<typeof BuilderRunTicketSchema>;

/** 票据状态机（broker 持有；纯函数校验据此判定）。 */
export type BuilderRunTicketState = 'active' | 'consumed' | 'voided';

/** Worker 引擎文件（相对路径 + SHA-256）——承诺计算的输入。 */
export interface BuilderWorkerEngineFile {
  path: string;
  sha256: string;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * 计算作业承诺：绑定 run/fixture/task/基线/白名单路径/测试计划。
 * 键序规范化的 JSON SHA-256——作业任何一项被替换都会得到不同承诺。
 */
export function computeBuilderJobCommitment(job: {
  run_id: string;
  fixture_id: string;
  task_id: string;
  source_snapshot_commit: string;
  allowed_paths: string[];
  test_plan_id: string;
}): string {
  return createHash('sha256')
    .update(canonicalJson({
      run_id: job.run_id,
      fixture_id: job.fixture_id,
      task_id: job.task_id,
      source_snapshot_commit: job.source_snapshot_commit,
      allowed_paths: [...job.allowed_paths].sort(),
      test_plan_id: job.test_plan_id,
    }))
    .digest('hex');
}

/**
 * 计算 Worker 引擎文件承诺：按相对路径排序后逐文件「path:sha256」拼接再散列。
 * 任何一个 Worker 侧文件被替换都会得到不同承诺（引擎漂移 → 零 spawn）。
 */
export function computeWorkerEngineCommitment(files: BuilderWorkerEngineFile[]): string {
  const normalized = [...files]
    .map((file) => ({ path: String(file.path), sha256: String(file.sha256) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return createHash('sha256')
    .update(canonicalJson(normalized))
    .digest('hex');
}

/** 消费票据的证明（宿主在 spawn 前提交；字段为冻结快照，只读）。 */
export interface BuilderTicketConsumptionProof {
  run_id: string;
  job_commitment: string;
  source_snapshot_commit: string;
  worker_engine_commitment: string;
  allowed_paths: readonly string[];
  tool_allowlist: readonly string[];
}

export type BuilderTicketRejectionCode =
  | 'ERR_BUILDER_TICKET_VOIDED'
  | 'ERR_BUILDER_TICKET_ALREADY_CONSUMED'
  | 'ERR_BUILDER_TICKET_EXPIRED'
  | 'ERR_BUILDER_TICKET_RUN_MISMATCH'
  | 'ERR_BUILDER_TICKET_JOB_MISMATCH'
  | 'ERR_BUILDER_TICKET_BASELINE_MISMATCH'
  | 'ERR_BUILDER_TICKET_ENGINE_MISMATCH';

export interface BuilderTicketValidationOk {
  ok: true;
}
export interface BuilderTicketValidationFailure {
  ok: false;
  code: BuilderTicketRejectionCode;
  reason: string;
}

function multisetEquals(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

/**
 * 纯校验：票据能否被本次 spawn 消费。
 * 判定顺序：voided → already consumed → 窗口 → run → job 承诺（含 paths/allowlist）→ 基线 → 引擎。
 */
export function validateBuilderTicketConsumption(
  ticket: BuilderRunTicket,
  proof: BuilderTicketConsumptionProof,
  context: { nowMs: number; state: BuilderRunTicketState },
): BuilderTicketValidationOk | BuilderTicketValidationFailure {
  if (context.state === 'voided') {
    return { ok: false, code: 'ERR_BUILDER_TICKET_VOIDED', reason: 'ticket was voided (cancelled/timeout/crash)' };
  }
  if (context.state === 'consumed' || ticket.consumed_at !== null) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_ALREADY_CONSUMED', reason: 'ticket is one-shot and already consumed' };
  }
  const issuedMs = Date.parse(ticket.issued_at);
  const expiresMs = Date.parse(ticket.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= context.nowMs) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_EXPIRED', reason: 'ticket expired before spawn' };
  }
  if (Number.isFinite(issuedMs) && issuedMs > context.nowMs) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_EXPIRED', reason: 'ticket not yet valid (issued_at in the future)' };
  }
  if (ticket.run_id !== proof.run_id) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_RUN_MISMATCH', reason: 'ticket bound to a different run' };
  }
  if (ticket.job_commitment !== proof.job_commitment) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_JOB_MISMATCH', reason: 'job commitment mismatch' };
  }
  if (!multisetEquals(ticket.allowed_paths, proof.allowed_paths)) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_JOB_MISMATCH', reason: 'allowed_paths differ from ticket binding' };
  }
  if (!multisetEquals(ticket.tool_allowlist, proof.tool_allowlist)) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_JOB_MISMATCH', reason: 'tool_allowlist differs from ticket binding' };
  }
  if (ticket.source_snapshot_commit !== proof.source_snapshot_commit) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_BASELINE_MISMATCH', reason: 'baseline commit mismatch' };
  }
  if (ticket.worker_engine_commitment !== proof.worker_engine_commitment) {
    return { ok: false, code: 'ERR_BUILDER_TICKET_ENGINE_MISMATCH', reason: 'worker engine commitment mismatch' };
  }
  return { ok: true };
}
