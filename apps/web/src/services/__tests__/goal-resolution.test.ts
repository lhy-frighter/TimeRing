/**
 * goal-resolution 单测：方向假设"结束探索"三级路径。
 * L0 一键 completed 不写反思；L1 留一句→reflection；L2 结论映射状态（证实completed/证伪released/不确定revised）；
 * 全空不建 reflection；不自动生成 insight（认识候选走确认门，在组件层）。
 */
import { describe, it, expect } from 'vitest';
import type { Kernel, AnyObject } from '@growth-partner/kernel';
import {
  finishGoalExploration, buildGoalReflectionContent, GOAL_VERDICTS,
} from '../goal-resolution';

function makeFakeKernel() {
  const store: AnyObject[] = [{
    id: 'g1', type: 'goal', status: 'active', goal_status: 'exploring', title: '探索：数模方向',
  } as unknown as AnyObject];
  let n = 0;
  const transitions: { id: string; to: string }[] = [];
  const kernel = {
    store, transitions,
    transitionTypeStatus(id: string, to: string) {
      transitions.push({ id, to });
      const idx = store.findIndex((o) => o.id === id);
      store[idx] = { ...store[idx], goal_status: to } as AnyObject;
      return store[idx];
    },
    recordObject(input: Record<string, unknown>): AnyObject {
      const o = { id: `new-${++n}`, source: 'user', status: 'active', ...input } as unknown as AnyObject;
      store.push(o);
      return o;
    },
  };
  return kernel as unknown as Kernel & { store: AnyObject[]; transitions: { id: string; to: string }[] };
}

describe('buildGoalReflectionContent', () => {
  it('只汇编非空字段并带标签，全空返回空串', () => {
    const t = buildGoalReflectionContent('更有感觉', '', '  ');
    expect(t).toBe('【这次探索让我知道】更有感觉');
    expect(buildGoalReflectionContent(undefined, undefined, undefined)).toBe('');
  });
  it('三段都在时按序拼接', () => {
    const t = buildGoalReflectionContent('a', 'b', 'c');
    expect(t).toBe('【这次探索让我知道】a\n【意外】b\n【另一种解释】c');
  });
});

describe('finishGoalExploration 三级', () => {
  it('L0 直接结束：completed，不建任何衍生对象', () => {
    const k = makeFakeKernel();
    const out = finishGoalExploration(k, { goalId: 'g1', level: 0 });
    expect(out.status).toBe('completed');
    expect(k.transitions).toEqual([{ id: 'g1', to: 'completed' }]);
    expect(k.store.filter((o) => o.type === 'reflection')).toHaveLength(0);
    expect(out.reflectionId).toBeNull();
  });

  it('L1 留一句：completed 且建一条链到目标的 reflection', () => {
    const k = makeFakeKernel();
    const out = finishGoalExploration(k, { goalId: 'g1', level: 1, learned: '我比想象中更能坐得住' });
    expect(out.status).toBe('completed');
    const r = k.store.find((o) => o.type === 'reflection') as Record<string, unknown>;
    expect(r).toBeTruthy();
    expect(r.trigger_event_ids).toEqual(['g1']);
    expect(String(r.content)).toContain('更能坐得住');
    expect(out.reflectionId).toBe(r.id);
  });

  it('L1 留空：不建空 reflection', () => {
    const k = makeFakeKernel();
    finishGoalExploration(k, { goalId: 'g1', level: 1, learned: '   ' });
    expect(k.store.filter((o) => o.type === 'reflection')).toHaveLength(0);
  });

  it('L2 结论三选正确映射目标状态', () => {
    const expectStatus = (v: string, to: string) => {
      const k = makeFakeKernel();
      const out = finishGoalExploration(k, { goalId: 'g1', level: 2, verdict: v as never, learned: 'x' });
      expect(out.status).toBe(to);
    };
    expectStatus('confirmed', 'completed');
    expectStatus('disproved', 'released');
    expectStatus('unclear', 'revised');
    expect(GOAL_VERDICTS).toHaveLength(3);
  });

  it('L2 不选结论：平静 completed（不强迫下判断）', () => {
    const k = makeFakeKernel();
    const out = finishGoalExploration(k, { goalId: 'g1', level: 2, verdict: '', surprise: '有点难' });
    expect(out.status).toBe('completed');
  });

  it('L1 不读取 surprise/alternative（只有 L2 才展开这些字段）', () => {
    const k = makeFakeKernel();
    finishGoalExploration(k, { goalId: 'g1', level: 1, learned: '一点', surprise: '不应出现' } as never);
    const r = k.store.find((o) => o.type === 'reflection') as Record<string, unknown>;
    expect(String(r.content)).not.toContain('不应出现');
  });
});
