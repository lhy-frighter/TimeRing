/**
 * P5：能力证据集（Capability Evidence Set）——纯 Schema / 活体判定 / Markdown 渲染。
 *
 * 契约：docs/CAPABILITY-EVIDENCE-CONTRACT.md（v1）。
 * - 证据集是**用户自己的判断**（能力缺口 + 适用情境），不是内核事实：不进 kernel 十二类
 *   正式对象、不进领域事件账本，独立文件 `growth-data/capability-evidence.json`。
 * - 条目只持 `practice_id`（K4 知识实践）——**不允许直接挂 action_id**，否则会绕开
 *   `assertKnowledgePracticeProvenance` 的三件套校验（已确认知识 + 已完成行动 + 属于该
 *   行动的复盘），出现「没验证过的行动也进证据集」。
 * - 不复制任何正文：知识内容、实践结论、行动标题、复盘正文一律按活体引用在渲染时取。
 * - 失效条目不删、留在原位只显示原因；不进导出、不进召回。
 * - 本模块只做纯构造 / 校验 / 判定 / 渲染，不做任何 IO；时间与 ID 由主进程（可信侧）注入。
 */
import { z } from 'zod';

const isoSchema = z.string().datetime();
const uuidSchema = z.string().uuid();

/* ------------------------------- 常量 ------------------------------- */

/** 证据集条数上限（一个档案 50 套）。 */
export const CAPABILITY_EVIDENCE_SET_MAX = 50;
/** 单套条目上限。 */
export const CAPABILITY_EVIDENCE_ITEM_MAX = 100;
/** 记录内 change_log 上限。 */
export const CAPABILITY_EVIDENCE_CHANGE_LOG_MAX = 200;
/** 能力缺口 / 适用情境长度上限。 */
export const CAPABILITY_EVIDENCE_GAP_MAX = 1000;
export const CAPABILITY_EVIDENCE_CONTEXT_MAX = 2000;
export const CAPABILITY_EVIDENCE_SUMMARY_MAX = 2000;
export const CAPABILITY_EVIDENCE_TITLE_MAX = 200;
/** 导出时复盘摘录上限（只取前若干字，不搬全文）。 */
export const CAPABILITY_EVIDENCE_EXCERPT_MAX = 120;

/** 变更意图（写进集合内 change_log）。 */
export const CAPABILITY_EVIDENCE_INTENTS = [
  'create',
  'update_set',
  'add_item',
  'edit_item',
  'remove_item',
  'set_selection',
  'export',
  // 系统侧：来源被擦除时摘引用（不是用户动作）
  'detach_source',
] as const;
export type CapabilityEvidenceIntent = (typeof CAPABILITY_EVIDENCE_INTENTS)[number];

/** 稳定码。 */
export const CAPABILITY_EVIDENCE_ERROR_CODES = [
  'ERR_EVIDENCE_SET_NOT_FOUND',
  'ERR_EVIDENCE_GOAL_UNAVAILABLE',
  'ERR_EVIDENCE_PRACTICE_UNAVAILABLE',
  'ERR_EVIDENCE_PRACTICE_DUPLICATE',
  'ERR_EVIDENCE_SET_LIMIT',
  'ERR_EVIDENCE_ITEM_LIMIT',
  'ERR_EVIDENCE_REVISION_CONFLICT',
  'ERR_EVIDENCE_EXPORT_EMPTY',
  'ERR_EVIDENCE_EXPORT_FAILED',
  'ERR_PRACTICE_UNAVAILABLE',
  'ERR_PRACTICE_UNIT_UNAVAILABLE',
  'ERR_PRACTICE_ACTION_UNAVAILABLE',
  'ERR_PRACTICE_REFLECTION_UNAVAILABLE',
] as const;
export type CapabilityEvidenceErrorCode = (typeof CAPABILITY_EVIDENCE_ERROR_CODES)[number];

/** 失效原因（四个，与 K4 校验一一对应，便于用户知道该去修哪一环）。 */
export const EVIDENCE_INVALID_REASONS = [
  'ERR_PRACTICE_UNAVAILABLE',
  'ERR_PRACTICE_UNIT_UNAVAILABLE',
  'ERR_PRACTICE_ACTION_UNAVAILABLE',
  'ERR_PRACTICE_REFLECTION_UNAVAILABLE',
] as const;
export type EvidenceInvalidReason = (typeof EVIDENCE_INVALID_REASONS)[number];

