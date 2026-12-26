/**
 * completion-flow — M2B·B3 三级完成路径的纯逻辑与落库。
 *
 * 纪律（docs/M2B-PLAN.md v2 · B3）：
 * - 不把"证据+六问+出口"变成必经表单，分三级、用户自选、可随时升降：
 *   L0 直接完成（不要证据/解释/复盘，一键 done）；
 *   L1 留一句（实际发生 result_note，感受可选）；
 *   L2 完整复盘（六问全可空 → reflection；差距十分类可"这次不解释"；六出口 + 不处理/关闭，无默认推荐）。
 * - revise-understanding（修正认识）只产生 insight 候选（insight_status=candidate，source=user），
 *   成长页"待确认的认识"确认后才进 H3；绝不自动更新个人模型。
 * - 零评分；环境限制一问用于阻断自我责备；证据不是审查门槛（本服务不要求任何证据字段）。
 * - 不新增 Schema 字段：六问汇编进 reflection.content，感受拼进 result_note。
 */
import type { Kernel } from '@growth-partner/kernel';

export type CompletionLevel = 0 | 1 | 2;

/** 复盘六问（HUMAN-KERNEL §十五）；全部可空，第 4 问显式阻断自我责备 */
export const REVIEW_QUESTIONS: { id: string; label: string; hint?: string }[] = [
  { id: 'my-decisions', label: '真正由我作出的决定是哪些？' },
  { id: 'affected', label: '它影响了谁？' },
  { id: 'my-part', label: '我需要承担哪一部分？' },
  { id: 'environment', label: '哪部分是环境限制，不该归咎自己？', hint: '环境与结构的限制不是"我不够努力"' },
  { id: 'redo', label: '如果重新选一次，我会怎么调整？' },
  { id: 'repair', label: '有没有需要修复、补偿或重新承诺的地方？' },
];

/** "不处理/关闭"出口的内部值（不写入 next_resolution，等价于这次不选） */
export const RESOLUTION_CLOSE = '__close__';

export interface CompletionRequest {
  actionId: string;
  level: CompletionLevel;
  /** 实际发生了什么（L1/L2） */
  happened?: string;
  /** 一句感受/变化（L1 可选，拼进 result_note） */
  feeling?: string;
  /** 六问答案（id→文本），全部可空 */
  review?: Record<string, string>;
  /** 差距十分类 id；空 = 这次不解释 */
  gapReason?: string;
  /** 差距"自己填写"的话（C3：不塞进 gap_reason 枚举，折进 reflection 内容保留原话） */
  gapCustom?: string;
  /** 六出口 id；RESOLUTION_CLOSE/空 = 不处理/关闭 */
  resolution?: string;
  /** 修正认识时用户写下的新理解（候选，不自动确认） */
  newUnderstanding?: string;
}

export interface CompletionOutcome {
  actionId: string;
  level: CompletionLevel;
  reflectionId: string | null;
  insightCandidateId: string | null;
}

/** 把六问非空答案汇编成 reflection.content（纯函数）。全部为空返回空串。 */
export function buildReflectionContent(review: Record<string, string> | undefined): string {
  if (!review) return '';
  const lines: string[] = [];
  REVIEW_QUESTIONS.forEach((q) => {
    const a = (review[q.id] ?? '').trim();
    if (a) lines.push(`【${q.label}】${a}`);
  });
  return lines.join('\n');
}

/** L1 结果备注：实际发生 + 可选感受（纯函数，不造字段） */
export function buildResultNote(happened: string | undefined, feeling: string | undefined): string | undefined {
  const h = (happened ?? '').trim();
  const f = (feeling ?? '').trim();
  if (!h && !f) return undefined;
  if (h && f) return `${h}\n感受/变化：${f}`;
  return h || f;
}

/** 一次完成请求组装出的各类写入（纯函数；legacy 同步与 file 异步两条路径共用） */
export interface AssembledCompletion {
  /** 行动 done 时携带的结果备注（L0 为 undefined） */
  resultNote: string | undefined;
  /** 知行校准（仅 L2 且选了差距/出口时存在） */
  calibration: { gap_reason: string | null; next_resolution: string | null } | undefined;
  /** L2 六问 + 自己填写差距汇编出的 reflection 正文（空 = 不建 reflection） */
  reflectionText: string;
  /** revise-understanding 时用户写的新理解（空 = 不建认识候选） */
  insightText: string;
}

export function assembleCompletionWrite(req: CompletionRequest): AssembledCompletion {
  const resultNote = req.level === 0
    ? undefined
    : buildResultNote(req.happened, req.level === 1 ? req.feeling : undefined);
  const gap = (req.gapReason ?? '').trim();
  const resolution = req.resolution && req.resolution !== RESOLUTION_CLOSE ? req.resolution : '';
  const calibration =
    req.level === 2 && (gap || resolution)
      ? { gap_reason: gap || null, next_resolution: resolution || null }
      : undefined;

  let reflectionText = '';
  let insightText = '';
  if (req.level === 2) {
    const reviewText = buildReflectionContent(req.review);
    const gapCustom = (req.gapCustom ?? '').trim();
    reflectionText = [reviewText, gapCustom ? `【差距（自己的话）】${gapCustom}` : ''].filter(Boolean).join('\n');
    if (resolution === 'revise-understanding') {
      insightText = (req.newUnderstanding ?? '').trim();
    }
  }
  return { resultNote, calibration, reflectionText, insightText };
}

