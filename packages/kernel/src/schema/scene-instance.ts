/**
 * 第二阶段第 2 段：长期场景实例（Scene Instance）与运行摘要——纯状态机与记录 Schema。
 *
 * 契约：docs/SCENE-INSTANCE-CONTRACT.md（v1）。
 * - 实例是**长期**对象（无 TTL）：保存目标、资料授权引用、能力版本引用、周期设置、
 *   正式成果引用；进入/暂停/重开/关闭是显式相位迁移。
 * - 运行摘要单独成档（append-only 语义）：只记所属实例、运行标识、真实状态、起止时间、
 *   使用范围摘要（摘要值 + ID + 计数，**不含正文/模型提示/密钥**）与回执可查标志。
 * - 两个文件都不入 kernel 正式对象账本、不进领域事件账本、不进 portable 导出；
 *   审计 trail = 记录内 change_log（实例）与摘要自身字段（运行）。
 * - 幂等：Create 由主进程按 idempotencyKey 派生确定性 instance_id；Enter/Pause/Resume/Close
 *   以 base_revision 乐观并发；RunFinish 同终态幂等、异终态冲突。
 * - 本模块只做纯构造/校验/转换，不做任何 IO；时间与 ID 由主进程（可信侧）注入。
 */
import { z } from 'zod';
import { SceneSourceAuthorizationSchema, SceneSourceContextEntrySchema } from '../services/scene-source-context';
import { SceneModelAuthorizationSchema, SceneModelContextEntrySchema } from '../services/scene-model-context';

const isoSchema = z.string().datetime();
const uuidSchema = z.string().uuid();
/** 能力 ID 放宽：内置能力使用 'builtin.*' 等非 UUID 标识。 */
const capabilityIdSchema = z.string().trim().min(1).max(120);
/** 能力版本：与 CapabilityManifest.capability_version 同形（'1.0.0' 等）。 */
const capabilityVersionSchema = z.string().trim().min(1).max(40);

/* ------------------------------- 常量 ------------------------------- */

/** 实例状态机全部相位。 */
export const SCENE_INSTANCE_PHASES = ['draft', 'active', 'paused', 'closed'] as const;
export type SceneInstancePhase = (typeof SCENE_INSTANCE_PHASES)[number];

/**
 * 合法相位迁移表（关闭可从任意非终态发起，单独由 Close 命令表达）。
 * active → draft 只有一个来源：范围（资料授权 / 能力绑定）被编辑后回到草稿，
 * 必须先重新「进入」完成复核才能再次发起运行——避免用旧授权跑新配置。
 */
export const SCENE_INSTANCE_TRANSITIONS: Record<SceneInstancePhase, readonly SceneInstancePhase[]> = {
  draft: ['active'],
  active: ['paused', 'draft'],
  paused: ['active'],
  closed: [],
};

export const SCENE_INSTANCE_TERMINAL_PHASES: readonly SceneInstancePhase[] = ['closed'];

/** 实例不是临时对象：不设 TTL；关闭是唯一终态。 */
export const SCENE_INSTANCE_PURPOSES = [
  'knowledge_review',
  'world_exploration',
  'external_signal_learning',
] as const;
export type SceneInstancePurpose = (typeof SCENE_INSTANCE_PURPOSES)[number];

export const SCENE_INSTANCE_CADENCE_KINDS = ['manual', 'daily', 'weekly'] as const;
export type SceneInstanceCadenceKind = (typeof SCENE_INSTANCE_CADENCE_KINDS)[number];

export const SCENE_RUN_STATUSES = [
  'running',
  'completed',
  'stopped',
  'cancelled',
  'failed',
  'interrupted',
] as const;
export type SceneRunStatus = (typeof SCENE_RUN_STATUSES)[number];

/** 运行终态集合（running 之外的都算已结算）。 */
export const SCENE_RUN_TERMINAL_STATUSES: readonly SceneRunStatus[] = [
  'completed',
  'stopped',
  'cancelled',
  'failed',
  'interrupted',
];

export const SCENE_RUN_KINDS = ['agent_run', 'scene_run'] as const;
export type SceneRunKind = (typeof SCENE_RUN_KINDS)[number];

/** 单个实例保留的运行摘要上限（超出按最旧淘汰；文件信封另有总量上限）。 */
export const SCENE_RUN_SUMMARIES_PER_INSTANCE_MAX = 200;
/** 摘要文件总量上限。 */
export const SCENE_RUN_SUMMARIES_MAX = 2000;
/** 实例文件总量上限。 */
export const SCENE_INSTANCES_MAX = 200;
/** 变更日志上限（同工作台会话）。 */
export const SCENE_INSTANCE_CHANGE_LOG_MAX = 200;

/* ------------------------------- 子 Schema ------------------------------- */

export const SceneInstancePurposeEnum = z.enum(SCENE_INSTANCE_PURPOSES);
export const SceneInstancePhaseEnum = z.enum(SCENE_INSTANCE_PHASES);
export const SceneInstanceCadenceKindEnum = z.enum(SCENE_INSTANCE_CADENCE_KINDS);
export const SceneRunStatusEnum = z.enum(SCENE_RUN_STATUSES);
export const SceneRunKindEnum = z.enum(SCENE_RUN_KINDS);

/**
 * 资料授权引用：只存文档 ID 与授权时刻 + 授权当时的来源摘要。
 * 原文不入实例；运行前按摘要与活体状态复核（P12）。
 */
