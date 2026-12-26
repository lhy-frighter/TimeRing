/**
 * W4：临时工作台会话（Workbench Session）——纯状态机与记录 Schema。
 *
 * 契约：docs/WORKBENCH-SESSION-CONTRACT.md（v2）。
 * - 独立文件 growth-data/workbench-sessions.json，信封 { schema_version:1, sessions:[] }；
 *   不入 kernel 十二类正式对象、不进领域事件账本、不进 portable 导出。
 * - 审计 trail = 记录内 change_log（seq 单调递增，每次改动一条），不依赖 LedgerEvent。
 * - 状态机：draft → awaiting_confirmation → running → action_created → archived；
 *   running → awaiting_confirmation（运行中断后重新确认）；任意非终态 → abandoned
 *   （终态：archived / abandoned）。
 * - 幂等：Create 由主进程按 idempotencyKey 派生确定性 session_id（同键重放返回原会话）；
 *   AttachAction 同 action 幂等命中、异 action 冲突；Archive 同回执幂等、keep_plan 不一致冲突。
 * - 本模块只做纯构造/校验/转换，不做任何 IO；时间与 ID 由主进程（可信侧）注入。
 */
import { z } from 'zod';

const isoSchema = z.string().datetime();
const uuidSchema = z.string().uuid();
/** 能力 ID 放宽：内置能力使用 'builtin.*' 等非 UUID 标识（W4 收口 1）。 */
const capabilityIdSchema = z.string().trim().min(1).max(120);

/* ------------------------------- 常量 ------------------------------- */

/** 会话状态机全部相位。 */
export const WORKBENCH_SESSION_PHASES = [
  'draft',
  'awaiting_confirmation',
  'running',
  'action_created',
  'archived',
  'abandoned',
] as const;
export type WorkbenchSessionPhase = (typeof WORKBENCH_SESSION_PHASES)[number];

/** 合法相位迁移表（Abandon 的任意非终态 → abandoned 单独由命令表达）。 */
export const WORKBENCH_SESSION_TRANSITIONS: Record<WorkbenchSessionPhase, readonly WorkbenchSessionPhase[]> = {
  draft: ['awaiting_confirmation'],
  awaiting_confirmation: ['running'],
  running: ['action_created', 'awaiting_confirmation'],
  action_created: ['archived'],
  archived: [],
  abandoned: [],
};

export const WORKBENCH_SESSION_TERMINAL_PHASES: readonly WorkbenchSessionPhase[] = ['archived', 'abandoned'];

/** 默认 TTL：30 天（契约 v2 修正）。 */
export const WORKBENCH_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/* ------------------------------- 记录 Schema ------------------------------- */

export const WorkbenchSessionOriginEnum = z.enum(['chat', 'workbench']);
export type WorkbenchSessionOrigin = z.infer<typeof WorkbenchSessionOriginEnum>;

/** 运行终态最小摘要（运行中/未运行时为 null；不含模型 IO 与票据）。 */
export const WorkbenchRunStatusSchema = z
  .object({
    run_id: z.string().min(1).max(120),
    status: z.string().min(1).max(40),
    steps: z.number().int().min(0),
    ended_at: isoSchema,
  })
  .strict();
export type WorkbenchRunStatus = z.infer<typeof WorkbenchRunStatusSchema>;

/**
 * 待挂回行动意图（W4 收口 1）：用户点击「确认创建行动」时先落会话，崩溃窗口
 * （CreateAction 已提交、AttachAction 未落定）恢复时凭它重放幂等键找回原行动。
 * 幂等键本身不落盘（UI 侧用 'wb-action:<session_id>' 派生确定性键）。
 */
export const WorkbenchPendingActionSchema = z
  .object({
    title: z.string().min(1).max(200),
    due_date: z.string().max(40).nullable(),
  })
  .strict();
export type WorkbenchPendingAction = z.infer<typeof WorkbenchPendingActionSchema>;

/** 归档保留清单中的成果引用（归档后从此刻/知识现有路径按 id 找回）。 */
export const WorkbenchArchivedRefSchema = z
  .object({
    id: uuidSchema,
    kind: z.enum(['action', 'reflection', 'knowledge_unit']),
    title: z.string().max(200),
  })
  .strict();
export type WorkbenchArchivedRef = z.infer<typeof WorkbenchArchivedRefSchema>;