/** 失效原因的人读文案（界面与导出共用同一份，避免两处漂移）。 */
export const EVIDENCE_INVALID_LABEL: Record<EvidenceInvalidReason, string> = {
  ERR_PRACTICE_UNAVAILABLE: '实践记录已不在当前档案',
  ERR_PRACTICE_UNIT_UNAVAILABLE: '对应的知识已不可用',
  ERR_PRACTICE_ACTION_UNAVAILABLE: '对应的行动已不可用',
  ERR_PRACTICE_REFLECTION_UNAVAILABLE: '对应的复盘已不可用',
};

/* ------------------------------- 错误 ------------------------------- */

export class CapabilityEvidenceError extends Error {
  code: CapabilityEvidenceErrorCode | string;
  constructor(code: CapabilityEvidenceErrorCode | string, message: string) {
    super(message);
    this.name = 'CapabilityEvidenceError';
    this.code = code;
  }
}

function fail(code: CapabilityEvidenceErrorCode, message: string): never {
  throw new CapabilityEvidenceError(code, message);
}

/* ------------------------------- Schema ------------------------------- */

/** 集合内审计条目。 */
export const CapabilityEvidenceChangeLogEntrySchema = z
  .object({
    seq: z.number().int().min(1),
    at: isoSchema,
    actor: z.enum(['user', 'system']),
    intent: z.enum(CAPABILITY_EVIDENCE_INTENTS),
    fields: z.array(z.string().trim().min(1).max(64)).max(32),
    detail: z.string().max(500),
  })
  .strict();
export type CapabilityEvidenceChangeLogEntry = z.infer<typeof CapabilityEvidenceChangeLogEntrySchema>;

/**
 * 单条证据：只持 practice 引用 + 用户自己的判断。
 *
 * `practice_id` 可空：擦除来源行动时，`knowledge_practice` 会被级联清理，
 * 这一条证据的引用随之摘除（与 `knowledge_collection.member_unit_ids` 同一语义）。
 * 集合本身**不因某一条来源被擦而消失**——它还是用户对同一目标的判断，
 * 只是其中一条变成了「来源已不可用，只剩原因」。
 */
export const CapabilityEvidenceItemSchema = z
  .object({
    item_id: uuidSchema,
    practice_id: uuidSchema.nullable(),
    capability_gap: z.string().max(CAPABILITY_EVIDENCE_GAP_MAX),
    applicable_context: z.string().max(CAPABILITY_EVIDENCE_CONTEXT_MAX),
    /** 默认 false：只有用户显式选中才进导出与召回。 */
    selected: z.boolean(),
    added_at: isoSchema,
    edited_at: isoSchema.nullable(),
    order: z.number().int().min(0),
  })
  .strict();
export type CapabilityEvidenceItem = z.infer<typeof CapabilityEvidenceItemSchema>;

/** 一套证据集（一个长期目标一套）。 */
export const CapabilityEvidenceSetSchema = z
  .object({
    set_id: uuidSchema,
    goal_id: uuidSchema,
    title: z.string().min(1).max(CAPABILITY_EVIDENCE_TITLE_MAX),
    summary: z.string().max(CAPABILITY_EVIDENCE_SUMMARY_MAX),
    items: z.array(CapabilityEvidenceItemSchema).max(CAPABILITY_EVIDENCE_ITEM_MAX),
    created_at: isoSchema,
    updated_at: isoSchema,
    revision: z.number().int().min(1),
    change_log: z.array(CapabilityEvidenceChangeLogEntrySchema).max(CAPABILITY_EVIDENCE_CHANGE_LOG_MAX),
  })
  .strict();
export type CapabilityEvidenceSet = z.infer<typeof CapabilityEvidenceSetSchema>;

/** 存储信封：唯一合法顶层形状。 */
export const CapabilityEvidenceStoreFileEnvelopeSchema = z
  .object({
    schema_version: z.literal(1),
    sets: z.array(CapabilityEvidenceSetSchema).max(CAPABILITY_EVIDENCE_SET_MAX),
  })
  .strict();
export type CapabilityEvidenceStoreFileEnvelope = z.infer<
  typeof CapabilityEvidenceStoreFileEnvelopeSchema
