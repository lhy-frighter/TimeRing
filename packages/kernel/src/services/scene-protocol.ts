import { z } from 'zod';
import {
  CAPABILITY_SCOPE_NAMES,
  type CapabilityManifestInput,
  type ProjectReferenceCard,
} from './capability-registry';

/**
 * M5B 场景协议四件套 + 学习室首个 Manifest（用户开工卡 m01421）。
 *
 * 边界（0016-A / SCENE-CONTRACT / m01421）：
 * - 学习室仅接受 purpose='knowledge_review'、entry_type='user_initiated'；
 * - 只读用户显式选择的 Context Package，禁读完整个人模型/其他行动/其他复盘/原始 ICS/Evidence Vault 原文；
 * - 默认临时记忆，不自动建立 Goal/Commitment/Action/KnowledgeUnit/Model；
 * - 候选最多两条（learning_outline + 可选 action_step）；
 * - 网络默认关闭；模型经 ModelGateway 代理（Worker 永远拿不到 Key）；
 * - SceneReceipt 只含稳定码、计数与引擎执行证据（PID/项目/SHA/适配器版本/组件），不含正文/路径/密钥/prompt/原始错误。
 */

export const SCENE_PROTOCOL_VERSION = 'gp-scene-protocol-v1';
export const SCENE_MANIFEST_VERSION = 'gp-scene-manifest-v1';
export const SCENE_SESSION_VERSION = 'gp-scene-session-v1';
export const SCENE_TICKET_VERSION = 'gp-scene-ticket-v1';
export const SCENE_RECEIPT_VERSION = 'gp-scene-receipt-v1';
export const SCENE_CANDIDATE_VERSION = 'gp-scene-candidate-v1';
export const SCENE_WORKER_RESULT_VERSION = 'gp-scene-worker-result-v1';

/** 场景目的词表：knowledge_review=学习室（M5B）；world_exploration=世界视野舱（M5C）；external_signal_learning=外部信号驱动的学习拆解（M5D 纵贯）。 */
export const SCENE_PURPOSES = ['knowledge_review', 'world_exploration', 'external_signal_learning'] as const;
export type ScenePurpose = (typeof SCENE_PURPOSES)[number];

/** 候选类型词表：learning_outline/action_step（M5B 学习室）；world_signal（M5C 世界舱）。 */
export const SCENE_CANDIDATE_TYPES = ['learning_outline', 'action_step', 'world_signal'] as const;
export type SceneCandidateType = (typeof SCENE_CANDIDATE_TYPES)[number];

/** M5C 世界舱固定主题（开工卡 m03195：PoC 只开放一个固定主题）。 */
export const WORLD_TOPIC = 'AI 与技术变化';
/** 世界舱时间范围词表。 */
export const WORLD_TIME_WINDOWS = ['24h', '7d'] as const;
export type WorldTimeWindow = (typeof WORLD_TIME_WINDOWS)[number];
/**
 * 世界舱出站域名（closeout 裁决 m04527）：只读连接器改用 arXiv 与 GitHub 官方公开接口，
 * World Monitor 降级为设计参照（其 Hosted API 受独立 EULA 管辖，匿名令牌路径退出产品）。
 */
export const WORLD_SOURCE_DOMAINS = ['export.arxiv.org', 'api.github.com'] as const;
export const ARXIV_API_BASE = 'https://export.arxiv.org';
export const GITHUB_API_BASE = 'https://api.github.com';
/** 连接器为本仓内实现；引擎身份以项目 id + 适配器版本锚定（无外部 commit）。 */
export const WORLD_CABIN_CONNECTOR_PROJECT_ID = 'growth-partner/world-cabin-connector';
export const WORLD_CABIN_ADAPTER_VERSION = 'm5c-adapter-v1';
/** 单次读取上限（条）与展示上限（条）。 */
export const WORLD_MAX_ITEMS = 20;
export const WORLD_DISPLAY_MAX = 8;

export const SCENE_MAX_CANDIDATES = 2;

/** 传给 Worker 的材料严格投影总大小硬上限（UTF-8 字节）。 */
export const SCENE_PROJECTION_MAX_BYTES = 262144;

/** Worker 硬超时（毫秒）；到点终止子进程，不产候选。 */
export const SCENE_WORKER_TIMEOUT_MS = 120000;

