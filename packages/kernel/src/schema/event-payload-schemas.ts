/**
 * 事件负载严格输入 Schema（M3·D3a-0-hardening P0-3）。
 *
 * 每种**生产 payload 形状**都在此显式登记一个 .strict() Schema：
 * projectLegacyEvent 在三层投影**之前**必须先过对应 Schema 解析，
 * 未知字段 / 错误形状（如 created 夹带 before/after、data_consent 夹带
 * erasure_receipt 字段、exported.format 传任意用户文本）一律 fail-closed。
 *
 * 索引粒度：event_type + object_type（created/updated 跨域复用）；
 * governance 事件再按 governance_kind 判别。
 * 依据 D3a-0-hardening 评审 P0-3：Registry 从"允许键集合"升级为"严格事件 Schema"。
 */
import { z } from 'zod';
import { type EventType } from './events';
import { ObjectTypeEnum, type ObjectType } from './common';
import { StorageError } from '../storage/errors';

const Uuid = z.string().uuid();
const Iso = z.string().datetime();
const AnyRecord = z.record(z.string(), z.unknown());

/* ------------------------------- 通用封闭小结构 ------------------------------ */

const ProvenanceInputSchema = z
  .object({
    // 与 domain-conversation 生产口径对齐：用户 user、主进程内部记录 system、
    // 模型回复 model、工具结果 tool（不是 user/system/ai）
    source: z.enum(['user', 'system', 'ai', 'model', 'tool']),
    provider: z.string().max(120).nullable(),
    model: z.string().max(160).nullable(),
  })
  .strict();

const ChangedFields = z.array(z.string().max(60));

/* --------------------------- 成长对象生命周期形状 --------------------------- */

/** created（成长对象）：只允许 object，及 revision/supersede 关系之一 */
const GrowthCreatedInputSchema = z.union([
  z.object({ object: AnyRecord }).strict(),
  z.object({ object: AnyRecord, supersedes: Uuid }).strict(),
  z.object({ object: AnyRecord, revision_of: Uuid }).strict(),
]);

/** updated（成长对象）：before/after/changed_fields 必填；reason/reassign/completion 按事件显式允许 */
const GrowthUpdatedInputSchema = z
  .object({
    before: AnyRecord,
    after: AnyRecord,
    changed_fields: ChangedFields,
    /** 撤回理由等自由文本（进可擦内容体，逐事件显式允许；null=明确无理由也保留语义） */
    reason: z.string().max(4000).nullable().optional(),
    reassign: z.boolean().optional(),
    completion: z.boolean().optional(),
  })
  .strict();

const ArchivedInputSchema = z
  .object({ previous_status: z.string().max(40) })
  .strict()
  .or(z.object({}).strict());

const RestoredInputSchema = z.object({}).strict();

const SupersededInputSchema = z.union([
  z.object({ new_object_id: Uuid, old_object: AnyRecord }).strict(),
  z.object({ from_version: z.number().int().nonnegative(), series_id: Uuid }).strict(),
]);

const HardDeletedInputSchema = z
  .object({
    object_snapshot: AnyRecord,
    cascade_deleted_artifacts: z.array(Uuid).optional(),
    reason: z
      .enum(['用户行使数据主权，要求物理删除', '用户删除文档及派生物'])
      .optional(),
  })
  .strict();

/* ------------------------------ AI 候选四形状 ------------------------------ */

const ProposedInputSchema = z.object({ proposal: AnyRecord }).strict();
const ConfirmedInputSchema = z.object({ proposal_id: Uuid, object: AnyRecord }).strict();
const RejectedInputSchema = z.object({ proposal_id: Uuid, reason: z.string().max(4000) }).strict();
const DeferredInputSchema = z
  .object({
    proposal_id: Uuid,
    deferred_at: Iso,
    review_after: Iso,
    reason: z.string().max(4000).nullable(),
  })
  .strict();