export const SceneMaterialAuthorizationSchema = z
  .object({
    document_id: uuidSchema,
    authorized_at: isoSchema,
    /** 授权当时的来源摘要（可为空：旧档/手工授权）；运行前复核不一致即拒。 */
    source_digest: z.string().min(8).max(128).nullable().default(null),
  })
  .strict();
export type SceneMaterialAuthorization = z.infer<typeof SceneMaterialAuthorizationSchema>;

/**
 * 能力版本引用：登记 ID + 绑定当时的版本（P11）。
 * 运行前与注册中心当前版本比对，漂移即拒并给出实际原因。
 */
export const SceneCapabilityBindingSchema = z
  .object({
    capability_id: capabilityIdSchema,
    capability_version: capabilityVersionSchema,
    bound_at: isoSchema,
  })
  .strict();
export type SceneCapabilityBinding = z.infer<typeof SceneCapabilityBindingSchema>;

/** 周期设置：随实例保存；本片以「主动进入 + 启动」为入口，周期仅作提醒口径。 */
export const SceneCadenceSchema = z
  .object({
    enabled: z.boolean().default(false),
    kind: SceneInstanceCadenceKindEnum.default('manual'),
    /** weekly 时的星期（1=周一 … 7=周日）；其余为 null。 */
    weekday: z.number().int().min(1).max(7).nullable().default(null),
    note: z.string().max(200).default(''),
  })
  .strict();
export type SceneCadence = z.infer<typeof SceneCadenceSchema>;

/** 正式成果引用（只存 ID；正文按 ID 从既有正式对象路径找回）。 */
export const SceneOutcomeRefsSchema = z
  .object({
    action_ids: z.array(uuidSchema).max(50).default([]),
    reflection_ids: z.array(uuidSchema).max(50).default([]),
    knowledge_ids: z.array(uuidSchema).max(50).default([]),
  })
  .strict();
export type SceneOutcomeRefs = z.infer<typeof SceneOutcomeRefsSchema>;

export const SceneInstanceChangeIntentEnum = z.enum([
  'create',
  'update',
  'enter',
  'pause',
  'resume',
  'close',
]);
export type SceneInstanceChangeIntent = z.infer<typeof SceneInstanceChangeIntentEnum>;

export const SceneInstanceChangeLogEntrySchema = z
  .object({
    seq: z.number().int().min(1),
    at: isoSchema,
    actor: z.enum(['user', 'system']),
    intent: SceneInstanceChangeIntentEnum,
    fields: z.array(z.string().min(1).max(60)).max(32).default([]),
    detail: z.string().max(500).default(''),
  })
  .strict();
export type SceneInstanceChangeLogEntry = z.infer<typeof SceneInstanceChangeLogEntrySchema>;

/* ------------------------------- 实例记录 ------------------------------- */

export const SceneInstanceSchema = z
  .object({
    instance_id: uuidSchema,
    title: z.string().trim().min(1).max(200),
    purpose: SceneInstancePurposeEnum,
    phase: SceneInstancePhaseEnum,
    /** 目标：这个长期场景要长期推进什么（关闭时清空）。 */
    goal_text: z.string().trim().max(4000).default(''),
    /** 资料授权引用（关闭时清空——临时读授权随实例收敛）。 */
    material_authorizations: z.array(SceneMaterialAuthorizationSchema).max(100).default([]),
    /** P12：来源授权引用（不透明 source_id，非 UUID 引用；运行前按当前权威复核）。 */
    source_authorizations: z.array(SceneSourceAuthorizationSchema).max(20).default([]),
    /** P13：个人认识（model）授权引用（版本绑定，运行前按当前权威复核）。 */
    model_authorizations: z.array(SceneModelAuthorizationSchema).max(20).default([]),
    /** 能力版本引用（配置，关闭后仍保留作历史）。 */
    capability_bindings: z.array(SceneCapabilityBindingSchema).max(20).default([]),
    cadence: SceneCadenceSchema.default({ enabled: false, kind: 'manual', weekday: null, note: '' }),
    /** 正式成果引用（关闭后仍保留——这是用户留下的东西）。 */
    outcome_refs: SceneOutcomeRefsSchema.default({
      action_ids: [],
      reflection_ids: [],
      knowledge_ids: [],
    }),
    /** 最近一次成功进入的时刻（进入=通过运行前复核的授权动作，票据不落盘）。 */
    last_entered_at: isoSchema.nullable().default(null),
    /** 累计进入次数（可观测：重开是否重新授权）。 */
    entry_count: z.number().int().min(0).default(0),
    created_at: isoSchema,
    updated_at: isoSchema,
    revision: z.number().int().min(1),
    change_log: z.array(SceneInstanceChangeLogEntrySchema).max(SCENE_INSTANCE_CHANGE_LOG_MAX),
    closed_at: isoSchema.nullable().default(null),
    close_reason: z.string().max(500).nullable().default(null),
    failure_note: z.string().max(500).nullable().default(null),
  })
  .strict();
export type SceneInstance = z.infer<typeof SceneInstanceSchema>;

/* ------------------------------- 运行摘要 ------------------------------- */

/**
 * 外部能力执行证据（P11 收口第 1 项）。
 *
 * 为什么必须有这一块：`invoked_capability_ids` 只回答「谁被调过」，回答不了
 * 「用的是哪一版、哪份字节、实际改了什么」。用户复验指出长期场景算出了变换摘要
 * 却只留在内存里，回执上看到的是一个 ID，无法核对。这里把可核验的最小事实固定下来：
 * 版本、制品摘要、规则版本、输入/剔除规模、保留结果的摘要。
 *
 * **不含正文**：`kept_digest` 是 sha256，`removed_sample` 只留前几个词做人工抽查。
 */
