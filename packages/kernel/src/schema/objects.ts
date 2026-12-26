/**
 * 十二类基础对象 Schema — 每类对象的特有字段。
 * 与 CommonFieldsSchema 合并构成完整对象。
 * 依据《个人成长内核规范 v0.5》第四章 + audit-v2 Schema EVOLVE（全部增量字段可选/带默认，旧数据零迁移兼容）。
 */
import { z } from 'zod';
import { CommonFieldsSchema, ObjectTypeEnum } from './common';

// ── 状态枚举 v2（去道德评价）与旧值归一化 ──────────────────────
// 旧数据中的 achieved/abandoned/broken 在读取时自动映射为新词；
// 写入一律使用新枚举（状态机同步更新）。

/** 任务/目标/问题的来源与动机质量（宪法主张 5：只记录，不评价） */
export const OriginEnum = z.enum([
  'necessary',           // 必要责任
  'external-expectation', // 外部期待
  'self-chosen',         // 自主选择
  'exploratory',         // 主动探索
  'unknown',             // 未知动机
]);
export type Origin = z.infer<typeof OriginEnum>;

const GOAL_STATUS_LEGACY: Record<string, string> = {
  achieved: 'completed',
  abandoned: 'released',
};
const COMMITMENT_STATUS_LEGACY: Record<string, string> = {
  broken: 'paused',
};

/** 归一化旧状态值（undefined 原样透传，交由 .default() 处理） */
export function normalizeGoalStatus(v: unknown): unknown {
  if (v === undefined || v === null) return v;
  return GOAL_STATUS_LEGACY[v as string] ?? v;
}
export function normalizeCommitmentStatus(v: unknown): unknown {
  if (v === undefined || v === null) return v;
  return COMMITMENT_STATUS_LEGACY[v as string] ?? v;
}

/**
 * 把 <input type="date"> 的裸日期 `YYYY-MM-DD` 归一为"当天本地末时刻 23:59:59"的 UTC ISO(Z)。
 * 完整 ISO 字符串原样透传；null/undefined/非字符串透传（交由 nullable/optional）。
 * 背景：日期选择器只产出裸日期，直接喂 z.string().datetime() 会抛错、整条行动保存失败；
 * 取当天末时刻是为了"当天到期不算逾期、次日才算"。
 */
export function normalizeDateInput(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const d = new Date(`${v}T23:59:59`); // 按本地时区解释
    return Number.isNaN(d.getTime()) ? v : d.toISOString(); // 转 UTC(Z)
  }
  return v;
}

/** 可空、可选的日期时间字段：写入时统一做裸日期归一 */
const DateTimeField = z.preprocess(
  normalizeDateInput,
  z.string().datetime().nullable().optional(),
);

/**
 * 对象级旧数据归一化（存储层读取时调用）：
 * - goal: achieved→completed、abandoned→released、achieved_at→completed_at
 * - commitment: broken→paused
 * 其余对象原样返回。幂等：对新数据无操作。
 */
export function normalizeLegacyObject<T extends Record<string, unknown>>(obj: T): T {
  if (obj.type === 'goal') {
    const out: Record<string, unknown> = { ...obj };
    if (typeof out.goal_status === 'string') out.goal_status = normalizeGoalStatus(out.goal_status);
    if (typeof out.achieved_at === 'string') {
      if (!out.completed_at) out.completed_at = out.achieved_at;
      delete out.achieved_at;
    }
    return out as T;
  }
  if (obj.type === 'commitment') {
    const out: Record<string, unknown> = { ...obj };
    if (typeof out.commitment_status === 'string') out.commitment_status = normalizeCommitmentStatus(out.commitment_status);
    return out as T;
  }
  return obj;
}

// ─── 1. 笔记 Note ───────────────────────────────────────────
export const NoteSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.note),
  content: z.string().min(1),
  mood: z.string().nullable().optional(),
  context_refs: z.array(z.string().uuid()).default([]),
});
export type Note = z.infer<typeof NoteSchema>;

// ─── 2. 问题 Question ───────────────────────────────────────
export const QuestionSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.question),
  content: z.string().min(1),
  question_status: z.enum(['open', 'exploring', 'resolved']).default('open'),
  /** 问题类型（EVOLVE）：实践问题 / 自我理解 / 方向 / 价值 / 关系 / 未知 */
  question_kind: z.enum(['practical', 'self-understanding', 'direction', 'value', 'relationship', 'unknown']).default('unknown'),
  /** 来源（EVOLVE）：这个问题从哪来 */
  origin: OriginEnum.optional(),
  related_domain_ids: z.array(z.string().uuid()).default([]),
  related_goal_ids: z.array(z.string().uuid()).default([]),
  answer_ref_ids: z.array(z.string().uuid()).default([]),
  /** 下次回看时间（不催促：仅安静提示，可无限顺延） */
  review_at: z.string().datetime().nullable().optional(),
});
export type Question = z.infer<typeof QuestionSchema>;

// ─── 3. 文档 Document（SourceDocument，v1.3 §10.13 v2 预留①）────
/** 文档结构：标题层级 + 段落位置映射，为 v2「点击定位原文」留数据 */
export const DocumentStructureSchema = z.object({
  /** 标题层级：{ level: 1|2|3, text: string, position: number } */
  headings: z.array(z.object({
    level: z.number().int().min(1).max(6),
    text: z.string(),
    position: z.number().int().nonnegative(),
  })).default([]),
  /** 段落：{ index: number, text: string, position: number, page?: number } */
  paragraphs: z.array(z.object({
    index: z.number().int().nonnegative(),
    text: z.string(),
    position: z.number().int().nonnegative(),
    page: z.number().int().positive().optional(),
  })).default([]),
  /** PDF 页数（非 PDF 为 null） */
  page_count: z.number().int().positive().nullable().optional(),
  /** 内容哈希（去重用） */
  content_hash: z.string().optional(),
});

