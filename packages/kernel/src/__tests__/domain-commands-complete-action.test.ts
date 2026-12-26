/**
 * M3·D1 第七纵切 + 第八纵切 8A：完成/复盘领域命令纯构造测试。
 * 所有权（第三轮评审 P0-1）：Action 只持行动事实；备注/差距/出口/复盘正文归 Reflection。
 * - direct：1 对象 1 事件；brief：Action + completion-note Reflection，2 对象 2 事件（一 commit）；
 * - CompleteActionWithReflection：Action + full-reflection，2 对象 2 事件；
 * - AddReflectionToCompletedAction：仅对 done 行动新增独立 Reflection（可多条，不改历史）；
 * - ReviseReflection：同 series 追加 version+1，旧行 superseded，expected_version 不符冲突。
 * 全程不产生 insight/认识候选；strict 输入拒绝注入。
 */
import { describe, it, expect } from 'vitest';
import {
  buildCreateAction,
  buildCompleteAction,
  buildCompleteActionWithReflection,
  buildAddReflectionToCompletedAction,
  buildReviseReflection,
  buildCreateCommitment,
  buildWithdrawCommitment,
  buildLinkActionToCommitment,
} from '../schema/domain-commands';
import { StorageError } from '../storage/errors';

function pendingAction(): Record<string, unknown> {
  return buildCreateAction({ title: '刷一套数学建模真题' }).object as Record<string, unknown>;
}
function doneAction(): Record<string, unknown> {
  const a = pendingAction();
  return buildCompleteAction(a, { action_id: a.id as string }).objects[0] as Record<string, unknown>;
}

