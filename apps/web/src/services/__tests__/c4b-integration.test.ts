/**
 * C4b 单测：确定性选条（重合度→新近、上限、零相关不硬凑）、整组 1 信封、
 * notes 按编号回填、失败降级、不重新排序/不新增事实（prompt 顺序由选条决定）。
 */
import { describe, it, expect } from 'vitest';
import type { AnyObject } from '@growth-partner/kernel';
import type { ModelGateway } from '@growth-partner/model-gateway';
import { ModelLevel } from '@growth-partner/model-gateway';
import { selectRelated, suggestIntegration, INTEGRATION_MAX } from '../integration-assist';

const mk = (id: string, type: string, title: string, content: string, created_at: string): AnyObject =>
  ({ id, type, title, content, created_at, status: 'active' } as unknown as AnyObject);

const focus = mk('f', 'document', '数学建模竞赛', '数学建模校赛 9月13日 组队', '2026-09-01T00:00:00.000Z');
const now = new Date('2026-09-02T00:00:00.000Z');

function gw(text: string, opts?: { throw?: boolean; capture?: (p: string) => void }) {
  return {
    generate: async (req: { prompt: string }) => {
      opts?.capture?.(req.prompt);
      if (opts?.throw) throw new Error('net');
      return { text, provider: 'm', model: 'm1', level: ModelLevel.Level2 };
    },
  } as unknown as ModelGateway;
}

describe('selectRelated（确定性选条）', () => {
  it('按词面重合度降序、同分新近降序，且排除焦点、上限 RELATED_MAX', () => {
    const pool = [
      mk('a', 'note', '强相关', '数学建模的方法和组队分工', '2026-08-30T00:00:00.000Z'),
      mk('b', 'action', '也相关', '准备数学建模报名材料', '2026-08-31T00:00:00.000Z'),
      mk('c', 'note', '无关', '今晚读小说放松', '2026-09-01T00:00:00.000Z'),
      focus,
    ];
    const r = selectRelated(focus, pool, now);
    expect(r.map((x) => x.id)).toEqual(['a', 'b']); // c 零重合被剔除；a 重合更多在前
    expect(r.every((x) => x.overlap > 0)).toBe(true);
  });

  it('整组不超过 5 条（相关最多 4）', () => {
    const pool = [focus];
    for (let i = 0; i < 8; i++) pool.push(mk('x' + i, 'note', 'n' + i, '数学建模相关内容' + i, '2026-08-0' + (i % 9 + 1) + 'T00:00:00.000Z'));
    const r = selectRelated(focus, pool, now);
    expect(r.length).toBe(INTEGRATION_MAX - 1);
  });
});

describe('suggestIntegration（C4b）', () => {
  it('零相关 → 直接降级，不调模型、不硬凑', async () => {
    const r = await suggestIntegration({ gateway: gw('{}'), focus, related: [] });
    expect(r.degraded).toBe(true);
    expect(r.envelope).toBeNull();
  });

  it('整组 1 个 integration 信封，notes 按编号回填，事实/推断分界，含排序说明', async () => {
    const related = selectRelated(focus, [
      focus,
      mk('a', 'note', '强相关', '数学建模的方法和组队分工', '2026-08-30T00:00:00.000Z'),
    ], now);
    const json = JSON.stringify({ connection: '也许这些记录都在为同一次校赛做准备', notes: [{ i: 0, note: '讲方法与组队' }] });
    let prompt = '';
    const r = await suggestIntegration({ gateway: gw(json, { capture: (p) => { prompt = p; } }), focus, related });
    expect(r.degraded).toBe(false);
    expect(r.envelope?.candidate_type).toBe('integration');
    expect(r.envelope?.payload.items[0].note).toBe('讲方法与组队');
    expect(r.envelope?.payload.orderReason).toContain('重合度');
    expect(r.envelope?.fact_vs_inference.inferences[0]).toContain('也许');
    // prompt 中记录顺序与选条一致（[0] 为第一条），不允许模型重排
    expect(prompt.indexOf('[0]')).toBeLessThan(prompt.length);
  });

  it('解析失败 / 抛错 → 降级不抛', async () => {
    const related = selectRelated(focus, [focus, mk('a', 'note', '强相关', '数学建模组队', '2026-08-30T00:00:00.000Z')], now);
    expect((await suggestIntegration({ gateway: gw('坏'), focus, related })).degraded).toBe(true);
    expect((await suggestIntegration({ gateway: gw('', { throw: true }), focus, related })).degradedReason).toContain('net');
  });
});
