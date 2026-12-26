/**
 * 对象状态机 — 定义每种对象类型的合法状态转换。
 *
 * 两层状态：
 *   1. 通用生命周期 status: proposed → active → archived/deleted/superseded
 *   2. 类型特有状态: action_status / goal_status / commitment_status / question_status / insight_status
 *
 * 依据《内核规范 v0.5》第七章。
 */

/** 通用生命周期状态转换图 */
const LIFECYCLE_TRANSITIONS: Record<string, string[]> = {
  proposed: ['active', 'deleted'],           // 确认→active，拒绝时对象不写入（不进此图）
  active: ['archived', 'deleted', 'superseded'],
  archived: ['active', 'deleted'],           // 归档可恢复
  deleted: ['active'],                       // 软删除可恢复（restore）
  superseded: [],                            // 被取代后终态
};

/** 类型特有状态转换图（v2：状态枚举去道德评价，见 HUMAN-KERNEL-SPEC §七） */
const TYPE_STATUS_TRANSITIONS: Record<string, Record<string, string[]>> = {
  action: {
    pending: ['in-progress', 'done', 'cancelled'],
    'in-progress': ['done', 'cancelled', 'pending'],
    done: [],       // 终态（可通过 supersede 创建新版本）
    cancelled: ['pending'], // 放一放之后可以重新捡起来
  },
  goal: {
    // exploring = 方向假设；一次短期假设探索可被直接证实并收尾(completed)；released = 先放下（可重开）；revised = 重新考虑中
    exploring: ['active', 'completed', 'released', 'revised'],
    active: ['completed', 'released', 'revised', 'exploring'],
    completed: ['revised'],
    released: ['exploring', 'active', 'revised'],
    revised: ['exploring', 'active', 'completed', 'released'],
  },
  commitment: {
    // paused 取代 broken（暂停不是违背）
    active: ['fulfilled', 'paused', 'withdrawn', 'revised', 'expired'],
    fulfilled: ['revised'],
    paused: ['active', 'withdrawn', 'revised'],
    withdrawn: ['active'],
    revised: ['active', 'fulfilled', 'paused', 'withdrawn', 'expired'],
    expired: ['active', 'revised'],
  },
  question: {
    open: ['exploring', 'resolved'],
    exploring: ['resolved', 'open'],
    resolved: ['open'],   // 重新打开
  },
  insight: {
    candidate: ['confirmed', 'rejected'],
    // 已确认的暂时认识仍可被用户改写/撤回：回到候选或不再保留（不做永久删除）
    confirmed: ['candidate', 'rejected'],
    rejected: ['candidate'], // 新证据可重新候选
  },
};

/** 类型特有状态字段名 */
const TYPE_STATUS_FIELD: Record<string, string> = {
  action: 'action_status',
  goal: 'goal_status',
  commitment: 'commitment_status',
  question: 'question_status',
  insight: 'insight_status',
};

export class StateMachineError extends Error {
  constructor(
    message: string,
    public readonly objectType: string,
    public readonly from: string,
    public readonly to: string,
  ) {
    super(message);
    this.name = 'StateMachineError';
  }
}

/**
 * 校验通用生命周期状态转换是否合法。
 */
export function validateLifecycleTransition(objectType: string, from: string, to: string): void {
  const allowed = LIFECYCLE_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) {
    throw new StateMachineError(
      `非法生命周期转换 [${objectType}]: ${from} → ${to}`,
      objectType,
      from,
      to,
    );
  }
}

/**
 * 校验类型特有状态转换是否合法。
 */
export function validateTypeStatusTransition(
  objectType: string,
  statusField: string,
  from: string,
  to: string,
): void {
  const transitions = TYPE_STATUS_TRANSITIONS[objectType]?.[from];
  if (!transitions) {
    throw new StateMachineError(
      `未知状态 [${objectType}.${statusField}]: ${from}`,
      objectType,
      from,
      to,
    );
  }
  if (!transitions.includes(to)) {
    throw new StateMachineError(
      `非法状态转换 [${objectType}.${statusField}]: ${from} → ${to}`,
      objectType,
      from,
      to,
    );
  }
}

/**
 * 获取对象类型的特有状态字段名（如果有）。
 */
export function getTypeStatusField(objectType: string): string | null {
  return TYPE_STATUS_FIELD[objectType] ?? null;
}

/**
 * 判断对象是否处于终态（不可再变更类型特有状态）。
 */
export function isTerminalTypeStatus(objectType: string, status: string): boolean {
  const transitions = TYPE_STATUS_TRANSITIONS[objectType]?.[status];
  return transitions !== undefined && transitions.length === 0;
}

/**
 * 获取某类型特有状态的所有合法后继状态。
 */
export function getAllowedNextStatuses(objectType: string, current: string): string[] {
  return TYPE_STATUS_TRANSITIONS[objectType]?.[current] ?? [];
}