/** 保留计划（归档时用户勾选；空数组 = 不保留任何成果，仅收拢会话）。 */
export const WorkbenchKeepPlanSchema = z
  .object({
    action_ids: z.array(uuidSchema).max(50),
    reflection_ids: z.array(uuidSchema).max(50),
    knowledge_ids: z.array(uuidSchema).max(50),
  })
  .strict();
export type WorkbenchKeepPlan = z.infer<typeof WorkbenchKeepPlanSchema>;

export const WorkbenchChangeIntentEnum = z.enum(['create', 'update', 'attach_action', 'archive', 'abandon']);
export type WorkbenchChangeIntent = z.infer<typeof WorkbenchChangeIntentEnum>;

/** 溯源记录：每次改动一条，seq 单调递增（契约 v2 修正）。 */
export const WorkbenchChangeLogEntrySchema = z
  .object({
    seq: z.number().int().min(1),
    at: isoSchema,
    actor: z.enum(['user', 'system']),
    intent: WorkbenchChangeIntentEnum,
    /** 本次改动触及的字段名（人工可读；不承载秘密）。 */
    fields: z.array(z.string().min(1).max(60)).max(32),
    /** 人读摘要（≤500 字符，禁止塞入预览正文/模型 IO/凭据）。 */
    detail: z.string().max(500),
  })
  .strict();
export type WorkbenchChangeLogEntry = z.infer<typeof WorkbenchChangeLogEntrySchema>;

/**
 * 会话记录。confirmed_snapshot 只存用户确认过的最小预览事实（request_text 与所选
 * 材料/能力 id），不含 confirmation_id、票据、授权承诺与模型 IO（那些留在主进程
 * 既有账本里，恢复时按当前资料权限重算）。
 */
export const WorkbenchSessionSchema = z
  .object({
    session_id: uuidSchema,
    title: z.string().min(1).max(200),
    request_text: z.string().max(16000),
    origin: WorkbenchSessionOriginEnum,
    /** V5 对话溯源：仅消息身份，可选以兼容旧会话；不复制模型正文。 */
    source_thread_id: z.string().min(1).max(120).nullable().default(null),
    source_message_id: z.string().min(1).max(120).nullable().default(null),
    phase: z.enum(WORKBENCH_SESSION_PHASES),
    selected_material_ids: z.array(uuidSchema).max(100),
    selected_capability_ids: z.array(capabilityIdSchema).max(100),
    confirmed_snapshot: z.record(z.unknown()).nullable(),
    run_status: WorkbenchRunStatusSchema.nullable(),
    /** 待挂回行动意图（attach 成功后消费置 null；归档/放弃同样清理）。 */
    pending_action: WorkbenchPendingActionSchema.nullable(),
    saved_action_id: uuidSchema.nullable(),
    reflection_ids: z.array(uuidSchema).max(100),
    keep_plan: WorkbenchKeepPlanSchema,
    archived_refs: z.array(WorkbenchArchivedRefSchema).max(150),
    /** 归档回执 ID（幂等判据；未归档为 null）。 */
    archive_receipt_id: z.string().max(120).nullable(),
    created_at: isoSchema,
    updated_at: isoSchema,
    revision: z.number().int().min(1),
    change_log: z.array(WorkbenchChangeLogEntrySchema).max(200),
    expires_at: isoSchema,
    failure_note: z.string().max(500).nullable(),
  })
  .strict();
export type WorkbenchSession = z.infer<typeof WorkbenchSessionSchema>;

/** 文件信封（独立于正式对象账本）。 */
export const WorkbenchSessionFileEnvelopeSchema = z
  .object({
    schema_version: z.literal(1),
    sessions: z.array(WorkbenchSessionSchema).max(200),
  })
  .strict();
export type WorkbenchSessionFileEnvelope = z.infer<typeof WorkbenchSessionFileEnvelopeSchema>;

/* ------------------------------- 输入 Schema ------------------------------- */

/**
 * Create 输入：session_id/created_at/expires_at 由主进程注入
 * （session_id = deterministicUuid('wb-session:' + idempotencyKey)，保证幂等重放同 ID）。
 */
