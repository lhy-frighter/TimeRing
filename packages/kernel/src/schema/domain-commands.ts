/**
 * 领域命令的纯构造工厂（M3·D1；第二/第三纵切）。
 *
 * 只负责"构造并校验"出一条领域命令将要写入的对象与事件，**不落盘**；
 * 由主进程领域命令处理器把结果交给 storage.commitDomain 在一个多文件事务内原子提交。
 * 这样"对象 + 它的 created 事件"要么一起出现、要么一起不出现。
 *
 * 安全边界（0009 评审约束 1）：
 * - 输入先用 **strict zod schema** 解析——renderer 不能借 spread 注入 id/created_at/source/
 *   status 等权威字段绕过工厂；ID 与时间戳只能由本工厂（运行在可信主进程）生成。
 */
import { z } from 'zod';
import { AnyObjectSchema, type AnyObject } from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import { validateTypeStatusTransition } from '../services/state-machine';
import { GAP_REASONS } from '../services/gap-taxonomy';
import { StorageError } from '../storage/errors';

/** CreateAction 的用户输入（title 必填，其余可空；strict——未知键拒绝） */
export const CreateActionInputSchema = z
  .object({
    title: z.string().min(1).max(500),
    description: z.string().max(8000).optional(),
    due_date: z.string().nullable().optional(),
    parent_goal_id: z.string().uuid().nullable().optional(),
    step_number: z.number().int().positive().nullable().optional(),
    action_kind: z.enum(['task', 'exploration', 'experiment', 'conversation', 'experience']).optional(),
    execution_mode: z.enum(['self', 'collaborate', 'delegate']).optional(),
    tags: z.array(z.string().min(1).max(100)).max(20).optional(),
    why: z.string().max(2000).nullable().optional(),
  })
  .strict();

export type CreateActionInput = z.infer<typeof CreateActionInputSchema>;

/**
 * 仅可信主进程可传入的来源：renderer 的 rawInput 仍是 strict schema，不能注入权威关联。
 * 复用 Action.why_ref_ids 与既有擦除/对象扫描闭包，不新增第二张来源账本。
 */
const TrustedActionSourceSchema = z.object({
  sourceActionRef: z.string().uuid().nullable().optional(),
}).strict();
export type TrustedActionSource = z.infer<typeof TrustedActionSourceSchema>;

export interface BuiltDomainCommand {
  object: AnyObject;
  event: LedgerEvent;
}

export interface BuiltDomainCommandList {
  objects: AnyObject[];
  events: LedgerEvent[];
}

/** 构造一条"创建行动"命令将要写入的 Action 对象与 created 事件（不持久化）。 */
export function buildCreateAction(rawInput: unknown, trustedSource: TrustedActionSource = {}): BuiltDomainCommand {
  const input = CreateActionInputSchema.parse(rawInput);
  const source = TrustedActionSourceSchema.parse(trustedSource);
  const now = new Date().toISOString();
  const object = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'user',
    confidence: null,
    tags: input.tags ?? [],
    type: 'action',
    status: 'active',
    action_status: 'pending',
    title: input.title,
    description: input.description ?? '',
    due_date: input.due_date ?? null,
    parent_goal_id: input.parent_goal_id ?? null,
    step_number: input.step_number ?? null,
    ...(input.action_kind !== undefined ? { action_kind: input.action_kind } : {}),
    ...(input.execution_mode !== undefined ? { execution_mode: input.execution_mode } : {}),
    ...(input.why !== undefined ? { why: input.why } : {}),
    why_ref_ids: source.sourceActionRef ? [source.sourceActionRef] : [],
  });
  const event = LedgerEventSchema.parse(
    createEvent('created', object.id, 'action', 'user', 'user', { object }),
  );
  return { object, event };
}

/* ------------------------------------------------------------------ */
/* CreateCommitment（M3·D1 第三纵切）：Goal 容器 +（非 exploring）承诺单值关联 */
/* ------------------------------------------------------------------ */

export const CommitmentLevelEnum = z.enum(['exploring', 'trying', 'committed']);
export type CommitmentLevel = z.infer<typeof CommitmentLevelEnum>;

