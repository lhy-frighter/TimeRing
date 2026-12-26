/**
 * M4 学习闭环·C：下一次安排时主动带回经验的**本地确定性匹配**（纯函数，无 IO）。
 *
 * 设计约束（开工卡 C）：
 * - 触发时机 = 用户正在安排任务。用「当前任务 + 用户明确给出的学习目标」去核对
 *   现有可读复盘及其有效来源行动。
 * - 首版只做本地确定性匹配，复用已有字段；**样例文字/文件名/对象 ID 不得成为
 *   生产特判**——因此这里没有任何针对具体样例的分支，只有通用的词面重合打分。
 * - 同类新输入也能命中；证据不足或无关时返回 null（界面保持安静）。
 * - 最多返回一条最相关经验，并给出「为什么现在出现」的解释与一个可选下一步。
 * - 不复制复盘正文到草稿/缓存/记忆库：这里只产出**展示与建议**，采纳动作由
 *   调用方走既有草稿路径，且草稿标题不得整段复制复盘正文。
 */

/** 一条可参与匹配的经验（已确保来源行动仍存在且 active）。 */
export interface ExperienceCandidate {
  reflectionId: string;
  /** 复盘正文（仅用于匹配与展示，不落草稿） */
  content: string;
  createdAt: string;
  /** 来源行动 */
  actionId: string;
  actionTitle: string;
  actionDetail: string;
  /** 行动完成时留下的结果备注（8A 派生字段，可能为空） */
  actionNote: string | null;
  /** 行动完成时间（展示出处用，可能为空） */
  actionCompletedAt: string | null;
  /**
   * P5：候选来源。`reflection` = 旧复盘（M4/P7 原有路径）；
   * `evidence` = 能力证据集里用户选中且仍然有效的一条。
   * 两者共用同一套词面匹配与「最多一条」规则，界面按来源说清出处。
   */
  origin?: 'reflection' | 'evidence';
  /** 证据条目的 item_id（仅 origin==='evidence'；用于「忽略」按引用记账） */
  evidenceItemId?: string;
  /** 证据条目里用户写的「能力缺口」与「适用情境」（参与匹配，也用于解释） */
  capabilityGap?: string;
  applicableContext?: string;
  /**
   * T1：这条经验来源行动的真实结算耗时（来自本机排期层）。
   * 只有点过「开始」并完成结算的行动才有；没有就留空，界面不编造耗时。
   */
  timeReference?: TimeReferenceLike;
}

/** 与 lib/action-schedule.ts 的 TimeReference 同形，这里只声明形状避免循环依赖。 */
export interface TimeReferenceLike {
  action_id: string;
  planned_minutes: number;
  actual_minutes: number;
  delta_minutes: number;
}

/** 参与匹配的任务上下文（正在安排的任务 + 用户明确给出的学习目标）。 */
export interface RecallQuery {
  taskTitle: string;
  taskDetail?: string;
  /** 用户明确给出的学习目标/主题；可选，但命中时权重更高并进入解释 */
  learningGoal?: string;
  /**
   * P5：用户在本任务上点过「忽略」的来源引用（复盘 ID / 证据条目 ID）。
   * 忽略是**按引用**的——同一任务下换一条经验仍会出现，只压掉被忽略的那一条。
   */
  excludedRefIds?: string[];
}

export interface ExperienceMatch {
  candidate: ExperienceCandidate;
  /** 命中的依据词（去重后），用于界面展示"为什么现在出现" */
  matchedTerms: string[];
  /** 来自学习目标的命中词 */
  matchedGoalTerms: string[];
  /** 来自当前任务的命中词 */
  matchedTaskTerms: string[];
  /** 解释文案：为什么现在出现 */
  reason: string;
  /** 可选下一步（由经验内容派生的动作化短句；不整段复制复盘正文） */
  suggestedStep: string;
  score: number;
  /** P5：忽略这一条时要记的引用 ID（复盘 ID 或证据条目 ID） */
  refId: string;
  /**
   * T1：这条经验的来源行动留下的真实耗时参考（计划/实际/偏差）。
   * 没有结算过就是 null —— 界面据此不显示、也不暗示任何数字。
   */
  timeReference: TimeReferenceLike | null;
}

