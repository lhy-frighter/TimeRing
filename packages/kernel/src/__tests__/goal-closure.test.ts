/**
 * M2B·B1 收尾：结束目标的级联 + 此刻视图不再显示已结束项。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { Kernel } from '../kernel';
import { JsonFileStorage } from '../storage/json-file-storage';
import { generateNowView } from '../services';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let kernel: Kernel;
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-closure-'));
  kernel = new Kernel({ storage: new JsonFileStorage(dir) });
});

function makeGoal(goalStatus: string) {
  return kernel.recordObject({ type: 'goal', title: 'G', goal_status: goalStatus });
}
function ref(type: string, id: string) {
  return kernel.queryContext({ type, status: 'active' }).find((o) => o.id === id) as Record<string, unknown>;
}

function makeCommitment(goalId: string | null) {
  return kernel.recordObject({
    type: 'commitment',
    content: 'C',
    commitment_status: 'active',
    related_goal_id: goalId ?? undefined,
  });
}

describe('结束目标 → 级联关联承诺（单一权威）', () => {
  it('目标完成：其唯一关联的活跃承诺被标记 fulfilled', () => {
    const g = makeGoal('active');
    const c = makeCommitment(g.id);
    kernel.transitionTypeStatus(g.id, 'completed');
    const after = ref('commitment', c.id);
    expect(after.commitment_status).toBe('fulfilled');
    expect(after.fulfilled_at).toBeTruthy();
  });

  it('目标放下：关联承诺 withdrawn', () => {
    const g = makeGoal('active');
    const c = makeCommitment(g.id);
    kernel.transitionTypeStatus(g.id, 'released');
    expect((ref('commitment', c.id)).commitment_status).toBe('withdrawn');
  });

  it('无关联承诺时结束目标不报错', () => {
    const g = makeGoal('active');
    expect(() => kernel.transitionTypeStatus(g.id, 'completed')).not.toThrow();
  });

  it('不反向自动完成目标：履行承诺不改变目标状态', () => {
    const g = makeGoal('active');
    const c = makeCommitment(g.id);
    kernel.transitionTypeStatus(c.id, 'fulfilled');
    expect((ref('goal', g.id)).goal_status).toBe('active');
  });
});

describe('此刻视图：已结束项不再占"最重要的一件事"', () => {
  it('只剩已完成目标时 mostImportant 为空', () => {
    const g = makeGoal('active');
    kernel.transitionTypeStatus(g.id, 'completed');
    expect(generateNowView(kernel).mostImportant.object).toBeNull();
  });

  it('已放下目标不再被推举', () => {
    const done = makeGoal('active');
    kernel.transitionTypeStatus(done.id, 'released');
    const live = makeGoal('active');
    expect(generateNowView(kernel).mostImportant.object?.id).toBe(live.id);
  });

  it('方向假设仍算活跃，会被推举', () => {
    const exploring = makeGoal('exploring');
    expect(generateNowView(kernel).mostImportant.object?.id).toBe(exploring.id);
  });

  it('关联目标已结束的活跃承诺不再占位（兼容无级联的历史数据）', () => {
    const g = makeGoal('completed'); // 直接造一条历史"已完成目标"
    makeCommitment(g.id);            // 历史遗留的 active 承诺
    expect(generateNowView(kernel).mostImportant.object).toBeNull();
  });
});
