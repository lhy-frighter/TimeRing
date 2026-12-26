/**
 * 问题枝条的第二段能力（P4/P10「一个问题，两次验证」）。
 *
 * 复用而不是新造：
 * - `question.answer_ref_ids` 是**既有**出处关系字段，且**保序**——它同时承担
 *   「哪些东西属于这条枝条」和「按什么顺序记录」两件事；
 * - 材料用既有 `document` / `knowledge_unit`（后者自带 `source_locations` 原文出处）；
 * - 实际结果与反证用既有 `reflection`（`content`=结果、`gap_reason`=反证、
 *   `next_resolution`=下一步），挂在对应验证行动上（`action_ref_id`）；
 * - 「原先怎么想 / 现在怎么看」用既有 `insight`（`insight_status:'candidate'`，
 *   修订版用 `previous_version_id` 指向前一版）。
 *
 * 本层不产生 model/value，不替用户下结论（宪法 #3/#7）；只在用户显式命令下写入。
 *
 * 为什么把「按顺序回看」做成纯函数：枝条的顺序事实在 `answer_ref_ids` 里，
 * 但每条引用是否还活着、属于哪一类、出处是什么，只有拿到权威对象才能判。
 * 放在纯函数里可以让契约专项直接喂假对象验证，不必起真机。
 */
import { z } from 'zod';
import { AnyObjectSchema, type AnyObject } from './objects';
import { createEvent, LedgerEventSchema, type LedgerEvent } from './events';
import { StorageError } from '../storage/errors';

export interface BuiltQuestionBranchCommand {
  objects: AnyObject[];
  events: LedgerEvent[];
}

const JUDGMENT_MAX = 4000;

/** 可以作为「有出处的材料」挂进枝条的对象类型。 */
export const QUESTION_MATERIAL_REF_TYPES = ['document', 'knowledge_unit'] as const;

/**
 * 枝条条目在回看视图里的角色。角色由对象自身的类型与字段推出，不额外存标记：
 * - `material` 材料（document / knowledge_unit）
 * - `verification` 验证行动（action）
 * - `result` 验证结果（completion-note / brief 复盘）
 * - `counter` 反证（带 gap_reason 的完整复盘）
 * - `judgment` 判断（insight；`initial`=首版，`revised`=有 previous_version_id）
 */
export const QUESTION_BRANCH_ROLES = [
  'material',
  'verification',
  'result',
  'counter',
  'judgment',
  'note',
] as const;
export type QuestionBranchRole = (typeof QUESTION_BRANCH_ROLES)[number];

/** 回看视图里一条引用是否仍然有效。 */
export const QUESTION_BRANCH_STATES = ['live', 'invalid'] as const;
export type QuestionBranchState = (typeof QUESTION_BRANCH_STATES)[number];

function asQuestion(existing: unknown): Record<string, unknown> {
  const q = existing as Record<string, unknown> | null;
  if (!q || q.type !== 'question') {
    throw new StorageError('ERR_NOT_FOUND', '问题不存在');
  }
  if (String(q.status ?? '') !== 'active') {
    throw new StorageError('ERR_INVALID_STATE', '这个问题当前不可用（已归档或已失效）');
  }
  return q;
}

/* ------------------------------------------------------------------ */
/* 材料：两份有出处的材料                                              */
/* ------------------------------------------------------------------ */

export interface MaterialRefView {
  id?: unknown;
  type?: unknown;
  status?: unknown;
  title?: unknown;
  filename?: unknown;
  content?: unknown;
  knowledge_status?: unknown;
  source_document_ids?: unknown;
  source_locations?: unknown;
}

/**
 * 核验一批将要作为「材料」挂进枝条的对象。
 *
 * 与 `assertQuestionAnswerRefs` 分开而不是合并：材料的判据是**出处是否完整可追**，
 * 结论的判据是**归属是否正确**，两者混在一个函数里会让错误码失去区分度。
 *
 * - 不存在 / 非 active → `ERR_NOT_FOUND`
 * - 知识单元未确认（`knowledge_status !== 'confirmed'`）→ `ERR_KNOWLEDGE_UNIT_UNAVAILABLE`
 * - 知识单元没有原文出处（`source_locations` 为空）→ `ERR_KNOWLEDGE_SOURCE_MISSING`
 *   （「有出处」是这一片的验收点：没有出处就只是一句话，不是材料）
 */