/* ------------------------------ 文档链路三形状 ------------------------------ */

const DocumentImportedInputSchema = z
  .object({
    filename: z.string().max(400),
    // 粘贴文本导入时没有原始格式/文件大小（生产路径 importDocument 允许缺省）
    format: z.string().max(20).nullable().optional(),
    file_size: z.number().int().nonnegative().nullable().optional(),
    content_hash: z.string().max(128),
    heading_count: z.number().int().nonnegative(),
    paragraph_count: z.number().int().nonnegative(),
  })
  .strict();

const ArtifactGeneratedInputSchema = z
  .object({
    artifact_type: z.enum(['summary', 'knowledge_points', 'mindmap', 'other']),
    source_document_id: Uuid,
    model_used: z.string().max(160).nullable(),
    version: z.number().int().nonnegative(),
  })
  .strict();

const DerivedDeletedInputSchema = z
  .object({
    source_document_id: Uuid,
    reason: z.literal('原始文档删除，派生删除'),
    hard_delete: z.boolean(),
  })
  .strict();

/* ------------------------------- 导入导出形状 ------------------------------- */

const ExportedInputSchema = z
  .object({
    object_count: z.number().int().nonnegative(),
    event_count: z.number().int().nonnegative(),
    workspace_record_count: z.number().int().nonnegative().optional(),
    governance_record_count: z.number().int().nonnegative().optional(),
    format: z.enum(['json', 'markdown']),
    /** D3a-2 导出档位（v4）：portable 默认无内容体，full_audit 含 present 内容体 */
    export_mode: z.enum(['portable', 'full_audit']).optional(),
  })
  .strict();

const ImportedInputSchema = z
  .object({
    object_count: z.number().int().nonnegative().optional(),
    event_count: z.number().int().nonnegative().optional(),
    workspace_record_count: z.number().int().nonnegative().optional(),
    governance_record_count: z.number().int().nonnegative().optional(),
    format: z.enum(['json', 'markdown']).optional(),
  })
  .strict();

/* ------------------------------ redaction 形状 ------------------------------ */

/**
 * body_redacted 系统审计事件（D3a-4 redaction 原语产生，主进程内部）。
 * target_body_id（内容体随机 locator）与 target_link_id（= 被擦关联体所属原事件
 * event_id）皆可空，但至少一个非空；link-only 擦除时 target_body_id=null。
 * 该约束与 RedactionEventLinkSchema 外层 refine 双重执行，任一入口都不放过双空。
 */
const BodyRedactedInputSchema = z
  .object({
    target_body_id: z.string().min(1).max(160).nullable(),
    target_link_id: Uuid.nullable().optional(),
    erasure_request_ref: Uuid.nullable().optional(),
    redaction_id: Uuid,
    credential_alg_version: z.enum(['none', 'hmac-sha256-v1']).nullable().optional(),
  })
  .strict()
  .refine(
    (p) =>
      (typeof p.target_body_id === 'string' && p.target_body_id.length > 0) ||
      typeof p.target_link_id === 'string',
    { message: 'body_redacted requires at least one of target_body_id/target_link_id' },
  );

/**
 * erasure_references_unlinked 系统审计事件（D3b-0，主进程内部；D3b-1 hardening 增加
 * plan_commitment 必填）。入向引用解除与对象删除同事务；负载只含擦除请求定位符、
 * 解除计数、冻结计划承诺与凭证算法位，绝不含任何被删目标 ID/object_id
 * （目标身份不得经引用解除事件复活）。
 */
const ErasureReferencesUnlinkedInputSchema = z
  .object({
    erasure_request_ref: Uuid,
    unlinked_reference_count: z.number().int().nonnegative(),
    plan_commitment: z.string().regex(/^[0-9a-f]{64}$/),
    credential_alg_version: z.enum(['none', 'gp-erasure-hmac-v1']).nullable().optional(),
  })
  .strict();

