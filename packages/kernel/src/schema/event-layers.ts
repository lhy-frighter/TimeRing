/**
 * D3a 事件三层模型 Schema（M3·D3a-0-hardening 运行时闭合版）。
 *
 * 三层职责（v0.2.1 + hardening 冻结口径）：
 *   1. MinimalEventEnvelope 永久最小信封——只证明"发生过"，不含对象 ID、提案 ID、
 *      幂等键、正文与正文哈希；擦除后仍可证明账本顺序与事件族。信封只有一种 Schema，
 *      body_redacted 也不另立特殊信封；除 exported/imported/body_redacted 的严格
 *      audit_metadata 外，不保留任何开放字典（无 z.record 后门、无 safe_fields）。
 *   2. EventLinkBody 可擦关联体——说明"发生在谁/什么上"（对象/线程/提案/治理主体等
 *      结构化关系）。七支 present 严格判别联合 + 一支 RedactedEventLink，全部 .strict()，
 *      无任何开放字段；redacted 后不得保留任何能重新关联到具体人生内容的字段。
 *   3. EventBody 可擦内容体——说明"具体发生了什么"（对象快照、前后值、提案快照、
 *      自由文本、文件名、内容哈希等）。present/redacted/omitted_by_export 三态判别联合：
 *      present 必须带 content_sha256；redacted 时 payload/哈希必须为 null（已执行擦除、
 *      永不恢复的墓碑）；omitted_by_export 是 portable 便携导出有意未携带正文、导入时
 *      生成的正式占位——既不可读，也不是擦除，同源 full_audit 包仍可补回正文。
 *
 * 正式信封（落账）ledger_seq 必填非负整数；提交前/staging 使用 UnsequencedEventDraft。
 * 依据 docs/M3-D3A-EVENT-DUAL-BODY-DESIGN.md v0.2.1 §2 与 D3a-0-hardening 评审 P0-2/P0-4/P1-2。
 */
import { z } from 'zod';
import { ObjectTypeEnum } from './common';
import { EventTypeEnum } from './events';
import { StorageError } from '../storage/errors';

/** 当前三层信封 Schema 版本（正式激活后不可变；历史格式迁移见 D3a-3 激活边界） */
export const ENVELOPE_SCHEMA_VERSION = 2 as const;

/**
 * 事件族——永久信封中唯一保留的"类型信息"（粗粒度，不暴露具体人生内容）。
 * - lifecycle:   成长对象生命周期（created/updated/archived/…）
 * - candidate:   AI 候选与裁决（proposed/confirmed/rejected/deferred）
 * - conversation:对话工作空间（线程/消息/轮次）
 * - context:     情境输入
 * - governance:  治理决定、擦除请求与回执
 * - migration:   迁移状态机
 * - export:      导入导出系统事件
 * - audit:       审计动作（body_redacted 等）
 */
export const EventFamilyEnum = z.enum([
  'lifecycle',
  'candidate',
  'conversation',
  'context',
  'governance',
  'migration',
  'export',
  'audit',
]);
export type EventFamily = z.infer<typeof EventFamilyEnum>;

/** 操作者/来源类别（封闭；由旧 actor/source 收敛而来） */
export const ActorClassEnum = z.enum(['user', 'ai', 'system']);
export type ActorClass = z.infer<typeof ActorClassEnum>;
export const SourceClassEnum = z.enum(['user', 'ai', 'system']);
export type SourceClass = z.infer<typeof SourceClassEnum>;

/**
 * 可以安全留在永久信封上的**精确事件类型**白名单（系统审计/导入导出类，
 * 不暴露任何具体人生内容）。其余事件类型信封上只留 event_type_family，
 * 精确类型随关联体一起可擦。
 */
export const ENVELOPE_SAFE_EVENT_TYPES = [
  'exported',
  'imported',
  'body_redacted',
  // D3b-0：入向引用解除审计（纯计数 + 凭证算法位，无任何被删目标 ID，可留永久信封）
  'erasure_references_unlinked',
] as const;
export const EnvelopeSafeEventTypeEnum = z.enum(ENVELOPE_SAFE_EVENT_TYPES);
export type EnvelopeSafeEventType = (typeof ENVELOPE_SAFE_EVENT_TYPES)[number];

/* ------------------------------------------------------------------ */
/* 信封 audit_metadata：仅系统事件保留，严格判别联合（literal/enum）   */
/* 不接受普通 string，更不存在开放字典。                                */
/* ------------------------------------------------------------------ */

const CountSchema = z.number().int().nonnegative();

/** 导出事件审计元数据：纯计数与封闭格式枚举，无任何用户文本 */
export const ExportAuditMetadataSchema = z
  .object({
    metadata_kind: z.literal('export'),
    format: z.enum(['json', 'markdown']),
    object_count: CountSchema,
    event_count: CountSchema,
    workspace_record_count: CountSchema.optional(),
    governance_record_count: CountSchema.optional(),
  })
  .strict();

/** 导入事件审计元数据（当前无生产者，字段先冻结） */
export const ImportAuditMetadataSchema = z
  .object({
    metadata_kind: z.literal('import'),
    format: z.enum(['json', 'markdown']),
    object_count: CountSchema.optional(),
    event_count: CountSchema.optional(),
    workspace_record_count: CountSchema.optional(),
    governance_record_count: CountSchema.optional(),
  })
  .strict();

/** body_redacted 审计事件元数据：只记录凭证算法位，凭证值在独立 ErasureReceipt */
export const RedactionAuditMetadataSchema = z
  .object({
    metadata_kind: z.literal('body_redacted'),
    credential_alg_version: z.enum(['none', 'hmac-sha256-v1']),
  })
  .strict();

/**
 * erasure_references_unlinked 永久信封元数据（D3b-0；D3b-1 hardening 收口）：
 * 只记录本次解除的入向引用计数这一聚合事实。被删目标 ID、erasure_request 定位符与
 * 冻结计划承诺 plan_commitment 一律不进永久信封——后两者随可擦关联体
 * （ErasureReferencesEventLink）保存，D3b-2 治理自清理时随关联体擦除；永久层不得
 * 保留可关联到具体人生对象、且对低熵 ID 集合可猜测的裸 SHA 指纹。计数允许为 0：
 * 纯对象删除批次没有引用解除，也必须留下且只留一条完成凭证（D3b-1 hardening P0-4）。
 */
export const ErasureReferencesAuditMetadataSchema = z
  .object({
    metadata_kind: z.literal('erasure_references_unlinked'),
    unlinked_reference_count: CountSchema,
  })
  .strict();