export const SceneExternalCapabilityEvidenceSchema = z
  .object({
    capability_id: capabilityIdSchema,
    capability_version: z.string().trim().min(1).max(40),
    artifact_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    rule_version: z.string().trim().min(1).max(80),
    token_count: z.number().int().min(0).max(100000),
    source_char_count: z.number().int().min(0).max(1000000),
    removed_token_count: z.number().int().min(0).max(1000000),
    removed_sample: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
    kept_digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type SceneExternalCapabilityEvidence = z.infer<typeof SceneExternalCapabilityEvidenceSchema>;

/**
 * 使用范围摘要：只存摘要值与 ID/计数。
 * **不存**正文、模型提示、密钥、候选内容——冷重启后界面据此显示「这次用了什么范围」。
 *
 * 定向收口（第 1 项）：把三件事分开，不再用一个数字含糊过去——
 * - configured_material_count：实例**配置**里登记的资料数（授权范围）；
 * - material_count / delivered_knowledge_count：本次运行**实际送达**涉及的资料数与知识对象数；
 * - capability_ids：本次运行**参与**（请求且已绑定）的能力；invoked_capability_ids 是
 *   宿主执行证据里**实际调用**过的能力（可能为空）。
 *
 * P11 收口（第 1 项）：`external_capability_evidence` 记下每次外部能力调用的版本、
 * 制品摘要与结果规模，回执因此可核对，而不是只报一个能力 ID。
 */
export const SceneRunScopeSummarySchema = z
  .object({
    /** 需求文本摘要（sha256 十六进制前缀，不含原文）。 */
    request_digest: z.string().min(8).max(128).nullable().default(null),
    capability_ids: z.array(capabilityIdSchema).max(20).default([]),
    material_count: z.number().int().min(0).max(1000).default(0),
    selection_commitment: z.string().min(8).max(128).nullable().default(null),
    projection_commitment: z.string().min(8).max(128).nullable().default(null),
    /** 实例配置的资料数（授权范围；与 material_count 区分）。 */
    configured_material_count: z.number().int().min(0).max(1000).default(0),
    /** 实际送达的知识对象数（delivered_ids 里的知识类对象）。 */
    delivered_knowledge_count: z.number().int().min(0).max(1000).default(0),
    /** 宿主执行证据里实际调用的能力 ID（无证据则为空数组，不虚构）。 */
    invoked_capability_ids: z.array(capabilityIdSchema).max(20).default([]),
    /** 外部能力调用的可核验事实（无外部调用则为空数组）。 */
    external_capability_evidence: z.array(SceneExternalCapabilityEvidenceSchema).max(20).default([]),
    /** P12：场景来源授权的可核对摘要（由当前权威重算，不含正文；预览与回执逐字一致）。 */
    source_context: z.array(SceneSourceContextEntrySchema).max(20).default([]),
    /** P13：场景个人认识授权的可核对摘要（由当前权威重算，不含正文；预览与回执逐字一致）。 */
    model_context: z.array(SceneModelContextEntrySchema).max(20).default([]),
  })
  .strict();
export type SceneRunScopeSummary = z.infer<typeof SceneRunScopeSummarySchema>;

/**
 * 脱敏回执视图（定向收口第 3 项）：主进程落盘、重启后可打开。
 * 只含实际状态、时间、范围与终态依据；**不含**私人正文、模型提示、密钥、候选内容。
 */
export const SceneRunReceiptViewSchema = z
  .object({
    status: z.string().trim().min(1).max(40),
    started_at: isoSchema,
    finished_at: isoSchema.nullable().default(null),
    duration_ms: z.number().int().min(0).default(0),
    model_mode: z.string().trim().min(1).max(60).nullable().default(null),
    engine_verified: z.boolean().default(false),
    worker_pid: z.number().int().nullable().default(null),
    steps: z
      .object({
        provider_requests: z.number().int().min(0).default(0),
        tool_calls: z.number().int().min(0).default(0),
      })
      .strict()
      .default({ provider_requests: 0, tool_calls: 0 }),
    candidates: z
      .object({
        emitted: z.number().int().min(0).default(0),
        accepted: z.number().int().min(0).default(0),
        rejected: z.number().int().min(0).default(0),
      })
      .strict()
      .default({ emitted: 0, accepted: 0, rejected: 0 }),
    permissions: z
      .object({
        requested: z.number().int().min(0).default(0),
        denied: z.number().int().min(0).default(0),
        consumed: z.number().int().min(0).default(0),
      })
      .strict()
      .default({ requested: 0, denied: 0, consumed: 0 }),
    context: z
      .object({
        anchor_id: uuidSchema.nullable().default(null),
        generation: z.number().int().min(0).default(0),
        selection_commitment: z.string().min(8).max(128).nullable().default(null),
        delivered_count: z.number().int().min(0).default(0),
        blocked_count: z.number().int().min(0).default(0),
      })
      .strict()
      .default({
        anchor_id: null,
        generation: 0,
        selection_commitment: null,
        delivered_count: 0,
        blocked_count: 0,
      }),
    temp_dir_cleaned: z.boolean().default(false),
    error_code: z.string().min(1).max(120).nullable().default(null),
  })
  .strict();
export type SceneRunReceiptView = z.infer<typeof SceneRunReceiptViewSchema>;

export const SceneRunSummarySchema = z
  .object({
    summary_id: uuidSchema,
    instance_id: uuidSchema,
    /** Broker/场景运行标识（run_id 或 scene session 的 run 标识）。 */
    run_id: z.string().trim().min(1).max(120),
    run_kind: SceneRunKindEnum,
    status: SceneRunStatusEnum,
    started_at: isoSchema,
    ended_at: isoSchema.nullable().default(null),
    steps: z.number().int().min(0).default(0),
    scope_summary: SceneRunScopeSummarySchema,
    /** 回执可查标志与回执 ID（回执本体在既有 Broker 回执路径，按 run_id 取回）。 */
    receipt_available: z.boolean().default(false),
    receipt_id: z.string().min(1).max(120).nullable().default(null),
    /**
     * 脱敏回执视图（定向收口第 3 项）：结算时由主进程从 Broker 回执摘出并落盘，
     * 重启后摘要与详情一一对应。running 阶段为 null；无回执的终态保持 null（如实显示）。
     */
    receipt_view: SceneRunReceiptViewSchema.nullable().default(null),
    /** 稳定错误码（UPPER_SNAKE）；正常终态为 null。 */
    error_code: z.string().min(1).max(120).nullable().default(null),
    /** 面向用户的补充说明（如「上次进程异常退出，本次运行按中断显示」）。 */
    note: z.string().max(500).nullable().default(null),
  })
  .strict();
export type SceneRunSummary = z.infer<typeof SceneRunSummarySchema>;

/* ------------------------------- 文件信封 ------------------------------- */

/**
 * 单一权威文件 growth-data/scene-instances.json：
 * 实例与运行摘要同档（同一写者、同一次原子写、同一擦除闭包）。
 */
export const SceneStoreFileEnvelopeSchema = z
  .object({
    schema_version: z.literal(1),
    instances: z.array(SceneInstanceSchema).max(SCENE_INSTANCES_MAX),
    run_summaries: z.array(SceneRunSummarySchema).max(SCENE_RUN_SUMMARIES_MAX).default([]),
  })
  .strict();
export type SceneStoreFileEnvelope = z.infer<typeof SceneStoreFileEnvelopeSchema>;

/* ------------------------------- 输入 Schema ------------------------------- */

export const SceneInstanceCreateInputSchema = z
  .object({
    instance_id: uuidSchema,
    title: z.string().trim().min(1).max(200),
    purpose: SceneInstancePurposeEnum,
    goal_text: z.string().trim().max(4000).default(''),
    material_authorizations: z.array(SceneMaterialAuthorizationSchema).max(100).default([]),
    source_authorizations: z.array(SceneSourceAuthorizationSchema).max(20).default([]),
    model_authorizations: z.array(SceneModelAuthorizationSchema).max(20).default([]),
    capability_bindings: z.array(SceneCapabilityBindingSchema).max(20).default([]),
    cadence: SceneCadenceSchema.optional(),
    created_at: isoSchema,
  })
  .strict();
export type SceneInstanceCreateInput = z.infer<typeof SceneInstanceCreateInputSchema>;

export const SceneInstanceUpdateInputSchema = z
  .object({
    instance_id: uuidSchema,
    base_revision: z.number().int().min(1),
    title: z.string().trim().min(1).max(200).optional(),
    goal_text: z.string().trim().max(4000).optional(),
    append_material_authorizations: z.array(SceneMaterialAuthorizationSchema).max(100).default([]),
    append_source_authorizations: z.array(SceneSourceAuthorizationSchema).max(20).default([]),
    append_model_authorizations: z.array(SceneModelAuthorizationSchema).max(20).default([]),
    append_capability_bindings: z.array(SceneCapabilityBindingSchema).max(20).default([]),
    /**
     * 定向收口第 3 项：移除已授权资料 / 解绑能力。
     * 移除后该实例的授权范围即缩小，旧授权不能继续用于新运行。
     */
    remove_material_document_ids: z.array(uuidSchema).max(100).default([]),
    remove_source_ids: z.array(z.string().min(1).max(200)).max(20).default([]),
    remove_model_ids: z.array(uuidSchema).max(20).default([]),
    remove_capability_ids: z.array(capabilityIdSchema).max(20).default([]),
    /**
     * 重绑能力版本：同 capability_id 以新版本替换（未在 append 中出现时也生效）。
     */
    rebind_capability_versions: z
      .array(z.object({ capability_id: capabilityIdSchema, capability_version: z.string().trim().min(1).max(40) }).strict())
      .max(20)
      .default([]),
    cadence: SceneCadenceSchema.optional(),
    append_outcome_refs: SceneOutcomeRefsSchema.partial().optional(),
    at: isoSchema,
    detail: z.string().max(500).default(''),
  })
  .strict();
export type SceneInstanceUpdateInput = z.infer<typeof SceneInstanceUpdateInputSchema>;

export const SceneInstanceEnterInputSchema = z
  .object({
    instance_id: uuidSchema,
    base_revision: z.number().int().min(1),
    at: isoSchema,
  })
  .strict();
export type SceneInstanceEnterInput = z.infer<typeof SceneInstanceEnterInputSchema>;

export const SceneInstancePauseInputSchema = z
  .object({
    instance_id: uuidSchema,
    base_revision: z.number().int().min(1),
    reason: z.string().max(500).default(''),
    at: isoSchema,
  })
  .strict();
export type SceneInstancePauseInput = z.infer<typeof SceneInstancePauseInputSchema>;

export const SceneInstanceResumeInputSchema = z
  .object({
    instance_id: uuidSchema,
    base_revision: z.number().int().min(1),
    at: isoSchema,
  })
  .strict();
export type SceneInstanceResumeInput = z.infer<typeof SceneInstanceResumeInputSchema>;

export const SceneInstanceCloseInputSchema = z
  .object({
    instance_id: uuidSchema,
    base_revision: z.number().int().min(1),
    reason: z.string().max(500).default(''),
    at: isoSchema,
  })
  .strict();
export type SceneInstanceCloseInput = z.infer<typeof SceneInstanceCloseInputSchema>;

export const SceneRunSummaryStartInputSchema = z
  .object({
    summary_id: uuidSchema,
    instance_id: uuidSchema,
    run_id: z.string().trim().min(1).max(120),
    run_kind: SceneRunKindEnum,
    started_at: isoSchema,
    scope_summary: SceneRunScopeSummarySchema,
  })
  .strict();
export type SceneRunSummaryStartInput = z.infer<typeof SceneRunSummaryStartInputSchema>;

export const SceneRunSummaryFinishInputSchema = z
  .object({
    summary_id: uuidSchema,
    status: SceneRunStatusEnum,
    ended_at: isoSchema,
    steps: z.number().int().min(0).default(0),
    receipt_available: z.boolean().default(false),
    receipt_id: z.string().min(1).max(120).nullable().default(null),
    /** 脱敏回执视图（可选）：由主进程从 Broker 回执摘出，不含正文/提示/密钥。 */
    receipt_view: SceneRunReceiptViewSchema.nullable().default(null),
    error_code: z.string().min(1).max(120).nullable().default(null),
    note: z.string().max(500).nullable().default(null),
  })
  .strict();
export type SceneRunSummaryFinishInput = z.infer<typeof SceneRunSummaryFinishInputSchema>;

/* ------------------------------- 错误 ------------------------------- */

export class SceneInstanceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SceneInstanceError';
    this.code = code;
  }
}

