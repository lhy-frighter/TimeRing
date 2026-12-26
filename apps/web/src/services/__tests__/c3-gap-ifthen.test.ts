/**
 * C3 服务单测：
 *  - gap-assist：用户先判断、AI 最多 3 候选、只落十分类 id、非法/重复 id 丢弃、解析失败降级、信封齐全
 *  - ifthen：空结构拼装、模糊判断、AI 草稿过 zod、失败降级
 */
import { describe, it, expect } from 'vitest';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { ModelLevel } from '@growth-partner/model-gateway';
import { suggestGapCandidates } from '../gap-assist';
import { buildIfThenSkeleton, looksVague, completeIfThen } from '../ifthen';

const action = {
  id: 'act-1', type: 'action', title: '刷数学建模真题', action_status: 'done',
} as unknown as AnyObject;

function gatewayReturning(text: string, opts?: { throw?: boolean }) {
  return {
    generate: async () => {
      if (opts?.throw) throw new Error('network down');
      return { text, provider: 'mock', model: 'mock-model', level: ModelLevel.Level2 };
    },
  } as unknown as ModelGateway;
}

describe('suggestGapCandidates（C3 差距 AI 后补充）', () => {
  it('合法 id 包成信封，最多 3 个，带 AI 候选事实/推断分界', async () => {
    const gw = gatewayReturning(JSON.stringify({
      gaps: [
        { id: 'vague-action', hypothesis: '也许题目还可以再拆小一点' },
        { id: 'capability-gap', hypothesis: '可能某个方法还不熟' },
      ],
    }));
    const r = await suggestGapCandidates({ gateway: gw, action, reviewText: '没做完', route: 'cloud' });
    expect(r.degraded).toBe(false);
    expect(r.envelopes).toHaveLength(2);
    expect(r.envelopes[0].candidate_type).toBe('gap');
    expect(r.envelopes[0].payload.gapId).toBe('vague-action');
    expect(r.envelopes[0].payload.label).toBe('行动太模糊');
    expect(r.envelopes[0].fact_vs_inference.inferences).toContain('也许题目还可以再拆小一点');
    expect(r.envelopes[0].fact_vs_inference.facts.join()).toContain('刷数学建模真题');
    expect(r.usage).not.toBeNull();
  });

  it('超过 3 个截断；非法 id 与重复 id 被丢弃，不新造分类', async () => {
    const gw = gatewayReturning(JSON.stringify({
      gaps: [
        { id: 'vague-action', hypothesis: 'a' },
        { id: 'made-up-id', hypothesis: 'b' },
        { id: 'vague-action', hypothesis: 'c' },
        { id: 'resource-gap', hypothesis: 'd' },
        { id: 'body-mind-resistance', hypothesis: 'e' },
        { id: 'knowledge-gap', hypothesis: 'f' },
      ],
    }));
    const r = await suggestGapCandidates({ gateway: gw, action, route: 'local' });
    expect(r.envelopes.map((e) => e.payload.gapId)).toEqual([
      'vague-action', 'resource-gap', 'body-mind-resistance',
    ]);
  });

  it('全部非法 id → 降级为空，不报错', async () => {
    const gw = gatewayReturning(JSON.stringify({ gaps: [{ id: 'nope', hypothesis: 'x' }] }));
    const r = await suggestGapCandidates({ gateway: gw, action });
    expect(r.envelopes).toHaveLength(0);
    expect(r.degraded).toBe(true);
  });

  it('模型 JSON 无法解析 → 降级为空', async () => {
    const r = await suggestGapCandidates({ gateway: gatewayReturning('我觉得你就是懒'), action });
    expect(r.envelopes).toHaveLength(0);
    expect(r.degraded).toBe(true);
  });

  it('模型抛错 → 降级为空并带原因，不抛出', async () => {
    const r = await suggestGapCandidates({ gateway: gatewayReturning('', { throw: true }), action });
    expect(r.degraded).toBe(true);
    expect(r.degradedReason).toContain('network down');
  });
});

describe('ifthen 脚手架（C3·B）', () => {
  it('空结构拼装；全空返回空串', () => {
    expect(buildIfThenSkeleton('每天晚饭后', '做两道选择题')).toBe('如果每天晚饭后，那么我就做两道选择题');
    expect(buildIfThenSkeleton('', '')).toBe('');
    expect(buildIfThenSkeleton('明早', '')).toBe('如果明早，那么我就〔具体动作〕');
  });

  it('模糊判断：过短判模糊，已含如果/那么不再判', () => {
    expect(looksVague('刷题')).toBe(true);
    expect(looksVague('')).toBe(false);
    expect(looksVague('如果晚饭后，那么我就刷十道题')).toBe(false);
    expect(looksVague('认真完成数学建模竞赛的整套真题并订正')).toBe(false);
  });

  it('AI 草稿过 zod 成 action-step 信封，且是草稿不形成承诺', async () => {
    const gw = gatewayReturning(JSON.stringify({ when: '每天晚饭后半小时', then: '做两道选择题并对答案' }));
    const r = await completeIfThen({ gateway: gw, rawIdea: '刷题', route: 'cloud' });
    expect(r.degraded).toBe(false);
    expect(r.envelope?.candidate_type).toBe('action-step');
    expect(r.envelope?.payload.draft).toContain('如果每天晚饭后半小时');
    expect(r.envelope?.payload.draft).toContain('做两道选择题并对答案');
  });

  it('AI 草稿解析失败 → 降级，空结构仍可自填', async () => {
    const r = await completeIfThen({ gateway: gatewayReturning('乱码'), rawIdea: 'x' });
    expect(r.degraded).toBe(true);
    expect(r.envelope).toBeNull();
    expect(buildIfThenSkeleton('', '')).toBe('');
  });
});