const scopeNameSchema = z.enum(CAPABILITY_SCOPE_NAMES);

const sha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const uuidSchema = z.string().uuid();
const isoSchema = z.string().datetime();

const commitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const sceneIdSchema = z.string().regex(/^[a-z][a-z0-9-]{2,63}$/);

// ==================== SceneManifest ====================

export const SceneManifestSchema = z
  .object({
    version: z.literal(SCENE_MANIFEST_VERSION),
    scene_id: sceneIdSchema,
    title: z.string().min(1).max(120),
    entry_type: z.literal('user_initiated'),
    allowed_purposes: z.array(z.enum(SCENE_PURPOSES)).min(1).max(2),
    /** M5B 学习室：知识 Context Package 边界；世界舱无知识 CP，该块缺省。 */
    context_package: z
      .object({
        read_only: z.literal(true),
        requires_explicit_selection: z.literal(true),
        max_items: z.literal(12),
      })
      .strict()
      .optional(),
    /** M5C 世界舱：主题/时间范围/读取与展示上限（与 context_package 二选一）。 */
    world_query: z
      .object({
        topic: z.string().min(1).max(60),
        time_windows: z.array(z.enum(WORLD_TIME_WINDOWS)).min(1).max(2),
        max_items: z.number().int().min(1).max(WORLD_MAX_ITEMS),
        display_max: z.number().int().min(1).max(WORLD_DISPLAY_MAX),
      })
      .strict()
      .optional(),
    forbidden_reads: z.array(z.string().min(1).max(80)).min(1).max(16),
    memory: z
      .object({
        temporary_only: z.literal(true),
        writes_long_term: z.literal(false),
      })
      .strict(),
    max_candidates: z.number().int().min(1).max(8),
    candidate_types: z.array(z.enum(SCENE_CANDIDATE_TYPES)).min(1).max(2),
    auto_create_objects: z.literal(false),
    capability_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
    engine: z
      .object({
        kind: z.enum(['openmaic', 'connector']),
        project_id: z.string().min(1).max(64),
        /** openmaic 必须锚定上游 pinned commit；connector（本仓实现）可省略。 */
        commit_sha: commitShaSchema.optional(),
        adapter_version: z.string().min(1).max(40),
      })
      .strict()
      .superRefine((engine, ctx) => {
        if (engine.kind === 'openmaic' && !engine.commit_sha) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'openmaic engine requires the pinned commit_sha' });
        }
      }),
    timeout_ms: z.number().int().min(1000).max(600000),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const hasCp = manifest.context_package !== undefined;
    const hasWorld = manifest.world_query !== undefined;
    if (hasCp === hasWorld) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'manifest must declare exactly one of context_package (learning) or world_query (world cabin)',
      });
    }
    if (manifest.allowed_purposes[0] === 'world_exploration' && !hasWorld) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'world_exploration requires world_query' });
    }
    if (
      (manifest.allowed_purposes.includes('knowledge_review') || manifest.allowed_purposes.includes('external_signal_learning')) &&
      !hasCp
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'learning purposes require context_package' });
    }
  });

export type SceneManifest = z.infer<typeof SceneManifestSchema>;

// ==================== SceneSession ====================

export const SceneSessionSchema = z
  .object({
    version: z.literal(SCENE_SESSION_VERSION),
    session_id: uuidSchema,
    scene_id: sceneIdSchema,
    web_contents_id: z.number().int().nonnegative(),
    purpose: z.enum(SCENE_PURPOSES),
    status: z.enum(['active', 'exited', 'cancelled', 'failed']),
    /** M5B 学习室：知识 Context Package 绑定；世界舱缺省。 */
    context_package_ref: z
      .object({
        selection_commitment: sha256Schema,
        generation: z.number().int().nonnegative(),
        anchor_id: uuidSchema,
      })
      .strict()
      .optional(),
    /** M5C 世界舱：主题/时间窗/出站域名绑定；学习室缺省。 */
    world_scope: z
      .object({
        topic: z.string().min(1).max(60),
        time_window: z.enum(WORLD_TIME_WINDOWS),
        domains: z.array(z.string().min(1).max(253)).min(1).max(8),
      })
      .strict()
      .optional(),
    /** M5D 纵贯：外部信号一次性交接绑定（ID 与 commitment，不带正文）。 */
    handoff_ref: z
      .object({
        handoff_id: uuidSchema,
        ticket_id: uuidSchema,
        commitment: sha256Schema,
        signal_id: z.string().min(8).max(80),
        provider: z.string().min(1).max(64),
      })
      .strict()
      .optional(),
    created_at: isoSchema,
    exited_at: isoSchema.nullable(),
    issued_ticket_ids: z.array(uuidSchema).max(16),
  })
  .strict()
  .superRefine((session, ctx) => {
    const bindings = [session.context_package_ref, session.world_scope, session.handoff_ref].filter(
      (binding) => binding !== undefined,
    ).length;
    if (bindings !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'session must bind exactly one of context_package_ref, world_scope or handoff_ref' });
    }
  });