export const CommitmentOriginEnum = z.enum([
  'necessary',
  'external-expectation',
  'self-chosen',
  'exploratory',
  'unknown',
]);

const CreateCommitmentInputSchema = z
  .object({
    /** 承诺/目标的一句话表述（唯一必填） */
    title: z.string().trim().min(1).max(500),
    /** 愿④：承诺程度（默认 exploring 方向假设——只建 goal，不建承诺） */
    level: CommitmentLevelEnum.default('exploring'),
    /** 愿①：这是我想要的还是别人要求的（可空 = 不标记） */
    origin: CommitmentOriginEnum.optional(),
    /** 愿②：从哪来、和什么有关（可空自由文本） */
    whyText: z.string().max(2000).optional(),
    /** 愿③：愿意承担什么（可空自由文本） */
    costText: z.string().max(2000).optional(),
  })
  .strict();

export type CreateCommitmentInput = z.infer<typeof CreateCommitmentInputSchema>;

/** 愿②③ 可空自由文本 → goal.description（与 M2B 向导同一措辞，不新增字段） */
function goalDescription(inp: { whyText?: string; costText?: string }): string {
  const parts: string[] = [];
  const why = (inp.whyText ?? '').trim();
  const cost = (inp.costText ?? '').trim();
  if (why) parts.push(`来源/相关：${why}`);
  if (cost) parts.push(`愿意承担：${cost}`);
  return parts.join('\n');
}

/**
 * 构造一条"创建阶段承诺"命令将要写入的对象与事件（不持久化）：
 * - 总是产生 1 个 Goal 容器（exploring=方向假设；trying/committed=进行中目标）；
 * - level !== 'exploring' 时再产生 1 个 Commitment，related_goal_id 单值权威关联；
 *   **goal 上不回存承诺 id**（反向关联由查询派生，杜绝双源）；
 * - 取消向导时 renderer 不发送本命令——因此不存在"取消残留"需要清理。
 */
export function buildCreateCommitment(rawInput: unknown): BuiltDomainCommandList {
  const input = CreateCommitmentInputSchema.parse(rawInput ?? {});
  const title = input.title.trim();
  const now = new Date().toISOString();

  const goal = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'user',
    confidence: null,
    tags: [],
    type: 'goal',
    status: 'active',
    title,
    description: goalDescription(input),
    goal_status: input.level === 'exploring' ? 'exploring' : 'active',
    commitment_level: input.level,
    ...(input.origin !== undefined ? { goal_origin: input.origin } : {}),
  });
  const objects: AnyObject[] = [goal];
  const events: LedgerEvent[] = [createEvent('created', goal.id, 'goal', 'user', 'user', { object: goal })];

  if (input.level !== 'exploring') {
    const commitment = AnyObjectSchema.parse({
      id: crypto.randomUUID(),
      created_at: now,
      updated_at: now,
      source: 'user',
      confidence: null,
      tags: [],
      type: 'commitment',
      status: 'active',
      content: title,
      commitment_status: 'active',
      related_goal_id: goal.id,
    });
    objects.push(commitment);
    events.push(createEvent('created', commitment.id, 'commitment', 'user', 'user', { object: commitment }));
  }

  return { objects, events };
}

/* ------------------------------------------------------------------ */
/* UpdateCommitment / WithdrawCommitment（M3·D1 第四纵切）                  */
/* ------------------------------------------------------------------ */

export const UpdateCommitmentInputSchema = z
  .object({
    commitment_id: z.string().uuid(),
    /** 承诺表述（唯一可编辑字段；关联目标不变——单一权威关联不可迁移） */
    content: z.string().trim().min(1).max(500),
  })
  .strict();

export interface BuiltUpdateCommitment {
  changed: boolean;
  objects: AnyObject[];
  events: LedgerEvent[];
}

/**
 * 构造"编辑承诺表述"命令（不落盘）：只有进行中（active）的承诺可编辑；
 * 内容未变化时返回 changed:false（主进程据此跳过提交，不推进 generation）。
 */
