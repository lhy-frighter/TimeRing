/**
 * D3b 擦除维护事务的最小 journal 信封与（待密封的）计划体 Schema（设计 v0.2.1 收口⑦、§6）。
 *
 * 边界：
 * - journal 只保存最小信封（version/phase/request_id/plan_body_ref/plan_body_commitment/时间），
 *   目标 ID、备份 ID、归档映射等敏感关系全部进入 safeStorage 加密的 ErasurePlanBody；
 * - 文件端与 Web 端共用同一严格解析函数（固定包装版本、外层/data 双 .strict），
 *   无包装、错版本、未知字段、非法 phase、空 ID 一律 malformed fail-closed，不抛、不删坏件；
 * - 与 ledger activation journal 相互独立：擦除期间 ledger_mode 始终 triple_authoritative 不变；
 * - committed journal 仅过渡凭证：重启重验通过后安全、幂等删除，删除成功才开放业务写。
 *
 * D3b-0 只定义 Schema 与纯分类；实际密封/落盘/删除在 D3b-2/4。
 */
import { z } from 'zod';
import { ErasureQuarantinePlanSchema } from './quarantine-settlement';
import { canonicalJson, sha256Bytes } from '../storage/receipt';
import { StorageError } from '../storage/errors';
import {
  ARCHIVE_PURPOSES,
  ErasureArchivePlanSchema,
  ErasurePlaintextLocatorsSchema,
  registerErasurePlanBodyVerifier,
} from './archive-settlement';
import {
  ErasureCacheLocatorsSchema,
  CACHE_LOCATOR_KIND_ORDER,
  CACHE_LOCATOR_GAP_KINDS,
  CACHE_EVIDENCE_GAP_SCHEMA,
  CACHE_GAP_NOT_MATERIALIZED,
  CACHE_GAP_NO_PROVIDER,
  CACHE_GAP_LEGACY_NO_LOCATOR,
  VIEW_CACHE_EMPTY_COMMITMENT,
  // D3b-6-5：workspace_content 独立冻结定位符
  // M4 最终复验：恢复读取兼容旧四类 locator（盘上原形二选一）
  PersistedWorkspaceLocatorsSchema,
  type CacheEvidenceGap,
} from './erasure-closure';

const Uuid = z.string().uuid();
/**
 * D3b-6-5b hardening P1：权威 ISO 校验器。
 *
 * `z.string().datetime()` 同时做正则与**日历合法性**校验（`2026-99-99T99:99:99Z`
 * 会被拒），比手写正则严格。`Iso` 此前是模块私有常量，runtime 的 `ticket.now`
 * 校验改用它，避免两处时间口径漂移。
 */
export const Iso = z.string().datetime();
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const NonNegInt = z.number().int().nonnegative();

/** g1 逐目标冻结 disposition（非 blocking；与 event_content event_ids 1:1） */
export const RedactionFrozenDispositionEnum = z.enum([
  'redact_body_and_link',
  'redact_link_only',
  'already_redacted',
  'target_omitted',
  'nothing_to_redact',
]);
export type RedactionFrozenDisposition = z.infer<typeof RedactionFrozenDispositionEnum>;

export const ERASURE_JOURNAL_ENVELOPE_VERSION = 1 as const;

/** 擦除事务阶段：prepared 可 abort；committing/committed 只能 resume/repair，禁止 abort */
export const ErasureJournalPhaseEnum = z.enum(['prepared', 'committing', 'committed']);
export type ErasureJournalPhase = z.infer<typeof ErasureJournalPhaseEnum>;

/** journal 内层数据（.strict；无任何目标身份枚举） */
export const ErasureJournalDataSchema = z
  .object({
    phase: ErasureJournalPhaseEnum,
    erasure_request_id: Uuid,
    /**
 * 加密 PlanBody 的定位符（D3b-2 v0.2.2 冻结）：只允许 A/B 双槽固定根文件名
 * `erasure-plan-a.enc` / `erasure-plan-b.enc`，journal 原子切换命名槽是唯一提交点；
 * 禁止目录分隔符、..、盘符/前导斜杠、UUID 后缀等任何其他形态。
 */
    plan_body_ref: z
      .string()
      .min(1)
      .max(260)
      .regex(/^erasure-plan-[ab]\.enc$/),
    /**
     * 活动槽密文原文的承诺（SHA-256，密文意外损坏检测；非真实性证明，HMAC 在 Receipt）。
     * 三层承诺之 L3 plan_body_commitment：journal↔命名槽完整性、重密封旧承诺 CAS；
     * 旧字段名 plan_commitment 已废弃，出现即按 JOURNAL_UNREADABLE fail-closed。
     */
    plan_body_commitment: Hex64,
    /**
     * v0.2.3（方案 A）：本次执行尝试的 PlanBody **基线版本 n**（非敏感、不可变整数）。
     * createPreparedJournal 时写入（= 密封槽时的请求 execution_version），phase 翻转、
     * 槽切换与任何重密封都不得更改；它是 openSlot 的 AAD 版本唯一来源——bootstrap/
     * coordinator 一律据此解密，不再用请求当前版本，也不做“先试 n、失败再试 n-1”的
     * 双密钥试探。
     * 版本关系（冻结）：prepared 待 begin 时 body.execution_version(=n) === request.version；
     * begin 后 request.version=n+1，而槽 AAD 与 body.execution_version 恒保持基线 n
     * （abort tuple 时 body.version+1===request.version）。
     */
    plan_body_baseline: NonNegInt,
    created_at: Iso,
    updated_at: Iso,
  })
  .strict();
export type ErasureJournalData = z.infer<typeof ErasureJournalDataSchema>;

/** 文件端外层包装 {version, data}（与 activation journal 文件端同构但版本独立） */
export const ErasureJournalFileEnvelopeSchema = z
  .object({ version: z.literal(ERASURE_JOURNAL_ENVELOPE_VERSION), data: ErasureJournalDataSchema })
  .strict();
/** Web 端外层包装 {v, data} */
export const ErasureJournalWebEnvelopeSchema = z
  .object({ v: z.literal(ERASURE_JOURNAL_ENVELOPE_VERSION), data: ErasureJournalDataSchema })
  .strict();

export type ErasureJournalEvidence =
  | { ok: true; phase: ErasureJournalPhase; erasure_request_id: string; data: ErasureJournalData }
  | { ok: false; reason: 'JOURNAL_UNREADABLE' };

/**
 * 严格解析 journal 原文（文件/Web 共用）。只读、不抛、不删除坏件：
 * 无包装、错误版本、外层/data 未知字段、非法 phase、空/非法 ID 全部 JOURNAL_UNREADABLE。
 */
export function parseErasureJournalEvidence(
  raw: unknown,
  wrapper: 'file' | 'web',
): ErasureJournalEvidence {
  const schema =
    wrapper === 'file' ? ErasureJournalFileEnvelopeSchema : ErasureJournalWebEnvelopeSchema;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'JOURNAL_UNREADABLE' };
  const data = parsed.data.data;
  return { ok: true, phase: data.phase, erasure_request_id: data.erasure_request_id, data };
}

/* ------------------------------ 待密封计划体 ------------------------------ */

const ErasureCutoffSchema = z
  .object({ event_seq: NonNegInt, generation: NonNegInt })
  .strict();
const ErasureHeadSchema = z
  .object({ generation: NonNegInt, next_event_seq: NonNegInt })
  .strict();
const ErasureScopeDescriptorSchema = z
  .object({
    scope_kind: z.enum(['single_object', 'conversation_thread', 'global', 'time_range']),
    subject_ref: z.string().min(1).max(200).optional(),
    thread_id: Uuid.optional(),
  })
  .strict();

/**
 * 入向引用解除指令（计划期冻结，崩溃恢复必须执行同一计划而非重新扫描）。
 * set_null：单值引用置 null（不得携带 remove_ids）；
 * remove_array_members：从数组容器移除冻结的目标成员集合（remove_ids 必填且非空，
 *   恢复时不得重新扫描引用得出新集合）。
 */
const ErasureUnlinkSetNullSchema = z
  .object({
    object_id: Uuid,
    field: z.string().min(1).max(120),
    action: z.literal('set_null'),
    container: z.literal('single').optional(),
  })
  .strict();
const ErasureUnlinkRemoveArraySchema = z
  .object({
    object_id: Uuid,
    field: z.string().min(1).max(120),
    action: z.literal('remove_array_members'),
    container: z.literal('array'),
    /** 冻结的待移除目标成员（UUID）；必填非空，崩溃恢复据此执行，缺则拒绝整份计划体 */
    remove_ids: z.array(Uuid).min(1).max(10000),
  })
  .strict();
const ErasureUnlinkInstructionSchema = z.discriminatedUnion('action', [
  ErasureUnlinkSetNullSchema,
  ErasureUnlinkRemoveArraySchema,
]);

const ErasurePlanTargetGroupSchema = z
  .object({
    group: z.string().min(1).max(80),
    kinds: z.array(z.string().min(1).max(80)).max(64),
    object_ids: z.array(Uuid).max(10000),
    expected_count: NonNegInt,
    // 完整执行定位符（键必填、数组可空）：计划必须显式冻结"此处无"，
    // 崩溃恢复据此执行原计划，缺键即拒绝（不得留待恢复时重新扫描得出新集合）
    event_ids: z.array(Uuid).max(10000),
    command_keys: z.array(z.string().min(1).max(160)).max(10000),
    draft_ids: z.array(Uuid).max(10000),
    unlink_instructions: z.array(ErasureUnlinkInstructionSchema).max(10000),
    // 阶段 2 业务擦除的完整定位符（崩溃重放据此重建结果，不重扫已删候选/reminder）
    proposal_ids: z.array(Uuid).max(10000),
    reminder_keys: z.array(z.string().min(1).max(160)).max(10000),
  })
  .strict();
/** target_groups 单条目冻结 Schema（D3b-6-0 直接复用；不得在同构副本里另写一份） */
export { ErasurePlanTargetGroupSchema };
/** 入向引用解除指令冻结判别联合（D3b-6-0 直接复用；不得在同构副本里另写一份） */
export { ErasureUnlinkInstructionSchema };

/** quarantine 定位符（目标 ID 只允许出现在加密计划体中） */
const ErasureQuarantineLocatorSchema = z
  .object({
    kind: z.string().min(1).max(80),
    ref: z.string().min(1).max(260),
  })
  .strict();

/**
 * 阶段位图：11 个显式阶段，崩溃恢复据此判断从何处续跑（全部 boolean，缺省即未完成）。
 */
export const ERASURE_PLAN_STAGES = [
  'plan_committed',
  'business_erased',
  'events_redacted',
  'commands_tombstoned',
  'caches_and_derivatives_cleared',
  'backups_settled',
  'archives_settled',
  'quarantine_cleaned',
  'governance_self_cleaned',
  'evidence_and_receipt_committed',
  'journal_committed',
] as const;
export type ErasurePlanStage = (typeof ERASURE_PLAN_STAGES)[number];