/* ------------------------------ 对话工作空间形状 ----------------------------- */

const ThreadCreatedInputSchema = z.object({ entry_mode: z.string().max(40).nullable() }).strict();

const MessageCreatedInputSchema = z
  .object({
    thread_id: Uuid,
    role: z.enum(['user', 'assistant', 'tool']),
    provenance: ProvenanceInputSchema,
    turn_id: z.string().max(120).nullable(),
    reply_to: Uuid.nullable(),
    context_used_ref: z.string().max(160).nullable(),
  })
  .strict();

const TurnCreatedInputSchema = z.union([
  z
    .object({
      thread_id: Uuid,
      turn_id: z.string().max(120),
      turn_status: z.literal('queued'),
    })
    .strict(),
  z
    .object({
      thread_id: Uuid,
      turn_id: z.string().max(120),
      attempt: z.number().int().positive(),
      turn_status: z.literal('user_committed'),
      user_message_id: Uuid,
    })
    .strict(),
]);

const ThreadUpdatedInputSchema = z.union([
  z.object({ changed_fields: ChangedFields, message_count: z.number().int().nonnegative() }).strict(),
  z.object({ changed_fields: ChangedFields, to: z.literal('archived') }).strict(),
  z.object({ changed_fields: ChangedFields }).strict(),
]);

const TurnUpdatedInputSchema = z
  .object({
    turn_id: z.string().max(120),
    from: z.string().max(40),
    to: z.string().max(40),
    changed_fields: ChangedFields,
    user_message_id: Uuid.nullable().optional(),
    assistant_message_id: Uuid.nullable().optional(),
    request_id: z.string().max(160).nullable().optional(),
    error_code: z.string().max(120).nullable().optional(),
  })
  .strict();

/* -------------------------------- 情境形状 -------------------------------- */

const ContextCreatedInputSchema = z
  .object({
    scope_ref: z.string().min(1).max(160),
    origin: z.enum(['user_statement', 'source_material', 'ai_extract', 'summary']),
    status: z.string().max(40),
    memory_policy: z.enum(['temporary', 'candidate', 'long_term']),
    effective_sensitivity: z.enum(['public', 'personal', 'sensitive', 'restricted']),
    data_categories: z
      .array(
        z.enum(['ordinary', 'public_material', 'health', 'social', 'identity', 'finance', 'dialogue_raw']),
      )
      .max(24),
    is_current: z.boolean(),
    reference_kind: z.enum(['none', 'verbatim', 'excerpt', 'rewrite', 'ai_summary']),
    source_ref: Uuid.nullable(),
    is_ai_candidate: z.boolean(),
  })
  .strict();

const ContextUpdatedInputSchema = z
  .object({
    changed_fields: ChangedFields,
    scope_ref: z.string().min(1).max(160),
    superseded_context_id: Uuid.optional(),
    superseded_by: Uuid.optional(),
    effective_at: Iso.optional(),
    to: z.string().max(40).optional(),
    candidate_confirmed: z.boolean().optional(),
    edited: z.boolean().optional(),
    effective_sensitivity: z.enum(['public', 'personal', 'sensitive', 'restricted']).optional(),
  })
  .strict();

/* -------------------------------- 迁移形状 -------------------------------- */

/* ------------------- M4 步 2：来源证据 / 来源授权 事件负载 ------------------- */
// 纪律：证据内容（entries，规范化条目）与摘要（content_sha256）**绝不进事件**——
// 唯一权威副本在 source_evidence 对象上；事件只带登记元数据与状态变化。
// M4 收口 §3：display_name（文件名）等来源私有内容也不进事件——展示名只走主进程授权通道。

const SourceRegistrationEventCore = {
  source_id: z.string().min(1).max(200),
  content_version: z.string().regex(/^[0-9a-f]{64}$/),
  adapter: z.enum(['local-ics']),
  account_id: z.string().min(1).max(120),
  scopes: z.array(z.string().min(1).max(120)).min(1).max(20),
};

