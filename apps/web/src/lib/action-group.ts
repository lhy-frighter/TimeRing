/**
 * action-group — 把待办行动按"父目标（清单容器）"分组的纯函数（M2A 反馈⑦）。
 * 同一份多步计划生成的行动共享 parent_goal_id，在今日页收进同一个清单框；
 * 没有父目标、或父目标已不存在的行动作为"散行动"平铺（保持旧表现）。
 */

export interface GroupableAction {
  id: string;
  parent_goal_id?: string | null;
  step_number?: number | null;
}

export interface ActionGroup {
  goalId: string;
  actionIds: string[];
}

export interface GroupResult {
  /** 有有效父目标的清单组，按组内最早出现顺序排列；组内按 step_number、再按原顺序 */
  groups: ActionGroup[];
  /** 不属于任何清单组的散行动 id，保持输入顺序 */
  orphanIds: string[];
}

export function groupActionsByGoal<T extends GroupableAction>(
  actions: T[],
  hasGoal: (goalId: string) => boolean,
): GroupResult & { byId: Map<string, T> } {
  const byId = new Map<string, T>();
  actions.forEach((a) => byId.set(a.id, a));

  const groups: ActionGroup[] = [];
  const groupIndex = new Map<string, number>();
  const orphanIds: string[] = [];

  actions.forEach((a) => {
    const pid = a.parent_goal_id;
    if (pid && hasGoal(pid)) {
      let gi = groupIndex.get(pid);
      if (gi === undefined) {
        gi = groups.length;
        groupIndex.set(pid, gi);
        groups.push({ goalId: pid, actionIds: [] });
      }
      groups[gi].actionIds.push(a.id);
    } else {
      orphanIds.push(a.id);
    }
  });

  // 组内按 step_number 升序（空值排最后），保持同序号的原始相对顺序（稳定）
  groups.forEach((g) => {
    g.actionIds.sort((x, y) => {
      const sx = byId.get(x)?.step_number;
      const sy = byId.get(y)?.step_number;
      if (sx == null && sy == null) return 0;
      if (sx == null) return 1;
      if (sy == null) return -1;
      return sx - sy;
    });
  });

  return { groups, orphanIds, byId };
}