describe('buildCompleteAction', () => {
  it('L0 直接完成：pending → done + completed_at + completion_mode，updated 事件带 completion 标记', () => {
    const a = pendingAction();
    const built = buildCompleteAction(a, { action_id: a.id as string });
    expect(built.changed).toBe(true);
    expect(built.objects).toHaveLength(1);
    expect(built.events).toHaveLength(1);
    const o = built.objects[0] as Record<string, unknown>;
    expect(o.action_status).toBe('done');
    expect(o.completion_mode).toBe('direct');
    expect(typeof o.completed_at).toBe('string');
    expect('result_note' in o).toBe(false);
    expect(built.events[0].event_type).toBe('updated');
    expect(built.events[0].payload).toMatchObject({
      before: { action_status: 'pending' },
      after: { action_status: 'done' },
      completion: true,
    });
    expect((built.events[0].payload as Record<string, unknown>).changed_fields).toEqual([
      'action_status',
      'completed_at',
      'completion_mode',
    ]);
  });

  it('in-progress → done 合法', () => {
    const a: Record<string, unknown> = { ...pendingAction(), action_status: 'in-progress' };
    const built = buildCompleteAction(a, { action_id: a.id as string });
    expect((built.objects[0] as Record<string, unknown>).action_status).toBe('done');
    expect((built.events[0].payload as Record<string, unknown>).before).toMatchObject({
      action_status: 'in-progress',
    });
  });

  it('done / cancelled 再完成 → ERR_INVALID_STATE（终态/不可直达）', () => {
    for (const st of ['done', 'cancelled'] as const) {
      const a: Record<string, unknown> = { ...pendingAction(), action_status: st };
      try {
        buildCompleteAction(a, { action_id: a.id as string });
        throw new Error('should throw for ' + st);
      } catch (e) {
        expect(e).toBeInstanceOf(StorageError);
        expect((e as StorageError).code).toBe('ERR_INVALID_STATE');
      }
    }
  });

  it('对象不存在 / 非 action → ERR_NOT_FOUND', () => {
    expect(() => buildCompleteAction(null, { action_id: '11111111-1111-4111-8111-111111111111' })).toThrow(StorageError);
    const goal = { type: 'goal', id: '22222222-2222-4222-8222-222222222222' };
    expect(() => buildCompleteAction(goal, { action_id: goal.id })).toThrow(StorageError);
  });

  it('简短完成：Action 只留完成事实，备注/差距/出口进 completion-note Reflection（2 对象 2 事件，有序）', () => {
    const a1 = pendingAction();
    const l1 = buildCompleteAction(a1, { action_id: a1.id as string, result_note: '看了两章' });
    expect(l1.objects).toHaveLength(2);
    expect(l1.events).toHaveLength(2);
    const act = l1.objects[0] as Record<string, unknown>;
    expect(act.action_status).toBe('done');
    expect(act.completion_mode).toBe('brief');
    // Action 不持解释字段（唯一事实源归 Reflection）
    expect('result_note' in act).toBe(false);
    expect('gap_reason' in act).toBe(false);
    expect('next_resolution' in act).toBe(false);
    const note = l1.objects[1] as Record<string, unknown>;
    expect(note.type).toBe('reflection');
    expect(note.reflection_kind).toBe('completion-note');
    expect(note.content).toBe('看了两章');
    expect(note.action_ref_id).toBe(act.id);
    expect(note.version).toBe(1);
    // 事件有序：先 action updated，后 reflection created
    expect(l1.events[0].object_type).toBe('action');
    expect(l1.events[0].event_type).toBe('updated');
    expect(l1.events[1].object_type).toBe('reflection');
    expect(l1.events[1].event_type).toBe('created');
    // 完成事件 payload 不含复盘正文（隐私：原文不进事件）
    expect(JSON.stringify(l1.events[0].payload)).not.toContain('看了两章');

    const a2 = pendingAction();
    const tagged = buildCompleteAction(a2, {
      action_id: a2.id as string,
      gap_reason: 'capability-gap',
      next_resolution: 'adjust-method',
    });
    const note2 = tagged.objects[1] as Record<string, unknown>;
    expect(note2.gap_reason).toBe('capability-gap');
    expect(note2.next_resolution).toBe('adjust-method');
    // 纯标签 brief 无文字 → content=null 合法
    expect(note2.content).toBeNull();
    // 不产生 insight
    expect(tagged.objects.some((o) => (o as Record<string, unknown>).type === 'insight')).toBe(false);
  });

  it('能力门（判别联合）：with_reflection 精确报未就绪；direct/brief 各自 strict，未知字段拒绝', () => {
    const a0 = pendingAction();
    try {
      buildCompleteAction(a0, { action_id: a0.id as string, completion_mode: 'with_reflection', reflection: '正文' } as never);
      throw new Error('should reject with_reflection');
    } catch (e) {
      expect(e).toBeInstanceOf(StorageError);
      expect((e as StorageError).code).toBe('ERR_CAPABILITY_NOT_READY');
    }
    const a1 = pendingAction();
    expect(() =>
      buildCompleteAction(a1, { action_id: a1.id as string, completion_mode: 'direct', result_note: 'x' } as never),
    ).toThrow();
    const a2 = pendingAction();
    expect(() =>
      buildCompleteAction(a2, { action_id: a2.id as string, completion_mode: 'direct', reflection: '正文' } as never),
    ).toThrow();
    const a3 = pendingAction();
    expect(() =>
      buildCompleteAction(a3, { action_id: a3.id as string, completion_mode: 'brief', insight: '候选' } as never),
    ).toThrow();
    const a4 = pendingAction();
    expect(() =>
      buildCompleteAction(a4, { action_id: a4.id as string, completion_mode: 'bogus' } as never),
    ).toThrow();
    const a5 = pendingAction();
    const d = buildCompleteAction(a5, { action_id: a5.id as string, completion_mode: 'direct' });
    expect((d.objects[0] as Record<string, unknown>).action_status).toBe('done');
    expect('result_note' in d.objects[0]).toBe(false);
  });

  it('非法差距/出口枚举 → 解析抛错（不静默落脏值）', () => {
    const a = pendingAction();
    expect(() => buildCompleteAction(a, { action_id: a.id as string, gap_reason: 'nope' })).toThrow();
    const b = pendingAction();
    expect(() => buildCompleteAction(b, { action_id: b.id as string, next_resolution: 'score-99' })).toThrow();
  });

  it('strict：拒绝注入 updated_at/action_status 等权威字段；direct 只产 1 对象 1 事件，不造 insight', () => {
    const a = pendingAction();
    expect(() =>
      buildCompleteAction(a, {
        action_id: a.id as string,
        hacker: 'x',
      } as Parameters<typeof buildCompleteAction>[1]),
    ).toThrow();
    const built = buildCompleteAction(a, { action_id: a.id as string });
    expect(built.objects).toHaveLength(1);
    expect(built.events).toHaveLength(1);
    expect((built.objects[0] as Record<string, unknown>).type).toBe('action');
  });
});

