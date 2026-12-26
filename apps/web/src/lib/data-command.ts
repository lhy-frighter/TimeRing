/**
 * 数据命令客户端（M3·D1；加固版）——渲染端访问主进程单写者的唯一入口。
 *
 * 渲染端不直接写权威文件、也不拥有通用 insert/update/delete 能力，
 * 只能发送"领域命令"（当前：RecordGovernanceDecision；后续 CreateAction 等）。
 * 主进程串行、原子落盘并回持久化回执；只有收到 ok 回执，调用方才允许标记"已保存"。
 * Web 形态（无 electronAPI.gpData）下这些能力不可用，由调用方降级。
 */
import type { LedgerEvent, WriteReceipt, GovernanceDecisionInput, AnyObject, GovernanceCurrentState } from '@growth-partner/kernel';
import type {
  KnowledgeRelationCandidate,
  KnowledgeOpportunity,
  KnowledgeContextDraft,
  ContextPackagePreview,
  ContextPackagePurpose,
} from '@growth-partner/kernel';

export interface DataCommandResult {
  ok: boolean;
  receipt?: WriteReceipt;
  event?: LedgerEvent;
  /** CreateAction 成功时回带新建的对象 */
  object?: AnyObject;
  /** 8A：一次命令产出多个对象/事件（Action + Reflection）时回带 */
  objects?: AnyObject[];
  events?: LedgerEvent[];
  /** M4 步 3/M4E：Propose 族命令附带的 ProposalRecord 候选（与对象/事件同事务落库） */
  record?: AnyObject;
  /** 幂等命中（未重复写入） */
  existing?: boolean;
  /** 失败稳定错误码（ERR_*），成功时不存在 */
  code?: string;
  message?: string;
  /** VERSION_CONFLICT 时回带主进程当前 generation */
  generation?: number;
}

interface GpDataBridge {
  command(cmd: unknown): Promise<DataCommandResult>;
  state(): Promise<{
    ok: boolean;
    generation?: number;
    /** boundary-closeout P0-3：治理当前态投影（覆盖内联+导入存根），不再是内联 governance 事件列表 */
    governanceCurrentState?: GovernanceCurrentState[];
    code?: string;
  }>;
  /** M4 步 4A：知识候选预览（只读，零写入） */
  knowledgePreview?(arg: { document_id: string }): Promise<KnowledgePreviewResult>;
}

function bridge(): GpDataBridge | undefined {
  return (window as unknown as { electronAPI?: { gpData?: GpDataBridge } }).electronAPI?.gpData;
}

/** 桌面文件后端是否可用（主进程数据通道已注入） */
export function isFileDataAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(bridge());
}

export class DataCommandError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'DataCommandError';
  }
}

export interface RecordGovernanceOpts {
  actor?: 'user' | 'ai' | 'system';
  idempotencyKey?: string;
  /** 乐观并发基线：过期返回 ERR_VERSION_CONFLICT */
  baseGeneration?: number;
}

/**
 * 记录一条治理决定（领域命令 RecordGovernanceDecision）。
 * input 必须是结构化 GovernanceDecisionInput（判别联合），主进程会再次校验。
 * 同一 idempotencyKey + 同命令 + 同 canonical 内容：回第一次原始回执（changed:false）；
 * 同键不同内容：抛 ERR_IDEMPOTENCY_CONFLICT。
 */
export async function recordGovernanceDecision(
  input: GovernanceDecisionInput,
  opts: RecordGovernanceOpts = {},
): Promise<{ receipt: WriteReceipt; event: LedgerEvent }> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = await b.command({
    command: 'RecordGovernanceDecision',
    scope: 'local',
    input,
    actor: opts.actor,
    idempotencyKey: opts.idempotencyKey,
    baseGeneration: opts.baseGeneration,
  });
  if (!res.ok || !res.receipt || !res.event) {
    throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', res.message ?? '治理决定写入失败');
  }
  return { receipt: res.receipt, event: res.event };
}

export interface CreateActionInput {
  title: string;
  description?: string;
  due_date?: string | null;
  parent_goal_id?: string | null;
  step_number?: number | null;
  action_kind?: 'task' | 'exploration' | 'experiment' | 'conversation' | 'experience';
  execution_mode?: 'self' | 'collaborate' | 'delegate';
  tags?: string[];
  why?: string | null;
}

export interface CreateActionOpts {
  idempotencyKey?: string;
  baseGeneration?: number;
}

/**
 * 创建一条行动（领域命令 CreateAction）：主进程在一个多文件事务内原子写入
 * Action 对象 + created 事件 + meta，回执后才算已保存。
 * 同 idempotencyKey 重试回第一次结果（existing:true），不产生第二份。
 */
export async function createAction(
  input: CreateActionInput,
  opts: CreateActionOpts = {},
): Promise<{ receipt: WriteReceipt; object: AnyObject; event: LedgerEvent; existing: boolean }> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = await b.command({
    command: 'CreateAction',
    scope: 'local',
    input,
    idempotencyKey: opts.idempotencyKey,
    baseGeneration: opts.baseGeneration,
  });
  if (!res.ok || !res.receipt || !res.object || !res.event) {
    throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', res.message ?? '行动写入失败');
  }
  return { receipt: res.receipt, object: res.object, event: res.event, existing: Boolean(res.existing) };
}

/** 省的六出口（与内核 ActionSchema 对齐） */
export type NextResolution =
  | 'continue'
  | 'adjust-method'
  | 'revise-goal'
  | 'revise-understanding'
  | 'pause'
  | 'release';

export interface CompleteActionInput {
  action_id: string;
  /** 判别位：direct=L0 仅完成事实；brief=简短完成（备注/差距/出口标量，非完整复盘）；with_reflection 由第八纵切承载 */
  completion_mode?: 'direct' | 'brief' | 'with_reflection';
  /** 简短完成留一句；缺省 = direct 直接完成（不要证据、不解释、不复盘） */
  result_note?: string | null;
  /** 差距类型（用户自选；缺省 = 这次不解释） */
  gap_reason?: string | null;
  /** 省的出口（缺省 = 不预选） */
  next_resolution?: NextResolution | null;
}

/**
 * 完成一条行动（领域命令 CompleteAction）：主进程在一个事务内原子写入
 * action_status=done + completed_at（+可选复盘字段）与 updated 事件。
 * 认识修正（revise-understanding）只记出口标签，不自动产生认识候选、不改内核。
 * 同 idempotencyKey 重放回第一次结果；已 done/cancelled → ERR_INVALID_STATE。
 *
 * 注意 brief：一次命令产出**两个对象**（行动 updated + completion-note Reflection）
 * 与两条事件。调用方必须并入回执**全部** objects/events——只取第一个会丢掉完成说明，
 * 使同一会话内的回看退化成「直接完成，没有单独写下完成说明」。
 */
export async function completeAction(
  input: CompleteActionInput,
  opts: CreateActionOpts = {},
): Promise<{
  receipt: WriteReceipt;
  object: AnyObject;
  event: LedgerEvent;
  /** 回执全部对象（brief：行动 + completion-note） */
  objects: AnyObject[];
  /** 回执全部事件（与 objects 同序对应） */
  events: LedgerEvent[];
  existing: boolean;
}> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = await b.command({
    command: 'CompleteAction',
    scope: 'local',
    input,
    idempotencyKey: opts.idempotencyKey,
    baseGeneration: opts.baseGeneration,
  });
  if (!res.ok || !res.receipt || !res.object || !res.event) {
    throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', res.message ?? '行动完成写入失败');
  }
  return {
    receipt: res.receipt,
    object: res.object,
    event: res.event,
    objects: res.objects ?? [res.object],
    events: res.events ?? [res.event],
    existing: Boolean(res.existing),
  };
}

