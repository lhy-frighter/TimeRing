/**
 * scene-synthesis — P8 跨场景多视角汇总（纯函数，零 IO、零写入）。
 *
 * 设计要点（与 docs/MULTI-SCENE-SYNTHESIS-CONTRACT.md 一致）：
 * - 一次汇总 = 一份**可回看的记录**：用户点汇总那一刻看到什么，之后回看就是什么。
 *   所以视角卡存快照，只有「活体状态」在读取时重算（与 P5 证据集、P4 判断依据同构）。
 * - 只存引用、类型、标题与摘要截断——**不存知识正文、不存复盘原文**。
 *   来源失效时保留标题（用户要认得出这里原本是哪一条）、清空摘要（正文不再重复暴露）。
 * - 张力只做机械可判的三类（共享依据 / 状态不一致 / 同依据不同说法），
 *   不排序、不打分、不说谁更可信（宪法 #3：不替用户下结论）。
 */
import { z } from 'zod';

const uuidSchema = z.string().uuid();
const isoSchema = z.string().datetime();

export const SCENE_SYNTHESIS_VERSION = 'gp-scene-synthesis-v1';
export const SCENE_SYNTHESIS_MAX = 50;
export const SYNTHESIS_VIEW_MIN = 2;
export const SYNTHESIS_VIEW_MAX = 4;
export const SYNTHESIS_EVIDENCE_MAX = 40;
export const SYNTHESIS_JUDGMENT_MAX = 20;
export const SYNTHESIS_QUESTION_MAX = 500;
export const SYNTHESIS_NOTE_MAX = 2000;
export const SYNTHESIS_EXCERPT_MAX = 400;
export const SYNTHESIS_TITLE_MAX = 200;
/** 每份汇总最多保留的历史快照条数（按 {instance_id, run_id} 归档，换绑往返用）。 */
export const SYNTHESIS_ARCHIVE_MAX = 20;

export const SYNTHESIS_REF_STATES = ['live', 'invalid'] as const;
export type SynthesisRefState = (typeof SYNTHESIS_REF_STATES)[number];

/** 判断来源：live=本次从 Broker 内存读到的运行候选；snapshot=沿用上次快照（运行已不在内存）。 */
export const SYNTHESIS_JUDGMENT_SOURCES = ['live', 'snapshot'] as const;
export type SynthesisJudgmentSource = (typeof SYNTHESIS_JUDGMENT_SOURCES)[number];

/**
 * 视角不可用的原因码（可用时恒为 null）。
 *
 * `run_unbound` 与 `no_run` 是两件事：`no_run` 是「这个场景确实一次都没跑完」，
 * `run_unbound` 是「跑过，但用户还没为这个问题指定用哪一次」。混成一个会让界面
 * 把「去跑一次」当成唯一出路，而实际该做的是「选一次运行」。
 */
export const SYNTHESIS_VIEW_UNAVAILABLE_REASONS = [
  'no_run',
  'run_unbound',
  'instance_missing',
  'instance_closed',
] as const;
export type SynthesisViewUnavailableReason = (typeof SYNTHESIS_VIEW_UNAVAILABLE_REASONS)[number];

export const SYNTHESIS_INVALID_REASONS = [
  'object_removed',
  'object_inactive',
  'sources_removed',
] as const;
export type SynthesisInvalidReason = (typeof SYNTHESIS_INVALID_REASONS)[number];

export const SYNTHESIS_INVALID_LABEL: Record<SynthesisInvalidReason, string> = {
  object_removed: '来源已擦除',
  object_inactive: '来源已归档或失效',
  sources_removed: '判断的出处都已不可用',
};

export const SYNTHESIS_UNAVAILABLE_LABEL: Record<SynthesisViewUnavailableReason, string> = {
  no_run: '这个场景还没有已完成的运行',
  run_unbound: '这个场景跑过，但还没指定用哪一次运行',
  instance_missing: '这个场景已被删除',
  instance_closed: '这个场景已关闭',
};

export const SYNTHESIS_TENSION_KINDS = [
  'shared_evidence',
  'conflicting_status',
  'divergent_judgment',
] as const;
export type SynthesisTensionKind = (typeof SYNTHESIS_TENSION_KINDS)[number];

export const SYNTHESIS_ERROR_CODES = [
  'ERR_SYNTHESIS_NOT_FOUND',
  'ERR_SYNTHESIS_LIMIT',
  'ERR_SYNTHESIS_INPUT_INVALID',
  'ERR_SYNTHESIS_VIEW_COUNT',
  'ERR_SYNTHESIS_INSTANCE_DUPLICATE',
  'ERR_SYNTHESIS_INSTANCE_MISSING',
  'ERR_SYNTHESIS_NO_VIEWS',
  'ERR_SYNTHESIS_REVISION_CONFLICT',
  'ERR_SYNTHESIS_REF_UNAVAILABLE',
  'ERR_SYNTHESIS_REF_NOT_IN_VIEW',
  'ERR_SYNTHESIS_EVIDENCE_REMOVED',
  'ERR_SYNTHESIS_JUDGMENT_UNSOURCED',
] as const;
export type SynthesisErrorCode = (typeof SYNTHESIS_ERROR_CODES)[number];