export const AuditMetadataSchema = z.discriminatedUnion('metadata_kind', [
  ExportAuditMetadataSchema,
  ImportAuditMetadataSchema,
  RedactionAuditMetadataSchema,
  ErasureReferencesAuditMetadataSchema,
]);
export type AuditMetadata = z.infer<typeof AuditMetadataSchema>;

/* ------------------------------------------------------------------ */
/* 永久最小信封（唯一一种信封 Schema；body_redacted 也不另立特殊信封） */
/* ------------------------------------------------------------------ */

const EnvelopeFixedShape = {
  /** 事件 UUID（与旧 LedgerEvent.id 一致；新事件随机，历史迁移确定性派生） */
  event_id: z.string().uuid(),
  /** 事件族（粗粒度，永久保留） */
  event_type_family: EventFamilyEnum,
  /** 精确类型：仅白名单系统事件可见，其余为 null（精确类型在关联体） */
  event_type_envelope_safe: EnvelopeSafeEventTypeEnum.nullable(),
  /** 发生时间（body_redacted 时即 redacted_at，不另设字段） */
  occurred_at: z.string().datetime(),
  actor_class: ActorClassEnum,
  source_class: SourceClassEnum,
  envelope_schema_version: z.literal(ENVELOPE_SCHEMA_VERSION),
  has_link_body: z.boolean(),
  has_content_body: z.boolean(),
  /** 随机、无语义的审计 token（不秘密、不是删除凭证，仅审计关联用） */
  audit_token: z.string().uuid(),
  /** 仅系统事件携带的严格审计元数据；其余事件显式为 null（无开放 safe_fields） */
  audit_metadata: AuditMetadataSchema.nullable(),
};

/** 正式落账信封：ledger_seq 必须是非负整数，不可为 null（P1-2） */
export const MinimalEventEnvelopeSchema = z
  .object({
    ...EnvelopeFixedShape,
    /** 内存分配的账本连续序号；正式记录必填 */
    ledger_seq: z.number().int().nonnegative(),
  })
  .strict();
export type MinimalEventEnvelope = z.infer<typeof MinimalEventEnvelopeSchema>;

/** 提交前/staging 草稿信封：序号尚未分配，显式为 null；落账必须走正式 Schema */
export const UnsequencedEventDraftSchema = z
  .object({
    ...EnvelopeFixedShape,
    ledger_seq: z.literal(null),
  })
  .strict();
export type UnsequencedEventDraft = z.infer<typeof UnsequencedEventDraftSchema>;

/**
 * 唯一合法的“无关联信封”判定（D3a-3-2 hardening-5 P0-2）。
 *
 * 全系统只有 family=export 的 exported/imported 纯审计标记允许
 * has_link_body=false、既无关联体也无内容体（EventRegistry linkKind='none'）。
 * 必须**同时**满足：
 *  - event_type_family='export'；
 *  - has_link_body=false 且 has_content_body=false；
 *  - event_type_envelope_safe 为 exported/imported，且 audit_metadata 非空、
 *    metadata_kind 与精确类型匹配（exported→'export'、imported→'import'）；
 *  - hardening-5.1：纯系统审计标记，actor_class 与 source_class 必须都是 'system'
 *    （导出/导入只可能由系统在主进程事务内产生，user/ai 不得伪造无关联审计信封）。
 *
 * lifecycle/candidate/conversation/context/governance/migration/audit（含 body_redacted，
 * 它有自己的 RedactionEventLink）一律必须携带关联体；“family=export 但 safe 类型/
 * audit 元数据不匹配”或给非 export 族伪造 has_link_body=false 都判非法。
 * 文件端、Browser 端加载闸门与公开导入路径共用本判定，不允许各写一套。
 */
export function isLinklessAuditEnvelope(
  env: Pick<
    MinimalEventEnvelope,
    | 'event_type_family'
    | 'event_type_envelope_safe'
    | 'has_link_body'
    | 'has_content_body'
    | 'audit_metadata'
    | 'actor_class'
    | 'source_class'
  >,
): boolean {
  if (env.event_type_family !== 'export') return false;
  if (env.has_link_body !== false || env.has_content_body !== false) return false;
  // 纯系统审计标记：只可能由系统在主进程事务内产生
  if (env.actor_class !== 'system' || env.source_class !== 'system') return false;
  const meta = env.audit_metadata;
  if (!meta) return false;
  if (env.event_type_envelope_safe === 'exported') return meta.metadata_kind === 'export';
  if (env.event_type_envelope_safe === 'imported') return meta.metadata_kind === 'import';
  return false;
}

/* ------------------------------------------------------------------ */
/* 可擦关联体 EventLinkBody：七支 present 严格判别联合 + redacted 支   */
/* ------------------------------------------------------------------ */

const Uuid = z.string().uuid();
const Iso = z.string().datetime();

/** present 关联体公共字段：显式 present、未擦除；幂等键随关联体可擦 */
const PresentLinkBaseShape = {
  link_status: z.literal('present'),
  redacted_at: z.literal(null),
  /** 原始幂等键随关联体可擦（不进永久信封） */
  idempotency_key: z.string().max(128).nullable().optional(),
};

/** 封闭枚举（与领域工厂同源；此处复制封闭值集，避免 schema 层反向依赖命令层） */
const TurnStatusEnum = z.enum([
  'queued',
  'user_committed',
  'model_running',
  'awaiting_consent',
  'completed',
  'failed',
  'aborted',
  'interrupted',
]);
const ContextOriginEnum = z.enum(['user_statement', 'source_material', 'ai_extract', 'summary']);
const ContextSensitivityEnum = z.enum(['public', 'personal', 'sensitive', 'restricted']);
const ContextDataCategoryEnum = z.enum([
  'ordinary',
  'public_material',
  'health',
  'social',
  'identity',
  'finance',
  'dialogue_raw',
]);
const ContextReferenceKindEnum = z.enum(['none', 'verbatim', 'excerpt', 'rewrite', 'ai_summary']);
const MemoryPolicyEnum = z.enum(['temporary', 'candidate', 'long_term']);
const ArtifactTypeEnum = z.enum(['summary', 'knowledge_points', 'mindmap', 'other']);
/** 生命周期事件中出现过的全部理由字面量（封闭词表，不接受任意用户文本） */
const LifecycleReasonEnum = z.enum([
  '原始文档删除，派生删除',
  '用户行使数据主权，要求物理删除',
  '用户删除文档及派生物',
]);
const ErasureScopeKindEnum = z.enum(['single_object', 'conversation_thread', 'global', 'time_range']);
const ErasureRequestStatusEnum = z.enum([
  'recorded',
  'withdrawn',
  'processing',
  'completed',
  'partially_completed',
  'failed',
]);
/**
 * 系统执行能力（D3b-0 细化；旧值 unavailable_until_d3b 保留以兼容自用库历史请求）：
 * - unavailable_until_d3b：D1 历史值（迁移/三层链路尚未就位）；
 * - requires_migration_and_activation：库尚未 triple_authoritative，只登记不执行（Q4）；
 * - time_range_policy_v2_unavailable：time_range 请求，policy v2 前只登记不执行（Q3）；
 * - ready：triple 权威库且策略允许，可由 D3b 协调器执行。
 */