/** 8A：完成/复盘族命令的通用提交（一次命令可回带多个对象/事件） */
async function runReflectionCommand(
  command: string,
  input: Record<string, unknown>,
  opts: CreateActionOpts,
) {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = await b.command({ command, scope: 'local', input, idempotencyKey: opts.idempotencyKey, baseGeneration: opts.baseGeneration });
  if (!res.ok || !res.receipt) {
    throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', res.message ?? '复盘写入失败');
  }
  const objects = res.objects ?? (res.object ? [res.object] : []);
  return { receipt: res.receipt, objects, events: res.events ?? (res.event ? [res.event] : []), existing: Boolean(res.existing), record: res.record ?? null };
}

/** 8A：完成当下即完整复盘（CompleteActionWithReflection，一事务 Action+full-reflection） */
export interface CompleteWithReflectionInput {
  action_id: string;
  content: string;
  reflection_source?: 'six-questions' | 'freeform';
  review_answers?: Record<string, string> | null;
  gap_reason?: string | null;
  next_resolution?: string | null;
}
export async function completeActionWithReflection(input: CompleteWithReflectionInput, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('CompleteActionWithReflection', input as unknown as Record<string, unknown>, opts);
  return {
    ...r,
    action: r.objects.find((o) => o.type === 'action') ?? null,
    reflection: r.objects.find((o) => o.type === 'reflection') ?? null,
  };
}

/** 8A：对已完成行动延后补一条新理解（新增独立 Reflection，不改历史） */
export interface AddReflectionInput {
  action_id: string;
  content: string;
  reflection_source?: 'six-questions' | 'freeform';
  review_answers?: Record<string, string> | null;
  gap_reason?: string | null;
  next_resolution?: string | null;
}
export async function addReflectionToCompletedAction(input: AddReflectionInput, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('AddReflectionToCompletedAction', input as unknown as Record<string, unknown>, opts);
  return { ...r, reflection: r.objects.find((o) => o.type === 'reflection') ?? null };
}

/** 8A：修订同一份复盘（同 series 追加新版本，旧版本 superseded） */
export interface ReviseReflectionInput {
  reflection_id: string;
  expected_version: number;
  content: string;
  reflection_source?: 'brief' | 'six-questions' | 'freeform';
  review_answers?: Record<string, string> | null;
  gap_reason?: string | null;
  next_resolution?: string | null;
}
export async function reviseReflection(input: ReviseReflectionInput, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('ReviseReflection', input as unknown as Record<string, unknown>, opts);
  return {
    ...r,
    superseded: r.objects.find((o) => o.status === 'superseded') ?? null,
    reflection: r.objects.find((o) => o.type === 'reflection' && o.status === 'active') ?? null,
  };
}

/** M4 纠偏片：创建问题主干（一根能回看的枝条）。Question 走既有 schema，不新增桶。 */
export interface CreateQuestionInput {
  content: string;
  question_kind?: 'practical' | 'self-understanding' | 'direction' | 'value' | 'relationship' | 'unknown';
  tags?: string[];
}
export async function createQuestion(input: CreateQuestionInput, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('CreateQuestion', input as unknown as Record<string, unknown>, opts);
  return { ...r, question: r.objects.find((o) => o.type === 'question') ?? null };
}

/** M4 纠偏片：把结论对象（复盘/洞察）挂回原问题（answer_ref_ids），并可推进问题状态 */
export interface LinkQuestionAnswerInput {
  question_id: string;
  answer_ref_ids?: string[];
  question_status?: 'open' | 'exploring' | 'resolved';
}
export async function linkQuestionAnswer(input: LinkQuestionAnswerInput, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('LinkQuestionAnswer', input as unknown as Record<string, unknown>, opts);
  return { ...r, question: r.objects.find((o) => o.type === 'question') ?? null };
}

/* ────────────── P4/P10：一个问题，两次验证 ────────────── */

/** 枝条上的一条记录（顺序只认 question.answer_ref_ids 的位置） */
export interface QuestionBranchEntryView {
  ref_id: string;
  position: number;
  role: 'material' | 'verification' | 'result' | 'counter' | 'judgment' | 'note';
  state: 'live' | 'invalid';
  invalid_reason: string | null;
  type: string;
  title: string;
  excerpt: string;
  /**
   * 出处。`excerpts` 是原稿里的原文摘录（内核从 `source_locations[].excerpt` 取，
   * 最多 3 条、每条 ≤200 字符）——「点开出处能看见当时依据的那段话」靠它，
   * 只有条数和 ID 是不够的。
   */
  provenance: { source_document_ids: string[]; location_count: number; excerpts: string[] };
  /** 反证类型（知行差距分类 id），不是布尔值 */
  counter_evidence: string | null;
  revises: string | null;
  /** 这条判断依据了枝条上的哪些引用（只有 judgment 才有） */
  supports: string[];
  /**
   * 依据逐条的当前状态（与 `supports` 同序同长度；只有 judgment 才有）。
   *
   * 擦除会把一条依据从正文里摘掉，但它仍然是「当初依据过」的历史事实。
   * 列表要同时显示「一条失效依据（只说明原因）+ 一条有效依据（仍可打开）」，
   * 只给 ID 列表时分不出哪条还能点。
   */
  supports_detail: QuestionBranchSupportRef[];
  created_at: string;
}

/** 判断依据里的一条引用在回看视图里的状态 */
export interface QuestionBranchSupportRef {
  ref_id: string;
  state: 'live' | 'invalid';
  invalid_reason: string | null;
  role: 'material' | 'verification' | 'result' | 'counter' | 'judgment' | 'note';
  title: string;
}
export interface QuestionBranchView {
  question_id: string;
  question_content: string;
  question_status: 'open' | 'exploring' | 'resolved';
  entries: QuestionBranchEntryView[];
  material_count: number;
  live_material_count: number;
  counts: Record<string, number>;
  has_invalid: boolean;
}

/**
 * 按记录顺序读回一条问题枝条（只读，零写入）。
 * 失效项不会消失——它们保留在原位并带上原因，否则用户看不出「这里原本有一条证据」。
 */
export async function getQuestionBranch(questionId: string): Promise<QuestionBranchView> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = (await b.command({ command: 'GetQuestionBranch', scope: 'local', input: { question_id: questionId } })) as unknown as {
    ok: boolean;
    branch?: QuestionBranchView;
    code?: string;
    message?: string;
  };
  if (!res.ok || !res.branch) throw new DataCommandError(res.code ?? 'ERR_NOT_FOUND', res.message ?? '读取问题枝条失败');
  return res.branch;
}

