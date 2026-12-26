/**
 * action-link — M2B·B2 行动与目标/承诺的「松耦合」纯逻辑与落库。
 *
 * 设计纪律（见 docs/M2B-PLAN.md v2 · B2）：
 * - 行动允许独立存在（QuickRecord 直接建的散行动没有父目标，完全合法）。
 * - 经由目标产生行动时写 parent_goal_id，并把该目标的活跃承诺派生写入 commitment_ref_id；
 *   单一权威仍在 commitment.related_goal_id（B1），这里只顺挂、不回存目标。
 * - why（why_ref_ids）永远可空：加一步/挂接都不要求填理由。
 * - 允许事后解除挂接（detach）：只清空挂接字段，行动本身保留，变为独立散行动。
 * - 协作三方式（自己完成/与 AI 协作/委托 AI）只在确有 AI 参与时出现，属 M2C 接线；
 *   Level 0 本服务不涉及，纯个人行动不会被要求选择执行方式。
 * - 不新增 Schema 字段，全部复用 parent_goal_id / commitment_ref_id / step_number。
 */
import type { Kernel, AnyObject } from '@growth-partner/kernel';
import { findCommitmentByGoal } from './commitment-wizard';

/**
 * 挂接到某目标时要写入的补丁（纯函数）：父目标 + 该目标当前活跃承诺（无承诺则置空）。
 * 不写 why_ref_ids —— 理由可空。
 */
export function buildAttachPatch(goalId: string, commitment?: AnyObject | null): Record<string, unknown> {
  return {
    parent_goal_id: goalId,
    commitment_ref_id: commitment ? commitment.id : null,
  };
}

/** 解除挂接补丁（纯函数）：清空父目标/承诺/步骤序号，行动降级为独立散行动（不删除）。 */
export function buildDetachPatch(): Record<string, unknown> {
  return {
    parent_goal_id: null,
    commitment_ref_id: null,
    step_number: null,
  };
}

export interface AddStepInput {
  title: string;
  goalId: string;
}

/** 在某目标的清单下新增一步（pending）。理由留空、不弹协作方式。返回新建行动。 */
export function addStepUnderGoal(kernel: Kernel, input: AddStepInput): AnyObject {
  const title = input.title.trim();
  if (!title) throw new Error('行动内容为空');
  const commitment = findCommitmentByGoal(kernel, input.goalId);
  const record: Record<string, unknown> = {
    type: 'action',
    title,
    action_status: 'pending',
    action_kind: 'task',
    ...buildAttachPatch(input.goalId, commitment),
  };
  return kernel.recordObject(record as never);
}

/** 把一条已存在的（独立）行动事后挂到某目标清单下，顺带顺挂其活跃承诺。 */
export function attachActionToGoal(kernel: Kernel, actionId: string, goalId: string): void {
  const commitment = findCommitmentByGoal(kernel, goalId);
  kernel.updateObject(actionId, buildAttachPatch(goalId, commitment));
}

/** 把一条行动从目标清单中移出，变为独立散行动（保留行动与完成历史）。 */
export function detachAction(kernel: Kernel, actionId: string): void {
  kernel.updateObject(actionId, buildDetachPatch());
}
