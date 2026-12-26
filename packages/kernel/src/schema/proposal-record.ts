/**
 * ProposalRecord —— 候选当前态的唯一权威记录（M3·D3a-0；hardening P0-5 收紧）。
 *
 * 背景：此前 rebuildProposals 从 proposed/confirmed/rejected/deferred 事件 body
 * 重放候选当前态，导致"可擦正文成为启动必需的业务状态"。D3a-1 起候选当前态以
 * ProposalRecord 独立桶为唯一权威，事件只作历史审计；本文件先冻结 Schema、数据域
 * 与状态机（纯函数），存储接线在 D3a-1。
 *
 * 数据域：WorkspaceRecord / Candidate（**不是** GrowthDomainObject；
 * 候选在用户确认前不构成成长事实）。8B AI 认识候选统一存储落地时走正式迁移合流，
 * 禁止 proposals 桶与 CandidateEnvelope 双写。
 *
 * P0-5 收紧：
 * - object_type 只能是 12 类成长对象（PromotableGrowthObjectTypeEnum），
 *   AI 不得经候选创建 conversation_thread/message/conversation_turn/context_input
 *   等工作空间记录，也不得创建 erasure_request/migration_ledger 等治理记录；
 * - proposed_object 必须通过对应成长对象的严格 ObjectSchema（不再是开放 record）；
 * - 主进程确认时必须用 validateProposedObject 重新校验，不信任桶内记录的内存副本。
 * 依据 docs/M3-D3A-EVENT-DUAL-BODY-DESIGN.md v0.2.1 §7.1/§14 与 hardening 评审 P0-5。
 */
import { z } from 'zod';
import { ObjectSchemas } from './objects';
import { StorageError } from '../storage/errors';

/** 候选当前态：deferred 到期回 pending（非终结）；expired 为超期清理 */
export const ProposalStatusEnum = z.enum([
  'pending',
  'confirmed',
  'rejected',
  'deferred',
  'expired',
]);
export type ProposalStatus = z.infer<typeof ProposalStatusEnum>;

export const PROPOSAL_RECORD_DOMAIN = 'workspace_candidate' as const;
export const PROPOSAL_RECORD_SCHEMA_VERSION = 'gp-proposal-record-v1' as const;

/**
 * 可被 AI 候选晋升的对象类型白名单（M4 Step 4A 卡面第三部分：与「成长域对象集合」解耦）。
 *
 * 不再直接取 `GROWTH_DOMAIN_TYPES` 全集——`knowledge_collection` / `knowledge_practice`
 * 虽属成长域，但只能由用户在产品内直接创建/登记，**不得仅因属于成长域就自动成为
 * AI 可晋升类型**。这里改为显式白名单：12 类既有成长对象 + `knowledge_unit`（K1 晋升目标）。
 * 工作空间记录（对话/情境）与治理记录（擦除请求/迁移台账）永不允许经候选创建。
 */
const PROMOTABLE_GROWTH_OBJECT_TYPE_LIST = [
  'note',
  'question',
  'document',
  'event',
  'action',
  'commitment',
  'goal',
  'reflection',
  'insight',
  'value',
  'model',
  'derived_artifact',
  'knowledge_unit',
] as const;

export const PromotableGrowthObjectTypeEnum = z.enum(PROMOTABLE_GROWTH_OBJECT_TYPE_LIST);
export type PromotableGrowthObjectType = z.infer<typeof PromotableGrowthObjectTypeEnum>;
export const PROMOTABLE_GROWTH_OBJECT_TYPES: readonly string[] = [...PROMOTABLE_GROWTH_OBJECT_TYPE_LIST];

/**
 * 按对象类型严格校验候选对象内容（主进程创建/确认时都必须调用）。
 * 不信任 ProposalRecord 中已有的 proposed_object 副本——确认晋升前重新解析一次。
 */
export function validateProposedObject(
  objectType: string,
  proposedObject: unknown,
): Record<string, unknown> {
  const t = PromotableGrowthObjectTypeEnum.safeParse(objectType);
  if (!t.success) {
    throw new StorageError(
      'ERR_PROPOSAL_INVALID_TARGET',
      `AI 候选不允许创建该类型对象: ${String(objectType)}（只允许成长对象）`,
    );
  }
  const schema = ObjectSchemas[t.data];
  if (!schema) {
    throw new StorageError('ERR_PROPOSAL_INVALID_TARGET', `候选对象类型缺少对象 Schema: ${t.data}`);
  }
  const result = schema.safeParse(proposedObject);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new StorageError(
      'ERR_PROPOSAL_INVALID_TARGET',
      `proposed_object 不符合 ${t.data} 对象 Schema：${issue?.path.join('.')} ${issue?.message ?? ''}`,
    );
  }
  return result.data as Record<string, unknown>;
}

/**
 * ProposalRecord：候选当前态权威结构。
 * proposed_object 是候选内容（待确认对象），创建时即按 object_type 严格校验；
 * 不保存对话正文以外的冗余副本，历史快照只存在于可擦事件内容体（D3b 同闭包擦除）。
 */