/** 打开枝条上某一条的实际记录（只读；失效项也读得出来，带原因） */
export interface QuestionBranchEntryDetail {
  ref_id: string;
  type: string;
  title: string;
  body: string;
  open_kind: 'document' | 'knowledge' | 'action' | 'reflection' | 'judgment' | 'unavailable';
  unavailable_reason: string | null;
  source_excerpts: string[];
  source_document_ids: string[];
  owner_action_id: string | null;
  gap_reason: string | null;
  next_resolution: string | null;
  supports: string[];
  /** 依据逐条的当前状态（与 `supports` 同序同长度）；详情与列表给同一份清单 */
  supports_detail: QuestionBranchSupportRef[];
  revises: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export async function getQuestionBranchEntry(questionId: string, refId: string): Promise<QuestionBranchEntryDetail> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = (await b.command({
    command: 'GetQuestionBranchEntry',
    scope: 'local',
    input: { question_id: questionId, ref_id: refId },
  })) as unknown as {
    ok: boolean;
    detail?: QuestionBranchEntryDetail;
    code?: string;
    message?: string;
  };
  if (!res.ok || !res.detail) throw new DataCommandError(res.code ?? 'ERR_NOT_FOUND', res.message ?? '打开这条记录失败');
  return res.detail;
}

/** 把用户自己的判断记回原问题（首版或修订版；产出 insight 候选 + 追加引用） */
export interface RecordQuestionJudgmentInput {
  question_id: string;
  content: string;
  supporting_evidence_ids?: string[];
  previous_judgment_id?: string;
}
export async function recordQuestionJudgment(input: RecordQuestionJudgmentInput, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('RecordQuestionJudgment', input as unknown as Record<string, unknown>, opts);
  return {
    ...r,
    insight: r.objects.find((o) => o.type === 'insight') ?? null,
    question: r.objects.find((o) => o.type === 'question') ?? null,
  };
}

export async function getFileDataState() {
  const b = bridge();
  if (!b) return { available: false as const };
  const res = await b.state();
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', '读取文件数据状态失败');
  return {
    available: true as const,
    generation: res.generation ?? 0,
    governanceCurrentState: res.governanceCurrentState ?? [],
  };
}

/* ────────────── M4 步 3：本周闭环（锚点 / 计划草案 / 方向假设 / 个人模型候选）────────────── */

/** W1：把用户明确选中的行动推进到 in-progress（权威落盘，不建 weekly bucket） */
export async function startWeeklyAction(action_id: string, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('StartWeeklyAction', { action_id }, opts);
  return { ...r, action: r.objects.find((o) => o.type === 'action') ?? null };
}

/** W2：保存 AI 整理草案为 derived_artifact(plan)（生成阶段零写入，只有保存才落库） */
export async function saveWeeklyPlan(input: { action_id: string; content: string; model_used?: string | null }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('SaveWeeklyPlan', input as unknown as Record<string, unknown>, opts);
  return { ...r, plan: r.objects.find((o) => o.type === 'derived_artifact') ?? null };
}

/** W4：周复盘提出一条方向假设候选（ProposalRecord → exploring goal） */
export async function proposeWeeklyDirection(input: { action_id: string; reflection_id: string; plan_id?: string | null; title: string; description?: string; rationale?: string; model_used?: string | null }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('ProposeWeeklyDirection', input as unknown as Record<string, unknown>, opts);
  return { ...r, proposal: r.objects.find((o) => (o as { type?: string }).type === 'proposal_record') ?? r.record ?? null };
}

/** W5：周复盘提出一条个人模型更新候选（ProposalRecord → model 版本链） */
export async function proposeWeeklyModel(input: { action_id: string; reflection_id: string; dimension: string; content: string; rationale?: string; model_used?: string | null }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('ProposeWeeklyModel', input as unknown as Record<string, unknown>, opts);
  return { ...r, proposal: r.objects.find((o) => (o as { type?: string }).type === 'proposal_record') ?? r.record ?? null };
}

/** W4/W5：候选裁决（拒绝 / 暂缓）；确认走 confirmWeeklyProposal（同事务晋升） */
export async function decideWeeklyProposal(input: { proposal_id: string; decision: 'rejected' | 'deferred'; defer_reason?: string | null }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('DecideWeeklyProposal', input as unknown as Record<string, unknown>, opts);
  return { ...r, proposal: r.objects.find((o) => (o as { type?: string }).type === 'proposal_record') ?? null };
}

/** W4/W5：确认候选并晋升（goal 直接激活；model 走版本取代，同事务不留双当前版本） */
export async function confirmWeeklyProposal(input: { proposal_id: string; edited_content?: string }, opts: CreateActionOpts = {}) {
  // 确认固定 decision:'confirmed'（裁决 Schema 必填；拒绝/暂缓走 decideWeeklyProposal）
  const r = await runReflectionCommand('ConfirmWeeklyProposal', { ...input, decision: 'confirmed' } as unknown as Record<string, unknown>, opts);
  return {
    ...r,
    promoted: (r as unknown as { promoted?: { type: 'goal' | 'model'; id: string; supersededId: string | null } }).promoted ?? null,
  };
}

/** 步 3 只读：本周闭环快照（待裁决候选 + 闭环事实），供紧凑区块冷重启读回；不含未授权来源内容 */
export interface WeeklySnapshot {
  ok: boolean;
  proposals: Record<string, unknown>[];
  actions: Record<string, unknown>[];
  reflections: Record<string, unknown>[];
  plans: Record<string, unknown>[];
  goals: Record<string, unknown>[];
  models: Record<string, unknown>[];
}
export async function getWeeklySnapshot(): Promise<WeeklySnapshot> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = await b.command({ command: 'GetWeeklySnapshot', scope: 'local', input: {} });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', res.message ?? '读取本周闭环快照失败');
  const r = res as unknown as WeeklySnapshot;
  return {
    ok: true,
    proposals: r.proposals ?? [],
    actions: r.actions ?? [],
    reflections: r.reflections ?? [],
    plans: r.plans ?? [],
    goals: r.goals ?? [],
    models: r.models ?? [],
  };
}

/* ────────────── M4 步 4A：知识枝条（K1 候选 / K2 集合 / K3 确认知识 / K4 实践证据）────────────── */

/** K1 预览：从已导入来源文档（K0）确定性提取的原子知识候选（只读，零写入） */
export interface KnowledgePreviewPoint {
  knowledgeId: string;
  content: string;
  /** 鐭ヨ瘑绫诲瀷锛堢敱鏉愭枡寮曞鍐欎-sign鎺ㄥ鵥岋紝鏂规硶/姝ラ/鍋氭硶鈫抦ethod锛涘師鍒?娉ㄦ剰鈫抍oncept锛涜姹?鍓嶆彁鈫抐act锛?*/
  kind: string;
  lineNumber: number;
  charPosition: number;
  paragraphIndex: number;
  excerpt: string;
  reason: string;
  sourceDocumentId: string;
  sourceFileName: string;
  sourceDigest: string;
  sourceActive: boolean;
}
export interface KnowledgePreviewResult {
  ok: boolean;
  document_id?: string;
  source_digest?: string;
  points?: KnowledgePreviewPoint[];
  code?: string;
  message?: string;
}

/** K1 预览：从来源文档提取原子知识候选（零写入；用户逐条挑选后才落 ProposalRecord） */
export async function knowledgePreview(document_id: string): Promise<KnowledgePreviewResult> {
  const b = bridge();
  if (!b || typeof b.knowledgePreview !== 'function') {
    throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  }
  return b.knowledgePreview({ document_id });
}

