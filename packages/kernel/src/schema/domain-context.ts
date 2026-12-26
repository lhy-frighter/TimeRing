/**
 * 情境输入的领域命令纯构造工厂（M3·D1·9B；接线前语义加固版，零模型调用、零落盘）。
 *
 * 9B 评审要求把四件易混的事分开：
 *   ① 存在：ContextInput 已保存；② 当前：它在某个 scope 内 active/current；
 *   ③ 本次使用：用户在某次 Turn 明确授权读取它（per-turn selection，9B-2a 在 Turn 层校验）；
 *   ④ 长期沉淀：memory_policy + 用户确认。current ≠ 允许送给模型。
 *
 * 关键边界：
 * - **scope 内唯一**：current 唯一范围是 (workspace, scope_ref)，不是全应用唯一。
 *   global_workspace / conversation_thread:<id> / scene_session:<id> / project:<id> 互不覆盖。
 * - **provenance 权限分离**：renderer 只能造用户来源（user_statement/source_material）；
 *   AI 提取/摘要只能由主进程内部 EmitContextCandidate 产出，且强制 status=proposed、is_current=false，
 *   必须经用户 ConfirmContextCandidate 才能 active（AI 候选永远不能自动成为 current）。
 * - **内容敏感性 ≠ 云端传输**：effective_sensitivity 只由内容类别/声明决定（只升不降）；
 *   是否上云由 processing_location + transmission_authorization 独立表达，公开材料上云不因此变私人敏感。
 * - 正文只在 context_input 存一份权威副本，事件 payload 绝不复制正文。
 */
import { z } from 'zod';
import { AnyObjectSchema, type AnyObject } from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import { StorageError } from '../storage/errors';

export interface BuiltContextCommand {
  objects: AnyObject[];
  events: LedgerEvent[];
}

const CONTENT_MAX = 2000;

/** 情境内容来源 */
export const ContextOriginEnum = z.enum(['user_statement', 'source_material', 'ai_extract', 'summary']);
export type ContextOrigin = z.infer<typeof ContextOriginEnum>;
/** renderer 可创建的来源（用户原话、用户选取的来源材料）；AI 来源不在其中 */
export const USER_ORIGINS: ContextOrigin[] = ['user_statement', 'source_material'];
/** 仅主进程内部 AI 流程可产生的来源 */
export const AI_ORIGINS: ContextOrigin[] = ['ai_extract', 'summary'];

export const ContextMemoryPolicyEnum = z.enum(['temporary', 'candidate', 'long_term']);
export type ContextMemoryPolicy = z.infer<typeof ContextMemoryPolicyEnum>;

/** 内容敏感等级（与"是否上云"独立）：公开 < 个人 < 敏感 < 受限 */
export const ContextSensitivityEnum = z.enum(['public', 'personal', 'sensitive', 'restricted']);
export type ContextSensitivity = z.infer<typeof ContextSensitivityEnum>;

/** 处理位置 / 传输授权（独立维度，不参与内容敏感分级） */
export const ProcessingLocationEnum = z.enum(['local', 'cloud']);
export const TransmissionAuthEnum = z.enum(['not_requested', 'allowed', 'denied', 'expired']);

/** 受控内容类别（注意：不含 cloud_send——上云是传输属性不是内容类别） */
export const CONTEXT_DATA_CATEGORIES = [
  'ordinary',
  'public_material', // 公开材料：内容下限可到 public
  'health',
  'social', // 社交与他人信息
  'identity',
  'finance',
  'dialogue_raw', // 对话原文
] as const;
export const ContextDataCategoryEnum = z.enum(CONTEXT_DATA_CATEGORIES);
export type ContextDataCategory = z.infer<typeof ContextDataCategoryEnum>;

/** 命中即把内容下限抬到 sensitive */
const SENSITIVE_CATEGORIES: ContextDataCategory[] = ['health', 'social', 'identity', 'finance', 'dialogue_raw'];

/** 与来源消息的关系：无 / 逐字引用 / 摘录 / 用户改写 / AI 摘要 */
export const ContextReferenceKindEnum = z.enum(['none', 'verbatim', 'excerpt', 'rewrite', 'ai_summary']);
export type ContextReferenceKind = z.infer<typeof ContextReferenceKindEnum>;

const LEVEL: Record<ContextSensitivity, number> = { public: 0, personal: 1, sensitive: 2, restricted: 3 };
function maxLevel(a: ContextSensitivity, b: ContextSensitivity): ContextSensitivity {
  return LEVEL[a] >= LEVEL[b] ? a : b;
}

