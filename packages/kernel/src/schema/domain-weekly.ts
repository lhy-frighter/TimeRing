/**
 * domain-weekly —— M4 步 3「本周行动 → 周复盘 → 方向假设 → 个人模型确认」领域命令。
 *
 * 设计原则（TimeRing-M4-STEP3-WEEKLY-LOOP-START.md）：
 *  - 不新增对象类型/持久化桶：复用 action、reflection、derived_artifact、goal、model、
 *    ProposalRecord 的既有 Schema 与状态机；
 *  - 「本周必须任务」不是新对象：用户从 active/pending action 里明确选一条，推进到
 *    既有 action_status='in-progress'（窄命令，不建 weekly bucket、不用标签当状态）；
 *  - AI 只辅助整理：草案/候选生成零业务写入，用户确认后才经 ProposalRecord 落库；
 *  - 方向假设 = goal(goal_status='exploring', commitment_level='exploring')，不建 Commitment；
 *  - 个人模型只能由用户改变：默认 hypothesis，更新走版本取代（previous_version_id、
 *    version 单调递增、旧版本同事务置 superseded，不留双当前版本）。
 *
 * 全部 builder 都是纯函数：解析输入 → 返回 {objects, events}，不直接触碰存储；
 * 持久化由 main.cjs 的单写队列 + commitDomain 完成。
 *
 * 事件口径（与 syllabus-candidates 一致）：ProposalRecord 不是 ObjectType，因此
 * proposed/confirmed/rejected/deferred 事件的 object_type 用**被晋升对象**（goal/model），
 * proposalId 走 createEvent 的第 7 参；payload 只放不透明标识与必要状态，不放私有正文。
 */
import { z } from 'zod';
import { AnyObjectSchema, type AnyObject } from './objects';
import { createEvent, type LedgerEvent } from './events';
import { validateTypeStatusTransition } from '../services/state-machine';
import { StorageError, type StorageErrorCode } from '../storage/errors';
import { ProposalRecordSchema, transitionProposalRecord, type ProposalRecord } from './proposal-record';

/** 一次领域命令产出的对象与事件 */
export interface WeeklyDomainWrite {
  objects: AnyObject[];
  events: LedgerEvent[];
  /** 候选提案：与对象/事件同事务落入 proposal_record 桶（不是对象桶）。 */
  record?: ProposalRecord;
}

function nowIso(): string {
  return new Date().toISOString();
}

/* ────────────── 1. 本周锚点：action pending → in-progress ────────────── */

export const StartWeeklyActionInputSchema = z
  .object({
    action_id: z.string().uuid(),
  })
  .strict();
export type StartWeeklyActionInput = z.infer<typeof StartWeeklyActionInputSchema>;

/**
 * 「本周就做这件事」：把用户明确选中的行动推进到 in-progress。
 * 复用既有 action 状态机（pending → in-progress 合法），不新增 weekly bucket。
 */
export function buildStartWeeklyAction(
  existingAction: unknown,
  rawInput: unknown,
): WeeklyDomainWrite {
  const input = StartWeeklyActionInputSchema.parse(rawInput ?? {});
  const action = AnyObjectSchema.parse(existingAction);
  if (action.type !== 'action') {
    throw new StorageError('ERR_NOT_FOUND', `指定的对象不是行动: ${input.action_id}`);
  }
  const rec = action as unknown as Record<string, unknown>;
  const from = String(rec.action_status ?? 'pending');
  const to = 'in-progress';
  if (from === to) {
    // 已在本周锚点上：幂等返回，不产生第二次写入
    return { objects: [], events: [] };
  }
  validateTypeStatusTransition('action', 'action_status', from, to);
  const now = nowIso();
  const updated = AnyObjectSchema.parse({ ...rec, action_status: to, updated_at: now });
  return {
    objects: [updated],
    events: [
      createEvent('updated', String(updated.id), 'action', 'user', 'user', {
        before: rec,
        after: updated,
        changed_fields: ['action_status'],
      }),
    ],
  };
}

/* ────────────── 2. AI 整理草案 → derived_artifact(plan) ────────────── */

export const SaveWeeklyPlanInputSchema = z
  .object({
    action_id: z.string().uuid(),
    /** AI 草案经用户编辑后的最终文本（保存的是用户认可版，不是模型原文） */
    content: z.string().trim().min(1).max(20000),
    model_used: z.string().max(160).nullable().optional(),
  })
  .strict();