const SourceEvidenceCreatedInputSchema = z
  .object({
    ...SourceRegistrationEventCore,
    event_count: z.number().int().nonnegative(),
    char_count: z.number().int().nonnegative(),
  })
  .strict();

const SourceEvidenceUpdatedInputSchema = z
  .object({
    changed_fields: ChangedFields,
    source_id: z.string().min(1).max(200),
  })
  .strict();

const SourceAuthorizationCreatedInputSchema = z
  .object({
    ...SourceRegistrationEventCore,
    consent_state: z.enum(['granted', 'revoked']),
  })
  .strict();

const SourceAuthorizationUpdatedInputSchema = z
  .object({
    changed_fields: ChangedFields.optional(),
    source_id: z.string().min(1).max(200),
    consent_state: z.enum(['granted', 'revoked']).optional(),
    cleanup_state: z.enum(['none', 'pending', 'completed', 'failed']).optional(),
    error_code: z.string().max(160).nullable().optional(),
    /** 清理意图绑定的实际擦除请求 id（不透明审计标识；正文/文件名等私有内容仍绝不进事件）。 */
    erasure_request_id: z.string().uuid().nullable().optional(),
    /**
     * P12 三态正交：连接开关（active↔disabled）是可逆的治理侧状态，
     * 不含日历标题/文件名等私有内容，可进事件账本供审计；与授权/清理正交。
     */
    connection_state: z.enum(['active', 'disabled']).optional(),
  })
  .strict();

const MigrationCreatedInputSchema = z
  .object({ current_stage: z.string().max(60), policy_version: z.string().max(40) })
  .strict();

const MigrationUpdatedInputSchema = z
  .object({
    from: z.string().max(60),
    to: z.string().max(60),
    kind: z.enum(['forward', 'fail', 'retry', 'rollback', 'finish-rollback', 'init']),
    version: z.number().int().nonnegative(),
    rollback_kind: z.enum(['pre_cutover', 'post_cutover_compensation']).nullable().optional(),
    error_code: z.string().max(120).optional(),
    error_step: z.string().max(200).optional(),
  })
  .strict();

/* ------------------------------- 擦除请求形状 ------------------------------- */

const ErasureRequestCreatedInputSchema = z
  .object({
    request_status: z.enum([
      'recorded',
      'withdrawn',
      'processing',
      'completed',
      'partially_completed',
      'failed',
    ]),
    execution_availability: z.enum([
      'unavailable_until_d3b',
      'requires_migration_and_activation',
      'time_range_policy_v2_unavailable',
      'ready',
      'available',
    ]),
    hard_delete: z.boolean(),
    scope_kind: z.enum(['single_object', 'conversation_thread', 'global', 'time_range']),
    subject_ref: z.string().min(1).max(160),
    target_kinds: z.array(z.string().max(60)).max(40),
    expanded_target_kinds: z.array(z.string().max(60)).max(40),
    coverage_matrix_version: z.string().max(40),
    target_policy_version: z.string().max(40),
    cutoff_generation: z.number().int().nonnegative().nullable().optional(),
    cutoff_event_seq: z.number().int().nonnegative().nullable().optional(),
    // D3b 执行期字段（created 形态通常缺省；processing/recovery 更新时携带）
    execution_state: z.enum(['recovery_required']).nullable().optional(),
    evidence_ref: z.string().max(260).nullable().optional(),
    // D3b-2 执行版本/计划承诺（登记 created 恒 execution_version=0、承诺缺省）
    execution_version: z.number().int().nonnegative().optional(),
    execution_plan_commitment: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  })
  .strict();

/* -------------------------------- 治理五支 -------------------------------- */