export type SceneSession = z.infer<typeof SceneSessionSchema>;

// ==================== CapabilityInvocationTicket ====================

export const CapabilityInvocationTicketSchema = z
  .object({
    version: z.literal(SCENE_TICKET_VERSION),
    ticket_id: uuidSchema,
    scene_id: sceneIdSchema,
    scene_session_id: uuidSchema,
    web_contents_id: z.number().int().nonnegative(),
    capability_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
    capability_version: z.string().min(1).max(40),
    purpose: z.enum(SCENE_PURPOSES),
    selection_commitment: sha256Schema,
    generation: z.number().int().nonnegative(),
    read_scopes: z.array(scopeNameSchema).max(8),
    write_scopes: z.array(scopeNameSchema).max(8),
    network: z
      .object({
        enabled: z.boolean(),
        domains: z.array(z.string().min(1).max(253)).max(8),
      })
      .strict()
      .superRefine((network, ctx) => {
        if (network.enabled && network.domains.length === 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'enabled network needs explicit domains' });
        }
        if (!network.enabled && network.domains.length > 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'disabled network must not carry domains' });
        }
      }),
    /** M5C 世界舱：票据额外绑定主题与时间窗；学习室缺省。 */
    world_binding: z
      .object({
        topic: z.string().min(1).max(60),
        time_window: z.enum(WORLD_TIME_WINDOWS),
      })
      .strict()
      .optional(),
    model_access: z
      .object({
        allowed: z.boolean(),
        via: z.enum(['model_gateway_proxy', 'deterministic_double']),
      })
      .strict(),
    issued_at: isoSchema,
    expires_at: isoSchema,
    consumed_at: isoSchema.nullable(),
    revoked: z.boolean(),
  })
  .strict();

export type CapabilityInvocationTicket = z.infer<typeof CapabilityInvocationTicketSchema>;

// ==================== M5D：跨场景一次性交接证据（Receipt 用；ID+commitment，无正文） ====================

export const SceneHandoffEvidenceSchema = z
  .object({
    handoff_id: uuidSchema,
    ticket_id: uuidSchema,
    commitment: sha256Schema,
    signal_id: z.string().min(8).max(80),
    provider: z.string().min(1).max(64),
    /** M5D closeout：目标 Receipt 必须能精确回指来源世界舱运行（与交接包 source 逐字一致）。 */
    source_scene_id: sceneIdSchema,
    source_scene_session_id: uuidSchema,
    source_run_id: z.string().min(1).max(80),
    source_candidate_id: z.string().min(1).max(80),
  })
  .strict();

export type SceneHandoffEvidence = z.infer<typeof SceneHandoffEvidenceSchema>;

// ==================== SceneReceipt ====================

