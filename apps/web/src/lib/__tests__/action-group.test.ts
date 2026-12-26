/**
 * action-group 单测：按父目标分组、散行动平铺、组内 step_number 排序、失效父目标回退散行动。
 */
import { describe, it, expect } from 'vitest';
import { groupActionsByGoal } from '../action-group';

describe('groupActionsByGoal', () => {
  it('同父目标收进一组，无父目标作为散行动', () => {
    const actions = [
      { id: 'a', parent_goal_id: 'g1', step_number: 2 },
      { id: 'b', parent_goal_id: null },
      { id: 'c', parent_goal_id: 'g1', step_number: 1 },
    ];
    const r = groupActionsByGoal(actions, (g) => g === 'g1');
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].goalId).toBe('g1');
    expect(r.groups[0].actionIds).toEqual(['c', 'a']); // step_number 升序
    expect(r.orphanIds).toEqual(['b']);
  });

  it('多个父目标各成一组，按首次出现顺序', () => {
    const actions = [
      { id: '1', parent_goal_id: 'gA' },
      { id: '2', parent_goal_id: 'gB' },
      { id: '3', parent_goal_id: 'gA' },
    ];
    const r = groupActionsByGoal(actions, () => true);
    expect(r.groups.map((g) => g.goalId)).toEqual(['gA', 'gB']);
    expect(r.groups[0].actionIds).toEqual(['1', '3']);
  });

  it('父目标已不存在 → 回退为散行动，不丢', () => {
    const actions = [{ id: 'x', parent_goal_id: 'gone' }];
    const r = groupActionsByGoal(actions, () => false);
    expect(r.groups).toHaveLength(0);
    expect(r.orphanIds).toEqual(['x']);
  });

  it('byId 可取回原对象', () => {
    const actions = [{ id: 'x', parent_goal_id: null, extra: 7 }];
    const r = groupActionsByGoal(actions, () => false);
    expect(r.byId.get('x')?.extra).toBe(7);
  });
});