export class SceneSynthesisError extends Error {
  readonly code: SynthesisErrorCode;
  constructor(code: SynthesisErrorCode, message: string) {
    super(message);
    this.name = 'SceneSynthesisError';
    this.code = code;
  }
}

/* ------------------------------- Schema ------------------------------- */

export const SynthesisEvidenceRefSchema = z
  .object({
    object_id: uuidSchema,
    object_type: z.string().trim().min(1).max(40),
    title: z.string().trim().max(SYNTHESIS_TITLE_MAX).default(''),
    state: z.enum(SYNTHESIS_REF_STATES),
    invalid_reason: z.enum(SYNTHESIS_INVALID_REASONS).nullable().default(null),
  })
  .strict();
export type SynthesisEvidenceRef = z.infer<typeof SynthesisEvidenceRefSchema>;

export const SynthesisJudgmentSchema = z
  .object({
    candidate_id: z.string().trim().min(1).max(80),
    statement_kind: z.string().trim().min(1).max(40),
    title: z.string().trim().max(SYNTHESIS_TITLE_MAX).default(''),
    /** 摘要截断；来源全部失效时置空（正文不再重复暴露）。 */
    summary_excerpt: z.string().max(SYNTHESIS_EXCERPT_MAX).default(''),
    source_object_ids: z.array(uuidSchema).max(20).default([]),
    state: z.enum(SYNTHESIS_REF_STATES),
    invalid_reason: z.enum(SYNTHESIS_INVALID_REASONS).nullable().default(null),
    judgment_source: z.enum(SYNTHESIS_JUDGMENT_SOURCES).default('live'),
  })
  .strict();
export type SynthesisJudgment = z.infer<typeof SynthesisJudgmentSchema>;

export const SynthesisLimitationSchema = z
  .object({
    delivered_count: z.number().int().min(0).default(0),
    blocked_count: z.number().int().min(0).default(0),
    filtered_out_count: z.number().int().min(0).default(0),
    permission_denied_count: z.number().int().min(0).default(0),
    invoked_capability_ids: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
    error_code: z.string().trim().min(1).max(120).nullable().default(null),
    note: z.string().max(500).nullable().default(null),
  })
  .strict();
export type SynthesisLimitation = z.infer<typeof SynthesisLimitationSchema>;

export const SynthesisViewSchema = z
  .object({
    view_id: uuidSchema,
    instance_id: uuidSchema,
    instance_title: z.string().trim().max(SYNTHESIS_TITLE_MAX).default(''),
    run_id: z.string().trim().min(1).max(120).nullable().default(null),
    run_status: z.string().trim().min(1).max(40).nullable().default(null),
    started_at: isoSchema.nullable().default(null),
    finished_at: isoSchema.nullable().default(null),
    receipt_available: z.boolean().default(false),
    evidence: z.array(SynthesisEvidenceRefSchema).max(SYNTHESIS_EVIDENCE_MAX).default([]),
    judgment: z.array(SynthesisJudgmentSchema).max(SYNTHESIS_JUDGMENT_MAX).default([]),
    limitation: SynthesisLimitationSchema,
    unavailable_reason: z.enum(SYNTHESIS_VIEW_UNAVAILABLE_REASONS).nullable().default(null),
  })
  .strict();
export type SynthesisView = z.infer<typeof SynthesisViewSchema>;

/**
 * 历史快照归档：按 {instance_id, run_id} 保存一份视角卡里曾经真实存在过的证据与判断。
 *
 * 为什么需要它（P8 第四轮收口）：视角卡 `views` 只放「当前绑定那次运行」的内容。
 * 用户换绑到另一次运行后刷新，当前运行可能没有可重建内容（冷重启后 Broker 内存已空），
 * 这时若不归档就会被写成空视角，旧运行的快照就此永久丢失；再绑回旧运行时无从恢复。
 * 归档保留的是**原始视角卡**（含 run_id、evidence、judgment、标题摘要），绑回时按
 * 当前来源状态恢复（读取时仍过 resolveSynthesisViewState，已擦内容保持为空）。
 *
 * 归档只存引用与截断摘要，不复制知识正文；擦除闭包会同步清洗归档里的文本。
 */
export const SynthesisSnapshotArchiveEntrySchema = z
  .object({
    instance_id: uuidSchema,
    run_id: z.string().trim().min(1).max(120),
    view: SynthesisViewSchema,
    archived_at: isoSchema,
  })
  .strict();
export type SynthesisSnapshotArchiveEntry = z.infer<typeof SynthesisSnapshotArchiveEntrySchema>;

export const SynthesisAdoptedRefSchema = z
  .object({
    view_id: uuidSchema,
    kind: z.enum(['evidence', 'judgment']),
    ref_id: z.string().trim().min(1).max(120),
  })
  .strict();
export type SynthesisAdoptedRef = z.infer<typeof SynthesisAdoptedRefSchema>;

/**
 * 运行绑定：用户为「这一条问题」明确指定每个场景用哪一次运行来回答。
 *
 * 不自动取「最近一次」是刻意的：同一个场景跑过多次，最近那次未必是在回答这个问题。
 * 自动挂上去会让用户以为「新问题沿用了旧结论」，而实际上两次运行关心的事不同。
 */