const ExecutionAvailabilityEnum = z.enum([
  'unavailable_until_d3b',
  'requires_migration_and_activation',
  'time_range_policy_v2_unavailable',
  'ready',
  'available',
]);
/**
 * 擦除执行期状态（D3b v0.2.1⑥）：与 request_status 正交。
 * 可恢复故障不进入终止 failed，而是 processing + recovery_required；
 * failed 仅用于确认无法继续且未签 Receipt 的终止诊断。
 */
export const ErasureExecutionStateEnum = z.enum(['recovery_required']);
const MigrationKindEnum = z.enum(['forward', 'fail', 'retry', 'rollback', 'finish-rollback', 'init']);
const RollbackKindEnum = z.enum(['pre_cutover', 'post_cutover_compensation']);
/** 治理敏感等级同时覆盖治理三类（low/personal/sensitive）与情境四档 */
const GovernanceSensitivityEnum = z.enum(['low', 'public', 'personal', 'sensitive', 'restricted']);

/** 成长对象生命周期关联（对象/取代/修订/级联关系；原信封 safe 字段全部下沉到此） */
export const LifecycleEventLinkSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('lifecycle'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    object_id: Uuid,
    object_type: ObjectTypeEnum,
    /** supersede 关系：新版本对象 */
    new_object_id: Uuid.nullable().optional(),
    /** reflection 修订关系：被修订的旧版本 / 所基于的上一版本 */
    revision_of: Uuid.nullable().optional(),
    supersedes: Uuid.nullable().optional(),
    /** reflection 版本链 series */
    series_id: Uuid.nullable().optional(),
    /** hard_deleted 级联删除的对象 ID 列表 */
    cascade_object_ids: z.array(Uuid).optional(),
    // —— 原信封 safe_fields 下沉（字段名可能暴露 diagnosis/health 语义，必须可擦）——
    changed_fields: z.array(z.string().max(60)).optional(),
    previous_status: z.string().max(40).nullable().optional(),
    from_version: z.number().int().nonnegative().nullable().optional(),
    reassign: z.boolean().optional(),
    completion: z.boolean().optional(),
    hard_delete: z.boolean().optional(),
    reason: LifecycleReasonEnum.nullable().optional(),
    artifact_type: ArtifactTypeEnum.nullable().optional(),
    source_document_id: Uuid.nullable().optional(),
    model_used: z.string().max(160).nullable().optional(),
    version: z.number().int().nonnegative().nullable().optional(),
    format: z.string().max(20).nullable().optional(),
    file_size: z.number().int().nonnegative().nullable().optional(),
    heading_count: z.number().int().nonnegative().nullable().optional(),
    paragraph_count: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type LifecycleEventLink = z.infer<typeof LifecycleEventLinkSchema>;

/** AI 候选/提案关联 */
export const ProposalEventLinkSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('candidate'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    object_id: Uuid,
    object_type: ObjectTypeEnum,
    proposal_id: Uuid,
    /** 暂缓生命周期时间（关联属性，可随关联体擦除） */
    deferred_at: Iso.nullable().optional(),
    review_after: Iso.nullable().optional(),
  })
  .strict();
export type ProposalEventLink = z.infer<typeof ProposalEventLinkSchema>;

/** 模型/消息来源（封闭小结构，不含正文与密钥）；与 domain-conversation 生产口径对齐 user/system/model/tool */
const ProvenanceSchema = z
  .object({
    source: z.enum(['user', 'system', 'ai', 'model', 'tool']),
    provider: z.string().max(80).nullable(),
    model: z.string().max(120).nullable(),
  })
  .strict();

/** 对话工作空间关联（线程/消息/轮次关系，全部为 ID 与枚举，无正文） */
export const ConversationEventLinkSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('conversation'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    object_id: Uuid,
    object_type: z.enum(['conversation_thread', 'message', 'conversation_turn']),
    /** 线程/消息事件必带；turn updated 负载只带 turn_id，故可空 */
    thread_id: Uuid.nullable().optional(),
    turn_id: z.string().max(120).nullable().optional(),
    reply_to: Uuid.nullable().optional(),
    context_used_ref: z.string().max(160).nullable().optional(),
    user_message_id: Uuid.nullable().optional(),
    assistant_message_id: Uuid.nullable().optional(),
    /** 模型请求 ID（执行关系，非正文） */
    request_id: z.string().max(160).nullable().optional(),
    role: z.enum(['user', 'assistant', 'system', 'tool']).nullable().optional(),
    provenance: ProvenanceSchema.nullable().optional(),
    // —— 原信封 safe_fields 下沉 ——
    entry_mode: z.string().max(40).nullable().optional(),
    changed_fields: z.array(z.string().max(60)).optional(),
    message_count: z.number().int().nonnegative().optional(),
    to: TurnStatusEnum.or(z.enum(['archived', 'current', 'superseded'])).optional(),
    attempt: z.number().int().positive().optional(),
    turn_status: TurnStatusEnum.optional(),
    from: z.string().max(40).optional(),
    error_code: z.string().max(120).nullable().optional(),
  })
  .strict();
export type ConversationEventLink = z.infer<typeof ConversationEventLinkSchema>;

/** 情境输入关联（scope/来源/敏感类别——结构化但可关联到具体处境，必须可擦） */
export const ContextEventLinkSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('context'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    object_id: Uuid,
    object_type: z.literal('context_input'),
    /** 受限 scope 标识：global_workspace | conversation_thread:<uuid> | scene_session:<id> | project:<uuid> */
    scope_ref: z.string().min(1).max(160),
    source_ref: z.string().max(160).nullable().optional(),
    superseded_context_id: Uuid.nullable().optional(),
    superseded_by: Uuid.nullable().optional(),
    effective_sensitivity: ContextSensitivityEnum.nullable().optional(),
    data_categories: z.array(ContextDataCategoryEnum).max(24).optional(),
    // —— 原信封 safe_fields 下沉（created 携带；updated 只在负载中出现时存在）——
    origin: ContextOriginEnum.nullable().optional(),
    status: z.string().max(40).nullable().optional(),
    memory_policy: MemoryPolicyEnum.nullable().optional(),
    is_current: z.boolean().optional(),
    reference_kind: ContextReferenceKindEnum.nullable().optional(),
    is_ai_candidate: z.boolean().optional(),
    changed_fields: z.array(z.string().max(60)).optional(),
    to: z.string().max(40).optional(),
    effective_at: Iso.nullable().optional(),
    candidate_confirmed: z.boolean().optional(),
    edited: z.boolean().optional(),
  })
  .strict();