const GovernanceBaseShape = {
  subject_ref: z.string().min(1).max(160),
  scope_ref: z.string().min(1).max(160),
  decision: z.string().min(1).max(120),
  effective_at: Iso,
  expires_at: Iso.nullable().optional(),
  revoked_at: Iso.nullable().optional(),
  policy_version: z.string().max(40),
  context_receipt_ref: z.string().max(160).nullable().optional(),
  declared_sensitivity: z.enum(['low', 'personal', 'sensitive']).optional(),
  effective_sensitivity: z.enum(['low', 'personal', 'sensitive']).optional(),
  classification_reason: z.string().max(800).optional(),
};

const DataConsentGovernanceInputSchema = z
  .object({
    ...GovernanceBaseShape,
    governance_kind: z.literal('data_consent'),
    provider: z.string().max(80).optional(),
    model: z.string().max(120).optional(),
    data_categories: z.array(z.string().max(60)).max(16).optional(),
    memory_policy: z.enum(['temporary', 'candidate', 'long_term']).optional(),
  })
  .strict();

const MemoryPolicyGovernanceInputSchema = z
  .object({
    ...GovernanceBaseShape,
    governance_kind: z.literal('memory_policy'),
    policy: z.enum(['temporary', 'candidate', 'long_term']),
  })
  .strict();

const ExitChoiceGovernanceInputSchema = z
  .object({
    ...GovernanceBaseShape,
    governance_kind: z.literal('exit_choice'),
    choice: z.string().min(1).max(120),
    choice_scope: z.enum(['candidate', 'thread', 'subject']),
  })
  .strict();

/** governance 事件形态的擦除请求（与 created 形态字段一致但判别字段不同） */
const ErasureRequestGovernanceInputSchema = z
  .object({
    governance_kind: z.literal('erasure_request'),
    subject_ref: z.string().min(1).max(160),
    scope_ref: z.string().min(1).max(160),
    request_status: z.enum([
      'recorded',
      'withdrawn',
      'processing',
      'completed',
      'partially_completed',
      'failed',
    ]),
    execution_availability: z.enum([
      'unavailable_until_d3b',
      'requires_migration_and_activation',
      'time_range_policy_v2_unavailable',
      'ready',
      'available',
    ]),
    hard_delete: z.boolean(),
    scope_kind: z.enum(['single_object', 'conversation_thread', 'global', 'time_range']),
    target_kinds: z.array(z.string().max(60)).max(40),
    expanded_target_kinds: z.array(z.string().max(60)).max(40),
    coverage_matrix_version: z.string().max(40),
    target_policy_version: z.string().max(40),
    cutoff_generation: z.number().int().nonnegative().nullable().optional(),
    cutoff_event_seq: z.number().int().nonnegative().nullable().optional(),
    // D3b 执行期字段
    execution_state: z.enum(['recovery_required']).nullable().optional(),
    evidence_ref: z.string().max(260).nullable().optional(),
    // D3b-2 执行版本/计划承诺（prepare CAS 后随治理事件携带）
    execution_version: z.number().int().nonnegative().optional(),
    execution_plan_commitment: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  })
  .strict();

const ErasureReceiptGovernanceInputSchema = z
  .object({
    governance_kind: z.literal('erasure_receipt'),
    subject_ref: z.string().min(1).max(160),
    scope_ref: z.string().min(1).max(160),
    outcome: z.enum(['success', 'partial', 'failed']),
    erased_at: Iso,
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
      .min(1)
      .max(200),
    backup_handling: z.string().min(1).max(4000),
    verification: z.string().min(1).max(4000),
    policy_version: z.string().max(40),
    effective_sensitivity: z.enum(['low', 'public', 'personal', 'sensitive', 'restricted']),
  })
  .strict();

/** governance 按 governance_kind 严格判别：data_consent 夹带 erasure_receipt 字段必被拒 */
const GovernanceInputSchema = z.discriminatedUnion('governance_kind', [
  DataConsentGovernanceInputSchema,
  MemoryPolicyGovernanceInputSchema,
  ExitChoiceGovernanceInputSchema,
  ErasureRequestGovernanceInputSchema,
  ErasureReceiptGovernanceInputSchema,
]);