export const SynthesisRunBindingSchema = z
  .object({
    instance_id: uuidSchema,
    run_id: z.string().trim().min(1).max(120),
    bound_at: isoSchema,
  })
  .strict();
export type SynthesisRunBinding = z.infer<typeof SynthesisRunBindingSchema>;

export const SceneSynthesisSchema = z
  .object({
    synthesis_id: uuidSchema,
    question_text: z.string().trim().min(1).max(SYNTHESIS_QUESTION_MAX),
    question_id: uuidSchema.nullable().default(null),
    instance_ids: z
      .array(uuidSchema)
      .min(SYNTHESIS_VIEW_MIN)
      .max(SYNTHESIS_VIEW_MAX),
    run_bindings: z.array(SynthesisRunBindingSchema).max(SYNTHESIS_VIEW_MAX).default([]),
    views: z.array(SynthesisViewSchema).max(SYNTHESIS_VIEW_MAX).default([]),
    // 按 {instance_id, run_id} 归档的历史快照；换绑往返与冷重启后绑回靠它恢复。
    // 旧档没有此字段，读取端用 .default([]) 兼容。
    snapshot_archive: z.array(SynthesisSnapshotArchiveEntrySchema).max(SYNTHESIS_ARCHIVE_MAX).default([]),
    adopted_refs: z.array(SynthesisAdoptedRefSchema).max(60).default([]),
    adoption_note: z.string().max(SYNTHESIS_NOTE_MAX).default(''),
    revision: z.number().int().min(1).default(1),
    refreshed_at: isoSchema,
    created_at: isoSchema,
    updated_at: isoSchema,
  })
  .strict();
export type SceneSynthesis = z.infer<typeof SceneSynthesisSchema>;

export const SceneSynthesisStoreFileEnvelopeSchema = z
  .object({
    schema_version: z.literal(1),
    syntheses: z.array(SceneSynthesisSchema).max(SCENE_SYNTHESIS_MAX).default([]),
  })
  .strict();
export type SceneSynthesisStoreFileEnvelope = z.infer<typeof SceneSynthesisStoreFileEnvelopeSchema>;

/* ------------------------------- 输入 Schema ------------------------------- */

export const SceneSynthesisCreateInputSchema = z
  .object({
    synthesis_id: uuidSchema,
    question_text: z.string().trim().min(1).max(SYNTHESIS_QUESTION_MAX),
    question_id: uuidSchema.nullable().optional(),
    // 数量上下限刻意交给 normalizeInstanceIds：Schema 只挡住「空数组」与「异常超大」，
    // 这样 1 个或 5 个场景得到的是 ERR_SYNTHESIS_VIEW_COUNT（告诉用户该加减场景），
    // 而不是笼统的「结构不合法」。
    instance_ids: z.array(uuidSchema).min(1).max(20),
    created_at: isoSchema,
  })
  .strict();
export type SceneSynthesisCreateInput = z.infer<typeof SceneSynthesisCreateInputSchema>;

/* ------------------------------- 纯函数 ------------------------------- */

function normalizeInstanceIds(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw.map((v) => String(v ?? '').trim()).filter(Boolean) : [];
  const seen = new Set<string>();
  const dup: string[] = [];
  for (const id of list) {
    if (seen.has(id)) dup.push(id);
    seen.add(id);
  }
  if (dup.length > 0) {
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_INSTANCE_DUPLICATE',
      `同一个场景被选了两次：${dup[0]}`,
    );
  }
  if (list.length < SYNTHESIS_VIEW_MIN || list.length > SYNTHESIS_VIEW_MAX) {
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_VIEW_COUNT',
      `一次汇总要选 ${SYNTHESIS_VIEW_MIN}–${SYNTHESIS_VIEW_MAX} 个场景，当前选了 ${list.length} 个`,
    );
  }
  return list;
}

/** 建一份空汇总（视角由后续 refresh 填充）。 */
export function buildSceneSynthesis(raw: unknown): SceneSynthesis {
  const parsed = SceneSynthesisCreateInputSchema.safeParse(raw);
  if (!parsed.success) {
    // 入参结构错（问题为空/ID 不是 UUID/未知键）与「场景数量不对」是两回事：
    // 前者要用户去改输入，后者要用户去加减场景，混成一个码会让提示误导。
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_INPUT_INVALID',
      '汇总结构不合法：' + parsed.error.issues.map((i) => i.message).join('; '),
    );
  }
  const input = parsed.data;
  const instanceIds = normalizeInstanceIds(input.instance_ids);
  return {
    synthesis_id: input.synthesis_id,
    question_text: input.question_text,
    question_id: input.question_id ?? null,
    instance_ids: instanceIds,
    run_bindings: [],
    views: [],
    snapshot_archive: [],
    adopted_refs: [],
    adoption_note: '',
    revision: 1,
    refreshed_at: input.created_at,
    created_at: input.created_at,
    updated_at: input.created_at,
  };
}

