import { z } from 'zod';
import { ContextPackagePreviewSchema } from './context-package-compiler';
import { CAPABILITY_SCOPE_NAMES, type CapabilityManifestInput, type ProjectReferenceCard } from './capability-registry';
/**
 * M6A AgentRuntime 供应商无关契约（开工卡 A/E 节）。
 *
 * - 本文件只定义严格、版本化、供应商无关的 Schema 与常量；
 * - 候选信封不复用 M5 场景候选 Schema（不携带 OpenMAIC/连接器枚举）；
 * - 回执只含稳定码与计数，绝不携带知识正文、提示词、路径、密钥、原始异常。
 */

/** 上下文包版本沿用 M4 冻结值（避免第二套常量）。 */
export const AGENT_CONTEXT_PACKAGE_VERSION = 'gp-context-package-v1';
export const AGENT_CANDIDATE_VERSION = 'gp-agent-candidate-v1';
export const AGENT_RUN_RECEIPT_VERSION = 'gp-agent-run-receipt-v1';
export const AGENT_WORKER_PROTOCOL_VERSION = 'gp-agent-worker-v1';

/** 候选类型冻结集合（开工卡 E 节：先冻结这两类）。 */
export const AGENT_CANDIDATE_TYPES = ['deliberation_note', 'action_step_draft'] as const;
export type AgentCandidateType = (typeof AGENT_CANDIDATE_TYPES)[number];

/** 事实/推断/建议三分（开工卡 E 节）。 */
export const AGENT_STATEMENT_KINDS = ['fact', 'inference', 'suggestion'] as const;
export type AgentStatementKind = (typeof AGENT_STATEMENT_KINDS)[number];

/** 单次思辨最多产出的候选数（开工卡 E 节：≤2）。 */
export const AGENT_MAX_CANDIDATES = 2;

/** 供应商模型路由：测试用确定性双；真实模型仅用于独立 smoke，不进入结构验收。 */
export const AGENT_MODEL_MODES = ['deterministic_gateway_double', 'real_provider'] as const;
export type AgentModelMode = (typeof AGENT_MODEL_MODES)[number];

