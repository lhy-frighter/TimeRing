/**
 * scene-synthesis — P8 跨场景多视角汇总（客户端读模型与命令封装）。
 *
 * 契约 docs/MULTI-SCENE-SYNTHESIS-CONTRACT.md v1：汇总存独立文件
 * growth-data/scene-synthesis.json（主进程单一写者），不进 kernel 正式对象账本，
 * 也不进 portable 导出。
 *
 * 本模块只做三件事：
 *   1. 类型（与 kernel scene-synthesis.ts 的 strict Schema 对齐，只读视图）；
 *   2. 稳定命令封装（synthesis_id 由主进程按问题文本 + 场景组合确定性派生）；
 *   3. 纯展示辅助（不可用原因、失效原因、张力、采纳条目的文案）。
 *
 * 三条边界（与主进程注释同源，改这里之前先读契约）：
 *   - 不新起场景运行：汇总只读既有运行摘要；要跑场景请到「场景」页。
 *   - 视角卡只存引用与摘要截断，不存知识正文；活体状态每次读取重算。
 *   - 不替用户下结论：三类张力只并列，采纳是用户自己的选择。
 */

export type SynthesisRefState = 'live' | 'invalid';

export type SynthesisJudgmentSource = 'live' | 'snapshot';

export type SynthesisViewUnavailableReason =
  | 'no_run'
  | 'run_unbound'
  | 'instance_missing'
  | 'instance_closed';

export type SynthesisInvalidReason =
  | 'object_removed'
  | 'object_inactive'
  | 'sources_removed';

export type SynthesisTensionKind =
  | 'shared_evidence'
  | 'conflicting_status'
  | 'divergent_judgment';

export interface SynthesisEvidenceRef {
  object_id: string;
  object_type: string;
  title: string;
  state: SynthesisRefState;
  invalid_reason: SynthesisInvalidReason | null;
}

export interface SynthesisJudgment {
  candidate_id: string;
  statement_kind: string;
  title: string;
  summary_excerpt: string;
  source_object_ids: string[];
  state: SynthesisRefState;
  invalid_reason: SynthesisInvalidReason | null;
  judgment_source: SynthesisJudgmentSource;
}

export interface SynthesisLimitation {
  delivered_count: number;
  blocked_count: number;
  filtered_out_count: number;
  permission_denied_count: number;
  invoked_capability_ids: string[];
  error_code: string | null;
  note: string | null;
}

export interface SynthesisView {
  view_id: string;
  instance_id: string;
  instance_title: string;
  run_id: string | null;
  run_status: string | null;
  started_at: string | null;
  finished_at: string | null;
  receipt_available: boolean;
  evidence: SynthesisEvidenceRef[];
  judgment: SynthesisJudgment[];
  limitation: SynthesisLimitation;
  unavailable_reason: SynthesisViewUnavailableReason | null;
}

export interface SynthesisAdoptedRef {
  view_id: string;
  kind: 'evidence' | 'judgment';
  ref_id: string;
}

/** 用户为这个问题指定的「哪个场景用哪一次运行」。 */
export interface SynthesisRunBinding {
  instance_id: string;
  run_id: string;
  bound_at: string;
}

export interface SceneSynthesis {
  synthesis_id: string;
  question_text: string;
  question_id: string | null;
  instance_ids: string[];
  run_bindings: SynthesisRunBinding[];
  views: SynthesisView[];
  adopted_refs: SynthesisAdoptedRef[];
  adoption_note: string | null;
  revision: number;
  refreshed_at: string | null;
  created_at: string;
  updated_at: string;
}

/** 列表投影（不搬视角卡全文）。 */
export interface SynthesisListItem {
  synthesis_id: string;
  question_text: string;
  question_id: string | null;
  instance_count: number;
  view_count: number;
  adopted_count: number;
  revision: number;
  refreshed_at: string | null;
  updated_at: string;
}

export interface SynthesisTension {
  kind: SynthesisTensionKind;
  object_ids: string[];
  view_ids: string[];
  /** 面向用户的一句话（只含计数与类型，不含正文）——字段名与 kernel 的 SynthesisTensionSchema 一致。 */
  summary: string;
}