/**
 * 用新的视角卡更新视图（revision+1）。
 *
 * 四条不可省的规则：
 * 1. **已落盘快照优先，但以当前有效绑定为前提**：入参里某个视角给不出证据与判断
 *    （冷重启后 Broker 内存已空），落盘里同一个 run_id 还留着快照，且**这个 run_id
 *    仍是该场景当前绑定的那次运行**，才保留快照——否则「重启 → 刷新」会把用户已经
 *    攒下的证据和采纳判断一次清空。反过来说，解绑或换绑之后，旧运行的快照不再属于
 *    这个问题，刷新时必须丢掉，不能靠「同一次运行」把自己续命。
 * 2. **运行绑定不自动改**：入参视角没带 run_id（用户没为这个问题指定运行），就沿用
 *    当前绑定；一条都没有时视角标 `run_unbound`，而不是自己去挑「最近一次」，也不
 *    沿用落盘里那个已经解绑的 run_id。
 * 3. **版本必须对得上**：`base_revision` 必填且必须等于当前 revision，否则
 *    `ERR_SYNTHESIS_REVISION_CONFLICT`，原记录一字不动。
 * 4. **过期的视角不参与**：先过一遍 `applyBindingToViews`，把不再匹配当前绑定的视角
 *    清成 `run_unbound`，这样「解绑后直接刷新」也不会把旧内容写回记录。
 *
 * 采纳集合不在这里清空——用户选过什么由用户自己撤销，刷新不该替他忘掉。
 * （但读取与采纳时都会按当前绑定重算，旧视角上的引用一律视为不可用。）
 */
export function applySynthesisRefresh(
  synthesis: SceneSynthesis,
  raw: { views: unknown; now: string; base_revision?: unknown },
): SceneSynthesis {
  const base = Number(raw.base_revision);
  if (!Number.isInteger(base)) {
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_REVISION_CONFLICT',
      '刷新必须带上你看到的版本号（base_revision），否则无法判断这份视图是否过期',
    );
  }
  if (base !== synthesis.revision) {
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_REVISION_CONFLICT',
      `这份汇总已经被更新到第 ${synthesis.revision} 版，你手上的第 ${base} 版已过期，请重新打开`,
    );
  }
  const views = Array.isArray(raw.views) ? raw.views : [];
  const normalized: SynthesisView[] = [];
  for (const view of views) {
    const parsed = SynthesisViewSchema.safeParse(view);
    if (!parsed.success) {
      throw new SceneSynthesisError(
        'ERR_SYNTHESIS_INPUT_INVALID',
        '视角卡结构不合法：' + parsed.error.issues.map((i) => i.message).join('; '),
      );
    }
    normalized.push(parsed.data);
  }
  // 视角顺序与 instance_ids 一致；缺的补 no_run（部分完成必须如实呈现）。
  const incoming = new Map(normalized.map((v) => [v.instance_id, v]));
  const previous = new Map((synthesis.views || []).map((v) => [v.instance_id, v]));
  // 规则 5：按 {instance_id, run_id} 归档历史快照。旧档没有此字段，逐条 safeParse 兼容。
  const archive = new Map<string, SynthesisSnapshotArchiveEntry>();
  for (const entry of synthesis.snapshot_archive || []) {
    const parsed = SynthesisSnapshotArchiveEntrySchema.safeParse(entry);
    if (!parsed.success) continue;
    archive.set(`${parsed.data.instance_id}:${parsed.data.run_id}`, parsed.data);
  }
  const ordered: SynthesisView[] = [];
  for (const instanceId of synthesis.instance_ids) {
    const got = incoming.get(instanceId);
    const before = previous.get(instanceId);
    // 当前有效绑定（不是落盘视角里的旧 run_id）。解绑后这里是 null。
    const boundId = boundRunId(synthesis, instanceId);
    // 归档点：把落盘里「有内容、且属于另一次运行」的视角先存起来，再允许被覆盖。
    // 这样换绑刷新把当前视角写成空时，旧运行那一份不会永久丢失。
    if (before && before.run_id && (before.evidence.length > 0 || before.judgment.length > 0)) {
      archive.set(`${instanceId}:${before.run_id}`, {
        instance_id: instanceId,
        run_id: before.run_id,
        view: before,
        archived_at: raw.now,
      });
    }
    if (!got) {
      // 调用方压根没给这个场景的视角：不猜它跑过什么，如实标 no_run。
      // （「跑过但没指定用哪次」是另一件事，那种情况调用方会给一张空视角，走下面的规则。）
      ordered.push(emptyView(instanceId));
      continue;
    }
    // 规则 2：入参没指定运行就用当前绑定。
    // **视角只认当前绑定**：绑定为空、或入参给的是另一次运行，视角就没有内容可留——
    // 否则会出现「刷新写进去、读取又被清掉」的两套口径。
    const candidate = got.run_id ?? boundId;
    const runId = boundId !== null && candidate === boundId ? candidate : null;
    // 规则 1 的前提：落盘快照必须是**当前绑定那一次运行**留下的。
    // 解绑/换绑之后 boundId 变了或为空，旧快照就不属于这个问题，不能被续命。
    const sameRun = !!before && before.run_id !== null && runId !== null && before.run_id === runId;
    const incomingEmpty = got.evidence.length === 0 && got.judgment.length === 0;
    const beforeHasSnapshot = !!before && (before.evidence.length > 0 || before.judgment.length > 0);
    if (sameRun && incomingEmpty && beforeHasSnapshot) {
      // 规则 1：重启后重建不出候选时，保住已落盘的快照（运行事实仍按本次重算）。
      ordered.push({
        ...got,
        run_id: runId,
        evidence: before!.evidence,
        judgment: before!.judgment,
        unavailable_reason: got.unavailable_reason ?? before!.unavailable_reason,
      });
      continue;
    }
    if (runId === null) {
      // 没有当前绑定：视角立即停用，但**盘上快照不擦**。
      // 读取、采纳、列表投影都先过 applyBindingToViews，所以它不会参与当前问题；
      // 而重新绑回同一次运行时，旧快照还能读回来——把盘上内容清掉会让「重绑正例」永久失效。
      ordered.push({
        ...got,
        run_id: before ? before.run_id : null,
        evidence: before ? before.evidence : [],
        judgment: before ? before.judgment : [],
        unavailable_reason: got.unavailable_reason ?? 'run_unbound',
      });
      continue;
    }
    // 规则 5 恢复点：入参这次运行给不出内容（冷重启后 Broker 内存已空），但归档里
    // 正好存着当前绑定这一次运行的快照 → 从归档恢复。view_id 按 instance 固定，
    // 采纳引用仍对得上；活体状态在读取时重算，已擦内容保持为空。
    const archived = archive.get(`${instanceId}:${runId}`);
    if (
      incomingEmpty &&
      archived &&
      (archived.view.evidence.length > 0 || archived.view.judgment.length > 0)
    ) {
      ordered.push({
        ...got,
        run_id: runId,
        evidence: archived.view.evidence,
        judgment: archived.view.judgment,
        unavailable_reason: got.unavailable_reason ?? archived.view.unavailable_reason,
      });
      continue;
    }
    ordered.push({
      ...got,
      run_id: runId,
      evidence: got.evidence,
      judgment: got.judgment,
      unavailable_reason: got.unavailable_reason,
    });
  }
  return {
    ...synthesis,
    views: ordered,
    snapshot_archive: [...archive.values()].slice(-SYNTHESIS_ARCHIVE_MAX),
    revision: synthesis.revision + 1,
    refreshed_at: raw.now,
    updated_at: raw.now,
  };
}