/* ------------------------------- 纯构造与转换 ------------------------------- */

function changeEntry(
  seq: number,
  at: string,
  actor: 'user' | 'system',
  intent: SceneInstanceChangeIntent,
  fields: string[],
  detail: string,
): SceneInstanceChangeLogEntry {
  return SceneInstanceChangeLogEntrySchema.parse({ seq, at, actor, intent, fields, detail });
}

function appendChange(
  instance: SceneInstance,
  at: string,
  actor: 'user' | 'system',
  intent: SceneInstanceChangeIntent,
  fields: string[],
  detail: string,
): SceneInstanceChangeLogEntry[] {
  const last = instance.change_log.length > 0 ? instance.change_log[instance.change_log.length - 1]! : null;
  const seq = last ? last.seq + 1 : 1;
  return [...instance.change_log, changeEntry(seq, at, actor, intent, fields, detail)].slice(
    -SCENE_INSTANCE_CHANGE_LOG_MAX,
  );
}

function assertNotClosed(instance: SceneInstance): void {
  if (instance.phase === 'closed') {
    throw new SceneInstanceError('ERR_SCENE_INSTANCE_CLOSED', '场景实例已关闭，禁止再变更');
  }
}

function assertRevision(instance: SceneInstance, baseRevision: number): void {
  if (instance.revision !== baseRevision) {
    throw new SceneInstanceError(
      'ERR_SCENE_INSTANCE_REVISION_CONFLICT',
      `场景实例版本冲突：期望 ${String(baseRevision)}，当前 ${instance.revision}`,
    );
  }
}

