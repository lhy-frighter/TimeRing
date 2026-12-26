/**
 * 视图生成器 — 从 raw_materials + event_ledger 计算页面所需数据。
 *
 * 视图是派生的：数据变更时缓存失效，可随时重算。
 * Level 0 可用：纯规则计算，不依赖模型。
 *
 * v2 修订（方向形成与成长双循环内核）：
 * - 废除全局单一成长阶段（探索期/行动期/积累期）——改为分领域"当前模式"，
 *   模式之间非等级、无优劣（宪法主张 4）。
 * - 完成行动不再自动等于成长证据：只有带结果记录（result_note）的完成
 *   才进入证据区（过渡规则；growth_evidence 对象在目标规范后引入）。
 * - capabilityChanges 语义改为"关于自己的暂时认识"（UI 措辞），数据仍取
 *   已确认洞察，但不再宣称为"能力变化"。
 */
import type { Kernel } from '../kernel';
import type { AnyObject } from '../schema/objects';

// ─── 分领域当前模式 ─────────────────────────────────────────

/** 当前模式：非等级、无优劣（维持/恢复同样合法，宪法主张 10） */
export type CurrentMode =
  | '探索'
  | '尝试'
  | '承诺'
  | '行动'
  | '复盘'
  | '维持'
  | '恢复';

export interface DomainMode {
  /** 领域标识：来自方向假设/目标的标题（用户自己的话） */
  domain: string;
  mode: CurrentMode;
  /** 判定依据（透明：告诉用户为什么是这个模式） */
  basis: string;
  goalId?: string;
}

/** 7 天内的毫秒数 */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 计算分领域当前模式。
 * 每个方向假设/目标独立判定，互不影响；没有进行中的方向时返回"维持"——
 * 维持是合法状态，不是问题（宪法主张 10）。
 */
export function computeDomainModes(kernel: Kernel, now: Date = new Date()): DomainMode[] {
  const modes: DomainMode[] = [];

  const liveGoalIds = new Set(
    kernel.queryContext({ type: 'goal', status: 'active' })
      .filter((g) => {
        const s = (g as Record<string, unknown>).goal_status as string;
        return s === 'active' || s === 'exploring';
      })
      .map((g) => g.id),
  );
  const activeCommitments = kernel.queryContext({ type: 'commitment', status: 'active' })
    .filter((c) => {
      const co = c as Record<string, unknown>;
      if (co.commitment_status !== 'active') return false;
      // 关联目标已结束则不计入领域模式（级联兜底，兼容历史数据）
      const gid = co.related_goal_id as string | null | undefined;
      return gid == null || liveGoalIds.has(gid);
    });
  for (const c of activeCommitments) {
    modes.push({
      domain: (c as Record<string, unknown>).content as string,
      mode: '承诺',
      basis: '来自你做出过阶段承诺的事',
      goalId: (c as Record<string, unknown>).related_goal_id as string | undefined,
    });
  }

  const allGoals = kernel.queryContext({ type: 'goal', status: 'active' });
  const allActions = kernel.queryContext({ type: 'action', status: 'active' });

  for (const goal of allGoals) {
    const g = goal as Record<string, unknown>;
    const related = allActions.filter((a) => (a as Record<string, unknown>).parent_goal_id === goal.id);
    const pending = related.filter((a) => {
      const s = (a as Record<string, unknown>).action_status as string;
      return s === 'pending' || s === 'in-progress';
    });
    const recentlyCompleted = related.some((a) => {
      const s = (a as Record<string, unknown>).action_status as string;
      const at = (a as Record<string, unknown>).completed_at as string | undefined;
      return s === 'done' && at && now.getTime() - new Date(at).getTime() < WEEK_MS;
    });

    if (g.goal_status === 'exploring') {
      modes.push({ domain: g.title as string, mode: '探索', basis: '这是一个方向假设，还在收集体验与证据', goalId: goal.id });
    } else if (pending.length > 0) {
      modes.push({ domain: g.title as string, mode: pending.some((a) => (a as Record<string, unknown>).action_status === 'in-progress') ? '尝试' : '行动', basis: `有 ${pending.length} 个待做的小步`, goalId: goal.id });
    } else if (recentlyCompleted) {
      modes.push({ domain: g.title as string, mode: '复盘', basis: '最近有完成的小步，可以看看它们说明了什么（也可以不看）', goalId: goal.id });
    } else {
      modes.push({ domain: g.title as string, mode: '维持', basis: '这个方向暂时没有新动作——维持本身没问题', goalId: goal.id });
    }
  }

  if (modes.length === 0) {
    modes.push({ domain: '当前没有进行中的方向', mode: '维持', basis: '不需要马上有方向——这是合法状态' });
  }

  return modes;
}