export const DocumentSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.document),
  title: z.string().min(1),
  content: z.string().default(''),
  source_type: z.enum(['imported', 'created']).default('created'),
  original_format: z.string().nullable().optional(), // pdf, docx, md, txt...
  metadata: z.record(z.string(), z.unknown()).default({}),
  /** 可解析结构（v2 预留①：标题层级/段落位置/页码） */
  structure: DocumentStructureSchema.optional(),
  /** 文件大小（字节） */
  file_size: z.number().int().nonnegative().optional(),
  /** 隐私级别（默认 personal：文档几乎从不是公共信息） */
  privacy_level: z.enum(['public', 'personal', 'sensitive']).default('personal'),
});
export type Document = z.infer<typeof DocumentSchema>;
export type DocumentStructure = z.infer<typeof DocumentStructureSchema>;

// ─── 4. 事件 Event ──────────────────────────────────────────
export const EventSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.event),
  title: z.string().min(1),
  description: z.string().default(''),
  occurred_at: z.string().datetime(),
  location: z.string().nullable().optional(),
  participant_refs: z.array(z.string().uuid()).default([]),
  related_object_ids: z.array(z.string().uuid()).default([]),
});
export type Event = z.infer<typeof EventSchema>;

// ─── 5. 行动 Action ─────────────────────────────────────────
export const ActionSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.action),
  // D4-4/5 hardening：title 允许空串——Markdown 导入回灌的真实库可能存在空 title
  // （导出层 title_state=empty 保原值），Schema 拒绝空串会让回灌整包失败；
  // 显示层已有兜底（"行动 · ID前缀"），数据层保留原值。
  title: z.string(),
  description: z.string().default(''),
  due_date: DateTimeField,
  action_status: z.enum(['pending', 'in-progress', 'done', 'cancelled']).default('pending'),
  /** 协作方式（M2C·C5）：自己完成 self / 与 AI 协作 collaborate / 委托 AI delegate；旧数据缺省 self，零打扰 */
  execution_mode: z.enum(['self', 'collaborate', 'delegate']).default('self'),
  parent_goal_id: z.string().uuid().nullable().optional(),
  step_number: z.number().int().positive().nullable().optional(),
  completed_at: z.string().datetime().nullable().optional(),
  /** 8A 完成方式（行动事实）：direct 直接完成 / brief 简短完成 / with_reflection 完整复盘 */
  completion_mode: z.enum(['direct', 'brief', 'with_reflection']).nullable().optional(),
  // result_note/gap_reason/next_resolution 为旧形态权威字段（legacy 与 D2 前数据）；
  // 8A 起新文件路径不再写它们，解释内容归 Reflection（completion-note），读取期兼容回显、D2 迁移。
  result_note: z.string().nullable().optional(),
  /** 行动种类（EVOLVE）：任务 / 探索 / 实验 / 对话 / 体验——"交作业"与"去志愿服务看看体验"不是同一种行动 */
  action_kind: z.enum(['task', 'exploration', 'experiment', 'conversation', 'experience']).default('task'),
  /** 我希望通过这次行动了解到什么（探索实验用） */
  expected_learning: z.string().nullable().optional(),
  related_question_ids: z.array(z.string().uuid()).default([]),
  /** 成本估计（自由文本，如"20 分钟"/"50 元"） */
  estimated_cost: z.string().nullable().optional(),
  /** 可逆性：做错了能不能退回来 */
  reversibility: z.enum(['reversible', 'partially-reversible', 'irreversible']).nullable().optional(),
  /** 来源（EVOLVE）：我为什么做这件事 */
  origin: OriginEnum.optional(),
  /** 知行校准（0007）：为什么做——指向 value/question/goal 等来源对象 */
  why_ref_ids: z.array(z.string().uuid()).default([]),
  /** 知行校准（0007）：这条行动连接的承诺（阶段承诺向导落地后由向导写入） */
  commitment_ref_id: z.string().uuid().nullable().optional(),
  /** 知行校准（0007）：差距类型（GAP_REASONS 之一，用户自选；空 = 这次不解释，宪法第 9 条） */
  gap_reason: z.string().nullable().optional(),
  /** 知行校准（0007）：省的出口（继续/改变方法/修正目标/修正认识/暂缓/放下） */
  next_resolution: z
    .enum(['continue', 'adjust-method', 'revise-goal', 'revise-understanding', 'pause', 'release'])
    .nullable()
    .optional(),
});
export type Action = z.infer<typeof ActionSchema>;

/** 协作方式（C5）：B2 延后项由 C5 补建，全应用唯一一处 */
export type ExecutionMode = 'self' | 'collaborate' | 'delegate';
export const EXECUTION_MODES: readonly ExecutionMode[] = ['self', 'collaborate', 'delegate'] as const;
export const EXECUTION_MODE_LABEL: Record<ExecutionMode, string> = {
  self: '我自己完成',
  collaborate: '和 AI 一起',
  delegate: '委托 AI（草稿）',
};
/** 旧数据/脏值幂等归一：缺失或非法一律 self */
export function normalizeExecutionMode(v: unknown): ExecutionMode {
  return v === 'collaborate' || v === 'delegate' ? v : 'self';
}

