/**
 * C4a 单测：单材料单机会候选——只产 1 个、维度只留八维、whySkip 必填、
 * 失败降级、最小上下文（不读其它个人数据）、行动草稿过确认门（在组件层，这里只保证服务不写内核）。
 */
import { describe, it, expect } from 'vitest';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { ModelLevel } from '@growth-partner/model-gateway';
import { suggestOpportunity, materialExcerpt, GROWTH_DIMENSIONS } from '../opportunity-assist';

const doc = {
  id: 'doc-1', type: 'document', title: '数学建模竞赛招募通知',
  content: '9月13日校赛，三人组队，需要会建模、写作和编程，报名截止9月5日。',
} as unknown as AnyObject;

function gw(text: string, opts?: { throw?: boolean; capture?: (p: string) => void }) {
  return {
    generate: async (req: { prompt: string }) => {
      opts?.capture?.(req.prompt);
      if (opts?.throw) throw new Error('boom');
      return { text, provider: 'mock', model: 'mock-model', level: ModelLevel.Level2 };
    },
  } as unknown as ModelGateway;
}

const valid = () => JSON.stringify({
  title: '组队参加数模校赛',
  whyRelevant: '也许能把你最近练的模型方法用起来',
  facts: ['9月13日校赛', '三人组队，报名截止9月5日'],
  inferences: ['可能补一块项目经历'],
  missingInfo: '还不知道你能否凑齐三人、时间是否冲突',
  minimalAction: '先读一遍招募要求并列两个问题',
  whySkip: '如果近期重心在考试，错过校赛也不影响长期方向',
  dimensions: ['学习与能力', '造出来的维度'], // 造的维度应被丢弃
});

describe('suggestOpportunity（C4a）', () => {
  it('只产 1 个信封，维度只保留八维内的，带 30 天过期与事实/推断分界', async () => {
    const r = await suggestOpportunity({ gateway: gw(valid()), source: doc });
    expect(r.degraded).toBe(false);
    expect(r.envelope).not.toBeNull();
    expect(r.envelope?.candidate_type).toBe('opportunity');
    expect(r.envelope?.payload.dimensions).toEqual(['学习与能力']);
    expect(r.envelope?.payload.facts).toHaveLength(2);
    expect(r.envelope?.fact_vs_inference.inferences).toContain('可能补一块项目经历');
    expect(r.envelope?.expires_at).not.toBeNull();
    expect(r.envelope?.source_refs[0].object_id).toBe('doc-1');
  });

  it('whySkip 缺失 → 拦下并降级（必填）', async () => {
    const obj = JSON.parse(valid());
    delete obj.whySkip;
    const r = await suggestOpportunity({ gateway: gw(JSON.stringify(obj)), source: doc });
    expect(r.degraded).toBe(true);
    expect(r.envelope).toBeNull();
  });

  it('JSON 无法解析 / 模型抛错 → 降级，不抛异常', async () => {
    const a = await suggestOpportunity({ gateway: gw('乱的'), source: doc });
    expect(a.degraded).toBe(true);
    const b = await suggestOpportunity({ gateway: gw('', { throw: true }), source: doc });
    expect(b.degraded).toBe(true);
    expect(b.degradedReason).toContain('boom');
  });

  it('最小上下文：prompt 只含这份材料，不外借其它个人记录', async () => {
    let prompt = '';
    await suggestOpportunity({ gateway: gw(valid(), { capture: (p) => { prompt = p; } }), source: doc });
    expect(prompt).toContain('数学建模竞赛招募通知');
    expect(prompt).toContain('9月13日校赛');
    // 白名单类别只允许 current_question（单材料），回执 used 里不应出现经历/方向
    const cats = (r: Awaited<ReturnType<typeof suggestOpportunity>>) =>
      r.usage?.used.map((u) => u.category);
    const r = await suggestOpportunity({ gateway: gw(valid()), source: doc });
    expect(cats(r)).toEqual(['current_question']);
  });

  it('materialExcerpt 截断保护', () => {
    const long = { id: 'x', type: 'document', title: 't', content: 'a'.repeat(2000) } as unknown as AnyObject;
    const out = materialExcerpt(long, 100);
    expect(out.length).toBeLessThanOrEqual(110);
    expect(out).toContain('截断');
    expect(GROWTH_DIMENSIONS).toHaveLength(8);
  });
});