export type ContextEventLink = z.infer<typeof ContextEventLinkSchema>;

/** 治理决定/擦除请求关联（逐字段白名单，判别联合整体不默认进信封） */
export const GovernanceEventLinkSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('governance'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    governance_kind: z.enum([
      'data_consent',
      'memory_policy',
      'exit_choice',
      'erasure_request',
      'erasure_receipt',
    ]),
    /** 治理根对象 ID（固定根）或擦除请求对象 ID */
    object_id: Uuid,
    /**
     * D3b-4 立法：erasure_request 的 completed/failed 收口形态在治理自清理之后，
     * subject_ref 为 null（自清理已抹除）；其余治理形态仍必填——
     * 条件约束由唯一写入方 buildErasureRequestGovernanceDraft 强制（此处不做 superRefine，
     * 保持判别联合的 ZodObject 推断不被 ZodEffects 破坏）。
     */
    subject_ref: z.string().min(1).max(160).nullable().optional(),
    /** 三类治理决定必带；erasure_request created 形态只有 subject_ref，故可空 */
    scope_ref: z.string().min(1).max(160).nullable().optional(),
    decision: z.string().max(120).nullable().optional(),
    provider: z.string().max(80).nullable().optional(),
    model: z.string().max(120).nullable().optional(),
    data_categories: z.array(z.string().max(60)).max(24).nullable().optional(),
    effective_at: Iso.nullable().optional(),
    expires_at: Iso.nullable().optional(),
    revoked_at: Iso.nullable().optional(),
    context_receipt_ref: z.string().max(160).nullable().optional(),
    declared_sensitivity: GovernanceSensitivityEnum.nullable().optional(),
    effective_sensitivity: GovernanceSensitivityEnum.nullable().optional(),
    classification_reason: z.string().max(800).nullable().optional(),
    policy: MemoryPolicyEnum.nullable().optional(),
    memory_policy: MemoryPolicyEnum.nullable().optional(),
    choice: z.string().max(120).nullable().optional(),
    choice_scope: z.enum(['candidate', 'thread', 'subject']).nullable().optional(),
    // —— 擦除请求（原信封 safe 字段全部下沉，可关联人生域、必须可擦）——
    request_status: ErasureRequestStatusEnum.nullable().optional(),
    execution_availability: ExecutionAvailabilityEnum.nullable().optional(),
    hard_delete: z.boolean().nullable().optional(),
    scope_kind: ErasureScopeKindEnum.nullable().optional(),
    target_kinds: z.array(z.string().max(60)).max(40).nullable().optional(),
    expanded_target_kinds: z.array(z.string().max(60)).max(40).nullable().optional(),
    coverage_matrix_version: z.string().max(40).nullable().optional(),
    target_policy_version: z.string().max(40).nullable().optional(),
    cutoff_generation: z.number().int().nonnegative().nullable().optional(),
    cutoff_event_seq: z.number().int().nonnegative().nullable().optional(),
    // —— D3b 执行期字段（随关联体可擦；不进永久信封）——
    execution_state: ErasureExecutionStateEnum.nullable().optional(),
    evidence_ref: z.string().max(260).nullable().optional(),
    // —— D3b-2 执行版本/完整计划承诺（prepare CAS 后携带；随关联体可擦）——
    execution_version: z.number().int().nonnegative().nullable().optional(),
    execution_plan_commitment: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable()
      .optional(),
    // —— 擦除回执（D3b；字段先登记，值随关联体可擦）——
    outcome: z.enum(['success', 'partial', 'failed']).nullable().optional(),
    target_count: z.number().int().nonnegative().nullable().optional(),
    backup_handling: z.string().max(4000).nullable().optional(),
    verification_summary: z.string().max(4000).nullable().optional(),
    erased_at: Iso.nullable().optional(),
    targets: z
      .array(
        z
          .object({
            target: z.string().min(1).max(120),
            status: z.enum(['erased', 'absent', 'failed']),
            detail: z.string().max(800).optional(),
          })
          .strict(),
      )
      .max(200)
      .nullable()
      .optional(),
    policy_version: z.string().max(40).nullable().optional(),
    /** D3b-4：completed 收口落位 receipt_ref（evidence_ref 已在 D3b 执行期字段登记） */
    receipt_ref: z.string().min(1).max(260).nullable().optional(),
    /** failed 终止诊断（稳定码 + 脱敏摘要；不含正文/路径/校验原值） */
    failure_code: z.string().min(1).max(80).nullable().optional(),
    failure_summary: z.string().max(400).nullable().optional(),
  })
  .strict();
export type GovernanceEventLink = z.infer<typeof GovernanceEventLinkSchema>;

/**
 * M4 步 2：来源证据 / 来源授权 关联体（同一支，按 object_type 区分）。
 * 携带来源登记与授权/清理状态机元数据；**证据正文（raw_text）与其摘要绝不进关联体**——
 * 唯一权威副本在 source_evidence 对象上，擦除对象即正文消失。整体随关联体可擦。
 * `source_id` 是不透明登记身份（`ics:<16hex>`），与内容版本分离，不是内核 UUID 引用字段。
 */
export const SourceEventLinkSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('source'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    object_type: z.enum(['source_evidence', 'source_authorization']),
    object_id: Uuid,
    source_id: z.string().min(1).max(200),
    // 登记事件带全量身份；状态机变更事件只带变化字段，故以下三项可缺省
    content_version: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
    adapter: z.enum(['local-ics']).nullable().optional(),
    account_id: z.string().min(1).max(120).nullable().optional(),
    display_name: z.string().max(300).nullable().optional(),
    scopes: z.array(z.string().min(1).max(120)).max(20).nullable().optional(),
    consent_state: z.enum(['granted', 'revoked']).nullable().optional(),
    /**
     * P12 三态正交：连接开关（active↔disabled）是可逆治理状态，与授权/清理互不影响。
     * 只携带状态值本身，不含日历标题、文件名或任何来源正文。
     */
    connection_state: z.enum(['active', 'disabled']).nullable().optional(),
    cleanup_state: z.enum(['none', 'pending', 'completed', 'failed']).nullable().optional(),
    /** 清理意图绑定的实际擦除请求（确定性找回键；状态机变更事件可能携带）。 */
    erasure_request_id: z.string().uuid().nullable().optional(),
    error_code: z.string().max(160).nullable().optional(),
    event_count: z.number().int().nonnegative().nullable().optional(),
    char_count: z.number().int().nonnegative().nullable().optional(),
    changed_fields: z.array(z.string().max(80)).max(40).nullable().optional(),
  })
  .strict();