/* ------------------------------ created/updated 路由 ------------------------------ */

/* M4 步 4A 知识枝条：content-free 负载（卡片 3.3：事件正文不得复制知识正文、原文摘录或实践结果） */
const KnowledgeUnitCreatedInputSchema = z
  .object({
    knowledge_kind: z.enum(['fact', 'concept', 'method', 'viewpoint', 'question', 'term']),
    source_document_ids: z.array(z.string().uuid()).min(1).max(20),
  })
  .strict();
const KnowledgeUnitUpdatedInputSchema = z
  .object({
    changed_fields: z.array(z.string().max(60)).min(1).max(20),
    knowledge_status: z.enum(['confirmed', 'superseded', 'expired']).optional(),
    version: z.number().int().positive().optional(),
    counter_evidence_target_id: z.string().uuid().optional(),
  })
  .strict();
const KnowledgeCollectionCreatedInputSchema = z
  .object({
    title: z.string().max(300).optional(),
    member_count: z.number().int().nonnegative().default(0),
  })
  .strict();
const KnowledgeCollectionUpdatedInputSchema = z
  .object({
    added_knowledge_unit_id: z.string().uuid().optional(),
    removed_knowledge_unit_id: z.string().uuid().optional(),
    member_count: z.number().int().nonnegative().optional(),
  })
  .strict();
const KnowledgePracticeCreatedInputSchema = z
  .object({
    knowledge_unit_id: z.string().uuid(),
    action_id: z.string().uuid(),
    reflection_id: z.string().uuid().optional(),
    practice_status: z.enum(['tried', 'contextually_effective', 'revised_by_evidence']),
  })
  .strict();

const WORKSPACE_TYPES = new Set(['conversation_thread', 'message', 'conversation_turn']);

function createdSchemaFor(objectType: string): z.ZodTypeAny {
  if (WORKSPACE_TYPES.has(objectType)) {
    if (objectType === 'conversation_thread') return ThreadCreatedInputSchema;
    if (objectType === 'message') return MessageCreatedInputSchema;
    return TurnCreatedInputSchema;
  }
  if (objectType === 'context_input') return ContextCreatedInputSchema;
  if (objectType === 'migration_ledger') return MigrationCreatedInputSchema;
  if (objectType === 'erasure_request') return ErasureRequestCreatedInputSchema;
  // M4 步 2：来源证据 / 来源授权（元数据负载，正文不进事件）
  if (objectType === 'source_evidence') return SourceEvidenceCreatedInputSchema;
  if (objectType === 'source_authorization') return SourceAuthorizationCreatedInputSchema;
  // M4 步 4A：知识枝条（content-free 负载，正文/摘录/实践结果不进事件）
  if (objectType === 'knowledge_unit') return KnowledgeUnitCreatedInputSchema;
  if (objectType === 'knowledge_collection') return KnowledgeCollectionCreatedInputSchema;
  if (objectType === 'knowledge_practice') return KnowledgePracticeCreatedInputSchema;
  // 其余 12 成长对象
  if ((ObjectTypeEnum.options as readonly string[]).includes(objectType)) return GrowthCreatedInputSchema;
  throw new StorageError('ERR_EVENT_UNREGISTERED', `created 事件未登记的 object_type: ${objectType}`);
}