export type SaveWeeklyPlanInput = z.infer<typeof SaveWeeklyPlanInputSchema>;

/**
 * 保存行动计划：derived_artifact(artifact_type='plan')，source_object_ids 只指向该行动。
 * 生成草案本身零写入；只有用户点「保存为行动计划」才走这里。
 */
export function buildSaveWeeklyPlan(rawInput: unknown): WeeklyDomainWrite {
  const input = SaveWeeklyPlanInputSchema.parse(rawInput ?? {});
  const now = nowIso();
  const artifact = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'ai-proposal',
    confidence: null,
    tags: ['weekly-plan'],
    type: 'derived_artifact',
    status: 'active',
    artifact_type: 'plan',
    content: input.content,
    source_object_ids: [input.action_id],
    generated_at: now,
    model_used: input.model_used ?? null,
    version: 1,
    generation_meta: { origin: 'weekly-loop' },
  });
  return {
    objects: [artifact],
    events: [
      createEvent('created', artifact.id, 'derived_artifact', 'user', 'ai-proposal', { object: artifact }),
    ],
  };
}

/* ────────────── 3. 方向假设候选（ProposalRecord → goal） ────────────── */

export const ProposeWeeklyDirectionInputSchema = z
  .object({
    action_id: z.string().uuid(),
    reflection_id: z.string().uuid(),
    plan_id: z.string().uuid().nullable().optional(),
    /** 候选正文（方向假设一句话） */
    title: z.string().trim().min(1).max(500),
    description: z.string().max(4000).optional(),
    rationale: z.string().max(4000).optional(),
    model_used: z.string().max(160).nullable().optional(),
  })
  .strict();
export type ProposeWeeklyDirectionInput = z.infer<typeof ProposeWeeklyDirectionInputSchema>;

const WEEKLY_DIRECTION_MODEL = 'weekly-direction-hypothesis-v1';

/**
 * 周复盘提出一条方向假设候选：ProposalRecord(object_type='goal')。
 * proposed_object 是 exploring goal；确认后晋升为 active goal。
 * supporting_evidence_ids 至少含本次 action 与 reflection（有 plan 再含 plan）。
 */
export function buildProposeWeeklyDirection(rawInput: unknown): WeeklyDomainWrite {
  const input = ProposeWeeklyDirectionInputSchema.parse(rawInput ?? {});
  const now = nowIso();
  const evidenceIds = [input.action_id, input.reflection_id, ...(input.plan_id ? [input.plan_id] : [])];
  const goal = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'ai-proposal',
    confidence: null,
    tags: ['weekly-direction'],
    type: 'goal',
    status: 'active',
    title: input.title,
    description: input.description ?? '',
    goal_status: 'exploring',
    commitment_level: 'exploring',
    goal_origin: 'exploratory',
    supporting_evidence_ids: evidenceIds,
  });
  const record = ProposalRecordSchema.parse({
    id: crypto.randomUUID(),
    type: 'proposal_record',
    record_domain: 'workspace_candidate',
    schema_version: 'gp-proposal-record-v1',
    object_type: 'goal',
    proposed_object: goal,
    rationale: input.rationale ?? '',
    impact: 'low',
    proposal_status: 'pending',
    triggered_by: input.action_id,
    model_used: input.model_used ?? WEEKLY_DIRECTION_MODEL,
    created_at: now,
    updated_at: now,
  });
  return {
    record,
    objects: [],
    events: [
      createEvent('proposed', goal.id, 'goal', 'ai', 'ai-proposal', { proposal: record }, record.id),
    ],
  };
}

/* ────────────── 4. 个人模型候选（ProposalRecord → model 版本链） ────────────── */

export const ProposeWeeklyModelInputSchema = z
  .object({
    action_id: z.string().uuid(),
    reflection_id: z.string().uuid(),
    dimension: z.string().trim().min(1).max(120),
    content: z.string().trim().min(1).max(4000),
    rationale: z.string().max(4000).optional(),
    model_used: z.string().max(160).nullable().optional(),
    /**
     * P13：适用范围（如「数学建模类任务」「备考期」）。省略/null = 通用，所有条件都适用。
     * 场景复核按它与本次运行条件的词面交集判定「条件是否适用」，因此它必须能被用户看到与修改。
     */
    scope: z.string().trim().max(200).nullable().optional(),
  })
  .strict();
export type ProposeWeeklyModelInput = z.infer<typeof ProposeWeeklyModelInputSchema>;