export function buildUpdateCommitment(existing: unknown, rawInput: unknown): BuiltUpdateCommitment {
  const input = UpdateCommitmentInputSchema.parse(rawInput ?? {});
  const cur = existing as Record<string, unknown> | null;
  if (!cur || cur.type !== 'commitment') {
    throw new StorageError('ERR_NOT_FOUND', '承诺不存在');
  }
  if (cur.commitment_status !== 'active') {
    throw new StorageError('ERR_INVALID_STATE', '只有进行中的承诺可编辑内容（当前: ' + String(cur.commitment_status) + '）');
  }
  const content = input.content;
  if (content === cur.content) {
    return { changed: false, objects: [existing as AnyObject], events: [] };
  }
  const now = new Date().toISOString();
  const updated = AnyObjectSchema.parse({ ...cur, content, updated_at: now });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(cur.id), 'commitment', 'user', 'user', {
      before: { content: cur.content },
      after: { content },
      changed_fields: ['content'],
    }),
  );
  return { changed: true, objects: [updated], events: [event] };
}

export const WithdrawCommitmentInputSchema = z
  .object({
    commitment_id: z.string().uuid(),
    /** 撤回原因可选（宪法第 6 条：不索要理由）；提供时写入 commitment.status_note 并记入事件负载 */
    reason: z.string().max(2000).optional(),
  })
  .strict();

/**
 * 构造"撤回承诺线"命令（不落盘）：active → withdrawn（状态机校验）；
 * 若关联目标仍在 active/exploring，同事务内级联 released（M2B「撤回」语义：
 * 承诺与目标一起从今日焦点消失）；目标已结束则只撤承诺。
 */
export function buildWithdrawCommitment(
  existingCommitment: unknown,
  linkedGoal: unknown,
  rawInput: unknown,
): BuiltDomainCommandList {
  const input = WithdrawCommitmentInputSchema.parse(rawInput ?? {});
  const c = existingCommitment as Record<string, unknown> | null;
  if (!c || c.type !== 'commitment') {
    throw new StorageError('ERR_NOT_FOUND', '承诺不存在');
  }
  if (c.commitment_status !== 'active') {
    throw new StorageError(
      'ERR_INVALID_STATE',
      '只有进行中的承诺可撤回（当前: ' + String(c.commitment_status) + '）',
    );
  }
  validateTypeStatusTransition('commitment', 'commitment_status', 'active', 'withdrawn');

  const now = new Date().toISOString();
  const updatedCommitment = AnyObjectSchema.parse({
    ...c,
    commitment_status: 'withdrawn',
    status_note: input.reason ?? (c.status_note ?? null),
    updated_at: now,
  });
  const objects: AnyObject[] = [updatedCommitment];
  const events: LedgerEvent[] = [
    LedgerEventSchema.parse(
      createEvent('updated', String(c.id), 'commitment', 'user', 'user', {
        before: { commitment_status: 'active' },
        after: { commitment_status: 'withdrawn' },
        changed_fields: ['commitment_status'],
        ...(input.reason ? { reason: input.reason } : {}),
      }),
    ),
  ];

  const g = linkedGoal as Record<string, unknown> | null;
  if (g && (g.goal_status === 'active' || g.goal_status === 'exploring')) {
    validateTypeStatusTransition('goal', 'goal_status', String(g.goal_status), 'released');
    const updatedGoal = AnyObjectSchema.parse({ ...g, goal_status: 'released', updated_at: now });
    objects.push(updatedGoal);
    events.push(
      LedgerEventSchema.parse(
        createEvent('updated', String(g.id), 'goal', 'user', 'user', {
          before: { goal_status: g.goal_status },
          after: { goal_status: 'released' },
          changed_fields: ['goal_status'],
        }),
      ),
    );
  }
  return { objects, events };
}

/* ------------------------------------------------------------------ */
/* LinkActionToCommitment / UnlinkActionFromCommitment（M3·D1 第五纵切）  */
/* 不开放通用 UpdateAction——关联/解除是领域语义，各自有独立命令与事件。     */
/* ------------------------------------------------------------------ */

export const LinkActionToCommitmentInputSchema = z
  .object({
    action_id: z.string().uuid(),
    commitment_id: z.string().uuid(),
  })
  .strict();