/** 校验 scope_ref：全局或 "<kind>:<id>"；current 唯一以 scope 为界 */
export function assertScopeRef(scopeRef: string): string {
  if (scopeRef === 'global_workspace') return scopeRef;
  const m = /^(conversation_thread|scene_session|project):(.+)$/.exec(scopeRef);
  if (!m) throw new StorageError('ERR_INVALID_STATE', 'scope_ref 非法：应为 global_workspace 或 <kind>:<id>');
  return scopeRef;
}

function originToSource(origin: ContextOrigin): 'user' | 'ai-inference' | 'ai-proposal' {
  if (origin === 'user_statement' || origin === 'source_material') return 'user';
  if (origin === 'ai_extract') return 'ai-inference';
  return 'ai-proposal';
}

export interface ContextSensitivityInput {
  declared: ContextSensitivity;
  dataCategories: readonly string[];
}
export interface ContextSensitivityResolution {
  effective_sensitivity: ContextSensitivity;
  classification_reason: string;
}

/**
 * 内容有效敏感等级：effective = max(declared, 类别内容下限)，只升不降。
 * 公开材料内容下限 public；普通个人情境下限 personal；高敏类别抬 sensitive。
 * 与是否上云无关（传输由 processing_location/transmission_authorization 表达）。
 */
export function resolveContextSensitivity(input: ContextSensitivityInput): ContextSensitivityResolution {
  let floor: ContextSensitivity = 'personal';
  const reasons: string[] = [];
  const isPublic = input.dataCategories.includes('public_material');
  const hit = input.dataCategories.find((c) => (SENSITIVE_CATEGORIES as readonly string[]).includes(c));
  if (hit) {
    floor = 'sensitive';
    reasons.push('data_category=' + hit + ':高敏内容抬到 sensitive');
  } else if (isPublic) {
    // 公开材料内容下限可降到 public；declared 仍只升不降
    floor = 'public';
    reasons.push('public_material:内容下限 public');
  }
  const effective = maxLevel(input.declared, floor);
  const reason =
    'floor=' + floor + ';declared=' + input.declared + ';effective=' + effective +
    (reasons.length ? ';' + reasons.join('|') : ';无高敏类别命中');
  return { effective_sensitivity: effective, classification_reason: reason };
}

/** AI 派生情境记忆策略封顶 candidate */
export function clampMemoryPolicy(origin: ContextOrigin, policy: ContextMemoryPolicy): ContextMemoryPolicy {
  if (AI_ORIGINS.includes(origin) && policy === 'long_term') return 'candidate';
  return policy;
}

function asContextInput(existing: unknown): Record<string, unknown> {
  const o = existing as Record<string, unknown> | null;
  if (!o || o.type !== 'context_input') throw new StorageError('ERR_NOT_FOUND', '情境输入不存在');
  return o;
}

/** 把同一 scope 内的旧 current 标记为 superseded（事件记录切换链） */
function demoteCurrent(cur: Record<string, unknown>, newId: string, now: string): { obj: AnyObject; ev: LedgerEvent } {
  const obj = AnyObjectSchema.parse({ ...cur, is_current: false, status: 'superseded', superseded_by: newId, updated_at: now });
  const ev = LedgerEventSchema.parse(
    createEvent('updated', String(cur.id), 'context_input', 'system', 'system', {
      changed_fields: ['is_current', 'status', 'superseded_by'],
      scope_ref: cur.scope_ref,
      superseded_context_id: String(cur.id),
      superseded_by: newId,
      effective_at: now,
      to: 'superseded',
    }),
  );
  return { obj, ev };
}

const iso = z.string().datetime();
const TimeWindow = {
  effective_from: iso.optional(),
  review_at: iso.nullable().optional(),
  expires_at: iso.nullable().optional(),
};
function validateWindow(v: { effective_from?: string; review_at?: string | null; expires_at?: string | null }) {
  const from = v.effective_from ?? new Date().toISOString();
  if (v.expires_at && v.expires_at < from) {
    throw new StorageError('ERR_INVALID_STATE', 'expires_at 不能早于 effective_from');
  }
  if (v.review_at && v.review_at < from) {
    throw new StorageError('ERR_INVALID_STATE', 'review_at 不能早于 effective_from');
  }
}