// ─── 6. 承诺 Commitment ─────────────────────────────────────
export const CommitmentSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.commitment),
  content: z.string().min(1),
  deadline: DateTimeField,
  /** paused 取代 broken（去道德评价：暂停不是违背）；revised/expired 为新增 */
  commitment_status: z.preprocess(
    normalizeCommitmentStatus,
    z.enum(['active', 'fulfilled', 'paused', 'withdrawn', 'revised', 'expired']),
  ).default('active'),
  related_goal_id: z.string().uuid().nullable().optional(),
  fulfilled_at: z.string().datetime().nullable().optional(),
  /** 暂停/重新考虑的原因（可选，不强制） */
  status_note: z.string().nullable().optional(),
});
export type Commitment = z.infer<typeof CommitmentSchema>;

// ─── 7. 目标 Goal ───────────────────────────────────────────
export const GoalSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.goal),
  title: z.string().min(1),
  description: z.string().default(''),
  timeframe: z.string().nullable().optional(), // 自由文本："本学期"、"三个月"
  /** exploring = 方向假设（早期态）；completed 取代 achieved；released 取代 abandoned（"先放下"）；revised = 重新考虑中 */
  goal_status: z.preprocess(
    normalizeGoalStatus,
    z.enum(['exploring', 'active', 'completed', 'released', 'revised']),
  ).default('exploring'),
  value_alignment: z.array(z.string().uuid()).default([]), // 关联的 value ID
  /** 目标来源（EVOLVE）：必要 / 外部期待 / 自主 / 探索性 / 不确定 */
  goal_origin: OriginEnum.optional(),
  /** 方向假设的确定度（用户自评 0–1，不作系统评分） */
  certainty: z.number().min(0).max(1).nullable().optional(),
  /** 阶段承诺程度：exploring=假设 / trying=试着做 / committed=阶段承诺 */
  commitment_level: z.enum(['exploring', 'trying', 'committed']).nullable().optional(),
  /** 这个假设从哪些问题来 */
  related_question_ids: z.array(z.string().uuid()).default([]),
  supporting_evidence_ids: z.array(z.string().uuid()).default([]),
  counter_evidence_ids: z.array(z.string().uuid()).default([]),
  /** 下次回看这个假设的时间 */
  review_at: z.string().datetime().nullable().optional(),
  /** 退出条件：出现什么信号时放下它 */
  exit_condition: z.string().nullable().optional(),
  completed_at: z.string().datetime().nullable().optional(),
});
export type Goal = z.infer<typeof GoalSchema>;

// ─── 8. 反思 Reflection ─────────────────────────────────────
export const ReflectionSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.reflection),
  // M3·D1 第八纵切：纯标签 brief（completion-note 只有差距/出口、无文字）允许 content=null
  content: z.string().min(1).nullable(),
  trigger_event_ids: z.array(z.string().uuid()).default([]),
  insights_gained: z.array(z.string().uuid()).default([]),
  action_implications: z.array(z.string().uuid()).default([]),
  /** 8A 复盘归属：completion-note=简短完成轻量备注；full-reflection=完整复盘 */
  reflection_kind: z.enum(['completion-note', 'full-reflection']).default('full-reflection'),
  /** 同一逻辑复盘的版本链 id；新增一条独立理解=新 series，Revise 沿用同一 series */
  reflection_series_id: z.string().uuid().optional(),
  /** 版本号，从 1 起；Revise 追加 version+1 的不可变新行 */
  version: z.number().int().positive().default(1),
  /** 本版本修订自哪一版 reflection id（首版为 null） */
  revision_of: z.string().uuid().nullable().default(null),
  /** 关联的已完成 Action（8A 复盘靠它反查，Action 不复制复盘内容） */
  action_ref_id: z.string().uuid().nullable().default(null),
  /** 内容来源：brief 简短 / six-questions 六问 / freeform 自由文本 */
  reflection_source: z.enum(['brief', 'six-questions', 'freeform']).default('freeform'),
  /** 六问分问原文（可选，source=six-questions 时保留） */
  review_answers: z.record(z.string()).nullable().default(null),
  /** 简短完成/复盘携带的差距与出口（解释字段归 Reflection，不写在 Action 上） */
  gap_reason: z.string().nullable().default(null),
  next_resolution: z.string().nullable().default(null),
  /** 有效敏感等级下限：个人反思内容（主进程只升不降） */
  sensitivity_floor: z.string().default('personal-reflection'),
  /** 可选体验维度（EVOLVE，全部不强制填写；自由文本，不作量表） */
  energy: z.string().nullable().optional(),
  curiosity: z.string().nullable().optional(),
  meaning: z.string().nullable().optional(),
  capability: z.string().nullable().optional(),
  contribution: z.string().nullable().optional(),
  cost: z.string().nullable().optional(),
  surprise: z.string().nullable().optional(),
  /** 另一种解释：除了主流叙事，这事还能怎么理解 */
  alternative_explanation: z.string().nullable().optional(),
});
export type Reflection = z.infer<typeof ReflectionSchema>;

// ─── 9. 洞察 Insight ────────────────────────────────────────
export const InsightSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.insight),
  content: z.string().min(1),
  supporting_evidence_ids: z.array(z.string().uuid()).default([]),
  insight_status: z.enum(['candidate', 'confirmed', 'rejected']).default('candidate'),
});
export type Insight = z.infer<typeof InsightSchema>;

// ─── 10. 价值 Value ─────────────────────────────────────────
export const ValueSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.value),
  name: z.string().min(1),
  description: z.string().default(''),
  importance: z.number().int().min(1).max(5).default(3),
  evidence_ids: z.array(z.string().uuid()).default([]),
  /** 价值生命周期（EVOLVE）：候选 → 确认 → 重新考虑 → 退役 */
  value_status: z.enum(['candidate', 'confirmed', 'reconsidering', 'retired']).default('candidate'),
  counter_evidence_ids: z.array(z.string().uuid()).default([]),
  confirmed_at: z.string().datetime().nullable().optional(),
  review_at: z.string().datetime().nullable().optional(),
});
export type Value = z.infer<typeof ValueSchema>;

