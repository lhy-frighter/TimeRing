/**
 * 情境组装器 — 为 AI 对话组装相关上下文。
 *
 * 最简实现：按目标 + 关键词关联过往行动结果。
 * 不做向量检索（Phase 5 范围外）。
 * Level 0 可用：纯数据组装，不依赖模型。
 */
import type { Kernel } from '../kernel';

export interface AssembledContext {
  /** 活跃目标摘要 */
  activeGoals: Array<{
    id: string;
    title: string;
    description: string;
    timeframe: string | null;
  }>;
  /** 待办行动 */
  pendingActions: Array<{
    id: string;
    title: string;
    due_date: string | null;
    parent_goal_id: string | null;
  }>;
  /** 最近完成的行动（含结果） */
  recentCompletedActions: Array<{
    id: string;
    title: string;
    completed_at: string | null;
    result_note?: string;
  }>;
  /** 最近的反思 */
  recentReflections: Array<{
    id: string;
    content: string;
    created_at: string;
  }>;
  /** 已确认的洞察 */
  confirmedInsights: Array<{
    id: string;
    content: string;
  }>;
  /** 待确认提案数 */
  pendingProposalCount: number;
  /** 开放问题 */
  openQuestions: Array<{
    id: string;
    content: string;
  }>;
}

/**
 * 组装当前情境摘要 — 供模型网关在生成时注入。
 */
export function assembleContext(kernel: Kernel): AssembledContext {
  const activeGoals = kernel.queryContext({ type: 'goal', status: 'active' })
    .filter((g) => (g as Record<string, unknown>).goal_status === 'active'
      || (g as Record<string, unknown>).goal_status === 'exploring')
    .map((g) => {
      const o = g as Record<string, unknown>;
      return {
        id: o.id as string,
        title: o.title as string,
        description: (o.description as string) ?? '',
        timeframe: (o.timeframe as string | null) ?? null,
      };
    });

  const pendingActions = kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => {
      const s = (a as Record<string, unknown>).action_status as string;
      return s === 'pending' || s === 'in-progress';
    })
    .sort((a, b) => {
      const da = (a as Record<string, unknown>).due_date as string | null;
      const db = (b as Record<string, unknown>).due_date as string | null;
      if (!da) return 1;
      if (!db) return -1;
      return da.localeCompare(db);
    })
    .slice(0, 5)
    .map((a) => {
      const o = a as Record<string, unknown>;
      return {
        id: o.id as string,
        title: o.title as string,
        due_date: (o.due_date as string | null) ?? null,
        parent_goal_id: (o.parent_goal_id as string | null) ?? null,
      };
    });

  const recentCompletedActions = kernel.queryContext({ type: 'action', status: 'active' })
    .filter((a) => (a as Record<string, unknown>).action_status === 'done')
    .sort((a, b) => {
      const ca = (a as Record<string, unknown>).completed_at as string | null;
      const cb = (b as Record<string, unknown>).completed_at as string | null;
      if (!ca) return 1;
      if (!cb) return -1;
      return cb.localeCompare(ca);
    })
    .slice(0, 5)
    .map((a) => {
      const o = a as Record<string, unknown>;
      return {
        id: o.id as string,
        title: o.title as string,
        completed_at: (o.completed_at as string | null) ?? null,
        result_note: (o.result_note as string | undefined),
      };
    });

  const recentReflections = kernel.queryContext({ type: 'reflection', status: 'active' })
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 3)
    .map((r) => {
      const o = r as Record<string, unknown>;
      return {
        id: o.id as string,
        content: o.content as string,
        created_at: o.created_at as string,
      };
    });

  const confirmedInsights = kernel.queryContext({ type: 'insight', status: 'active' })
    .filter((i) => (i as Record<string, unknown>).insight_status === 'confirmed')
    .slice(0, 5)
    .map((i) => {
      const o = i as Record<string, unknown>;
      return {
        id: o.id as string,
        content: o.content as string,
      };
    });

  const openQuestions = kernel.queryContext({ type: 'question', status: 'active' })
    .filter((q) => {
      const s = (q as Record<string, unknown>).question_status as string;
      return s === 'open' || s === 'exploring';
    })
    .slice(0, 3)
    .map((q) => {
      const o = q as Record<string, unknown>;
      return {
        id: o.id as string,
        content: o.content as string,
      };
    });

  return {
    activeGoals,
    pendingActions,
    recentCompletedActions,
    recentReflections,
    confirmedInsights,
    pendingProposalCount: kernel.getPendingProposals().length,
    openQuestions,
  };
}

/**
 * 将情境组装为纯文本摘要，供注入 system prompt。
 */
export function formatContextForPrompt(ctx: AssembledContext): string {
  const lines: string[] = [];
  lines.push('【用户当前并行事项与记录（背景信息，不是本次话题）】');
  lines.push('重要：下面是用户生活中同时进行的其它事项，它们彼此独立，未必与本次对话相关。不要假设它们为本次话题服务，不要在它们与本次话题之间建立目的或因果关系，除非用户在本次消息中明确把它们联系起来。请始终围绕用户本次实际说的内容回应。');

  if (ctx.activeGoals.length > 0) {
    lines.push('并行的目标（未必是本次话题）：');
    for (const g of ctx.activeGoals) {
      lines.push(`- ${g.title}${g.timeframe ? `（${g.timeframe}）` : ''}${g.description ? `：${g.description}` : ''}`);
    }
  }

  if (ctx.pendingActions.length > 0) {
    lines.push('并行的待办（未必是本次话题）：');
    for (const a of ctx.pendingActions) {
      lines.push(`- ${a.title}${a.due_date ? `（截止 ${a.due_date.slice(0, 10)}）` : ''}`);
    }
  }

  if (ctx.recentCompletedActions.length > 0) {
    lines.push('最近完成：');
    for (const a of ctx.recentCompletedActions) {
      lines.push(`- ${a.title}${a.result_note ? `（结果：${a.result_note}）` : ''}`);
    }
  }

  if (ctx.recentReflections.length > 0) {
    lines.push('最近反思：');
    for (const r of ctx.recentReflections) {
      lines.push(`- ${r.content.slice(0, 100)}`);
    }
  }

  if (ctx.confirmedInsights.length > 0) {
    lines.push('已确认的认识：');
    for (const i of ctx.confirmedInsights) {
      lines.push(`- ${i.content.slice(0, 100)}`);
    }
  }

  if (ctx.openQuestions.length > 0) {
    lines.push('未想清楚的问题：');
    for (const q of ctx.openQuestions) {
      lines.push(`- ${q.content}`);
    }
  }

  if (ctx.pendingProposalCount > 0) {
    lines.push(`有 ${ctx.pendingProposalCount} 个待确认提案。`);
  }

  return lines.join('\n');
}