/** 回执终态（与 M5A harness 事件终态对齐，另加 termination_pending）。 */
export const AGENT_RUN_STATUSES = [
  'completed',
  'stopped',
  'cancelled',
  'failed',
  'termination_pending',
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

const uuidSchema = z.string().uuid();
const sha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const isoSchema = z.string().datetime();

/**
 * 供应商无关候选信封。
 * source_refs 只能引用宿主实际投递给 Worker 的对象 id（子集约束由宿主与
 * M5A AgentGateway 的 validateCandidateAgainstPackage 双重执行）。
 */
export const AgentCandidateEnvelopeSchema = z
  .object({
    version: z.literal(AGENT_CANDIDATE_VERSION),
    candidate_id: uuidSchema,
    run_id: z.string().min(1).max(80),
    type: z.enum(AGENT_CANDIDATE_TYPES),
    status: z.literal('pending'),
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(4000),
    statement_kind: z.enum(AGENT_STATEMENT_KINDS),
    source_refs: z
      .array(z.object({ object_id: uuidSchema }).strict())
      .max(20),
    context_package_ref: z
      .object({
        version: z.literal(AGENT_CONTEXT_PACKAGE_VERSION),
        selection_commitment: sha256Schema,
        generation: z.number().int().nonnegative(),
        anchor_id: uuidSchema,
      })
      .strict(),
    created_at: isoSchema,
    expires_at: isoSchema,
  })
  .strict();

export type AgentCandidateEnvelope = z.infer<typeof AgentCandidateEnvelopeSchema>;

/** Pi 引擎钉扎事实（P0 供应链核验结论；与 docs/M6A-PI-SUPPLY-CHAIN.md 一致）。 */
export const AGENT_RUNTIME_PINNED = {
  runtime: 'pi-agent-core',
  package_name: '@earendil-works/pi-agent-core',
  package_version: '1.5.2',
  repo: 'github.com/earendil-works/pi',
  tag: 'v1.5.2',
  commit_sha: 'b4afdddf44e059c67ccf5097e5317d913521b470',
  integrity:
    'sha512-ie5mejS7mGfXt//9As7i3LfxVXdktZvF1JP4EQsUXTp4mU437h23MNGx7wXZ5VYs3YiG/Qnj3e7OZ2HC069OMw==',
  tarball_sha256: 'ae1ffb2b628f191e708fbbefc6f6639de75d9da46ef23eed5fb7aebcb1a4b66d',
  adapter_version: 'm6a-adapter-v2',
  node_min: '22.19.0',
  license: 'MIT',
} as const;

/** A2：思辨运行时能力 id（Capability Registry 登记与 Broker 预检共用）。 */
export const AGENT_DELIBERATION_CAPABILITY_ID = 'pi-deliberation-runtime';

/** 一次性运行票据有效期（毫秒）；过期票据零 spawn、零模型调用。 */
export const AGENT_RUN_TICKET_TTL_MS = 5 * 60 * 1000;

/** 单次运行投影送达 ID 上限（与 M5B 场景投影防御性上限一致）。 */
export const AGENT_MAX_DELIVERED_IDS = 512;

/**
 * Pi 项目 P0 事实卡（Capability Registry 前置登记；数据与 docs/M6A-PI-SUPPLY-CHAIN.md 一致）。
 * 事实来源：npm @earendil-works/pi-agent-core@1.5.2（tag v1.5.2，commit b4afdddf…，MIT，
 * node>=22.19.0，纯 ESM，无生命周期脚本）。
 */
export const PI_AGENT_PROJECT_REFERENCE_CARD: ProjectReferenceCard = {
  project_id: 'pi-agent-core',
  name: 'Pi (pi-agent-core agent loop)',
  repository_url: 'https://github.com/earendil-works/pi',
  canonical_repository_url: 'https://github.com/earendil-works/pi',
  commit_sha: AGENT_RUNTIME_PINNED.commit_sha,
  version: AGENT_RUNTIME_PINNED.package_version,
  license: 'MIT',
  technology_stack: ['typescript', 'pure esm', 'node >=22.19.0', 'pi-schema (zod)'],
  capabilities: [
    'agent loop with tool calls and steering queue',
    'beforeToolCall interception gate (block/terminate with reason)',
    'provider-agnostic model injection via streamFn',
    'abort() cooperative cancellation',
  ],
  external_services: [
    'LLM provider APIs only when a real streamFn is injected; the M6A worker path receives model traffic through the parent-process bridge and never touches provider SDKs, endpoints or keys',
  ],
  data_collected: [
    'none in the M6A path: no telemetry calls in pi-agent-core; run transcripts stay inside the worker<->host bridge and are never persisted',
  ],
  security_model:
    'pure ESM library with no lifecycle scripts; supply chain pinned by npm integrity + tarball sha256 + commit; the worker sandbox strips network primitives and runs under node --permission',
  maintenance_status: {
    summary: 'actively maintained (earendil-works/pi); npm latest 1.5.2 at pin time',
    checked_at: '2026-11-20T00:00:00.000Z',
  },
  adoptable_parts: [
    '@earendil-works/pi-agent-core agent loop (MIT)',
    '@earendil-works/pi-ai event-stream + tool-declaration utilities (MIT)',
  ],
  forbidden_parts: [
    {
      part: 'real provider SDK calls inside the worker process',
      reason: 'API keys, endpoints and provider credentials must never enter the worker (M6A boundary)',
    },
    {
      part: 'global or project extension/skill auto-discovery',
      reason: '0015 ruling: extensions are not auto-loaded; only explicitly registered tools run',
    },
    {
      part: 'wrapping continue() as checkpoint/resume',
      reason: 'Pi has no checkpoint semantics; resume claims would be false (fact card §8)',
    },
  ],
  recommended_integration_mode: 'L3',
  integration_rationale:
    'pinned pure-ESM agent loop runs inside a network-stripped, permission-sandboxed standalone Node worker; the model is injected from the parent process over a bounded framed bridge',
  reviewed_at: { reviewed_on: '2026-11-20', reviewer: 'growth-partner-m6a' },
};

/** A2 能力卡：pi-deliberation-runtime（知识思辨；只读知识、只写临时候选托盘）。 */
export const PI_DELIBERATION_CAPABILITY_MANIFEST: CapabilityManifestInput = {
  capability_id: AGENT_DELIBERATION_CAPABILITY_ID,
  name: 'Pi 受控思辨运行时（固定版本 Agent 循环）',
  category: 'generation',
  source_projects: ['pi-agent-core'],
  read_scopes: ['knowledge'],
  // 'candidates' 指临时候选托盘（主进程内存），不是 kernel 写入。
  write_scopes: ['candidates'],
  network_access: { enabled: false, allowlist: [] },
  account_access: { required: false },
  secret_requirements: [],
  model_requirements: {
    required: true,
    mode: 'local',
    fallback:
      'parent-process ModelGateway bridge (deterministic double in tests); the worker process never sees credentials',
  },
  offline_behavior:
    'the agent loop runs fully offline inside the worker; model traffic flows through the parent-process bridge only; network primitives are stripped before engine import',
  candidate_types: ['deliberation_note', 'action_step_draft'],
  confirmation_points: [
    'user reviews the Context Package preview (delivered/blocked items) before start',
    'main process re-verifies commitment/generation/delivered-ids via triple CAS before issuing the one-time ticket',
    'user reviews at most two pending candidates; nothing is auto-promoted',
  ],
  data_retention:
    'projection, candidates and receipts stay in main-process memory for the run only; nothing is written to the kernel; cold restart leaves no residue',
  uninstall_residue: 'adapter is code-only; removing the agent runtime files leaves no product-side residue',
  license: 'MIT',
  version: AGENT_RUNTIME_PINNED.package_version,
  rollback_strategy: 'A2 slice is additive; disable the pi-deliberation-runtime manifest and the broker entry to roll back',
  status: 'active',
};

/** 活体知识投影版本（A2 closeout P0-1：非持久化、随运行存亡）。 */
export const AGENT_PROJECTION_VERSION = 'gp-agent-projection-v1';
/** 投影字节硬预算（超预算对象进 blocked，绝不静默截断）。 */
export const AGENT_PROJECTION_MAX_BYTES = 1024 * 1024;
/** 单对象投影字节硬上限（超过即整对象 blocked）。 */
export const AGENT_PROJECTION_OBJECT_MAX_BYTES = 64 * 1024;

/**
 * 活体知识投影条目（A2 closeout P0-1）。
 * 只携带 M5 交接允许的字段：知识正文/适用边界/必要出处摘要；
 * 禁止 document/ICS/Evidence Vault 原文、其他行动/复盘与个人模型正文。
 */
export const AgentKnowledgeProjectionEntrySchema = z
  .object({
    object_id: uuidSchema,
    object_type: z.enum(['knowledge_unit', 'knowledge_practice']),
    /** 知识正文（knowledge_unit.content）或实践结论（knowledge_practice.practice_result）。 */
    content: z.string().min(1).max(6000),
    knowledge_kind: z.enum(['fact', 'concept', 'method', 'viewpoint', 'question', 'term']).optional(),
    /** 适用情境（unit.applicability 或 practice.applicable_context）。 */
    applicability: z.string().max(2000).default(''),
    /** 边界与不适用情境（unit.limitations）。 */
    limitations: z.string().max(2000).default(''),
    /** 必要出处摘要（有界 excerpt+digest 指纹；仅引用 id，不带文档原文）。 */
    provenance_summary: z.string().max(4000).default(''),
    /** 出处文档引用（仅 id；正文/ICS/证据原文一律不进投影）。 */
    source_document_ids: z.array(uuidSchema).max(20).default([]),
  })
  .strict();

export type AgentKnowledgeProjectionEntry = z.infer<typeof AgentKnowledgeProjectionEntrySchema>;

/**
 * 活体知识投影（非持久化）：主进程按 delivered IDs 从权威存储现读现编，
 * 绑定正文内容（projection_commitment 覆盖 entries 全文）——对象 ID 不变但
 * 正文被改时 commitment 必变，旧投影/CAS 随之失效。随票据与 Worker 请求下发，
 * 运行结束即弃（零持久化）。
 */
export const AgentKnowledgeProjectionSchema = z
  .object({
    version: z.literal(AGENT_PROJECTION_VERSION),
    purpose: z.enum(['deliberation', 'practice_planning', 'knowledge_review']),
    anchor: z
      .object({ type: z.enum(['knowledge_unit', 'knowledge_collection']), id: uuidSchema })
      .strict(),
    generation: z.number().int().nonnegative(),
    /** 原始请求 ID 及顺序（锚点优先，去重）——含 blocked 与容器对象，仅供 CAS/审计比对。 */
    requested_ids: z.array(uuidSchema).max(AGENT_MAX_DELIVERED_IDS),
    /**
     * 实际送达 ID 及顺序 = entries[].object_id。blocked（失效/超预算/错型）对象与
     * knowledge_collection 容器不在内——票据、Worker 来源门、候选 source_refs 与
     * Receipt delivered_count 只能以本字段为依据。
     */
    delivered_ids: z.array(uuidSchema).max(AGENT_MAX_DELIVERED_IDS),
    entries: z.array(AgentKnowledgeProjectionEntrySchema).max(AGENT_MAX_DELIVERED_IDS),
    /** 预算/活体裁决中落选的对象（不静默截断）。 */
    blocked: z
      .array(z.object({ object_id: uuidSchema, reason_code: z.string().min(1).max(120) }).strict())
      .max(AGENT_MAX_DELIVERED_IDS),
    /** 投影 JSON 字节数（utf8）。 */
    byte_count: z.number().int().nonnegative(),
    /** 覆盖正文内容的投影承诺（sha256 of canonical payload）。 */
    projection_commitment: sha256Schema,
  })
  .strict();

export type AgentKnowledgeProjection = z.infer<typeof AgentKnowledgeProjectionSchema>;

/** 场景工作台 W1：随运行下发的任务指令（需求文本 + 已授权能力 + 预期产物）。 */
export const AgentTaskDirectiveSchema = z
  .object({
    request_text: z.string().min(1).max(2000),
    capability_ids: z.array(z.string().min(1).max(120)).max(10),
    expected_output: z.enum(['deliberation_note', 'action_step_draft']),
  })
  .strict();

export type AgentTaskDirective = z.infer<typeof AgentTaskDirectiveSchema>;

/** Worker 请求（宿主 → Worker，经 stdin 首帧传递）。 */
export const AgentWorkerRequestSchema = z
  .object({
    version: z.literal(AGENT_WORKER_PROTOCOL_VERSION),
    run_id: z.string().min(1).max(80),
    purpose: z.enum(['deliberation', 'practice_planning', 'knowledge_review']),
    /**
     * 冻结后的工具授权（P0-1 收口：授权必须随请求显式下沉到 Worker）。
     * fail-closed：空数组 = 零工具；宿主与 Worker beforeToolCall 双端执行，
     * 不在名单内的工具在执行前即被拦截并审计。
     */
    tool_allowlist: z.array(z.string().min(1).max(80)).max(16),
    context_package: ContextPackagePreviewSchema,
    /**
     * A2 closeout P0-1：活体知识投影（含正文）。A1 legacy 路径不带（optional）；
     * Broker 链路必带，且必须真实进入 Pi 的 system/user 输入。
     */
    projection: AgentKnowledgeProjectionSchema.optional(),
    /** 场景工作台 W1：任务指令（可选——A1 legacy/A2 既有路径不带）。 */
    task_directive: AgentTaskDirectiveSchema.optional(),
    /**
     * W1 最后一轮收口：运行级云端发送授权（可选——仅已确认的场景工作台运行携带）。
     * 主进程在每次真实外发前核验 model_route_commitment 与当前实际路由一致；
     * 不一致/缺失 → 稳定码失败，provider 网络调用为零。
     */
    scenario_authorization: z
      .object({
        confirmation_id: z.string().min(1).max(80),
        model_route_commitment: z.string().min(1).max(128),
      })
      .strict()
      .optional(),
    model_route: z
      .object({
        mode: z.enum(AGENT_MODEL_MODES),
        provider: z.string().max(60).optional(),
        model_id: z.string().max(120).optional(),
      })
      .strict(),
    limits: z
      .object({
        max_steps: z.number().int().min(1).max(64),
        max_model_rounds: z.number().int().min(1).max(16),
        timeout_ms: z.number().int().min(1000).max(600000),
        max_output_bytes: z.number().int().min(1024).max(16 * 1024 * 1024),
        max_candidates: z.literal(AGENT_MAX_CANDIDATES),
      })
      .strict(),
    issued_at: isoSchema,
    expires_at: isoSchema,
  })
  .strict();

export type AgentWorkerRequest = z.infer<typeof AgentWorkerRequestSchema>;

/** Worker 最终结果帧（Worker → 宿主；事件流之外的最后一条 stdout 帧）。 */
export const AgentWorkerResultSchema = z
  .object({
    version: z.literal(AGENT_WORKER_PROTOCOL_VERSION),
    run_id: z.string().min(1).max(80),
    status: z.enum(['completed', 'stopped', 'failed']),
    error_code: z.string().nullable(),
    steps: z
      .object({ provider_requests: z.number().int().nonnegative(), tool_calls: z.number().int().nonnegative() })
      .strict(),
    candidates_emitted: z.number().int().min(0).max(AGENT_MAX_CANDIDATES),
  })
  .strict();

export type AgentWorkerResult = z.infer<typeof AgentWorkerResultSchema>;

/** M6A 运行回执（宿主构建，内核 Schema 验真；入 ProposalRecord 之外的展示层）。 */
export const AgentRunReceiptSchema = z
  .object({
    version: z.literal(AGENT_RUN_RECEIPT_VERSION),
    run_id: z.string().min(1).max(80),
    purpose: z.string().min(1).max(40),
    status: z.enum(AGENT_RUN_STATUSES),
    runtime: z.string().min(1).max(40),
    engine: z
      .object({
        package_version: z.string().min(1).max(40),
        commit_sha: z.string().min(8).max(64),
        integrity: z.string().min(8).max(200),
        adapter_version: z.string().min(1).max(40),
      })
      .strict(),
    worker_pid: z.number().int().nullable(),
    model_mode: z.enum(AGENT_MODEL_MODES),
    context: z
      .object({
        selection_commitment: sha256Schema,
        generation: z.number().int().nonnegative(),
        anchor_id: uuidSchema,
        delivered_count: z.number().int().nonnegative(),
        blocked_count: z.number().int().nonnegative(),
      })
      .strict(),
    steps: z
      .object({ provider_requests: z.number().int().nonnegative(), tool_calls: z.number().int().nonnegative() })
      .strict(),
    candidates: z
      .object({ emitted: z.number().int().nonnegative(), accepted: z.number().int().nonnegative(), rejected: z.number().int().nonnegative() })
      .strict(),
    permissions: z
      .object({ requested: z.number().int().nonnegative(), denied: z.number().int().nonnegative(), consumed: z.number().int().nonnegative() })
      .strict(),
    temp_dir_cleaned: z.boolean(),
    // FINAL closeout P1-2：执行实证引擎标识——仅当宿主验真的 Worker 回执在场
    // （engine 块来自 pi-worker-host 逐文件验真覆写）才为 true；缺省 = 无实证。
    engine_verified: z.boolean().optional(),
    error_code: z.string().nullable(),
    started_at: isoSchema,
    finished_at: isoSchema,
    duration_ms: z.number().int().nonnegative(),
  })
  .strict();

export type AgentRunReceipt = z.infer<typeof AgentRunReceiptSchema>;

/**
 * 一次性运行票据（内存态；不落内核，不做持久对象；Broker 私有 Map 持有，
 * 票据原文不下发 renderer）。A2 开工卡 §五 冻结绑定：
 * 窗口/会话/能力/用途/承诺与世代/实际送达 ID 顺序/读写范围/工具白名单/
 * 模型路由/签发与过期与消费与撤销/取消与逐步停状态。
 */
export const AgentRunTicketSchema = z
  .object({
    version: z.literal(AGENT_WORKER_PROTOCOL_VERSION),
    ticket_id: uuidSchema,
    run_id: z.string().min(1).max(80),
    /** 签发时绑定的受信窗口（webContentsId）；消费时必须同窗。 */
    window_id: z.number().int().nonnegative(),
    /** Broker 会话 id（票据只在本会话内可消费）。 */
    session_id: uuidSchema,
    capability_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
    capability_version: z.string().min(1).max(40),
    purpose: z.enum(['deliberation', 'practice_planning', 'knowledge_review']),
    /** Context Package 身份绑定（只有承诺/世代/锚点，无正文）。 */
    context_package: z
      .object({
        selection_commitment: sha256Schema,
        generation: z.number().int().nonnegative(),
        anchor_id: uuidSchema,
      })
      .strict(),
    /** 实际送达 ID 集合及顺序（投影预算裁决后的有序集合）。 */
    delivered_ids: z.array(uuidSchema).max(AGENT_MAX_DELIVERED_IDS),
    /** A2 closeout P0-1：投影绑定（正文内容级承诺 + 预算裁决实况）。 */
    projection_commitment: sha256Schema,
    projection_byte_count: z.number().int().nonnegative(),
    projection_delivered_count: z.number().int().nonnegative(),
    projection_blocked_count: z.number().int().nonnegative(),
    read_scopes: z.array(z.enum(CAPABILITY_SCOPE_NAMES)).max(8),
    write_scopes: z.array(z.enum(CAPABILITY_SCOPE_NAMES)).max(8),
    tool_allowlist: z.array(z.string().min(1).max(80)).max(16),
    model_route: AgentWorkerRequestSchema.shape.model_route,
    issued_at: isoSchema,
    expires_at: isoSchema,
    consumed_at: isoSchema.nullable(),
    revoked: z.boolean(),
    /** 用户请求取消/逐步停的状态位（harness 能力不足时如实报 unsupported）。 */
    cancel_requested: z.boolean(),
    stop_after_step_requested: z.boolean(),
  })
  .strict();

export type AgentRunTicket = z.infer<typeof AgentRunTicketSchema>;

/** 候选过期时限（毫秒）：候选只是待人工裁决的临时盘对象。 */
export const AGENT_CANDIDATE_TTL_MS = 24 * 60 * 60 * 1000;
