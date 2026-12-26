/**
 * commitment-wizard 单测（M2B·B1）：
 * 单一权威关联、exploring 不建承诺、愿四问可空、token 幂等、反向派生、空标题拒绝。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Kernel, AnyObject } from '@growth-partner/kernel';
import {
  buildGoalRecord,
  buildGoalDescription,
  createFromWizard,
  findCommitmentByGoal,
  __resetWizardTokens,
} from '../commitment-wizard';

function makeFakeKernel() {
  const store: AnyObject[] = [];
  const calls = { record: 0 };
  let n = 0;
  const kernel = {
    store,
    calls,
    recordObject(input: Record<string, unknown>): AnyObject {
      calls.record++;
      const o = { id: `id-${++n}`, ...input } as unknown as AnyObject;
      store.push(o);
      return o;
    },
    queryContext(query?: { type?: string }): AnyObject[] {
      return query?.type ? store.filter((o) => o.type === query.type) : [...store];
    },
  };
  return kernel as unknown as Kernel & { store: AnyObject[]; calls: { record: number } };
}

beforeEach(() => __resetWizardTokens());

describe('buildGoalRecord / buildGoalDescription（纯函数）', () => {
  it('愿四问可空：无 origin/why/cost 时不产生 goal_origin、description 为空', () => {
    const rec = buildGoalRecord({ title: '认真做数模', level: 'exploring' });
    expect(rec.type).toBe('goal');
    expect(rec).not.toHaveProperty('goal_origin');
    expect(rec.description).toBe('');
    expect(rec.goal_status).toBe('exploring');
    expect(rec.commitment_level).toBe('exploring');
  });

  it('why/cost 拼进 description，不新增 Schema 字段', () => {
    const desc = buildGoalDescription({ whyText: '和科研有关', costText: '每周两晚' });
    expect(desc).toContain('来源/相关：和科研有关');
    expect(desc).toContain('愿意承担：每周两晚');
  });

  it('trying/committed 的 goal 落 active', () => {
    expect(buildGoalRecord({ title: 'x', level: 'trying' }).goal_status).toBe('active');
    expect(buildGoalRecord({ title: 'x', level: 'committed' }).goal_status).toBe('active');
  });
});

describe('createFromWizard（落库与单一权威关联）', () => {
  it('exploring 只建 goal、不建 commitment', () => {
    const k = makeFakeKernel();
    const r = createFromWizard(k, { title: '先探索方向', level: 'exploring' }, 't1');
    expect(r.commitment).toBeNull();
    expect(k.store).toHaveLength(1);
    expect(k.store[0].type).toBe('goal');
  });

  it('committed 建 goal + 唯一 commitment，且只在 commitment 侧存 related_goal_id（goal 不回存）', () => {
    const k = makeFakeKernel();
    const r = createFromWizard(
      k,
      { title: '阶段认真做数模', level: 'committed', origin: 'self-chosen', whyText: '科研', costText: '两晚' },
      't2',
    );
    expect(k.store).toHaveLength(2);
    expect(r.commitment).not.toBeNull();
    const goal = r.goal as Record<string, unknown>;
    const c = r.commitment as unknown as Record<string, unknown>;
    expect(c.type).toBe('commitment');
    expect(c.related_goal_id).toBe(goal.id);
    // 单一权威：goal 上不得回存任何指向 commitment 的 id
    expect(goal).not.toHaveProperty('commitment_id');
    expect(goal).not.toHaveProperty('related_commitment_id');
    expect(goal.goal_origin).toBe('self-chosen');
  });

  it('trying 也建承诺，exploring 不建', () => {
    const k = makeFakeKernel();
    createFromWizard(k, { title: '试着早起', level: 'trying' }, 't3');
    expect(k.store.filter((o) => o.type === 'commitment')).toHaveLength(1);
  });

  it('幂等：同一 token 连点两次只落一套对象，返回同一结果', () => {
    const k = makeFakeKernel();
    const input = { title: '幂等承诺', level: 'committed' } as const;
    const r1 = createFromWizard(k, input, 'same-token');
    const r2 = createFromWizard(k, input, 'same-token');
    expect(k.calls.record).toBe(2); // 1 goal + 1 commitment，第二次不写
    expect(k.store).toHaveLength(2);
    expect(r2.goal.id).toBe(r1.goal.id);
    expect(r2.commitment?.id).toBe(r1.commitment?.id);
  });

  it('不同 token 各自落库', () => {
    const k = makeFakeKernel();
    createFromWizard(k, { title: 'a', level: 'exploring' }, 'ta');
    createFromWizard(k, { title: 'b', level: 'exploring' }, 'tb');
    expect(k.store).toHaveLength(2);
  });

  it('空标题拒绝落库', () => {
    const k = makeFakeKernel();
    expect(() => createFromWizard(k, { title: '   ', level: 'exploring' }, 'tx')).toThrow();
    expect(k.store).toHaveLength(0);
  });
});

describe('findCommitmentByGoal（反向派生）', () => {
  it('由 goal 反查到其承诺；无则 null', () => {
    const k = makeFakeKernel();
    const r = createFromWizard(k, { title: 'g', level: 'committed' }, 'tg');
    const found = findCommitmentByGoal(k, r.goal.id);
    expect(found?.id).toBe(r.commitment?.id);
    expect(findCommitmentByGoal(k, 'no-such-goal')).toBeNull();
  });
});