/**
 * 关联行动到承诺：写入 action.commitment_ref_id（**历史来源语义**——即使承诺日后撤回，
 * 该引用保留作为来源记录，查询投影负责标注"所关联承诺已撤回"）。
 * - 目标承诺必须 active（**新行动不得挂到已撤回承诺**）；
 * - 不自动修改 why_ref_ids；不推断用户是否放弃了什么；
 * - 已挂到同一承诺 → changed:false；改挂其他承诺 → 覆盖并记事件（允许"重新挂到其他承诺"）。
 */
export function buildLinkActionToCommitment(
  existingAction: unknown,
  existingCommitment: unknown,
  rawInput: unknown,
): BuiltUpdateCommitment {
  LinkActionToCommitmentInputSchema.parse(rawInput ?? {});
  const a = existingAction as Record<string, unknown> | null;
  if (!a || a.type !== 'action') throw new StorageError('ERR_NOT_FOUND', '行动不存在');
  const c = existingCommitment as Record<string, unknown> | null;
  if (!c || c.type !== 'commitment') throw new StorageError('ERR_NOT_FOUND', '承诺不存在');
  if (c.commitment_status !== 'active') {
    throw new StorageError('ERR_INVALID_STATE', '不能关联到已撤回/已结束的承诺');
  }
  const before = (a.commitment_ref_id as string | null) ?? null;
  const after = String(c.id);
  if (before === after) {
    return { changed: false, objects: [existingAction as AnyObject], events: [] };
  }
  if (before !== null) {
    // 不静默变成"重新归属"：A→B 必须走 ReassignActionCommitment（用户明确知道在换归属）
    throw new StorageError(
      'ERR_LINK_CONFLICT',
      '行动已关联其他承诺；如需更换归属请使用 ReassignActionCommitment',
    );
  }
  const updated = AnyObjectSchema.parse({ ...a, commitment_ref_id: after, updated_at: new Date().toISOString() });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(a.id), 'action', 'user', 'user', {
      before: { commitment_ref_id: before },
      after: { commitment_ref_id: after },
      changed_fields: ['commitment_ref_id'],
    }),
  );
  return { changed: true, objects: [updated], events: [event] };
}

/* ReassignActionCommitment：显式重新归属（A→B）；from 与当前关联不符即冲突 */
export const ReassignActionCommitmentInputSchema = z
  .object({
    action_id: z.string().uuid(),
    /** 当前关联（期望值）；与实际不符 → ERR_LINK_CONFLICT（防止旧请求误改新关系） */
    from_commitment_ref_id: z.string().uuid(),
    to_commitment_ref_id: z.string().uuid(),
  })
  .strict();

export function buildReassignActionCommitment(
  existingAction: unknown,
  toCommitment: unknown,
  rawInput: unknown,
): BuiltUpdateCommitment {
  const input = ReassignActionCommitmentInputSchema.parse(rawInput ?? {});
  const a = existingAction as Record<string, unknown> | null;
  if (!a || a.type !== 'action') throw new StorageError('ERR_NOT_FOUND', '行动不存在');
  const current = (a.commitment_ref_id as string | null) ?? null;
  if (current !== input.from_commitment_ref_id) {
    throw new StorageError('ERR_LINK_CONFLICT', 'from_commitment_ref_id 与行动当前关联不一致（可能已被其他流程重新归属）');
  }
  const to = toCommitment as Record<string, unknown> | null;
  if (!to || to.type !== 'commitment') throw new StorageError('ERR_NOT_FOUND', '目标承诺不存在');
  if (to.commitment_status !== 'active') {
    throw new StorageError('ERR_INVALID_STATE', '不能重新归属到已撤回/已结束的承诺');
  }
  const updated = AnyObjectSchema.parse({
    ...a,
    commitment_ref_id: input.to_commitment_ref_id,
    updated_at: new Date().toISOString(),
  });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(a.id), 'action', 'user', 'user', {
      before: { commitment_ref_id: current },
      after: { commitment_ref_id: input.to_commitment_ref_id },
      changed_fields: ['commitment_ref_id'],
      reassign: true,
    }),
  );
  return { changed: true, objects: [updated], events: [event] };
}