export const WorkbenchSessionCreateInputSchema = z
  .object({
    session_id: uuidSchema,
    title: z.string().trim().min(1).max(200),
    request_text: z.string().trim().min(1).max(16000),
    origin: WorkbenchSessionOriginEnum,
    source_thread_id: z.string().trim().min(1).max(120).nullable().default(null),
    source_message_id: z.string().trim().min(1).max(120).nullable().default(null),
    selected_material_ids: z.array(uuidSchema).max(100).default([]),
    selected_capability_ids: z.array(capabilityIdSchema).max(100).default([]),
    created_at: isoSchema,
    expires_at: isoSchema,
  })
  .strict();
export type WorkbenchSessionCreateInput = z.infer<typeof WorkbenchSessionCreateInputSchema>;

/** Update 输入：base_revision 乐观并发；patch 语义 = 覆盖 title/request_text、追加材料/能力。 */
export const WorkbenchSessionUpdateInputSchema = z
  .object({
    session_id: uuidSchema,
    base_revision: z.number().int().min(1),
    title: z.string().trim().min(1).max(200).optional(),
    request_text: z.string().trim().min(1).max(16000).optional(),
    append_material_ids: z.array(uuidSchema).max(100).default([]),
    append_capability_ids: z.array(capabilityIdSchema).max(100).default([]),
    /** 合法相位推进（draft→awaiting_confirmation→running→action_created→archived）。 */
    advance_phase_to: z.enum(WORKBENCH_SESSION_PHASES).optional(),
    /**
     * 确认快照（主进程从确认单账本注入的最小预览事实；renderer 不直接提交）。
     * 仅在推进到 awaiting_confirmation 时允许写入。
     */
    confirmed_snapshot: z.record(z.unknown()).nullable().optional(),
    /** 待挂回行动意图（用户确认创建行动时先落会话；attach 消费后由状态机置 null）。 */
    pending_action: WorkbenchPendingActionSchema.optional(),
    at: isoSchema,
    detail: z.string().max(500).default(''),
  })
  .strict();
export type WorkbenchSessionUpdateInput = z.infer<typeof WorkbenchSessionUpdateInputSchema>;

/** AttachAction 输入：行动创建成功后把真实回执 ID 挂回会话（W2 出处链的锚点）。 */
export const WorkbenchSessionAttachActionInputSchema = z
  .object({
    session_id: uuidSchema,
    base_revision: z.number().int().min(1),
    action_id: uuidSchema,
    reflection_ids: z.array(uuidSchema).max(100).default([]),
    run_status: WorkbenchRunStatusSchema.nullable().default(null),
    at: isoSchema,
    detail: z.string().max(500).default(''),
  })
  .strict();
export type WorkbenchSessionAttachActionInput = z.infer<typeof WorkbenchSessionAttachActionInputSchema>;

/** Archive 输入：保留计划 + 归档快照（重复提交同一回执幂等命中）。 */
export const WorkbenchSessionArchiveInputSchema = z
  .object({
    session_id: uuidSchema,
    base_revision: z.number().int().min(1),
    keep_plan: WorkbenchKeepPlanSchema,
    archived_refs: z.array(WorkbenchArchivedRefSchema).max(150).default([]),
    archive_receipt_id: z.string().min(1).max(120),
    at: isoSchema,
    detail: z.string().max(500).default(''),
  })
  .strict();
export type WorkbenchSessionArchiveInput = z.infer<typeof WorkbenchSessionArchiveInputSchema>;

/** Abandon 输入：任意非终态 → abandoned（幂等）。 */
export const WorkbenchSessionAbandonInputSchema = z
  .object({
    session_id: uuidSchema,
    base_revision: z.number().int().min(1),
    reason: z.string().max(500).default(''),
    /** 放弃时同步终止的运行 ID（主进程据此 cancel 运行；可选）。 */
    run_id: z.string().min(1).max(120).optional(),
    at: isoSchema,
  })
  .strict();
export type WorkbenchSessionAbandonInput = z.infer<typeof WorkbenchSessionAbandonInputSchema>;

/* ------------------------------- 错误 ------------------------------- */

export class WorkbenchSessionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkbenchSessionError';
    this.code = code;
  }
}

/* ------------------------------- 纯构造与转换 ------------------------------- */

function changeEntry(
  seq: number,
  at: string,
  actor: 'user' | 'system',
  intent: WorkbenchChangeIntent,
  fields: string[],
  detail: string,
): WorkbenchChangeLogEntry {
  return WorkbenchChangeLogEntrySchema.parse({ seq, at, actor, intent, fields, detail });
}