function assertPhase(instance: SceneInstance, expected: SceneInstancePhase, action: string): void {
  if (instance.phase !== expected) {
    throw new SceneInstanceError(
      'ERR_SCENE_INSTANCE_PHASE',
      `当前相位 ${instance.phase} 不能${action}（需要 ${expected}）`,
    );
  }
}

/** Create：构造 revision=1、phase=draft、change_log=[seq=1 create] 的实例。 */
export function buildSceneInstanceCreate(raw: unknown): SceneInstance {
  const input = SceneInstanceCreateInputSchema.parse(raw);
  const instance: SceneInstance = {
    instance_id: input.instance_id,
    title: input.title,
    purpose: input.purpose,
    phase: 'draft',
    goal_text: input.goal_text,
    material_authorizations: [...input.material_authorizations],
    source_authorizations: [...input.source_authorizations],
    model_authorizations: [...input.model_authorizations],
    capability_bindings: [...input.capability_bindings],
    cadence: input.cadence ?? { enabled: false, kind: 'manual', weekday: null, note: '' },
    outcome_refs: { action_ids: [], reflection_ids: [], knowledge_ids: [] },
    last_entered_at: null,
    entry_count: 0,
    created_at: input.created_at,
    updated_at: input.created_at,
    revision: 1,
    change_log: [
      changeEntry(1, input.created_at, 'user', 'create', ['title', 'purpose', 'goal_text'], '创建长期场景实例'),
    ],
    closed_at: null,
    close_reason: null,
    failure_note: null,
  };
  return SceneInstanceSchema.parse(instance);
}

