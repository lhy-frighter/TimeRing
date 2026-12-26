/**
 * DevelopmentNavigationService — 外循环（方向发现）编排。
 *
 * Phase E 最小版：启发式机会（纯本地规则，无 AI 依赖，Level 0 可用）。
 * 每个机会自带九问治理信息中的可判断项：来源、成本、可逆性、认知扩展、
 * "为什么也可以不做"。AI 参与的生成后续接入（必须标注"AI 联想"）。
 */
import type { Origin } from '@growth-partner/kernel';

export type OpportunityKind = 'adjacent' | 'wall-breaking';

export interface OpportunityCard {
  kind: OpportunityKind;
  /** 邻接机会：与你正在做的事相邻的领域；破壁机会：打破信息茧房的路径 */
  title: string;
  detail: string;
  /** 为什么也可以不做（明确陈述放弃的合理性） */
  whySkippingIsOK: string;
  /** 成本估计 */
  estimatedCost: string;
  reversibility: 'reversible' | 'partially-reversible' | 'irreversible';
  /** 可能扩展的认知 */
  expectedLearning: string;
  /** 机会来源声明（诚实：这是启发式，不是洞见） */
  source: '启发式规则（本地）';
}

export const ORIGIN_LABELS: Record<Origin, string> = {
  necessary: '必要责任',
  'external-expectation': '外部期待',
  'self-chosen': '自主选择',
  exploratory: '主动探索',
  unknown: '还不确定',
};

/**
 * 依据一个"正在做的事"（含来源标记）生成邻接 + 破壁两个机会。
 * 这不是推荐"你应该做什么"，而是提供观察同一件事的不同窗口。
 */
export function heuristicOpportunities(taskTitle: string, origin: Origin): OpportunityCard[] {
  const originLabel = ORIGIN_LABELS[origin] ?? ORIGIN_LABELS.unknown;

  const adjacent: OpportunityCard = {
    kind: 'adjacent',
    title: `看看「${taskTitle}」背后的领域`,
    detail: `花 20 分钟粗略了解这件事所属的领域里的人在关心什么——一篇科普、一个公开课目录、或这个领域的人常去的社区。不需要深入，只是看看。`,
    whySkippingIsOK: '不做完全可以——有些事做完就好，不需要对它产生兴趣。',
    estimatedCost: '约 20 分钟',
    reversibility: 'reversible',
    expectedLearning: '这个领域大致长什么样，是否有一点让你在意的东西',
    source: '启发式规则（本地）',
  };

  const wallBreaking: OpportunityCard = {
    kind: 'wall-breaking',
    title: '问一个圈子外的人',
    detail: `找一个和「${taskTitle}」完全不同专业/行业的朋友，问问他们：这个事在你眼里是什么样子？他们的答案可能和你以为的完全不同。`,
    whySkippingIsOK: '如果你身边暂时没有合适的人，跳过就好，不用勉强社交。',
    estimatedCost: '一次 10 分钟的对话',
    reversibility: 'reversible',
    expectedLearning: '同一件事在别人眼里可以完全不同——这本身就是信息',
    source: '启发式规则（本地）',
  };

  // 必要责任类任务：额外提供"最小化"视角，防止过度投入外部要求
  if (origin === 'necessary' || origin === 'external-expectation') {
    return [
      {
        ...adjacent,
        detail: `${adjacent.detail}（这件事的来源是「${originLabel}」——了解领域可以帮助你判断要投入多少，而不是要爱上它。）`,
      },
      wallBreaking,
    ];
  }

  return [adjacent, wallBreaking];
}

/** 把一个机会转成探索实验（action 输入，交由 kernel.recordObject 创建） */
export function experimentFromOpportunity(
  card: OpportunityCard,
  taskTitle: string,
): {
  title: string;
  description: string;
  action_kind: 'experiment';
  expected_learning: string;
  estimated_cost: string;
  reversibility: 'reversible' | 'partially-reversible' | 'irreversible';
  origin: Origin;
} {
  return {
    title: `[探索] ${card.title}`,
    description: `${card.detail}\n\n（起因：${taskTitle}）`,
    action_kind: 'experiment',
    expected_learning: card.expectedLearning,
    estimated_cost: card.estimatedCost,
    reversibility: card.reversibility,
    origin: 'exploratory',
  };
}