export type SourceEventLink = z.infer<typeof SourceEventLinkSchema>;

/** 迁移状态机关联（阶段/版本/错误分类全部可擦；信封不保留迁移细节） */
export const MigrationEventLinkSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('migration'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    migration_id: Uuid,
    current_stage: z.string().max(60).nullable().optional(),
    policy_version: z.string().max(40).nullable().optional(),
    from: z.string().max(60).nullable().optional(),
    to: z.string().max(60).nullable().optional(),
    kind: MigrationKindEnum.nullable().optional(),
    version: z.number().int().nonnegative().nullable().optional(),
    rollback_kind: RollbackKindEnum.nullable().optional(),
    error_code: z.string().max(120).nullable().optional(),
    error_step: z.string().max(200).nullable().optional(),
  })
  .strict();
export type MigrationEventLink = z.infer<typeof MigrationEventLinkSchema>;

/**
 * redaction 审计关联体的目标定位约束（D3a-4 v0.2 Q2）：
 * target_body_id（内容体随机 locator）与 target_link_id（= 被擦关联体所属原事件
 * event_id，link 无独立 ID）皆可空，但至少一个非空；link-only 擦除时 body 为 null。
 */
export const redactionLinkHasTarget = (v: {
  target_body_id: string | null;
  target_link_id?: string | null;
}): boolean =>
  (typeof v.target_body_id === 'string' && v.target_body_id.length > 0) ||
  (typeof v.target_link_id === 'string' && v.target_link_id.length > 0);

/**
 * 擦除/redaction 审计动作关联（D3a-4 primitive、D3b 真实擦除时产生）。
 * BranchSchema 是判别联合选项（Zod discriminatedUnion 不接受 ZodEffects 分支），
 * 字段级 .strict() 封闭；双 target 非空约束由外层 RedactionEventLinkSchema 与
 * PresentEventLinkSchema 强制执行，所有生产/读取入口（EventLinkBodySchema）都经过它。
 */
const RedactionEventLinkBranchSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('redaction'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    /** 被 redaction 的内容体定位符（随机 locator，不是凭证）；link-only 擦除时为 null */
    target_body_id: z.string().min(1).max(160).nullable(),
    /** 被 redaction 的关联体定位符，语义冻结为其所属原事件的 event_id；无 link 擦除时为 null */
    target_link_id: Uuid.nullable().optional(),
    erasure_request_ref: Uuid.nullable().optional(),
    /** 本审计事件所属 redaction 批次（= plan.redaction_id），完成识别据此核对批次绑定 */
    redaction_id: Uuid,
    /** 凭证算法版本位；HMAC 凭证值本身在独立 ErasureReceipt，不进事件 */
    credential_alg_version: z.string().max(40).nullable().optional(),
  })
  .strict();

/** 严格版 redaction 关联体（生产/读取/导入入口一律使用此版本） */
export const RedactionEventLinkSchema = RedactionEventLinkBranchSchema.refine(redactionLinkHasTarget, {
  message: 'redaction link requires at least one of target_body_id/target_link_id',
});
export type RedactionEventLink = z.infer<typeof RedactionEventLinkBranchSchema>;

/**
 * 入向引用解除审计关联（D3b-0；D3b-1 hardening 收口，erasure_references_unlinked 专用）。
 * 携带擦除请求定位符、本次解除计数、冻结计划承诺与凭证算法位；不含任何被删目标
 * ID/object_id，因此引用解除动作本身不会把目标身份明文写进账本。本关联体整体可擦：
 * plan_commitment 是冻结计划 canonical 内容的裸 SHA-256（64hex，只含 ID 集合哈希、
 * 无用户文本，但对低熵 ID 集合可猜测），只能随可擦关联体保存，D3b-2 治理自清理擦除
 * 本关联体后，不得再据此完成凭证重放早期阶段。family=audit、system/system、有 link
 * （非 linkless；走显式 EventRegistry 变更，不绕过 isLinklessAuditEnvelope）。
 */