export const UnlinkActionFromCommitmentInputSchema = z
  .object({
    action_id: z.string().uuid(),
    /** 期望的当前关联；与实际不符 → ERR_LINK_CONFLICT（防止旧请求解除新关系） */
    expected_commitment_ref_id: z.string().uuid(),
  })
  .strict();

/**
 * 解除行动与承诺的关联：commitment_ref_id 置 null；**不要求理由**（宪法第 6 条）；
 * 不自动修改 why_ref_ids；不推断用户放弃了承诺。本就未挂接 → changed:false。
 * expected_commitment_ref_id 与实际不符 → ERR_LINK_CONFLICT（防旧请求误删新关系）。
 */
export function buildUnlinkActionFromCommitment(existingAction: unknown, rawInput: unknown): BuiltUpdateCommitment {
  const input = UnlinkActionFromCommitmentInputSchema.parse(rawInput ?? {});
  const a = existingAction as Record<string, unknown> | null;
  if (!a || a.type !== 'action') throw new StorageError('ERR_NOT_FOUND', '行动不存在');
  if (a.commitment_ref_id == null) {
    return { changed: false, objects: [existingAction as AnyObject], events: [] };
  }
  const actual = String(a.commitment_ref_id);
  if (actual !== input.expected_commitment_ref_id) {
    throw new StorageError('ERR_LINK_CONFLICT', 'expected_commitment_ref_id 与行动当前关联不一致（可能已被重新归属）');
  }
  const before = actual;
  const updated = AnyObjectSchema.parse({ ...a, commitment_ref_id: null, updated_at: new Date().toISOString() });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(a.id), 'action', 'user', 'user', {
      before: { commitment_ref_id: before },
      after: { commitment_ref_id: null },
      changed_fields: ['commitment_ref_id'],
    }),
  );
  return { changed: true, objects: [updated], events: [event] };
}

/* ------------------------------------------------------------------ */
/* CompleteAction（M3·D1 第七纵切）：行动完成领域命令                     */
/* 三级完成路径 L0/L1/L2 是 UI 交互深度，不落"等级"字段——落盘事实只有：     */
/* action_status=done + completed_at（必有）与可选 result_note/校准。      */
/* 认识修正（revise-understanding）只在行动上记出口标签，**不自动产生      */
/* insight、不改个人内核**；认识候选由后续独立流程经确认门产生。           */
/* ------------------------------------------------------------------ */

const GAP_REASON_IDS = GAP_REASONS.map((r) => r.id) as [string, ...string[]];
/** 省的六出口（与 objects.ts ActionSchema.next_resolution 同一组值，禁止漂移） */
const NEXT_RESOLUTION_IDS = [
  'continue',
  'adjust-method',
  'revise-goal',
  'revise-understanding',
  'pause',
  'release',
] as [string, ...string[]];

// 能力等级由"严格判别联合"表达（评审二）：不靠字段名黑名单识别伪 L2，未来新增字段
// 不会悄悄落入 brief；每种模式各自 strict，未知字段一律拒绝。
// - direct：L0 直接完成，除 action_id 外不接受任何字段（不要证据/不解释/不复盘）；
// - brief：简短完成——备注/差距/出口全部可缺省，不伪装完整复盘、不产认识、不要求解释；
// - with_reflection：完整复盘，第八纵切由独立命令 CompleteActionWithReflection 承载，本命令精确报未就绪。
const CompleteDirectSchema = z
  .object({
    completion_mode: z.literal('direct'),
    action_id: z.string().uuid(),
  })
  .strict();
const CompleteBriefSchema = z
  .object({
    completion_mode: z.literal('brief'),
    action_id: z.string().uuid(),
    /** 留一句（可空/可缺省） */
    result_note: z.string().max(4000).nullable().optional(),
    /** 差距类型（GAP_REASONS 之一，用户自选；缺省 = 这次不解释） */
    gap_reason: z.enum(GAP_REASON_IDS).nullable().optional(),
    /** 省的出口（六之一；缺省 = 不选择出口，不预选"更成长"的项） */
    next_resolution: z.enum(NEXT_RESOLUTION_IDS).nullable().optional(),
  })
  .strict();

