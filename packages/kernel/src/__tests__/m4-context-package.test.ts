import { describe, expect, it } from 'vitest';
import {
  compileContextPackagePreview,
  ContextPackagePreviewSchema,
  CONTEXT_PACKAGE_VERSION,
  CONTEXT_PACKAGE_MAX_ITEMS,
} from '../services/context-package-compiler';

// 测试夹具故意用宽松字面量构造对象（只覆盖被测函数真正读取的字段），
// 与 m4-knowledge-4b.test.ts 同一风格；id 用合法 UUID 以匹配 Schema。
let uidSeq = 0;
function uid(): string {
  uidSeq += 1;
  return 'a0000000-0000-4000-8000-' + String(uidSeq).padStart(12, '0');
}
function unit(id: string, over: Record<string, unknown> = {}): any {
  return {
    id, type: 'knowledge_unit', status: 'active', knowledge_status: 'confirmed',
    content: '默认内容', title: '', knowledge_kind: 'method',
    source_document_ids: [], source_locations: [], counter_evidence_ids: [], limitations: [],
    applicability: '', ...over,
  };
}

describe('M4 Step 4C：Context Package 交接边界（有界、可解释、版本化）', () => {
  const ID_ANCHOR = uid();
  const ID_OTHER = uid();
  const ID_PRACTICE = uid();
  const ID_DOC = uid();
  const ID_ACTION = uid();
  const ID_REFLECTION = uid();

  const store: Record<string, unknown> = {
    [ID_ANCHOR]: unit(ID_ANCHOR, { content: '灵敏度分析要固定其他参数', source_document_ids: [ID_DOC] }),
    [ID_OTHER]: unit(ID_OTHER, { content: '敏感性分析的补充视角', source_document_ids: [ID_DOC] }),
    [ID_PRACTICE]: { id: ID_PRACTICE, type: 'knowledge_practice', status: 'active', knowledge_unit_id: ID_ANCHOR, action_id: ID_ACTION, reflection_id: ID_REFLECTION },
  };
  const reader = (id: string) => (id in store ? store[id] : null);

  it('默认 purpose=deliberation 且只含 anchor；budget 与 selected_count 一致；schema 校验通过', () => {
    const pkg = compileContextPackagePreview('deliberation', { type: 'knowledge_unit', id: ID_ANCHOR }, [], reader, 7);
    expect(pkg.version).toBe(CONTEXT_PACKAGE_VERSION);
    expect(pkg.version).toBe('gp-context-package-v1');
    expect(pkg.purpose).toBe('deliberation');
    expect(pkg.generation).toBe(7);
    expect(pkg.anchor).toEqual({ type: 'knowledge_unit', id: ID_ANCHOR });
    expect(pkg.selected_items.map((s) => s.object_id)).toEqual([ID_ANCHOR]);
    expect(pkg.selected_items[0].provenance_ids).toEqual([ID_DOC]);
    expect(pkg.blocked_items).toHaveLength(0);
    expect(pkg.budget).toEqual({ max_items: CONTEXT_PACKAGE_MAX_ITEMS, selected_count: 1 });
    expect(() => ContextPackagePreviewSchema.parse(pkg)).not.toThrow();
  });

  it('显式选择追加条目；失效/错型/超限进入 blocked，绝不静默省略', () => {
    const erasedId = uid();
    const many = Array.from({ length: CONTEXT_PACKAGE_MAX_ITEMS + 2 }, () => uid());
    const store2: Record<string, unknown> = {
      [ID_ANCHOR]: unit(ID_ANCHOR),
      [ID_OTHER]: unit(ID_OTHER),
      [ID_PRACTICE]: store[ID_PRACTICE],
    };
    for (const id of many) store2[id] = unit(id);
    const r2 = (id: string) => (id in store2 ? store2[id] : null);

    const pkg = compileContextPackagePreview(
      'knowledge_review',
      { type: 'knowledge_unit', id: ID_ANCHOR },
      [ID_OTHER, ID_PRACTICE, erasedId, ID_ANCHOR, ...many],
      r2,
      8,
    );
    // anchor 去重只出现一次；other/practice 按用户顺序追加；anchor+11=12 名额用满
    expect(pkg.selected_items[0]).toMatchObject({ object_id: ID_ANCHOR, object_type: 'knowledge_unit' });
    expect(pkg.selected_items.map((s) => s.object_id)).toContain(ID_OTHER);
    expect(pkg.selected_items.map((s) => s.object_id)).toContain(ID_PRACTICE);
    expect(pkg.selected_items.length).toBe(CONTEXT_PACKAGE_MAX_ITEMS);
    expect(pkg.budget.selected_count).toBe(CONTEXT_PACKAGE_MAX_ITEMS);
    const blockedIds = pkg.blocked_items.map((b) => b.object_id);
    expect(blockedIds).toContain(erasedId);
    expect(pkg.blocked_items.find((b) => b.object_id === erasedId)?.reason_code).toBe('ERR_KNOWLEDGE_UNIT_UNAVAILABLE');
    // 超限 = erased(1) + many 中未进名额的 4 条
    expect(pkg.blocked_items.length).toBe(1 + (many.length - (CONTEXT_PACKAGE_MAX_ITEMS - 3)));
    expect(() => ContextPackagePreviewSchema.parse(pkg)).not.toThrow();
  });

  it('相同 generation、相同输入 → 逐字一致（含 commitment）', () => {
    const a = compileContextPackagePreview('practice_planning', { type: 'knowledge_unit', id: ID_ANCHOR }, [ID_OTHER, ID_PRACTICE], reader, 9);
    const b = compileContextPackagePreview('practice_planning', { type: 'knowledge_unit', id: ID_ANCHOR }, [ID_OTHER, ID_PRACTICE], reader, 9);
    expect(a).toEqual(b);
  });

  it('切换 purpose / 排序 / generation，commitment 必变；commitment 只绑定 id/类型/顺序，不绑正文', () => {
    const base = compileContextPackagePreview('deliberation', { type: 'knowledge_unit', id: ID_ANCHOR }, [ID_OTHER], reader, 9);
    const otherPurpose = compileContextPackagePreview('knowledge_review', { type: 'knowledge_unit', id: ID_ANCHOR }, [ID_OTHER], reader, 9);
    const otherOrder = compileContextPackagePreview('deliberation', { type: 'knowledge_unit', id: ID_ANCHOR }, [], reader, 9);
    const otherGen = compileContextPackagePreview('deliberation', { type: 'knowledge_unit', id: ID_ANCHOR }, [ID_OTHER], reader, 10);
    expect(otherPurpose.selection_commitment).not.toBe(base.selection_commitment);
    expect(otherOrder.selection_commitment).not.toBe(base.selection_commitment);
    expect(otherGen.selection_commitment).not.toBe(base.selection_commitment);

    // 正文变化不影响 commitment（绑定的是结构，不是内容）
    const mutated: Record<string, unknown> = {
      ...store,
      [ID_ANCHOR]: unit(ID_ANCHOR, { content: '完全不同的一句话' }),
    };
    const afterMutation = compileContextPackagePreview('deliberation', { type: 'knowledge_unit', id: ID_ANCHOR }, [ID_OTHER], (id) => (id in mutated ? mutated[id] : null), 9);
    expect(afterMutation.selection_commitment).toBe(base.selection_commitment);
  });

  it('collection 锚点合法；非法 purpose / 锚点失效 fail-closed', () => {
    const idColl = uid();
    const withCollection: Record<string, unknown> = {
      ...store,
      [idColl]: { id: idColl, type: 'knowledge_collection', status: 'active', title: '集合', member_unit_ids: [ID_ANCHOR] },
    };
    const rc = (id: string) => (id in withCollection ? withCollection[id] : null);
    const pkg = compileContextPackagePreview('deliberation', { type: 'knowledge_collection', id: idColl }, [ID_ANCHOR], rc, 3);
    expect(pkg.anchor).toEqual({ type: 'knowledge_collection', id: idColl });
    expect(pkg.selected_items.map((s) => s.object_id)).toEqual([ID_ANCHOR]);
    expect(() => ContextPackagePreviewSchema.parse(pkg)).not.toThrow();

    expect(() => compileContextPackagePreview('agent_run' as never, { type: 'knowledge_unit', id: ID_ANCHOR }, [], reader, 1)).toThrow('ERR_PAYLOAD');
    expect(() => compileContextPackagePreview('deliberation', { type: 'knowledge_unit', id: uid() }, [], reader, 1)).toThrow('ERR_KNOWLEDGE_UNIT_UNAVAILABLE');
  });

  it('package 不含知识正文/实践结果/原文/路径/凭据类材料', () => {
    const pkg = compileContextPackagePreview('deliberation', { type: 'knowledge_unit', id: ID_ANCHOR }, [ID_OTHER, ID_PRACTICE], reader, 5);
    const json = JSON.stringify(pkg);
    expect(json).not.toContain('灵敏度分析');
    expect(json).not.toContain('敏感性分析');
    expect(json).not.toContain('默认内容');
    expect(json).not.toContain('api');
    expect(json).not.toContain('token');
    expect(json).not.toContain('prompt');
    expect(pkg.selected_items.every((s) => !('content' in s) && !('payload' in s))).toBe(true);
  });
});