/** K1：把一条原文知识登记为候选（只写 ProposalRecord，确认前不进对象桶） */
export async function proposeKnowledgeUnit(input: {
  source_document_id: string; source_digest: string; content: string; knowledge_kind?: string;
  line_number?: number | null; paragraph_index?: number | null; char_position?: number | null; excerpt?: string;
}, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('ProposeKnowledgeUnit', input as unknown as Record<string, unknown>, opts);
  return { ...r, proposal: (r as unknown as { proposal?: Record<string, unknown> }).proposal ?? null };
}

/** K1/K3：确认候选并晋升 knowledge_unit（ProposalRecord→confirmed + 对象写入 + 事件，同一事务） */
export async function confirmKnowledgeUnit(input: { proposal_id: string }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('ConfirmKnowledgeUnit', input as unknown as Record<string, unknown>, opts);
  return { ...r, unit: r.objects.find((o) => o.type === 'knowledge_unit') ?? null };
}

/** K1：拒绝知识候选（只做 ProposalRecord 状态转移，不晋升） */
export async function rejectKnowledgeUnit(input: { proposal_id: string; reason?: string | null }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('RejectKnowledgeUnit', input as unknown as Record<string, unknown>, opts);
  return { ...r, proposal: (r as unknown as { proposal?: Record<string, unknown> }).proposal ?? null };
}

/** K2：创建知识集合 */
export async function createKnowledgeCollection(input: { title: string; description?: string }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('CreateKnowledgeCollection', input as unknown as Record<string, unknown>, opts);
  return { ...r, collection: r.objects.find((o) => o.type === 'knowledge_collection') ?? null };
}

/** K2：把知识单元加入集合（重复加入幂等） */
export async function addKnowledgeUnitToCollection(input: { collection_id: string; knowledge_unit_id: string }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('AddKnowledgeUnitToCollection', input as unknown as Record<string, unknown>, opts);
  return { ...r, collection: r.objects.find((o) => o.type === 'knowledge_collection') ?? null };
}

/** K2：把知识单元移出集合 */
export async function removeKnowledgeUnitFromCollection(input: { collection_id: string; knowledge_unit_id: string }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('RemoveKnowledgeUnitFromCollection', input as unknown as Record<string, unknown>, opts);
  return { ...r, collection: r.objects.find((o) => o.type === 'knowledge_collection') ?? null };
}

/** K4：记录知识实践证据（只接受 active 已确认知识 + done 行动 + 属于该行动的 active 复盘） */
export async function recordKnowledgePractice(input: {
  knowledge_unit_id: string; action_id: string; reflection_id: string; practice_result: string;
  applicable_context?: string; practice_status: 'tried' | 'contextually_effective' | 'revised_by_evidence';
}, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('RecordKnowledgePractice', input as unknown as Record<string, unknown>, opts);
  return { ...r, practice: r.objects.find((o) => o.type === 'knowledge_practice') ?? null };
}

/** B1：把 target 登记为 anchor 知识的反证（两者都须 active+confirmed；幂等追加 counter_evidence_ids） */
export async function addKnowledgeCounterEvidence(input: { anchor_unit_id: string; target_unit_id: string }, opts: CreateActionOpts = {}) {
  const r = await runReflectionCommand('AddKnowledgeCounterEvidence', input as unknown as Record<string, unknown>, opts);
  return { ...r, unit: r.objects.find((o) => o.type === 'knowledge_unit') ?? null };
}

/** 步 4A 只读：知识工作台快照（候选 + 知识/集合/实践 + 行动复盘出处），供冷重启读回 */
export interface KnowledgeWorkbenchSnapshot {
  ok: boolean;
  proposals: Record<string, unknown>[];
  documents: Record<string, unknown>[];
  units: Record<string, unknown>[];
  collections: Record<string, unknown>[];
  practices: Record<string, unknown>[];
  actions: Record<string, unknown>[];
  reflections: Record<string, unknown>[];
  /** P13：个人认识（model）只读清单；旧档没有时为空数组。 */
  models?: Record<string, unknown>[];
  /** P4/P10：问题清单（工作台要能「打开同一个问题」，而不是永远取最新一条）。 */
  questions?: Record<string, unknown>[];
  /** P4/P10：枝条上的判断（insight 候选），用于把修订串成一条链。 */
  insights?: Record<string, unknown>[];
}
export interface KnowledgeInsights {
  ok: boolean;
  generation: number;
  anchor_unit_id: string | null;
  relations: KnowledgeRelationCandidate[];
  opportunities: KnowledgeOpportunity[];
  context_draft: KnowledgeContextDraft | null;
  context_draft_error: string | null;
}
export async function getKnowledgeInsights(
  input: { anchor_unit_id?: string; context_selected_ids?: string[] },
): Promise<KnowledgeInsights> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = await b.command({ command: 'GetKnowledgeInsights', scope: 'local', input: input ?? {} });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', res.message ?? '读取知识关系与情境草案失败');
  const r = res as unknown as KnowledgeInsights;
  return {
    ok: true,
    generation: typeof r.generation === 'number' ? r.generation : 0,
    anchor_unit_id: r.anchor_unit_id ?? null,
    relations: r.relations ?? [],
    opportunities: r.opportunities ?? [],
    context_draft: r.context_draft ?? null,
    context_draft_error: r.context_draft_error ?? null,
  };
}
export async function getKnowledgeWorkbenchSnapshot(): Promise<KnowledgeWorkbenchSnapshot> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = await b.command({ command: 'GetKnowledgeWorkbenchSnapshot', scope: 'local', input: {} });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', res.message ?? '读取知识工作台快照失败');
  const r = res as unknown as KnowledgeWorkbenchSnapshot;
  return {
    ok: true,
    proposals: r.proposals ?? [],
    documents: r.documents ?? [],
    units: r.units ?? [],
    collections: r.collections ?? [],
    practices: r.practices ?? [],
    actions: r.actions ?? [],
    reflections: r.reflections ?? [],
    models: r.models ?? [],
    questions: r.questions ?? [],
    insights: r.insights ?? [],
  };
}