export const ProposalRecordSchema = z
  .object({
    id: z.string().uuid(),
    type: z.literal('proposal_record'),
    /** 固定数据域标记（查询/导出/擦除矩阵按此分区） */
    record_domain: z.literal(PROPOSAL_RECORD_DOMAIN),
    schema_version: z.literal(PROPOSAL_RECORD_SCHEMA_VERSION),
    /** 只允许成长对象类型（P0-5 白名单） */
    object_type: PromotableGrowthObjectTypeEnum,
    /** 候选对象数据：必须通过对应成长对象严格 Schema（superRefine 运行时闭合） */
    proposed_object: z.record(z.string(), z.unknown()),
    rationale: z.string().max(4000).default(''),
    impact: z.enum(['low', 'medium', 'high']).default('medium'),
    proposal_status: ProposalStatusEnum.default('pending'),
    triggered_by: z.string().uuid().nullable().optional(),
    model_used: z.string().max(160).nullable().optional(),
    deferred_at: z.string().datetime().nullable().optional(),
    review_after: z.string().datetime().nullable().optional(),
    defer_reason: z.string().max(2000).nullable().optional(),
    resumed_at: z.string().datetime().nullable().optional(),
    /** 终态时间（confirmed/rejected/expired），用于审计与保留策略 */
    decided_at: z.string().datetime().nullable().optional(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .strict()
  .superRefine((record, ctx) => {
    const result = ObjectSchemas[record.object_type]?.safeParse(record.proposed_object);
    if (!result) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['object_type'],
        message: `候选对象类型缺少对象 Schema: ${record.object_type}`,
      });
      return;
    }
    if (!result.success) {
      const issue = result.error.issues[0];
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proposed_object', ...(issue?.path ?? [])],
        message: `proposed_object 不符合 ${record.object_type} 对象 Schema：${issue?.message ?? ''}`,
      });
    }
  });
export type ProposalRecord = z.infer<typeof ProposalRecordSchema>;

/**
 * 合法状态转移表（穷尽；非法转移 fail-closed）。
 * pending   → confirmed / rejected / deferred / expired
 * deferred  → deferred（再暂缓：刷新回看时间）/ pending（到期回看）/ confirmed / rejected / expired
 * confirmed / rejected / expired 为终结态，不可再转移。
 *
 * deferred → deferred 对应 Kernel.deferProposal 明文承诺的「可再暂缓，无次数上限」：
 * 暂缓到期后从底部浮条再点一次「再暂缓」走的就是这条自转移，缺了它会在
 * transitionProposalRecord 抛 ERR_PROPOSAL_INVALID_STATE，按钮表现为「点不动」。
 */
const ALLOWED_TRANSITIONS: Record<ProposalStatus, readonly ProposalStatus[]> = {
  pending: ['confirmed', 'rejected', 'deferred', 'expired'],
  deferred: ['deferred', 'pending', 'confirmed', 'rejected', 'expired'],
  confirmed: [],
  rejected: [],
  expired: [],
};

export const TERMINAL_PROPOSAL_STATUSES: readonly ProposalStatus[] = [
  'confirmed',
  'rejected',
  'expired',
];

export function isTerminalProposalStatus(status: ProposalStatus): boolean {
  return TERMINAL_PROPOSAL_STATUSES.includes(status);
}

export function canTransitionProposal(from: ProposalStatus, to: ProposalStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

/** 状态转移补丁（只允许覆盖与目标态相关的字段，纯函数，不碰存储） */
export interface ProposalTransitionPatch {
  deferred_at?: string | null;
  review_after?: string | null;
  defer_reason?: string | null;
  resumed_at?: string | null;
  decided_at?: string | null;
  rationale?: string;
}

/**
 * 计算转移后的新记录（不可变更新）；非法转移抛 ERR_PROPOSAL_INVALID_STATE。
 * at 为转移发生时间（ISO），由可信调用方传入。
 */
export function transitionProposalRecord(
  record: ProposalRecord,
  to: ProposalStatus,
  at: string,
  patch: ProposalTransitionPatch = {},
): ProposalRecord {
  const from = record.proposal_status;
  if (!canTransitionProposal(from, to)) {
    throw new StorageError(
      'ERR_PROPOSAL_INVALID_STATE',
      `候选状态不允许从 ${from} 转移到 ${to}`,
    );
  }
  const next: ProposalRecord = {
    ...record,
    proposal_status: to,
    updated_at: at,
    ...(to === 'deferred'
      ? {
          deferred_at: patch.deferred_at ?? at,
          review_after: patch.review_after ?? record.review_after ?? null,
          defer_reason: patch.defer_reason ?? record.defer_reason ?? null,
        }
      : {}),
    ...(from === 'deferred' && to === 'pending'
      ? { resumed_at: patch.resumed_at ?? at }
      : {}),
    ...(isTerminalProposalStatus(to) ? { decided_at: patch.decided_at ?? at } : {}),
    ...(patch.rationale !== undefined ? { rationale: patch.rationale } : {}),
  };
  return ProposalRecordSchema.parse(next);
}