/** Create：构造 revision=1、phase=draft、change_log=[seq=1 create] 的会话记录。 */
export function buildWorkbenchSessionCreate(raw: unknown): WorkbenchSession {
  const input = WorkbenchSessionCreateInputSchema.parse(raw);
  const session: WorkbenchSession = {
    session_id: input.session_id,
    title: input.title,
    request_text: input.request_text,
    origin: input.origin,
    source_thread_id: input.source_thread_id,
    source_message_id: input.source_message_id,
    phase: 'draft',
    selected_material_ids: [...input.selected_material_ids],
    selected_capability_ids: [...input.selected_capability_ids],
    confirmed_snapshot: null,
    run_status: null,
    pending_action: null,
    saved_action_id: null,
    reflection_ids: [],
    keep_plan: { action_ids: [], reflection_ids: [], knowledge_ids: [] },
    archived_refs: [],
    archive_receipt_id: null,
    created_at: input.created_at,
    updated_at: input.created_at,
    revision: 1,
    change_log: [
      changeEntry(1, input.created_at, 'user', 'create', ['title', 'request_text', 'origin', ...(input.source_message_id ? ['source_message_id'] : [])], '创建临时工作台会话'),
    ],
    expires_at: input.expires_at,
    failure_note: null,
  };
  return WorkbenchSessionSchema.parse(session);
}

function nextRevision(session: WorkbenchSession): number {
  return session.revision + 1;
}

function appendChange(
  session: WorkbenchSession,
  at: string,
  actor: 'user' | 'system',
  intent: WorkbenchChangeIntent,
  fields: string[],
  detail: string,
): WorkbenchChangeLogEntry[] {
  const seq = session.change_log.length > 0 ? session.change_log[session.change_log.length - 1]!.seq + 1 : 1;
  return [...session.change_log, changeEntry(seq, at, actor, intent, fields, detail)].slice(-200);
}

function assertActive(session: WorkbenchSession): void {
  if (session.phase === 'archived' || session.phase === 'abandoned') {
    throw new WorkbenchSessionError('ERR_SESSION_TERMINAL', `会话已终态（${session.phase}），禁止再变更`);
  }
}

function assertRevision(session: WorkbenchSession, baseRevision: number): void {
  if (session.revision !== baseRevision) {
    throw new WorkbenchSessionError(
      'ERR_SESSION_REVISION_CONFLICT',
      `会话版本冲突：期望 ${String(baseRevision)}，当前 ${session.revision}`,
    );
  }
}

function advancePhase(session: WorkbenchSession, next: WorkbenchSessionPhase): WorkbenchSessionPhase {
  if (next === session.phase) return session.phase;
  const allowed = WORKBENCH_SESSION_TRANSITIONS[session.phase];
  if (!allowed.includes(next)) {
    throw new WorkbenchSessionError(
      'ERR_SESSION_PHASE_TRANSITION',
      `非法相位迁移：${session.phase} → ${next}`,
    );
  }
  return next;
}

/** Update：覆盖 title/request_text、追加材料/能力、可选相位推进；revision+1 并落 change_log。 */
export function applyWorkbenchSessionUpdate(session: WorkbenchSession, raw: unknown): WorkbenchSession {
  assertActive(session);
  const input = WorkbenchSessionUpdateInputSchema.parse(raw);
  assertRevision(session, input.base_revision);
  const fields: string[] = [];
  const next: WorkbenchSession = { ...session };
  if (input.title !== undefined && input.title !== session.title) {
    next.title = input.title;
    fields.push('title');
  }
  if (input.request_text !== undefined && input.request_text !== session.request_text) {
    next.request_text = input.request_text;
    fields.push('request_text');
  }
  const appendedMaterials = input.append_material_ids.filter((id) => !session.selected_material_ids.includes(id));
  if (appendedMaterials.length > 0) {
    next.selected_material_ids = [...session.selected_material_ids, ...appendedMaterials];
    fields.push('selected_material_ids');
  }
  const appendedCapabilities = input.append_capability_ids.filter((id) => !session.selected_capability_ids.includes(id));
  if (appendedCapabilities.length > 0) {
    next.selected_capability_ids = [...session.selected_capability_ids, ...appendedCapabilities];
    fields.push('selected_capability_ids');
  }
  if (input.advance_phase_to !== undefined && input.advance_phase_to !== session.phase) {
    next.phase = advancePhase(session, input.advance_phase_to);
    fields.push('phase');
  }
  if (input.confirmed_snapshot !== undefined) {
    if (next.phase !== 'awaiting_confirmation') {
      throw new WorkbenchSessionError(
        'ERR_SESSION_PHASE_TRANSITION',
        'confirmed_snapshot 仅能在推进到 awaiting_confirmation 时写入',
      );
    }
    next.confirmed_snapshot = input.confirmed_snapshot;
    fields.push('confirmed_snapshot');
  }
  if (input.pending_action !== undefined) {
    next.pending_action = input.pending_action;
    fields.push('pending_action');
  }
  if (fields.length === 0) {
    // 空更新视为无操作：返回原会话（不推进 revision，不写 change_log）。
    return session;
  }
  next.revision = nextRevision(session);
  next.updated_at = input.at;
  next.change_log = appendChange(session, input.at, 'user', 'update', fields, input.detail || '更新工作台会话');
  return WorkbenchSessionSchema.parse(next);
}