describe('8A buildCompleteActionWithReflection', () => {
  it('完成当下完整复盘：Action(with_reflection) + full-reflection，一 commit 两事件，不造 insight', () => {
    const a = pendingAction();
    const built = buildCompleteActionWithReflection(a, {
      action_id: a.id as string,
      content: '真正由我决定的是先做最容易的一章',
      reflection_source: 'six-questions',
      review_answers: { 'my-decisions': '先做简单的' },
      gap_reason: 'vague-action',
      next_resolution: 'adjust-method',
    });
    expect(built.objects).toHaveLength(2);
    expect(built.events).toHaveLength(2);
    const act = built.objects[0] as Record<string, unknown>;
    expect(act.action_status).toBe('done');
    expect(act.completion_mode).toBe('with_reflection');
    expect('result_note' in act).toBe(false);
    const r = built.objects[1] as Record<string, unknown>;
    expect(r.type).toBe('reflection');
    expect(r.reflection_kind).toBe('full-reflection');
    expect(r.action_ref_id).toBe(act.id);
    expect(r.version).toBe(1);
    expect(r.revision_of).toBeNull();
    expect(r.sensitivity_floor).toBe('personal-reflection');
    expect(built.events.map((e) => e.event_type)).toEqual(['updated', 'created']);
    expect(built.events[1].object_id).toBe(r.id);
    // 原文不进 action 完成事件
    expect(JSON.stringify(built.events[0].payload)).not.toContain('最容易的一章');
  });

  it('正文必填、未知字段拒绝；非 action/终态行动拒绝', () => {
    const a = pendingAction();
    expect(() => buildCompleteActionWithReflection(a, { action_id: a.id as string, content: '' })).toThrow();
    expect(() =>
      buildCompleteActionWithReflection(a, { action_id: a.id as string, content: 'x', rogue: 1 } as never),
    ).toThrow();
    const d = doneAction();
    expect(() => buildCompleteActionWithReflection(d, { action_id: d.id as string, content: 'x' })).toThrow(StorageError);
  });
});

describe('8A buildAddReflectionToCompletedAction（延后补复盘）', () => {
  it('只对 done 行动新增独立 Reflection：不重完成、不改行动，1 对象 1 事件', () => {
    const d = doneAction();
    const snapshot = { ...d };
    const built = buildAddReflectionToCompletedAction(d, {
      action_id: d.id as string,
      content: '过了两天再看，当时主要是高估了精力',
    });
    expect(built.objects).toHaveLength(1);
    expect(built.events).toHaveLength(1);
    const r = built.objects[0] as Record<string, unknown>;
    expect(r.type).toBe('reflection');
    expect(r.reflection_kind).toBe('full-reflection');
    expect(r.action_ref_id).toBe(d.id);
    expect(r.version).toBe(1);
    expect(built.events[0].event_type).toBe('created');
    // 传入的 done 行动不被改动
    expect(d).toEqual(snapshot);
  });

  it('允许多条（不同 series）；未完成行动 → ERR_INVALID_STATE；非 action → ERR_NOT_FOUND', () => {
    const d = doneAction();
    const first = buildAddReflectionToCompletedAction(d, { action_id: d.id as string, content: '理解一' });
    const second = buildAddReflectionToCompletedAction(d, { action_id: d.id as string, content: '理解二' });
    const r1 = first.objects[0] as Record<string, unknown>;
    const r2 = second.objects[0] as Record<string, unknown>;
    expect(r1.reflection_series_id).not.toBe(r2.reflection_series_id);
    expect(r1.id).not.toBe(r2.id);

    const p = pendingAction();
    try {
      buildAddReflectionToCompletedAction(p, { action_id: p.id as string, content: 'x' });
      throw new Error('should reject pending');
    } catch (e) {
      expect((e as StorageError).code).toBe('ERR_INVALID_STATE');
    }
    expect(() =>
      buildAddReflectionToCompletedAction({ type: 'goal' }, { action_id: '33333333-3333-4333-8333-333333333333', content: 'x' }),
    ).toThrow(StorageError);
  });
});

