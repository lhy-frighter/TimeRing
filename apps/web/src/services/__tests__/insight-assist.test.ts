/**
 * insight-assist 单测：结束方向假设时 AI 只梳理 1 条认识候选信封；
 * 最小上下文（只含该目标+关联行动+本次复盘）；失败/乱码/空认识一律降级，不抛异常、不写内核。
 */
import { describe, it, expect } from 'vitest';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { ModelLevel } from '@growth-partner/model-gateway';
import { suggestExplorationInsight } from '../insight-assist';

const goal = { id: 'g1', type: 'goal', title: '探索：用数模锻炼解决实际问题' } as unknown as AnyObject;
const acts = [
  { id: 'a1', type: 'action', title: '刷一套真题', action_status: 'done' },
  { id: 'a2', type: 'action', title: '学一个算法', action_status: 'done' },
] as unknown as AnyObject[];

function gw(text: string, opts?: { throw?: boolean; capture?: (p: string) => void }) {
  return {
    generate: async (req: { prompt: string }) => {
      opts?.capture?.(req.prompt);
      if (opts?.throw) throw new Error('boom');
      return { text, provider: 'mock', model: 'mock-model', level: ModelLevel.Level2 };
    },
  } as unknown as ModelGateway;
}
const valid = () => JSON.stringify({ insight: '也许我更擅长把大问题拆成小步', nextHint: '下次可先拆题再选方法' });

describe('suggestExplorationInsight', () => {
  it('产出 1 个 insight 信封，带事实/推断分界、来源与假设标注', async () => {
    const r = await suggestExplorationInsight({ gateway: gw(valid()), goal, relatedActions: acts, userText: '拆题时很顺', verdictLabel: '被证实' });
    expect(r.degraded).toBe(false);
    expect(r.envelope?.candidate_type).toBe('insight');
    expect(r.envelope?.payload.insight).toContain('拆成小步');
    expect(r.envelope?.payload.nextHint).toContain('先拆题');
    expect(r.envelope?.source_refs[0].object_id).toBe('g1');
    expect(r.envelope?.fact_vs_inference.facts).toContain('你的结论：被证实');
    expect(r.envelope?.fact_vs_inference.inferences.join()).toContain('拆成小步');
  });

  it('超长认识被截断而不是整包失败', async () => {
    const long = 'x'.repeat(300);
    const r = await suggestExplorationInsight({ gateway: gw(JSON.stringify({ insight: long })), goal });
    expect(r.degraded).toBe(false);
    expect(r.envelope?.payload.insight.length).toBeLessThanOrEqual(160);
  });

  it('空认识 / 乱码 / 模型抛错 → 降级，不抛异常', async () => {
    const empty = await suggestExplorationInsight({ gateway: gw(JSON.stringify({ insight: '  ' })), goal });
    expect(empty.degraded).toBe(true); expect(empty.envelope).toBeNull();
    const bad = await suggestExplorationInsight({ gateway: gw('不是json'), goal });
    expect(bad.degraded).toBe(true);
    const thr = await suggestExplorationInsight({ gateway: gw('', { throw: true }), goal });
    expect(thr.degraded).toBe(true); expect(thr.degradedReason).toContain('boom');
  });

  it('最小上下文：prompt 含本目标与关联行动，不外借其它人生记录', async () => {
    let prompt = '';
    await suggestExplorationInsight({
      gateway: gw(valid(), { capture: (p) => { prompt = p; } }), goal, relatedActions: acts, userText: '拆题顺',
    });
    expect(prompt).toContain('用数模锻炼解决实际问题');
    expect(prompt).toContain('刷一套真题');
    expect(prompt).toContain('拆题顺');
  });
});