export const SceneReceiptSchema = z
  .object({
    version: z.literal(SCENE_RECEIPT_VERSION),
    receipt_id: uuidSchema,
    scene_id: sceneIdSchema,
    scene_session_id: uuidSchema,
    purpose: z.enum(SCENE_PURPOSES),
    run_id: z.string().min(1).max(80),
    status: z.enum(['completed', 'cancelled', 'failed', 'expired']),
    started_at: isoSchema,
    finished_at: isoSchema,
    audit_ids: z.array(z.number().int().nonnegative()).max(64),
    candidates_emitted: z.number().int().nonnegative(),
    candidates_accepted: z.number().int().nonnegative(),
    candidates_rejected: z.number().int().nonnegative(),
    tickets_issued: z.number().int().nonnegative(),
    tickets_consumed: z.number().int().nonnegative(),
    tickets_revoked: z.number().int().nonnegative(),
    worker_evidence: z
      .object({
        pid: z.number().int().positive(),
        project_id: z.string().min(1).max(64),
        commit_sha: commitShaSchema,
        adapter_version: z.string().min(1).max(40),
        components: z.array(z.string().min(1).max(120)).max(16),
      })
      .strict()
      .nullable(),
    /** M5C 连接器执行证据（与 worker_evidence 互斥，见文末 superRefine；均为空=预执行失败/取消未执行）。 */
    connector_evidence: z
      .object({
        provider: z.string().min(1).max(64),
        endpoints: z.array(z.string().min(1).max(200)).min(1).max(8),
        observed_at: isoSchema,
        item_count: z.number().int().nonnegative(),
        /** 免凭据公开接口（arXiv/GitHub）不签发会话，该字段可缺省。 */
        session_kind: z.enum(['anonymous_session', 'user_key']).optional(),
      })
      .strict()
      .nullable()
      .optional(),
    /** M5D 纵贯：一次性交接证据（ID+commitment，无正文）；与 connector_evidence 互斥。 */
    handoff_evidence: SceneHandoffEvidenceSchema.nullable().optional(),
    error_code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/, 'error_code must be a stable UPPER_SNAKE code')
      .nullable(),
    temporary_permissions_revoked: z.literal(true),
  })
  .strict()
  .superRefine((receipt, ctx) => {
    const hasWorker = receipt.worker_evidence !== null;
    const hasConnector = receipt.connector_evidence !== null && receipt.connector_evidence !== undefined;
    const hasHandoff = receipt.handoff_evidence !== null && receipt.handoff_evidence !== undefined;
    if (hasWorker && hasConnector) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'worker_evidence and connector_evidence are mutually exclusive' });
    }
    if (hasHandoff && hasConnector) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'handoff_evidence and connector_evidence are mutually exclusive' });
    }
    if (receipt.status === 'completed' && receipt.purpose === 'knowledge_review' && !hasWorker) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'completed knowledge_review requires worker_evidence' });
    }
    if (receipt.status === 'completed' && receipt.purpose === 'world_exploration' && !hasConnector) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'completed world_exploration requires connector_evidence' });
    }
    if (receipt.status === 'completed' && receipt.purpose === 'external_signal_learning') {
      if (!hasWorker) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'completed external_signal_learning requires worker_evidence' });
      }
      if (!hasHandoff) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'completed external_signal_learning requires handoff_evidence' });
      }
    }
  });

export type SceneReceipt = z.infer<typeof SceneReceiptSchema>;

// ==================== WorldSignal（M5C 外部信号；外部出处不走 UUID source_refs） ====================

export const WORLD_SIGNAL_VERSION = 'gp-world-signal-v1';

/**
 * 外部信号严格投影：每条必须可追溯（provider + original_source_url），必须可判新鲜度。
 * 无出处或新鲜度不可判的条目进 blocked_items，不作为正常候选展示。
 */
export const WorldSignalSchema = z
  .object({
    version: z.literal(WORLD_SIGNAL_VERSION),
    /** 确定性派生（对 provider+url 归一后取 sha256 前缀），同源重复条目天然同 id。 */
    signal_id: z.string().min(8).max(80),
    topic: z.string().min(1).max(60),
    title: z.string().min(1).max(200),
    summary_or_excerpt: z.string().max(2000),
    provider: z.string().min(1).max(64),
    original_source_url: z
      .string()
      .url()
      .max(500)
      .refine((url) => /^https?:\/\//i.test(url), { message: 'original_source_url must be an http(s) URL' }),
    /** arxiv/新闻有发布时间；trending repos 这类聚合视图无发布时间 → null（新鲜度按 observed_at 判）。 */
    published_at: isoSchema.nullable(),
    observed_at: isoSchema,
    freshness_state: z.enum(['fresh', 'recent', 'stale']),
    /**
     * 新鲜度依据（closeout P1-2）：published_at=条目自带发布时间；
     * observed_at_aggregate=仅限明确的实时聚合视图（缺发布时间也不得默认 fresh）。
     */
    freshness_basis: z.enum(['published_at', 'observed_at_aggregate']),
    source_kind: z.enum(['news', 'research', 'social', 'aggregator', 'official']),
    statement_kind: z.enum(['factual_report', 'opinion', 'analysis', 'system_inference']),
  })
  .strict()
  .superRefine((value, ctx) => {
    // closeout（第二轮 P1）：跨字段新鲜度约束进 Schema，不再只靠连接器自律。
    if (value.freshness_basis === 'published_at' && value.published_at === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['published_at'],
        message: 'freshness_basis=published_at requires a non-null published_at',
      });
    }
    if (value.freshness_basis === 'observed_at_aggregate' && value.source_kind !== 'aggregator') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['freshness_basis'],
        message: 'freshness_basis=observed_at_aggregate is only allowed for source_kind=aggregator',
      });
    }
  });