// ─── 11. 个人模型 Model ─────────────────────────────────────
export const ModelSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.model),
  dimension: z.string().min(1), // 如"学习风格"、"压力应对"
  content: z.string().min(1),
  version: z.number().int().positive().default(1),
  previous_version_id: z.string().uuid().nullable().optional(),
  /** 暂时认识的 lifecycle（EVOLVE）：accepted = 用户当前接受此理解，不是客观真理 */
  model_status: z.enum(['hypothesis', 'accepted', 'challenged', 'superseded']).default('hypothesis'),
  /** 适用范围（如"学业场景下"） */
  scope: z.string().nullable().optional(),
  supporting_evidence_ids: z.array(z.string().uuid()).default([]),
  counter_evidence_ids: z.array(z.string().uuid()).default([]),
  valid_from: z.string().datetime().nullable().optional(),
  valid_to: z.string().datetime().nullable().optional(),
});
export type Model = z.infer<typeof ModelSchema>;

// ─── 12. 派生制品 DerivedArtifact（v1.3 §10.13 v2 预留②）────
export const DerivedArtifactSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.derived_artifact),
  artifact_type: z.enum(['summary', 'plan', 'review', 'dashboard', 'knowledge_points', 'mindmap', 'other']),
  content: z.string().min(1),
  source_object_ids: z.array(z.string().uuid()).default([]),
  /** 来源文档 ID（v2 预留②：来源链） */
  source_document_id: z.string().uuid().nullable().optional(),
  /** 来源位置：段落索引/页码（v2 预留②：可追溯到原文片段） */
  source_locations: z.array(z.object({
    paragraph_index: z.number().int().nonnegative().optional(),
    page: z.number().int().positive().optional(),
    excerpt: z.string().optional(),
  })).default([]),
  generated_at: z.string().datetime(),
  model_used: z.string().nullable().optional(),
  /** 版本号（v2 预留②：版本管理） */
  version: z.number().int().positive().default(1),
  /** 生成参数（模型、提示模板等，v2 用） */
  generation_meta: z.record(z.string(), z.unknown()).default({}),
});
export type DerivedArtifact = z.infer<typeof DerivedArtifactSchema>;

// ─── 对话线程与消息（M3·D1·9A）────────────────────────────
// 纪律：消息正文只在 Message 对象存一份权威副本；事件 payload 只存元数据
// （message_id/role/provenance/摘要指纹），绝不复制正文。流式草稿不落成正式 Message。
export const MessageRoleEnum = z.enum(['user', 'assistant', 'tool']);
export type MessageRole = z.infer<typeof MessageRoleEnum>;

/** 消息来源溯源：谁产生、走哪个供应商/模型（assistant/tool 时可追溯） */
export const MessageProvenanceSchema = z.object({
  source: z.enum(['user', 'model', 'tool']),
  provider: z.string().max(120).nullable().default(null),
  model: z.string().max(160).nullable().default(null),
}).strict();
export type MessageProvenance = z.infer<typeof MessageProvenanceSchema>;

export const ConversationThreadSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.conversation_thread),
  title: z.string().max(300).default(''),
  thread_status: z.enum(['active', 'archived']).default('active'),
  /** 进入时预置的对话方式（auto/organize/decide/action/review/reflect），仅 UI 种子 */
  entry_mode: z.string().max(40).nullable().default(null),
  /** 有序消息 ID（权威顺序由这里维护，投影层按此取消息） */
  message_ids: z.array(z.string().uuid()).default([]),
  archived_at: z.string().datetime().nullable().default(null),
});
export type ConversationThread = z.infer<typeof ConversationThreadSchema>;

export const MessageSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.message),
  thread_id: z.string().uuid(),
  role: MessageRoleEnum,
  provenance: MessageProvenanceSchema,
  /** 正文：全库唯一权威副本，不复制进事件/日志/WriteReceipt */
  content: z.string().min(1).max(64 * 1024),
  /** 正式消息恒为 complete；流式中断的半成品只在渲染层作可见草稿，不落正式对象 */
  message_status: z.enum(['complete']).default('complete'),
  /** 正文摘要指纹（fnv1a 8hex，仅去重/校验，不含正文） */
  content_fingerprint: z.string().min(4).max(64),
  /** 关联的上下文使用回执 ID（可追溯用了哪些信息，非正文） */
  context_used_ref: z.string().uuid().nullable().default(null),
  /** 回复的目标消息（如 assistant 回哪条 user） */
  reply_to: z.string().uuid().nullable().default(null),
  /** 所属对话轮次（assistant 消息必有；用户消息在 turn 建立前落盘可空）。
   *  执行元数据（request_id/策略版本/used_message_ids/完成时间）统一归 ConversationTurn 唯一权威，
   *  Message 不复制第二份（9A-2b-1.1 P0-5 字段所有权）。*/
  turn_id: z.string().max(160).nullable().default(null),
  /** 内容敏感等级（主进程按数据类别计算，只升不降；缺省 ordinary） */
  sensitivity: z.enum(['ordinary', 'personal', 'sensitive']).default('ordinary'),
});
export type Message = z.infer<typeof MessageSchema>;

/**
 * 对话轮次执行态（9A-2a）。这是"执行状态"而非成长状态：
 * queued→user_committed→model_running→completed；异常出口 failed/aborted/interrupted。
 * 属工作空间记录，不进成长投影/评分/个人模型；崩溃恢复据此判断重试存储还是重试模型。
 */