const WEEKLY_MODEL_MODEL = 'weekly-model-candidate-v1';

/**
 * 周复盘提出一条个人模型更新候选：ProposalRecord(object_type='model')。
 * proposed_object 默认 model_status='hypothesis'，绝不直接 accepted。
 */
export function buildProposeWeeklyModel(rawInput: unknown): WeeklyDomainWrite {
  const input = ProposeWeeklyModelInputSchema.parse(rawInput ?? {});
  const now = nowIso();
  const evidenceIds = [input.action_id, input.reflection_id];
  const model = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'ai-proposal',
    confidence: null,
    tags: ['weekly-model'],
    type: 'model',
    status: 'active',
    dimension: input.dimension,
    content: input.content,
    version: 1,
    previous_version_id: null,
    model_status: 'hypothesis',
    supporting_evidence_ids: evidenceIds,
    // P13：候选就带适用范围，确认后原样进版本链；省略/null 表示通用。
    scope: input.scope ?? null,
  });
  const record = ProposalRecordSchema.parse({
    id: crypto.randomUUID(),
    type: 'proposal_record',
    record_domain: 'workspace_candidate',
    schema_version: 'gp-proposal-record-v1',
    object_type: 'model',
    proposed_object: model,
    rationale: input.rationale ?? '',
    impact: 'medium',
    proposal_status: 'pending',
    triggered_by: input.action_id,
    model_used: input.model_used ?? WEEKLY_MODEL_MODEL,
    created_at: now,
    updated_at: now,
  });
  return {
    record,
    objects: [],
    events: [
      createEvent('proposed', model.id, 'model', 'ai', 'ai-proposal', { proposal: record }, record.id),
    ],
  };
}

/* ────────────── 5. 候选裁决：确认 / 拒绝 / 暂缓 ────────────── */

export const WeeklyProposalDecisionSchema = z
  .object({
    proposal_id: z.string().uuid(),
    decision: z.enum(['confirmed', 'rejected', 'deferred']),
    /** 「修改后确认」：用户编辑后的候选正文（goal=title / model=content） */
    edited_content: z.string().trim().min(1).max(4000).optional(),
    defer_reason: z.string().max(2000).nullable().optional(),
  })
  .strict();
export type WeeklyProposalDecisionInput = z.infer<typeof WeeklyProposalDecisionSchema>;

/**
 * 对候选做状态转移（pending/deferred → confirmed/rejected/deferred），非法转移 fail-closed。
 * 只转移状态，不晋升对象；晋升见 buildConfirmWeeklyProposal。
 */
export function buildWeeklyProposalDecision(
  existingRecord: unknown,
  rawInput: unknown,
): { record: ProposalRecord; events: LedgerEvent[] } {
  const input = WeeklyProposalDecisionSchema.parse(rawInput ?? {});
  const record = ProposalRecordSchema.parse(existingRecord);
  const at = nowIso();
  const next = transitionProposalRecord(record, input.decision, at, {
    defer_reason: input.defer_reason ?? null,
    decided_at: at,
  });
  const promotedType = next.object_type === 'model' ? 'model' : 'goal';
  const promotedId = String((next.proposed_object as Record<string, unknown>).id);
  const eventType =
    input.decision === 'confirmed' ? 'confirmed' : input.decision === 'rejected' ? 'rejected' : 'deferred';
  // 事件负载按 EventRegistry 键桶严格认领（未登记字段直接 ERR_EVENT_UNKNOWN_FIELD）：
  //   rejected → { proposal_id, reason }（reason 必填）
  //   deferred → { proposal_id, deferred_at, review_after, reason? }
  // 用户未填理由时，记录其裁决动作本身的语义，不虚构额外归因。
  const reason = input.defer_reason && input.defer_reason.trim()
    ? input.defer_reason.trim()
    : eventType === 'rejected'
      ? '用户选择本次不采纳该候选'
      : '用户选择暂缓该候选';
  const payload: Record<string, unknown> =
    eventType === 'deferred'
      ? { proposal_id: next.id, deferred_at: next.deferred_at ?? at, review_after: next.review_after ?? null, reason }
      : { proposal_id: next.id, reason };
  const events = [
    createEvent(eventType, promotedId, promotedType, 'user', 'user', payload, next.id),
  ];
  return { record: next, events };
}

/* ────────────── 6. 确认晋升：goal 直接激活；model 走版本取代 ────────────── */