/** 完成行动（三级统一入口）。中途退出不调用本函数即无任何写入。 */
export function finishAction(kernel: Kernel, req: CompletionRequest): CompletionOutcome {
  const outcome: CompletionOutcome = {
    actionId: req.actionId, level: req.level, reflectionId: null, insightCandidateId: null,
  };
  const w = assembleCompletionWrite(req);

  // 1) 行动本身 → done（L0 不传备注/校准；L1/L2 传 result_note）
  kernel.completeAction(req.actionId, w.resultNote, w.calibration);

  // 2) L2 六问有内容 → 一条 reflection，链到该行动（trigger_event_ids）
  if (w.reflectionText) {
    const r = kernel.recordObject({
      type: 'reflection',
      content: w.reflectionText,
      trigger_event_ids: [req.actionId],
    } as never);
    outcome.reflectionId = r.id;
  }

  // 3) 修正认识 → 只产候选 insight（source=user，candidate），绝不自动 confirmed
  if (w.insightText) {
    const ins = kernel.recordObject({
      type: 'insight',
      content: w.insightText,
      insight_status: 'candidate',
      supporting_evidence_ids: [req.actionId],
    } as never);
    outcome.insightCandidateId = ins.id;
  }

  return outcome;
}

/**
 * 文件后端（M3 实验空间）完成行动的下沉端口：由 UI 层用 data-command + applyRemoteCommit 实现。
 * 8A：direct/brief 走 CompleteAction；完整复盘正文走 CompleteActionWithReflection；
 * AI 认识候选（insight）属 8B，仍未迁移，保持整体拦截。
 */
export interface FileCompletionSink {
  completeAction(cmd: {
    action_id: string;
    /** 判别位：direct=L0 仅完成事实；brief=简短完成（备注/差距/出口标量，非完整复盘） */
    completion_mode: 'direct' | 'brief';
    result_note?: string | null;
    gap_reason?: string | null;
    next_resolution?: string | null;
  }): Promise<unknown>;
  /** 8A：完成当下即完整复盘（Action + full-reflection 同一事务） */
  completeActionWithReflection(cmd: {
    action_id: string;
    content: string;
    reflection_source?: 'six-questions' | 'freeform';
    review_answers?: Record<string, string> | null;
    gap_reason?: string | null;
    next_resolution?: string | null;
  }): Promise<{ reflection?: { id?: string } | null } | unknown>;
}

/** AI 认识候选（8B）尚未迁移到主进程权威管线时抛出，UI 据此保留弹窗、不产生半提交 */
export class CompletionPartNotMigratedError extends Error {
  constructor(public readonly part: 'reflection' | 'insight') {
    super(part === 'reflection' ? '完整复盘正文尚未迁移到文件权威管线' : '修正认识候选尚未迁移到文件权威管线');
    this.name = 'CompletionPartNotMigratedError';
  }
}

/** 只保留非空的六问答案 */
function nonEmptyReview(review: Record<string, string> | undefined): Record<string, string> | null {
  if (!review) return null;
  const out: Record<string, string> = {};
  Object.entries(review).forEach(([k, v]) => {
    if (v && v.trim()) out[k] = v;
  });
  return Object.keys(out).length ? out : null;
}

/**
 * 文件后端版完成（异步，8A）：
 * - insight（修正认识候选）属 8B，仍整体拦截，杜绝半提交；
 * - L2 六问有正文 → CompleteActionWithReflection（Action + full-reflection 一事务）；
 * - 其余 L0/L1、只选差距/出口的 L2 → CompleteAction(direct/brief)，brief 的备注/差距/出口进 completion-note。
 */
export async function finishActionFile(sink: FileCompletionSink, req: CompletionRequest): Promise<CompletionOutcome> {
  const w = assembleCompletionWrite(req);
  if (w.insightText) throw new CompletionPartNotMigratedError('insight');

  // 8A：完整复盘正文走独立命令（Action 完成 + full-reflection 原子提交）
  if (w.reflectionText) {
    const res = await sink.completeActionWithReflection({
      action_id: req.actionId,
      content: w.reflectionText,
      reflection_source: 'six-questions',
      review_answers: nonEmptyReview(req.review),
      gap_reason: w.calibration?.gap_reason ?? null,
      next_resolution: w.calibration?.next_resolution ?? null,
    });
    const reflectionId =
      res && typeof res === 'object' && 'reflection' in res &&
      (res as { reflection?: { id?: string } | null }).reflection?.id
        ? String((res as { reflection: { id: string } }).reflection.id)
        : null;
    return { actionId: req.actionId, level: req.level, reflectionId, insightCandidateId: null };
  }

  const isBrief = w.resultNote !== undefined || !!w.calibration;
  await sink.completeAction({
    action_id: req.actionId,
    completion_mode: isBrief ? 'brief' : 'direct',
    ...(w.resultNote !== undefined ? { result_note: w.resultNote } : {}),
    ...(w.calibration ? { gap_reason: w.calibration.gap_reason, next_resolution: w.calibration.next_resolution } : {}),
  });
  return { actionId: req.actionId, level: req.level, reflectionId: null, insightCandidateId: null };
}
