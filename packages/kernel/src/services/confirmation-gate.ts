/**
 * 确认门服务 — AI 只提交提案，一切中高影响变更必须过用户确认门。
 *
 * 四等权按钮（体验规范硬约束）：
 *   确认接受 / 修改后接受 / 拒绝 / 稍后提醒
 * 不允许只有"同意"一个按钮，不允许诱导默认同意。
 *
 * 依据《内核规范 v0.5》第八章 + 《UI/UX 体验规范 v0.1.2》确认门章节。
 */
import type { Proposal } from '../schema/events';
import type { ObjectType } from '../schema/common';

/** 影响等级 */
export type ImpactLevel = 'low' | 'medium' | 'high';

/** 确认门决策 */
export type GateDecision = 'accept' | 'modify' | 'reject' | 'later';

/** 确认门结果 */
export interface GateResult {
  decision: GateDecision;
  /** 修改后接受时，用户修改后的对象数据 */
  modifiedObject?: Record<string, unknown>;
  /** 用户备注（拒绝理由、修改说明） */
  note?: string;
  decidedAt: string;
}

/**
 * 影响等级判定规则。
 *
 * high:   修改个人模型/价值方向、删除已有对象、批量变更
 * medium: 创建洞察/目标/承诺、更新已有对象核心字段
 * low:    创建笔记/问题/事件、补充标签、派生制品
 */
export function classifyImpact(
  objectType: ObjectType,
  operation: 'create' | 'update' | 'delete',
  changedFields?: string[],
): ImpactLevel {
  // 删除操作一律 high
  if (operation === 'delete') return 'high';

  // 个人模型和价值方向变更是 high
  if (objectType === 'model' || objectType === 'value') return 'high';

  // 洞察确认是 medium（候选→确认影响自我认知）
  if (objectType === 'insight') return 'medium';

  // 目标、承诺变更是 medium
  if (objectType === 'goal' || objectType === 'commitment') return 'medium';

  // 更新核心内容字段是 medium
  if (operation === 'update' && changedFields) {
    const coreFields = ['content', 'title', 'description', 'deadline', 'due_date'];
    if (changedFields.some((f) => coreFields.includes(f))) return 'medium';
  }

  // 其余为 low
  return 'low';
}

/**
 * 判断某操作是否需要过确认门。
 *
 * 所有 AI 发起的变更都需要确认（无论影响等级）。
 * low 影响可以用轻量确认（内联气泡），medium/high 需要标准确认门面板。
 */
export function requiresConfirmation(actor: 'user' | 'ai' | 'system'): boolean {
  return actor === 'ai';
}

/**
 * 判断是否需要标准确认门面板（vs 轻量内联确认）。
 */
export function requiresFullGate(impact: ImpactLevel): boolean {
  return impact === 'medium' || impact === 'high';
}

/** 提案过期时间（毫秒）。默认 7 天。 */
const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 检查提案是否已过期。
 */
export function isProposalExpired(proposal: Proposal, now: Date = new Date()): boolean {
  const createdAt = new Date(proposal.created_at);
  return now.getTime() - createdAt.getTime() > PROPOSAL_TTL_MS;
}

/**
 * 获取过期提案列表。
 */
export function getExpiredProposals(proposals: Proposal[], now: Date = new Date()): Proposal[] {
  return proposals.filter(
    (p) => p.proposal_status === 'pending' && isProposalExpired(p, now),
  );
}

/**
 * 确认门配置 — 不同影响等级的 UI 要求。
 */
export const GATE_UI_CONFIG: Record<ImpactLevel, {
  title: string;
  /** 理由永远可选：可以邀请用户附理由帮助系统学习，但绝不强制（宪法主张 6） */
  allowOptionalReason: boolean;
  showModify: boolean;
  dangerStyle: boolean;
}> = {
  low: {
    title: 'AI 提议',
    allowOptionalReason: true,
    showModify: true,
    dangerStyle: false,
  },
  medium: {
    title: '请确认这个变更',
    allowOptionalReason: true,
    showModify: true,
    dangerStyle: false,
  },
  high: {
    title: '这个变更影响较大，请仔细确认',
    allowOptionalReason: true,
    showModify: true,
    dangerStyle: true,
  },
};

/**
 * 校验确认门决策的合法性。
 * 宪法主张 6：拒绝永远不需要理由——理由只能邀请、不能强制，不填写不产生任何后果。
 */
export function validateGateDecision(
  impact: ImpactLevel,
  decision: GateDecision,
  note?: string,
): { valid: boolean; error?: string } {
  void impact;
  if (decision === 'reject') return { valid: true };
  if (decision === 'modify' && !note?.trim()) {
    return { valid: false, error: '请提供修改后的内容' };
  }
  return { valid: true };
}