export const CompleteActionInputSchema = z.discriminatedUnion('completion_mode', [
  CompleteDirectSchema,
  CompleteBriefSchema,
]);
export type CompleteActionInput = z.infer<typeof CompleteDirectSchema> | z.infer<typeof CompleteBriefSchema>;

/**
 * 归一化完成输入：显式 completion_mode 优先；缺省时按是否带任一标量推断 direct/brief。
 * with_reflection 一律 ERR_CAPABILITY_NOT_READY；非法判别值/未知字段交 strict/zod 拒绝。
 */
function parseCompleteActionInput(rawInput: unknown): {
  mode: 'direct' | 'brief';
  input: CompleteActionInput;
} {
  const raw = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};
  let mode: 'direct' | 'brief';
  if (Object.prototype.hasOwnProperty.call(raw, 'completion_mode')) {
    if (raw.completion_mode === 'with_reflection') {
      throw new StorageError(
        'ERR_CAPABILITY_NOT_READY',
        '完整复盘由第八纵切 CompleteActionWithReflection 承载，CompleteAction 不支持 with_reflection',
      );
    }
    if (raw.completion_mode !== 'direct' && raw.completion_mode !== 'brief') {
      // 非法判别值：让 zod 产出稳定解析错误（上层映射为 ERR_PAYLOAD）
      CompleteDirectSchema.parse(raw);
    }
    mode = raw.completion_mode as 'direct' | 'brief';
    return { mode, input: (mode === 'direct' ? CompleteDirectSchema : CompleteBriefSchema).parse(raw) };
  }
  mode =
    'result_note' in raw || 'gap_reason' in raw || 'next_resolution' in raw ? 'brief' : 'direct';
  const schema = mode === 'direct' ? CompleteDirectSchema : CompleteBriefSchema;
  return { mode, input: schema.parse({ ...raw, completion_mode: mode }) };
}

/** 校验目标是可完成的 action（pending/in-progress → done），返回归一对象与当前态 */
function assertActionCompletable(existingAction: unknown): { a: Record<string, unknown>; current: string } {
  const a = existingAction as Record<string, unknown> | null;
  if (!a || a.type !== 'action') throw new StorageError('ERR_NOT_FOUND', '行动不存在');
  const current = String(a.action_status ?? 'pending');
  try {
    validateTypeStatusTransition('action', 'action_status', current, 'done');
  } catch {
    throw new StorageError('ERR_INVALID_STATE', '当前行动状态不能完成（仅待办/进行中可完成，当前: ' + current + '）');
  }
  return { a, current };
}

/** 8A：构造一条 Reflection（不可变行；新增/修订版本由调用方决定 series/version/revision_of） */
function makeReflectionObject(opts: {
  kind: 'completion-note' | 'full-reflection';
  actionRefId: string;
  content: string | null;
  source: 'brief' | 'six-questions' | 'freeform';
  gapReason?: string | null;
  nextResolution?: string | null;
  reviewAnswers?: Record<string, string> | null;
  seriesId?: string;
  version?: number;
  revisionOf?: string | null;
}): AnyObject {
  const now = new Date().toISOString();
  return AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'user',
    confidence: null,
    tags: [],
    type: 'reflection',
    status: 'active',
    content: opts.content,
    // 行动出处只走 action_ref_id（行动引用字段）；trigger_event_ids 是事件引用字段，
    // 不再塞行动 ID（时之环 Preview1 契约：区分行动 ID 与事件 ID）。
    trigger_event_ids: [],
    reflection_kind: opts.kind,
    reflection_series_id: opts.seriesId ?? crypto.randomUUID(),
    version: opts.version ?? 1,
    revision_of: opts.revisionOf ?? null,
    action_ref_id: opts.actionRefId,
    reflection_source: opts.source,
    review_answers: opts.reviewAnswers ?? null,
    gap_reason: opts.gapReason ?? null,
    next_resolution: opts.nextResolution ?? null,
    sensitivity_floor: 'personal-reflection',
  });
}