function dedupeById<T>(items: T[], idOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const id = idOf(item);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

/**
 * Update：覆盖 title/goal_text、追加/移除资料授权、追加/解绑/重绑能力版本、
 * 设周期、追加成果引用；revision+1 并落 change_log。空更新返回原对象不推进 revision。
 *
 * 定向收口第 3 项：范围（资料授权 / 能力绑定）一旦实际变化，处于 active 的实例回到 draft，
 * 必须重新「进入」完成运行前复核才能再运行——旧授权不得用于新配置。
 */
export function applySceneInstanceUpdate(instance: SceneInstance, raw: unknown): SceneInstance {
  assertNotClosed(instance);
  const input = SceneInstanceUpdateInputSchema.parse(raw);
  assertRevision(instance, input.base_revision);
  const fields: string[] = [];
  const next: SceneInstance = { ...instance };
  if (input.title !== undefined && input.title !== instance.title) {
    next.title = input.title;
    fields.push('title');
  }
  if (input.goal_text !== undefined && input.goal_text !== instance.goal_text) {
    next.goal_text = input.goal_text;
    fields.push('goal_text');
  }

  // 资料授权：先移除，再追加（同批内先去重）。
  let materials = instance.material_authorizations;
  if (input.remove_material_document_ids.length > 0) {
    const removed = new Set(input.remove_material_document_ids);
    const kept = materials.filter((item) => !removed.has(item.document_id));
    if (kept.length !== materials.length) {
      materials = kept;
      fields.push('material_authorizations');
    }
  }
  const appendedMaterials = dedupeById(
    input.append_material_authorizations.filter(
      (item) => !materials.some((existing) => existing.document_id === item.document_id),
    ),
    (item) => item.document_id,
  );
  if (appendedMaterials.length > 0) {
    materials = [...materials, ...appendedMaterials];
    if (!fields.includes('material_authorizations')) fields.push('material_authorizations');
  }
  next.material_authorizations = materials;

  // P12 来源授权：先移除（按 source_id），再追加（按 source_id 去重）。
  // 旧档（本片前写入）可能没有该字段，按空集兼容。
  let sourceAuths = instance.source_authorizations ?? [];
  if (input.remove_source_ids.length > 0) {
    const removed = new Set(input.remove_source_ids);
    const kept = sourceAuths.filter((item) => !removed.has(item.source_id));
    if (kept.length !== sourceAuths.length) {
      sourceAuths = kept;
      fields.push('source_authorizations');
    }
  }
  const appendedSources = dedupeById(
    input.append_source_authorizations.filter(
      (item) => !sourceAuths.some((existing) => existing.source_id === item.source_id),
    ),
    (item) => item.source_id,
  );
  if (appendedSources.length > 0) {
    sourceAuths = [...sourceAuths, ...appendedSources];
    if (!fields.includes('source_authorizations')) fields.push('source_authorizations');
  }
  next.source_authorizations = sourceAuths;

  // P13 个人认识授权：先移除（按 model_id），再追加（按 model_id 去重）。旧档按空集兼容。
  let modelAuths = instance.model_authorizations ?? [];
  if (input.remove_model_ids.length > 0) {
    const removed = new Set(input.remove_model_ids);
    const kept = modelAuths.filter((item) => !removed.has(item.model_id));
    if (kept.length !== modelAuths.length) {
      modelAuths = kept;
      fields.push('model_authorizations');
    }
  }
  const appendedModels = dedupeById(
    input.append_model_authorizations.filter(
      (item) => !modelAuths.some((existing) => existing.model_id === item.model_id),
    ),
    (item) => item.model_id,
  );
  if (appendedModels.length > 0) {
    modelAuths = [...modelAuths, ...appendedModels];
    if (!fields.includes('model_authorizations')) fields.push('model_authorizations');
  }
  next.model_authorizations = modelAuths;

  // 能力绑定：解绑 → 追加（按 id 去重，先到者保留）→ 重绑版本（最后生效）。
  let bindings = instance.capability_bindings;
  let capabilityChanged = false;
  if (input.remove_capability_ids.length > 0) {
    const removed = new Set(input.remove_capability_ids);
    const kept = bindings.filter((item) => !removed.has(item.capability_id));
    if (kept.length !== bindings.length) {
      bindings = kept;
      capabilityChanged = true;
    }
  }
  const appendedCapabilities = dedupeById(
    input.append_capability_bindings.filter(
      (item) => !bindings.some((existing) => existing.capability_id === item.capability_id),
    ),
    (item) => item.capability_id,
  );
  if (appendedCapabilities.length > 0) {
    bindings = [...bindings, ...appendedCapabilities];
    capabilityChanged = true;
  }
  if (input.rebind_capability_versions.length > 0) {
    const rebinds = new Map(input.rebind_capability_versions.map((item) => [item.capability_id, item.capability_version]));
    bindings = bindings.map((item) => {
      const wanted = rebinds.get(item.capability_id);
      if (wanted === undefined || wanted === item.capability_version) return item;
      capabilityChanged = true;
      return SceneCapabilityBindingSchema.parse({
        capability_id: item.capability_id,
        capability_version: wanted,
        bound_at: input.at,
      });
    });
  }
  if (capabilityChanged) {
    next.capability_bindings = bindings;
    fields.push('capability_bindings');
  }

  if (input.cadence !== undefined) {
    next.cadence = input.cadence;
    fields.push('cadence');
  }
  if (input.append_outcome_refs !== undefined) {
    const merged = SceneOutcomeRefsSchema.parse({
      action_ids: dedupeById(
        [...instance.outcome_refs.action_ids, ...(input.append_outcome_refs.action_ids ?? [])],
        (id) => id,
      ),
      reflection_ids: dedupeById(
        [...instance.outcome_refs.reflection_ids, ...(input.append_outcome_refs.reflection_ids ?? [])],
        (id) => id,
      ),
      knowledge_ids: dedupeById(
        [...instance.outcome_refs.knowledge_ids, ...(input.append_outcome_refs.knowledge_ids ?? [])],
        (id) => id,
      ),
    });
    if (JSON.stringify(merged) !== JSON.stringify(instance.outcome_refs)) {
      next.outcome_refs = merged;
      fields.push('outcome_refs');
    }
  }
  if (fields.length === 0) return instance;

  // 范围实际变化 → 已进入的实例回到草稿，强制重新复核。
  const scopeChanged =
    fields.includes('material_authorizations') ||
    fields.includes('source_authorizations') ||
    fields.includes('model_authorizations') ||
    fields.includes('capability_bindings');
  if (scopeChanged && instance.phase === 'active') {
    next.phase = 'draft';
    fields.push('phase');
  }
  next.revision = instance.revision + 1;
  next.updated_at = input.at;
  next.change_log = appendChange(
    instance,
    input.at,
    'user',
    'update',
    fields,
    input.detail || (scopeChanged ? '更新场景实例（范围变更，需重新进入复核）' : '更新场景实例'),
  );
  return SceneInstanceSchema.parse(next);
}

/**
 * Enter：draft → active，或 active 再进入（刷新进入时刻/计数）。
 * 调用方必须先完成运行前复核（能力版本 + 资料来源授权），进入成功即代表本次范围已核验。
 */
export function applySceneInstanceEnter(instance: SceneInstance, raw: unknown): SceneInstance {
  const input = SceneInstanceEnterInputSchema.parse(raw);
  assertNotClosed(instance);
  assertRevision(instance, input.base_revision);
  if (instance.phase !== 'draft' && instance.phase !== 'active') {
    throw new SceneInstanceError(
      'ERR_SCENE_INSTANCE_PHASE',
      `当前相位 ${instance.phase} 不能进入（需要 draft 或 active；暂停中请先重开）`,
    );
  }
  const next: SceneInstance = {
    ...instance,
    phase: 'active',
    last_entered_at: input.at,
    entry_count: instance.entry_count + 1,
    revision: instance.revision + 1,
    updated_at: input.at,
  };
  next.change_log = appendChange(
    instance,
    input.at,
    'user',
    'enter',
    instance.phase === 'draft' ? ['phase', 'last_entered_at'] : ['last_entered_at'],
    instance.phase === 'draft' ? '启用场景实例（本次范围已复核）' : '重新进入场景实例（本次范围已复核）',
  );
  return SceneInstanceSchema.parse(next);
}

/** Pause：active → paused（暂停期间拒绝新运行）。 */
export function applySceneInstancePause(instance: SceneInstance, raw: unknown): SceneInstance {
  const input = SceneInstancePauseInputSchema.parse(raw);
  assertNotClosed(instance);
  assertRevision(instance, input.base_revision);
  assertPhase(instance, 'active', '暂停');
  const next: SceneInstance = {
    ...instance,
    phase: 'paused',
    revision: instance.revision + 1,
    updated_at: input.at,
  };
  next.change_log = appendChange(instance, input.at, 'user', 'pause', ['phase'], input.reason || '暂停场景实例');
  return SceneInstanceSchema.parse(next);
}

/**
 * Resume：paused → active。
 * 重开**不**自动恢复运行授权：调用方须在重开后重新进入（复核能力版本与资料授权）。
 */
export function applySceneInstanceResume(instance: SceneInstance, raw: unknown): SceneInstance {
  const input = SceneInstanceResumeInputSchema.parse(raw);
  assertNotClosed(instance);
  assertRevision(instance, input.base_revision);
  assertPhase(instance, 'paused', '重开');
  const next: SceneInstance = {
    ...instance,
    phase: 'active',
    failure_note: null,
    revision: instance.revision + 1,
    updated_at: input.at,
  };
  next.change_log = appendChange(instance, input.at, 'user', 'resume', ['phase'], '重开场景实例');
  return SceneInstanceSchema.parse(next);
}

/**
 * Close：任意非终态 → closed。
 * 收敛临时内容：清空 goal_text 与资料授权引用（临时读授权随实例收敛），
 * 保留 title / capability_bindings / outcome_refs 作为历史；幂等（已 closed 返回 existing）。
 */
export function applySceneInstanceClose(
  instance: SceneInstance,
  raw: unknown,
): { instance: SceneInstance; existing: boolean } {
  const input = SceneInstanceCloseInputSchema.parse(raw);
  if (instance.phase === 'closed') return { instance, existing: true };
  assertRevision(instance, input.base_revision);
  const next: SceneInstance = {
    ...instance,
    phase: 'closed',
    goal_text: '',
    material_authorizations: [],
    source_authorizations: [],
    model_authorizations: [],
    closed_at: input.at,
    close_reason: input.reason ? input.reason : null,
    revision: instance.revision + 1,
    updated_at: input.at,
  };
  next.change_log = appendChange(instance, input.at, 'user', 'close', ['phase', 'closed_at'], input.reason || '关闭场景实例');
  return { instance: SceneInstanceSchema.parse(next), existing: false };
}

/** 可用判定：只有 active 实例能发起新运行。 */
export function isSceneInstanceUsable(instance: SceneInstance): boolean {
  return instance.phase === 'active';
}

/** 规范化口径：同一实例语义的字段快照（幂等指纹/对账用）。 */
export function canonicalSceneInstanceKey(instance: SceneInstance): string {
  return JSON.stringify({
    instance_id: instance.instance_id,
    title: instance.title,
    purpose: instance.purpose,
    goal_text: instance.goal_text,
    material_document_ids: instance.material_authorizations.map((item) => item.document_id).sort(),
    model_authorizations: [...(instance.model_authorizations ?? [])]
      .map((item) => `${item.model_id}@${item.version}`)
      .sort(),
    capability_bindings: [...instance.capability_bindings]
      .map((item) => `${item.capability_id}@${item.capability_version}`)
      .sort(),
  });
}

/* ------------------------------- 运行摘要纯函数 ------------------------------- */

/** Start：构造 status='running'、ended_at=null 的运行摘要。 */
export function buildSceneRunSummary(raw: unknown): SceneRunSummary {
  const input = SceneRunSummaryStartInputSchema.parse(raw);
  const summary: SceneRunSummary = {
    summary_id: input.summary_id,
    instance_id: input.instance_id,
    run_id: input.run_id,
    run_kind: input.run_kind,
    status: 'running',
    started_at: input.started_at,
    ended_at: null,
    steps: 0,
    scope_summary: input.scope_summary,
    receipt_available: false,
    receipt_id: null,
    receipt_view: null,
    error_code: null,
    note: null,
  };
  return SceneRunSummarySchema.parse(summary);
}

/** 终态判定（含 interrupted）。 */
export function isSceneRunSummaryTerminal(summary: SceneRunSummary): boolean {
  return SCENE_RUN_TERMINAL_STATUSES.includes(summary.status);
}

/**
 * Finish：running → 终态。
 * 同终态重放幂等（existing:true）；已结算为不同终态 → ERR_SCENE_RUN_ALREADY_SETTLED
 * （迟到结果不得覆盖已确认的取消/中断）。
 */
export function applySceneRunSummaryFinish(
  summary: SceneRunSummary,
  raw: unknown,
): { summary: SceneRunSummary; existing: boolean } {
  const input = SceneRunSummaryFinishInputSchema.parse(raw);
  if (!SCENE_RUN_TERMINAL_STATUSES.includes(input.status)) {
    throw new SceneInstanceError('ERR_SCENE_RUN_STATUS_INVALID', `结算状态必须是终态（收到 ${input.status}）`);
  }
  if (isSceneRunSummaryTerminal(summary)) {
    if (summary.status === input.status) return { summary, existing: true };
    throw new SceneInstanceError(
      'ERR_SCENE_RUN_ALREADY_SETTLED',
      `运行已结算为 ${summary.status}，拒绝改记为 ${input.status}`,
    );
  }
  const next: SceneRunSummary = {
    ...summary,
    status: input.status,
    ended_at: input.ended_at,
    steps: input.steps,
    receipt_available: input.receipt_available,
    receipt_id: input.receipt_id,
    receipt_view: input.receipt_view,
    error_code: input.error_code,
    note: input.note,
  };
  return { summary: SceneRunSummarySchema.parse(next), existing: false };
}

/**
 * 结算时补齐范围摘要的「实际送达」部分（定向收口第 1 项）。
 * 只补不覆盖：调用方在启动时写入配置侧数字，结算时把实际送达/实际调用补上。
 */
export function applySceneRunSummaryScope(
  summary: SceneRunSummary,
  patch: {
    capability_ids?: string[];
    material_count?: number;
    selection_commitment?: string | null;
    projection_commitment?: string | null;
    configured_material_count?: number;
    delivered_knowledge_count?: number;
    invoked_capability_ids?: string[];
    external_capability_evidence?: SceneExternalCapabilityEvidence[];
  },
): SceneRunSummary {
  const merged = SceneRunScopeSummarySchema.parse({
    ...summary.scope_summary,
    ...(patch.capability_ids !== undefined ? { capability_ids: patch.capability_ids } : {}),
    ...(patch.material_count !== undefined ? { material_count: patch.material_count } : {}),
    ...(patch.selection_commitment !== undefined ? { selection_commitment: patch.selection_commitment } : {}),
    ...(patch.projection_commitment !== undefined ? { projection_commitment: patch.projection_commitment } : {}),
    ...(patch.configured_material_count !== undefined
      ? { configured_material_count: patch.configured_material_count }
      : {}),
    ...(patch.delivered_knowledge_count !== undefined
      ? { delivered_knowledge_count: patch.delivered_knowledge_count }
      : {}),
    ...(patch.invoked_capability_ids !== undefined ? { invoked_capability_ids: patch.invoked_capability_ids } : {}),
    ...(patch.external_capability_evidence !== undefined
      ? { external_capability_evidence: patch.external_capability_evidence }
      : {}),
  });
  return SceneRunSummarySchema.parse({ ...summary, scope_summary: merged });
}

/**
 * 冷重启扫描：仍为 running 的摘要按「未结算」记为 interrupted。
 * 只改状态与说明，不动 started_at；已结算摘要原样返回（existing:true）。
 */
export function applySceneRunSummaryInterrupt(
  summary: SceneRunSummary,
  raw: { at: string; note?: string },
): { summary: SceneRunSummary; existing: boolean } {
  if (isSceneRunSummaryTerminal(summary)) return { summary, existing: true };
  const next: SceneRunSummary = {
    ...summary,
    status: 'interrupted',
    ended_at: raw.at,
    note: raw.note ?? '上次进程异常退出，本次运行按中断记录（如需继续请重新进入并授权）',
  };
  return { summary: SceneRunSummarySchema.parse(next), existing: false };
}

/**
 * 同一实例的摘要保留上限：按 started_at 升序保留最新 N 条（淘汰最旧）。
 * 返回需要保留的 summary_id 集合，调用方据此裁剪文件。
 */
export function selectRetainedRunSummaries(
  summaries: SceneRunSummary[],
  instanceId: string,
  max = SCENE_RUN_SUMMARIES_PER_INSTANCE_MAX,
): string[] {
  const mine = summaries
    .filter((item) => item.instance_id === instanceId)
    .slice()
    .sort((a, b) => (a.started_at === b.started_at ? a.summary_id.localeCompare(b.summary_id) : a.started_at < b.started_at ? -1 : 1));
  const keep = mine.slice(Math.max(0, mine.length - max));
  return keep.map((item) => item.summary_id);
}