export const TurnStatusEnum = z.enum([
  'queued',
  'user_committed',
  'model_running',
  'awaiting_consent',
  'completed',
  'failed',
  'aborted',
  'interrupted',
]);
export type TurnStatus = z.infer<typeof TurnStatusEnum>;
export const ConversationTurnSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.conversation_turn),
  thread_id: z.string().uuid(),
  turn_id: z.string().min(8),
  user_message_id: z.string().uuid().nullable().default(null),
  assistant_message_id: z.string().uuid().nullable().default(null),
  turn_status: TurnStatusEnum,
  /** 第几次尝试（同一 turn 重问必须显式递增 attempt 或开 successor turn，禁止换幂等键重放） */
  attempt: z.number().int().min(1).default(1),
  provider: z.string().max(120).nullable().default(null),
  model: z.string().max(160).nullable().default(null),
  /** 供应方端点/配置引用（不存密钥） */
  endpoint_ref: z.string().max(300).nullable().default(null),
  request_id: z.string().max(160).nullable().default(null),
  /** 本次生成遵循的固定版本化系统提示/上下文策略版本（不复制 prompt 正文） */
  prompt_policy_version: z.string().max(40).nullable().default(null),
  /** 实际进入模型请求的权威消息 ID（只记 ID；M4 前仅限本线程） */
  used_message_ids: z.array(z.string().uuid()).default([]),
  /** 9B-2a：本次实际进入模型上下文的情境 ID（主进程校验后落，非 renderer 自报） */
  used_context_input_ids: z.array(z.string().uuid()).default([]),
  context_policy_version: z.string().max(40).nullable().default(null),
  /** 本次云端发送所依据的治理授权记录引用（本地模型可为空但仍产出 context 回执） */
  consent_ref: z.string().uuid().nullable().default(null),
  /** 执行起止时间（轮次权威；Message 只保留 created_at） */
  started_at: z.string().datetime().nullable().default(null),
  completed_at: z.string().datetime().nullable().default(null),
  error_code: z.string().max(120).nullable().default(null),
});
export type ConversationTurn = z.infer<typeof ConversationTurnSchema>;

/**
 * 情境输入（9B，工作空间记录）：用户原话/来源材料/AI提取/摘要。
 * 不自动成为长期事实；敏感等级由主进程盖 effective_sensitivity（只升不降）。
 */
/**
 * 情境输入（9B 加固，工作空间记录）。四件事分开：存在 / scope 内 current / 本次 Turn 授权使用 / 长期沉淀。
 * 内容敏感性（effective_sensitivity）与云端传输（processing_location/transmission_authorization）相互独立。
 */
export const ContextInputSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.context_input),
  /** current 唯一范围：global_workspace / conversation_thread:<id> / scene_session:<id> / project:<id> */
  scope_ref: z.string().min(1),
  origin: z.enum(['user_statement', 'source_material', 'ai_extract', 'summary']),
  /** 唯一权威正文副本，不复制进事件 */
  content: z.string().min(1).max(2000),
  reference_kind: z.enum(['none', 'verbatim', 'excerpt', 'rewrite', 'ai_summary']).default('none'),
  source_ref: z.string().uuid().nullable().default(null),
  derived_from: z.string().uuid().nullable().default(null),
  data_categories: z.array(z.string()).default([]),
  declared_sensitivity: z.enum(['public', 'personal', 'sensitive', 'restricted']).default('personal'),
  effective_sensitivity: z.enum(['public', 'personal', 'sensitive', 'restricted']),
  classification_reason: z.string().min(1),
  memory_policy: z.enum(['temporary', 'candidate', 'long_term']).default('temporary'),
  processing_location: z.enum(['local', 'cloud']).default('local'),
  transmission_authorization: z.enum(['not_requested', 'allowed', 'denied', 'expired']).default('not_requested'),
  is_current: z.boolean().default(false),
  /** AI 候选溯源（仅 AI 来源有值） */
  candidate_ref: z.string().uuid().nullable().default(null),
  model: z.string().max(160).nullable().default(null),
  provider: z.string().max(120).nullable().default(null),
  confirmed_at: z.string().datetime().nullable().default(null),
  effective_from: z.string().datetime(),
  review_at: z.string().datetime().nullable().default(null),
  expires_at: z.string().datetime().nullable().default(null),
  superseded_by: z.string().uuid().nullable().default(null),
  archived_at: z.string().datetime().nullable().default(null),
});

// ─── 联合类型 ───────────────────────────────────────────────
/**
 * 擦除请求（M3·D1 语义收口版；治理域 GovernanceRecord）。
 * - request_status 描述"用户请求"（D1 恒 recorded），execution_availability 描述"系统执行能力"
 *   （D1 恒 unavailable_until_d3b），两者分离；不执行物理删除、不内嵌成功擦除回执。
 * - 时间切点 cutoff_* 创建时冻结，只覆盖切点之前数据；expanded_target_kinds 按当时矩阵展开固定。
 * 详情与工厂见 schema/domain-erasure.ts。
 */