/** M4 Step 4C：Context Package 交接边界（只读预览；停在交接点，M5 AgentRuntime 才负责真正执行） */
/** M6A A2 closeout P0-1：预览时主进程附带的活体投影承诺（renderer 只见承诺，不见正文）。 */
export interface AgentProjectionCommitmentView {
  projection_commitment: string;
  byte_count: number;
  entry_count: number;
  blocked_count: number;
  /** 原始请求 ID 集（锚点+选中项去重有序）——expected_delivered_ids 的 CAS 口径。 */
  requested_ids: string[];
  /** 实际获得正文投影的 ID 集（=entries），blocked/容器不在内——仅供展示，不作 CAS 口径。 */
  delivered_ids: string[];
}
export interface SceneRunScopeFilteredOutView {
  object_id: string;
  title: string;
  reason: string;
}
export interface SceneRunScopePreviewView {
  /** 经实例授权校验 + 绑定能力过滤后真正参与外发的 ID 集（启动必须用这一份）。 */
  effective_selected_ids: string[];
  /** 本次预览真正调用过的绑定能力（过滤器实际执行时才有）。 */
  invoked_capability_ids: string[];
  /** 被绑定能力剔除的对象（界面要在启动前如实展示剔除了哪一条、为什么）。 */
  filtered_out: SceneRunScopeFilteredOutView[];
  /** P12 / 2A：来源授权摘要（版本/范围/计数/digest，不含正文）。 */
  source_context?: Array<{
    source_id: string;
    version: string;
    scopes: string[];
    item_count: number;
    constraint_count: number;
    digest: string;
  }>;
  /** P13：个人认识授权摘要（版本/范围/证据计数/digest，不含正文）。 */
  model_context?: Array<{
    model_id: string;
    version: number;
    dimension: string;
    scope: string | null;
    content_digest: string;
    supporting_evidence_ids: string[];
    counter_evidence_count: number;
    reason: string;
  }>;
  /** P13 收口卡 2：一条由已授权且适用的认识实际推导的本地建议（只给用户看，不外发）。 */
  model_suggestion?: {
    model_id: string;
    version: number;
    dimension: string;
    scope: string | null;
    suggestion: string;
    applicability_reason: string;
    content_digest: string;
    supporting_evidence_ids: string[];
  } | null;
}
export interface ScenePreviewReceiptView {
  /** 主进程签发的短期预览依据 id（scp-…）。启动必须带它，一次只能用一次。 */
  preview_id: string;
  expires_at: string;
  instance_revision: number;
}
export interface KnowledgeContextPackagePreviewResult {
  ok: boolean;
  generation: number;
  context_package: ContextPackagePreview | null;
  agent_projection?: AgentProjectionCommitmentView | null;
  /** 场景实例参与时才有：授权/过滤口径的唯一权威结果（P2-2 二次收口第 2 项）。 */
  scene_scope?: SceneRunScopePreviewView | null;
  /** 场景实例参与时才有：主进程签发的预览依据（P2-2 四次收口）。 */
  scene_preview?: ScenePreviewReceiptView | null;
}
export async function getKnowledgeContextPackagePreview(
  input: {
    purpose: ContextPackagePurpose;
    anchor: { type: 'knowledge_unit' | 'knowledge_collection'; id: string };
    selected_ids?: string[];
    /** 场景实例身份：带上则主进程按实例授权校验出处、按绑定能力过滤，口径与启动一致。 */
    scene_instance_id?: string | null;
    /** 本次请求的能力（= 实例绑定能力集），主进程据此执行过滤器并记录实际调用。 */
    capability_ids?: string[];
  },
): Promise<KnowledgeContextPackagePreviewResult> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程文件数据通道');
  const res = await b.command({ command: 'GetKnowledgeContextPackagePreview', scope: 'local', input });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_WRITE_FAILED', res.message ?? '生成参考范围预览失败');
  const r = res as unknown as KnowledgeContextPackagePreviewResult;
  return {
    ok: true,
    generation: typeof r.generation === 'number' ? r.generation : 0,
    context_package: r.context_package ?? null,
    agent_projection: r.agent_projection ?? null,
    scene_scope: r.scene_scope ?? null,
    scene_preview: r.scene_preview ?? null,
  };
}

/**
 * M5B：互动学习室（OpenMAIC 真实引擎 PoC）场景编排客户端。
 * 票据/会话/Worker 句柄/vendor 路径都是主进程私有，renderer 只见这些视图对象。
 */
export interface SceneOutlineView {
  id: string;
  type: string;
  title: string;
  description: string;
  key_points: string[];
  order: number;
}

export interface WorldSignalView {
  version: string;
  signal_id: string;
  topic: string;
  title: string;
  summary_or_excerpt: string;
  provider: string;
  original_source_url: string;
  published_at: string | null;
  observed_at: string;
  freshness_state: 'fresh' | 'recent' | 'stale';
  source_kind: 'news' | 'research' | 'social' | 'aggregator' | 'official';
  statement_kind: 'factual_report' | 'opinion' | 'analysis' | 'system_inference';
}

export interface SceneConnectorEvidenceView {
  provider: string;
  endpoints: string[];
  observed_at: string;
  item_count: number;
  /** 旧版（World Monitor 匿名会话）回执才携带；官方公开来源连接器无凭据语义。 */
  session_kind?: 'anonymous_session' | 'user_key';
}

export interface SceneCandidateView {
  candidate_id: string;
  candidate_type: 'learning_outline' | 'action_step' | 'world_signal';
  title: string;
  summary: string;
  outline: SceneOutlineView | null;
  evidence: { facts: string[]; inferences: string[] };
  source_refs: string[];
  selection_commitment: string;
  generation: number;
  engine: { kind: string; project_id: string; commit_sha: string; adapter_version: string };
  expires_at: string | null;
  status: 'pending';
  simulated: false;
  world_signal?: WorldSignalView;
}

export interface SceneWorkerEvidenceView {
  pid: number;
  project_id: string;
  commit_sha: string;
  adapter_version: string;
  components: string[];
}

/** M5D 交接证据（回执用；ID+commitment+来源回指，无正文）。 */
export interface SceneHandoffEvidenceView {
  handoff_id: string;
  ticket_id: string;
  commitment: string;
  signal_id: string;
  provider: string;
  source_scene_id: string;
  source_scene_session_id: string;
  source_run_id: string;
  source_candidate_id: string;
}

export interface SceneReceiptView {
  version: string;
  run_id: string;
  scene_id: string;
  scene_session_id: string;
  status: 'completed' | 'cancelled' | 'failed' | 'expired';
  started_at: string;
  finished_at: string;
  audit_ids: number[];
  candidates_emitted: number;
  candidates_accepted: number;
  candidates_rejected: number;
  tickets_issued: number;
  tickets_consumed: number;
  tickets_revoked: number;
  worker_evidence: SceneWorkerEvidenceView | null;
  connector_evidence?: SceneConnectorEvidenceView | null;
  handoff_evidence?: SceneHandoffEvidenceView | null;
  error_code: string | null;
  temporary_permissions_revoked: true;
}

export interface SceneRunView {
  ok: true;
  run_id: string;
  session_id: string;
  status: string;
  scene_id: string;
  purpose: string;
  anchor_unit_id?: string;
  context_package?: {
    selection_commitment: string;
    generation: number;
    anchor_id: string;
    selected_count: number;
    blocked_items: Array<{ object_id: string; reason_code: string }>;
  };
  candidates: SceneCandidateView[];
  decisions: { accepted: string[]; rejected: string[] };
  worker_evidence: SceneWorkerEvidenceView | null;
  connector_evidence?: SceneConnectorEvidenceView | null;
  scene_draft?: SceneDraftView | null;
  handoff?: { handoff_id: string; ticket_id: string; commitment: string; signal: { title: string; provider: string; original_source_url: string; published_at: string | null; observed_at: string; freshness_state: string; freshness_basis: string } };
  error_code: string | null;
  audit_ids: number[];
  projection?: {
    delivered_count: number;
    blocked_items: Array<{ object_id: string; reason_code: string }>;
  };
  world?: { topic: string; time_window: string; domains: string[]; selection_commitment: string };
}