export type WorldSignal = z.infer<typeof WorldSignalSchema>;

// ==================== M5D：跨场景一次性交接（世界信号 → 学习室） ====================

export const SCENE_HANDOFF_VERSION = 'gp-scene-handoff-v1';
/** 交接目标目的词：外部信号驱动的学习拆解（M5D 纵贯）。 */
export const HANDOFF_PURPOSE = 'external_signal_learning';
/** 交接票据 TTL：10 分钟（开工卡 §2 建议）。 */
export const HANDOFF_TICKET_TTL_MS = 600000;

/**
 * 一次性跨场景交接包：只允许携带用户明确选择的一条 WorldSignal 严格投影，
 * 并绑定来源 scene/session/run/candidate、目标 scene 与 purpose、窗口身份与 commitment。
 * 主进程私有保存；renderer 只拿不透明 ticket id 与安全预览。
 */
export const SceneHandoffPackageSchema = z
  .object({
    version: z.literal(SCENE_HANDOFF_VERSION),
    handoff_id: uuidSchema,
    source: z
      .object({
        scene_id: z.literal('world-cabin'),
        session_id: uuidSchema,
        run_id: z.string().min(1).max(80),
        candidate_id: uuidSchema,
      })
      .strict(),
    target: z
      .object({
        scene_id: sceneIdSchema,
        purpose: z.literal(HANDOFF_PURPOSE),
      })
      .strict(),
    web_contents_id: z.number().int().nonnegative(),
    /** 用户明确选择的那一条信号（13 字段严格投影，复用 WorldSignalSchema）。 */
    signal: WorldSignalSchema,
    /** 绑定全部信号字段与来源/目标身份的规范化承诺（防篡改、防偷换）。 */
    commitment: sha256Schema,
    issued_at: isoSchema,
    expires_at: isoSchema,
    consumed_at: isoSchema.nullable(),
  })
  .strict();

export type SceneHandoffPackage = z.infer<typeof SceneHandoffPackageSchema>;

/**
 * 交接票据（主进程私有全量记录；renderer 只见 ticket_id 与安全预览）。
 * 一次消费：交给学习室 Worker 即消费，不得二次执行。
 */
export const SceneHandoffTicketSchema = z
  .object({
    version: z.literal(SCENE_HANDOFF_VERSION),
    ticket_id: uuidSchema,
    handoff_id: uuidSchema,
    source_scene_id: z.literal('world-cabin'),
    source_session_id: uuidSchema,
    source_run_id: z.string().min(1).max(80),
    source_candidate_id: uuidSchema,
    target_scene_id: sceneIdSchema,
    purpose: z.literal(HANDOFF_PURPOSE),
    web_contents_id: z.number().int().nonnegative(),
    commitment: sha256Schema,
    issued_at: isoSchema,
    expires_at: isoSchema,
    consumed_at: isoSchema.nullable(),
    revoked: z.boolean(),
  })
  .strict();

export type SceneHandoffTicket = z.infer<typeof SceneHandoffTicketSchema>;

// ==================== Worker 输出（进主进程前必须过这层） ====================

