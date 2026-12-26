/**
 * M4 Step 4B：知识机会衍生视图（纯函数、只读、零落盘）。
 *
 * 机会是「读时视图」：不新建对象、不落库、不记录已读/忽略；
 * 相关对象变化或被擦除后，下一次计算自然不再出现该条目。
 * 只做确定性推断：不打能力分数、不制造紧迫感、不催促。
 */

import { knowledgeDeterministicUuid } from '../schema/domain-knowledge';

export type KnowledgeOpportunityKind =
  | 'needs_practice'
  | 'revisit_after_evidence'
  | 'needs_organization'
  | 'review_counter_evidence';

export interface KnowledgeOpportunity {
  opportunity_id: string;
  kind: KnowledgeOpportunityKind;
  knowledge_unit_id: string;
  reason: string;
  evidence_object_ids: string[];
  available_actions: string[];
}

/** 宽松结构化输入（只读需要的字段）。 */
export interface KnowledgeOpportunityUnitInput {
  id?: unknown;
  knowledge_status?: unknown;
  status?: unknown;
  limitations?: unknown;
  counter_evidence_ids?: unknown;
}
export interface KnowledgeOpportunityCollectionInput {
  member_unit_ids?: unknown;
  collection_status?: unknown;
}
export interface KnowledgeOpportunityPracticeInput {
  knowledge_unit_id?: unknown;
  practice_status?: unknown;
  confirmed_at?: unknown;
  id?: unknown;
}

const KIND_ORDER: KnowledgeOpportunityKind[] = [
  'needs_practice',
  'revisit_after_evidence',
  'needs_organization',
  'review_counter_evidence',
];

function asText(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}
function asIdList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function isConfirmedActive(u: KnowledgeOpportunityUnitInput): boolean {
  return (u?.knowledge_status ?? 'confirmed') === 'confirmed' && (u?.status ?? 'active') === 'active';
}

/**
 * 从已确认知识推导四类确定性机会；同一输入产生完全相同的输出与顺序。
 */
export function deriveKnowledgeOpportunities(
  units: KnowledgeOpportunityUnitInput[],
  collections: KnowledgeOpportunityCollectionInput[] = [],
  practices: KnowledgeOpportunityPracticeInput[] = [],
): KnowledgeOpportunity[] {
  const activeCollections = (collections || []).filter((c) => (c?.collection_status ?? 'active') === 'active');
  const collectedUnits = new Set<string>();
  for (const c of activeCollections) for (const id of asIdList(c.member_unit_ids)) collectedUnits.add(id);

  const practicesByUnit = new Map<string, KnowledgeOpportunityPracticeInput[]>();
  for (const p of practices || []) {
    const k = typeof p?.knowledge_unit_id === 'string' ? p.knowledge_unit_id : '';
    if (!k) continue;
    const list = practicesByUnit.get(k);
    if (list) list.push(p); else practicesByUnit.set(k, [p]);
  }

  const out: KnowledgeOpportunity[] = [];
  for (const u of units || []) {
    if (!u || typeof u.id !== 'string' || u.id === '' || !isConfirmedActive(u)) continue;
    const unitId = String(u.id);
    const unitPractices = (practicesByUnit.get(unitId) || []).slice();

    // 1) needs_practice：尚无任何实践记录
    if (unitPractices.length === 0) {
      out.push({
        opportunity_id: knowledgeDeterministicUuid(`kb-opp:needs_practice:${unitId}`),
        kind: 'needs_practice',
        knowledge_unit_id: unitId,
        reason: '这条知识还没有在现实行动中验证过；可以从已有行动里记录一次真实尝试，再判断它是否可靠。',
        evidence_object_ids: [unitId],
        available_actions: ['create_practice_draft', 'enter_deliberation'],
      });
    }

    // 2) revisit_after_evidence：最近一次实践被新证据修正
    const sortedPractices = unitPractices.slice().sort((a, b) => {
      const ta = typeof a?.confirmed_at === 'string' ? a.confirmed_at : '';
      const tb = typeof b?.confirmed_at === 'string' ? b.confirmed_at : '';
      if (ta !== tb) return ta < tb ? 1 : -1;
      return String(a?.id ?? '') < String(b?.id ?? '') ? -1 : 1;
    });
    const latest = sortedPractices[0];
    if (latest && latest.practice_status === 'revised_by_evidence') {
      const ev = asIdList(latest.id ? [latest.id] : []);
      out.push({
        opportunity_id: knowledgeDeterministicUuid(`kb-opp:revisit:${unitId}:${String(latest.id ?? '')}`),
        kind: 'revisit_after_evidence',
        knowledge_unit_id: unitId,
        reason: '最近一次实践被新证据修正；可以回看当时的判断与现在的差异，再决定是否调整这条知识。',
        evidence_object_ids: [unitId, ...ev],
        available_actions: ['review_practice', 'enter_deliberation'],
      });
    }

    // 3) needs_organization：不属于任何 active 集合
    if (!collectedUnits.has(unitId)) {
      out.push({
        opportunity_id: knowledgeDeterministicUuid(`kb-opp:needs_organization:${unitId}`),
        kind: 'needs_organization',
        knowledge_unit_id: unitId,
        reason: '这条知识还没有归入任何集合；整理到相关主题下，之后更容易连同出处一起找回。',
        evidence_object_ids: [unitId],
        available_actions: ['add_to_collection'],
      });
    }

    // 4) review_counter_evidence：存在反证，但适用边界仍为空
    const counterIds = asIdList(u.counter_evidence_ids);
    if (counterIds.length > 0 && asText(u.limitations) === '') {
      out.push({
        opportunity_id: knowledgeDeterministicUuid(`kb-opp:review_counter_evidence:${unitId}`),
        kind: 'review_counter_evidence',
        knowledge_unit_id: unitId,
        reason: '这条知识存在反证记录，但适用边界（limitations）还空着；可以补充它在什么情况下不成立。',
        evidence_object_ids: [unitId, ...counterIds],
        available_actions: ['enter_deliberation', 'review_counter_evidence'],
      });
    }
  }

  // 稳定排序：kind 顺序 → unit id → opportunity_id，保证同输入同输出。
  out.sort((a, b) => {
    const ka = KIND_ORDER.indexOf(a.kind); const kb = KIND_ORDER.indexOf(b.kind);
    if (ka !== kb) return ka - kb;
    if (a.knowledge_unit_id !== b.knowledge_unit_id) return a.knowledge_unit_id < b.knowledge_unit_id ? -1 : 1;
    return a.opportunity_id < b.opportunity_id ? -1 : 1;
  });
  return out;
}