export interface ConfirmWeeklyProposalResult {
  objects: AnyObject[];
  events: LedgerEvent[];
  promoted: { type: 'goal' | 'model'; id: string; supersededId: string | null };
  /** 已转为 confirmed 的候选记录，须与晋升对象同事务写回 proposal_record 桶。 */
  record: ProposalRecord;
}

/**
 * 确认晋升专用 Schema：`decision` 只能是字面量 `confirmed`。
 * 拒绝 / 暂缓走 DecideWeeklyProposal（buildWeeklyProposalDecision），
 * 绝不允许 Confirm 通道把 rejected/deferred 输入误判成晋升。
 */
export const WeeklyConfirmInputSchema = WeeklyProposalDecisionSchema.extend({
  decision: z.literal('confirmed'),
});
export type WeeklyConfirmInput = z.infer<typeof WeeklyConfirmInputSchema>;

/**
 * 确认候选并晋升为权威对象：
 * - goal：exploring goal 直接激活（不建 Commitment）；
 * - model：同 dimension 已有有效 Model 时走版本取代——新版本 version=old+1、
 *   previous_version_id=old.id、model_status='hypothesis'；旧版本同事务置 superseded，
 *   不留双当前版本。无同 dimension 时只建 hypothesis 首版。
 *
 * 一致性铁律（P0）：**先**按用户最终意愿（含「修改后确认」的正文、Model 新 ID/version/
 * previous_version_id）构造出最终晋升对象，**再**把它逐字写回候选记录的 proposed_object，
 * **最后**做状态转移。三者同一事务提交，保证 ProposalRecord（候选当前态唯一权威）
 * 与实际晋升对象永不分叉。
 *
 * @param existingRecord 候选记录（主进程在单写队列内读取，已过活体核验）
 * @param existingModelWithDimension 同 dimension 的当前有效 Model（可空；多条由主进程 fail-closed）
 * @param rawInput 确认输入（decision 必须为 'confirmed'，可含 edited_content）
 */
export function buildConfirmWeeklyProposal(
  existingRecord: unknown,
  existingModelWithDimension: unknown,
  rawInput: unknown,
): ConfirmWeeklyProposalResult {
  const input = WeeklyConfirmInputSchema.parse(rawInput ?? {});
  const prior = ProposalRecordSchema.parse(existingRecord);
  const at = nowIso();
  const events: LedgerEvent[] = [];

  // 1) 先按用户最终意愿构造最终晋升对象（含「修改后确认」正文）
  const base = { ...(prior.proposed_object as Record<string, unknown>) };
  const edited = typeof input.edited_content === 'string' ? input.edited_content.trim() : '';
  if (edited.length > 0) {
    if (prior.object_type === 'goal') base.title = edited;
    else if (prior.object_type === 'model') base.content = edited;
  }

  if (prior.object_type === 'goal') {
    const goal = AnyObjectSchema.parse({ ...base, updated_at: at });
    // 2) 最终对象逐字写回候选，再转 confirmed（非法转移在这里 fail-closed）
    const confirmed = transitionProposalRecord(
      ProposalRecordSchema.parse({ ...prior, proposed_object: goal }),
      'confirmed',
      at,
    );
    // confirmed 事件负载严格：仅 { proposal_id, object }（event-registry confirmed/goal 路由）
    events.push(createEvent('confirmed', goal.id, 'goal', 'user', 'user', { proposal_id: confirmed.id, object: goal }, confirmed.id));
    events.push(createEvent('created', goal.id, 'goal', 'user', 'ai-proposal', { object: goal }, confirmed.id));
    return {
      objects: [goal],
      events,
      promoted: { type: 'goal', id: goal.id, supersededId: null },
      record: confirmed,
    };
  }

  if (prior.object_type === 'model') {
    const objects: AnyObject[] = [];
    let supersededId: string | null = null;
    let previousVersionId: string | null = null;
    let nextVersion = 1;
    const old = existingModelWithDimension
      ? (AnyObjectSchema.parse(existingModelWithDimension) as unknown as Record<string, unknown>)
      : null;
    if (old && old.type === 'model' && old.model_status !== 'superseded') {
      previousVersionId = String(old.id);
      nextVersion = Number(old.version ?? 1) + 1;
      const supersededOld = AnyObjectSchema.parse({
        ...old,
        model_status: 'superseded',
        updated_at: at,
      });
      objects.push(supersededOld);
      events.push(
        createEvent('updated', supersededOld.id, 'model', 'user', 'ai-proposal', {
          before: old,
          after: supersededOld,
          changed_fields: ['model_status'],
        }),
      );
      supersededId = String(old.id);
    }
    const model = AnyObjectSchema.parse({
      ...base,
      id: crypto.randomUUID(),
      created_at: at,
      updated_at: at,
      version: nextVersion,
      previous_version_id: previousVersionId,
      model_status: 'hypothesis',
    });
    objects.push(model);
    // 最终对象（新 ID/新 version/previous_version_id）逐字写回候选，再转 confirmed
    const confirmed = transitionProposalRecord(
      ProposalRecordSchema.parse({ ...prior, proposed_object: model }),
      'confirmed',
      at,
    );
    // confirmed 事件负载严格：仅 { proposal_id, object }（event-registry confirmed/model 路由）
    events.push(createEvent('confirmed', model.id, 'model', 'user', 'user', { proposal_id: confirmed.id, object: model }, confirmed.id));
    events.push(
      createEvent('created', model.id, 'model', 'user', 'ai-proposal', { object: model }, confirmed.id),
    );
    return {
      objects,
      events,
      promoted: { type: 'model', id: model.id, supersededId },
      record: confirmed,
    };
  }

  throw new StorageError(
    'ERR_PROPOSAL_INVALID_TARGET',
    `该候选类型不支持确认晋升: ${String(prior.object_type)}`,
  );
}