/** 空视角（没跑过 / 没绑定运行都从这里起步，由调用方决定原因码）。 */
function emptyView(instanceId: string): SynthesisView {
  return {
    view_id: '',
    instance_id: instanceId,
    instance_title: '',
    run_id: null,
    run_status: null,
    started_at: null,
    finished_at: null,
    receipt_available: false,
    evidence: [],
    judgment: [],
    limitation: {
      delivered_count: 0,
      blocked_count: 0,
      filtered_out_count: 0,
      permission_denied_count: 0,
      invoked_capability_ids: [],
      error_code: null,
      note: null,
    },
    unavailable_reason: 'no_run',
  };
}

/**
 * 绑定运行：用户为这个问题指定「哪个场景用哪一次运行」。
 *
 * 整批覆盖（一次提交即当前全部绑定），`base_revision` 必须对得上。
 * 只校验结构，不校验 run 是否属于该场景——那是调用方按活体数据判的（主进程
 * 拿得到运行摘要，kernel 拿不到）。这里多做一层只会让两边规则漂移。
 */
export function applySynthesisRunBinding(
  synthesis: SceneSynthesis,
  raw: { bindings: unknown; now: string; base_revision?: unknown },
): SceneSynthesis {
  const base = Number(raw.base_revision);
  if (!Number.isInteger(base)) {
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_REVISION_CONFLICT',
      '指定运行必须带上你看到的版本号（base_revision）',
    );
  }
  if (base !== synthesis.revision) {
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_REVISION_CONFLICT',
      `这份汇总已经被更新到第 ${synthesis.revision} 版，你手上的第 ${base} 版已过期，请重新打开再指定`,
    );
  }
  const list = Array.isArray(raw.bindings) ? raw.bindings : [];
  const known = new Set(synthesis.instance_ids);
  const next: SynthesisRunBinding[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    // bound_at 由宿主统一打戳：调用方只负责「哪个场景用哪次运行」，
    // 让它自己填时间会出现「界面时钟与服务端不一致」的假冲突。
    const incoming =
      item && typeof item === 'object' && (item as Record<string, unknown>).bound_at === undefined
        ? { ...(item as Record<string, unknown>), bound_at: raw.now }
        : item;
    const parsed = SynthesisRunBindingSchema.safeParse(incoming);
    if (!parsed.success) {
      throw new SceneSynthesisError(
        'ERR_SYNTHESIS_INPUT_INVALID',
        '运行绑定结构不合法：' + parsed.error.issues.map((i) => i.message).join('; '),
      );
    }
    const binding = parsed.data;
    if (!known.has(binding.instance_id)) {
      throw new SceneSynthesisError(
        'ERR_SYNTHESIS_REF_NOT_IN_VIEW',
        `场景「${binding.instance_id}」不在这份汇总里，不能给它指定运行`,
      );
    }
    if (seen.has(binding.instance_id)) {
      throw new SceneSynthesisError(
        'ERR_SYNTHESIS_INPUT_INVALID',
        `同一个场景被指定了两次运行：${binding.instance_id}`,
      );
    }
    seen.add(binding.instance_id);
    next.push(binding);
  }
  // 绑定只改 run_bindings，**不重写 views**。
  // 旧视角的快照留在盘上（那是用户当时看到的东西），但读取、采纳、列表投影
  // 都先过 applyBindingToViews，所以解绑/换绑之后它立即不参与当前问题；
  // 重新绑回同一次运行时，快照又能正常读回——写回空视角会把这个正例毁掉。
  return {
    ...synthesis,
    run_bindings: next,
    revision: synthesis.revision + 1,
    updated_at: raw.now,
  };
}

