/**
 * 事件账本 Schema — append-only，不可修改、不可物理删除。
 * 撤销本身也是事件。
 * 依据《个人成长内核规范 v0.5》第五章。
 */
import { z } from 'zod';
import {
  parseGovernanceDecision,
  stampEffectiveSensitivity,
  ErasureReceiptSchema,
  type GovernanceDecisionInput,
  type ErasureReceipt,
} from './governance';
import { ObjectTypeEnum, SourceEnum } from './common';

/**
 * 事件类型枚举 — 内核状态变更的唯一途径。
 *
 * created:      对象创建（用户直接创建或提案确认后）
 * updated:      对象字段更新（记录变更前后值）
 * proposed:     AI 提交提案（对象进入 proposed 状态）
 * confirmed:    用户确认提案（对象转为 active）
 * rejected:     用户拒绝提案（提案对象标记 rejected）
 * deferred:     用户暂缓提案（提案保持 pending，不催促）
 * archived:     归档对象
 * soft_deleted: 软删除（标记 deleted，可恢复）
 * restored:     从软删除恢复
 * superseded:   新版本取代旧版本（旧对象保留，状态变 superseded）
 * exported:     全量导出事件
 * imported:     全量导入事件
 */
export const EventTypeEnum = z.enum([
  'created',
  'updated',
  'proposed',
  'confirmed',
  'rejected',
  'deferred',
  'archived',
  'soft_deleted',
  'restored',
  'superseded',
  'hard_deleted',
  'exported',
  'imported',
  // Phase 6: 文档导入全链路（v1.3 §10.13 v2 预留③）
  'document_imported',
  'artifact_generated',
  'derived_deleted',
  // M3 治理事件：授权/撤销、记忆策略、擦除回执、探索出口等用户治理决定（不绑定人生对象）
  'governance',
  // M3 D3a-4：三层内容体/关联体被 redaction 原语擦除的系统审计事件（每实际擦除一个目标一条）
  'body_redacted',
  // M3 D3b-0：入向引用解除的系统审计事件（只记请求引用/解除计数/凭证算法，不含任何被删目标 ID）
  'erasure_references_unlinked',
]);
export type EventType = z.infer<typeof EventTypeEnum>;

/** 事件发起者 */
export const ActorEnum = z.enum(['user', 'ai', 'system']);
export type Actor = z.infer<typeof ActorEnum>;

/** 单条事件 */
export const LedgerEventSchema = z.object({
  /** 事件 UUID */
  id: z.string().uuid(),
  /** 事件类型 */
  event_type: EventTypeEnum,
  /** 关联对象 ID */
  object_id: z.string().uuid(),
  /** 关联对象类型（治理事件为字面量 'governance'） */
  object_type: z.union([ObjectTypeEnum, z.literal('governance')]),
  /** 事件发生时间 ISO 8601 */
  timestamp: z.string().datetime(),
  /** 发起者 */
  actor: ActorEnum,
  /** 来源（与对象 source 对应） */
  source: SourceEnum,
  /**
   * 事件负载：
   * - created/proposed: 完整对象快照
   * - updated: { before: {...}, after: {...}, changed_fields: [...] }
   * confirmed/rejected/archived/soft_deleted/restored/superseded: 元数据
   * - exported/imported: { scope, count, format }
   */
  payload: z.record(z.string(), z.unknown()),
  /** 提案 ID（仅 confirmed/rejected 事件关联） */
  proposal_id: z.string().uuid().nullable().optional(),
  /** 幂等键（防止重复事件） */
  idempotency_key: z.string().nullable().optional(),
});

export type LedgerEvent = z.infer<typeof LedgerEventSchema>;

/** updated 事件的 payload 结构 */
export const UpdatePayloadSchema = z.object({
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  changed_fields: z.array(z.string()),
});
export type UpdatePayload = z.infer<typeof UpdatePayloadSchema>;