/* ------------------------------------------------------------------ */
/* renderer 可调用：CreateUserContextInput（仅用户来源） */
/* ------------------------------------------------------------------ */
export const CreateUserContextInputSchema = z
  .object({
    scope_ref: z.string().min(1),
    content: z.string().min(1).max(CONTENT_MAX),
    origin: z.enum(['user_statement', 'source_material']),
    data_categories: z.array(ContextDataCategoryEnum).max(10).optional(),
    memory_policy: ContextMemoryPolicyEnum.optional(),
    declared_sensitivity: ContextSensitivityEnum.optional(),
    source_ref: z.string().uuid().nullable().optional(),
    reference_kind: ContextReferenceKindEnum.optional(),
    derived_from: z.string().uuid().nullable().optional(),
    make_current: z.boolean().optional(),
    processing_location: ProcessingLocationEnum.optional(),
    ...TimeWindow,
  })
  .strict();
export type CreateUserContextInput = z.infer<typeof CreateUserContextInputSchema>;

function buildNew(
  existingCurrentInScope: unknown,
  opts: {
    scope_ref: string;
    content: string;
    origin: ContextOrigin;
    status: 'active' | 'proposed';
    data_categories?: ContextDataCategory[];
    memory_policy?: ContextMemoryPolicy;
    declared_sensitivity?: ContextSensitivity;
    source_ref?: string | null;
    reference_kind?: ContextReferenceKind;
    derived_from?: string | null;
    make_current: boolean;
    processing_location?: 'local' | 'cloud';
    transmission_authorization?: 'not_requested' | 'allowed' | 'denied' | 'expired';
    effective_from?: string;
    review_at?: string | null;
    expires_at?: string | null;
    ai?: { model: string; provider: string };
  },
  actor: 'user' | 'system',
): BuiltContextCommand {
  assertScopeRef(opts.scope_ref);
  const now = new Date().toISOString();
  const effectiveFrom = opts.effective_from ?? now;
  validateWindow({ effective_from: effectiveFrom, review_at: opts.review_at, expires_at: opts.expires_at });
  const dataCategories = opts.data_categories ?? [];
  const declared = opts.declared_sensitivity ?? (dataCategories.includes('public_material') ? 'public' : 'personal');
  const memoryPolicy = clampMemoryPolicy(opts.origin, opts.memory_policy ?? 'temporary');
  const sens = resolveContextSensitivity({ declared, dataCategories: dataCategories });
  const isAi = AI_ORIGINS.includes(opts.origin);
  // AI 候选永远不能自动 current
  const makeCurrent = opts.status === 'proposed' ? false : opts.make_current;

  const obj = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: originToSource(opts.origin),
    confidence: isAi ? 0.5 : null,
    tags: [],
    type: 'context_input',
    status: opts.status,
    scope_ref: opts.scope_ref,
    origin: opts.origin,
    content: opts.content,
    reference_kind: opts.reference_kind ?? 'none',
    source_ref: opts.source_ref ?? null,
    derived_from: opts.derived_from ?? null,
    data_categories: dataCategories,
    declared_sensitivity: declared,
    effective_sensitivity: sens.effective_sensitivity,
    classification_reason: sens.classification_reason,
    memory_policy: memoryPolicy,
    processing_location: opts.processing_location ?? 'local',
    transmission_authorization: opts.transmission_authorization ?? 'not_requested',
    is_current: makeCurrent,
    candidate_ref: null,
    model: opts.ai?.model ?? null,
    provider: opts.ai?.provider ?? null,
    confirmed_at: null,
    effective_from: effectiveFrom,
    review_at: opts.review_at ?? null,
    expires_at: opts.expires_at ?? null,
    superseded_by: null,
    archived_at: null,
  });

  const objects: AnyObject[] = [];
  const events: LedgerEvent[] = [];
  if (makeCurrent && existingCurrentInScope) {
    const cur = asContextInput(existingCurrentInScope);
    if (cur.scope_ref !== opts.scope_ref) {
      throw new StorageError('ERR_INVALID_STATE', '只能 supersede 同一 scope 的当前情境');
    }
    if (cur.is_current === true && cur.status !== 'superseded' && cur.status !== 'archived') {
      const d = demoteCurrent(cur, obj.id, now);
      objects.push(d.obj);
      events.push(d.ev);
    }
  }
  objects.push(obj);
  events.push(
    LedgerEventSchema.parse(
      createEvent('created', obj.id, 'context_input', actor, actor, {
        scope_ref: opts.scope_ref,
        origin: opts.origin,
        status: opts.status,
        memory_policy: memoryPolicy,
        effective_sensitivity: sens.effective_sensitivity,
        data_categories: dataCategories,
        is_current: makeCurrent,
        reference_kind: opts.reference_kind ?? 'none',
        source_ref: opts.source_ref ?? null,
        is_ai_candidate: opts.status === 'proposed',
      }),
    ),
  );
  return { objects, events };
}