/** 取某个场景已绑定的运行 ID（没有则 null）。 */
export function boundRunId(synthesis: SceneSynthesis, instanceId: string): string | null {
  const hit = (synthesis.run_bindings || []).find((b) => b.instance_id === instanceId);
  return hit ? hit.run_id : null;
}

/**
 * 按**当前有效绑定**过滤视角：绑定变了或没了，那个视角就不再属于这个问题。
 *
 * 这是「解绑/换绑后旧视角立即失效」的唯一判定处。落盘里仍然留着旧视角的快照
 * （不主动改写用户的历史记录），但任何**读取**与**采纳**都先过这一层：
 * - 该场景当前没有绑定 → 视角清成 `run_unbound`，证据与判断都不再呈现；
 * - 视角记的 run_id 与当前绑定不同 → 同样清空（那是另一次运行看到的东西）；
 * - 视角没有 run_id（`no_run` / `instance_missing` 等）→ 原样保留，它本来就没内容。
 *
 * 只读函数，不改入参。调用方拿到的是「现在能拿去用」的视角，不是落盘原文。
 */
export function applyBindingToViews(synthesis: SceneSynthesis): SynthesisView[] {
  return synthesis.views.map((view) => {
    const boundId = boundRunId(synthesis, view.instance_id);
    if (view.run_id === null) return view;
    if (boundId !== null && view.run_id === boundId) {
      // 绑定对上了：这个视角就有一次真实运行可用。
      // 之前可能因为解绑被标成 run_unbound，绑回来要把这个标记清掉——
      // 否则「重绑同一次运行」读回来仍是停用态，正例永远不成立。
      return view.unavailable_reason === 'run_unbound'
        ? { ...view, unavailable_reason: null }
        : view;
    }
    return { ...emptyView(view.instance_id), view_id: view.view_id, unavailable_reason: 'run_unbound' };
  });
}

/** 当前有效绑定下的视角（读取与采纳都用它，不要直接用 synthesis.views）。 */
export function effectiveViews(synthesis: SceneSynthesis): SynthesisView[] {
  return applyBindingToViews(synthesis);
}

/**
 * 选择性采纳：整批覆盖（再次提交同一批即当前状态）。
 * 只能采纳活体条目，且条目必须确实在对应视角里。
 *
 * `base_revision` 是必填的：界面上的采纳草稿可能停在旧版本（用户开着页面时
 * 别人刷新过、或自己在另一个窗口采纳过），过期提交必须被拒——否则「版本 6 的
 * 提交会把版本 7 的采纳清成 0 条」，用户看到的是「我明明勾了却被清空」。
 */
