/**
 * 问题的领域命令纯构造工厂（M4 纠偏片「一根能回看的枝条」，零模型调用）。
 *
 * 与 domain-conversation.ts / domain-commands.ts 同纪律：只"构造并校验"出将写入的
 * 对象与事件，不落盘；由主进程处理器交 storage.commitDomain 在一个事务内原子提交。
 *
 * 设计依据（MEMORY-ARCHITECTURE-SPEC v0.9 + DECISION-LOG/0013，已签认）：
 * - Question 是「一根枝条」的主干：资料、旧经验、思辨、验证行动和新证据围绕它累积；
 * - `answer_ref_ids` 是**既有**出处关系字段（objects.ts QuestionSchema），用于把
 *   复盘/洞察等结论对象挂回原问题（K4/H3 回流），不新增持久化桶、不改擦除契约；
 * - 事件 payload 走既有严格形状（created={object}；updated={before,after,changed_fields}），
 *   不复制长正文；
 * - 本层不产生 insight/model/value，也不替用户下结论（宪法 #3/#7）。
 */
import { z } from 'zod';
import { AnyObjectSchema, type AnyObject } from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import { StorageError } from '../storage/errors';
import { assertQuestionMaterialRefs, type MaterialRefView } from './domain-question-branch';

export interface BuiltQuestionCommand {
  objects: AnyObject[];
  events: LedgerEvent[];
}

const CONTENT_MAX = 4000;

/**
 * 可以作为枝条引用挂回 `answer_ref_ids` 的对象类型（用途白名单）。
 *
 * P4/P10 扩入 `document` / `knowledge_unit`：`answer_ref_ids` 本来就是「这条枝条上
 * 记了哪些东西、按什么顺序记」的唯一权威（保序），而「两份有出处的材料」也必须
 * 按用户记入的先后出现在回看里。若另开一个 material 字段，两条序列就无法合并成
 * 一个「原先怎么想 → 两次验证 → 现在怎么看」的顺序——顺序是这一片的验收点，
 * 所以宁可扩白名单，也不新增第二个有序字段。
 *
 * 材料与结论的判据不同，核验也分开：材料走 `assertQuestionMaterialRefs`
 * （要求知识已确认且有原文出处），结论走 `assertQuestionAnswerRefs`
 * （要求复盘归属正确、所属行动仍有效）。两层都要，缺一层就会出现
 * 「格式合法但语义挂错」。
 */
export const QUESTION_ANSWER_REF_TYPES = [
  'reflection',
  'insight',
  'action',
  'note',
  'document',
  'knowledge_unit',
] as const;

function asQuestion(existing: unknown): Record<string, unknown> {
  const q = existing as Record<string, unknown> | null;
  if (!q || q.type !== 'question') {
    throw new StorageError('ERR_NOT_FOUND', '问题不存在');
  }
  return q;
}

/* ------------------------------------------------------------------ */
/* CreateQuestion                                                       */
/* ------------------------------------------------------------------ */
export const CreateQuestionInputSchema = z
  .object({
    content: z.string().min(1).max(CONTENT_MAX),
    question_kind: z
      .enum(['practical', 'self-understanding', 'direction', 'value', 'relationship', 'unknown'])
      .optional(),
    tags: z.array(z.string().min(1).max(100)).max(20).optional(),
  })
  .strict();
export type CreateQuestionInput = z.infer<typeof CreateQuestionInputSchema>;

export function buildCreateQuestion(rawInput: unknown): BuiltQuestionCommand {
  const input = CreateQuestionInputSchema.parse(rawInput ?? {});
  const now = new Date().toISOString();
  const question = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    created_at: now,
    updated_at: now,
    source: 'user',
    confidence: null,
    tags: input.tags ?? [],
    type: 'question',
    status: 'active',
    content: input.content,
    question_status: 'open',
    question_kind: input.question_kind ?? 'unknown',
    related_domain_ids: [],
    related_goal_ids: [],
    answer_ref_ids: [],
    review_at: null,
  });
  const event = LedgerEventSchema.parse(
    createEvent('created', question.id, 'question', 'user', 'user', { object: question }),
  );
  return { objects: [question], events: [event] };
}

/* ------------------------------------------------------------------ */
/* LinkQuestionAnswer：把结论对象（复盘/洞察）挂回原问题，并可推进问题状态      */
/* ------------------------------------------------------------------ */
export const LinkQuestionAnswerInputSchema = z
  .object({
    question_id: z.string().uuid(),
    /** 结论对象引用（复盘/洞察等），追加到 answer_ref_ids，去重 */
    answer_ref_ids: z.array(z.string().uuid()).max(50).optional(),
    /** 推进问题状态；不传则保持不变 */
    question_status: z.enum(['open', 'exploring', 'resolved']).optional(),
  })
  .strict();
export type LinkQuestionAnswerInput = z.infer<typeof LinkQuestionAnswerInputSchema>;

/* ------------------------------------------------------------------ */
/* 关联对象核验（在主进程串行队列内调用，队列内已从权威存储取到对象）           */
/* ------------------------------------------------------------------ */

/** 关联核验需要的最小对象视图（由主进程从权威存储取到的完整对象即可满足） */
export interface AnswerRefView {
  id?: unknown;
  type?: unknown;
  status?: unknown;
  action_ref_id?: unknown;
}

