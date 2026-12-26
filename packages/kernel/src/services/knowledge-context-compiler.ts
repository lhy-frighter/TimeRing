/**
 * M4 Step 4B：最小情境编译器（纯函数、本地、零落盘、不调用模型）。
 *
 * 这不是完整 Context Compiler：只把用户**显式选择**的知识/实践整理成一份
 * 本地、可解释、可回溯的 ContextDraft。硬边界：
 *  - anchor 必须由用户明确选择；其他条目默认不选；
 *  - 编译前活体核验对象存在、active、类型正确；
 *  - 被擦除/失效/错型对象进入 blocked_items，绝不悄悄省略；
 *  - 有界：最多 12 项；
 *  - 相同输入与 generation 产生完全相同结果；
 *  - 不含 document/ICS/Evidence Vault 原文，不生成 prompt，不外发，
 *    不创建 context_input，不落盘，不改变个人模型。
 */

export interface KnowledgeContextDraft {
  version: 1;
  anchor: { type: 'knowledge_unit' | 'knowledge_collection'; id: string };
  generation: number;
  selected_items: Array<{
    object_id: string;
    object_type: 'knowledge_unit' | 'knowledge_practice';
    reason: string;
    provenance_ids: string[];
  }>;
  blocked_items: Array<{ object_id: string; reason_code: string }>;
}

export type KnowledgeContextAnchorType = 'knowledge_unit' | 'knowledge_collection';

/** 宽松结构化读取：编译时只取 id/类型/状态与出处引用，不取正文。 */
export interface KnowledgeContextObjectInput {
  id?: unknown;
  type?: unknown;
  status?: unknown;
  knowledge_status?: unknown;
  source_document_ids?: unknown;
  knowledge_unit_id?: unknown;
  action_id?: unknown;
  reflection_id?: unknown;
}

/** 有界：单份情境草案最多包含的选中条目数。 */
export const KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS = 12;

function asIdList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function isUnitLive(o: KnowledgeContextObjectInput | null): boolean {
  return !!o && o.type === 'knowledge_unit' && o.status === 'active' && o.knowledge_status === 'confirmed';
}
function isPracticeLive(o: KnowledgeContextObjectInput | null): boolean {
  return !!o && o.type === 'knowledge_practice' && o.status === 'active';
}

/**
 * 编译一份本地情境草案。
 *
 * @param anchor       用户显式选择的锚点（知识单元或集合）
 * @param selectedIds  用户显式选中的对象 id（默认/推荐为空数组）；按用户给出顺序保留
 * @param reader       队列内/本地活体读取器：id -> 对象（不存在返回 null/undefined）
 * @param generation   当前读模型代数（仅作透传，便于对账）
 */
export function compileKnowledgeContext(
  anchor: { type: KnowledgeContextAnchorType; id: string },
  selectedIds: string[],
  reader: (id: string) => unknown,
  generation: number,
): KnowledgeContextDraft {
  if (!anchor || (anchor.type !== 'knowledge_unit' && anchor.type !== 'knowledge_collection')) {
    throw new Error('ERR_PAYLOAD');
  }
  if (typeof anchor.id !== 'string' || anchor.id === '') throw new Error('ERR_PAYLOAD');
  if (typeof reader !== 'function') throw new Error('ERR_PAYLOAD');

  // 锚点必须活体存在且类型正确；否则整个草案无从谈起（fail-closed）。
  const anchorObj = (reader(anchor.id) ?? null) as KnowledgeContextObjectInput | null;
  if (anchor.type === 'knowledge_unit' && !isUnitLive(anchorObj)) throw new Error('ERR_KNOWLEDGE_UNIT_UNAVAILABLE');
  if (anchor.type === 'knowledge_collection' && (!anchorObj || anchorObj.type !== 'knowledge_collection')) {
    throw new Error('ERR_KNOWLEDGE_COLLECTION_UNAVAILABLE');
  }

  const selectedItems: KnowledgeContextDraft['selected_items'] = [];
  const blockedItems: KnowledgeContextDraft['blocked_items'] = [];
  const seen = new Set<string>();

  // 锚点本身默认进入参考范围（卡面：ContextDraft 默认只含 anchor）
  if (anchor.type === 'knowledge_unit') {
    selectedItems.push({
      object_id: anchor.id,
      object_type: 'knowledge_unit',
      reason: '本次参考范围的锚点知识',
      provenance_ids: asIdList((anchorObj as KnowledgeContextObjectInput | null)?.source_document_ids),
    });
    seen.add(anchor.id);
  }

  for (const raw of Array.isArray(selectedIds) ? selectedIds : []) {
    const oid = typeof raw === 'string' ? raw : '';
    if (oid === '' || seen.has(oid)) continue;
    seen.add(oid);

    if (selectedItems.length >= KNOWLEDGE_CONTEXT_DRAFT_MAX_ITEMS) {
      blockedItems.push({ object_id: oid, reason_code: 'CONTEXT_DRAFT_LIMIT_EXCEEDED' });
      continue;
    }
    const obj = (reader(oid) ?? null) as KnowledgeContextObjectInput | null;
    if (isUnitLive(obj)) {
      selectedItems.push({
        object_id: oid,
        object_type: 'knowledge_unit',
        reason: '已确认知识（用户显式选入本次参考范围）',
        provenance_ids: asIdList(obj?.source_document_ids),
      });
    } else if (isPracticeLive(obj)) {
      const prov = [obj?.knowledge_unit_id, obj?.action_id, obj?.reflection_id]
        .filter((x): x is string => typeof x === 'string');
      selectedItems.push({
        object_id: oid,
        object_type: 'knowledge_practice',
        reason: '实践证据（用户显式选入本次参考范围）',
        provenance_ids: prov,
      });
    } else if (!obj) {
      blockedItems.push({ object_id: oid, reason_code: 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE' });
    } else {
      blockedItems.push({ object_id: oid, reason_code: 'ERR_KNOWLEDGE_NOT_KNOWLEDGE' });
    }
  }

  return {
    version: 1,
    anchor: { type: anchor.type, id: anchor.id },
    generation,
    selected_items: selectedItems,
    blocked_items: blockedItems,
  };
}