>;

/* ----------------------------- 纯构造 ----------------------------- */

function nextChangeLog(
  log: CapabilityEvidenceChangeLogEntry[],
  entry: Omit<CapabilityEvidenceChangeLogEntry, 'seq'>,
): CapabilityEvidenceChangeLogEntry[] {
  const seq = log.length === 0 ? 1 : log[log.length - 1].seq + 1;
  const next = [...log, { ...entry, seq }];
  return next.length > CAPABILITY_EVIDENCE_CHANGE_LOG_MAX
    ? next.slice(next.length - CAPABILITY_EVIDENCE_CHANGE_LOG_MAX)
    : next;
}

/** 新建一套空证据集（`set_id` 由主进程按 goal_id 派生，保证一个目标一套）。 */
export function buildEvidenceSet(input: {
  set_id: string;
  goal_id: string;
  title: string;
  summary?: string;
  now: string;
}): CapabilityEvidenceSet {
  return {
    set_id: input.set_id,
    goal_id: input.goal_id,
    title: input.title,
    summary: input.summary ?? '',
    items: [],
    created_at: input.now,
    updated_at: input.now,
    revision: 1,
    change_log: [
      {
        seq: 1,
        at: input.now,
        actor: 'user',
        intent: 'create',
        fields: ['goal_id', 'title'],
        detail: '新建证据集',
      },
    ],
  };
}

/**
 * 保存集合标题 / 说明。
 * - `base_revision` 必须与当前一致，否则 `ERR_EVIDENCE_REVISION_CONFLICT`（后写者失败，前写者结果保留）。
 * - 空标题 → 回退到原标题（不静默写成空串）。
 */
export function applyEvidenceSetEdit(
  set: CapabilityEvidenceSet,
  input: { base_revision: number; title?: string; summary?: string; now: string },
): CapabilityEvidenceSet {
  if (input.base_revision !== set.revision) {
    fail('ERR_EVIDENCE_REVISION_CONFLICT', '这套证据集已被更新，请重新载入后再保存');
  }
  const fields: string[] = [];
  const title = typeof input.title === 'string' && input.title.trim().length > 0
    ? input.title.trim().slice(0, CAPABILITY_EVIDENCE_TITLE_MAX)
    : set.title;
  if (title !== set.title) fields.push('title');
  const summary = typeof input.summary === 'string'
    ? input.summary.slice(0, CAPABILITY_EVIDENCE_SUMMARY_MAX)
    : set.summary;
  if (summary !== set.summary) fields.push('summary');
  return {
    ...set,
    title,
    summary,
    updated_at: input.now,
    revision: set.revision + 1,
    change_log: nextChangeLog(set.change_log, {
      at: input.now,
      actor: 'user',
      intent: 'update_set',
      fields: fields.length > 0 ? fields : ['title'],
      detail: '保存证据集标题与说明',
    }),
  };
}

/** 加入一条实践证据。同一实践重复加入 → `ERR_EVIDENCE_PRACTICE_DUPLICATE`。 */
export function applyEvidenceItemAdd(
  set: CapabilityEvidenceSet,
  input: {
    item_id: string;
    practice_id: string;
    capability_gap?: string;
    applicable_context?: string;
    now: string;
  },
): CapabilityEvidenceSet {
  if (set.items.length >= CAPABILITY_EVIDENCE_ITEM_MAX) {
    fail('ERR_EVIDENCE_ITEM_LIMIT', `一套证据集最多 ${CAPABILITY_EVIDENCE_ITEM_MAX} 条`);
  }
  if (set.items.some((it) => it.practice_id === input.practice_id)) {
    fail('ERR_EVIDENCE_PRACTICE_DUPLICATE', '这条实践已经在这套证据集里了');
  }
  const order = set.items.reduce((max, it) => Math.max(max, it.order), -1) + 1;
  const item: CapabilityEvidenceItem = {
    item_id: input.item_id,
    practice_id: input.practice_id,
    capability_gap: (input.capability_gap ?? '').slice(0, CAPABILITY_EVIDENCE_GAP_MAX),
    applicable_context: (input.applicable_context ?? '').slice(0, CAPABILITY_EVIDENCE_CONTEXT_MAX),
    selected: false,
    added_at: input.now,
    edited_at: null,
    order,
  };
  return {
    ...set,
    items: [...set.items, item],
    updated_at: input.now,
    revision: set.revision + 1,
    change_log: nextChangeLog(set.change_log, {
      at: input.now,
      actor: 'user',
      intent: 'add_item',
      fields: ['practice_id'],
      detail: '加入一条实践证据',
    }),
  };
}