/* ────────────── 7. 出处闭包校验（队列内活体核验，失败零写入） ────────────── */

/** 校验通过后返回的活体出处（主进程据此继续 builder，绝不信任 renderer 提交的引用） */
export interface WeeklyProvenance {
  action: AnyObject;
  reflection: AnyObject | null;
  plan: AnyObject | null;
}

const LIVE_STATUS = 'active';

function requireLiveObject(
  reader: (id: string) => unknown,
  id: string,
  wantType: string,
  missingCode: StorageErrorCode,
): AnyObject {
  const parsed = AnyObjectSchema.safeParse(reader(String(id)));
  if (!parsed.success) {
    throw new StorageError(missingCode, `引用对象不存在或已被擦除: ${id}`);
  }
  const rec = parsed.data as unknown as Record<string, unknown>;
  if (String(rec.type ?? '') !== wantType) {
    throw new StorageError(missingCode, `引用对象类型不符: 期望 ${wantType}，实际 ${String(rec.type ?? '')}`);
  }
  if (String(rec.status ?? '') !== LIVE_STATUS) {
    throw new StorageError(missingCode, `引用对象已失效: ${id}`);
  }
  return parsed.data;
}

/**
 * 队列内活体核验 weekly 出处（P0：写入口不得相信 renderer 提交的引用）。
 *  - action 必须存在、active，且 action_status 符合阶段；
 *  - reflection（如给）必须存在、active，且 action_ref_id === action.id；
 *  - plan（如给）必须存在、active、artifact_type='plan'，且 source_object_ids 只指向该 action。
 * 任一不满足 → StorageError（稳定码），调用方**零写入**。
 */