export interface SceneDescribeView {
  ok: true;
  scene: {
    scene_id: string;
    title: string;
    entry_type: string;
    allowed_purposes: string[];
    max_candidates: number;
    memory: { temporary_only: boolean; writes_long_term: boolean };
    forbidden_reads: string[];
  };
  capability: {
    capability_id: string;
    version: string;
    category: string;
    read_scopes: string[];
    write_scopes: string[];
    network_access: { enabled: boolean };
    model: string;
  };
  sandbox: {
    engine_artifacts: string;
    fs_read: string[];
    fs_write: string[];
    child_process: string;
    worker_threads: string;
    network: string;
  };
  engine: {
    kind: string;
    project_id: string;
    commit_sha: string;
    version: string;
    adapter_version: string;
    vendor_configured: boolean;
  };
}

/** ScenePreview（第二次短收口 P0-2）：启动前投影预算——用户点击"开始"前即可见送达/阻断与字节数。 */
export interface ScenePreviewView {
  ok: true;
  scene_id: string;
  context_package: {
    selection_commitment: string;
    generation: number;
    anchor_id: string;
    selected_count: number;
    blocked_items: Array<{ object_id: string; reason_code: string }>;
  };
  projection: {
    delivered_ids: string[];
    delivered_count: number;
    blocked_items: Array<{ object_id: string; reason_code: string }>;
    total_bytes: number;
    max_bytes: number;
  };
}

/** 场景命令信封（M5D closeout P0-1）：写类命令必须随 IPC 顶层携带 CAS/幂等字段。 */
export interface SceneCommandOpts {
  /** 乐观并发基线：与主进程 store.getGeneration() 比对，过期返回 ERR_VERSION_CONFLICT。 */
  baseGeneration?: number;
  /** 提交幂等键：同键同内容回放首次回执；同键异内容 ERR_IDEMPOTENCY_CONFLICT。 */
  idempotencyKey?: string;
}

async function sceneCommand(command: string, input: Record<string, unknown>, opts?: SceneCommandOpts): Promise<unknown> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程场景通道');
  const res = await b.command({
    command,
    scope: 'local',
    input,
    ...(opts?.baseGeneration !== undefined ? { baseGeneration: opts.baseGeneration } : {}),
    ...(opts?.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
  });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_SCENE_INTERNAL', res.message ?? '场景命令失败');
  return res;
}

export function sceneDescribe(): Promise<SceneDescribeView> {
  return sceneCommand('SceneDescribe', {}) as Promise<SceneDescribeView>;
}

export function scenePreview(input: {
  scene_id: string;
  anchor_unit_id: string;
  selected_ids: string[];
}): Promise<ScenePreviewView> {
  return sceneCommand('ScenePreview', input) as Promise<ScenePreviewView>;
}

export function sceneStart(input: {
  scene_id: string;
  /** M5B CP 模式：显式选择材料。 */
  anchor_unit_id?: string;
  selected_ids?: string[];
  /** M5D 交接模式：一次性票据即凭据（与 anchor/投影 CAS 二选一）。 */
  handoff_ticket_id?: string;
  /** 预览凭据（closeout P0-1）：用户确认过的预览身份，主进程重算后做 CAS 比对。 */
  expected_commitment?: string;
  expected_generation?: number;
  /** 投影 CAS（第二次短收口 P0-2）：预览确认的送达集合必须与执行投影完全一致。 */
  expected_projection?: { delivered_ids: string[] };
  /** M5C 世界舱 CAS 字段（经 sceneWorldStart 传入）。 */
  expected_topic?: string;
  expected_time_window?: string;
  expected_domains?: string[];
}): Promise<SceneRunView> {
  return sceneCommand('SceneStart', input) as Promise<SceneRunView>;
}

export function sceneStatus(input: { run_id: string }): Promise<SceneRunView> {
  return sceneCommand('SceneStatus', input) as Promise<SceneRunView>;
}

export function sceneDecide(input: { run_id: string; candidate_id: string; decision: 'accept' | 'reject' }): Promise<SceneRunView> {
  return sceneCommand('SceneDecide', input) as Promise<SceneRunView>;
}

export function sceneCancel(input: { run_id: string }): Promise<SceneRunView> {
  return sceneCommand('SceneCancel', input) as Promise<SceneRunView>;
}

export function sceneExit(input: { run_id: string }): Promise<{ ok: true; receipt: SceneReceiptView }> {
  return sceneCommand('SceneExit', input) as Promise<{ ok: true; receipt: SceneReceiptView }>;
}

/** M5C 世界舱预览：只读，返回联网范围与预览承诺，不建会话、不签票据、零网络请求。 */
export interface SceneWorldPreviewView {
  ok: true;
  scene_id: 'world-cabin';
  purpose: 'world_exploration';
  generation: number;
  world: {
    scene_id: string;
    purpose: string;
    topic: string;
    time_window: string;
    domains: string[];
    max_items: number;
    display_max: number;
    selection_commitment: string;
    requires_credentials: boolean;
    credential_note: string;
    data_retention: string;
    request_shape: { method: string; param_kind: string; max_items: number; max_bytes: number };
  };
}

export function sceneWorldPreview(input: { scene_id: string; time_window?: string }): Promise<SceneWorldPreviewView> {
  return sceneCommand('ScenePreview', input) as Promise<SceneWorldPreviewView>;
}

/** M5C 世界舱启动：五重预览 CAS（commitment/generation/topic/time_window/domains）。 */
export function sceneWorldStart(input: {
  scene_id: string;
  time_window: string;
  expected_commitment: string;
  expected_generation: number;
  expected_topic: string;
  expected_time_window: string;
  expected_domains: string[];
}): Promise<SceneRunView> {
  return sceneCommand('SceneStart', input) as Promise<SceneRunView>;
}

// ── M5D：跨场景交接与行动草稿 ──

export interface SceneHandoffRequestResult {
  ok: true;
  ticket_id: string;
  expires_at: string;
  handoff_id: string;
  commitment: string;
  preview: {
    title: string;
    provider: string;
    original_source_url: string;
    published_at: string | null;
    observed_at: string;
    freshness_state: string;
    freshness_basis: string;
  };
}

/** 确认一：用户在世界舱选择一条信号，签发一次性跨场景交接票据（零业务写入）。 */
export function sceneHandoffRequest(input: { scene_id: string; run_id: string; candidate_id: string }): Promise<SceneHandoffRequestResult> {
  return sceneCommand('SceneHandoffRequest', input) as Promise<SceneHandoffRequestResult>;
}

export interface SceneDraftView {
  draft_id: string;
  run_id: string;
  session_id: string;
  candidate_id: string;
  /** M5D closeout（P0-1）：renderer 冻结该代次，确认时随信封上送做 CAS。 */
  generation: number;
  citation_title: string;
  citation: {
    version: number;
    signal_id: string;
    provider: string;
    original_source_url: string;
    published_at: string | null;
    observed_at: string;
    source_kind: string;
    statement_kind: string;
    freshness_basis: string;
  };
  action: { title: string; description: string; due_date: string | null; action_kind: string; execution_mode: string };
  created_at: string;
  /** 主进程字段名为 confirmed（已消费即已确认）。 */
  confirmed: boolean;
}

export function sceneDraftUpdate(input: { scene_draft_id: string; action?: Partial<SceneDraftView['action']> }): Promise<{ ok: true; scene_draft: SceneDraftView }> {
  return sceneCommand('SceneDraftUpdate', input) as Promise<{ ok: true; scene_draft: SceneDraftView }>;
}