/** 编辑一条证据的缺口 / 情境（只改用户自己的判断，不碰 practice 引用）。 */
export function applyEvidenceItemEdit(
  set: CapabilityEvidenceSet,
  input: {
    item_id: string;
    capability_gap?: string;
    applicable_context?: string;
    now: string;
  },
): CapabilityEvidenceSet {
  const idx = set.items.findIndex((it) => it.item_id === input.item_id);
  if (idx < 0) fail('ERR_EVIDENCE_SET_NOT_FOUND', '这条证据不在这套证据集里');
  const current = set.items[idx];
  const fields: string[] = [];
  const gap = typeof input.capability_gap === 'string'
    ? input.capability_gap.slice(0, CAPABILITY_EVIDENCE_GAP_MAX)
    : current.capability_gap;
  if (gap !== current.capability_gap) fields.push('capability_gap');
  const ctx = typeof input.applicable_context === 'string'
    ? input.applicable_context.slice(0, CAPABILITY_EVIDENCE_CONTEXT_MAX)
    : current.applicable_context;
  if (ctx !== current.applicable_context) fields.push('applicable_context');
  if (fields.length === 0) return set;
  const items = set.items.slice();
  items[idx] = { ...current, capability_gap: gap, applicable_context: ctx, edited_at: input.now };
  return {
    ...set,
    items,
    updated_at: input.now,
    revision: set.revision + 1,
    change_log: nextChangeLog(set.change_log, {
      at: input.now,
      actor: 'user',
      intent: 'edit_item',
      fields,
      detail: '编辑一条证据的能力缺口或适用情境',
    }),
  };
}

/**
 * 擦除摘引用（P5）：把指向被擦对象的 `practice_id` 置空，条目留在原位。
 *
 * 为什么不是删条目：证据集是用户对某个长期目标的判断，一条来源被擦
 * 不等于这套判断作废——同一套里其它条证据往往仍然有效，用户还要继续用。
 * 与 `knowledge_collection.member_unit_ids` 的 unlink 是同一语义。
 * 返回新集合；没有任何条目命中时返回原对象（便于调用方判定是否写过）。
 */
export function applyEvidenceSourceRemoval(
  set: CapabilityEvidenceSet,
  input: { removed_ids: string[]; now: string },
): CapabilityEvidenceSet {
  const gone = new Set(input.removed_ids.map((v) => String(v).toLowerCase()));
  let touched = 0;
  const items = set.items.map((it) => {
    if (!it.practice_id || !gone.has(it.practice_id.toLowerCase())) return it;
    touched += 1;
    return { ...it, practice_id: null, edited_at: input.now };
  });
  if (touched === 0) return set;
  return {
    ...set,
    items,
    updated_at: input.now,
    revision: set.revision + 1,
    change_log: nextChangeLog(set.change_log, {
      at: input.now,
      actor: 'system',
      intent: 'detach_source',
      fields: ['practice_id'],
      detail: `${touched} 条证据的来源已擦除，引用已摘除（判断保留）`,
    }),
  };
}

/** 移除一条证据。 */
export function applyEvidenceItemRemove(
  set: CapabilityEvidenceSet,
  input: { item_id: string; now: string },
): CapabilityEvidenceSet {
  const items = set.items.filter((it) => it.item_id !== input.item_id);
  if (items.length === set.items.length) {
    fail('ERR_EVIDENCE_SET_NOT_FOUND', '这条证据不在这套证据集里');
  }
  return {
    ...set,
    items,
    updated_at: input.now,
    revision: set.revision + 1,
    change_log: nextChangeLog(set.change_log, {
      at: input.now,
      actor: 'user',
      intent: 'remove_item',
      fields: ['item_id'],
      detail: '移除一条证据',
    }),
  };
}