export function applySynthesisAdoption(
  synthesis: SceneSynthesis,
  raw: { adopted_refs: unknown; adoption_note?: unknown; now: string; base_revision?: unknown },
): SceneSynthesis {
  const base = Number(raw.base_revision);
  if (!Number.isInteger(base)) {
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_REVISION_CONFLICT',
      '采纳必须带上你看到的版本号（base_revision），否则无法判断这份草稿是否过期',
    );
  }
  if (base !== synthesis.revision) {
    throw new SceneSynthesisError(
      'ERR_SYNTHESIS_REVISION_CONFLICT',
      `这份汇总已经被更新到第 ${synthesis.revision} 版，你手上的第 ${base} 版已过期，请重新打开再采纳`,
    );
  }
  const list = Array.isArray(raw.adopted_refs) ? raw.adopted_refs : [];
  // 按当前有效绑定取视角：解绑或换绑之后，旧视角上的条目不能再被采纳
  // （否则用户会把「已经不属于这个问题的那次运行」的判断采纳进来）。
  const viewById = new Map(effectiveViews(synthesis).map((v) => [v.view_id, v]));
  const next: SynthesisAdoptedRef[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const parsed = SynthesisAdoptedRefSchema.safeParse(item);
    if (!parsed.success) {
      throw new SceneSynthesisError('ERR_SYNTHESIS_REF_NOT_IN_VIEW', '采纳项结构不合法');
    }
    const ref = parsed.data;
    const view = viewById.get(ref.view_id);
    if (!view) {
      throw new SceneSynthesisError(
        'ERR_SYNTHESIS_REF_NOT_IN_VIEW',
        `视角「${ref.view_id}」不在这份汇总里`,
      );
    }
    if (view.unavailable_reason === 'run_unbound') {
      // 解绑或换绑之后，这个视角已经不属于当前问题：它上面的条目一律不可采纳，
      // 哪怕落盘快照里还留着。给单独的话，别让用户以为是「这条记录自己坏了」。
      throw new SceneSynthesisError(
        'ERR_SYNTHESIS_REF_UNAVAILABLE',
        '这个场景的运行绑定已经变更，这条记录不再属于当前问题，不能采纳',
      );
    }
    if (ref.kind === 'evidence') {
      const hit = view.evidence.find((e) => e.object_id === ref.ref_id);
      if (!hit) {
        throw new SceneSynthesisError(
          'ERR_SYNTHESIS_REF_NOT_IN_VIEW',
          '这条证据不在该视角里',
        );
      }
      if (hit.state !== 'live') {
        throw new SceneSynthesisError(
          'ERR_SYNTHESIS_REF_UNAVAILABLE',
          '这条证据的来源已经不可用，不能采纳',
        );
      }
    } else {
      const hit = view.judgment.find((j) => j.candidate_id === ref.ref_id);
      if (!hit) {
        throw new SceneSynthesisError(
          'ERR_SYNTHESIS_REF_NOT_IN_VIEW',
          '这条判断不在该视角里',
        );
      }
      if (hit.state !== 'live') {
        throw new SceneSynthesisError(
          'ERR_SYNTHESIS_REF_UNAVAILABLE',
          '这条判断的出处已经不可用，不能采纳',
        );
      }
    }
    const key = `${ref.view_id}:${ref.kind}:${ref.ref_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(ref);
  }
  const noteRaw = raw.adoption_note === undefined ? synthesis.adoption_note : String(raw.adoption_note ?? '');
  return {
    ...synthesis,
    adopted_refs: next,
    adoption_note: noteRaw.slice(0, SYNTHESIS_NOTE_MAX),
    revision: synthesis.revision + 1,
    updated_at: raw.now,
  };
}

/**
 * 读取时重算活体状态（纯函数，调用方提供 readObject）。
 *
 * - 证据：对象不存在 → object_removed；status 非 active → object_inactive。
 * - 判断：全部 source_object_ids 不可用 → invalid + sources_removed 且清空摘要；
 *   只要还有一条出处可用就保持 live（判断本身仍可追溯）。
 *
 * 已失效的条目**留在原位**——静默隐藏会让用户以为「我从来没选过这条」。
 */
export function resolveSynthesisViewState(
  view: SynthesisView,
  readObject: (id: string) => { id: string; type?: string; status?: string } | null,
): SynthesisView {
  const evidence = view.evidence.map((ref) => {
    const obj = readObject(ref.object_id);
    if (!obj) {
      return { ...ref, state: 'invalid' as const, invalid_reason: 'object_removed' as const };
    }
    if (String(obj.status ?? '') !== 'active') {
      return { ...ref, state: 'invalid' as const, invalid_reason: 'object_inactive' as const };
    }
    return { ...ref, state: 'live' as const, invalid_reason: null };
  });
  const judgment = view.judgment.map((item) => {
    if (item.source_object_ids.length === 0) {
      // 没有出处的判断不可追溯，按失效处理（与 P4「判断依据必须有出处」同口径）。
      return {
        ...item,
        state: 'invalid' as const,
        invalid_reason: 'sources_removed' as const,
        summary_excerpt: '',
      };
    }
    const anyLive = item.source_object_ids.some((id) => {
      const obj = readObject(id);
      return !!obj && String(obj.status ?? '') === 'active';
    });
    if (!anyLive) {
      return {
        ...item,
        state: 'invalid' as const,
        invalid_reason: 'sources_removed' as const,
        summary_excerpt: '',
      };
    }
    return { ...item, state: 'live' as const, invalid_reason: null };
  });
  return { ...view, evidence, judgment };
}

export const SynthesisTensionSchema = z
  .object({
    kind: z.enum(SYNTHESIS_TENSION_KINDS),
    object_ids: z.array(uuidSchema).max(20).default([]),
    view_ids: z.array(uuidSchema).max(SYNTHESIS_VIEW_MAX).default([]),
    /** 面向用户的一句话（不含正文，只含计数与类型）。 */
    summary: z.string().trim().min(1).max(300),
  })
  .strict();
export type SynthesisTension = z.infer<typeof SynthesisTensionSchema>;

/**
 * 三类机械可判的张力。只并列，不排序、不打分（宪法 #3）。
 */
export function detectSynthesisTensions(views: SynthesisView[]): SynthesisTension[] {
  const tensions: SynthesisTension[] = [];
  const usable = views.filter((v) => v.unavailable_reason === null);

  // 1) 共享依据：两条及以上视角引用同一份材料。
  const evidenceByObject = new Map<string, { viewId: string; type: string }[]>();
  for (const view of usable) {
    for (const ref of view.evidence) {
      const list = evidenceByObject.get(ref.object_id) ?? [];
      if (!list.some((x) => x.viewId === view.view_id)) {
        list.push({ viewId: view.view_id, type: ref.object_type });
      }
      evidenceByObject.set(ref.object_id, list);
    }
  }
  const sharedIds = [...evidenceByObject.entries()]
    .filter(([, list]) => list.length >= 2)
    .map(([id]) => id);
  if (sharedIds.length > 0) {
    const viewIds = new Set<string>();
    for (const id of sharedIds) for (const item of evidenceByObject.get(id) ?? []) viewIds.add(item.viewId);
    tensions.push({
      kind: 'shared_evidence',
      object_ids: sharedIds.slice(0, 20),
      view_ids: [...viewIds].slice(0, SYNTHESIS_VIEW_MAX),
      summary: `${sharedIds.length} 份材料被 ${viewIds.size} 个视角同时引用——这是可以横向比较的部分。`,
    });
  }

  // 2) 状态不一致：同一对象在一个视角里 live、另一个里 invalid。
  const statusByObject = new Map<string, Map<string, SynthesisRefState>>();
  for (const view of usable) {
    for (const ref of view.evidence) {
      const m = statusByObject.get(ref.object_id) ?? new Map<string, SynthesisRefState>();
      m.set(view.view_id, ref.state);
      statusByObject.set(ref.object_id, m);
    }
  }
  const conflicting = [...statusByObject.entries()].filter(([, m]) => {
    const states = new Set(m.values());
    return states.size > 1;
  });
  if (conflicting.length > 0) {
    const viewIds = new Set<string>();
    for (const [, m] of conflicting) for (const id of m.keys()) viewIds.add(id);
    tensions.push({
      kind: 'conflicting_status',
      object_ids: conflicting.map(([id]) => id).slice(0, 20),
      view_ids: [...viewIds].slice(0, SYNTHESIS_VIEW_MAX),
      summary: `${conflicting.length} 份材料在不同视角里状态不同——通常是授权范围不同或资料已经漂移。`,
    });
  }

  // 3) 同依据不同说法：出处有交集但摘要不相等。
  const divergentPairs = new Map<string, { viewIds: string[]; objectId: string }>();
  const judgments = usable.flatMap((view) =>
    view.judgment.map((item) => ({ viewId: view.view_id, item })),
  );
  for (let i = 0; i < judgments.length; i += 1) {
    for (let j = i + 1; j < judgments.length; j += 1) {
      const a = judgments[i];
      const b = judgments[j];
      if (a.viewId === b.viewId) continue;
      const sharedSource = a.item.source_object_ids.find((id) => b.item.source_object_ids.includes(id));
      if (!sharedSource) continue;
      const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
      if (norm(a.item.summary_excerpt) === norm(b.item.summary_excerpt)) continue;
      const key = `${a.viewId}:${b.viewId}:${sharedSource}`;
      if (divergentPairs.has(key)) continue;
      divergentPairs.set(key, { viewIds: [a.viewId, b.viewId], objectId: sharedSource });
    }
  }
  if (divergentPairs.size > 0) {
    const viewIds = new Set<string>();
    const objectIds = new Set<string>();
    for (const item of divergentPairs.values()) {
      for (const id of item.viewIds) viewIds.add(id);
      objectIds.add(item.objectId);
    }
    tensions.push({
      kind: 'divergent_judgment',
      object_ids: [...objectIds].slice(0, 20),
      view_ids: [...viewIds].slice(0, SYNTHESIS_VIEW_MAX),
      summary: `${divergentPairs.size} 处判断基于同一份材料但说法不同——并列在这里，由你判断哪一条更站得住。`,
    });
  }

  return tensions;
}

/** 采纳集合的当前活体状态（读取时用；失效项保留并标注）。 */
export function resolveAdoptedRefs(
  synthesis: SceneSynthesis,
): { view_id: string; kind: 'evidence' | 'judgment'; ref_id: string; state: SynthesisRefState; invalid_reason: SynthesisInvalidReason | null }[] {
  // 用当前有效绑定下的视角：解绑/换绑后，旧视角上的采纳项按「出处已不可用」呈现，
  // 而不是继续显示成有效——它已经不属于这个问题了。
  const viewById = new Map(effectiveViews(synthesis).map((v) => [v.view_id, v]));
  return synthesis.adopted_refs.map((ref) => {
    const view = viewById.get(ref.view_id);
    if (!view) return { ...ref, state: 'invalid' as const, invalid_reason: 'object_removed' as const };
    if (ref.kind === 'evidence') {
      const hit = view.evidence.find((e) => e.object_id === ref.ref_id);
      if (!hit) return { ...ref, state: 'invalid' as const, invalid_reason: 'object_removed' as const };
      return { ...ref, state: hit.state, invalid_reason: hit.invalid_reason };
    }
    const hit = view.judgment.find((j) => j.candidate_id === ref.ref_id);
    if (!hit) return { ...ref, state: 'invalid' as const, invalid_reason: 'object_removed' as const };
    return { ...ref, state: hit.state, invalid_reason: hit.invalid_reason };
  });
}

/** 摘要截断：保留可读开头，不切断在半个字符上（按码点截）。 */
export function excerptOf(text: unknown, max = SYNTHESIS_EXCERPT_MAX): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  return chars.slice(0, max).join('');
}