/**
 * 核验一批将要挂回问题的引用对象：存在、active、类型符合用途；
 * 若挂的是复盘，其 action_ref_id 必须指向该问题下的验证行动
 * （已在 `question.answer_ref_ids` 里，或与本次同批提交的行动），
 * 且**该行动本身仍有效**（第四轮收口：只核验提交的引用对象不够，
 * 复盘所属行动可能已被擦除/归档，挂回去会留下指向失效来源的出处）。
 * 问题本身也必须是 active（否则是在往一个已失效的枝条上追加结论）。
 *
 * `resolveById` 由主进程注入，在**同一个串行队列内**从权威存储取对象，
 * 避免用队列外的旧快照判断活体状态。
 *
 * 不合法一律抛 StorageError（复用既有码，不新增）：
 * - 缺失/非 active/类型不符 → `ERR_NOT_FOUND`（对外只说「引用不可用」，不回传内部字段）
 * - 复盘不属于该问题下的验证行动 / 所属行动失效 / 问题失效 → `ERR_INVALID_STATE`
 */
export function assertQuestionAnswerRefs(
  existingQuestion: unknown,
  resolvedRefs: Array<AnswerRefView | null | undefined>,
  resolveById?: (id: string) => unknown,
): void {
  const q = asQuestion(existingQuestion);
  if (String(q.status ?? '') !== 'active') {
    throw new StorageError('ERR_INVALID_STATE', '这个问题当前不可用（已归档或已失效）');
  }
  const allowed = QUESTION_ANSWER_REF_TYPES as readonly string[];
  const known = new Set<string>(
    Array.isArray(q.answer_ref_ids) ? (q.answer_ref_ids as string[]).map((x) => String(x)) : [],
  );
  // 本批同批提交的行动也算「该问题下」——首次挂验证行动时它还没进 answer_ref_ids
  const batchActionIds = new Set<string>();
  for (const r of resolvedRefs) {
    if (r && r.type === 'action' && typeof r.id === 'string') batchActionIds.add(r.id);
  }
  const lookup = (id: string): Record<string, unknown> | null => {
    if (!resolveById) return null;
    const o = resolveById(id);
    return o && typeof o === 'object' ? (o as Record<string, unknown>) : null;
  };
  for (const r of resolvedRefs) {
    if (!r || typeof r.id !== 'string') {
      throw new StorageError('ERR_NOT_FOUND', '要挂回的对象不存在');
    }
    if (String(r.status ?? '') !== 'active') {
      throw new StorageError('ERR_NOT_FOUND', '要挂回的对象当前不可用（已归档或已失效）');
    }
    const t = String(r.type ?? '');
    if (!allowed.includes(t)) {
      throw new StorageError('ERR_NOT_FOUND', '该对象类型不能作为问题的结论挂回');
    }
    // 材料类引用（document / knowledge_unit）另有一套判据：知识必须已确认且有原文出处。
    // 在这里一并核验，是为了让「挂进枝条」只有一个入口——否则调用方漏调一次，
    // 就能把一条没有出处的知识挂成材料。
    if (t === 'document' || t === 'knowledge_unit') {
      assertQuestionMaterialRefs([r as MaterialRefView]);
      continue;
    }
    if (t === 'reflection') {
      const owner = typeof r.action_ref_id === 'string' ? r.action_ref_id : '';
      if (!owner) {
        throw new StorageError('ERR_INVALID_STATE', '这条复盘没有关联行动，不能挂回问题');
      }
      if (!known.has(owner) && !batchActionIds.has(owner)) {
        throw new StorageError('ERR_INVALID_STATE', '这条复盘不属于该问题下的验证行动');
      }
      // 所属行动必须仍然有效：队列内重读，不接受提交方带来的状态
      if (resolveById) {
        const ownerObj = lookup(owner);
        if (!ownerObj || String(ownerObj.type ?? '') !== 'action' || String(ownerObj.status ?? '') !== 'active') {
          throw new StorageError('ERR_INVALID_STATE', '这条复盘所属的验证行动已失效，不能挂回问题');
        }
      }
    }
  }
}

export function buildLinkQuestionAnswer(existingQuestion: unknown, rawInput: unknown): BuiltQuestionCommand {
  const q = asQuestion(existingQuestion);
  const input = LinkQuestionAnswerInputSchema.parse(rawInput ?? {});
  const prevAnswerRefs = Array.isArray(q.answer_ref_ids) ? (q.answer_ref_ids as string[]) : [];
  const merged = [...prevAnswerRefs];
  for (const ref of input.answer_ref_ids ?? []) {
    if (!merged.includes(ref)) merged.push(ref);
  }
  const prevStatus = String(q.question_status ?? 'open');
  const nextStatus = input.question_status ?? prevStatus;
  const now = new Date().toISOString();
  const updated = AnyObjectSchema.parse({
    ...q,
    updated_at: now,
    answer_ref_ids: merged,
    question_status: nextStatus,
  });
  // updated（成长对象）严格负载：before/after/changed_fields 必填（event-payload-schemas.ts:46）
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const changedFields: string[] = [];
  const answersChanged = merged.length !== prevAnswerRefs.length || merged.some((r, i) => r !== prevAnswerRefs[i]);
  if (answersChanged) {
    changedFields.push('answer_ref_ids');
    before.answer_ref_ids = prevAnswerRefs;
    after.answer_ref_ids = merged;
  }
  if (prevStatus !== nextStatus) {
    changedFields.push('question_status');
    before.question_status = prevStatus;
    after.question_status = nextStatus;
  }
  const event = LedgerEventSchema.parse(
    createEvent('updated', String(q.id), 'question', 'user', 'user', {
      before,
      after,
      changed_fields: changedFields,
    }),
  );
  return { objects: [updated], events: [event] };
}