/** T1：把真实耗时参考说成人话；不参与任何写入，只用于解释与采纳默认值。 */
export function describeTimeReference(ref: TimeReferenceLike | null | undefined): string | null {
  if (!ref) return null;
  const planned = Math.round(ref.planned_minutes);
  const actual = Math.round(ref.actual_minutes);
  if (!Number.isFinite(planned) || !Number.isFinite(actual) || actual <= 0) return null;
  const delta = actual - planned;
  const deltaText = delta === 0
    ? '与计划一致'
    : `比计划${delta > 0 ? '多' : '少'} ${Math.abs(delta)} 分钟`;
  return `上次类似的事计划 ${planned} 分钟、实际 ${actual} 分钟（${deltaText}）`;
}

/** 常见虚词/功能字：出现在 CJK 二元组里会制造无意义命中，过滤掉。 */
const STOP_CHARS = new Set('的了在是和与及或对于把被向从这那也都很更要就还又再才只约被为以之内中上下来去说'.split(''));

function isCJK(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return c >= 0x4e00 && c <= 0x9fff;
}

/**
 * 抽取匹配词面：
 * - 拉丁词：按非字母数字切分，长度 ≥2 的小写词；
 * - CJK：取连续汉字的二元组（bigram），过滤含虚词字的组合；
 * - 全部小写化、去标点空白。
 * 这是通用词面特征，不含任何样例特判。
 */
export function extractTerms(text: string): Set<string> {
  const out = new Set<string>();
  const lower = String(text ?? '').toLowerCase();
  // 拉丁词
  for (const w of lower.split(/[^a-z0-9]+/)) {
    if (w.length >= 2) out.add(w);
  }
  // CJK 二元组
  const chars = [...lower];
  let run = '';
  const flush = () => {
    for (let i = 0; i + 1 < run.length; i++) {
      const a = run[i];
      const b = run[i + 1];
      if (STOP_CHARS.has(a) || STOP_CHARS.has(b)) continue;
      out.add(a + b);
    }
    run = '';
  };
  for (const ch of chars) {
    if (isCJK(ch)) run += ch;
    else if (run) flush();
  }
  if (run) flush();
  return out;
}

/** 去掉虚词与标点后是否还有可用于匹配的实质词面 */
function hasSubstance(terms: Set<string>): boolean {
  return terms.size > 0;
}

/**
 * P7 隐私收口：产出**不含任何旧复盘正文/旧行动标题/匹配词**的动作化下一步短句。
 *
 * 开工卡要求「禁止从旧复盘或旧行动自动把原句、标题、匹配词写进未确认草稿」。
 * 这里刻意 **不读 content / actionTitle 的正文**：content 只参与本地匹配（见
 * matchExperienceForTask），actionTitle 只用于展示出处（见 ExperienceRecall）；
 * 二者都不进入建议，因而也不会被「采纳为草稿」写进草稿 title。
 *
 * 建议只表达两件事：当前任务（用户正在安排的内容）+ 一条可查出处的稳定引用
 * （来源行动 ID，UUID，不含隐私正文）。出处原文由用户在授权下主动打开查看。
 * 保留 content/actionTitle 形参只为调用点兼容，函数体不引用其取值。
 */
export function deriveSuggestedStep(
  _content: string,
  _actionTitle: string,
  taskTitle: string,
  actionId?: string,
): string {
  void _content;
  void _actionTitle;
  const ref = actionId ? `（出处：行动 ${actionId}）` : '（出处见召回卡片）';
  return `安排「${taskTitle}」前，回看一条已验证的旧经验${ref}`;
}

/**
 * P5：把「证据集里选中且仍然有效的条目」转成召回候选。
 *
 * 只做形状转换，不判断有效性——有效性由主进程解析（resolveEvidenceSet）给出，
 * 界面按 `state === 'live'` 过滤，避免两处各写一遍活体判定。
 */
export interface EvidenceRecallInput {
  itemId: string;
  practiceId: string;
  capabilityGap: string;
  applicableContext: string;
  practiceResult: string;
  practiceStatus: string | null;
  unitTitle: string;
  actionTitle: string;
  actionCompletedAt: string | null;
  reflectionExcerpt: string;
  confirmedAt: string | null;
}

export function evidenceCandidates(items: EvidenceRecallInput[]): ExperienceCandidate[] {
  return items.map((it) => ({
    // 证据条目没有「复盘 ID」；这里用 item_id 作稳定身份（忽略与出处都按它记账）
    reflectionId: it.itemId,
    content: it.reflectionExcerpt || it.practiceResult,
    createdAt: it.confirmedAt ?? it.actionCompletedAt ?? '',
    actionId: '',
    actionTitle: it.actionTitle,
    actionDetail: it.practiceResult,
    actionNote: null,
    actionCompletedAt: it.actionCompletedAt,
    origin: 'evidence' as const,
    evidenceItemId: it.itemId,
    capabilityGap: it.capabilityGap,
    applicableContext: it.applicableContext,
  }));
}