const stageShape: Record<ErasurePlanStage, z.ZodBoolean> = Object.fromEntries(
  ERASURE_PLAN_STAGES.map((s) => [s, z.boolean()]),
) as Record<ErasurePlanStage, z.ZodBoolean>;

/* ------------------------- v0.2.2 严格 stage_results ------------------------- */

/** 阶段 3 redaction 固定批大小（冻结于计划，纳入 execution 承诺） */
export const ERASURE_REDACTION_BATCH_SIZE = 200 as const;

/** 阶段 2 草稿闭包双模式（§4.1.3） */
export const ErasureDraftsModeEnum = z.enum(['subset_filter', 'global_file_delete']);
export type ErasureDraftsMode = z.infer<typeof ErasureDraftsModeEnum>;

/** 阶段 1 plan_committed 结果：初始槽 a 一次密封落定，journal prepared 后不再回改 */
const PlanCommittedResultSchema = z
  .object({
    /** 门内密封槽 a 时取得的冻结时间（不是 journal rename 后的时间） */
    prepared_at: Iso,
    journal_phase: z.literal('prepared'),
  })
  .strict();

/** 阶段 2 business_erased 结果（计数以冻结 expected_count 为账实基准） */
const BusinessErasedResultSchema = z
  .object({
    completed_at: Iso,
    /** = preallocated_events.business_audit_event_id */
    audit_event_id: Uuid,
    audit_event_seq: NonNegInt,
    objects_removed: NonNegInt,
    proposals_removed: NonNegInt,
    reminders_removed: NonNegInt,
    unlinked_reference_count: NonNegInt,
    /** 本次收敛是否为重放零写入 */
    replayed: z.boolean(),
    drafts: z
      .object({
        mode: ErasureDraftsModeEnum,
        file_present_at_plan: z.boolean(),
        /** global 记 plan 时全量快照 ID；subset 为键链命中集合，可为空 */
        planned_ids: z.array(Uuid).max(120),
        deleted_ids: z.array(Uuid).max(10000),
        already_absent_ids: z.array(Uuid).max(10000),
        /** 无法证明归属、保留未删的草稿计数（hard_delete 下不允许 >0） */
        unattributed_left: NonNegInt,
      })
      .strict(),
    /**
     * W4：临时工作台会话收敛结果（growth-data/workbench-sessions.json）。
     * 计划内 drafts_plan.workbench_plan 在场时必填其执行对账；缺席 = 不在范围。
     * `.optional()` 仅为向后兼容旧回执。
     */
    workbench_sessions: z
      .object({
        mode: ErasureDraftsModeEnum,
        file_present_at_plan: z.boolean(),
        planned_ids: z.array(Uuid).max(120),
        deleted_ids: z.array(Uuid).max(10000),
        already_absent_ids: z.array(Uuid).max(10000),
        unattributed_left: NonNegInt,
      })
      .strict()
      .optional(),
    /**
     * P2-2：长期场景实例与运行摘要收敛结果（growth-data/scene-instances.json）。
     * 计划内 drafts_plan.scene_instance_plan 在场时必填其执行对账；缺席 = 不在范围。
     * `.optional()` 仅为向后兼容旧回执。
     */
    scene_instances: z
      .object({
        mode: ErasureDraftsModeEnum,
        file_present_at_plan: z.boolean(),
        planned_ids: z.array(Uuid).max(120),
        deleted_ids: z.array(Uuid).max(10000),
        already_absent_ids: z.array(Uuid).max(10000),
        unattributed_left: NonNegInt,
        /** 连带删除的运行摘要 ID（删实例即删其运行历史） */
        deleted_summary_ids: z.array(Uuid).max(20000).optional(),
      })
      .strict()
      .optional(),
    /**
     * P5：能力证据集收敛结果（growth-data/capability-evidence.json）。
     * 计划内 drafts_plan.capability_evidence_plan 在场时必填其执行对账；缺席 = 不在范围。
     * `.optional()` 仅为向后兼容旧回执。
     */
    capability_evidence: z
      .object({
        mode: ErasureDraftsModeEnum,
        file_present_at_plan: z.boolean(),
        planned_ids: z.array(Uuid).max(120),
        deleted_ids: z.array(Uuid).max(10000),
        already_absent_ids: z.array(Uuid).max(10000),
        unattributed_left: NonNegInt,
        /** 摘引用的条目数（来源被擦但集合与判断保留）；旧回执无此键 */
        detached_item_count: NonNegInt.optional(),
      })
      .strict()
      .optional(),
    /**
     * P8：跨场景多视角汇总收敛结果（growth-data/scene-synthesis.json）。
     * 计划内 drafts_plan.scene_synthesis_plan 在场时必填其执行对账；缺席 = 不在范围。
     * `.optional()` 仅为向后兼容旧回执。
     */
    scene_synthesis: z
      .object({
        mode: ErasureDraftsModeEnum,
        file_present_at_plan: z.boolean(),
        planned_ids: z.array(Uuid).max(120),
        deleted_ids: z.array(Uuid).max(10000),
        already_absent_ids: z.array(Uuid).max(10000),
        unattributed_left: NonNegInt,
        /** 摘掉的视角卡数（场景被擦但汇总仍 ≥2 视角）；旧回执无此键 */
        dropped_view_count: NonNegInt.optional(),
        /** 清掉文本的引用数（被擦对象出现在视角卡里）；旧回执无此键 */
        scrubbed_ref_count: NonNegInt.optional(),
      })
      .strict()
      .optional(),
    head_before: ErasureHeadSchema,
    head_after: ErasureHeadSchema,
    /**
     * D3b-6-5 P0-1：`workspace_content` 组**独立核验证据**（不替代 authoritative 结果，
     * 是本组自己的封位凭证）。`.optional()` 仅为向后兼容（legacy 计划无本组定位符）；
     * 新计划必须显式写入——否则说明 executor 从未被协调器调用（正是复判抓到的缺口）。
     */
    workspace_content: z
      .object({
        thread_count: NonNegInt,
        object_count: NonNegInt,
        verified_empty: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** 阶段 3 events_redacted 单批结果（批次冻结 redaction_id，审计 ID 取预分配切片） */
const RedactionBatchResultSchema = z
  .object({
    batch_index: NonNegInt,
    /** 冻结于 PlanBody 的批次 redaction_id（必须是 UUID，与 redaction_batch_ids 对齐） */
    redaction_id: Uuid,
    /** = preallocated_events.redaction_audit_event_ids 的对齐切片 */
    audit_event_ids: z.array(Uuid).max(10000),
    changed: NonNegInt,
    already_redacted: NonNegInt,
    target_omitted: NonNegInt,
    nothing: NonNegInt,
    head_after: ErasureHeadSchema,
  })
  .strict();

const EventsRedactedResultSchema = z
  .object({
    completed_at: Iso,
    batches: z.array(RedactionBatchResultSchema).max(10000),
    /** 冻结计划全部批次完成才允许该结果成员出现 */
    cursor_done: z.literal(true),
  })
  .strict();

/** 阶段 4 commands_tombstoned 结果 */
const CommandsTombstonedResultSchema = z
  .object({
    completed_at: Iso,
    tombstoned_count: NonNegInt,
    already_erased_count: NonNegInt,
    /** 无法归属键 blocking 时阶段不得完成、不允许写结果成员，故恒 false */
    unmapped_blocked: z.literal(false),
  })
  .strict();

/**
 * 阶段 5 缓存/派生清理结果（封闭枚举，去重）。
 * D3b-6-5b：枚举值由 `CACHE_LOCATOR_KIND_ORDER` 派生（单一来源，避免第二份字面量）。
 */
export const ErasureClearedCacheKindEnum = z.enum([...CACHE_LOCATOR_KIND_ORDER]);
export type ErasureClearedCacheKind = z.infer<typeof ErasureClearedCacheKindEnum>;
/**
 * D3b-6-5b：阶段 5 逐类可核验证据（v0.3 §6）。
 * **只记录执行结果**，绝不参与 prepare 的 `plan_bound`（含静态门：
 * `executionPlanFromPlanBody` / `isGroupPlanBound` 不得引用本字段）。
 *
 * hardening P0-3（复判）：真实类的 `after_commitment` **不再是 nullable 的任意 64hex**，
 * 而是**冻结为固定空态承诺字面量**。
 * 旧实现允许 `null`，配合"verifier 只核 `ok=true`"，会产出
 * "阶段 5 已封位、但之后无法生成合法 cache_terminal"的半提交现场。
 * 该常量由 erasure-closure 单一来源提供（经 kernel-main-entry 中转避免循环导入）。
 */
const CacheKindRealEvidenceSchema = z
  .object({
    changed: z.boolean(),
    verified_empty: z.literal(true),
    // 三方锁定值：executor 回执、活体 verifier 回报、权威 cache_terminal Schema
    // 必须逐字一致；不匹配即拒，不存在静默存 null 的路径。
    after_commitment: z.literal(VIEW_CACHE_EMPTY_COMMITMENT),
  })
  .strict();
const CacheKindGapEvidenceSchema = z
  .object({
    changed: z.literal(false),
    /**
     * gap 原因：复用 `CACHE_EVIDENCE_GAP_SCHEMA`（**权威单一来源**，定义在
     * erasure-closure）——此前本文件与 terminal 侧各写一份相同字面量，值虽一致
     * 却非单一来源，未来仍可能重复漂移。
     */
    evidence_gap: CACHE_EVIDENCE_GAP_SCHEMA,
  })
  .strict();
/**
 * D3b-6-5b hardening P0（复判第三批后）：`per_kind_evidence` 由
 * `z.record(CacheKindEvidenceSchema)` 改为**五键 `.strict()` 对象**。
 *
 * 旧实现用同一个普通 union（见 `CacheKindRealEvidenceSchema` /
 * `CacheKindGapEvidenceSchema`）解析全部五个值，于是权威 Schema 仍接受：
 *  - `view_cache` 伪装成 gap（终验会**跳过唯一真实缓存副本**并可能先签
 *    completed，之后写 sentinel 才失败 → "请求已 completed、收敛无法继续"）；
 *  - 新计划（`cache_locators` 在场）四类使用 `legacy_soft_no_prepare_locator`；
 *  - gap 类反过来伪装成真实 `verified_empty` 证据。
 *
 * 键位即类别，结构上杜绝错位：
 *  - `view_cache` 键**只能**用真实 evidence（承诺固定为空态值）；
 *  - 其余四键**只能**用 gap evidence。
 * 两个单类 Schema 仍各自导出/复用，但**不再有"五键共用一个 union"的组合**。
 */
const PerKindEvidenceSchema = z
  .object({
    view_cache: CacheKindRealEvidenceSchema,
    session_projection: CacheKindGapEvidenceSchema,
    derived_index: CacheKindGapEvidenceSchema,
    export_cache: CacheKindGapEvidenceSchema,
    coordinator_temp: CacheKindGapEvidenceSchema,
  })
  .strict();

/**
 * 计划变体与 gap 枚举的绑定（**跨字段**，故不能放在 `PerKindEvidenceSchema` 内）。
 *
 * - `cache_locators` **在场**（新计划）：四类 gap 必须为 `no_production_provider`
 *   （prepare 期冻结的 locator 声明本类无生产证据源）；
 * - `cache_locators` **缺席**（legacy-soft）：四类 gap 必须为
 *   `legacy_soft_no_prepare_locator`。
 *
 * 新计划不得借 legacy 变体掩盖"prepare 期就该证明的缺口"，legacy 也不得冒充
 * 新计划——两者是两个不同事实。
 */
const CachesClearedResultBase = z
  .object({
    completed_at: Iso,
    cleared: z.array(ErasureClearedCacheKindEnum).max(16),
    /**
     * D3b-6-5b hardening：逐类可核验证据，**五键 `.strict()` 对象**（键位即类别）。
     */
    per_kind_evidence: PerKindEvidenceSchema.optional(),
  })
  .strict();

/**
 * D3b-6-5b-2 hardening P0：阶段 5 结果按**计划变体**解析的入口（单一裁决点）。
 *
 * **三值变体**（v0.2 §9.1，取代 v0.3 的 `hasCacheLocators` 二值）：
 *
 * | variant | 判定条件 | 四类 gap 期望值 | 用途 |
 * |---|---|---|---|
 * | `new` | `cache_locators` 在场且四类为 `not_materialized` | `not_materialized` | hard-delete 能力证明 |
 * | `legacy_absent` | `cache_locators` **字段缺席** | `legacy_soft_no_prepare_locator` | 仅恢复既有 soft |
 * | `legacy_old_gap` | 字段**在场**但四类恰为旧 `no_production_provider` | `no_production_provider` | **仅** `hard_delete=false` 窄兼容续跑 |
 *
 * 为什么必须三值而不是二值（v0.2 §4.1）：legacy 旧声明是"字段在场但值为旧值"，
 * 既不能走新计划路径（那要求 `not_materialized`），也不能走字段缺席路径
 * （字段明明在场）。二值模型会把合法 soft 续跑误判为新计划而 fail-closed，
 * **人为锁死**可续跑现场。
 *
 * `cache_locators` 是否在场、四类取值是**结果对象之外**的跨字段事实，故不能在
 * `CachesClearedResultSchema` 内部判定。旧实现因此漏掉了整类绑定：
 * 但用 `z.record(普通 union)` 解析五个值时，`view_cache` 伪装成 gap、
 * 新计划用 legacy gap、gap 类伪装真实证据**全部被接受**——而
 * `terminalVerify` 对任何 `evidence_gap` 都跳过，于是"唯一真实缓存副本被跳过
 * 签 completed、之后写哨兵才失败"的半提交现场可存在。
 *
 * 现在结构上不可能错位：`PerKindEvidenceSchema` 是五键 `.strict()` 对象，
 * 键位即类别（view_cache 只能真实、其余四键只能 gap）；gap 取值再由本入口
 * 按计划变体裁决。**协调器与终验都必须经此入口，不得各自判断。**
 */
export const CacheClearedVariantEnum = z.enum(['new', 'legacy_absent', 'legacy_old_gap']);
export type CacheClearedVariant = z.infer<typeof CacheClearedVariantEnum>;

/** 变体 → 四类 gap 期望值（单一映射，不得在两处各写判断） */
export function cacheClearedExpectedGap(variant: CacheClearedVariant): CacheEvidenceGap {
  switch (variant) {
    case 'new': return CACHE_GAP_NOT_MATERIALIZED;
    case 'legacy_absent': return CACHE_GAP_LEGACY_NO_LOCATOR;
    case 'legacy_old_gap': return CACHE_GAP_NO_PROVIDER;
    default: return CACHE_GAP_NOT_MATERIALIZED;
  }
}

export const cachesClearedResultForPlan = (opts: { variant: CacheClearedVariant }) => {
  const expected = cacheClearedExpectedGap(opts.variant);
  const variantLabel = {
    new: 'cache_locators 在场且四类为 not_materialized（新计划）',
    legacy_absent: 'cache_locators 字段缺席（legacy-soft）',
    legacy_old_gap: '字段在场但四类为旧 no_production_provider（legacy 窄兼容）',
  }[opts.variant];
  return CachesClearedResultBase.superRefine((v, ctx) => {
    const pe = v.per_kind_evidence;
    // hardening P0（复判第五批）：**缺整个 evidence 必须拒绝，不得直接 return**。
    // 旧实现在 `!pe` 时 early-return，于是 `{ completed_at, cleared: [] }`
    // 被新计划与 legacy **两个变体入口同时接受**——"阶段 5 封位前单一裁决入口
    // 阻止非法态落位"因此形同虚设：接受了一个后续必然进入 recovery 的
    // 半提交结果（terminalVerify 会拒，但那已是下游而非裁决点）。
    // base Schema 仍保持 optional 以解析历史 PlanBody；**封位与终验一律走本入口**。
    if (!pe) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `阶段 5 结果缺 per_kind_evidence（${variantLabel}），拒绝通过权威裁决入口`,
      });
      return;
    }
    if (v.cleared.length !== 1 || v.cleared[0] !== 'view_cache') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'cleared 必须恰为唯一具备真实证据的 view_cache（实为 ' + v.cleared.join(',') + '）',
      });
    }
    for (const kind of CACHE_LOCATOR_GAP_KINDS) {
      const actual = pe[kind].evidence_gap;
      if (actual !== expected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${variantLabel} 时 ${kind} 的 evidence_gap 必须为 '${expected}'（实为 '${actual}'）`,
        });
      }
    }
  });
};

/**
 * 阶段 5 结果的基础 Schema（**不含**变体绑定，`per_kind_evidence` 保持 optional）。
 *
 * 其目的是**解析历史 PlanBody**：早期已封位现场可能没有 `per_kind_evidence`，
 * 封版解析需兼容。故本 Schema 绝不可作为封位或终验的门槛。
 *
 * 规则：**任何封位（阶段 5 写入）与终验都必须走 `cachesClearedResultForPlan`**
 * ——那才会因"缺整个 evidence"而拒绝。若在封位/终验路径看到直接引用本 Schema，
 * 应视为缺陷。
 */
export const CachesClearedResultSchema = CachesClearedResultBase;

/* ------------------------- D3b-3 阶段 6–8 结果（v0.2.2 §9） ------------------------- */

/** 阶段 6 backups_settled 结果（registry 已耐久提交 + 明文删除 manifest 收敛） */
const BackupsSettledResultSchema = z
  .object({
    completed_at: Iso,
    /** 统一 erasure_credential_id（与 D3b-4 Evidence/Receipt 同一 ID） */
    credential_id: Uuid,
    revoked_backup_ids: z.array(Uuid).max(10000),
    revoked_count: NonNegInt,
    backup_registry_committed_sha256: Hex64,
    delete_manifest_commitment: Hex64,
    plaintext_deleted_count: NonNegInt,
    active_remaining: NonNegInt,
  })
  .strict()
  .refine((r) => r.revoked_count === r.revoked_backup_ids.length, {
    message: 'revoked_count 必须等于 revoked_backup_ids.length',
  });

const ArchiveSettledPurposeSchema = z
  .object({
    purpose: z.enum(['gp-legacy-inline-archive', 'gp-migration-provenance']),
    kind: z.enum(['revoke_whole', 'reseed_filtered', 'none']),
    old_key_id: z.string().min(1).max(160),
    new_key_id: z.string().min(1).max(160).nullable(),
    new_ciphertext_sha256: Hex64.nullable(),
    removed_count: NonNegInt,
  })
  .strict();

/** 阶段 7 archives_settled 结果（不可变 manifest 已落、current pointer 已切） */
const ArchivesSettledResultSchema = z
  .object({
    completed_at: Iso,
    /**
     * D3b-4 hardening P0-3：归档组判别位。
     * - 'settled'：双 purpose 已结算（per_purpose 必填 2 条）；
     * - 'absent'：扫描证明迁移归档组从未建立，无副本可处置（per_purpose 为空数组）。
     * 禁止用 per_purpose=2 条 none 冒充"已结算"——那会让原文仍在却显示完成。
     */
    archive_group: z.enum(['settled', 'absent']).default('settled'),
    settlement_id: Uuid.nullable(),
    settlement_manifest_sha256: Hex64.nullable(),
    per_purpose: z.array(ArchiveSettledPurposeSchema).max(2),
    /** hard_delete 双 purpose 同事务吊销 */
    double_revoked: z.boolean(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    const expected = ['gp-legacy-inline-archive', 'gp-migration-provenance'];
    if (r.archive_group === 'absent') {
      // 组不存在：不得携带任何 purpose 结果，也不得声称吊销
      if (r.per_purpose.length !== 0) issue('archive_group=absent 时 per_purpose 必须为空');
      if (r.settlement_id !== null || r.settlement_manifest_sha256 !== null) {
        issue('archive_group=absent 时不得有 settlement 身份/承诺');
      }
      if (r.double_revoked) issue('archive_group=absent 不得声称 double_revoked');
      return;
    }
    // settled：per_purpose 恰好 2 条、固定顺序、purpose 唯一
    if (r.settlement_id === null || r.settlement_manifest_sha256 === null) {
      issue('archive_group=settled 必须携带 settlement_id 与 manifest 承诺');
    }
    if (r.per_purpose.length !== 2) issue('archive_group=settled 时 per_purpose 必须恰好 2 条');
    const got = r.per_purpose.map((p) => p.purpose);
    if (new Set(got).size !== 2 || got.some((p, i) => p !== expected[i])) {
      issue('per_purpose 必须按固定 purpose 顺序排列且 purpose 唯一');
    }
    // double_revoked 当且仅当两个 purpose 均 revoke_whole
    const revokeCount = r.per_purpose.filter((p) => p.kind === 'revoke_whole').length;
    if (r.double_revoked !== (revokeCount === 2)) {
      issue('double_revoked 必须等于两个 purpose 均 revoke_whole');
    }
  });

/** quarantine 终态：重密封后文件（执行期密文 SHA）或整包删除 absence 标记 */
const QuarantineAfterSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('file'), quarantine_file_sha256: Hex64 })
    .strict(),
  z
    .object({ kind: z.literal('absence'), quarantine_absence_marker: Hex64 })
    .strict(),
]);

/** 阶段 8 quarantine_cleaned 结果（双承诺：records 承诺 + 执行期文件 SHA/absence） */
const QuarantineCleanedResultSchema = z
  .object({
    completed_at: Iso,
    records_removed: NonNegInt,
    remaining_count: NonNegInt,
    whole_deleted: z.boolean(),
    /** D3b-4 hardening：隔离区扫描证明该组从未建立（与"删掉了整包"严格区分） */
    group_absent: z.boolean(),
    resealed: z.boolean(),
    /** prepare 对过滤后规范明文 records 的承诺（规避 AEAD 随机性） */
    expected_after_records_commitment: Hex64,
    quarantine_after: QuarantineAfterSchema,
  })
  .strict()
  .superRefine((r, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    // whole_deleted 与 resealed 不可同真
    if (r.whole_deleted && r.resealed) issue('whole_deleted 与 resealed 不可同时为 true');
    const after = r.quarantine_after;
    if (r.whole_deleted) {
      // whole_deleted → absence 终态、remaining_count=0、未 resealed
      if (after.kind !== 'absence') issue('whole_deleted 必须对应 absence 终态');
      if (r.remaining_count !== 0) issue('whole_deleted 后 remaining_count 必须为 0');
    }
    if (r.group_absent) {
      // 组不存在：absence 终态、未 resealed、剩余 0，且**不得**声称删了整包
      if (r.whole_deleted || r.resealed || r.remaining_count !== 0 || after.kind !== 'absence') {
        issue('group_absent=true 要求 whole_deleted=false/resealed=false/remaining_count=0 且 absence 终态');
      }
    } else if (after.kind === 'absence') {
      // absence ↔ whole_deleted 且未 resealed
      if (!r.whole_deleted || r.resealed) issue('absence 终态必须 whole_deleted 且未 resealed');
    } else {
      // file ↔ 非 whole_deleted
      if (r.whole_deleted) issue('file 终态不得 whole_deleted');
    }
  });

/**
 * stage_results（v0.2.2 §2.5 + D3b-3 §9）：落地阶段 1–8 的成员形状，9–11 键仍不允许出现
 * （D3b-4 立法时以设计修订扩展）。位图⇔结果互证由 PlanBody refine 强制。
 */
const GovernanceSelfCleanedResultSchema = z
  .object({
    completed_at: Iso,
    /** 治理自清理 redact 的请求自身治理事件 ID（= PlanBody 冻结的 governance_self_cleanup_event_ids） */
    redacted_event_ids: z.array(Uuid).max(10000),
    /** 请求对象当前态 subject_ref/reason 是否已清除 */
    request_state_cleared: z.boolean(),
  })
  .strict();

const EvidenceAndReceiptCommittedResultSchema = z
  .object({
    completed_at: Iso,
    receipt_id: Uuid,
    receipt_ref: z.string().min(1).max(260),
    evidence_ref: z.string().min(1).max(260),
    /** hard_delete：EvidenceBody DEK 已吊销（Receipt 初始稳定态 = evidence_revoked） */
    evidence_dek_revoked: z.boolean(),
    hmac_key_id: z.string().min(1).max(160),
  })
  .strict();

const JournalCommittedResultSchema = z
  .object({
    completed_at: Iso,
    /** 收敛重验：应擦尽擦、凭证可验、四路径不复活 全部通过 */
    reverify_passed: z.boolean(),
    /** PlanBody DEK 吊销成功 */
    plan_body_dek_revoked: z.boolean(),
    /** journal/plan body 密文文件物理删除（尽力；失败只记诊断） */
    journal_deleted: z.boolean(),
    plan_body_deleted: z.boolean(),
    /** 维护锁解除 */
    maintenance_released: z.boolean(),
  })
  .strict();

export const ErasureStageResultsSchema = z
  .object({
    plan_committed: PlanCommittedResultSchema.optional(),
    business_erased: BusinessErasedResultSchema.optional(),
    events_redacted: EventsRedactedResultSchema.optional(),
    commands_tombstoned: CommandsTombstonedResultSchema.optional(),
    caches_and_derivatives_cleared: CachesClearedResultSchema.optional(),
    backups_settled: BackupsSettledResultSchema.optional(),
    archives_settled: ArchivesSettledResultSchema.optional(),
    quarantine_cleaned: QuarantineCleanedResultSchema.optional(),
    /** D3b-4 立法：阶段 9–11 结果成员（此前位图必须 false） */
    governance_self_cleaned: GovernanceSelfCleanedResultSchema.optional(),
    evidence_and_receipt_committed: EvidenceAndReceiptCommittedResultSchema.optional(),
    journal_committed: JournalCommittedResultSchema.optional(),
  })
  .strict();
export type ErasureStageResults = z.infer<typeof ErasureStageResultsSchema>;

/** 可携带 stage_result 的阶段（D3b-4 立法：9–11 解禁，成员形状已定义） */
export const STAGE_RESULT_KEYS = [
  'plan_committed',
  'business_erased',
  'events_redacted',
  'commands_tombstoned',
  'caches_and_derivatives_cleared',
  'backups_settled',
  'archives_settled',
  'quarantine_cleaned',
  'governance_self_cleaned',
  'evidence_and_receipt_committed',
  'journal_committed',
] as const satisfies readonly ErasurePlanStage[];

/* --------------------------- v0.2.1 预分配事件身份 --------------------------- */

/**
 * preallocated_events（§2.7）：prepare 门内一次性冻结全部审计/生命周期事件 ID，
 * 阶段执行器只消费冻结 ID，不再 randomUUID；任何 ID 被换即 execution 承诺不符。
 */
export const PreallocatedEventsSchema = z
  .object({
    /** prepare 时在门内按 erasure_request.id 精确定位的既有请求治理事件 ID */
    existing_request_governance_event_ids: z.array(Uuid).max(10000),
    request_processing_event_id: Uuid,
    request_completed_event_id: Uuid,
    request_failed_event_id: Uuid,
    abort_recorded_event_id: Uuid,
    abort_withdrawn_event_id: Uuid,
    /** 阶段 2 唯一 erasure_references_unlinked（count=0 也一条） */
    business_audit_event_id: Uuid,
    /** 与冻结 redaction 目标定位符逐一对齐（already/omitted/nothing 目标不消费） */
    redaction_audit_event_ids: z.array(Uuid).max(100000),
  })
  .strict();
export type PreallocatedEvents = z.infer<typeof PreallocatedEventsSchema>;

/* ----------------------- D3b-2 完整冻结执行计划（§2.2 L2） ----------------------- */

/** 无法归属命令键策略（Q9；冻结于计划，纳入 execution 承诺） */
export const ErasureUnmappedKeysPolicyEnum = z.enum([
  'blocking',
  'tombstone_all_confirmed',
]);
export type ErasureUnmappedKeysPolicy = z.infer<typeof ErasureUnmappedKeysPolicyEnum>;

/** 草稿/临时会话闭包计划成员（同一形状：mode + 在场性 + 计划快照 + 未归属计数）。 */
export const ErasureTempClosurePlanMemberSchema = z
  .object({
    mode: ErasureDraftsModeEnum,
    file_present_at_plan: z.boolean(),
    /** global=plan 时全量快照 ID；subset 为归属命中集合，允许空数组 */
    planned_ids: z.array(Uuid).max(120),
    /** subset 下无法归属、留给 TTL 兜底的 live 记录数 */
    unattributed_count: NonNegInt,
  })
  .strict();
export type ErasureTempClosurePlanMember = z.infer<typeof ErasureTempClosurePlanMemberSchema>;

/** 草稿闭包冻结计划（§4.1.3；global 记全量快照，subset 记键链命中集合；无草稿工作传 null） */
export const ErasureDraftsPlanSchema = ErasureTempClosurePlanMemberSchema.extend({
  /**
   * W4：临时工作台会话（workbench_session kind）冻结计划。仅在请求范围覆盖
   * workbench_session 时产出（global → global_file_delete；子集 → 按会话引用归属）；
   * 缺席 = 不在范围，执行侧零动作。旧计划体无此字段仍合法。
   */
  workbench_plan: ErasureTempClosurePlanMemberSchema.nullable().optional(),
  /**
   * P2-2：长期场景实例与运行摘要（growth-data/scene-instances.json）冻结计划。
   * 实例是长期对象（无 TTL），因此 subset 归属覆盖**全部在盘实例**；
   * 删除实例时连带删除其运行摘要（同档同闭包）。缺席 = 不在范围，执行侧零动作。
   */
  scene_instance_plan: ErasureTempClosurePlanMemberSchema.nullable().optional(),
  /**
   * P5：能力证据集（growth-data/capability-evidence.json）冻结计划。
   * 证据集是用户自己的判断（无 TTL）。subset 的两件事是分开的：
   *  - `planned_ids`（删集合）只按 goal_id 归属——擦目标才连证据集一起删；
   *  - `detach_practice_ids`（摘引用）列出本次要置空的 practice 引用，
   *    集合与其它条目留着（与 knowledge_collection.member_unit_ids 同一语义）。
   * 缺席 = 不在范围，执行侧零动作。
   */
  capability_evidence_plan: ErasureTempClosurePlanMemberSchema.extend({
    /** 只摘引用不删集合的 practice ID；旧计划无此键 */
    detach_practice_ids: z.array(Uuid).max(10000).optional(),
  }).nullable().optional(),
  /**
   * P8：跨场景多视角汇总（growth-data/scene-synthesis.json）。
   *
   * 汇总无 TTL（用户问过的问题不是临时物）。三件事分开，不混：
   *  - `planned_ids`（删整份）：**只有** instance_ids 归属——场景被擦后剩余视角 <2，
   *    这份「多视角汇总」不再成立，留着会让用户以为还有别的视角可看；
   *  - `dropped_instance_ids`（摘视角）：场景被擦但汇总仍 ≥2 视角 → 摘掉对应视角卡与 ID；
   *  - `scrub_object_ids`（清文本）：被擦对象出现在 evidence/judgment 里 → 清 title 与
   *    summary_excerpt。**不能让被擦内容的文本在本文件里存活**；引用留着，读取时判 invalid。
   * 三者都只凭结构化 ID 求交。缺席 = 不在范围，执行侧零动作。
   */
  scene_synthesis_plan: ErasureTempClosurePlanMemberSchema.extend({
    /** 只摘视角不删整份的 instance ID；旧计划无此键 */
    dropped_instance_ids: z.array(Uuid).max(10000).optional(),
    /** 只清文本不删引用的对象 ID；旧计划无此键 */
    scrub_object_ids: z.array(Uuid).max(10000).optional(),
  }).nullable().optional(),
});
export type ErasureDraftsPlan = z.infer<typeof ErasureDraftsPlanSchema>;

/** 覆盖矩阵冻结描述（target/expanded kinds、矩阵与策略版本、hard_delete） */
export const ErasureCoverageSchema = z
  .object({
    target_kinds: z.array(z.string().min(1).max(80)).min(1).max(32),
    expanded_target_kinds: z.array(z.string().min(1).max(80)).max(64),
    coverage_matrix_version: z.string().min(1).max(40),
    target_policy_version: z.string().min(1).max(40),
    hard_delete: z.boolean(),
  })
  .strict();
export type ErasureCoverage = z.infer<typeof ErasureCoverageSchema>;

/**
 * 完整冻结执行计划（execution 承诺的唯一严格输入，.strict）。
 * 覆盖请求/执行版本、scope/cutoff、覆盖矩阵、全部目标组定位符、备份/归档/quarantine、
 * 治理自清理、预分配事件、草稿计划、Q9 策略、固定批大小 200 与每批冻结 redaction_id（UUID）、
 * 嵌套 business_plan_commitment。任何未知字段、非法定位符、批大小≠200、非 UUID 批次 ID
 * 一律 parse 失败 fail-closed。
 */
export const ErasureExecutionPlanSchema = z
  .object({
    erasure_request_id: Uuid,
    /**
     * 统一 erasure_credential_id（与 D3b-4 Evidence/Receipt 同一 ID；§2.1）。
     * 可选以兼容 frozen D3b-2 PlanBody（无此字段，往返不增键）；D3b-3 真实计划
     * 必填，联合验收 acceptArchiveSettlement 只从验证后的 PlanBody 提取该身份。
     */
    erasure_credential_id: Uuid.optional(),
    /** 请求执行版本（登记=0；prepare 后 0→1；每次重 prepare +1） */
    execution_version: NonNegInt,
    scope_descriptor: ErasureScopeDescriptorSchema,
    cutoff: ErasureCutoffSchema,
    coverage: ErasureCoverageSchema,
    /** 全部目标组定位符（对象/事件/命令键/草稿/解除指令，冻结顺序，不排序） */
    target_groups: z.array(ErasurePlanTargetGroupSchema).max(64),
    candidate_backup_ids: z.array(z.string().min(1).max(160)).max(10000),
    archive_purposes: z
      .array(z.enum(['gp-legacy-inline-archive', 'gp-migration-provenance']))
      .max(8),
    /**
     * 完整归档冻结计划（双 purpose；§2.3），纳入 execution 承诺。
     * 可选（非 default）：已封板 D3b-2 路径的 PlanBody 无此字段，解析后保持
     * undefined，密封/解封的 JSON 往返不新增键（undefined 不进 JSON），保证与
     * 原文逐字段一致；canonical 承诺同样丢弃 undefined。D3b-3 真实计划显式提供
     * 完整双 purpose 数组，联合验收 acceptArchiveSettlement 强制其完整、与 manifest
     * 一致，且 commit-forward 只消费其返回值；缺字段（undefined）/空数组均无法结算。
     */
    archive_plan: ErasureArchivePlanSchema.optional(),
    quarantine_locators: z.array(ErasureQuarantineLocatorSchema).max(1000),
    /**
     * D3b-4 补 D3b-3 §8.1：quarantine 完整前后像 + 逐 locator 处置 + 双承诺。
     * .optional() 为向后兼容（已封板 D3b-2 PlanBody 无此键，往返不新增键）；
     * **执行期强制在场**——阶段 8 缺它即 fail-closed，绝不允许"现场现算"替代冻结计划。
     */
    quarantine_plan: ErasureQuarantinePlanSchema.optional(),
    /**
     * D3b-6-1 closeout P0-2 补 D3b-3 §2 签认：**冻结的明文/临时/恢复副本 locator 全集**。
     * `.optional()` 仅为向后兼容（更早的 PlanBody 无此键，往返不新增键）；**新 prepare
     * 必须显式写入**（空数组 = 可信扫描器已运行并证明无副本），**hard_delete 的 backup
     * 组 plan_bound 要求该键真实在场**——不得以"字段缺失"冒充"已扫描为空"。
     * 纳入 execution 承诺；copy-group-settlement 执行期不再把缺失降级为空数组。
     */
    plaintext_temp_recovery_locators: ErasurePlaintextLocatorsSchema.optional(),
    /**
     * D3b-6-5b（设计 v0.3）：`derived_index_and_cache` 组的 **prepare 期冻结缓存定位符全集**。
     * `.optional()` 仅为向后兼容（legacy-soft 历史计划无此键，往返不新增键）；
     * **新 prepare 必须显式写入完整五类清单**（Schema 层 `ErasureCacheLocatorsSchema`
     * 强制恰含五类、无重复、固定 canonical 顺序），因此"字段缺席"只代表历史计划。
     * **hard_delete 要求该键真实在场**（缺 scanner/executor/verifier/定位符任一 → 零写入拒绝），
     * 不得以"字段缺失"冒充"已扫描为空"。纳入 execution 承诺。
     */
    cache_locators: ErasureCacheLocatorsSchema.optional(),
    /**
     * D3b-6-5（设计 v0.3）：`workspace_content` 组的 **prepare 期独立冻结定位符**。
     * `.optional()` 仅为向后兼容（legacy-soft 历史计划无此键，往返不新增键）；
     * **新 prepare 必须显式写入恰一条**（五类 kinds 固定顺序 + 承诺由内容重算），
     * 因此"字段缺席"只代表历史计划。
     * **hard_delete 要求该键真实在场**（缺 scanner/executor/verifier/定位符任一
     * → 零写入拒绝），不得以"字段缺失"冒充"已扫描为空"。纳入 execution 承诺。
     *
     * **恢复读取口径（M4 最终复验）**：接受**合法旧四类**（`bbcee1d` 及更早密封
     * 落盘）或**严格新五类**——盘上原形是哪种就按哪种解析（不预先改字段），
     * 从而 execution commitment 始终按盘上原形重算。运行时需要五类视图时由
     * `deriveRuntimeWorkspaceLocators` 派生（只活在运行时，不写回密封计划）。
     */
    workspace_locator: PersistedWorkspaceLocatorsSchema.optional(),
    /** 请求自身治理自清理事件 ID（收口④，不受业务 cutoff 约束） */
    governance_self_cleanup_event_ids: z.array(Uuid).max(10000),
    preallocated_events: PreallocatedEventsSchema,
    drafts_plan: ErasureDraftsPlanSchema.nullable(),
    unmapped_keys_policy: ErasureUnmappedKeysPolicyEnum,
    /** 固定 ERASURE_REDACTION_BATCH_SIZE=200，任何其他值即非法计划 */
    redaction_batch_size: z.literal(ERASURE_REDACTION_BATCH_SIZE),
    /** 每批冻结的 redaction_id（必须全部为 UUID；批数为 0 时空数组） */
    redaction_batch_ids: z.array(Uuid).max(100000),
    /** 每批 changed 目标数（no-op 不消费审计 ID）；用于按批切分冻结审计 ID，和=审计总数 */
    redaction_batch_changed_counts: z.array(NonNegInt).max(100000),
    /** g1 中 disposition 为 changed（redact_*）的目标 event_id，按 g1 顺序；逐一对齐审计 ID */
    redaction_changed_event_ids: z.array(Uuid).max(100000),
    /** g1 逐目标 disposition（与 event_ids 1:1，含 no-op）；恢复时活体核对实际态==冻结 disposition */
    redaction_target_dispositions: z.array(RedactionFrozenDispositionEnum).max(100000),
    /** 嵌套的 D3b-1 业务子计划承诺（64hex） */
    business_plan_commitment: Hex64,
  })
  .strict();
export type ErasureExecutionPlan = z.infer<typeof ErasureExecutionPlanSchema>;

/**
 * redaction 批次 / changed 计数与 g1 实际目标批长度的跨字段一致性
 * （hardening-5 P0-2；hardening-6 升级为绑定 g1 实际批次切片）：
 * - event_content 组若存在必须恰好一个（组唯一）；其 expected_count===event_ids.length；
 * - redaction_changed_event_ids 必须全部落在 g1、无重复，且数量=扁平 changed 审计 ID 数；
 * - 批数必须恰为 ceil(g1_event_ids.length / 批大小)，计数/批次 ID 长度都等于批数
 *   （多余空批次、缺失批次即非法）；
 * - counts[i] 必须等于 g1 第 i 个批切片内的 changed 目标数（=切片实际 changed 长度）。
 * 承诺重算与 PlanBody parse 两条路径都执行，fail-closed。
 */
export function assertRedactionBatchChangedCountsConsistent(plan: {
  redaction_batch_size: number;
  redaction_batch_ids: string[];
  redaction_batch_changed_counts: number[];
  redaction_changed_event_ids: string[];
  redaction_target_dispositions: string[];
  target_groups: ReadonlyArray<{ group: string; expected_count: number; event_ids: string[] }>;
  preallocated_events: { redaction_audit_event_ids: string[] };
}): void {
  const reject = (msg: string): never => {
    throw new StorageError(
      'ERR_PAYLOAD',
      `redaction 批次/changed 计数与 g1 实际批长度不一致：${msg}`,
    );
  };
  const size = plan.redaction_batch_size;
  const g1Groups = plan.target_groups.filter((g) => g.group === 'event_content');
  if (g1Groups.length !== 1) reject('event_content 组必须恰好一个（缺失/多个均非法）');
  const g1 = g1Groups[0];
  const g1Events = g1.event_ids;
  if (g1.expected_count !== g1Events.length) {
    reject('event_content expected_count 必须等于 event_ids.length');
  }
  // hardening-8：逐目标 disposition 与 g1.event_ids 1:1 冻结（no-op 身份不可篡改）
  const dispositions = plan.redaction_target_dispositions;
  if (!Array.isArray(dispositions) || dispositions.length !== g1Events.length) {
    reject('redaction_target_dispositions 必须与 g1 event_ids 等长（逐目标 1:1）');
  }
  const CHANGED_DISPS = new Set(['redact_body_and_link', 'redact_link_only']);
  const FROZEN_DISPS = new Set([
    'redact_body_and_link', 'redact_link_only', 'already_redacted',
    'target_omitted', 'nothing_to_redact',
  ]);
  const expectedChangedFromDisp = [];
  for (let k = 0; k < dispositions.length; k += 1) {
    const d = dispositions[k];
    if (!FROZEN_DISPS.has(d)) reject('存在非法/blocking 的逐目标 disposition');
    if (CHANGED_DISPS.has(d)) expectedChangedFromDisp.push(g1Events[k]);
  }
  // hardening-7：target_groups 相对顺序冻结（不得重排/重复；允许子集，未知组拒绝）
  const CANONICAL_GROUPS = ['authoritative_business_content', 'event_content'];
  let lastGroupPos = -1;
  for (const grp of plan.target_groups) {
    const gpos = CANONICAL_GROUPS.indexOf(grp.group);
    if (gpos < 0 || gpos <= lastGroupPos) reject('target_groups 顺序非法（重排/重复/未知组）');
    lastGroupPos = gpos;
  }
  const changed = plan.redaction_changed_event_ids;
  const audits = plan.preallocated_events.redaction_audit_event_ids;
  const g1Set = new Set(g1Events);
  const changedSeen = new Set<string>();
  for (const e of changed) {
    if (!g1Set.has(e)) reject('changed 目标必须属于 event_content event_ids');
    if (changedSeen.has(e)) reject('changed 目标重复');
    changedSeen.add(e);
  }
  if (changed.length !== audits.length) reject('changed 目标数必须等于扁平 changed 审计 ID 数');
  // changed 必须是 g1 event_ids 的保序子序列（顺序与 g1 一致，逆序/乱序即非法）
  const orderedChanged = g1Events.filter((e) => changedSeen.has(e));
  if (orderedChanged.length !== changed.length
    || orderedChanged.some((e, k) => e !== changed[k])) {
    reject('redaction_changed_event_ids 必须与 g1 同序（保序子序列）');
  }
  if (expectedChangedFromDisp.length !== changed.length
    || expectedChangedFromDisp.some((e, k) => e !== changed[k])) {
    reject('redaction_changed_event_ids 必须与逐目标 disposition 的 changed 目标一致');
  }
  const total = g1Events.length;
  const batches = total === 0 ? 0 : Math.ceil(total / size);
  const counts = plan.redaction_batch_changed_counts;
  const ids = plan.redaction_batch_ids;
  if (counts.length !== batches) reject('计数长度必须等于 ceil(g1/批大小)（多余空批次/缺失批次）');
  if (ids.length !== batches) reject('批次 ID 长度必须等于 ceil(g1/批大小)');
  const expected = new Array(batches).fill(0);
  const indexById = new Map<string, number>();
  g1Events.forEach((e, i) => indexById.set(e, i));
  for (const e of changed) {
    const idx = indexById.get(e) as number;
    expected[Math.floor(idx / size)] += 1;
  }
  for (let i = 0; i < batches; i += 1) {
    const c = counts[i];
    if (!Number.isInteger(c) || c < 0) reject('存在非法计数');
    if (c !== expected[i]) reject(`第 ${i} 批 changed 计数必须等于该切片实际 changed 长度`);
  }
}

/** execution 承诺域标签（防跨上下文碰撞） */
export const ERASURE_EXECUTION_COMMITMENT_KIND = 'gp-erasure-execution-plan-v1';

/**
 * 完整冻结执行计划承诺（三层承诺之 L2）：canonical JSON + SHA-256。
 * 只接受通过 ErasureExecutionPlanSchema 严格解析的计划（未知字段/非法定位符/批大小≠200/
 * 非 UUID 批次 ID 全部 ERR_PAYLOAD）；数组保持冻结顺序不排序。
 * 刻意排除：stage_results、运行时计数、expected_head/动态 head、created_at/updated_at、
 * 槽名(a/b)、plan_body_commitment(L3)、hmac。纯函数、零 IO、零随机。
 */
export function computeErasurePlanExecutionCommitment(rawPlan: unknown): string {
  const parsed = ErasureExecutionPlanSchema.safeParse(rawPlan);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new StorageError('ERR_PAYLOAD', `execution 承诺输入未通过严格 ErasureExecutionPlanSchema：${detail}`);
  }
  assertRedactionBatchChangedCountsConsistent(parsed.data);
  const canonical = canonicalJson({
    commitment_kind: ERASURE_EXECUTION_COMMITMENT_KIND,
    ...parsed.data,
  });
  return sha256Bytes(new TextEncoder().encode(canonical));
}

/** 从已解析 PlanBody 抽取 execution 承诺字段（运行时字段不进入承诺） */
export function executionPlanFromPlanBody(body: ErasurePlanBody): ErasureExecutionPlan {
  return {
    erasure_request_id: body.erasure_request_id,
    erasure_credential_id: body.erasure_credential_id,
    execution_version: body.execution_version,
    scope_descriptor: body.scope_descriptor,
    cutoff: body.cutoff,
    coverage: body.coverage,
    target_groups: body.target_groups,
    candidate_backup_ids: body.candidate_backup_ids,
    archive_purposes: body.archive_purposes,
    archive_plan: body.archive_plan,
    quarantine_locators: body.quarantine_locators,
    quarantine_plan: body.quarantine_plan,
    // D3b-6-1 closeout P0-2：明文副本 locator 全集纳入 execution 承诺
    // （向后兼容：undefined 不进承诺，故冻结 D3b-2 旧计划的承诺值不变）。
    plaintext_temp_recovery_locators: body.plaintext_temp_recovery_locators,
    // D3b-6-5b：缓存定位符全集纳入 execution 承诺（同上，undefined 不进承诺）。
    cache_locators: body.cache_locators,
    // D3b-6-5：workspace_content 独立定位符纳入 execution 承诺（同上，undefined 不进承诺）。
    workspace_locator: body.workspace_locator,
    governance_self_cleanup_event_ids: body.governance_self_cleanup_event_ids,
    preallocated_events: body.preallocated_events,
    drafts_plan: body.drafts_plan,
    unmapped_keys_policy: body.unmapped_keys_policy,
    redaction_batch_size: body.redaction_batch_size,
    redaction_batch_ids: body.redaction_batch_ids,
    redaction_batch_changed_counts: body.redaction_batch_changed_counts,
    redaction_changed_event_ids: body.redaction_changed_event_ids,
    redaction_target_dispositions: body.redaction_target_dispositions,
    business_plan_commitment: body.business_plan_commitment,
  };
}

/**
 * 仅凭密封 PlanBody 明文重算 execution 承诺（解封验证链 §2.2：
 * 信封 Schema → GCM → ErasurePlanBodySchema → 密文 SHA === journal.plan_body_commitment
 * → 本函数 === request.execution_plan_commitment）。
 */
export function computeErasurePlanExecutionCommitmentFromBody(rawBody: unknown): string {
  const body = ErasurePlanBodySchema.parse(rawBody);
  return computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(body));
}

/* ═══════════════════════════════════════════════════════════════════════════
 * D3b-6-3：预览承诺（preview commitment）——与 execution 承诺**分离**的第二类承诺。
 *
 * 问题（实测）：`previewExecution` 复用 `buildFrozenPlan`，后者在构造计划时生成
 * 随机执行身份（erasure_credential_id、redaction_batch_ids、preallocated_events、
 * governance_self_cleanup_event_ids）。这些字段进入 execution 承诺 ⇒ 同一现场
 * 连续两次预览得到不同 commitment ⇒ UI 持有的 previewRef 在 execute 重算时必然
 * 不匹配 ⇒ 产品确认链恒 `ERR_ERASURE_PREVIEW_STALE`，hard 擦除在产品层不可执行。
 *
 * 解法：确认必须绑定用户**实际预览过的删除范围与处置内容**，因此新增独立的
 * preview 承诺域——只覆盖**源事实**（读得到的前像与计划中的处置决定），
 * 逐项排除**本次执行才生成的产物**。
 *
 * 源事实（进 preview 承诺）：
 *   erasure_request_id / execution_version / scope_descriptor / cutoff / coverage /
 *   target_groups（对象集、事件集、命令键、草稿、断链指令、候选记录、提醒键）/
 *   candidate_backup_ids / plaintext_temp_recovery_locators / cache_locators /
 *   workspace_locator / archive_purposes / archive_plan（purpose、action、
 *   旧 key_id、旧密文 SHA、逐事件过滤集合）/ quarantine_locators / quarantine_plan /
 *   drafts_plan / unmapped_keys_policy / redaction_batch_size /
 *   redaction_batch_changed_counts / redaction_changed_event_ids /
 *   redaction_target_dispositions / business_plan_commitment。
 *
 * 执行产物（**不进** preview 承诺，仍进 execution 承诺）：
 *   erasure_credential_id（随机凭证身份）、redaction_batch_ids（随机批次 UUID）、
 *   governance_self_cleanup_event_ids（预分配随机事件 ID）、
 *   preallocated_events（预分配随机事件 ID 全集）、
 *   以及将来任何重密封才产生的 IV / 新 key / 新密文。
 *
 * 排除方式是**白名单投影**（只取上面列举的源事实字段），不是"删掉已知的几个
 * UUID"——新增执行产物字段默认不进预览承诺，天然安全。
 * ═══════════════════════════════════════════════════════════════════════════ */

/** preview 承诺域标签（与 execution 域标签不同，防跨上下文碰撞） */
export const ERASURE_PREVIEW_COMMITMENT_KIND = 'gp-erasure-preview-plan-v1';

/** preview 承诺实际纳入的源事实字段（白名单；顺序即 canonical 顺序的一部分） */
export const ERASURE_PREVIEW_SOURCE_FIELDS: readonly string[] = [
  'erasure_request_id',
  'execution_version',
  'scope_descriptor',
  'cutoff',
  'coverage',
  'target_groups',
  'candidate_backup_ids',
  'plaintext_temp_recovery_locators',
  'cache_locators',
  'workspace_locator',
  'archive_purposes',
  'archive_plan',
  'quarantine_locators',
  'quarantine_plan',
  'drafts_plan',
  'unmapped_keys_policy',
  'redaction_batch_size',
  'redaction_batch_changed_counts',
  'redaction_changed_event_ids',
  'redaction_target_dispositions',
  'business_plan_commitment',
];

/** preview 承诺**刻意排除**的执行产物字段（显式列出以便审计与断言） */
export const ERASURE_PREVIEW_EXECUTION_ARTIFACT_FIELDS: readonly string[] = [
  'erasure_credential_id',
  'redaction_batch_ids',
  'governance_self_cleanup_event_ids',
  'preallocated_events',
  'execution_plan_commitment',
];

/**
 * 预览承诺字段分类的**权威清单**（D3b-6-4 完整性守卫的单一事实源）。
 *
 * 为什么需要这张表：白名单投影解决了「随机执行产物污染预览」的问题，但反向风险
 * 仍在——**将来新增一个删除范围字段时，若忘了加进 ERASURE_PREVIEW_SOURCE_FIELDS，
 * 它就会静默地只进 execution 承诺、不进预览承诺**，用户预览时看不到、确认后却
 * 真的删了。这种漏绑不会报错，只会让「确认绑定用户预览过的内容」这条承诺悄悄失效。
 *
 * 因此本表把「进预览 / 仅执行 / 两者都不进」逐字段显式裁决，并由
 * `assertPreviewFieldClassificationComplete()` 在**构造计划时**核对：计划实际出现的
 * 每个键都必须在此表中有明确归属，且归入预览的集合必须与白名单逐项一致。
 * 新增字段而未分类 ⇒ 断言失败（fail-closed），不会静默漏绑。
 *
 * 分类语义：
 *  - 'preview'：源事实（用户能看到、能据此判断"删什么"的内容与前像）。
 *    改它就等于改了用户预览过的东西 ⇒ 必须让旧预览过期。
 *  - 'execution_only'：本次执行才生成的产物（随机身份/批次/预分配事件）。
 *    同一现场重复预览必须得到相同承诺 ⇒ 不进预览。
 *  - 'neither'：既不进预览也不进执行承诺的计划**运行期**字段（阶段位图/阶段结果/
 *    时间戳/槽名/head 快照）。它们不影响"删什么"，由其他门（位图/CAS/head 核对）负责。
 */
export const ERASURE_PLAN_FIELD_CLASSIFICATION: Readonly<
  Record<string, 'preview' | 'execution_only' | 'neither'>
> = Object.freeze({
  // ── 源事实：进预览承诺 ──────────────────────────────────────────────
  erasure_request_id: 'preview',
  execution_version: 'preview',
  scope_descriptor: 'preview',
  cutoff: 'preview',
  coverage: 'preview',
  target_groups: 'preview',
  candidate_backup_ids: 'preview',
  plaintext_temp_recovery_locators: 'preview',
  cache_locators: 'preview',
  workspace_locator: 'preview',
  archive_purposes: 'preview',
  archive_plan: 'preview',
  quarantine_locators: 'preview',
  quarantine_plan: 'preview',
  drafts_plan: 'preview',
  unmapped_keys_policy: 'preview',
  redaction_batch_size: 'preview',
  redaction_batch_changed_counts: 'preview',
  redaction_changed_event_ids: 'preview',
  redaction_target_dispositions: 'preview',
  business_plan_commitment: 'preview',
  // ── 执行产物：仅进 execution 承诺 ────────────────────────────────────
  erasure_credential_id: 'execution_only',
  redaction_batch_ids: 'execution_only',
  governance_self_cleanup_event_ids: 'execution_only',
  preallocated_events: 'execution_only',
  execution_plan_commitment: 'execution_only',
  // ── 运行期字段：两者都不进（由位图/CAS/head 核对另行负责）────────────
  schema: 'neither',
  expected_head: 'neither',
  stage_bitmap: 'neither',
  stage_results: 'neither',
  hmac: 'neither',
  created_at: 'neither',
  updated_at: 'neither',
});

  /**
   * 预览字段分类完整性守卫（构造计划时调用，fail-closed）。
 *
 * 核对三件事：
 *  ① 计划里**实际出现的每个键**都必须已在 ERASURE_PLAN_FIELD_CLASSIFICATION 分类
 *     （新增字段未分类 ⇒ 失败，防止静默漏绑）；
 *  ② 归入 'preview' 的集合必须与 ERASURE_PREVIEW_SOURCE_FIELDS **逐项相等**
 *     （两处清单不得分叉）；
 *  ③ ERASURE_PREVIEW_EXECUTION_ARTIFACT_FIELDS 的每一项都必须在分类表里被标为
 *     'execution_only'（排除清单不得含未分类或误分类的字段）。
 *
 * 注意 ③ **不要求**这些字段出现在当前计划对象里：`execution_plan_commitment`
 * 是 buildFrozenPlan 在算完承诺后才附加的派生字段，调用本守卫时计划里本就没有它。
 * 该条校验的是「分类表对排除清单的裁决是否一致」，不是「字段是否已物化」。
 *
 * @param plan 冻结计划（或任何含计划字段的对象）
 * @throws StorageError ERR_ERASURE_PLAN_FIELD_UNCLASSIFIED / ERR_ERASURE_PREVIEW_CLASSIFICATION_DRIFT
 */
export function assertPreviewFieldClassificationComplete(plan: unknown): void {
  if (!plan || typeof plan !== 'object') {
    throw new StorageError('ERR_PAYLOAD', '字段分类守卫需要计划对象');
  }
  const present = Object.keys(plan as Record<string, unknown>);
  const unclassified = present.filter((k) => !(k in ERASURE_PLAN_FIELD_CLASSIFICATION));
  if (unclassified.length > 0) {
    throw new StorageError(
      'ERR_ERASURE_PLAN_FIELD_UNCLASSIFIED',
      '冻结计划含未分类字段（' + unclassified.length + ' 项）：新增删除范围字段必须先在'
        + ' ERASURE_PLAN_FIELD_CLASSIFICATION 裁决它是否进入预览承诺，否则会静默漏绑',
    );
  }
  // ② preview 集合与白名单必须逐项相等——用**分类表全量**（非仅 present）计算，
  //    因为它校验的是两份静态清单是否分叉，与本次计划的字段多少无关。
  const previewClassifiedAll = Object.keys(ERASURE_PLAN_FIELD_CLASSIFICATION)
    .filter((k) => ERASURE_PLAN_FIELD_CLASSIFICATION[k] === 'preview')
    .sort();
  const previewWhitelist = [...new Set(ERASURE_PREVIEW_SOURCE_FIELDS)].sort();
  if (JSON.stringify(previewClassifiedAll) !== JSON.stringify(previewWhitelist)) {
    throw new StorageError(
      'ERR_ERASURE_PREVIEW_CLASSIFICATION_DRIFT',
      'ERASURE_PLAN_FIELD_CLASSIFICATION 的 preview 集合与 ERASURE_PREVIEW_SOURCE_FIELDS'
        + ' 不一致（两处清单分叉）',
    );
  }
  // ③ 排除清单每一段都必须是 execution_only（同样查分类表全量，不要求已物化）
  const misclassified = ERASURE_PREVIEW_EXECUTION_ARTIFACT_FIELDS
    .filter((k) => ERASURE_PLAN_FIELD_CLASSIFICATION[k] !== 'execution_only');
  if (misclassified.length > 0) {
    throw new StorageError(
      'ERR_ERASURE_PREVIEW_CLASSIFICATION_DRIFT',
      '排除清单含未标记为 execution_only 的字段：' + misclassified.join(','),
    );
  }
}

/**
 * 从**完整冻结计划**投影出 preview 承诺输入（源事实子集）。
 * 纯函数、零 IO、零随机；数组顺序保持计划中的冻结顺序（已是 canonical 的
 * 一部分——排序在计划构造时完成，此处不再排序，避免掩盖上游顺序漂移）。
 *
 * 说明：**不**对输入做 ErasureExecutionPlanSchema 严格解析。preview 承诺的
 * 目的是给"尚未持久化的候选计划"算稳定身份，严格 Schema 校验仍由 execution
 * 承诺（computeErasurePlanExecutionCommitment）在 prepare 时执行。
 */
export function previewProjectionFromPlan(rawPlan: unknown): Record<string, unknown> {
  if (!rawPlan || typeof rawPlan !== 'object') {
    throw new StorageError('ERR_PAYLOAD', 'preview 承诺输入必须是对象（冻结计划）');
  }
  const src = rawPlan as Record<string, unknown>;
  const projection: Record<string, unknown> = {};
  for (const field of ERASURE_PREVIEW_SOURCE_FIELDS) {
    // 缺席字段一律归一为 null 而不是 undefined：canonicalJson 对 undefined 的处理
    // 与 null 不同，若放任 undefined 会让"字段没写"与"字段写了 null"产生不同承诺，
    // 而两者在语义上都是"该源事实不存在/不适用"。
    projection[field] = src[field] === undefined ? null : src[field];
  }
  return projection;
}

/**
 * 计算 preview 承诺：canonical JSON + SHA-256。
 * 相同请求、相同现场、相同能力状态必须得到同一结果（本函数无随机、无时间）。
 */
export function computeErasurePreviewCommitment(rawPlan: unknown): string {
  const projection = previewProjectionFromPlan(rawPlan);
  const canonical = canonicalJson({
    commitment_kind: ERASURE_PREVIEW_COMMITMENT_KIND,
    ...projection,
  });
  return sha256Bytes(new TextEncoder().encode(canonical));
}

/**
 * PlanBody 解封后的完整校验：严格 Schema + 重算 execution_plan_commitment 并核对。
 * 任一冻结字段被改写（即使同步改了其他派生值）都会因重算不符而 ERR_ERASURE_PLAN_CONFLICT；
 * stage_results/expected_head/时间/槽名等运行字段变异不影响承诺。
 */
export function assertErasurePlanBodyCommitment(rawBody: unknown): ErasurePlanBody {
  const body = ErasurePlanBodySchema.parse(rawBody);
  const recomputed = computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(body));
  if (recomputed !== body.execution_plan_commitment) {
    throw new StorageError(
      'ERR_ERASURE_PLAN_CONFLICT',
      'PlanBody.execution_plan_commitment 与冻结执行计划重算结果不一致（计划内容被改写），fail-closed',
    );
  }
  return body;
}

/**
 * 初始槽 a 的阶段位图（v0.2.2 P0-g）：恰为 `10000000000`——
 * plan_committed 随槽 a 一次密封，journal prepared 原子落位后获权威效力，
 * 此后永不为阶段 1 二次密封；阶段 2–11 为 false。
 */
export function createInitialStageBitmap(): Record<ErasurePlanStage, boolean> {
  const bitmap = Object.fromEntries(ERASURE_PLAN_STAGES.map((s) => [s, false])) as Record<
    ErasurePlanStage,
    boolean
  >;
  bitmap.plan_committed = true;
  return bitmap;
}

/** 初始槽 a 的唯一 stage_result（prepared_at = 门内冻结计划时间） */
export function createInitialStageResults(
  preparedAt: string,
): Pick<ErasureStageResults, 'plan_committed'> {
  return { plan_committed: { prepared_at: preparedAt, journal_phase: 'prepared' } };
}

/**
 * 擦除计划体明文（.strict；D3b-2 用 safeStorage DEK 密封，journal 只存其槽字节承诺）。
 * 这是维护期敏感关系副本，abort/完成后随 DEK 吊销 + 尽力物理删除一并收敛。
 *
 * 字段分两层：
 * - 冻结执行计划层（ErasureExecutionPlanSchema 全部字段）：密封后永不变更，任何字段变异
 *   都会使重算的 execution_plan_commitment 不符；
 * - 运行时层：expected_head、stage_bitmap/stage_results（阶段推进时随重密封更新）、
 *   hmac、created_at/updated_at，刻意不进入 execution 承诺。
 *
 * 不变量：
 * - stage_bitmap 必须是单调前缀：一旦某阶段为 false，其后任何阶段都不得为 true；
 * - 位图⇔stage_results 互证：bitmap[k]===true ⇔ results[k] 在场（1–8 有成员形状），
 *   9–11 在 D3b-4 立法前不允许出现结果成员、位图必须为 false；
 * - v0.2.2 P0-g：plan_committed 随初始槽 a 一次密封，任何合法 PlanBody 的
 *   bitmap.plan_committed 恒为 true 且 stage_results.plan_committed 恒在场；
 * - hardening P0-2：execution_plan_commitment 必须等于按本体重算的承诺，
 *   只存 64hex 而无法重算复现的 PlanBody 一律 parse 失败（解封后三方一致的第一道闸）。
 */
export const ErasurePlanBodySchema = ErasureExecutionPlanSchema.extend({
  schema: z.literal('gp-erasure-plan-v1'),
  /**
   * 本体重算 execution 承诺的存档值（由 16 个冻结字段经
   * computeErasurePlanExecutionCommitment 现算）；refine 强制其与重算结果严格相等，
   * 只存 64hex 而无法由本体复现的 PlanBody 一律 parse 失败。
   */
  execution_plan_commitment: Hex64,
  expected_head: ErasureHeadSchema,
  stage_bitmap: z.object(stageShape).strict(),
  stage_results: ErasureStageResultsSchema,
  hmac: z
    .object({ key_id: Uuid.nullable(), alg: z.string().min(1).max(80).nullable() })
    .strict(),
  created_at: Iso,
  updated_at: Iso,
})
  .strict()
  .refine(
    (body) => {
      let seenFalse = false;
      for (const stage of ERASURE_PLAN_STAGES) {
        const done = body.stage_bitmap[stage];
        if (!done) {
          seenFalse = true;
        } else if (seenFalse) {
          return false; // 中间阶段未完成而后续阶段已完成：非法
        }
      }
      return true;
    },
    { message: 'stage_bitmap 必须是单调前缀：不允许中间阶段未完成而后续阶段已完成' },
  )
  .refine((body) => body.stage_bitmap.plan_committed === true, {
    message: 'v0.2.2：plan_committed 必须随初始槽密封位置 true（位图恰以 10000000000 起步）',
  })
  .refine((body) => {
    // 位图⇔stage_results 互证（D3b-4 立法：全部 11 阶段成员形状已定义）
    for (const stage of STAGE_RESULT_KEYS) {
      const hasResult = body.stage_results[stage] !== undefined;
      if (body.stage_bitmap[stage] !== hasResult) return false;
    }
    return body.stage_results.plan_committed !== undefined;
  }, {
    message:
      'stage_bitmap 与 stage_results 必须互证：bitmap[k]===true ⇔ results[k] 在场（全部 11 阶段）',
  })
  .refine(
    (body) => {
      // 冻结执行计划前像必须完整且可重算：execution_plan_commitment 与本体重算一致
      const recomputed = computeErasurePlanExecutionCommitment(executionPlanFromPlanBody(body));
      return recomputed === body.execution_plan_commitment;
    },
    {
      message:
        'execution_plan_commitment 必须等于按 PlanBody 冻结执行计划字段重算的承诺（完整前像被改写或缺失）',
    },
  )
  .refine(
    (body) => {
      try {
        assertRedactionBatchChangedCountsConsistent(body);
        return true;
      } catch {
        return false;
      }
    },
    {
      message:
        'redaction_batch_changed_counts 必须与批次/审计全集一致（缺项/多项/总和不符/单项超批大小）',
    },
  )
  .refine(
    (body) => {
      // hard_delete 强制双 purpose 同 settlement revoke_whole（v0.2.2 §7；权威 PlanBody 闸）
      if (!body.coverage?.hard_delete) return true;
      const plan = body.archive_plan;
      if (!plan || plan.length !== ARCHIVE_PURPOSES.length) return false;
      return plan.every(
        (e) =>
          e.action === 'revoke_whole' &&
          e.removed_event_ids.length === 0 &&
          e.removed_provenance_refs === 0,
      );
    },
    {
      message:
        'hard_delete=true 时 archive_plan 必须恰好双 purpose 且两项 action 均为 revoke_whole（不允许 none/reseed 或漏 purpose）',
    },
  );
export type ErasurePlanBody = z.infer<typeof ErasurePlanBodySchema>;

/* ------------------------------ 恢复矩阵分类 ------------------------------ */

export const ErasureRecoveryDecisionEnum = z.enum([
  'idle', // 无 journal、无残留计划体，且请求 recorded/withdrawn/completed(Receipt 在场)
  'orphan_plan_delete', // 计划体残留但无 journal（recorded/withdrawn/completed 已签票）：吊销 DEK 并清理孤儿计划体
  'precommit_crash_abort_or_reconfirm', // journal prepared + recorded：崩溃在提交前，可 abort 或重新确认
  'abort_or_resume', // journal prepared + processing：可 abort 或续跑
  'resume_or_repair_only', // journal committing/committed + processing：禁止 abort，只能续跑/修复
  'recovery_required_fail_closed', // 无 journal 但 processing：fail-closed，不得重开新事务
  'committed_reverify_or_recovery', // journal committed + completed：重验通过幂等删 journal，否则保持 recovery
  'terminal_failed_no_resume', // journal + failed：终止诊断，不可 resume
  'recovery_required_preserve', // journal 损坏/身份不全/ID 不匹配/计划体缺失：保留现场，进入 recovery
]);
export type ErasureRecoveryDecision = z.infer<typeof ErasureRecoveryDecisionEnum>;

export interface ErasureRecoveryInput {
  journalPhase: ErasureJournalPhase | null;
  journalRequestId: string | null;
  /** journal 解析是否损坏（malformed） */
  journalMalformed?: boolean;
  planBodyPresent: boolean;
  requestStatus: 'recorded' | 'withdrawn' | 'processing' | 'completed' | 'partially_completed' | 'failed';
  requestId: string | null;
  committedReceiptPresent: boolean;
}

export interface ErasureRecoveryClassification {
  decision: ErasureRecoveryDecision;
  canAbort: boolean;
  canResume: boolean;
  mustPreserve: boolean;
}

/**
 * 崩溃恢复矩阵（设计 §6.3 八行 + 损坏/ID 不匹配兜底）。纯函数，不做任何 IO。
 * committing 之后 canAbort 恒 false；可恢复故障保持 processing + recovery_required，
 * failed 仅用于确认无法继续且未签 Receipt 的终止诊断。
 */
export function classifyErasureRecovery(input: ErasureRecoveryInput): ErasureRecoveryClassification {
  const fail = (decision: ErasureRecoveryDecision): ErasureRecoveryClassification => ({
    decision,
    canAbort: false,
    canResume: false,
    mustPreserve: true,
  });

  // journal 损坏：保留现场
  if (input.journalMalformed) {
    return fail('recovery_required_preserve');
  }

  // journal 在场必须三件齐全且绑定：journal 请求 ID、请求记录 ID、加密 PlanBody；
  // 任一缺失（含 prepared 但无 request ID / 无 PlanBody）或不一致，一律 fail-closed 保留现场，
  // 不得给出可 abort/resume 的乐观结论。
  if (input.journalPhase) {
    if (
      !input.journalRequestId ||
      !input.requestId ||
      input.journalRequestId !== input.requestId ||
      !input.planBodyPresent
    ) {
      return fail('recovery_required_preserve');
    }
  }

  if (!input.journalPhase) {
    if (input.requestStatus === 'recorded' || input.requestStatus === 'withdrawn') {
      // 计划体孤儿（有计划体无 journal）：recorded/withdrawn 都必须收敛清理，不能判 idle 遗留敏感计划体
      if (input.planBodyPresent) {
        return { decision: 'orphan_plan_delete', canAbort: false, canResume: false, mustPreserve: false };
      }
      return { decision: 'idle', canAbort: false, canResume: false, mustPreserve: false };
    }
    if (input.requestStatus === 'processing' || input.requestStatus === 'partially_completed') {
      return fail('recovery_required_fail_closed');
    }
    if (input.requestStatus === 'completed') {
      // 无 journal 且已完成：journal 已幂等删除的正常收敛态，前提是 Receipt 已在场；
      // 若 Receipt 也缺失则无法证明完成过，fail-closed。
      if (!input.committedReceiptPresent) {
        return fail('recovery_required_fail_closed');
      }
      // Receipt 在场但 PlanBody 残留：完成收敛漏删敏感计划体，先清理孤儿，不得判 idle。
      if (input.planBodyPresent) {
        return { decision: 'orphan_plan_delete', canAbort: false, canResume: false, mustPreserve: false };
      }
      return { decision: 'idle', canAbort: false, canResume: false, mustPreserve: false };
    }
    // failed（未签 Receipt 的终止诊断）：计划体残留也不得自动清理，保留现场走显式恢复
    return fail('recovery_required_preserve');
  }

  // journal 在场（身份三件已在上方校验齐全）
  if (input.requestStatus === 'failed') {
    return fail('terminal_failed_no_resume');
  }

  if (input.journalPhase === 'prepared') {
    if (input.requestStatus === 'recorded') {
      return { decision: 'precommit_crash_abort_or_reconfirm', canAbort: true, canResume: true, mustPreserve: false };
    }
    if (input.requestStatus === 'processing') {
      return { decision: 'abort_or_resume', canAbort: true, canResume: true, mustPreserve: false };
    }
    return fail('recovery_required_preserve');
  }

  // committing / committed：禁止 abort
  if (input.requestStatus === 'processing') {
    return { decision: 'resume_or_repair_only', canAbort: false, canResume: true, mustPreserve: true };
  }
  // partially_completed 在 v1 不是可恢复执行态：可控组未收敛即保持现场 recovery，
  // 只能由协调器修复后续跑（不签 partial、不解锁）；不得走幂等收敛分支。
  if (input.requestStatus === 'partially_completed') {
    return fail('recovery_required_preserve');
  }
  if (input.requestStatus === 'completed') {
    if (input.journalPhase === 'committed') {
      // Receipt 在场：重验通过则幂等删 journal/plan；Receipt 缺失：不得当作正常收敛，
      // 保留现场进入 recovery（canResume 供协调器补签/修复，canAbort=false）。
      if (!input.committedReceiptPresent) {
        return {
          decision: 'recovery_required_preserve',
          canAbort: false,
          canResume: true,
          mustPreserve: true,
        };
      }
      return {
        decision: 'committed_reverify_or_recovery',
        canAbort: false,
        canResume: true,
        mustPreserve: true,
      };
    }
    return fail('recovery_required_preserve');
  }
  return fail('recovery_required_preserve');
}

/* ------------------------------------------------------------------ */
/* 注册 PlanBody 权威验证器（依赖方向 erasure-journal → archive-settlement，
   不形成运行时循环）。模块加载即一次性注册 assertErasurePlanBodyCommitment；
   注册槽只接受首次，之后忽略，故调用方无法抢先替换或伪造验证器。 */
registerErasurePlanBodyVerifier(assertErasurePlanBodyCommitment);