export function assertWeeklyProvenance(
  reader: (id: string) => unknown,
  spec: {
    actionId: string;
    reflectionId?: string | null;
    planId?: string | null;
    phase: 'anchor' | 'plan' | 'candidate';
  },
): WeeklyProvenance {
  const actionId = String(spec.actionId ?? '').trim();
  if (!actionId) throw new StorageError('ERR_WEEKLY_ACTION_UNAVAILABLE', '缺少本周行动出处');
  const action = requireLiveObject(reader, actionId, 'action', 'ERR_WEEKLY_ACTION_UNAVAILABLE');
  const arec = action as unknown as Record<string, unknown>;
  const status = String(arec.action_status ?? '');
  if (spec.phase === 'anchor') {
    // 「本周就做这件事」只能从 pending 推进；in-progress 视为已锚定的幂等重放
    if (status !== 'pending' && status !== 'in-progress') {
      throw new StorageError('ERR_WEEKLY_PHASE_INVALID', `该行动当前状态不支持设为本周锚点: ${status}`);
    }
  } else if (spec.phase === 'candidate') {
    // 方向假设 / 个人模型候选只能来自已完成闭环的行动
    if (status !== 'done') {
      throw new StorageError('ERR_WEEKLY_PHASE_INVALID', `候选只能来自已完成的本周行动，当前状态: ${status}`);
    }
  } else if (spec.phase === 'plan') {
    // 本周行动计划只能挂在 in-progress 或 done 的行动上；pending / cancelled / 未知状态一律拒绝
    if (status !== 'in-progress' && status !== 'done') {
      throw new StorageError('ERR_WEEKLY_PHASE_INVALID', `该行动当前状态不支持保存行动计划: ${status}`);
    }
  }

  let reflection: AnyObject | null = null;
  const reflectionId = String(spec.reflectionId ?? '').trim();
  if (reflectionId) {
    reflection = requireLiveObject(reader, reflectionId, 'reflection', 'ERR_WEEKLY_REFLECTION_UNAVAILABLE');
    const rrec = reflection as unknown as Record<string, unknown>;
    if (String(rrec.action_ref_id ?? '') !== actionId) {
      throw new StorageError('ERR_WEEKLY_REF_MISMATCH', '复盘与本周行动不匹配');
    }
  }

  let plan: AnyObject | null = null;
  const planId = String(spec.planId ?? '').trim();
  if (planId) {
    plan = requireLiveObject(reader, planId, 'derived_artifact', 'ERR_WEEKLY_PLAN_UNAVAILABLE');
    const prec = plan as unknown as Record<string, unknown>;
    if (String(prec.artifact_type ?? '') !== 'plan') {
      throw new StorageError('ERR_WEEKLY_REF_MISMATCH', '引用的产物不是行动计划');
    }
    const ids = Array.isArray(prec.source_object_ids) ? prec.source_object_ids.map((x) => String(x)) : [];
    if (ids.length !== 1 || ids[0] !== actionId) {
      throw new StorageError('ERR_WEEKLY_REF_MISMATCH', '行动计划来源必须只指向本周行动');
    }
  }

  return { action, reflection, plan };
}

/**
 * 裁决 / 确认前的活体校验：
 *  - 只允许**本片（weekly-）通道**产生的 goal/model 候选，非 weekly 候选一律拒绝；
 *  - 候选引用的 action/reflection/plan 仍存在且 active（来源擦除或失效 → 拒绝，零写入）。
 */
export function assertWeeklyProposalLive(
  record: unknown,
  reader: (id: string) => unknown,
): WeeklyProvenance {
  const parsed = ProposalRecordSchema.safeParse(record);
  if (!parsed.success) {
    throw new StorageError('ERR_NOT_FOUND', '候选不存在或已被清理');
  }
  const r = parsed.data;
  if (r.object_type !== 'goal' && r.object_type !== 'model') {
    throw new StorageError('ERR_WEEKLY_NOT_WEEKLY', '只能裁决本周闭环产生的候选');
  }
  if (!String(r.model_used ?? '').startsWith('weekly-')) {
    throw new StorageError('ERR_WEEKLY_NOT_WEEKLY', '只能裁决本周闭环产生的候选');
  }
  const actionId = String(r.triggered_by ?? '').trim();
  if (!actionId) {
    throw new StorageError('ERR_WEEKLY_ACTION_UNAVAILABLE', '候选缺少本周行动出处');
  }
  // 严格按冻结顺序核验 supporting_evidence_ids（P0-1，fail-closed）：
  //   goal  = [action, reflection, plan?]
  //   model = [action, reflection]
  // 长度、顺序、类型、active、归属关系任一不符，或出现未知 / 多余 ID → 一律拒绝。
  // 不再做「找不到就 continue」的宽松跳过——被擦除 / 失效的证据必须让候选无法确认。
  const po = r.proposed_object as unknown as Record<string, unknown>;
  const evidence = Array.isArray(po.supporting_evidence_ids)
    ? po.supporting_evidence_ids.map((x) => String(x))
    : [];
  const allowPlan = r.object_type === 'goal';
  if (evidence.length < 2 || evidence.length > (allowPlan ? 3 : 2)) {
    throw new StorageError('ERR_WEEKLY_REF_MISMATCH', '候选支撑证据数量不符合本周闭环约定');
  }
  if (evidence[0] !== actionId) {
    throw new StorageError('ERR_WEEKLY_REF_MISMATCH', '候选支撑证据首项必须是本周行动');
  }
  const reflectionId = evidence[1];
  const planId = evidence.length === 3 ? evidence[2] : null;
  return assertWeeklyProvenance(reader, { actionId, reflectionId, planId, phase: 'candidate' });
}