describe('8A buildReviseReflection（修订同一份复盘）', () => {
  function firstReflection(): Record<string, unknown> {
    const d = doneAction();
    return buildAddReflectionToCompletedAction(d, { action_id: d.id as string, content: '旧理解' })
      .objects[0] as Record<string, unknown>;
  }

  it('同 series 追加 v2，旧行 superseded 内容不动，两事件（superseded + created）', () => {
    const v1 = firstReflection();
    const built = buildReviseReflection(v1, {
      reflection_id: v1.id as string,
      expected_version: 1,
      content: '修正后的理解',
    });
    expect(built.objects).toHaveLength(2);
    expect(built.events).toHaveLength(2);
    const old = built.objects[0] as Record<string, unknown>;
    const v2 = built.objects[1] as Record<string, unknown>;
    expect(old.id).toBe(v1.id);
    expect(old.status).toBe('superseded');
    expect(old.content).toBe('旧理解'); // 原文不覆盖
    expect(v2.status).toBe('active');
    expect(v2.version).toBe(2);
    expect(v2.revision_of).toBe(v1.id);
    expect(v2.reflection_series_id).toBe(v1.reflection_series_id);
    expect(v2.content).toBe('修正后的理解');
    expect(built.events[0].event_type).toBe('superseded');
    expect(built.events[1].event_type).toBe('created');
  });

  it('expected_version 不符 → ERR_VERSION_CONFLICT；非 reflection → ERR_NOT_FOUND', () => {
    const v1 = firstReflection();
    try {
      buildReviseReflection(v1, { reflection_id: v1.id as string, expected_version: 7, content: 'x' });
      throw new Error('should conflict');
    } catch (e) {
      expect((e as StorageError).code).toBe('ERR_VERSION_CONFLICT');
    }
    expect(() =>
      buildReviseReflection({ type: 'action' }, {
        reflection_id: '44444444-4444-4444-8444-444444444444', expected_version: 1, content: 'x',
      }),
    ).toThrow(StorageError);
  });
});

describe('8A 与承诺/目标的边界', () => {
  function actionLinkedToWithdrawnCommitment() {
    const { objects } = buildCreateCommitment({ title: '这学期把统计学好', level: 'trying' });
    const [goal, commitment] = objects as Record<string, unknown>[];
    const action = buildCreateAction({ title: '做第三章习题' }).object as Record<string, unknown>;
    const linked = buildLinkActionToCommitment(action, commitment, {
      action_id: action.id as string, commitment_id: commitment.id as string,
    });
    const linkedAction = linked.objects[0] as Record<string, unknown>;
    const withdrawn = buildWithdrawCommitment(commitment, goal, { commitment_id: commitment.id as string });
    const withdrawnCommitment = withdrawn.objects[0] as Record<string, unknown>;
    const releasedGoal = withdrawn.objects[1] as Record<string, unknown>;
    return { linkedAction, withdrawnCommitment, releasedGoal };
  }

  it('关联 withdrawn 承诺的行动仍可完整复盘；复盘不改 Goal/Commitment', () => {
    const { linkedAction, withdrawnCommitment, releasedGoal } = actionLinkedToWithdrawnCommitment();
    const snapC = { ...withdrawnCommitment };
    const snapG = { ...releasedGoal };
    const built = buildCompleteActionWithReflection(linkedAction, {
      action_id: linkedAction.id as string,
      content: '复盘正文',
    });
    const act = built.objects[0] as Record<string, unknown>;
    expect(act.action_status).toBe('done');
    expect(act.commitment_ref_id).toBe(withdrawnCommitment.id);
    expect(built.objects.some((o) => (o as Record<string, unknown>).type === 'commitment')).toBe(false);
    expect(built.objects.some((o) => (o as Record<string, unknown>).type === 'goal')).toBe(false);
    expect(withdrawnCommitment).toEqual(snapC);
    expect(releasedGoal).toEqual(snapG);
  });
});