/** 行动 → done 的统一事实更新（只含行动事实，不含任何解释字段） */
function actionDoneFields(a: Record<string, unknown>, mode: 'direct' | 'brief' | 'with_reflection') {
  const now = new Date().toISOString();
  const current = String(a.action_status ?? 'pending');
  const after: Record<string, unknown> = {
    action_status: 'done',
    completed_at: now,
    completion_mode: mode,
  };
  const updated = AnyObjectSchema.parse({ ...a, ...after, updated_at: now });
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(a.id), 'action', 'user', 'user', {
      before: { action_status: current, completed_at: (a.completed_at as string | null) ?? null },
      after,
      changed_fields: ['action_status', 'completed_at', 'completion_mode'],
      completion: true,
    }),
  );
  return { updated, event };
}

/**
 * 构造"完成行动"命令（direct / brief）：
 * - direct：只写行动完成事实 + 一个完成事件；
 * - brief：行动事实 + 一条 completion-note Reflection（备注/差距/出口归 Reflection，不写 Action），
 *   一个 commit 内两个有序事件（action updated → reflection created）；
 * - with_reflection 不在本命令（见 buildCompleteActionWithReflection），精确报未就绪。
 */
export function buildCompleteAction(existingAction: unknown, rawInput: unknown): BuiltUpdateCommitment {
  const { input } = parseCompleteActionInput(rawInput);
  const { a } = assertActionCompletable(existingAction);
  const { updated, event } = actionDoneFields(a, input.completion_mode);

  if (input.completion_mode === 'direct') {
    return { changed: true, objects: [updated], events: [event] };
  }
  // brief：解释内容进轻量 Reflection（唯一事实源），Action 不复制
  const note = makeReflectionObject({
    kind: 'completion-note',
    actionRefId: String(a.id),
    content: input.result_note && input.result_note.trim() ? input.result_note : null,
    source: 'brief',
    gapReason: input.gap_reason ?? null,
    nextResolution: input.next_resolution ?? null,
  });
  const noteEvent = LedgerEventSchema.parse(
    createEvent('created', note.id, 'reflection', 'user', 'user', { object: note }),
  );
  return { changed: true, objects: [updated, note], events: [event, noteEvent] };
}

/* ───────────────────────── 8A：完整复盘 / 延后补复盘 / 修订复盘 ───────────────────────── */

const GapField = z.enum(GAP_REASON_IDS).nullable().optional();
const ResolutionField = z.enum(NEXT_RESOLUTION_IDS).nullable().optional();

/** 完成当下即写完整复盘 */
export const CompleteActionWithReflectionInputSchema = z
  .object({
    action_id: z.string().uuid(),
    content: z.string().min(1).max(20000),
    reflection_source: z.enum(['six-questions', 'freeform']).optional(),
    review_answers: z.record(z.string()).nullable().optional(),
    gap_reason: GapField,
    next_resolution: ResolutionField,
  })
  .strict();

/** 对已完成行动延后补一条"新的理解"（新增独立 Reflection，不改历史） */
export const AddReflectionInputSchema = z
  .object({
    action_id: z.string().uuid(),
    content: z.string().min(1).max(20000),
    reflection_source: z.enum(['six-questions', 'freeform']).optional(),
    review_answers: z.record(z.string()).nullable().optional(),
    gap_reason: GapField,
    next_resolution: ResolutionField,
  })
  .strict();

/** 修订同一份复盘（同一 version 链，追加不可变新版本） */
export const ReviseReflectionInputSchema = z
  .object({
    reflection_id: z.string().uuid(),
    expected_version: z.number().int().positive(),
    content: z.string().min(1).max(20000),
    reflection_source: z.enum(['brief', 'six-questions', 'freeform']).optional(),
    review_answers: z.record(z.string()).nullable().optional(),
    gap_reason: z.string().nullable().optional(),
    next_resolution: z.string().nullable().optional(),
  })
  .strict();

/** 完成当下即完整复盘：一个 commit、generation+1，Action 完成 + full-reflection 原子落盘（两事件） */
export function buildCompleteActionWithReflection(existingAction: unknown, rawInput: unknown): BuiltUpdateCommitment {
  const input = CompleteActionWithReflectionInputSchema.parse(rawInput);
  const { a } = assertActionCompletable(existingAction);
  const { updated, event } = actionDoneFields(a, 'with_reflection');
  const reflection = makeReflectionObject({
    kind: 'full-reflection',
    actionRefId: String(a.id),
    content: input.content,
    source: input.reflection_source ?? 'freeform',
    reviewAnswers: input.review_answers ?? null,
    gapReason: input.gap_reason ?? null,
    nextResolution: input.next_resolution ?? null,
  });
  const created = LedgerEventSchema.parse(
    createEvent('created', reflection.id, 'reflection', 'user', 'user', { object: reflection }),
  );
  return { changed: true, objects: [updated, reflection], events: [event, created] };
}