/** renderer 创建用户情境（来源被限定为用户类） */
export function buildCreateUserContextInput(existingCurrentInScope: unknown, rawInput: unknown): BuiltContextCommand {
  const input = CreateUserContextInputSchema.parse(rawInput ?? {});
  if (!USER_ORIGINS.includes(input.origin)) {
    throw new StorageError('ERR_INVALID_STATE', 'renderer 只能创建用户来源情境，AI 来源走候选通道');
  }
  return buildNew(existingCurrentInScope, { ...input, status: 'active', make_current: input.make_current ?? true }, 'user');
}

/* ------------------------------------------------------------------ */
/* 主进程从"被选中的消息"建情境（CreateContextFromMessage）。
 * 正文由主进程读取 Message 后传入，renderer 只给 source_ref/scope，不能自报正文；
 * 用户消息 → user_statement 可直接 active/current；
 * assistant 消息 → 保持 AI 来源，强制 proposed 候选（非 current），须再经 Confirm。 */
/* ------------------------------------------------------------------ */
export const CreateContextFromSourceSchema = z
  .object({
    scope_ref: z.string().min(1),
    /** 被引用的消息 ID（主进程据此加载正文） */
    source_ref: z.string().uuid(),
    /** 主进程从 Message 读出的角色；renderer 提交的值会被主进程覆盖 */
    source_role: z.enum(['user', 'assistant']),
    /** 主进程从 Message 读出的正文；renderer 不得提供 */
    source_content: z.string().min(1).max(CONTENT_MAX),
    source_thread_id: z.string().uuid().nullable().optional(),
    provider: z.string().max(120).nullable().optional(),
    model: z.string().max(160).nullable().optional(),
    make_current: z.boolean().optional(),
    ...TimeWindow,
  })
  .strict();

export function buildCreateContextFromSelectedSource(existingCurrentInScope: unknown, rawInput: unknown): BuiltContextCommand {
  const input = CreateContextFromSourceSchema.parse(rawInput ?? {});
  if (input.source_role === 'assistant') {
    // AI 来源：保持 AI provenance，落为待确认候选，绝不自动 current / 长期沉淀
    return buildNew(
      existingCurrentInScope,
      {
        scope_ref: input.scope_ref,
        content: input.source_content,
        origin: 'ai_extract',
        status: 'proposed',
        source_ref: input.source_ref,
        reference_kind: 'verbatim',
        make_current: false,
        memory_policy: 'candidate',
        data_categories: ['dialogue_raw'],
        ...(input.expires_at ? { expires_at: input.expires_at } : {}),
        ai: { model: input.model ?? 'unknown', provider: input.provider ?? 'unknown' },
      },
      'system',
    );
  }
  // 用户原话：active，逐字引用，是否设当前由显式选择决定（默认设为该 scope 当前）
  return buildNew(
    existingCurrentInScope,
    {
      scope_ref: input.scope_ref,
      content: input.source_content,
      origin: 'user_statement',
      status: 'active',
      source_ref: input.source_ref,
      reference_kind: 'verbatim',
      data_categories: ['dialogue_raw'],
      make_current: input.make_current ?? true,
      ...(input.expires_at ? { expires_at: input.expires_at } : {}),
    },
    'user',
  );
}

/* ------------------------------------------------------------------ */
/* 仅主进程内部：EmitContextCandidate（AI 提取/摘要 → 候选，绝不 active/current） */
/* ------------------------------------------------------------------ */
export const EmitContextCandidateSchema = z
  .object({
    scope_ref: z.string().min(1),
    content: z.string().min(1).max(CONTENT_MAX),
    origin: z.enum(['ai_extract', 'summary']),
    model: z.string().min(1).max(160),
    provider: z.string().min(1).max(120),
    data_categories: z.array(ContextDataCategoryEnum).max(10).optional(),
    source_refs: z.array(z.string().uuid()).max(20).optional(),
    derived_from: z.string().uuid().nullable().optional(),
    candidate_id: z.string().min(1),
    expires_at: iso.nullable().optional(),
  })
  .strict();