export interface SceneConfirmActionDraftResult {
  ok: true;
  action_id: string | null;
  citation_document_id: string;
  reused_citation: boolean;
  existing?: boolean;
  /** 幂等命中回放（响应丢失后的原键重试）标记。 */
  replay?: boolean;
}

/**
 * 确认三：保存来源引用并创建真实行动（主进程原子事务；出处由主进程冻结状态读取）。
 * M5D closeout（P0-1）：baseGeneration + idempotencyKey 必填且走 IPC 顶层信封——
 * 同一草稿冻结同一提交键（scene-confirm-<draft_id>）与提交代次，双击/丢响应重试
 * 返回首次成功语义，同键异内容返回 ERR_IDEMPOTENCY_CONFLICT。
 */
export function sceneConfirmActionDraft(
  input: {
    scene_draft_id: string;
    title?: string;
    description?: string;
    due_date?: string | null;
    action_kind?: string;
    execution_mode?: string;
  },
  opts: { baseGeneration: number; idempotencyKey: string },
): Promise<SceneConfirmActionDraftResult> {
  return sceneCommand('ConfirmSceneActionDraft', input, opts) as Promise<SceneConfirmActionDraftResult>;
}

// ── M5D closeout（P0-3）：学习室在启动前必须展示“实际将发送给 Worker”的权威预览 ──

export interface SceneHandoffPreviewView {
  ok: true;
  scene_id: string;
  purpose: 'external_signal_learning';
  ticket: { ticket_id: string; expires_at: string; consumed_at: string | null; revoked: boolean };
  commitment: string;
  signal: {
    title: string;
    summary_or_excerpt: string;
    provider: string;
    original_source_url: string;
    published_at: string | null;
    observed_at: string;
    freshness_state: string;
    freshness_basis: string;
    source_kind: string;
    statement_kind: string;
  };
}

/** 确认二前半：按票据读取权威交接预览（含 summary_or_excerpt），只读、不消费票据。 */
export function sceneHandoffPreview(input: { scene_id: string; handoff_ticket_id: string }): Promise<SceneHandoffPreviewView> {
  return sceneCommand('ScenePreview', input) as Promise<SceneHandoffPreviewView>;
}

/**
 * M6A A2：受控思辨（实验）—— Trusted AgentRun Broker 客户端。
 * renderer 只提交「选择意图」（purpose/anchor/selected_ids/expected_*）；
 * 票据、工具白名单、模型路由、Worker 句柄全部留在主进程。
 */
export interface AgentRunCandidateView {
  candidate_id: string;
  type: string;
  title: string;
  statement_kind: string;
  source_object_ids: string[];
  status: string;
  expires_at: string;
}

export interface AgentRunModelStatsView {
  started: number;
  completed: number;
  aborted: number;
  late_discarded: number;
}

export interface AgentRunSummaryView {
  run_id: string;
  status: 'running' | 'completed' | 'stopped' | 'cancelled' | 'failed' | 'termination_pending';
  purpose: string;
  anchor: { type: string; id: string };
  generation: number;
  selection_commitment: string;
  delivered_ids: string[];
  blocked_items: { object_id: string; reason_code: string }[];
  projection_commitment: string;
  projection_bytes: number;
  projection_entry_count: number;
  projection_blocked_count: number;
  capability_audit_id: number | null;
  ticket_consumed: boolean;
  candidates: AgentRunCandidateView[];
  rejected_candidate_count: number;
  rejected_reasons: { candidate_id: string; reason_code: string }[];
  permission_denials: { type: string; need: string; reason: string }[];
  tool_calls: number;
  steps: { provider_requests: number; tool_calls: number };
  worker_pid: number | null;
  model_stats: AgentRunModelStatsView | null;
  error_code: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number;
  /** W1 最后一轮：运行实际使用的模型路线（真实 provider 仅限已确认场景运行）。 */
  model_mode?: 'real_provider' | 'deterministic_gateway_double';
  /** 场景工作台任务指令快照（需求文本/能力/期望产物）。 */
  task_directive?: { request_text: string; capability_ids: string[]; expected_output: string };
}

export interface AgentRunStartInput {
  purpose: ContextPackagePurpose;
  anchor: { type: 'knowledge_unit' | 'knowledge_collection'; id: string };
  selected_ids?: string[];
  /** 预览时拿到的 selection_commitment（CAS：提交时主进程重算比对）。 */
  expected_commitment: string;
  /** 预览时拿到的活体投影承诺（CAS：正文变化即拒绝启动）。 */
  expected_projection_commitment: string;
  /** 预览时的知识库代次（CAS）。 */
  expected_generation: number;
  /** 预览时实际送达的对象 ID（CAS：擦除/失效即拒绝启动）。 */
  expected_delivered_ids: string[];
  /**
   * 场景工作台 W1：任务指令（需求文本+所选能力+期望产物）。
   * 主进程逐字段校验；能力必须在注册表内且启用（未登记/停用 → 零启动）。
   */
  task_directive?: {
    request_text: string;
    capability_ids: string[];
    expected_output?: 'deliberation_note' | 'action_step_draft';
  };
  /**
   * 场景工作台 W1（评审 4 轮卡）：主进程签发的运行确认单 id（ScenarioConfirmRun 签发）。
   * action_step_draft 运行必填——主进程核验事实一致并单次消费；缺失/不符 → 拒绝且外发为零。
   */
  scenario_confirmation_id?: string;
  /**
   * W4 补验收口 1：发起运行的工作台会话 ID。主进程据此把 run_id 绑定到具体会话实例，
   * 放弃（WorkbenchSessionAbandon）前核对绑定——同窗口同名需求的另一个会话
   * 不能用错对方的 run_id 终止运行（错绑 → ERR_AGENT_RUN_MISMATCH）。
   * 该字段由主进程在 AgentRunStart 分发层剥离，不进入 Broker/内核契约。
   */
  workbench_session_id?: string | null;
  /**
   * P2-2 长期场景实例：本次运行归属的场景实例 ID。主进程据此核验实例相位、
   * 做运行前复核（能力版本/资料来源），并把 run_id → 实例的归属登记进台账；
   * 运行终态时把摘要写进该实例的运行历史。该字段由主进程分发层剥离，
   * 不进入 Broker/内核契约。
   */
  scene_instance_id?: string | null;
  /**
   * P2-2 四次收口：主进程签发的场景预览依据 id（scp-…）。
   * 场景运行必须带它，且只能带「本实例、当前配置修订、本窗口、本次实际送达范围」
   * 那一次签发的依据；缺省/过期/已消费/已作废/不符一律在运行创建前拒绝。
   * 同样由主进程分发层剥离，不进入 Broker/内核契约。
   */
  scene_preview_id?: string | null;
}

export interface AgentRunBrokerStatusView {
  runtime: string;
  adapter_version: string;
  capability_id: string;
  active_runs: unknown[];
  tickets_outstanding: number;
  runs_total: number;
}

async function agentRunCommand(command: 'AgentRunStart' | 'AgentRunStatus' | 'AgentRunCancel', input?: Record<string, unknown>): Promise<unknown> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程 AgentRun 通道');
  const res = await b.command({ command, scope: 'local', input: input ?? {} });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_AGENT_BROKER_FAILED', res.message ?? '受控思辨命令失败');
  return res;
}