export const SceneWorkerResultSchema = z
  .object({
    version: z.literal(SCENE_WORKER_RESULT_VERSION),
    run_id: z.string().min(1).max(80),
    scene_session_id: uuidSchema,
    status: z.enum(['completed', 'failed', 'cancelled']),
    engine: z
      .object({
        kind: z.literal('openmaic'),
        project_id: z.string().min(1).max(64),
        commit_sha: commitShaSchema,
        adapter_version: z.string().min(1).max(40),
        components: z.array(z.string().min(1).max(120)).max(16),
      })
      .strict(),
    outlines: z
      .array(
        z
          .object({
            id: z.string().min(1).max(80),
            type: z.enum(['slide', 'quiz', 'interactive', 'pbl']),
            title: z.string().min(1).max(200),
            description: z.string().min(1).max(2000),
            key_points: z.array(z.string().min(1).max(300)).max(12),
            order: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(12),
    error_code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/, 'error_code must be a stable UPPER_SNAKE code')
      .nullable(),
    /** closeout P0-3 恶意探针回报（仅 mode=permission_probe 的诊断请求携带） */
    probe_attempts: z.record(z.string()).optional(),
  })
  .strict();

export type SceneWorkerResult = z.infer<typeof SceneWorkerResultSchema>;

// ==================== CandidateEnvelope（场景候选） ====================

export const SceneCandidateEnvelopeSchema = z
  .object({
    version: z.literal(SCENE_CANDIDATE_VERSION),
    candidate_id: uuidSchema,
    candidate_type: z.enum(SCENE_CANDIDATE_TYPES),
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(2000),
    source_refs: z.array(uuidSchema).max(12),
    selection_commitment: sha256Schema,
    generation: z.number().int().nonnegative(),
    engine: z
      .object({
        kind: z.enum(['openmaic', 'connector']),
        project_id: z.string().min(1).max(64),
        /** openmaic 必须锚定上游 pinned commit；connector（本仓实现）可省略。 */
        commit_sha: commitShaSchema.optional(),
        adapter_version: z.string().min(1).max(40),
      })
      .strict()
      .superRefine((engine, ctx) => {
        if (engine.kind === 'openmaic' && !engine.commit_sha) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'openmaic engine requires the pinned commit_sha' });
        }
      }),
    evidence: z
      .object({
        facts: z.array(z.string().min(1).max(300)).max(8),
        inferences: z.array(z.string().min(1).max(300)).max(8),
      })
      .strict(),
    expires_at: isoSchema,
    status: z.literal('pending'),
    simulated: z.literal(false),
    /** M5C 世界信号：外部出处走这个严格结构，绝不塞 UUID source_refs。 */
    world_signal: WorldSignalSchema.optional(),
    /** M5D 纵贯：学习室候选的一次性交接出处（仅 ID，不含正文/URL）。 */
    handoff_ref: z
      .object({
        handoff_id: uuidSchema,
        ticket_id: uuidSchema,
        signal_id: z.string().min(8).max(80),
        provider: z.string().min(1).max(64),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((envelope, ctx) => {
    const isWorld = envelope.candidate_type === 'world_signal';
    if (isWorld && envelope.world_signal === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'world_signal candidate requires world_signal payload' });
    }
    if (isWorld && envelope.source_refs.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'world_signal candidates carry external references, not kernel UUIDs' });
    }
    if (!isWorld && envelope.world_signal !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'world_signal payload only allowed on world_signal candidates' });
    }
    if (envelope.handoff_ref !== undefined) {
      if (isWorld) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'world_signal candidates never carry handoff refs' });
      }
      if (envelope.source_refs.length > 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'handoff-sourced candidates carry external references, not kernel UUIDs' });
      }
    }
  });

export type SceneCandidateEnvelope = z.infer<typeof SceneCandidateEnvelopeSchema>;

// ==================== 措辞门（宣称掌握 / 评分 / 人格判断一律拒绝） ====================

const BANNED_WORDING: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /已掌握|已经掌握|掌握了|掌握度/, reason: 'mastery_claim' },
  { pattern: /成长分|评分[:：]?\s*\d|人格(?:测试|判断|画像)|人格类型/, reason: 'scoring_or_persona' },
  { pattern: /你应该永远|你必须|我诊断你|你的问题是/, reason: 'authority_over_user' },
  { pattern: /api[_-]?key|token|bearer\s+[a-z0-9]/i, reason: 'credential_like_content' },
];

