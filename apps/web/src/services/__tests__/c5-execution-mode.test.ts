/**
 * C5·B 方式→AI 行为：self 不生成；collaborate 只出候选步骤；delegate 只出草稿且标注尚未执行；失败降级。
 */
import { describe, it, expect } from 'vitest';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { ModelLevel } from '@growth-partner/model-gateway';
import { planCollaborativeSteps, prepareDelegationDraft, modeOf } from '../execution-mode';

const act = (mode: string) => ({
  id: 'a1', type: 'action', title: '准备数学建模报名', execution_mode: mode,
} as unknown as AnyObject);

function gw(text: string, opts?: { throw?: boolean }) {
  return {
    generate: async () => {
      if (opts?.throw) throw new Error('e');
      return { text, provider: 'm', model: 'mm', level: ModelLevel.Level2 };
    },
  } as unknown as ModelGateway;
}

describe('C5 方式→AI 行为', () => {
  it('self 不生成任何方案', async () => {
    const r = await planCollaborativeSteps({ gateway: gw('{}'), action: act('self') });
    expect(r.degraded).toBe(true);
    expect(r.envelope).toBeNull();
  });

  it('collaborate 出候选步骤信封（≤5），类型 action-step，不执行', async () => {
    const json = JSON.stringify({ steps: ['看招募要求', '找两位队友', '定分工', '排时间表', '准备材料', '多余的第六步'] });
    const r = await planCollaborativeSteps({ gateway: gw(json), action: act('collaborate') });
    expect(r.degraded).toBe(false);
    expect(r.envelope?.candidate_type).toBe('action-step');
    expect(r.envelope?.payload.steps).toHaveLength(5);
  });

  it('collaborate 空步骤/抛错 → 降级', async () => {
    expect((await planCollaborativeSteps({ gateway: gw(JSON.stringify({ steps: [] })), action: act('collaborate') })).degraded).toBe(true);
    expect((await planCollaborativeSteps({ gateway: gw('', { throw: true }), action: act('collaborate') })).degraded).toBe(true);
  });

  it('delegate 只出草稿+权限，notExecuted=true 且事实里带"尚未执行"', async () => {
    const json = JSON.stringify({ draft: '检索近三年赛题并整理成一页提纲', permissions: ['只读资料库', '本地生成文件'] });
    const r = await prepareDelegationDraft({ gateway: gw(json), action: act('delegate') });
    expect(r.degraded).toBe(false);
    expect(r.envelope?.candidate_type).toBe('delegate-draft');
    expect(r.envelope?.payload.notExecuted).toBe(true);
    expect(r.envelope?.fact_vs_inference.facts.join()).toContain('尚未执行');
  });

  it('delegate 在非 delegate 行动上拒绝生成', async () => {
    const r = await prepareDelegationDraft({ gateway: gw('{}'), action: act('collaborate') });
    expect(r.degraded).toBe(true);
  });

  it('modeOf 读时兜底 self', () => {
    expect(modeOf(act('delegate'))).toBe('delegate');
    expect(modeOf({ id: 'x', type: 'action' } as AnyObject)).toBe('self');
  });
});