/**
 * 采纳条目解析结果。
 *
 * `state` 是**读取时**重算的活体状态：用户当初选了它，之后来源被擦 → 这里变 invalid，
 * 但条目仍留在 `adopted_refs` 里（自动移除会让用户以为从没选过）。
 */
export interface ResolvedAdoptedRef {
  view_id: string;
  kind: 'evidence' | 'judgment';
  ref_id: string;
  title: string;
  state: SynthesisRefState;
  invalid_reason: SynthesisInvalidReason | null;
}

interface CommandResult {
  ok?: boolean;
  code?: string;
  message?: string;
  [key: string]: unknown;
}

function gpCommand(): (cmd: {
  command: string;
  scope: string;
  input: unknown;
  idempotencyKey?: string;
}) => Promise<CommandResult> {
  const api = (globalThis as unknown as { electronAPI?: { gpData?: { command?: unknown } } }).electronAPI;
  const fn = api?.gpData?.command;
  if (typeof fn !== 'function') {
    throw new Error('暂时无法读取场景汇总，请在桌面应用中重试。');
  }
  return fn as (cmd: {
    command: string;
    scope: string;
    input: unknown;
    idempotencyKey?: string;
  }) => Promise<CommandResult>;
}

/** 统一命令封装：scope 固定 local；失败抛出带稳定码的错误，由调用方分流文案。 */
async function synthesisCommand(
  command: string,
  input: unknown,
  idempotencyKey?: string,
): Promise<CommandResult> {
  const resp = await gpCommand()({ command, scope: 'local', input, idempotencyKey });
  if (!resp || typeof resp !== 'object' || resp.ok !== true) {
    const err = new Error((resp && resp.message) || '汇总命令失败') as Error & { code?: string };
    err.code = (resp && resp.code) || 'ERR_SYNTHESIS_INTERNAL';
    throw err;
  }
  return resp as CommandResult;
}

export async function listSyntheses(): Promise<SynthesisListItem[]> {
  const resp = await synthesisCommand('SceneSynthesisList', {});
  return (resp.syntheses ?? []) as SynthesisListItem[];
}

export async function getSynthesis(synthesisId: string): Promise<{
  synthesis: SceneSynthesis;
  tensions: SynthesisTension[];
  adopted: ResolvedAdoptedRef[];
}> {
  const resp = await synthesisCommand('SceneSynthesisGet', { synthesis_id: synthesisId });
  return {
    synthesis: resp.synthesis as SceneSynthesis,
    tensions: (resp.tensions ?? []) as SynthesisTension[],
    adopted: (resp.adopted ?? []) as ResolvedAdoptedRef[],
  };
}

export async function createSynthesis(input: {
  questionText: string;
  instanceIds: string[];
  questionId?: string | null;
}): Promise<{ synthesis: SceneSynthesis; existing: boolean }> {
  // 幂等键由调用方给：同一问题同一组场景重复点「创建」应返回既有那份，而不是报重复。
  const key = `scene-synthesis:${input.questionText}:${input.instanceIds.join(',')}`;
  const resp = await synthesisCommand(
    'SceneSynthesisCreate',
    {
      question_text: input.questionText,
      instance_ids: input.instanceIds,
      question_id: input.questionId ?? null,
    },
    key,
  );
  return {
    synthesis: resp.synthesis as SceneSynthesis,
    existing: resp.existing === true,
  };
}

export async function refreshSynthesis(input: {
  synthesisId: string;
  baseRevision: number;
}): Promise<{
  synthesis: SceneSynthesis;
  tensions: SynthesisTension[];
  adopted: ResolvedAdoptedRef[];
}> {
  const resp = await synthesisCommand('SceneSynthesisRefresh', {
    synthesis_id: input.synthesisId,
    // 过期页面上的刷新不能覆盖别人刚写的结果。
    base_revision: input.baseRevision,
  });
  return {
    synthesis: resp.synthesis as SceneSynthesis,
    tensions: (resp.tensions ?? []) as SynthesisTension[],
    adopted: (resp.adopted ?? []) as ResolvedAdoptedRef[],
  };
}