/** 登记时刻冻结的 scope 成员快照（drift 检测唯一权威基线；结构摘要，只存 ID/计数/账本头，不含正文） */
export const ErasureScopeSnapshotSchema = z
  .object({
    cutoff_event_seq: z.number().int().nonnegative(),
    cutoff_generation: z.number().int().nonnegative(),
    scope_object_ids: z.array(z.string().uuid()),
    thread_message_counts: z.record(z.string().uuid(), z.number().int().nonnegative()),
    head: z
      .object({
        generation: z.number().int().nonnegative(),
        next_event_seq: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export const ErasureRequestSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.erasure_request),
  /**
   * 登记时必填；D3b-4 治理自清理（governance_self_cleaned）之后置 null。
   * 与 completed/failed 治理关联体的 subject_ref=null 是同一事实（身份已抹），
   * 不允许只抹一处：收口事件只在 committed 阶段签发，且排在自清理之后。
   */
  subject_ref: z.string().min(1).nullable(),
  scope_kind: z.enum(['single_object', 'conversation_thread', 'global', 'time_range']),
  target_kinds: z.array(z.string()).min(1),
  /** 创建时按矩阵版本展开并固定的覆盖类别（'all' 已展开） */
  expanded_target_kinds: z.array(z.string()).min(1),
  coverage_matrix_version: z.string().min(1),
  target_policy_version: z.string().min(1),
  request_status: z.enum(['recorded', 'withdrawn', 'processing', 'completed', 'partially_completed', 'failed']).default('recorded'),
  execution_availability: z
    .enum([
      'unavailable_until_d3b', // D1 历史值（兼容自用库已登记请求）
      'requires_migration_and_activation', // 未 triple_authoritative：只登记不执行（Q4）
      'time_range_policy_v2_unavailable', // time_range：policy v2 前只登记不执行（Q3）
      'ready', // triple 权威库且策略允许，可由 D3b 协调器执行
      'available',
    ])
    .default('requires_migration_and_activation'),
  /** D3b 执行期状态（与 request_status 正交；可恢复故障=processing+recovery_required） */
  execution_state: z.enum(['recovery_required']).nullable().default(null),
  /**
   * D3b-2 执行版本（v0.2.2 §3.5）：登记=0；prepare 成功 0→1；abort 回 recorded/withdrawn
   * 版本不变；每次重 prepare +1；阶段执行/重密封不变；completed/failed 终态 +1。
   */
  execution_version: z.number().int().nonnegative().default(0),
  /**
   * D3b-2 完整冻结执行计划承诺（computeErasurePlanExecutionCommitment 的 64hex）：
   * 登记=null；prepare 成功 CAS 写入；abort 回置 null；随治理记录可擦。
   */
  execution_plan_commitment: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .default(null),
  /** 密封 EvidenceBody/PlanBody 的定位符（D3b-2/4 落盘；不进永久信封） */
  evidence_ref: z.string().max(260).nullable().default(null),
  /** 登记时刻冻结的 scope 成员快照（drift 检测唯一权威基线；随治理记录可擦） */
  scope_snapshot: ErasureScopeSnapshotSchema.nullable().default(null),
  execution_note: z.string().min(1),
  requested_at: z.string().datetime(),
  cutoff_generation: z.number().int().nonnegative().nullable().default(null),
  cutoff_event_seq: z.number().int().nonnegative().nullable().default(null),
  /** 用户可留空；属可擦除内容体，不进事件/永久审计信封/日志 */
  reason: z.string().nullable().default(null),
  reason_storage: z.enum(['erasable_body']).default('erasable_body'),
  hard_delete: z.boolean().default(true),
  withdrawn_at: z.string().datetime().nullable().default(null),
  completed_at: z.string().datetime().nullable().default(null),
  receipt_ref: z.string().uuid().nullable().default(null),
});

export const MigrationLedgerSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.migration_ledger),
  migration_id: z.string().uuid(),
  policy_version: z.string().min(1),
  current_stage: z.string().min(1),
  expected_version: z.number().int().positive(),
  stage_history: z.array(z.object({
    from: z.string(),
    to: z.string(),
    kind: z.enum(['init', 'forward', 'fail', 'retry', 'rollback', 'finish-rollback']),
    version: z.number().int().positive(),
    at: z.string().datetime(),
    rollback_kind: z.enum(['pre_cutover', 'post_cutover_compensation']).nullable().optional(),
  })),
  source_snapshot_id: z.string().nullable().default(null),
  source_manifest_hash: z.string().nullable().default(null),
  cutover_manifest_id: z.string().nullable().default(null),
  backup_refs: z.array(z.string()).default([]),
  counts: z.record(z.string(), z.number().int().nonnegative().nullable()).nullable().default(null),
  error: z.object({
    code: z.string(),
    step: z.string(),
    sanitized_summary: z.string(),
    occurred_at: z.string().datetime(),
    resume_to: z.string().nullable(),
  }).nullable().default(null),
  retries: z.number().int().nonnegative().default(0),
  started_at: z.string().datetime(),
  completed_at: z.string().datetime().nullable().default(null),
  rolled_back_at: z.string().datetime().nullable().default(null),
  terminal: z.boolean().default(false),
});

/** 来源证据正文的硬上限（有界证据）：一份已授权来源对应一份可单独擦除的原文。 */
export const SOURCE_EVIDENCE_TEXT_MAX = 65536;

/**
 * 规范化日程条目（M4 来源收口 §1：`raw_text` → 规范化最小字段）。
 * 只保留支撑「日程、出处、约束」投影的规范化事实（snake_case，与 IcsEvent 视图对齐）；
 * **绝不存整份 ICS 原文或 DESCRIPTION/LOCATION 等可能携带私人备注的原文属性**——
 * 证据对象从「原文保管箱」降级为「规范化日程台账」，撤销清理时随之整体擦除。
 */
export const SourceScheduleEntrySchema = z.object({
  uid: z.string().min(1).max(300),
  title: z.string().max(2000),
  start: z.string().min(4).max(40),
  end: z.string().min(4).max(40).nullable(),
  all_day: z.boolean().default(false),
  interpretable: z.boolean().default(true),
  counted: z.boolean().default(true),
  unsupported_reason: z.string().max(200).nullable().default(null),
});
export type SourceScheduleEntry = z.infer<typeof SourceScheduleEntrySchema>;

