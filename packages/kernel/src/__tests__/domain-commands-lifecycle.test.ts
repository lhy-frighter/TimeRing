/**
 * M3·D1 第四纵切：UpdateCommitment / WithdrawCommitment 领域命令纯构造测试。
 * 红线：只有 active 可编辑/撤回（其余 → ERR_INVALID_STATE）；撤回级联释放关联目标
 * （同事务、同命令一次推进）；reason 可选（宪法第 6 条不索要理由）；
 * 内容未变化 → changed:false 不推进 generation。
 */
import { describe, it, expect } from 'vitest';
import {
  buildCreateCommitment,
  buildUpdateCommitment,
  buildWithdrawCommitment,
} from '../schema/domain-commands';
import { StorageError } from '../storage/errors';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

function makeTryingPair() {
  return buildCreateCommitment({ title: '这一学期把统计学好', level: 'trying' });
}

describe('buildUpdateCommitment', () => {
  it('编辑 active 承诺内容 → changed:true + updated 事件（before/after/changed_fields）', () => {
    const { objects } = makeTryingPair();
    const commitment = objects[1]; // [goal, commitment]
    const built = buildUpdateCommitment(commitment, { commitment_id: commitment.id, content: '把统计与应用学好' });
    expect(built.changed).toBe(true);
    expect(built.objects).toHaveLength(1);
    expect((built.objects[0] as Record<string, unknown>).content).toBe('把统计与应用学好');
    expect(String((built.objects[0] as Record<string, unknown>).updated_at)).toBeTruthy();
    expect(built.events).toHaveLength(1);
    expect(built.events[0].event_type).toBe('updated');
    expect(built.events[0].payload).toEqual({
      before: { content: '这一学期把统计学好' },
      after: { content: '把统计与应用学好' },
      changed_fields: ['content'],
    });
  });

  it('内容未变化 → changed:false，不产生事件', () => {
    const { objects } = makeTryingPair();
    const commitment = objects[1];
    const built = buildUpdateCommitment(commitment, { commitment_id: commitment.id, content: '这一学期把统计学好' });
    expect(built.changed).toBe(false);
    expect(built.events).toHaveLength(0);
  });

  it('非 active（withdrawn）→ ERR_INVALID_STATE', () => {
    const { objects } = makeTryingPair();
    const withdrawn = { ...objects[1], commitment_status: 'withdrawn' };
    expect(() => buildUpdateCommitment(withdrawn, { commitment_id: withdrawn.id, content: 'x' })).toThrow(StorageError);
    try {
      buildUpdateCommitment(withdrawn, { commitment_id: withdrawn.id, content: 'x' });
    } catch (e) {
      expect((e as StorageError).code).toBe('ERR_INVALID_STATE');
    }
  });

  it('目标不存在 → ERR_NOT_FOUND；strict 输入拒绝注入', () => {
    expect(() => buildUpdateCommitment(null, { commitment_id: UUID_A, content: 'x' })).toThrow(StorageError);
    expect(() =>
      buildUpdateCommitment(makeTryingPair().objects[1], {
        commitment_id: UUID_B,
        content: 'x',
        commitment_status: 'active',
      }),
    ).toThrow();
  });
});

describe('buildWithdrawCommitment', () => {
  it('撤回 trying 承诺：承诺 withdrawn + 关联 Goal 同事务 released，各带 updated 事件', () => {
    const { objects } = makeTryingPair();
    const [goal, commitment] = objects;
    const built = buildWithdrawCommitment(commitment, goal, { commitment_id: commitment.id });
    expect(built.objects).toHaveLength(2);
    expect((built.objects[0] as Record<string, unknown>).commitment_status).toBe('withdrawn');
    expect((built.objects[1] as Record<string, unknown>).goal_status).toBe('released');
    expect(built.events).toHaveLength(2);
    expect(built.events[0].payload).toMatchObject({ after: { commitment_status: 'withdrawn' } });
    expect(built.events[1].payload).toMatchObject({ after: { goal_status: 'released' } });
  });

  it('提供 reason → 写入 status_note 并记入事件负载；不提供 → 不索要', () => {
    const { objects } = makeTryingPair();
    const [goal, commitment] = objects;
    const withReason = buildWithdrawCommitment(commitment, goal, { commitment_id: commitment.id, reason: '优先完成考试' });
    expect((withReason.objects[0] as Record<string, unknown>).status_note).toBe('优先完成考试');
    expect((withReason.events[0].payload as Record<string, unknown>).reason).toBe('优先完成考试');

    const { objects: o2 } = makeTryingPair();
    const noReason = buildWithdrawCommitment(o2[1], o2[0], { commitment_id: o2[1].id });
    expect((noReason.objects[0] as Record<string, unknown>).status_note ?? null).toBeNull();
    expect('reason' in (noReason.events[0].payload as Record<string, unknown>)).toBe(false);
  });

  it('关联目标已结束 → 只撤承诺，不重复迁移目标', () => {
    const { objects } = makeTryingPair();
    const [goal, commitment] = objects;
    const endedGoal = { ...goal, goal_status: 'completed' };
    const built = buildWithdrawCommitment(commitment, endedGoal, { commitment_id: commitment.id });
    expect(built.objects).toHaveLength(1);
    expect(built.events).toHaveLength(1);
    expect((built.objects[0] as Record<string, unknown>).commitment_status).toBe('withdrawn');
  });

  it('非 active → ERR_INVALID_STATE；strict 输入拒绝注入', () => {
    const { objects } = makeTryingPair();
    const withdrawn = { ...objects[1], commitment_status: 'withdrawn' };
    try {
      buildWithdrawCommitment(withdrawn, objects[0], { commitment_id: withdrawn.id });
      throw new Error('should throw');
    } catch (e) {
      expect(e).toBeInstanceOf(StorageError);
      expect((e as StorageError).code).toBe('ERR_INVALID_STATE');
    }
    expect(() =>
      buildWithdrawCommitment(objects[1], objects[0], { commitment_id: objects[1].id, status: 'withdrawn' }),
    ).toThrow();
  });

  it('状态机校验：active → withdrawn 是合法迁移（不抛状态机错误）', () => {
    const { objects } = makeTryingPair();
    expect(() => buildWithdrawCommitment(objects[1], objects[0], { commitment_id: objects[1].id })).not.toThrow();
  });
});