export function assertQuestionMaterialRefs(resolvedRefs: Array<MaterialRefView | null | undefined>): void {
  for (const r of resolvedRefs) {
    if (!r || typeof r.id !== 'string') {
      throw new StorageError('ERR_NOT_FOUND', '要作为材料挂上的对象不存在');
    }
    if (String(r.status ?? '') !== 'active') {
      throw new StorageError('ERR_NOT_FOUND', '要作为材料挂上的对象当前不可用（已归档或已失效）');
    }
    const t = String(r.type ?? '');
    if (!(QUESTION_MATERIAL_REF_TYPES as readonly string[]).includes(t)) {
      throw new StorageError('ERR_NOT_FOUND', '该对象类型不能作为这条问题的材料');
    }
    if (t === 'knowledge_unit') {
      if (String(r.knowledge_status ?? '') !== 'confirmed') {
        throw new StorageError('ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '这条知识还没有确认，不能作为材料');
      }
      const locs = Array.isArray(r.source_locations) ? r.source_locations : [];
      if (locs.length === 0) {
        throw new StorageError('ERR_KNOWLEDGE_SOURCE_MISSING', '这条知识没有原文出处，不能作为材料');
      }
      const docs = Array.isArray(r.source_document_ids) ? r.source_document_ids : [];
      if (docs.length === 0) {
        throw new StorageError('ERR_KNOWLEDGE_SOURCE_MISSING', '这条知识没有登记来源文档，不能作为材料');
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* 判断：初始判断与修订后的判断（insight 版本链）                        */
/* ------------------------------------------------------------------ */

export const RecordQuestionJudgmentInputSchema = z
  .object({
    question_id: z.string().uuid(),
    /** 判断正文（用户自己的话，不由系统代写） */
    content: z.string().min(1).max(JUDGMENT_MAX),
    /**
     * 这条判断依据的引用（材料 / 验证行动 / 复盘）。必须是枝条里已有的引用：
     * 判断可以引用什么，取决于枝条上已经记了什么——这是「有出处」的另一半。
     */
    supporting_evidence_ids: z.array(z.string().uuid()).max(20).optional(),
    /** 修订哪一版判断；不传=首版（初始判断） */
    previous_judgment_id: z.string().uuid().optional(),
  })
  .strict();
export type RecordQuestionJudgmentInput = z.infer<typeof RecordQuestionJudgmentInputSchema>;

export function buildRecordQuestionJudgment(existingQuestion: unknown, rawInput: unknown): BuiltQuestionBranchCommand {
  const q = asQuestion(existingQuestion);
  const input = RecordQuestionJudgmentInputSchema.parse(rawInput ?? {});
  if (String(q.id) !== input.question_id) {
    throw new StorageError('ERR_INVALID_STATE', '判断要记在同一个问题上');
  }
  const knownRefs = new Set<string>(
    Array.isArray(q.answer_ref_ids) ? (q.answer_ref_ids as string[]).map((x) => String(x)) : [],
  );
  const support = input.supporting_evidence_ids ?? [];
  for (const id of support) {
    if (!knownRefs.has(id)) {
      throw new StorageError('ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH', '判断只能依据这条枝条上已经记下的引用');
    }
  }
  if (input.previous_judgment_id && !knownRefs.has(input.previous_judgment_id)) {
    throw new StorageError('ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH', '要修订的判断不在这一条枝条上');
  }
  const now = new Date().toISOString();
  const insight = AnyObjectSchema.parse({
    id: crypto.randomUUID(),
    type: 'insight',
    created_at: now,
    updated_at: now,
    source: 'user',
    status: 'active',
    confidence: null,
    tags: [],
    content: input.content,
    supporting_evidence_ids: Array.from(new Set(support)),
    insight_status: 'candidate',
    ...(input.previous_judgment_id ? { previous_version_id: input.previous_judgment_id } : {}),
  });
  const prevRefs = Array.isArray(q.answer_ref_ids) ? (q.answer_ref_ids as string[]) : [];
  const merged = [...prevRefs, String(insight.id)];
  const updated = AnyObjectSchema.parse({ ...q, updated_at: now, answer_ref_ids: merged });
  const judgmentEvent = LedgerEventSchema.parse(
    createEvent('created', String(insight.id), 'insight', 'user', 'user', { object: insight }),
  );
  const questionEvent = LedgerEventSchema.parse(
    createEvent('updated', String(q.id), 'question', 'user', 'user', {
      before: { answer_ref_ids: prevRefs },
      after: { answer_ref_ids: merged },
      changed_fields: ['answer_ref_ids'],
    }),
  );
  return { objects: [insight, updated], events: [judgmentEvent, questionEvent] };
}

/* ------------------------------------------------------------------ */
/* 回看：按记录顺序的枝条视图                                          */
/* ------------------------------------------------------------------ */

export interface QuestionBranchEntry {
  ref_id: string;
  /** 在 `answer_ref_ids` 里的位置，从 0 起（记录顺序的唯一权威） */
  position: number;
  role: QuestionBranchRole;
  state: QuestionBranchState;
  /** 失效原因稳定码；live 时为 null */
  invalid_reason: string | null;
  type: string | null;
  /** 一句话标题（材料标题 / 行动标题 / 判断首句） */
  title: string;
  /** 正文摘录（有界，≤300 字符） */
  excerpt: string;
  /**
   * 出处：知识单元的原文出处条数、来源文档数，以及**原文摘录**。
   *
   * 只给条数和 ID 是不够的——用户点开「出处」是想看见当时依据的那段话，
   * 而不是「这里有一个对象」。摘录从 `source_locations[].excerpt` 读，
   * 有界（≤3 条、每条 ≤200 字符）：这是「能打开实际记录」的最小充分信息。
   */
  provenance: { source_document_ids: string[]; location_count: number; excerpts: string[] };
  /** 反证（只有带 gap_reason 的复盘才有；值是知行差距分类 id） */
  counter_evidence: string | null;
  /** 修订自哪一版判断（只有 insight 才有） */
  revises: string | null;
  /**
   * 这条判断依据了枝条上的哪些引用（只有 insight 才有）。
   *
   * 这是「保存后能从修订判断直接追到所选依据」的载体：判断落盘时把
   * `supporting_evidence_ids` 冻结在 insight 上，回看时按它把依据指回原位，
   * 不必靠时间戳猜「当时看了哪几条」。
   *
   * **包含已失效的历史依据**：擦除闭包把 `insight.supporting_evidence_ids`
   * 也按 `uuid-array` 语义摘成员（`erasure-closure.ts` 第 436 行），所以只看
   * 当前字段会得到「判断当初只依据了一条」。真正的冻结值要从 insight 自己的
   * 事件历史里取（调用方传 `everSupportIdsFor`），再与当前值取并集。
   */
  supports: string[];
  /**
   * 依据逐条的当前状态（与 `supports` 同序、同长度）。
   *
   * 为什么要单独给：列表里要同时显示「一条失效依据 + 一条有效依据」——
   * 失效项只说明原因（正文不可读），有效项仍可打开。只有 ID 列表时界面
   * 分不出哪条还能点，用户会以为「依据」这个词已经不准确了。
   */
  supports_detail: QuestionBranchSupportRef[];
  created_at: string | null;
}

/** 一条依据在回看视图里的状态（判断的 `supports` 逐条展开）。 */
export interface QuestionBranchSupportRef {
  ref_id: string;
  state: QuestionBranchState;
  invalid_reason: string | null;
  role: QuestionBranchRole;
  title: string;
}

export interface QuestionBranchView {
  question_id: string;
  question_content: string;
  question_status: string;
  entries: QuestionBranchEntry[];
  /** 这条枝条上「有出处的材料」条数（验收点：两次验证前应有两份） */
  material_count: number;
  /** 仍然有效的材料条数（撤销其中一条证据后应变为 1，而不是 0） */
  live_material_count: number;
  /** 按角色计数，便于界面与断言直接读 */
  counts: Record<QuestionBranchRole, number>;
  /** 有失效引用时为 true（界面据此明确标示，而不是静默隐藏） */
  has_invalid: boolean;
}

function excerptOf(o: Record<string, unknown>, max = 300): string {
  const raw = typeof o.content === 'string' ? o.content : typeof o.title === 'string' ? o.title : '';
  const s = raw.trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function titleOf(o: Record<string, unknown>): string {
  if (typeof o.title === 'string' && o.title.trim()) return o.title.trim();
  if (typeof o.filename === 'string' && o.filename.trim()) return o.filename.trim();
  const s = typeof o.content === 'string' ? o.content.trim() : '';
  const firstLine = s.split('\n')[0] ?? '';
  return firstLine.length > 60 ? firstLine.slice(0, 60) + '…' : firstLine;
}

/**
 * 一条引用属于什么角色、是否仍然有效。
 *
 * 抽出来给列表（`buildQuestionBranch`）和详情（`buildQuestionBranchEntryDetail`）
 * 共用：两处各写一遍迟早会漂移，用户就会看到「枝条说这条还有效，点开说打不开」。
 */
function classifyRef(
  o: Record<string, unknown>,
  resolveById: (id: string) => unknown,
): { role: QuestionBranchRole; invalidReason: string | null; counter: string | null } {
  const type = String(o.type ?? '');
  const statusOk = String(o.status ?? '') === 'active';
  let role: QuestionBranchRole = 'note';
  let invalidReason: string | null = null;
  let counter: string | null = null;
  if (type === 'document' || type === 'knowledge_unit') {
    role = 'material';
    if (!statusOk) invalidReason = 'ERR_QUESTION_BRANCH_REF_MISSING';
    if (type === 'knowledge_unit' && String(o.knowledge_status ?? '') !== 'confirmed') {
      invalidReason = 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE';
    }
    if (type === 'knowledge_unit') {
      const locs = Array.isArray(o.source_locations) ? o.source_locations : [];
      const docs = Array.isArray(o.source_document_ids) ? o.source_document_ids : [];
      // 出处是两件事：原文位置（source_locations）和来源文档（source_document_ids）。
      // 撤销来源时擦除闭包按 `uuid-array` 语义只摘成员、不补写 updated 事件，
      // 所以「摘完变空」就是这条知识失去出处的唯一证据——两处都要看。
      if (locs.length === 0 || docs.length === 0) invalidReason = 'ERR_KNOWLEDGE_SOURCE_MISSING';
    }
  } else if (type === 'action') {
    role = 'verification';
    if (!statusOk) invalidReason = 'ERR_QUESTION_BRANCH_REF_MISSING';
  } else if (type === 'reflection') {
    const isResult =
      String(o.reflection_kind ?? '') === 'completion-note' ||
      String(o.reflection_source ?? '') === 'brief';
    const gap = typeof o.gap_reason === 'string' ? o.gap_reason.trim() : '';
    role = isResult ? 'result' : gap ? 'counter' : 'note';
    if (gap) counter = gap;
    if (!statusOk) invalidReason = 'ERR_QUESTION_BRANCH_REF_MISSING';
    // 复盘挂在行动上：行动失效时复盘也读不到（它不属于这条枝条了）
    const owner = typeof o.action_ref_id === 'string' ? o.action_ref_id : '';
    if (!invalidReason && owner) {
      const ownerObj = resolveById(owner);
      const ownerRec = ownerObj && typeof ownerObj === 'object' ? (ownerObj as Record<string, unknown>) : null;
      if (!ownerRec || String(ownerRec.status ?? '') !== 'active') {
        invalidReason = 'ERR_QUESTION_BRANCH_OWNER_INVALID';
      }
    }
  } else if (type === 'insight') {
    role = 'judgment';
    if (!statusOk) invalidReason = 'ERR_QUESTION_BRANCH_REF_MISSING';
  }
  return { role, invalidReason, counter };
}

/**
 * 从权威对象推出回看视图。
 *
 * 关键判定（都是这一片要证明的事）：
 * - **顺序**只认 `answer_ref_ids` 的位置，不按 `created_at` 重排——用户记回的先后
 *   才是「原先怎么想 → 两次验证 → 现在怎么看」的真相，时钟可能相同或倒序；
 * - **失效**只按引用对象当前是否还能解析判定：对象不存在 / status 不是 active /
 *   知识单元未确认，都记 `invalid` 并给出稳定原因，**不静默丢弃**（丢掉了用户就看
 *   不出「这里原本有一条证据被撤销了」）；
 * - 结果与反证都从 reflection 自己的字段读，不读 Action 的展示字段。
 *
 * **为什么需要 `everRefIds`（第三个参数）**：
 * 撤销/擦除走的是 `erasure-closure.ts` 的 `uuid-array` 语义——把被擦对象**按成员
 * 从 `answer_ref_ids` 里摘掉**，而且**不给问题补写 updated 事件**（这条已在 P13 上
 * 踩过：摘除不产生幸存对象的事件）。所以擦完之后，当前字段里根本看不出「这里原本
 * 有一条证据」。唯一还能证明「曾经记过」的是问题自己的事件历史（created 快照 /
 * updated 的 before-after 里的 `answer_ref_ids`）。
 *
 * 调用方把历史并集按首次出现顺序传进来，本函数用它做**顺序基准**：仍在当前
 * `answer_ref_ids` 里的照常判活；只存在于历史里的，保留在原位并标
 * `ERR_QUESTION_BRANCH_REF_REMOVED`（「这条证据已被撤销」）——用户看到的是
 * 「这里原本有一条，被撤销了」，而不是凭空少一行。
 */
export function buildQuestionBranch(
  question: unknown,
  resolveById: (id: string) => unknown,
  everRefIds?: readonly string[],
  everSupportIdsFor?: (insightId: string) => readonly string[],
): QuestionBranchView {
  const q = asQuestion(question);
  const current = Array.isArray(q.answer_ref_ids) ? (q.answer_ref_ids as string[]).map(String) : [];
  const currentSet = new Set(current);
  // 顺序基准：历史并集（若给了）在前，当前尚未出现在历史里的追加在后。
  // 只在历史里出现的条目位置来自「它第一次被记进枝条的位置」，不会跑到末尾。
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const id of everRefIds ?? []) {
    const key = String(id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    refs.push(key);
  }
  for (const id of current) {
    if (seen.has(id)) continue;
    seen.add(id);
    refs.push(id);
  }
  const counts: Record<QuestionBranchRole, number> = {
    material: 0,
    verification: 0,
    result: 0,
    counter: 0,
    judgment: 0,
    note: 0,
  };
  const entries: QuestionBranchEntry[] = [];
  let materialCount = 0;
  let liveMaterialCount = 0;

  refs.forEach((refId, position) => {
    const stillListed = currentSet.has(refId);
    const raw = resolveById(refId);
    const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!o) {
      // 两种「读不到」要分开报，用户下一步完全不同：
      // - 仍在 answer_ref_ids 里却解析不到 → 对象被归档/失效（REF_MISSING）
      // - 已不在 answer_ref_ids 里 → 被撤销/擦除时摘掉了成员（REF_REMOVED，
      //   「这条证据已被撤销」）；这一类只有靠 everRefIds 才能看见
      const reason = stillListed ? 'ERR_QUESTION_BRANCH_REF_MISSING' : 'ERR_QUESTION_BRANCH_REF_REMOVED';
      entries.push({
        ref_id: refId,
        position,
        role: 'note',
        state: 'invalid',
        invalid_reason: reason,
        type: null,
        title: '',
        excerpt: '',
        provenance: { source_document_ids: [], location_count: 0, excerpts: [] },
        counter_evidence: null,
        revises: null,
        supports: [],
        supports_detail: [],
        created_at: null,
      });
      return;
    }
    const type = String(o.type ?? '');
    const { role, invalidReason, counter } = classifyRef(o, resolveById);
    if (type === 'document' || type === 'knowledge_unit') {
      materialCount += 1;
      if (!invalidReason) liveMaterialCount += 1;
    }
    counts[role] += 1;
    const docs = Array.isArray(o.source_document_ids) ? (o.source_document_ids as string[]).map(String) : [];
    const locs = Array.isArray(o.source_locations) ? o.source_locations : [];
    // 原文摘录：只取有 excerpt 的前 3 条（每条 ≤200 字符）。
    // 用户点开「出处」是想看见当时依据的那段话，不是「这里有一个对象 ID」。
    // 枝条是索引，正文仍留在原稿里——这里只放能认出这段的最小摘录。
    const excerpts: string[] = [];
    for (const loc of locs) {
      if (excerpts.length >= 3) break;
      const rec = loc && typeof loc === 'object' ? (loc as Record<string, unknown>) : null;
      const raw = rec && typeof rec.excerpt === 'string' ? rec.excerpt.trim() : '';
      if (!raw) continue;
      excerpts.push(raw.length > 200 ? raw.slice(0, 200) + '…' : raw);
    }
    // 判断依据：insight 落盘时冻结的 supporting_evidence_ids，**原样返回不过滤**。
    // 依据是历史事实——「这条判断当时依据了什么」不会因为后来某条被擦除而改变。
    // 若在这里按 refs 过滤，用户会看到一条判断的依据凭空少了一项，反而看不出
    // 「我当初依据的那条已经被撤销了」。失效与否由那条引用自己的 state 表达。
    //
    // 但只有当前字段还不够：擦除闭包把 `insight.supporting_evidence_ids` 也按
    // `uuid-array` 语义摘成员，摘完当前字段就只剩没被擦的那几条。所以这里先放
    // 当前值，循环结束后再与事件历史里的冻结值取并集（见下方 supports 补全）。
    const supports = type === 'insight' && Array.isArray(o.supporting_evidence_ids)
      ? (o.supporting_evidence_ids as unknown[]).map(String)
      : [];
    entries.push({
      ref_id: refId,
      position,
      role,
      state: invalidReason ? 'invalid' : 'live',
      invalid_reason: invalidReason,
      type,
      title: titleOf(o),
      excerpt: excerptOf(o),
      provenance: { source_document_ids: docs, location_count: locs.length, excerpts },
      counter_evidence: counter,
      revises: typeof o.previous_version_id === 'string' ? o.previous_version_id : null,
      supports,
      supports_detail: [],
      created_at: typeof o.created_at === 'string' ? o.created_at : null,
    });
  });

  // 判断依据补全：当前值 ∪ 事件历史冻结值，并逐条给出状态。
  //
  // 两件事必须一起做，否则界面拿到的仍是「只剩一条」：
  // - **并集**：擦除摘掉的是 insight 自己字段里的成员，历史里的快照还在；
  //   不并回来，用户就会以为当初只依据了一条。
  // - **逐条状态**：失效项只说明原因（正文不可读），有效项仍可打开。只给
  //   ID 列表时界面分不出哪条还能点。
  const entryByRef = new Map<string, QuestionBranchEntry>();
  for (const e of entries) {
    if (!entryByRef.has(e.ref_id)) entryByRef.set(e.ref_id, e);
  }
  for (const entry of entries) {
    if (entry.role !== 'judgment') continue;
    const currentSupports = entry.supports;
    const historical = typeof everSupportIdsFor === 'function'
      ? (everSupportIdsFor(entry.ref_id) ?? []).map(String)
      : [];
    const merged: string[] = [];
    const seenSupport = new Set<string>();
    for (const id of [...currentSupports, ...historical]) {
      if (!id || seenSupport.has(id)) continue;
      seenSupport.add(id);
      merged.push(id);
    }
    entry.supports = merged;
    entry.supports_detail = merged.map((refId) => {
      const hit = entryByRef.get(refId);
      if (!hit) {
        // 枝条上从来没有过这条引用：既不在当前集合，也不在历史并集里。
        // 不静默丢——保留占位并说明，否则「依据」条数会对不上。
        return {
          ref_id: refId,
          state: 'invalid' as QuestionBranchState,
          invalid_reason: 'ERR_QUESTION_BRANCH_REF_REMOVED',
          role: 'note' as QuestionBranchRole,
          title: '',
        };
      }
      return {
        ref_id: refId,
        state: hit.state,
        invalid_reason: hit.invalid_reason,
        role: hit.role,
        title: hit.title,
      };
    });
  }

  return {
    question_id: String(q.id),
    question_content: String(q.content ?? ''),
    question_status: String(q.question_status ?? 'open'),
    entries,
    material_count: materialCount,
    live_material_count: liveMaterialCount,
    counts,
    has_invalid: entries.some((e) => e.state === 'invalid'),
  };
}

/* ------------------------------------------------------------------ */
/* 打开出处：把一条记录实际读出来                                      */
/* ------------------------------------------------------------------ */

/**
 * 出处详情：用户点「打开」时看到的东西。
 *
 * 为什么不在枝条视图里塞全文：枝条是**索引**（顺序 + 角色 + 失效），
 * 正文属于「打开某一条」的动作。两者分开，冷重启后枝条可以便宜地重读，
 * 而打开一条记录才付出读正文的代价。
 */
export interface QuestionBranchEntryDetail {
  ref_id: string;
  type: string;
  /** 打开后标题栏显示什么（原稿文件名 / 行动标题 / 判断首句） */
  title: string;
  /** 正文（有界 ≤4000）：原稿正文 / 知识内容 / 行动描述 / 复盘内容 / 判断正文 */
  body: string;
  /**
   * 打开方式：
   * - `document` 原稿（正文 + 文件名）
   * - `knowledge` 知识（内容 + 原文出处摘录 + 来源文档）
   * - `action` 行动（标题 + 状态 + 完成时间；复盘可另开）
   * - `reflection` 复盘（内容 + 反证分类 + 下一步；挂在哪条行动上）
   * - `judgment` 判断（正文 + 依据了哪些引用 + 修订自哪版）
   * - `unavailable` 打不开（对象已不可用，给出原因）
   */
  open_kind: 'document' | 'knowledge' | 'action' | 'reflection' | 'judgment' | 'unavailable';
  /** 打不开时的稳定原因码（与枝条条目同一套码） */
  unavailable_reason: string | null;
  /** 原文出处摘录（知识才有；每条 ≤200，最多 5 条） */
  source_excerpts: string[];
  /** 来源文档 ID（知识才有） */
  source_document_ids: string[];
  /** 复盘所属行动（reflection 才有，便于「回到行动」） */
  owner_action_id: string | null;
  /** 反证分类 id（reflection 且有 gap_reason 才有） */
  gap_reason: string | null;
  /** 下一步分类 id */
  next_resolution: string | null;
  /** 判断依据了哪些引用（judgment 才有） */
  supports: string[];
  /**
   * 依据逐条的当前状态（与 `supports` 同序同长度；judgment 才有）。
   *
   * 详情必须和列表给出同一份依据清单——用户在列表里看到「一条失效 + 一条有效」，
   * 点进详情却只剩一条，就会以为详情是另一条判断。失效项在这里只说明原因，
   * 正文与摘录不读出来。
   */
  supports_detail: QuestionBranchSupportRef[];
  /** 修订自哪一版（judgment 才有） */
  revises: string | null;
  created_at: string | null;
  updated_at: string | null;
}

const DETAIL_BODY_MAX = 4000;
const DETAIL_EXCERPT_MAX = 5;

function bounded(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * 读出一条枝条条目的实际记录。
 *
 * 与 `buildQuestionBranch` 共用同一套失效判据（否则会出现「枝条说 live、点开说打不开」
 * 这种自相矛盾的界面）。**失效不等于不可读**：对象还在但状态变了，照样把能读的部分
 * 读出来，只是 `open_kind='unavailable'` + 原因，让用户看见「这条是什么、为什么不能用了」。
 */
export function buildQuestionBranchEntryDetail(
  refId: string,
  resolveById: (id: string) => unknown,
  everSupportIdsFor?: (insightId: string) => readonly string[],
): QuestionBranchEntryDetail {
  const raw = resolveById(refId);
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const empty: QuestionBranchEntryDetail = {
    ref_id: refId,
    type: '',
    title: '',
    body: '',
    open_kind: 'unavailable',
    unavailable_reason: 'ERR_QUESTION_BRANCH_REF_REMOVED',
    source_excerpts: [],
    source_document_ids: [],
    owner_action_id: null,
    gap_reason: null,
    next_resolution: null,
    supports: [],
    supports_detail: [],
    revises: null,
    created_at: null,
    updated_at: null,
  };
  if (!o) return empty;

  const type = String(o.type ?? '');
  const statusOk = String(o.status ?? '') === 'active';
  const created = typeof o.created_at === 'string' ? o.created_at : null;
  const updated = typeof o.updated_at === 'string' ? o.updated_at : null;
  const docs = Array.isArray(o.source_document_ids) ? (o.source_document_ids as unknown[]).map(String) : [];
  const locs = Array.isArray(o.source_locations) ? o.source_locations : [];
  const excerpts: string[] = [];
  for (const loc of locs) {
    if (excerpts.length >= DETAIL_EXCERPT_MAX) break;
    const rec = loc && typeof loc === 'object' ? (loc as Record<string, unknown>) : null;
    const ex = rec && typeof rec.excerpt === 'string' ? rec.excerpt.trim() : '';
    if (ex) excerpts.push(ex.length > 200 ? ex.slice(0, 200) + '…' : ex);
  }
  const base = {
    ref_id: refId,
    type,
    title: titleOf(o),
    source_excerpts: excerpts,
    source_document_ids: docs,
    created_at: created,
    updated_at: updated,
  };

  if (type === 'document') {
    const body = typeof o.content === 'string' ? o.content : '';
    return {
      ...base,
      body: bounded(body.trim(), DETAIL_BODY_MAX),
      open_kind: statusOk ? 'document' : 'unavailable',
      unavailable_reason: statusOk ? null : 'ERR_QUESTION_BRANCH_REF_MISSING',
      owner_action_id: null,
      gap_reason: null,
      next_resolution: null,
      supports: [],
      supports_detail: [],
      revises: null,
    };
  }
  if (type === 'knowledge_unit') {
    let reason: string | null = null;
    if (!statusOk) reason = 'ERR_QUESTION_BRANCH_REF_MISSING';
    else if (String(o.knowledge_status ?? '') !== 'confirmed') reason = 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE';
    else if (excerpts.length === 0 || docs.length === 0) reason = 'ERR_KNOWLEDGE_SOURCE_MISSING';
    return {
      ...base,
      body: bounded(typeof o.content === 'string' ? o.content.trim() : '', DETAIL_BODY_MAX),
      open_kind: reason ? 'unavailable' : 'knowledge',
      unavailable_reason: reason,
      owner_action_id: null,
      gap_reason: null,
      next_resolution: null,
      supports: [],
      supports_detail: [],
      revises: null,
    };
  }
  if (type === 'action') {
    const desc = typeof o.description === 'string' ? o.description.trim() : '';
    const note = typeof o.result_note === 'string' ? o.result_note.trim() : '';
    return {
      ...base,
      body: bounded([desc, note].filter(Boolean).join('\n\n'), DETAIL_BODY_MAX),
      open_kind: statusOk ? 'action' : 'unavailable',
      unavailable_reason: statusOk ? null : 'ERR_QUESTION_BRANCH_REF_MISSING',
      owner_action_id: null,
      gap_reason: null,
      next_resolution: null,
      supports: [],
      supports_detail: [],
      revises: null,
    };
  }
  if (type === 'reflection') {
    const owner = typeof o.action_ref_id === 'string' ? o.action_ref_id : null;
    let reason: string | null = null;
    if (!statusOk) reason = 'ERR_QUESTION_BRANCH_REF_MISSING';
    else if (owner) {
      const ownerObj = resolveById(owner);
      const ownerRec = ownerObj && typeof ownerObj === 'object' ? (ownerObj as Record<string, unknown>) : null;
      if (!ownerRec || String(ownerRec.status ?? '') !== 'active') reason = 'ERR_QUESTION_BRANCH_OWNER_INVALID';
    }
    const gap = typeof o.gap_reason === 'string' && o.gap_reason.trim() ? o.gap_reason.trim() : null;
    return {
      ...base,
      body: bounded(typeof o.content === 'string' ? o.content.trim() : '', DETAIL_BODY_MAX),
      open_kind: reason ? 'unavailable' : 'reflection',
      unavailable_reason: reason,
      owner_action_id: owner,
      gap_reason: gap,
      next_resolution: typeof o.next_resolution === 'string' && o.next_resolution.trim() ? o.next_resolution.trim() : null,
      supports: [],
      supports_detail: [],
      revises: null,
    };
  }
  if (type === 'insight') {
    // 详情与列表必须给同一份依据清单：当前字段 ∪ 事件历史冻结值。
    // 擦除闭包把 `supporting_evidence_ids` 按 `uuid-array` 摘成员，只看当前字段
    // 会让详情比列表少一条，用户会以为点错了记录。
    const currentSupports = Array.isArray(o.supporting_evidence_ids)
      ? (o.supporting_evidence_ids as unknown[]).map(String)
      : [];
    const historical = typeof everSupportIdsFor === 'function'
      ? (everSupportIdsFor(refId) ?? []).map(String)
      : [];
    const merged: string[] = [];
    const seenSupport = new Set<string>();
    for (const id of [...currentSupports, ...historical]) {
      if (!id || seenSupport.has(id)) continue;
      seenSupport.add(id);
      merged.push(id);
    }
    const supportsDetail: QuestionBranchSupportRef[] = merged.map((id) => {
      const hitRaw = resolveById(id);
      const hit = hitRaw && typeof hitRaw === 'object' ? (hitRaw as Record<string, unknown>) : null;
      if (!hit) {
        // 读不到就是读不到：失效项只说明原因，正文与摘录不读出来。
        return {
          ref_id: id,
          state: 'invalid' as QuestionBranchState,
          invalid_reason: 'ERR_QUESTION_BRANCH_REF_REMOVED',
          role: 'note' as QuestionBranchRole,
          title: '',
        };
      }
      const cls = classifyRef(hit, resolveById);
      return {
        ref_id: id,
        state: (cls.invalidReason ? 'invalid' : 'live') as QuestionBranchState,
        invalid_reason: cls.invalidReason,
        role: cls.role,
        title: titleOf(hit),
      };
    });
    return {
      ...base,
      body: bounded(typeof o.content === 'string' ? o.content.trim() : '', DETAIL_BODY_MAX),
      open_kind: statusOk ? 'judgment' : 'unavailable',
      unavailable_reason: statusOk ? null : 'ERR_QUESTION_BRANCH_REF_MISSING',
      owner_action_id: null,
      gap_reason: null,
      next_resolution: null,
      supports: merged,
      supports_detail: supportsDetail,
      revises: typeof o.previous_version_id === 'string' ? o.previous_version_id : null,
    };
  }
  return {
    ...base,
    body: bounded(typeof o.content === 'string' ? o.content.trim() : '', DETAIL_BODY_MAX),
    open_kind: statusOk ? 'judgment' : 'unavailable',
    unavailable_reason: statusOk ? null : 'ERR_QUESTION_BRANCH_REF_MISSING',
    owner_action_id: null,
    gap_reason: null,
    next_resolution: null,
    supports: [],
    supports_detail: [],
    revises: null,
  };
}