export function buildEmitContextCandidate(rawInput: unknown): BuiltContextCommand {
  const input = EmitContextCandidateSchema.parse(rawInput ?? {});
  // AI 候选：proposed、非 current、记忆封顶 candidate
  return buildNew(
    null,
    {
      scope_ref: input.scope_ref,
      content: input.content,
      origin: input.origin,
      status: 'proposed',
      data_categories: input.data_categories,
      memory_policy: 'candidate',
      reference_kind: 'ai_summary',
      derived_from: input.derived_from ?? null,
      source_ref: input.source_refs?.[0] ?? null,
      make_current: false,
      expires_at: input.expires_at ?? null,
      ai: { model: input.model, provider: input.provider },
    },
    'system',
  );
}

/* ------------------------------------------------------------------ */
/* 用户确认 AI 情境候选：ConfirmContextCandidate（proposed → active）
 * 四动作独立：确认只把候选变成"已确认、可使用"的 ContextInput，
 * 不自动设为 current、不自动加入下一次 AI 请求、不自动长期沉淀；
 * 设当前请另走 ActivateContextInput。 */
/* ------------------------------------------------------------------ */
export const ConfirmContextCandidateSchema = z
  .object({
    context_id: z.string().uuid(),
    /** 用户可改写后采用；缺省采用候选原文 */
    edited_content: z.string().min(1).max(CONTENT_MAX).optional(),
  })
  .strict();

export function buildConfirmContextCandidate(existingCandidate: unknown, rawInput: unknown): BuiltContextCommand {
  const input = ConfirmContextCandidateSchema.parse(rawInput);
  const cur = asContextInput(existingCandidate);
  if (cur.id !== input.context_id) throw new StorageError('ERR_INVALID_STATE', '情境不匹配');
  if (cur.status !== 'proposed') throw new StorageError('ERR_INVALID_STATE', '只能确认处于候选态的情境');
  if (!AI_ORIGINS.includes(ContextOriginEnum.parse(cur.origin))) {
    throw new StorageError('ERR_INVALID_STATE', '确认通道只用于 AI 候选');
  }
  const now = new Date().toISOString();
  const adopted = input.edited_content ?? String(cur.content);
  // 确认后是 active 但明确非 current；memory_policy 维持候选既有值，长期晋升不在此发生
  const confirmed = AnyObjectSchema.parse({
    ...cur,
    content: adopted,
    status: 'active',
    is_current: false,
    candidate_ref: String(cur.id),
    confirmed_at: now,
    updated_at: now,
  });
  const events: LedgerEvent[] = [
    LedgerEventSchema.parse(
      createEvent('updated', String(cur.id), 'context_input', 'user', 'user', {
        changed_fields: ['status', 'content', 'confirmed_at'],
        scope_ref: cur.scope_ref,
        candidate_confirmed: true,
        edited: input.edited_content != null,
      }),
    ),
  ];
  return { objects: [confirmed], events };
}

/* ------------------------------------------------------------------ */
/* renderer：UpdateUserContextInput（仅 active 的用户来源可改） */
/* ------------------------------------------------------------------ */
export const UpdateUserContextInputSchema = z
  .object({
    context_id: z.string().uuid(),
    content: z.string().min(1).max(CONTENT_MAX).optional(),
    data_categories: z.array(ContextDataCategoryEnum).max(10).optional(),
    memory_policy: ContextMemoryPolicyEnum.optional(),
    declared_sensitivity: ContextSensitivityEnum.optional(),
    review_at: iso.nullable().optional(),
    expires_at: iso.nullable().optional(),
  })
  .strict();

