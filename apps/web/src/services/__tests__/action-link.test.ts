/**
 * action-link 单测（M2B·B2）：
 * 挂接补丁、解除补丁、目标下加一步（顺挂承诺/无承诺置空/理由不写/空标题拒绝）、事后挂接与解除。
 */
import { describe, it, expect } from 'vitest';
import type { Kernel, AnyObject } from '@growth-partner/kernel';
import {
  buildAttachPatch,
  buildDetachPatch,
  addStepUnderGoal,
  attachActionToGoal,
  detachAction,
} from '../action-link';

function makeFakeKernel(seed: AnyObject[] = []) {
  const store: AnyObject[] = seed.map((o) => ({ ...o }));
  let n = 0;
  const kernel = {
    store,
    recordObject(input: Record<string, unknown>): AnyObject {
      const o = { id: `id-${++n}`, ...input } as unknown as AnyObject;
      store.push(o);
      return o;
    },
    updateObject(id: string, patch: Record<string, unknown>): AnyObject {
      const idx = store.findIndex((o) => o.id === id);
      store[idx] = { ...store[idx], ...patch } as AnyObject;
      return store[idx];
    },
    queryContext(query?: { type?: string; status?: string }): AnyObject[] {
      return store.filter((o) => {
        const r = o as Record<string, unknown>;
        if (query?.type && r.type !== query.type) return false;
        if (query?.status) {
          // 通用 status 与对象私有状态都算活跃
          const live = r.status === query.status
            || r.commitment_status === query.status
            || r.action_status === query.status;
          if (!live) return false;
        }
        return true;
      });
    },
  };
  return kernel as unknown as Kernel & { store: AnyObject[] };
}

describe('buildAttachPatch / buildDetachPatch（纯函数）', () => {
  it('挂接：写父目标；有承诺时顺挂承诺', () => {
    const patch = buildAttachPatch('g1', { id: 'c1' } as AnyObject);
    expect(patch).toEqual({ parent_goal_id: 'g1', commitment_ref_id: 'c1' });
  });
  it('挂接：无承诺/显式 null 时承诺置空，且不写 why', () => {
    expect(buildAttachPatch('g1')).toEqual({ parent_goal_id: 'g1', commitment_ref_id: null });
    expect(buildAttachPatch('g1', null)).toEqual({ parent_goal_id: 'g1', commitment_ref_id: null });
  });
  it('解除：清空父目标/承诺/步骤序号', () => {
    expect(buildDetachPatch()).toEqual({ parent_goal_id: null, commitment_ref_id: null, step_number: null });
  });
});

describe('addStepUnderGoal（目标下加一步）', () => {
  it('挂到目标并顺挂其活跃承诺；pending/task；不写 why_ref_ids', () => {
    const k = makeFakeKernel([
      { id: 'c1', type: 'commitment', status: 'active', commitment_status: 'active', related_goal_id: 'g1' },
    ] as unknown as AnyObject[]);
    const a = addStepUnderGoal(k, { title: '  做一套模拟题  ', goalId: 'g1' }) as Record<string, unknown>;
    expect(a.title).toBe('做一套模拟题');
    expect(a.action_status).toBe('pending');
    expect(a.action_kind).toBe('task');
    expect(a.parent_goal_id).toBe('g1');
    expect(a.commitment_ref_id).toBe('c1');
    expect(a.why_ref_ids).toBeUndefined();
  });
  it('目标没有活跃承诺时 commitment_ref_id 为 null，行动仍成立', () => {
    const k = makeFakeKernel();
    const a = addStepUnderGoal(k, { title: '整理资料', goalId: 'gX' }) as Record<string, unknown>;
    expect(a.parent_goal_id).toBe('gX');
    expect(a.commitment_ref_id).toBeNull();
  });
  it('空标题拒绝落库', () => {
    const k = makeFakeKernel();
    expect(() => addStepUnderGoal(k, { title: '   ', goalId: 'g1' })).toThrow();
    expect(k.store.length).toBe(0);
  });
});

describe('attachActionToGoal / detachAction（事后挂接与解除）', () => {
  it('独立行动可事后挂到目标（顺挂承诺）', () => {
    const k = makeFakeKernel([
      { id: 'a1', type: 'action', status: 'active', action_status: 'pending' },
      { id: 'c1', type: 'commitment', status: 'active', commitment_status: 'active', related_goal_id: 'g1' },
    ] as unknown as AnyObject[]);
    attachActionToGoal(k, 'a1', 'g1');
    const a = k.store.find((o) => o.id === 'a1') as Record<string, unknown>;
    expect(a.parent_goal_id).toBe('g1');
    expect(a.commitment_ref_id).toBe('c1');
  });
  it('解除挂接只清链接、不删除行动，行动变独立', () => {
    const k = makeFakeKernel([
      { id: 'a1', type: 'action', status: 'active', action_status: 'pending', parent_goal_id: 'g1', commitment_ref_id: 'c1', step_number: 2, title: 'x' },
    ] as unknown as AnyObject[]);
    detachAction(k, 'a1');
    const a = k.store.find((o) => o.id === 'a1') as Record<string, unknown>;
    expect(k.store.length).toBe(1);
    expect(a.parent_goal_id).toBeNull();
    expect(a.commitment_ref_id).toBeNull();
    expect(a.step_number).toBeNull();
    expect(a.title).toBe('x');
  });
});
