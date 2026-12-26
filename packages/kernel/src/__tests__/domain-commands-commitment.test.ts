/**
 * M3·D1 第三纵切：CreateCommitment 领域命令纯构造测试。
 * 红线：renderer 不能借注入绕过工厂（strict 输入）；单一权威关联（goal 不回存承诺 id）；
 * exploring 只建 goal；取消向导 = renderer 不发命令（无残留可清理）。
 */
import { describe, it, expect } from 'vitest';
import {
  buildCreateCommitment,
  buildCreateAction,
} from '../schema/domain-commands';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('buildCreateCommitment', () => {
  it('trying：Goal(active) + Commitment(active) 单值关联，各带 created 事件', () => {
    const { objects, events } = buildCreateCommitment({
      title: '这一学期把统计学好',
      level: 'trying',
      origin: 'self-chosen',
      whyText: '为建模大赛打底',
      costText: '每周 6 小时',
    });
    expect(objects).toHaveLength(2);
    expect(events).toHaveLength(2);

    const [goal, commitment] = objects;
    expect(goal.type).toBe('goal');
    expect(goal.status).toBe('active');
    expect((goal as Record<string, unknown>).goal_status).toBe('active');
    expect((goal as Record<string, unknown>).commitment_level).toBe('trying');
    expect((goal as Record<string, unknown>).goal_origin).toBe('self-chosen');
    expect(String((goal as Record<string, unknown>).description)).toContain('来源/相关：为建模大赛打底');
    expect(String((goal as Record<string, unknown>).description)).toContain('愿意承担：每周 6 小时');

    expect(commitment.type).toBe('commitment');
    expect((commitment as Record<string, unknown>).commitment_status).toBe('active');
    expect((commitment as Record<string, unknown>).content).toBe('这一学期把统计学好');
    // 单一权威关联：承诺指向目标；目标上没有反向承诺字段
    expect((commitment as Record<string, unknown>).related_goal_id).toBe(goal.id);
    expect('related_commitment_id' in goal).toBe(false);
    expect(UUID_RE.test(String(goal.id))).toBe(true);
    expect(UUID_RE.test(String(commitment.id))).toBe(true);

    expect(events[0].event_type).toBe('created');
    expect(events[0].object_type).toBe('goal');
    expect(events[0].object_id).toBe(goal.id);
    expect(events[1].event_type).toBe('created');
    expect(events[1].object_type).toBe('commitment');
    expect(events[1].object_id).toBe(commitment.id);
    // 事件 payload 内嵌对象与对象数组内容一致（同一事务里一起出现）
    expect(events[0].payload).toEqual({ object: goal });
  });

  it('exploring：只建方向假设 Goal，不产生 Commitment', () => {
    const { objects, events } = buildCreateCommitment({ title: '先看看数据方向' });
    expect(objects).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(objects[0].type).toBe('goal');
    expect((objects[0] as Record<string, unknown>).goal_status).toBe('exploring');
  });

  it('空白标题拒绝（trim 后非空才合法）', () => {
    expect(() => buildCreateCommitment({ title: '   ' })).toThrow();
    expect(() => buildCreateCommitment({ title: '' })).toThrow();
  });

  it('strict 输入：注入 id/status/source 等权威字段直接拒绝（renderer 不能绕过工厂）', () => {
    expect(() =>
      buildCreateCommitment({ title: 'x', id: '11111111-1111-4111-8111-111111111111', status: 'archived' }),
    ).toThrow();
    expect(() =>
      buildCreateAction({ title: 'x', id: '11111111-1111-4111-8111-111111111111', source: 'ai' }),
    ).toThrow();
  });

  it('buildCreateAction 同样只接受 narrow 输入，ID/状态由工厂生成', () => {
    const { object, event } = buildCreateAction({ title: '写提纲第一节' });
    expect(object.type).toBe('action');
    expect((object as Record<string, unknown>).action_status).toBe('pending');
    expect(UUID_RE.test(String(object.id))).toBe(true);
    expect(event.object_id).toBe(object.id);
  });
});