/**
 * 在候选经验中挑出**最多一条**与当前任务最相关者。
 * 证据规则（决定"保持安静"）：
 * - 任务词面命中 ≥2 个不同词，或
 * - 任务词面命中 ≥1 且 学习目标词面命中 ≥1。
 * 两者都不满足 → 返回 null（无关或证据不足，不勉强推荐）。
 *
 * P5 增补：
 * - `excludedRefIds` 里的候选**直接跳过**（用户点过忽略的那一条）；
 *   注意是按引用跳过，不是把整个任务关掉——换一条仍会出现。
 * - 证据集候选（origin==='evidence'）额外把用户写的「能力缺口 / 适用情境」计入词面，
 *   因为那正是他说「这条在什么条件下成立」的地方。
 */
export function matchExperienceForTask(
  query: RecallQuery,
  candidates: ExperienceCandidate[],
): ExperienceMatch | null {
  const taskText = `${query.taskTitle ?? ''} ${query.taskDetail ?? ''}`;
  const taskTerms = extractTerms(taskText);
  const goalTerms = extractTerms(query.learningGoal ?? '');
  if (!hasSubstance(taskTerms) && !hasSubstance(goalTerms)) return null;
  const excluded = new Set(query.excludedRefIds ?? []);

  let best: ExperienceMatch | null = null;
  for (const cand of candidates) {
    // 被忽略的引用不再参与（忽略按引用记账，换一条仍然会出现）
    const candRefId = cand.evidenceItemId ?? cand.reflectionId;
    if (excluded.has(candRefId)) continue;
    const candTerms = extractTerms(
      `${cand.actionTitle} ${cand.actionDetail} ${cand.actionNote ?? ''} ${cand.content}`
      + ` ${cand.capabilityGap ?? ''} ${cand.applicableContext ?? ''}`,
    );
    const matchedTask = [...taskTerms].filter((t) => candTerms.has(t));
    const matchedGoal = [...goalTerms].filter((t) => candTerms.has(t));
    // 证据规则：不足则跳过（保持安静）。
    // P7 复验收口（R2）：taskPlusGoal 必须由**不同命中词**共同支撑——
    // 若任务词与目标词是同一个词（例如都只有「变量」），不算两条独立证据，
    // 否则同名任务切换时会因为同一个词反复触发召回。
    const strongTask = matchedTask.length >= 2;
    const taskPlusGoal = matchedTask.length >= 1
      && matchedGoal.length >= 1
      && matchedGoal.some((g) => !matchedTask.includes(g));
    if (!strongTask && !taskPlusGoal) continue;

    // 打分：目标命中权重更高（用户明确给出的意图），任务命中其次；平局取较新复盘
    const score = matchedGoal.length * 3 + matchedTask.length * 2;
    const matchedTerms = [...new Set([...matchedGoal, ...matchedTask])];

    const goalPart = query.learningGoal?.trim() ? `你的目标是「${query.learningGoal.trim()}」` : null;
    const hitPart = matchedTerms.slice(0, 4).join('、');
    // 来源不同，解释里说清「这是哪一类记录」——用户要能分辨是旧复盘还是自己整理过的证据。
    const sourcePart = cand.origin === 'evidence'
      ? `你的证据集里有一条关于「${hitPart}」的记录（来自行动「${cand.actionTitle}」）`
      : `过去完成过「${cand.actionTitle}」，留下了关于「${hitPart}」的经验`;
    // T1：只有真的结算过才提耗时；没计时就完全不说数字（不编造、不暗示）
    const timePart = describeTimeReference(cand.timeReference);
    const reason = [
      `你正在安排「${query.taskTitle}」`,
      goalPart,
      sourcePart,
      timePart,
    ].filter(Boolean).join('；') + '。';

    const match: ExperienceMatch = {
      candidate: cand,
      matchedTerms,
      matchedGoalTerms: matchedGoal,
      matchedTaskTerms: matchedTask,
      reason,
      suggestedStep: deriveSuggestedStep(cand.content, cand.actionTitle, query.taskTitle, cand.actionId),
      score,
      refId: candRefId,
      timeReference: cand.timeReference ?? null,
    };
    if (
      !best ||
      match.score > best.score ||
      (match.score === best.score && match.candidate.createdAt > best.candidate.createdAt)
    ) {
      best = match;
    }
  }
  return best;
}