/** 提案结构 — AI 提交给确认门 */
export const ProposalSchema = z.object({
  id: z.string().uuid(),
  created_at: z.string().datetime(),
  object_type: ObjectTypeEnum,
  /** 提案的完整对象数据（确认后写入） */
  proposed_object: z.record(z.string(), z.unknown()),
  /** 提案说明：为什么建议这个变更 */
  rationale: z.string().default(''),
  /** 影响等级 */
  impact: z.enum(['low', 'medium', 'high']).default('medium'),
  /** 提案状态：deferred 是正式状态（暂停，非终结），到期自动重新可见；expired 为超期清理 */
  proposal_status: z.enum(['pending', 'confirmed', 'rejected', 'deferred', 'expired']).default('pending'),
  /** 关联的触发对象（如对话、文档） */
  triggered_by: z.string().uuid().nullable().optional(),
  /** AI 模型来源 */
  model_used: z.string().nullable().optional(),
  /** 暂缓语义：何时暂缓 / 何时回看（到后重新可见，可再暂缓，无次数上限、不催促）/ 原因（可选）/ 恢复时间 */
  deferred_at: z.string().datetime().nullable().optional(),
  review_after: z.string().datetime().nullable().optional(),
  defer_reason: z.string().nullable().optional(),
  resumed_at: z.string().datetime().nullable().optional(),
});
export type Proposal = z.infer<typeof ProposalSchema>;

/** 构造事件的工厂函数 */
export function createEvent(
  eventType: EventType,
  objectId: string,
  objectType: z.infer<typeof ObjectTypeEnum>,
  actor: Actor,
  source: z.infer<typeof SourceEnum>,
  payload: Record<string, unknown>,
  proposalId?: string,
): LedgerEvent {
  return {
    id: crypto.randomUUID(),
    event_type: eventType,
    object_id: objectId,
    object_type: objectType,
    timestamp: new Date().toISOString(),
    actor,
    source,
    payload,
    proposal_id: proposalId ?? null,
    idempotency_key: null,
  };
}

/** 治理事件的固定根 ID（合法 v4 UUID，占位表示不绑定具体人生对象） */
export const GOVERNANCE_ROOT_ID = '00000000-0000-4000-8000-000000000067';

/**
 * 创建"治理决定"事件（RecordGovernanceDecision 专用）。
 * input 先过判别联合校验（仅 data_consent/memory_policy/exit_choice），
 * 再由可信调用方（主进程）盖 effective_sensitivity/classification_reason。
 * 注意：本工厂**不能**创建 erasure_receipt——擦除回执只能走 createErasureReceiptEvent。
 */
export function createGovernanceDecisionEvent(
  input: GovernanceDecisionInput,
  opts: { actor?: 'user' | 'ai' | 'system'; idempotencyKey?: string | null } = {},
): LedgerEvent {
  const parsed = parseGovernanceDecision(input);
  const stamped = stampEffectiveSensitivity(parsed);
  return {
    id: crypto.randomUUID(),
    event_type: 'governance',
    object_id: GOVERNANCE_ROOT_ID,
    object_type: 'governance',
    timestamp: new Date().toISOString(),
    actor: opts.actor ?? 'user',
    source: 'user',
    payload: stamped as unknown as Record<string, unknown>,
    proposal_id: null,
    idempotency_key: opts.idempotencyKey ?? null,
  };
}

/**
 * 创建"擦除回执"事件——**仅供主进程 EraseContent 协调器**在真实完成并验证擦除后调用。
 * 渲染端没有任何 IPC 命令能走到这里；部分失败时 receipt.outcome 必须是 partial/failed。
 */
export function createErasureReceiptEvent(receipt: ErasureReceipt): LedgerEvent {
  const validated = ErasureReceiptSchema.parse(receipt);
  return {
    id: crypto.randomUUID(),
    event_type: 'governance',
    object_id: GOVERNANCE_ROOT_ID,
    object_type: 'governance',
    timestamp: new Date().toISOString(),
    actor: 'system',
    source: 'system',
    payload: validated as unknown as Record<string, unknown>,
    proposal_id: null,
    idempotency_key: null,
  };
}