function updatedSchemaFor(objectType: string): z.ZodTypeAny {
  if (objectType === 'conversation_thread') return ThreadUpdatedInputSchema;
  if (objectType === 'conversation_turn') return TurnUpdatedInputSchema;
  if (objectType === 'context_input') return ContextUpdatedInputSchema;
  if (objectType === 'migration_ledger') return MigrationUpdatedInputSchema;
  // M4 步 2：来源证据 / 来源授权（元数据负载，正文不进事件）
  if (objectType === 'source_evidence') return SourceEvidenceUpdatedInputSchema;
  if (objectType === 'source_authorization') return SourceAuthorizationUpdatedInputSchema;
  // M4 步 4A：知识枝条（content-free 负载）
  if (objectType === 'knowledge_unit') return KnowledgeUnitUpdatedInputSchema;
  if (objectType === 'knowledge_collection') return KnowledgeCollectionUpdatedInputSchema;
  if (objectType === 'knowledge_practice') {
    throw new StorageError('ERR_EVENT_UNREGISTERED', `knowledge_practice 不存在合法 updated 负载形状`);
  }
  if (WORKSPACE_TYPES.has(objectType)) {
    // message 当前没有 updated 生产者；显式拒绝而非开放兜底
    throw new StorageError('ERR_EVENT_UNREGISTERED', `message 不存在合法 updated 负载形状`);
  }
  if (objectType === 'erasure_request') {
    throw new StorageError('ERR_EVENT_UNREGISTERED', `erasure_request 不存在合法 updated 负载形状`);
  }
  if ((ObjectTypeEnum.options as readonly string[]).includes(objectType)) return GrowthUpdatedInputSchema;
  throw new StorageError('ERR_EVENT_UNREGISTERED', `updated 事件未登记的 object_type: ${objectType}`);
}

const FIXED_INPUT_SCHEMAS: Partial<Record<EventType, z.ZodTypeAny>> = {
  archived: ArchivedInputSchema,
  soft_deleted: ArchivedInputSchema,
  restored: RestoredInputSchema,
  superseded: SupersededInputSchema,
  hard_deleted: HardDeletedInputSchema,
  proposed: ProposedInputSchema,
  confirmed: ConfirmedInputSchema,
  rejected: RejectedInputSchema,
  deferred: DeferredInputSchema,
  document_imported: DocumentImportedInputSchema,
  artifact_generated: ArtifactGeneratedInputSchema,
  derived_deleted: DerivedDeletedInputSchema,
  exported: ExportedInputSchema,
  imported: ImportedInputSchema,
  body_redacted: BodyRedactedInputSchema,
  erasure_references_unlinked: ErasureReferencesUnlinkedInputSchema,
};

/**
 * 投影前强制解析事件负载。任何不匹配都转稳定错误码，错误信息不带负载正文。
 * 返回解析后的纯净负载（zod 不剥离 strict 已知字段；仅做形状校验）。
 */
export function parseEventPayloadInput(
  eventType: EventType,
  objectType: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  let schema: z.ZodTypeAny;
  if (eventType === 'created' || eventType === 'updated') {
    schema = eventType === 'created' ? createdSchemaFor(objectType) : updatedSchemaFor(objectType);
  } else if (eventType === 'governance') {
    schema = GovernanceInputSchema;
  } else {
    const fixed = FIXED_INPUT_SCHEMAS[eventType];
    if (!fixed) {
      throw new StorageError('ERR_EVENT_UNREGISTERED', `事件类型 ${eventType} 未登记严格输入 Schema`);
    }
    schema = fixed;
  }
  const result = schema.safeParse(payload ?? {});
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path?.join('.') || '(root)';
    throw new StorageError(
      'ERR_EVENT_UNKNOWN_FIELD',
      `事件负载形状不符合 ${eventType}/${objectType} 登记 Schema：${path} ${first?.message ?? ''}`,
    );
  }
  return result.data as Record<string, unknown>;
}

/** 供测试/自检：对象类型是否属于 created/updated 跨域路由覆盖范围 */
export function isRoutedObjectType(objectType: ObjectType | string): boolean {
  return (
    WORKSPACE_TYPES.has(objectType) ||
    objectType === 'context_input' ||
    objectType === 'migration_ledger' ||
    objectType === 'erasure_request' ||
    (ObjectTypeEnum.options as readonly string[]).includes(objectType)
  );
}