export const ErasureReferencesEventLinkSchema = z
  .object({
    ...PresentLinkBaseShape,
    link_kind: z.literal('erasure'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    /** 触发本次解除的擦除请求对象 ID（治理定位符，随关联体可擦） */
    erasure_request_ref: Uuid,
    /** 本次事务实际解除的入向引用条数（聚合计数，无目标身份） */
    unlinked_reference_count: z.number().int().nonnegative(),
    /**
     * 冻结计划承诺（computeErasurePlanCommitment 输出的 64hex SHA-256），用于崩溃重放
     * 识别“同 request 同计划”。只允许存在于可擦关联体，绝不进入永久信封元数据。
     */
    plan_commitment: z.string().regex(/^[0-9a-f]{64}$/),
    /** 凭证算法版本位；HMAC 凭证值在独立 ErasureCompletionReceipt，不进事件 */
    credential_alg_version: z.enum(['none', 'gp-erasure-hmac-v1']).nullable().optional(),
  })
  .strict();
export type ErasureReferencesEventLink = z.infer<typeof ErasureReferencesEventLinkSchema>;

/** 九支 present 关联体判别联合（按 link_kind 区分）；新增类型必须显式加支 */
const PresentEventLinkUnionSchema = z.discriminatedUnion('link_kind', [
  LifecycleEventLinkSchema,
  ProposalEventLinkSchema,
  ConversationEventLinkSchema,
  ContextEventLinkSchema,
  GovernanceEventLinkSchema,
  MigrationEventLinkSchema,
  SourceEventLinkSchema,
  RedactionEventLinkBranchSchema,
  ErasureReferencesEventLinkSchema,
]);

/**
 * Present 关联体严格版：在判别联合之外统一执行 redaction 支的双 target 非空约束，
 * 保证 EventLinkBodySchema（所有生产/读取/导入/激活入口）都无法放过双空 redaction link。
 */
export const PresentEventLinkSchema = PresentEventLinkUnionSchema.refine(
  (link) => link.link_kind !== 'redaction' || redactionLinkHasTarget(link),
  { message: 'redaction link requires at least one of target_body_id/target_link_id' },
);
export type PresentEventLink = z.infer<typeof PresentEventLinkUnionSchema>;
export type EventLinkKind = PresentEventLink['link_kind'];
export const EventLinkKindEnum = z.enum([
  'lifecycle',
  'candidate',
  'conversation',
  'context',
  'governance',
  'migration',
  'source',
  'redaction',
  'erasure',
]);

/**
 * 已擦除关联体：只保留"这里曾有一支某类关联"的最小事实，
 * 不得保留 object_id/proposal_id/thread_id/turn_id/subject_ref/scope_ref/
 * idempotency_key/erasure_request_ref/provider/model 等任何关系字段。
 */
export const RedactedEventLinkSchema = z
  .object({
    /** 被擦除的是哪一支关联（无语义人生内容，仅形状标记） */
    link_kind: EventLinkKindEnum,
    link_status: z.literal('redacted'),
    event_id: Uuid,
    event_type: EventTypeEnum,
    redacted_at: Iso,
    /** 随机、无语义墓碑 token（非删除凭证、非 HMAC） */
    tombstone_token: Uuid,
  })
  .strict();
export type RedactedEventLink = z.infer<typeof RedactedEventLinkSchema>;

/**
 * 关联体总联合：present 七支 或 redacted 墓碑。
 * （外层用 z.union：present 侧自身按 link_kind 判别，redacted 按 link_status 判别，
 *   两层判别字段不同，zod 不支持嵌套判别联合作为同一 discriminator 的选项。）
 */
export const EventLinkBodySchema = z.union([PresentEventLinkSchema, RedactedEventLinkSchema]);
export type EventLinkBody = z.infer<typeof EventLinkBodySchema>;

/* ------------------------------------------------------------------ */
/* 可擦内容体 EventBody：present/redacted 判别联合                     */
/* ------------------------------------------------------------------ */

/** 真实内容体种类（'none' 只是内部分派信号，不允许出现在真实 EventBody 记录中） */
export const BodyKindEnum = z.enum([
  /** 完整对象快照（created / hard_deleted / confirmed） */
  'snapshot',
  /** 前后值增量（updated） */
  'delta',
  /** 提案完整快照（proposed） */
  'proposal',
  /** 旧内联事件迁移而来（D3a-3） */
  'legacy_inline',
]);
export type BodyKind = z.infer<typeof BodyKindEnum>;
/** 内部分派信号：无内容体；不允许出现在落盘记录 */
export type InternalBodyKind = BodyKind | 'none';

export const BodyStatusEnum = z.enum(['present', 'redacted', 'omitted_by_export']);
export type BodyStatus = z.infer<typeof BodyStatusEnum>;

const Sha256String = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const BodyFixedShape = {
  /** 随机定位符（新事件 uuid v4；历史迁移用 uuidv5 确定性派生）。只是 locator，不是凭证 */
  body_id: Uuid,
  event_id: Uuid,
  source_schema_version: z.string().min(1).max(80),
  created_at: Iso,
};

/** present 内容体：payload 非空、content_sha256 必填、redacted_at 显式 null */
export const PresentEventBodySchema = z
  .object({
    ...BodyFixedShape,
    body_kind: BodyKindEnum,
    /** 可擦正文负载（内容体是唯一允许承载对象快照/自由文本/文件名/内容哈希的地方） */
    payload: z.record(z.string(), z.unknown()),
    body_status: z.literal('present'),
    /** 规范化正文 SHA-256（与正文同生共死，擦除时一并摘除；不是防篡改边界），present 必填 */
    content_sha256: Sha256String,
    redacted_at: z.literal(null),
  })
  .strict();
export type PresentEventBody = z.infer<typeof PresentEventBodySchema>;

/** redacted 内容体：payload/哈希必须为 null，redacted_at 必填 */
export const RedactedEventBodySchema = z
  .object({
    ...BodyFixedShape,
    body_kind: BodyKindEnum,
    payload: z.literal(null),
    body_status: z.literal('redacted'),
    content_sha256: z.literal(null),
    redacted_at: Iso,
  })
  .strict();
export type RedactedEventBody = z.infer<typeof RedactedEventBodySchema>;

/**
 * omitted_by_export 内容体（D3a-2-hardening-2 P0-1）：portable 便携导出有意不携带
 * present 正文，导入时生成的**正式占位记录**。三态语义必须互不混淆：
 * - present：正文可读；
 * - redacted：已执行擦除，正文永不恢复（墓碑，承载"不复活"语义）；
 * - omitted_by_export：本次导出未携带正文——不可读，但**不是擦除**，
 *   同源 full_audit 包仍可补回；不保留 body_kind（便携包不知道原类型）、
 *   不保留内容哈希（避免低熵正文被字典猜测）。
 * 占位 body_id 由 event_id 确定性派生（见 import-triple.deriveImportOmittedBodyId），
 * 保证同一包重复导入幂等；created_at 取信封发生时间，不记录导入时刻。
 */
export const OmittedEventBodySchema = z
  .object({
    ...BodyFixedShape,
    body_status: z.literal('omitted_by_export'),
    payload: z.literal(null),
    content_sha256: z.literal(null),
    /** 省略来源档位（当前只可能是 portable_export） */
    omitted_by: z.literal('portable_export'),
  })
  .strict();
export type OmittedEventBody = z.infer<typeof OmittedEventBodySchema>;

export const EventBodySchema = z.discriminatedUnion('body_status', [
  PresentEventBodySchema,
  RedactedEventBodySchema,
  OmittedEventBodySchema,
]);
export type EventBody = z.infer<typeof EventBodySchema>;

/** 一次三层投影的结果（关联体/内容体均可缺省，但缺省状态必须与信封 has_* 一致） */
export interface EventTriple {
  envelope: MinimalEventEnvelope;
  link: EventLinkBody | null;
  body: EventBody | null;
}

/** staging 投影结果（信封序号未分配；D3a-3 历史迁移隔离区使用） */
export interface EventTripleDraft {
  envelope: UnsequencedEventDraft;
  link: EventLinkBody | null;
  body: EventBody | null;
}

/* ------------------------------------------------------------------ */
/* 导入对齐存根 ImportAlignmentStub（D3a-2-hardening-2 P0-2）          */
/* ------------------------------------------------------------------ */

/**
 * v4 三层导入的事件**没有、也不允许伪造**内联 LedgerEvent（评审 P0-2：
 * tripleToInlineSkeleton 会强转 source_class、缺体伪造 payload:{}、把 redacted link
 * 改写成新的 body_redacted 业务事件）。但 D3a-3 激活前，加载校验要求"每条信封都能
 * 在内联账本中找到对齐位置"。导入事件因此只登记无语义对齐存根：
 * - 只保留排序/对齐所需的最小信封投影，不含 object_id/thread_id/proposal_id/payload；
 * - getAllEvents()、业务投影、授权判断、提案逻辑一律不得读取存根；
 * - 文件端独立文件 event-alignment-stubs.json，Web 端并入 gp:event-erasable.stubs，
 *   内存端为独立 Map；D3a-3 激活后与内联账本一起退出历史舞台。
 */
export const ImportAlignmentStubSchema = z
  .object({
    /** 与信封 event_id 一致 */
    event_id: Uuid,
    /** 目标账本重分配后的 seq（与 envelope.ledger_seq 一致） */
    ledger_seq: z.number().int().nonnegative(),
    /** 来源包中的原始 seq（P0-4：源/目标序号分离，冲突比较不得拿它与目标 seq 比） */
    source_ledger_seq: z.number().int().nonnegative(),
    event_type_family: EventFamilyEnum,
    /** 仅白名单系统事件保留精确类型，其余为 null（与信封同值） */
    event_type_envelope_safe: EnvelopeSafeEventTypeEnum.nullable(),
    occurred_at: Iso,
    actor_class: ActorClassEnum,
    source_class: SourceClassEnum,
    /** 来源标记：当前只可能是 v4 导入 */
    origin: z.literal('v4_import'),
  })
  .strict();
export type ImportAlignmentStub = z.infer<typeof ImportAlignmentStubSchema>;

/* ------------------------------------------------------------------ */
/* 会话投影 DTO（D3a-3-2 hardening-2 P0-1）                             */
/*                                                                     */
/* 启动会话一次性下发给 renderer 的事件读模型。它**不是** EventTriple：  */
/* - envelope：最小信封，本身不含正文/关系，原样下发；                   */
/* - link：必要关联体（对象归属、changed_fields、幂等键等结构化关系，    */
/*   供计数/分组/去重）；                                               */
/* - body：只保留**状态字段**，绝不携带 payload（含自由文本 reason、     */
/*   before/after 快照、object）、content_sha256（正文指纹）、body_id、  */
/*   source_schema_version、created_at。                                */
/* 自由文本（reason 等）只在用户主动打开某对象历史时，经按对象限域的      */
/* projectObjectHistoryRows 返回，且长度受限；不存在按 body_id 取正文的  */
/* 通用通道。                                                           */
/* ------------------------------------------------------------------ */

/** 内容体三态（present/redacted/omitted_by_export）；none 表示该事件无内容体 */
export type SessionBodyStatus = 'present' | 'redacted' | 'omitted_by_export' | 'none';

/** 会话下发的内容体状态 DTO（无任何正文/指纹/定位符） */
export interface SessionEventBodyDTO {
  event_id: string;
  body_status: SessionBodyStatus;
  /** present 时为 Registry body_kind；其余状态为 null */
  body_kind: string | null;
  redacted_at: string | null;
  omitted_by: 'portable_export' | null;
}

/**
 * 会话下发的**关联体裁剪 DTO**（D3a-3-2 hardening-3 P1）。
 * 完整 EventLinkBody 不整支下发：治理支上的 subject_ref/scope_ref/decision/provider/model/
 * data_categories/classification_reason 等结构化关系能重新拼出"谁在何时做过哪类决定"，
 * 会话投影只保留 UI 列表/对账真正需要的最小字段：
 *  - object_id：按对象分组/计数（redacted 关联体已切断关系，恒为 null）；
 *  - event_type：历史行事件类型；
 *  - changed_fields：历史展示（Registry 已限制取值）；
 *  - idempotency_key：草稿/回执幂等对账。
 * 其余关系字段一律不下发；需要完整关联/正文时走按对象限域只读端口。
 */
export interface SessionEventLinkDTO {
  event_id: string;
  link_status: 'present' | 'redacted';
  link_kind: EventLinkKind;
  event_type: string | null;
  object_id: string | null;
  changed_fields: string[];
  idempotency_key: string | null;
  redacted_at: string | null;
}

const SessionEventLinkDTOSchema = z
  .object({
    event_id: Uuid,
    link_status: z.enum(['present', 'redacted']),
    link_kind: EventLinkKindEnum,
    event_type: z.string().max(60).nullable(),
    object_id: Uuid.nullable(),
    changed_fields: z.array(z.string().max(60)).max(128),
    idempotency_key: z.string().max(128).nullable(),
    redacted_at: Iso.nullable(),
  })
  .strict();

/** 关联体七支中携带 object_id 的支（migration/redaction 无对象归属，DTO 置 null） */
const LINK_KINDS_WITH_OBJECT: ReadonlySet<EventLinkKind> = new Set<EventLinkKind>([
  'lifecycle',
  'candidate',
  'conversation',
  'context',
  'governance',
]);

/** 把完整关联体投影为会话裁剪 DTO（不下发治理/敏感结构化关系） */
export function projectLinkForSession(link: EventLinkBody): SessionEventLinkDTO {
  const base = { event_id: link.event_id, link_kind: link.link_kind };
  if (link.link_status === 'redacted') {
    return SessionEventLinkDTOSchema.parse({
      ...base,
      link_status: 'redacted',
      // RedactedEventLink 保留封闭枚举事件类型，但不再保留任何对象/关系/idempotency 字段
      event_type: link.event_type ?? null,
      object_id: null,
      changed_fields: [],
      idempotency_key: null,
      redacted_at: link.redacted_at,
    });
  }
  const present = link as PresentEventLink;
  const objectId = LINK_KINDS_WITH_OBJECT.has(link.link_kind)
    ? ((present as { object_id?: string }).object_id ?? null)
    : null;
  const changed = Array.isArray((present as { changed_fields?: unknown }).changed_fields)
    ? ((present as { changed_fields: string[] }).changed_fields ?? [])
    : [];
  const idem =
    typeof (present as { idempotency_key?: unknown }).idempotency_key === 'string'
      ? ((present as { idempotency_key: string }).idempotency_key ?? null)
      : null;
  return SessionEventLinkDTOSchema.parse({
    ...base,
    link_status: 'present',
    event_type: present.event_type ?? null,
    object_id: objectId,
    changed_fields: changed,
    idempotency_key: idem,
    redacted_at: null,
  });
}

/** 会话下发的三层事件 DTO（独立类型，禁止冒充完整 EventTriple） */
export interface SessionEventTriple {
  envelope: MinimalEventEnvelope;
  link: SessionEventLinkDTO | null;
  body: SessionEventBodyDTO | null;
}

const SessionEventBodyDTOSchema = z
  .object({
    event_id: Uuid,
    body_status: z.enum(['present', 'redacted', 'omitted_by_export', 'none']),
    body_kind: z.string().max(40).nullable(),
    redacted_at: Iso.nullable(),
    omitted_by: z.literal('portable_export').nullable(),
  })
  .strict();

function sessionBodyStatus(body: EventBody | null): SessionBodyStatus {
  if (!body) return 'none';
  if (body.body_status === 'redacted') return 'redacted';
  if (body.body_status === 'omitted_by_export') return 'omitted_by_export';
  return 'present';
}

/** 把单个内容体投影为会话状态 DTO（剥离 payload/content_sha256/body_id 等全部正文材料） */
export function projectBodyForSession(body: EventBody | null): SessionEventBodyDTO | null {
  if (!body) return null;
  const status = sessionBodyStatus(body);
  const dto: SessionEventBodyDTO = {
    event_id: body.event_id,
    body_status: status,
    body_kind:
      status === 'present' && 'body_kind' in body && typeof (body as { body_kind?: unknown }).body_kind === 'string'
        ? ((body as { body_kind: string }).body_kind)
        : null,
    redacted_at: 'redacted_at' in body ? ((body as { redacted_at?: string | null }).redacted_at ?? null) : null,
    omitted_by: 'omitted_by' in body ? ((body as { omitted_by?: 'portable_export' | null }).omitted_by ?? null) : null,
  };
  return SessionEventBodyDTOSchema.parse(dto);
}

/** 把单个三层事件投影为会话 DTO（envelope + 裁剪 link DTO + 仅状态 body） */
export function projectTripleForSession(triple: EventTriple): SessionEventTriple {
  return {
    envelope: triple.envelope,
    link: triple.link ? projectLinkForSession(triple.link) : null,
    body: projectBodyForSession(triple.body),
  };
}

/** 批量会话投影（按 ledger_seq 升序） */
export function projectTriplesForSession(triples: EventTriple[]): SessionEventTriple[] {
  return [...triples]
    .sort((a, b) => a.envelope.ledger_seq - b.envelope.ledger_seq)
    .map(projectTripleForSession);
}

/* ------------------------------------------------------------------ */
/* 按对象历史投影（ObjectHistoryService 只读端口，D3a-3-2 hardening-2）  */
/*                                                                     */
/* 用户主动打开**某一具体对象**历史时才调用：按 object_id 严格限域，     */
/* 只返回展示行；reason 等自由文本长度受限，输入只接受对象 ID，绝不接受  */
/* body_id 通用取正文。本函数只在主进程/本地后端对完整三层运行，不进入    */
/* 启动会话下发链路。                                                   */
/* ------------------------------------------------------------------ */

/** 历史展示行里 reason 的最大长度（超出截断并标记，避免整库自由文本外泄） */
export const OBJECT_HISTORY_REASON_MAX_LEN = 280;

export interface ObjectHistoryRow {
  event_id: string;
  /** link.event_type ?? envelope.event_type_envelope_safe ?? event_type_family */
  event_type: string | null;
  occurred_at: string;
  actor_class: string;
  body_status: SessionBodyStatus;
  /** 字段名列表来自关联体（结构化、非自由正文） */
  changed_fields: string[];
  /** 自由文本理由，仅来自该对象 present 内容体，超长截断 */
  reason: string | null;
  reason_truncated: boolean;
  body_redacted: boolean;
}

function linkObjectId(link: EventLinkBody | null): string | null {
  if (!link || link.link_status !== 'present') return null;
  const v = (link as { object_id?: unknown }).object_id;
  return typeof v === 'string' ? v : null;
}

function capReason(raw: unknown): { reason: string | null; truncated: boolean } {
  if (typeof raw !== 'string' || raw.length === 0) return { reason: null, truncated: false };
  if (raw.length <= OBJECT_HISTORY_REASON_MAX_LEN) return { reason: raw, truncated: false };
  return { reason: raw.slice(0, OBJECT_HISTORY_REASON_MAX_LEN), truncated: true };
}

/**
 * 按对象 ID 投影历史展示行（严格 object scope）。
 * - 只保留 present link 且 object_id 严格相等的事件；关联体被擦除后不再归属任何对象；
 * - changed_fields 取自关联体；reason 只取自该事件 present 内容体 payload.reason，限长；
 * - 不返回 body_id/content_sha256/正文快照，也不提供按 body_id 读取；
 * - 入参 objectId 必须是合法 UUID，否则 fail-closed。
 */
export function projectObjectHistoryRows(triples: EventTriple[], objectId: string): ObjectHistoryRow[] {
  const parsedId = Uuid.safeParse(objectId);
  if (!parsedId.success) {
    throw new StorageError('ERR_PAYLOAD', 'object history 只接受合法对象 UUID，不接受 body_id 或其他定位符');
  }
  const rows: ObjectHistoryRow[] = [];
  for (const tr of [...triples].sort((a, b) => a.envelope.ledger_seq - b.envelope.ledger_seq)) {
    if (linkObjectId(tr.link) !== parsedId.data) continue;
    const env = tr.envelope;
    const link = tr.link as { event_type?: string; changed_fields?: unknown } | null;
    const status = sessionBodyStatus(tr.body);
    let changedFields: string[] = [];
    if (link && Array.isArray(link.changed_fields)) {
      changedFields = link.changed_fields.filter((f): f is string => typeof f === 'string');
    }
    let reason: string | null = null;
    let truncated = false;
    if (tr.body && tr.body.body_status === 'present') {
      const payload = (tr.body as { payload?: unknown }).payload as Record<string, unknown> | undefined;
      const capped = capReason(payload?.reason);
      reason = capped.reason;
      truncated = capped.truncated;
    }
    const eventType =
      (link && typeof link.event_type === 'string' && link.event_type) ||
      env.event_type_envelope_safe ||
      env.event_type_family;
    rows.push({
      event_id: env.event_id,
      event_type: eventType ?? null,
      occurred_at: env.occurred_at,
      actor_class: env.actor_class,
      body_status: status,
      changed_fields: changedFields,
      reason,
      reason_truncated: truncated,
      body_redacted: status === 'redacted',
    });
  }
  return rows;
}