// ─── 此刻页视图 ─────────────────────────────────────────────

export interface NowView {
  /** ① 分领域当前模式（取代全局成长阶段） */
  domainModes: DomainMode[];
  /** ② 此刻最重要的一件事 */
  mostImportant: {
    object: AnyObject | null;
    source: string;
  };
  /** ③ 今天可以迈出的最小一步 */
  smallestStep: {
    action: AnyObject | null;
    isOverdue: boolean;
  };
  /** ④ 一个尚未想清楚的问题 */
  openQuestion: {
    question: AnyObject | null;
  };
  /** ⑤ 最近形成的成长证据（过渡规则：完成行动须带结果记录才算证据） */
  recentEvidence: {
    reflections: AnyObject[];
    completedActions: AnyObject[];
    insights: AnyObject[];
    total: number;
  };
  /** 待确认提案数（角标） */
  pendingProposalCount: number;
  /** 视图生成时间 */
  generatedAt: string;
}

/**
 * 生成「此刻」页视图。
 */
export function generateNowView(kernel: Kernel): NowView {
  const now = new Date().toISOString();

  const domainModes = computeDomainModes(kernel);

  // 活跃目标和行动
  // 已完成/先放下/重新考虑中的目标不再算作此刻活跃（M2B·B1 收尾）
  const activeGoals = kernel.queryContext({ type: 'goal', status: 'active' })
    .filter((g) => {
      const s = (g as Record<string, unknown>).goal_status as string;
      return s === 'active' || s === 'exploring';
    });
  const liveGoalIds = new Set(activeGoals.map((g) => g.id));
  const pendingActions = kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => (a as Record<string, unknown>).action_status !== 'done'
      && (a as Record<string, unknown>).action_status !== 'cancelled');

  // 最重要的事：取最近创建的活跃承诺，其次活跃目标
  const activeCommitments = kernel.queryContext({ type: 'commitment', status: 'active' })
    .filter((c) => {
      const co = c as Record<string, unknown>;
      if (co.commitment_status !== 'active') return false;
      // 关联目标已结束则不再占位（级联兜底，兼容历史数据）
      const gid = co.related_goal_id as string | null | undefined;
      return gid == null || liveGoalIds.has(gid);
    });
  let mostImportant: AnyObject | null = null;
  let importantSource = '';
  if (activeCommitments.length > 0) {
    mostImportant = activeCommitments[0];
    importantSource = '来自你做出过的阶段承诺';
  } else if (activeGoals.length > 0) {
    mostImportant = activeGoals[0];
    importantSource = '来自你确认过的目标';
  }

  // 最小一步：取最早到期的 pending/in-progress 行动
  const availableActions = pendingActions
    .filter((a) => (a as Record<string, unknown>).action_status === 'pending'
      || (a as Record<string, unknown>).action_status === 'in-progress')
    .sort((a, b) => {
      const da = (a as Record<string, unknown>).due_date as string | null;
      const db = (b as Record<string, unknown>).due_date as string | null;
      if (!da) return 1;
      if (!db) return -1;
      return da.localeCompare(db);
    });
  const nextAction = availableActions[0] ?? null;
  const nextDueDate = nextAction ? (nextAction as Record<string, unknown>).due_date as string | null : null;
  const isOverdue = !!(nextDueDate && new Date(nextDueDate) < new Date());

  // 未想清楚的问题：取最近的 open/exploring 问题
  const openQuestions = kernel.queryContext({ type: 'question', status: 'active' })
    .filter((q) => {
      const s = (q as Record<string, unknown>).question_status as string;
      return s === 'open' || s === 'exploring';
    });
  const openQuestion = openQuestions[0] ?? null;

  // 成长证据（过渡规则）：完成行动必须带结果记录；反思与确认洞察本身即是
  const reflections = kernel.queryContext({ type: 'reflection', status: 'active' }).slice(0, 3);
  const completedWithNote = kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => {
      const o = a as Record<string, unknown>;
      return o.action_status === 'done' && typeof o.result_note === 'string' && (o.result_note as string).trim().length > 0;
    })
    .slice(0, 3);
  const confirmedInsights = kernel.queryContext({ type: 'insight', status: 'active' })
    .filter((i) => (i as Record<string, unknown>).insight_status === 'confirmed')
    .slice(0, 3);

  const pendingProposalCount = kernel.getPendingProposals().length;

  return {
    domainModes,
    mostImportant: { object: mostImportant, source: importantSource },
    smallestStep: { action: nextAction, isOverdue },
    openQuestion: { question: openQuestion },
    recentEvidence: {
      reflections,
      completedActions: completedWithNote,
      insights: confirmedInsights,
      total: reflections.length + completedWithNote.length + confirmedInsights.length,
    },
    pendingProposalCount,
    generatedAt: now,
  };
}