/**
 * 来源证据（M4 步 2，工作空间记录，**非成长数据**）。
 * 一份已授权来源对应一个有界、可单独擦除的**规范化**证据对象；日程条目从它投影出来。
 * - `source_id` 是**普通字符串**（不透明登记身份），只用于与 source_authorization 对账追溯，
 *   **不是**内核 UUID 引用字段——因此不进入擦除引用矩阵，撤销/擦除一组证据不会级联他组。
 * - `content_version` 用**完整 SHA-256**（64 hex），与 `content_sha256` 互核。
 * - `entries` 是唯一权威副本：IcsEvent 的规范化最小字段（有界 200 条），
 *   不再保存整份 ICS 文本（SOURCE_EVIDENCE_TEXT_MAX 仅作历史兼容常量保留）。
 */
export const SourceEvidenceSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.source_evidence),
  source_id: z.string().min(1).max(200),
  content_version: z.string().regex(/^[0-9a-f]{64}$/),
  adapter: z.enum(['local-ics']),
  account_id: z.string().min(1).max(120),
  /** 仅文件名等展示名，绝不含绝对路径；随证据对象整体擦除，不进事件账本/关联体。 */
  display_name: z.string().max(300),
  scopes: z.array(z.string().min(1).max(120)).max(20),
  entries: z.array(SourceScheduleEntrySchema).max(200).default([]),
  content_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  event_count: z.number().int().nonnegative(),
});

/**
 * 来源授权（M4 步 2，**治理记录**）：授权/撤销与可重试清理意图。
 * - `consent_state='revoked'` 后立即停止读取与外发；
 * - `cleanup` 与撤销**同一事务**落盘，覆盖「撤销已提交、擦除请求尚未登记就退出」的窗口；
 * - 清理完成以擦除回执核验为准，才置 `cleanup.state='completed'`。
 */
export const SourceAuthorizationSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.source_authorization),
  source_id: z.string().min(1).max(200),
  content_version: z.string().regex(/^[0-9a-f]{64}$/),
  adapter: z.enum(['local-ics']),
  account_id: z.string().min(1).max(120),
  scopes: z.array(z.string().min(1).max(120)).max(20),
  consent_state: z.enum(['granted', 'revoked']).default('granted'),
  /** P12：连接开关（可逆，与授权/擦除正交）。停用不触发擦除、不动 consent_state。 */
  connection_state: z.enum(['active', 'disabled']).default('active'),
  /** P12：授权用途说明（界面与回执据此区分「这份来源用来做什么」）。 */
  purpose: z.string().max(200).default('为时之环提供只读日程时间约束与安排提示'),
  granted_at: z.string().datetime(),
  revoked_at: z.string().datetime().nullable().default(null),
  cleanup: z
    .object({
      state: z.enum(['none', 'pending', 'completed', 'failed']).default('none'),
      requested_at: z.string().datetime().nullable().default(null),
      attempts: z.number().int().nonnegative().default(0),
      last_error_code: z.string().max(160).nullable().default(null),
      /** 撤销清理对应的实际擦除请求（确定性找回：重启后按同一请求续跑，而不是新开请求）。 */
      erasure_request_id: z.string().uuid().nullable().default(null),
    })
    .default({ state: 'none', requested_at: null, attempts: 0, last_error_code: null, erasure_request_id: null }),
});

/** 知识单元原文出处的硬上限：一条知识最多回指 8 处原文位置。 */
export const KNOWLEDGE_SOURCE_LOCATION_MAX = 8;
/** 单条知识正文上限（原子知识，不是整份文档）。 */
export const KNOWLEDGE_UNIT_CONTENT_MAX = 4000;
/** 单条实践结果说明上限。 */
export const KNOWLEDGE_PRACTICE_RESULT_MAX = 4000;

/**
 * 知识单元的原文出处定位（M4 步 4A·K3）。
 * 精确绑定原文行/段/字符偏移与摘录，支撑 K3「从知识详情回到原文」。
 * `source_document_id` 同时收进 `source_document_ids`；本结构内的 id 仅作冗余展示。
 */
export const KnowledgeSourceLocationSchema = z.object({
  source_document_id: z.string().uuid(),
  line_number: z.number().int().positive().nullable().default(null),
  paragraph_index: z.number().int().nonnegative().nullable().default(null),
  char_position: z.number().int().nonnegative().nullable().default(null),
  /** 原文摘录（有界），随来源擦除一并清理，绝不进事件账本。 */
  excerpt: z.string().min(1).max(400),
  /** 来源内容摘要，与 document 侧 digest 互核。 */
  source_digest: z.string().min(8).max(128),
});

/**
 * 知识单元（M4 步 4A·K3，用户确认后的原子知识）。
 * K1 阶段只存在于 ProposalRecord.proposed_object；确认后才落为权威对象。
 */
export const KnowledgeUnitBaseSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.knowledge_unit),
  content: z.string().min(1).max(KNOWLEDGE_UNIT_CONTENT_MAX),
  knowledge_kind: z.enum(['fact', 'concept', 'method', 'viewpoint', 'question', 'term']),
  source_document_ids: z.array(z.string().uuid()).min(1).max(20),
  source_locations: z.array(KnowledgeSourceLocationSchema).min(1).max(KNOWLEDGE_SOURCE_LOCATION_MAX),
  knowledge_status: z.enum(['confirmed', 'superseded', 'expired']).default('confirmed'),
  /** 同一知识点的版本族根 id（自指首版）。 */
  series_id: z.string().uuid(),
  version: z.number().int().positive().default(1),
  /** 本版本由哪一版修订而来（版本链）。 */
  revision_of: z.string().uuid().nullable().default(null),
  /** 适用情境（用户可编辑）。 */
  applicability: z.string().max(2000).default(''),
  /** 边界与不适用情境（用户可编辑）。 */
  limitations: z.string().max(2000).default(''),
  counter_evidence_ids: z.array(z.string().uuid()).max(50).default([]),
  confirmed_at: z.string().datetime().nullable().default(null),
});
// 跨字段约束用 superRefine 包装。注意：union 成员必须是纯 ZodObject
// （KnowledgeUnitBaseSchema），否则 z.discriminatedUnion 的类型推断会退化成
// 宽松 record，波及全仓 queryContext 消费方的类型检查。
/** 共享的知识单元跨字段约束检查（供 KnowledgeUnitSchema 与 AnyObjectSchema 两处版本共同使用）。 */
export function refineKnowledgeUnitSources(
  unit: unknown,
  ctx: { addIssue: (arg: { code: typeof z.ZodIssueCode.custom; path: (string | number)[]; message: string }) => void },
): void {
  // M4 Step 4A 复核：Schema 跨字段约束——每条原文出处的 source_document_id 都必须
  // 已登记在顶层 source_document_ids 集合中。否则篡改包可把真实文档引用藏进嵌套
  // source_locations，绕过按顶层成员集计算的擦除级联，造成 excerpt/digest 残留。
  const u = (unit ?? {}) as { source_document_ids?: unknown; source_locations?: unknown };
  const ids = Array.isArray(u.source_document_ids) ? u.source_document_ids : [];
  const locs = Array.isArray(u.source_locations) ? u.source_locations : [];
  locs.forEach((loc, i) => {
    const lid = loc && typeof loc === 'object' ? (loc as { source_document_id?: unknown }).source_document_id : null;
    if (typeof lid === 'string' && !ids.includes(lid)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['source_locations', i, 'source_document_id'],
        message: 'source_locations[].source_document_id 必须出现在 source_document_ids 中',
      });
    }
  });
}

export const KnowledgeUnitSchema = KnowledgeUnitBaseSchema.superRefine(refineKnowledgeUnitSources);

/**
 * 知识集合（M4 步 4A·K2）。只组织知识，不拥有知识正文；
 * 删除集合不得连带删除成员知识单元。
 */
export const KnowledgeCollectionSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.knowledge_collection),
  title: z.string().min(1).max(300),
  description: z.string().max(4000).default(''),
  member_unit_ids: z.array(z.string().uuid()).max(200).default([]),
  collection_status: z.enum(['active', 'archived']).default('active'),
});

/**
 * 知识实践（M4 步 4A·K4）。知识在一条真实行动中的验证记录。
 * 投影视图：不复制知识正文/行动正文/复盘正文，只持引用与结论。
 */
export const KnowledgePracticeSchema = CommonFieldsSchema.extend({
  type: z.literal(ObjectTypeEnum.enum.knowledge_practice),
  knowledge_unit_id: z.string().uuid(),
  action_id: z.string().uuid(),
  reflection_id: z.string().uuid(),
  practice_result: z.string().min(1).max(KNOWLEDGE_PRACTICE_RESULT_MAX),
  applicable_context: z.string().max(2000).default(''),
  practice_status: z.enum(['tried', 'contextually_effective', 'revised_by_evidence']),
  confirmed_at: z.string().datetime(),
});

export const AnyObjectBaseSchema = z.discriminatedUnion('type', [
  NoteSchema,
  QuestionSchema,
  DocumentSchema,
  EventSchema,
  ActionSchema,
  CommitmentSchema,
  GoalSchema,
  ReflectionSchema,
  InsightSchema,
  ValueSchema,
  ModelSchema,
  DerivedArtifactSchema,
  ConversationThreadSchema,
  MessageSchema,
  ConversationTurnSchema,
  ContextInputSchema,
  ErasureRequestSchema,
  MigrationLedgerSchema,
  SourceEvidenceSchema,
  SourceAuthorizationSchema,
  KnowledgeUnitBaseSchema,
  KnowledgeCollectionSchema,
  KnowledgePracticeSchema,
]);

// M4 Step 4A 复核：AnyObjectSchema 是 JSON/Markdown 导入、存储重解析、迁移等
// 所有生产入口的对象解析闸口。跨字段约束必须挂在它顶层，否则只用 Base 联合的
// 话，篡改包（顶层 source_document_ids 与嵌套 source_locations 不一致）会绕过校验。
export const AnyObjectSchema = AnyObjectBaseSchema.superRefine((obj, ctx) => {
  const t = obj && typeof obj === 'object' ? (obj as { type?: unknown }).type : null;
  if (t === 'knowledge_unit') refineKnowledgeUnitSources(obj, ctx);
});

export type AnyObject = z.infer<typeof AnyObjectBaseSchema>;

/** 对象 Schema 映射表，按 type 查找 */
export const ObjectSchemas: Record<string, z.ZodTypeAny> = {
  note: NoteSchema,
  question: QuestionSchema,
  document: DocumentSchema,
  event: EventSchema,
  action: ActionSchema,
  commitment: CommitmentSchema,
  goal: GoalSchema,
  reflection: ReflectionSchema,
  insight: InsightSchema,
  value: ValueSchema,
  model: ModelSchema,
  derived_artifact: DerivedArtifactSchema,
  conversation_thread: ConversationThreadSchema,
  message: MessageSchema,
  conversation_turn: ConversationTurnSchema,
  context_input: ContextInputSchema,
  erasure_request: ErasureRequestSchema,
  migration_ledger: MigrationLedgerSchema,
  source_evidence: SourceEvidenceSchema,
  source_authorization: SourceAuthorizationSchema,
  knowledge_unit: KnowledgeUnitSchema,
  knowledge_collection: KnowledgeCollectionSchema,
  knowledge_practice: KnowledgePracticeSchema,
};