/**
 * AttachAction：running（或 awaiting_confirmation 后补挂）→ action_created。
 * 同 action 幂等命中（返回原会话标记 unchanged）；异 action 冲突。
 */
export function applyWorkbenchSessionAttachAction(
  session: WorkbenchSession,
  raw: unknown,
): { session: WorkbenchSession; existing: boolean } {
  assertActive(session);
  const input = WorkbenchSessionAttachActionInputSchema.parse(raw);
  assertRevision(session, input.base_revision);
  if (session.saved_action_id !== null && session.saved_action_id === input.action_id) {
    return { session, existing: true };
  }
  if (session.saved_action_id !== null && session.saved_action_id !== input.action_id) {
    throw new WorkbenchSessionError(
      'ERR_SESSION_ACTION_CONFLICT',
      `会话已关联行动 ${session.saved_action_id}，拒绝改挂 ${input.action_id}`,
    );
  }
  // 常规链路 running → action_created；awaiting_confirmation 允许作为恢复路径
  // （运行与行动创建已发生但相位推进未落盘的故障窗口）。
  if (session.phase !== 'running' && session.phase !== 'awaiting_confirmation') {
    throw new WorkbenchSessionError(
      'ERR_SESSION_PHASE_TRANSITION',
      `仅 running/awaiting_confirmation 可挂回行动（当前 ${session.phase}）`,
    );
  }
  const next: WorkbenchSession = {
    ...session,
    saved_action_id: input.action_id,
    pending_action: null,
    reflection_ids: [...input.reflection_ids],
    run_status: input.run_status ?? session.run_status,
    phase: 'action_created',
    revision: nextRevision(session),
    updated_at: input.at,
  };
  next.change_log = appendChange(
    session,
    input.at,
    'system',
    'attach_action',
    ['saved_action_id', 'reflection_ids', 'phase'],
    input.detail || `行动 ${input.action_id} 已创建并挂回会话`,
  );
  return { session: WorkbenchSessionSchema.parse(next), existing: false };
}

/**
 * Archive：action_created → archived。重复提交同一回执幂等命中；
 * keep_plan 与已归档快照不一致 → ERR_SESSION_ARCHIVE_CONFLICT。
 */