/** 设置选中状态（导出与召回的唯一切换点）。 */
export function applyEvidenceSelection(
  set: CapabilityEvidenceSet,
  input: { selected_item_ids: string[]; now: string },
): CapabilityEvidenceSet {
  const wanted = new Set(input.selected_item_ids);
  const items = set.items.map((it) => ({ ...it, selected: wanted.has(it.item_id) }));
  const changed = items.some((it, i) => it.selected !== set.items[i].selected);
  if (!changed) return set;
  return {
    ...set,
    items,
    updated_at: input.now,
    revision: set.revision + 1,
    change_log: nextChangeLog(set.change_log, {
      at: input.now,
      actor: 'user',
      intent: 'set_selection',
      fields: ['selected'],
      detail: `选中 ${items.filter((it) => it.selected).length} 条`,
    }),
  };
}

/* --------------------------- 活体判定 --------------------------- */

/** 解析后的一条证据（含活体链上的只读引用与摘录）。 */
export interface EvidenceResolution {
  item_id: string;
  /** 来源实践引用；被擦除后为 null（条目留在原位，只说原因）。 */
  practice_id: string | null;
  state: 'live' | 'invalid';
  invalid_reason: EvidenceInvalidReason | null;
  /** 知识单元正文前 60 字（无标题字段，与全仓一致）。 */
  unit_title: string;
  /** 用户自写的能力缺口（即使失效也保留——那是用户自己的判断，不是被擦除的事实）。 */
  capability_gap: string;
  practice_result: string;
  practice_status: string | null;
  applicable_context: string;
  action_title: string;
  action_completed_at: string | null;
  /** 复盘正文摘录（≤120 字）。 */
  reflection_excerpt: string;
  confirmed_at: string | null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * 解析一条证据的活体链（契约 §2）：
 * practice（active）→ unit（active + confirmed）/ action（active + done）/ reflection（active + 属于该行动）。
 * 任一环失效即整条失效；失效时不返回任何正文（只留原因），避免已擦除内容经证据集回流。
 */
export function resolveEvidenceItemState(
  item: CapabilityEvidenceItem,
  readObject: (id: string) => unknown,
): EvidenceResolution {
  const base: EvidenceResolution = {
    item_id: item.item_id,
    practice_id: item.practice_id,
    state: 'invalid',
    invalid_reason: 'ERR_PRACTICE_UNAVAILABLE',
    unit_title: '',
    capability_gap: item.capability_gap,
    practice_result: '',
    practice_status: null,
    applicable_context: item.applicable_context,
    action_title: '',
    action_completed_at: null,
    reflection_excerpt: '',
    confirmed_at: null,
  };

  const practice = asRecord(readObject(item.practice_id ?? ''));
  if (!practice || practice.type !== 'knowledge_practice' || practice.status !== 'active') {
    // 实践记录已不在：能力缺口是用户自己的判断，仍保留（它不是被擦除的事实）。
    return { ...base, capability_gap: item.capability_gap };
  }

  const unitId = str(practice.knowledge_unit_id);
  const actionId = str(practice.action_id);
  const reflectionId = str(practice.reflection_id);

  const unit = asRecord(readObject(unitId));
  if (!unit || unit.type !== 'knowledge_unit' || unit.status !== 'active'
    || unit.knowledge_status !== 'confirmed') {
    return { ...base, invalid_reason: 'ERR_PRACTICE_UNIT_UNAVAILABLE', capability_gap: item.capability_gap };
  }

  const action = asRecord(readObject(actionId));
  if (!action || action.type !== 'action' || action.status !== 'active'
    || action.action_status !== 'done') {
    return { ...base, invalid_reason: 'ERR_PRACTICE_ACTION_UNAVAILABLE', capability_gap: item.capability_gap };
  }

  const reflection = asRecord(readObject(reflectionId));
  if (!reflection || reflection.type !== 'reflection' || reflection.status !== 'active'
    || str(reflection.action_ref_id) !== actionId) {
    return { ...base, invalid_reason: 'ERR_PRACTICE_REFLECTION_UNAVAILABLE', capability_gap: item.capability_gap };
  }

  return {
    item_id: item.item_id,
    practice_id: item.practice_id,
    state: 'live',
    invalid_reason: null,
    unit_title: str(unit.content).slice(0, 60),
    capability_gap: item.capability_gap,
    practice_result: str(practice.practice_result),
    practice_status: str(practice.practice_status) || null,
    applicable_context: item.applicable_context,
    action_title: str(action.title),
    action_completed_at: str(action.completed_at) || null,
    reflection_excerpt: str(reflection.content).slice(0, CAPABILITY_EVIDENCE_EXCERPT_MAX),
    confirmed_at: str(practice.confirmed_at) || null,
  };
}

/** 解析整套证据集（保持 `order` 顺序，同 order 按 `item_id` 字典序决胜）。 */
export function resolveEvidenceSet(
  set: CapabilityEvidenceSet,
  readObject: (id: string) => unknown,
): EvidenceResolution[] {
  return set.items
    .slice()
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0))
    .map((it) => resolveEvidenceItemState(it, readObject));
}