/** 措辞门：命中禁用措辞即抛 ERR_SCENE_WORDING（reason 进 detail，不进正文）。 */
export function assertSceneWording(text: string): void {
  for (const rule of BANNED_WORDING) {
    if (rule.pattern.test(text)) {
      const error = new Error('ERR_SCENE_WORDING') as Error & { detail?: string };
      error.detail = rule.reason;
      throw error;
    }
  }
}

// ==================== OpenMAIC 事实卡 + 能力 Manifest（固定数据） ====================

/** Pinned upstream: THU-MAIC/OpenMAIC @ main（2026-11-17 核验）。 */
export const OPENMAIC_PINNED_COMMIT_SHA = '2da5a456e4f0330fe0963fbd0da22869c6fb9870';
export const OPENMAIC_PINNED_VERSION = '1.5.0-rc.3';
export const OPENMAIC_ADAPTER_VERSION = 'm5b-adapter-v1';

export const OPENMAIC_PROJECT_REFERENCE_CARD = {
  project_id: 'openmaic',
  name: 'OpenMAIC (Open Multi-Agent Interactive Classroom)',
  repository_url: 'https://github.com/THU-MAIC/OpenMAIC',
  canonical_repository_url: 'https://github.com/THU-MAIC/OpenMAIC',
  commit_sha: OPENMAIC_PINNED_COMMIT_SHA,
  version: OPENMAIC_PINNED_VERSION,
  license:
    'MIT (root); bundled exceptions: packages/mathml2omml LGPL-3.0-or-later, packages/pptxgenjs MIT (third-party); vendor dir kept outside product source',
  technology_stack: [
    'typescript',
    'next.js 16',
    'react 19',
    'node >=22.19',
    'pnpm >=10',
    'postgresql 16 (server mode only)',
    'vercel ai-sdk (model slots)',
  ],
  capabilities: [
    'two-stage lesson generation pipeline (outline -> scene content) with model injected via AICallFn',
    'course/slide DSL contract and validators (@openmaic/dsl)',
    'scene content builders for slides/quiz/interactive/PBL',
    'PPTX/HTML classroom export',
  ],
  external_services: [
    'LLM API (required for real generation; slot-configured via openmaic.yml + .env.local keys)',
    'PostgreSQL 16 (only for the full Next.js server mode; not used by @openmaic/generation)',
    'optional image/video/TTS/web-search providers',
  ],
  data_collected: [
    'none in the M5B PoC path: deterministic model double, network disabled, no telemetry calls found in @openmaic/generation package',
  ],
  security_model:
    'pure TypeScript pipeline packages with no postinstall network of their own; repo-root postinstall only builds workspace packages locally; keys live in .env.local of the upstream app and are never needed by @openmaic/generation',
  maintenance_status: {
    summary:
      'actively maintained: 43803 stars, 6748 forks, last push 2026-11-17, v1.5.0-rc.3 release candidate line',
    checked_at: '2026-11-17T21:55:00.000Z',
  },
  adoptable_parts: [
    'packages/@openmaic/dsl (course/slide data contract + validators, MIT)',
    'packages/@openmaic/geometry (geometry helpers, MIT)',
    'packages/@openmaic/generation (two-stage outline/scene pipeline, MIT, pure TS, model injected via AICallFn)',
  ],
  forbidden_parts: [
    {
      part: 'app/ Next.js server + API routes',
      reason: 'requires PostgreSQL, provider keys and a long-running server; not sandboxable as a worker',
    },
    {
      part: 'lib/chat/pi/ multi-agent director loop',
      reason: 'Pi runtime + multi-agent authority replacing user judgment; forbidden by adoption boundary (m01421)',
    },
    {
      part: 'lib/server/agent-runtime/',
      reason: 'PostgreSQL-backed durable sessions with skills/materials and broad FS/DB access',
    },
    {
      part: 'render-service/ (Chromium + FFmpeg media pipeline)',
      reason: 'heavy native media stack; unnecessary for the outline PoC',
    },
    {
      part: 'auto long-term memory / persona / growth scoring / automatic goals',
      reason: 'forbidden absorption list (user ruling m01421 §二)',
    },
  ],
  recommended_integration_mode: 'L3',
  integration_rationale:
    'registry ruling: L3 优先（独立 Worker），其次 L4；@openmaic/generation 是纯 TS 包，可在独立子进程中以注入的确定性模型真实执行，无需服务器/数据库/密钥/网络',
  reviewed_at: { reviewed_on: '2026-11-17', reviewer: 'growth-partner-m5b' },
} satisfies ProjectReferenceCard;