// ─── 成长页视图 ─────────────────────────────────────────────

export interface GrowthView {
  /** 价值方向（含候选态） */
  values: AnyObject[];
  /** 目标（按状态分组；completed 取代 achieved，released = 先放下） */
  goals: {
    exploring: AnyObject[];
    active: AnyObject[];
    completed: AnyObject[];
    released: AnyObject[];
    revised: AnyObject[];
  };
  /** 关于自己的暂时认识（确认的洞察——不再宣称为"能力变化"） */
  capabilityChanges: AnyObject[];
  /** 成长事件：反思 + 完成行动 时间线 */
  growthTimeline: AnyObject[];
  /** 待确认候选认识 */
  candidateInsights: AnyObject[];
  /** 统计 */
  stats: {
    totalActions: number;
    completedActions: number;
    totalReflections: number;
    confirmedInsights: number;
  };
  generatedAt: string;
}

/**
 * 生成「成长」页视图。
 */
export function generateGrowthView(kernel: Kernel): GrowthView {
  const now = new Date().toISOString();

  const values = kernel.queryContext({ type: 'value', status: 'active' })
    .sort((a, b) => ((b as Record<string, unknown>).importance as number)
      - ((a as Record<string, unknown>).importance as number));

  const allGoals = kernel.queryContext({ type: 'goal', status: 'active' });
  const goals = {
    exploring: allGoals.filter((g) => (g as Record<string, unknown>).goal_status === 'exploring'),
    active: allGoals.filter((g) => (g as Record<string, unknown>).goal_status === 'active'),
    completed: allGoals.filter((g) => (g as Record<string, unknown>).goal_status === 'completed'),
    released: allGoals.filter((g) => (g as Record<string, unknown>).goal_status === 'released'),
    revised: allGoals.filter((g) => (g as Record<string, unknown>).goal_status === 'revised'),
  };

  const capabilityChanges = kernel.queryContext({ type: 'insight', status: 'active' })
    .filter((i) => (i as Record<string, unknown>).insight_status === 'confirmed');

  // 成长时间线：反思 + 已完成行动，按 created_at 倒序
  const reflections = kernel.queryContext({ type: 'reflection', status: 'active' });
  const completedActions = kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => (a as Record<string, unknown>).action_status === 'done');
  const growthTimeline = [...reflections, ...completedActions]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 20);

  const candidateInsights = kernel.queryContext({ type: 'insight', status: 'active' })
    .filter((i) => (i as Record<string, unknown>).insight_status === 'candidate');

  const allActions = kernel.queryContext({ type: 'action', status: 'active' });
  const allReflections = kernel.queryContext({ type: 'reflection', status: 'active' });

  return {
    values,
    goals,
    capabilityChanges,
    growthTimeline,
    candidateInsights,
    stats: {
      totalActions: allActions.length,
      completedActions: completedActions.length,
      totalReflections: allReflections.length,
      confirmedInsights: capabilityChanges.length,
    },
    generatedAt: now,
  };
}
