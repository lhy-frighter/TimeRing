import { describe, expect, it } from 'vitest';
import { suggestKnowledgeRelations } from '../services/knowledge-relations';
import { deriveKnowledgeOpportunities } from '../services/knowledge-opportunities';
import { compileKnowledgeContext, KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS } from '../services/knowledge-context-compiler';

// 测试夹具故意用宽松字面量构造对象（只覆盖被测函数真正读取的字段），
// 因此返回类型保持宽松，由被测函数按 KnowledgeRelationUnitInput 消费。
function unit(id: string, over: Record<string, unknown> = {}): any {
  return {
    id, type: 'knowledge_unit', status: 'active', knowledge_status: 'confirmed',
    content: '默认内容', title: '', knowledge_kind: 'method',
    source_document_ids: [], source_locations: [], counter_evidence_ids: [], limitations: [],
    applicability: '', ...over,
  };
}

describe('M4 Step 4B：知识关系候选（候选不是事实）', () => {
  it('同来源且术语重合的知识产生候选，并给出「建议查看」而非断言关系成立', () => {
    const anchor = unit('u-anchor', { content: '灵敏度分析要固定其他参数，逐一扰动目标参数', source_document_ids: ['d1'] });
    const other = unit('u-other', { content: '灵敏度分析的结论必须配合模型检验一起看', source_document_ids: ['d1'] });
    const rel = suggestKnowledgeRelations(anchor, [other], [], []);
    expect(rel).toHaveLength(1);
    expect(rel[0].anchor_unit_id).toBe('u-anchor');
    expect(rel[0].target_unit_id).toBe('u-other');
    expect(rel[0].basis).toContain('same_source');
    expect(rel[0].explanation).toContain('建议');
    // 必须显式声明这只是整理建议，不声称关系已经成立
    expect(rel[0].explanation).toContain('并不代表');
  });

  it('证据不足返回空；同输入同顺序完全一致；上限 20 条', () => {
    const anchor = unit('a', { content: '完全无关的内容甲' });
    const far = unit('b', { content: '另一件毫不相干的事情乙' });
    expect(suggestKnowledgeRelations(anchor, [far], [], [])).toHaveLength(0);
    const pool = Array.from({ length: 30 }, (_, i) => unit('u' + i, { content: '灵敏度分析 补充说明 ' + i, source_document_ids: ['d1'] }));
    const one = suggestKnowledgeRelations(anchor, pool, [], []);
    const two = suggestKnowledgeRelations(anchor, pool, [], []);
    expect(one).toEqual(two);
    expect(one.length).toBeLessThanOrEqual(20);
    expect(new Set(one.map((r) => r.target_unit_id)).has('a')).toBe(false);
  });
});

describe('M4 Step 4B：机会衍生视图（只读、确定性）', () => {
  it('四类机会按确定性顺序生成，且同一知识可同时命中多类', () => {
    const units = [
      unit('u1', {}), // 无实践 + 未归集合
      unit('u2', { counter_evidence_ids: ['u3'], limitations: '' }), // 有反证但边界为空
    ];
    const opp = deriveKnowledgeOpportunities(units, [], [
      { knowledge_unit_id: 'u2', practice_status: 'revised_by_evidence', confirmed_at: '2026-01-01T00:00:00.000Z', id: 'p2' },
    ]);
    const kinds = opp.map((o) => o.kind);
    expect(kinds).toContain('needs_practice');
    expect(kinds).toContain('needs_organization');
    expect(kinds).toContain('revisit_after_evidence');
    expect(kinds).toContain('review_counter_evidence');
    const u2 = opp.filter((o) => o.knowledge_unit_id === 'u2').map((o) => o.kind);
    expect(u2).toContain('revisit_after_evidence');
    expect(u2).toContain('review_counter_evidence');
    for (const o of opp) {
      expect(o.opportunity_id).toBeTruthy();
      expect(o.reason.length).toBeGreaterThan(4);
      expect(Array.isArray(o.available_actions)).toBe(true);
    }
  });

  it('有了实践与归属集合后，对应机会消失', () => {
    const units = [unit('u1')];
    const collections = [{ id: 'c1', member_unit_ids: ['u1'], collection_status: 'active' }];
    const practices = [{ knowledge_unit_id: 'u1', practice_status: 'contextually_effective', confirmed_at: '2026-01-01T00:00:00.000Z', id: 'p1' }];
    const opp = deriveKnowledgeOpportunities(units, collections, practices);
    expect(opp.map((o) => o.kind)).not.toContain('needs_practice');
    expect(opp.map((o) => o.kind)).not.toContain('needs_organization');
  });
});

describe('M4 Step 4B：最小情境草案（本地、可解释、有界）', () => {
  const store: Record<string, unknown> = {
    anchor: unit('anchor', { source_document_ids: ['d9'] }),
    other: unit('other', { source_document_ids: ['d9'] }),
    practice: { id: 'practice', type: 'knowledge_practice', status: 'active', knowledge_unit_id: 'anchor', action_id: 'act', reflection_id: 'ref' },
    erased: null,
  };
  const reader = (id: string) => (id in store ? store[id] : null);

  it('默认只含锚点；显式选入才追加；失效对象进 blocked 而不是被悄悄省略', () => {
    const d0 = compileKnowledgeContext({ type: 'knowledge_unit', id: 'anchor' }, [], reader, 7);
    expect(d0.version).toBe(1);
    expect(d0.generation).toBe(7);
    expect(d0.selected_items.map((s) => s.object_id)).toEqual(['anchor']);
    expect(d0.selected_items[0].provenance_ids).toEqual(['d9']);
    expect(d0.blocked_items).toHaveLength(0);

    const d1 = compileKnowledgeContext({ type: 'knowledge_unit', id: 'anchor' }, ['other', 'practice', 'erased'], reader, 8);
    expect(d1.selected_items.map((s) => s.object_id)).toEqual(['anchor', 'other', 'practice']);
    expect(d1.blocked_items).toEqual([{ object_id: 'erased', reason_code: 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE' }]);
  });

  it('有界：超出上限的条目进入 blocked_items', () => {
    const many = Array.from({ length: KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS + 3 }, (_, i) => 'x' + i);
    const store2: Record<string, unknown> = { anchor: unit('anchor') };
    for (const id of many) store2[id] = unit(id);
    const d = compileKnowledgeContext({ type: 'knowledge_unit', id: 'anchor' }, many, (id) => store2[id] ?? null, 1);
    // 锚点计入上限：12 个名额 = 锚点 1 + many 中前 11 条；其余 4 条进 blocked
    expect(d.selected_items.length).toBe(KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS);
    expect(d.blocked_items.length).toBe(many.length - (KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS - 1));
    expect(d.blocked_items.every((b) => b.reason_code === 'CONTEXT_DRAFT_LIMIT_EXCEEDED')).toBe(true);
  });

  it('锚点失效 fail-closed', () => {
    const emptyReader = () => null;
    expect(() => compileKnowledgeContext({ type: 'knowledge_unit', id: 'nope' }, [], emptyReader, 1)).toThrow();
  });
});