export async function agentRunStart(input: AgentRunStartInput): Promise<AgentRunSummaryView> {
  const res = (await agentRunCommand('AgentRunStart', input as unknown as Record<string, unknown>)) as { ok: true; run: AgentRunSummaryView };
  return res.run;
}

export async function agentRunStatus(): Promise<AgentRunBrokerStatusView> {
  const res = (await agentRunCommand('AgentRunStatus')) as { ok: true; broker: AgentRunBrokerStatusView };
  return res.broker;
}

/** P0-2：单运行实时状态（AgentRunStatus 带 run_id）——UI 轮询至终态再展示候选/回执。 */
export async function agentRunRunStatus(runId: string, sceneInstanceId?: string): Promise<AgentRunSummaryView> {
  // P2-2 定向收口（第 2 项）：场景运行的状态读取要带上实例身份，
  // 主进程按登记的归属核对——另一个实例不能读别人的运行。
  const input: Record<string, unknown> = { run_id: runId };
  if (sceneInstanceId) input.scene_instance_id = sceneInstanceId;
  const res = (await agentRunCommand('AgentRunStatus', input)) as { ok: true; run: AgentRunSummaryView };
  return res.run;
}

export async function agentRunCancel(runId?: string, sceneInstanceId?: string): Promise<boolean> {
  // 同上：取消也带实例身份，归属不符时主进程直接拒绝（不终止别人的运行）。
  const input: Record<string, unknown> = {};
  if (runId) input.run_id = runId;
  if (sceneInstanceId) input.scene_instance_id = sceneInstanceId;
  const res = (await agentRunCommand('AgentRunCancel', input)) as { ok: true; cancelled: boolean };
  return res.cancelled;
}

// ── 场景工作台 W1：从一句需求到可确认工作台（只读推荐与装配；零模型调用）──

export interface ScenarioMaterialView {
  object_id: string;
  object_type: string;
  title: string;
  reason: string;
}

export interface ScenarioCapabilityView {
  capability_id: string;
  name: string;
  category: string;
  reason: string;
}

export interface ScenarioRecommendationScanView {
  total: number;
  knowledge_units: number;
  documents: number;
  collections: number;
  practices: number;
  matched: number;
}

export interface ScenarioRecommendationView {
  request_text: string;
  scan?: ScenarioRecommendationScanView;
  materials: ScenarioMaterialView[];
  capabilities: ScenarioCapabilityView[];
  generated_at: string;
}

export interface ScenarioWorkbenchView {
  request_text: string;
  purpose: 'practice_planning';
  anchor: { type: 'knowledge_unit' | 'knowledge_collection'; id: string; title: string };
  materials: { object_id: string; object_type: string; title: string }[];
  capabilities: { capability_id: string; name: string; category: string }[];
  expected_output: 'action_step_draft';
  generated_at: string;
}

/** 需求 → 推荐材料与已启用能力（确定性关键词匹配，带「为什么推荐」）。 */
export async function scenarioRecommend(requestText: string): Promise<ScenarioRecommendationView> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程场景工作台通道');
  const res = await b.command({ command: 'ScenarioRecommend', scope: 'local', input: { request_text: requestText } });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_SCENARIO_INTERNAL', res.message ?? '场景推荐失败');
  return (res as { ok: true; recommendation: ScenarioRecommendationView }).recommendation;
}

/** 按勾选装配工作台视图（校验材料/能力存在与可用性，选定 Context Package 锚点）。 */
export async function scenarioAssemble(input: {
  request_text: string;
  selected_material_ids: string[];
  selected_capability_ids: string[];
  anchor_id?: string;
}): Promise<ScenarioWorkbenchView> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程场景工作台通道');
  const res = await b.command({ command: 'ScenarioAssemble', scope: 'local', input });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_SCENARIO_INTERNAL', res.message ?? '场景装配失败');
  return (res as { ok: true; workbench: ScenarioWorkbenchView }).workbench;
}

// ── 场景工作台 W1（评审 4 轮卡）：主进程签发的运行确认单 + 能力实际参与结果 ──

export interface ScenarioCapabilityEffectView {
  capability_id: string;
  filtered_out: { object_id: string; title: string; reason: string }[];
  kept_ids: string[];
}

export interface ScenarioConfirmationView {
  confirmation_id: string;
  issued_at: string;
  expires_at: string;
  /** 评审 5 轮卡：确认单绑定全部运行事实（需求/能力/知识/最终锚点/窗口/会话/最终投影承诺/模型路由承诺）。
   *  四轮卡：workbench_session_id 是运行归属——启动复核、放弃只认这条绑定。 */
  facts: {
    request_text: string;
    capability_ids: string[];
    knowledge_ids: string[];
    anchor: { type: 'knowledge_unit' | 'knowledge_collection'; id: string };
    window_id: number;
    session_id: string;
    workbench_session_id: string;
    projection_commitment: string;
    model_route_commitment?: string;
  };
}

/** 主进程实际解析的模型路由（W1 最后一轮：预览展示与确认单绑定同一事实）。 */
export interface ScenarioModelRouteView {
  ok: boolean;
  provider?: string;
  model?: string;
  endpoint?: string;
  local?: boolean;
  fallback?: 'deterministic_gateway_double';
  reason?: string;
}

/**
 * P11 第四轮收口（卡 2）：外部能力真执行的九字段证据。
 * 只含版本/摘要/规模/样本，不含知识正文——回执可核对，但不复制正文。
 */
export interface ExternalCapabilityEvidenceView {
  capability_id: string;
  capability_version: string;
  artifact_sha256: string;
  rule_version: string;
  token_count: number;
  source_char_count: number;
  removed_token_count: number;
  removed_sample: string[];
  kept_digest: string;
}

export interface ScenarioConfirmRunResult {
  confirmation: ScenarioConfirmationView;
  capability_effects: ScenarioCapabilityEffectView | null;
  effective_knowledge_ids: string[];
  /** 主进程实际路由：ok=true 时真实模型可用（仍需授权门），否则确定性回退。 */
  model_route: ScenarioModelRouteView;
  /** P11 第四轮收口（卡 2）：W4 确认分支真执行外部能力的可核验证据。 */
  external_capability_evidence?: ExternalCapabilityEvidenceView[];
}

/**
 * 启动前确认：主进程活体核验最终勾选（材料仍 active、能力已登记且启用），
 * deterministic-filter 实际处理本次将外发的知识正文（过滤结果回显工作台），
 * 按最终知识集签发一次性确认单（10 分钟有效）。
 */
export async function scenarioConfirmRun(input: {
  request_text: string;
  capability_ids: string[];
  knowledge_ids: string[];
  anchor?: { type: 'knowledge_unit' | 'knowledge_collection'; id: string };
  /** 四轮卡：签发时绑定发起运行的工作台会话（缺绑定 → 主进程拒绝签发）。 */
  workbench_session_id?: string | null;
}): Promise<ScenarioConfirmRunResult> {
  const b = bridge();
  if (!b) throw new DataCommandError('ERR_UNAVAILABLE', '当前环境没有主进程场景工作台通道');
  const res = await b.command({ command: 'ScenarioConfirmRun', scope: 'local', input });
  if (!res.ok) throw new DataCommandError(res.code ?? 'ERR_SCENARIO_INTERNAL', res.message ?? '场景确认失败');
  return (res as { ok: true } & ScenarioConfirmRunResult);
}