export function applyWorkbenchSessionArchive(
  session: WorkbenchSession,
  raw: unknown,
): { session: WorkbenchSession; existing: boolean } {
  const input = WorkbenchSessionArchiveInputSchema.parse(raw);
  if (session.phase === 'archived') {
    const sameReceipt = session.archive_receipt_id === input.archive_receipt_id;
    const keepSame =
      JSON.stringify(session.keep_plan) === JSON.stringify(sortKeepPlan(input.keep_plan));
    if (sameReceipt && keepSame) return { session, existing: true };
    throw new WorkbenchSessionError(
      'ERR_SESSION_ARCHIVE_CONFLICT',
      sameReceipt ? '同一归档回执的保留计划与已归档记录不一致' : '会话已归档，拒绝重复归档',
    );
  }
  assertActive(session);
  if (session.phase !== 'action_created') {
    throw new WorkbenchSessionError(
      'ERR_SESSION_PHASE_TRANSITION',
      `仅 action_created 可归档（当前 ${session.phase}）`,
    );
  }
  assertRevision(session, input.base_revision);
  // W4 收口 3：archived_refs 必须恰好镜像 keep_plan（id 与 kind 一一对应），
  // 防止保留清单与归档快照指向不同对象。
  const keep = sortKeepPlan(input.keep_plan);
  const refIds = new Set(input.archived_refs.map((ref) => ref.id));
  const keepIds = new Set([...keep.action_ids, ...keep.reflection_ids, ...keep.knowledge_ids]);
  if (refIds.size !== input.archived_refs.length || keepIds.size !== input.archived_refs.length) {
    throw new WorkbenchSessionError(
      'ERR_SESSION_ARCHIVE_CONFLICT',
      'archived_refs 与 keep_plan 不一致：存在重复或未镜像的成果引用',
    );
  }
  for (const ref of input.archived_refs) {
    const expectedKind: 'action' | 'reflection' | 'knowledge_unit' = keep.action_ids.includes(ref.id)
      ? 'action'
      : keep.reflection_ids.includes(ref.id)
        ? 'reflection'
        : 'knowledge_unit';
    if (ref.kind !== expectedKind) {
      throw new WorkbenchSessionError(
        'ERR_SESSION_ARCHIVE_CONFLICT',
        `archived_refs 与 keep_plan 不一致：${ref.id} 应为 ${expectedKind}`,
      );
    }
  }
  const next: WorkbenchSession = {
    ...session,
    phase: 'archived',
    keep_plan: keep,
    archived_refs: [...input.archived_refs],
    archive_receipt_id: input.archive_receipt_id,
    // 归档即收拢临时内容：原始需求/确认快照/选择集/待挂意图不再保留在会话里
    // （保留成果以 keep_plan + archived_refs 为准，从现有正式对象路径按 id 找回）。
    request_text: '',
    source_thread_id: null,
    source_message_id: null,
    confirmed_snapshot: null,
    selected_material_ids: [],
    selected_capability_ids: [],
    pending_action: null,
    revision: nextRevision(session),
    updated_at: input.at,
  };
  next.change_log = appendChange(
    session,
    input.at,
    'user',
    'archive',
    ['phase', 'keep_plan', 'archived_refs', ...(session.source_message_id ? ['source_thread_id', 'source_message_id'] : [])],
    input.detail || `归档会话（回执 ${input.archive_receipt_id}）`,
  );
  return { session: WorkbenchSessionSchema.parse(next), existing: false };
}

function sortKeepPlan(plan: WorkbenchKeepPlan): WorkbenchKeepPlan {
  return {
    action_ids: [...plan.action_ids].sort(),
    reflection_ids: [...plan.reflection_ids].sort(),
    knowledge_ids: [...plan.knowledge_ids].sort(),
  };
}

/** Abandon：任意非终态 → abandoned（幂等：已 abandoned 直接返回）。 */
export function applyWorkbenchSessionAbandon(session: WorkbenchSession, raw: unknown): { session: WorkbenchSession; existing: boolean } {
  const input = WorkbenchSessionAbandonInputSchema.parse(raw);
  if (session.phase === 'abandoned') return { session, existing: true };
  assertActive(session);
  assertRevision(session, input.base_revision);
  const next: WorkbenchSession = {
    ...session,
    phase: 'abandoned',
    failure_note: input.reason ? input.reason : session.failure_note,
    revision: nextRevision(session),
    updated_at: input.at,
  };
  next.change_log = appendChange(session, input.at, 'user', 'abandon', ['phase'], input.reason || '放弃会话');
  return { session: WorkbenchSessionSchema.parse(next), existing: false };
}

/** TTL 只读判断（不改记录；过期会话由读取方排除，由维护/擦除收敛）。 */
export function isWorkbenchSessionExpired(session: WorkbenchSession, nowMs: number): boolean {
  const expires = Date.parse(session.expires_at);
  if (Number.isNaN(expires)) return false;
  return expires <= nowMs;
}

/** 规范化口径：同一会话语义的字段快照（幂等指纹/对账用）。 */
export function canonicalWorkbenchSessionKey(session: WorkbenchSession): string {
  return JSON.stringify({
    session_id: session.session_id,
    title: session.title,
    request_text: session.request_text,
    origin: session.origin,
    selected_material_ids: [...session.selected_material_ids].sort(),
    selected_capability_ids: [...session.selected_capability_ids].sort(),
  });
}