export function buildUpdateUserContextInput(existing: unknown, rawInput: unknown): BuiltContextCommand {
  const input = UpdateUserContextInputSchema.parse(rawInput);
  const cur = asContextInput(existing);
  if (cur.id !== input.context_id) throw new StorageError('ERR_INVALID_STATE', '情境不匹配');
  if (cur.status === 'archived') throw new StorageError('ERR_INVALID_STATE', '情境已归档，不能修改');
  const origin = ContextOriginEnum.parse(cur.origin);
  if (!USER_ORIGINS.includes(origin)) throw new StorageError('ERR_INVALID_STATE', 'AI 候选请走确认通道');
  validateWindow({ effective_from: String(cur.effective_from ?? cur.created_at), review_at: input.review_at ?? (cur.review_at as string | null), expires_at: input.expires_at ?? (cur.expires_at as string | null) });
  const now = new Date().toISOString();
  const changed: string[] = [];
  const next: Record<string, unknown> = { ...cur };
  if (input.content !== undefined) { next.content = input.content; changed.push('content'); }
  if (input.data_categories !== undefined) { next.data_categories = input.data_categories; changed.push('data_categories'); }
  if (input.memory_policy !== undefined) { next.memory_policy = clampMemoryPolicy(origin, input.memory_policy); changed.push('memory_policy'); }
  if (input.review_at !== undefined) { next.review_at = input.review_at; changed.push('review_at'); }
  if (input.expires_at !== undefined) { next.expires_at = input.expires_at; changed.push('expires_at'); }
  const declared = (input.declared_sensitivity ?? cur.declared_sensitivity ?? 'personal') as ContextSensitivity;
  if (input.declared_sensitivity !== undefined) changed.push('declared_sensitivity');
  const sens = resolveContextSensitivity({ declared, dataCategories: (next.data_categories as ContextDataCategory[]) ?? [] });
  next.declared_sensitivity = declared;
  next.effective_sensitivity = sens.effective_sensitivity;
  next.classification_reason = sens.classification_reason;
  changed.push('effective_sensitivity');
  next.updated_at = now;
  const updated = AnyObjectSchema.parse(next);
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(cur.id), 'context_input', 'user', 'user', {
      changed_fields: Array.from(new Set(changed)),
      scope_ref: cur.scope_ref,
      effective_sensitivity: sens.effective_sensitivity,
    }),
  );
  return { objects: [updated], events: [event] };
}

/* ------------------------------------------------------------------ */
/* ActivateContextInput：在 scope 内把某条情境设为 current（不改变其能否被 AI 使用） */
/* ------------------------------------------------------------------ */
export const ActivateContextInputSchema = z.object({ context_id: z.string().uuid() }).strict();

export function buildActivateContextInput(existing: unknown, existingCurrentInScope: unknown, rawInput: unknown): BuiltContextCommand {
  const input = ActivateContextInputSchema.parse(rawInput);
  const cur = asContextInput(existing);
  if (cur.id !== input.context_id) throw new StorageError('ERR_INVALID_STATE', '情境不匹配');
  if (cur.status === 'archived') throw new StorageError('ERR_INVALID_STATE', '已归档情境不能激活');
  if (cur.status === 'proposed') throw new StorageError('ERR_INVALID_STATE', '候选须先确认才能激活为当前');
  if (cur.is_current === true) return { objects: [existing as AnyObject], events: [] }; // 幂等
  const now = new Date().toISOString();
  const objects: AnyObject[] = [];
  const events: LedgerEvent[] = [];
  if (existingCurrentInScope) {
    const other = asContextInput(existingCurrentInScope);
    if (other.scope_ref === cur.scope_ref && other.id !== cur.id && other.is_current === true) {
      const d = demoteCurrent(other, String(cur.id), now);
      objects.push(d.obj);
      events.push(d.ev);
    }
  }
  const activated = AnyObjectSchema.parse({ ...cur, is_current: true, status: 'active', updated_at: now });
  objects.push(activated);
  events.push(
    LedgerEventSchema.parse(
      createEvent('updated', String(cur.id), 'context_input', 'user', 'user', {
        changed_fields: ['is_current', 'status'],
        scope_ref: cur.scope_ref,
        to: 'current',
        effective_at: now,
      }),
    ),
  );
  return { objects, events };
}

/* ------------------------------------------------------------------ */
/* ArchiveContextInput：scope 内软归档并取消 current */
/* ------------------------------------------------------------------ */
export const ArchiveContextInputSchema = z.object({ context_id: z.string().uuid() }).strict();

export function buildArchiveContextInput(existing: unknown, rawInput: unknown): BuiltContextCommand {
  const input = ArchiveContextInputSchema.parse(rawInput);
  const cur = asContextInput(existing);
  if (cur.id !== input.context_id) throw new StorageError('ERR_INVALID_STATE', '情境不匹配');
  if (cur.status === 'archived') return { objects: [existing as AnyObject], events: [] };
  const now = new Date().toISOString();
  const archived = AnyObjectSchema.parse({
    ...cur,
    status: 'archived',
    is_current: false,
    archived_at: now,
    updated_at: now,
  });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(cur.id), 'context_input', 'user', 'user', {
      changed_fields: ['status', 'is_current', 'archived_at'],
      scope_ref: cur.scope_ref,
      to: 'archived',
    }),
  );
  return { objects: [archived], events: [event] };
}