export const OPENMAIC_CAPABILITY_MANIFEST: CapabilityManifestInput = {
  capability_id: 'openmaic-learning-room',
  name: 'OpenMAIC 互动学习室（固定版本离线流水线）',
  category: 'generation',
  source_projects: ['openmaic'],
  // M5D closeout：学习室既服务 knowledge_review（读知识库），也服务 external_signal_learning
  // （读世界舱一次性交接投影）。按 purpose 精确申报：knowledge_review 只报 ['knowledge']，
  // external_signal_learning 只报 ['external_public_signals']（见 scene-controller assertInvocation）。
  read_scopes: ['knowledge', 'external_public_signals'],
  write_scopes: ['scene_workspace'],
  network_access: { enabled: false, allowlist: [] },
  account_access: { required: false },
  secret_requirements: [],
  model_requirements: {
    required: true,
    mode: 'local',
    fallback:
      'Worker-local deterministic model double (no network, no keys); the worker process never sees credentials',
  },
  offline_behavior:
    'outline/scene pipeline runs fully offline inside the worker with the deterministic model double; network egress is denied in the worker',
  candidate_types: ['learning_outline', 'action_step'],
  confirmation_points: [
    'user reviews Context Package preview before start',
    'main process re-verifies generation/commitment/liveness before issuing ticket',
    'user reviews at most two pending candidates; nothing is auto-promoted',
  ],
  data_retention:
    'worker input projection and outputs stay in main-process memory for the session only; nothing written to kernel; SceneReceipt keeps stable codes and counts only',
  uninstall_residue:
    'vendor checkout lives outside the product repo in an isolated directory; removing it leaves no product-side residue',
  license: 'MIT (root); see reference card for bundled exceptions',
  version: OPENMAIC_PINNED_VERSION,
  rollback_strategy: 'scene slice is additive; disable the learning-room manifest and worker entry to roll back',
  status: 'active',
};

// ==================== M5C：世界视野舱能力登记（closeout 裁决 m04527 后的数据源） ====================

/**
 * closeout 裁决（m04523/m04527）：World Monitor Hosted API 受独立 EULA 管辖，
 * free/anonymous 层不覆盖产品用途，匿名 wms_ 令牌路径退出产品；World Monitor 降级为
 * 设计参照（见 references/architecture/09 号卡）。世界舱改用 arXiv 与 GitHub 官方公开
 * 接口（免凭据、只读、无第三方源码），因此本 Manifest 不引用任何外部项目事实卡。
 */
export const WORLD_CABIN_CAPABILITY_MANIFEST: CapabilityManifestInput = {
  capability_id: 'world-cabin-connector',
  name: '世界视野舱（arXiv + GitHub 官方公开只读信号连接器）',
  category: 'connect',
  source_projects: [],
  read_scopes: ['external_public_signals'],
  write_scopes: ['scene_workspace'],
  network_access: { enabled: true, allowlist: [...WORLD_SOURCE_DOMAINS] },
  account_access: { required: false },
  secret_requirements: [],
  model_requirements: { required: false, mode: 'none' },
  offline_behavior:
    'without network the connector fails closed with a stable error code and produces zero signals; nothing is fabricated or carried across runs',
  candidate_types: ['world_signal'],
  confirmation_points: [
    'user reviews the world preview (topic/time-window/domains/budget) before any request',
    'one-time ticket consumed before the single read',
    'user decides per signal; nothing is auto-promoted',
    'SceneReceipt records counts and connector evidence only',
  ],
  data_retention:
    'raw responses stay in main-process memory for the session only; normalized signals live in scene runtime memory; nothing written to kernel; SceneReceipt keeps counts and stable ids only',
  uninstall_residue:
    'no product-side state and no credentials: the public APIs need no key, and per-scene connector instances hold nothing after exit',
  license:
    'no third-party source is used; only official public API outputs are consumed (arXiv/GitHub terms permit low-volume reads)',
  version: 'public-api@2026-11-18',
  rollback_strategy: 'scene slice is additive; disable the world-cabin manifest and connector module to roll back',
  status: 'active',
};