/**
 * 挑出可导出 / 可召回的条目：`selected === true` 且活体。
 * 跳过项必须分类回报（未选中 / 失效），不能静默。
 */
export function selectEvidenceItems(
  set: CapabilityEvidenceSet,
  readObject: (id: string) => unknown,
): {
  exportable: EvidenceResolution[];
  skipped: Array<{ item_id: string; reason: 'not_selected' | EvidenceInvalidReason }>;
} {
  const resolved = resolveEvidenceSet(set, readObject);
  const selectedIds = new Set(set.items.filter((it) => it.selected).map((it) => it.item_id));
  const exportable: EvidenceResolution[] = [];
  const skipped: Array<{ item_id: string; reason: 'not_selected' | EvidenceInvalidReason }> = [];
  for (const res of resolved) {
    if (!selectedIds.has(res.item_id)) {
      skipped.push({ item_id: res.item_id, reason: 'not_selected' });
      continue;
    }
    if (res.state !== 'live' || res.invalid_reason) {
      skipped.push({ item_id: res.item_id, reason: res.invalid_reason ?? 'ERR_PRACTICE_UNAVAILABLE' });
      continue;
    }
    exportable.push(res);
  }
  return { exportable, skipped };
}

/* --------------------------- Markdown 渲染 --------------------------- */

const PRACTICE_STATUS_LABEL: Record<string, string> = {
  tried: '试过',
  contextually_effective: '在这个情境里有效',
  revised_by_evidence: '被新证据修正',
};

function oneLine(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

/**
 * 渲染导出 Markdown（纯函数，零 IO）。
 * 只接受已经过 `selectEvidenceItems` 的 `exportable` 条目——本函数不再做活体判定，
 * 以免出现「判定与渲染各写一遍」的漂移。
 */
export function buildCapabilityEvidenceMarkdown(input: {
  set: CapabilityEvidenceSet;
  goalTitle: string;
  goalAvailable: boolean;
  items: EvidenceResolution[];
  generatedAt: string;
}): string {
  const lines: string[] = [];
  lines.push(`# ${oneLine(input.set.title)}`);
  lines.push('');
  lines.push(`生成时间：${input.generatedAt}`);
  lines.push(
    input.goalAvailable
      ? `长期目标：${oneLine(input.goalTitle)}`
      : `长期目标：（目标已不可用）`,
  );
  if (input.set.summary.trim().length > 0) {
    lines.push('');
    lines.push(oneLine(input.set.summary));
  }
  lines.push('');
  input.items.forEach((item, index) => {
    lines.push(`## ${index + 1}. ${oneLine(item.unit_title) || '（知识标题已不可用）'}`);
    lines.push('');
    lines.push(`- 能力缺口：${oneLine(item.capability_gap) || '（未填写）'}`);
    lines.push(`- 适用情境：${oneLine(item.applicable_context) || '（未填写）'}`);
    lines.push(`- 实践结论：${oneLine(item.practice_result)}`);
    lines.push(
      `- 实践状态：${PRACTICE_STATUS_LABEL[item.practice_status ?? ''] ?? item.practice_status ?? '（未知）'}`,
    );
    lines.push(`- 完成时间：${item.action_completed_at ?? '（未记录）'}`);
    lines.push(`- 出处：行动「${oneLine(item.action_title) || '（行动已不可用）'}」`);
    if (item.reflection_excerpt.trim().length > 0) {
      lines.push(`  复盘摘录：${oneLine(item.reflection_excerpt)}`);
    }
    lines.push('');
  });
  lines.push('---');
  lines.push('本文件由成长合伙人在本机生成，只包含你在证据集中明确选中的条目。');
  return `${lines.join('\n')}\n`;
}