/**
 * 延后补复盘：只允许对已 done 行动新增一条独立 full-reflection（新 series、v1）。
 * 不重完成行动、不改历史 Reflection、不改 Goal/Commitment；只产一个 reflection created 事件。
 */
export function buildAddReflectionToCompletedAction(existingAction: unknown, rawInput: unknown): BuiltUpdateCommitment {
  const input = AddReflectionInputSchema.parse(rawInput);
  const a = existingAction as Record<string, unknown> | null;
  if (!a || a.type !== 'action') throw new StorageError('ERR_NOT_FOUND', '行动不存在');
  if (String(a.action_status ?? 'pending') !== 'done') {
    throw new StorageError('ERR_INVALID_STATE', '行动尚未完成，不能补复盘；请先完成行动');
  }
  const reflection = makeReflectionObject({
    kind: 'full-reflection',
    actionRefId: String(a.id),
    content: input.content,
    source: input.reflection_source ?? 'freeform',
    reviewAnswers: input.review_answers ?? null,
    gapReason: input.gap_reason ?? null,
    nextResolution: input.next_resolution ?? null,
  });
  const created = LedgerEventSchema.parse(
    createEvent('created', reflection.id, 'reflection', 'user', 'user', { object: reflection }),
  );
  return { changed: true, objects: [reflection], events: [created] };
}

/**
 * 修订复盘：在同一 series 下追加 version+1 的不可变新行，旧行内容不动、生命周期置 superseded。
 * expected_version 与当前版本不符 → ERR_VERSION_CONFLICT（乐观并发）。
 */
export function buildReviseReflection(existingReflection: unknown, rawInput: unknown): BuiltUpdateCommitment {
  const input = ReviseReflectionInputSchema.parse(rawInput);
  const old = existingReflection as Record<string, unknown> | null;
  if (!old || old.type !== 'reflection') throw new StorageError('ERR_NOT_FOUND', '复盘不存在');
  const oldVersion = Number(old.version ?? 1);
  if (oldVersion !== input.expected_version) {
    throw new StorageError(
      'ERR_VERSION_CONFLICT',
      '复盘已被修改：当前版本 ' + oldVersion + '，你基于版本 ' + input.expected_version + '，请刷新后重试',
    );
  }
  const now = new Date().toISOString();
  const superseded = AnyObjectSchema.parse({ ...old, status: 'superseded', updated_at: now });
  const supersededEvent = LedgerEventSchema.parse(
    createEvent('superseded', String(old.id), 'reflection', 'user', 'user', {
      from_version: oldVersion,
      series_id: old.reflection_series_id,
    }),
  );
  const next = makeReflectionObject({
    kind: (old.reflection_kind === 'completion-note' ? 'completion-note' : 'full-reflection'),
    actionRefId: String(old.action_ref_id),
    content: input.content,
    source: input.reflection_source ?? (['brief', 'six-questions', 'freeform'].includes(String(old.reflection_source))
      ? (old.reflection_source as 'brief' | 'six-questions' | 'freeform')
      : 'freeform'),
    reviewAnswers: input.review_answers ?? ((old.review_answers as Record<string, string> | null) ?? null),
    gapReason: input.gap_reason ?? ((old.gap_reason as string | null) ?? null),
    nextResolution: input.next_resolution ?? ((old.next_resolution as string | null) ?? null),
    seriesId: String(old.reflection_series_id),
    version: oldVersion + 1,
    revisionOf: String(old.id),
  });
  const created = LedgerEventSchema.parse(
    createEvent('created', next.id, 'reflection', 'user', 'user', { object: next, revision_of: old.id }),
  );
  return { changed: true, objects: [superseded, next], events: [supersededEvent, created] };
}