/** 指定运行：整批覆盖（一次提交即当前全部绑定）。 */
export async function bindSynthesisRuns(input: {
  synthesisId: string;
  baseRevision: number;
  bindings: { instance_id: string; run_id: string }[];
}): Promise<{
  synthesis: SceneSynthesis;
  tensions: SynthesisTension[];
  adopted: ResolvedAdoptedRef[];
}> {
  const resp = await synthesisCommand('SceneSynthesisBindRuns', {
    synthesis_id: input.synthesisId,
    base_revision: input.baseRevision,
    bindings: input.bindings,
  });
  return {
    synthesis: resp.synthesis as SceneSynthesis,
    tensions: (resp.tensions ?? []) as SynthesisTension[],
    adopted: (resp.adopted ?? []) as ResolvedAdoptedRef[],
  };
}

export async function adoptSynthesisRefs(input: {
  synthesisId: string;
  baseRevision: number;
  adoptedRefs: SynthesisAdoptedRef[];
  adoptionNote?: string | null;
}): Promise<{
  synthesis: SceneSynthesis;
  adopted: ResolvedAdoptedRef[];
}> {
  const resp = await synthesisCommand('SceneSynthesisAdopt', {
    synthesis_id: input.synthesisId,
    base_revision: input.baseRevision,
    adopted_refs: input.adoptedRefs,
    adoption_note: input.adoptionNote ?? null,
  });
  return {
    synthesis: resp.synthesis as SceneSynthesis,
    adopted: (resp.adopted ?? []) as ResolvedAdoptedRef[],
  };
}

export async function deleteSynthesis(synthesisId: string): Promise<void> {
  await synthesisCommand('SceneSynthesisDelete', { synthesis_id: synthesisId });
}

/** 视角不可用原因的中文文案（`null` 表示可用，不调用）。 */
export const UNAVAILABLE_LABEL: Record<SynthesisViewUnavailableReason, string> = {
  no_run: '这个场景还没有已完成的运行',
  run_unbound: '这个场景跑过，但还没指定用哪一次运行',
  instance_missing: '这个场景已被删除',
  instance_closed: '这个场景已关闭',
};

/** 失效原因的中文文案。 */
export const INVALID_LABEL: Record<SynthesisInvalidReason, string> = {
  object_removed: '来源已擦除',
  object_inactive: '来源已归档或失效',
  sources_removed: '判断的出处都已不可用',
};

/** 三类张力的标题文案。 */
export const TENSION_LABEL: Record<SynthesisTensionKind, string> = {
  shared_evidence: '共享依据',
  conflicting_status: '状态不一致',
  divergent_judgment: '同依据不同说法',
};

/**
 * 张力的解释文案。
 *
 * 刻意只描述「机械事实」，不评价谁更可信——宪法 #3：不替用户下结论。
 */
export const TENSION_HINT: Record<SynthesisTensionKind, string> = {
  shared_evidence: '这几个场景看的是同一份材料，所以它们的说法可以放在一起比。',
  conflicting_status: '同一份材料在一个场景里还有效、在另一个里已失效——通常是授权范围不同或资料已漂移。',
  divergent_judgment: '同一份依据得出了不同说法。这里只并列，不判断哪个更对。',
};

export function unavailableLabel(reason: SynthesisViewUnavailableReason | null): string | null {
  return reason ? UNAVAILABLE_LABEL[reason] : null;
}

export function invalidLabel(reason: SynthesisInvalidReason | null): string | null {
  return reason ? INVALID_LABEL[reason] : null;
}

/** 场景标题：实例已删除时快照标题可能为空，给一个稳定占位。 */
export function viewTitle(view: SynthesisView): string {
  const t = (view.instance_title ?? '').trim();
  return t || '（未命名场景）';
}

/** 采纳条目的可读标签：`证据 · 标题` / `判断 · 标题`。 */
export function adoptedRefLabel(ref: ResolvedAdoptedRef): string {
  const kind = ref.kind === 'evidence' ? '证据' : '判断';
  const title = (ref.title ?? '').trim() || '（已失效，标题不可用）';
  return `${kind} · ${title}`;
}

/** 时间格式化：只显示到分钟，跨时区不改变日期语义（原串来自服务端 ISO）。 */
export function formatMoment(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
