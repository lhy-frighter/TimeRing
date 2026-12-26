/**
 * M4 Step 4B：知识关系候选器（纯函数、只读、零写入）。
 *
 * 关系候选不是事实：它只是「建议一起查看/整理」的读时视图，
 * 不落任何对象、桶或通用「知识边」；输出 DTO 不进入 AnyObjectSchema。
 * 用户确认后只有两个真实落点：
 *   1) AddKnowledgeUnitToCollection（归入集合）
 *   2) AddKnowledgeCounterEvidence（登记为反证）
 *
 * 确定性：输入相同 ⇒ 输出内容与顺序完全相同；candidate_id 由
 * anchor/target/kind/basis 确定性派生，不含随机量与时间戳。
 */

import { knowledgeDeterministicUuid } from '../schema/domain-knowledge';

export type KnowledgeRelationKind = 'related_for_review' | 'collection_opportunity';
export type KnowledgeRelationBasis =
  | 'same_source'
  | 'shared_terms'
  | 'shared_applicability'
  | 'practice_relevance';

export interface KnowledgeRelationCandidate {
  candidate_id: string;
  anchor_unit_id: string;
  target_unit_id: string;
  relation_kind: KnowledgeRelationKind;
  basis: KnowledgeRelationBasis[];
  explanation: string;
}

/** 宽松结构化输入：只读取需要的字段，避免与对象 Schema 强耦合。 */
export interface KnowledgeRelationUnitInput {
  id: string;
  content?: unknown;
  title?: unknown;
  knowledge_kind?: unknown;
  source_document_ids?: unknown;
  applicability?: unknown;
  knowledge_status?: unknown;
  status?: unknown;
}
export interface KnowledgeRelationCollectionInput {
  id?: unknown;
  member_unit_ids?: unknown;
  collection_status?: unknown;
}
export interface KnowledgeRelationPracticeInput {
  knowledge_unit_id?: unknown;
  applicable_context?: unknown;
  practice_status?: unknown;
}

const MAX_CANDIDATES = 20;
/** 证据不足（得分低于该值）时不产生候选，保持安静。 */
const MIN_SCORE = 2;

function asText(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
function asIdList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function isActiveConfirmed(u: KnowledgeRelationUnitInput): boolean {
  return (u.knowledge_status ?? 'confirmed') === 'confirmed' && (u.status ?? 'active') === 'active';
}
function memberIds(c: KnowledgeRelationCollectionInput): string[] {
  return asIdList(c?.member_unit_ids);
}

/** 拉丁词（≥2 字符）+ 中文二元组；小写化，用于词面重合判断。 */
function tokenize(text: string): string[] {
  const out: string[] = [];
  const latin = text.toLowerCase().match(/[a-z][a-z0-9_-]{1,}/g) || [];
  out.push(...latin);
  const cjk = text.match(/[\u4e00-\u9fa5]/g) || [];
  for (let i = 0; i + 1 < cjk.length; i += 1) out.push(cjk[i] + cjk[i + 1]);
  return out;
}

function termOverlap(a: Set<string>, b: Set<string>): string[] {
  const hit: string[] = [];
  for (const t of a) if (b.has(t)) hit.push(t);
  return hit;
}

/**
 * 生成知识关系候选（最多 20 条，按依据强度降序、同分按 target id 稳定排序）。
 * 只比较 active + confirmed 的知识单元；证据不足返回空数组。
 */
export function suggestKnowledgeRelations(
  anchor: KnowledgeRelationUnitInput,
  others: KnowledgeRelationUnitInput[],
  collections: KnowledgeRelationCollectionInput[] = [],
  practices: KnowledgeRelationPracticeInput[] = [],
): KnowledgeRelationCandidate[] {
  if (!anchor || typeof anchor.id !== 'string' || anchor.id === '') return [];
  if (!isActiveConfirmed(anchor)) return [];

  const anchorId = String(anchor.id);
  const anchorTerms = new Set(tokenize(asText(anchor.content) + ' ' + asText(anchor.title)));
  const anchorSources = new Set(asIdList(anchor.source_document_ids));
  const anchorApplic = new Set(tokenize(asText(anchor.applicability)));
  const anchorCollections = new Set(
    collections
      .filter((c) => memberIds(c).includes(anchorId))
      .map((c) => String(c.id)),
  );
  const practicesOf = (unitId: string) => practices.filter((p) => String(p?.knowledge_unit_id ?? '') === unitId);

  const scored: Array<{ target: KnowledgeRelationUnitInput; score: number; basis: KnowledgeRelationBasis[] }> = [];
  for (const other of others || []) {
    if (!other || typeof other.id !== 'string' || other.id === '' || other.id === anchorId) continue;
    if (!isActiveConfirmed(other)) continue;
    const targetId = String(other.id);

    const basis: KnowledgeRelationBasis[] = [];
    let score = 0;

    const otherSources = asIdList(other.source_document_ids);
    if (anchorSources.size > 0 && otherSources.some((s) => anchorSources.has(s))) {
      basis.push('same_source');
      score += 3;
    }

    const shared = termOverlap(anchorTerms, new Set(tokenize(asText(other.content) + ' ' + asText(other.title))));
    if (shared.length >= 2) {
      basis.push('shared_terms');
      score += Math.min(3, shared.length);
    }

    const otherApplic = new Set(tokenize(asText(other.applicability)));
    if (anchorApplic.size > 0 && termOverlap(anchorApplic, otherApplic).length >= 1) {
      basis.push('shared_applicability');
      score += 2;
    }

    const anchorPracticeContexts = practicesOf(anchorId)
      .map((p) => tokenize(asText(p.applicable_context)))
      .flat();
    const otherPractices = practicesOf(targetId);
    if (otherPractices.length > 0 && anchorPracticeContexts.length > 0) {
      const otherContextTerms = new Set(otherPractices.map((p) => tokenize(asText(p.applicable_context))).flat());
      if (termOverlap(new Set(anchorPracticeContexts), otherContextTerms).length >= 1) {
        basis.push('practice_relevance');
        score += 2;
      }
    }

    if (basis.length > 0 && score >= MIN_SCORE) scored.push({ target: other, score, basis });
  }

  scored.sort((a, b) => (b.score - a.score) || (String(a.target.id) < String(b.target.id) ? -1 : 1));

  const out: KnowledgeRelationCandidate[] = [];
  for (const s of scored.slice(0, MAX_CANDIDATES)) {
    const targetId = String(s.target.id);
    // 已与 anchor 同集合时，整理价值下降 ⇒ 归为「相关回看」；否则视为「可整理进集合」的机会。
    const sharedCollection = collections.some(
      (c) => memberIds(c).includes(anchorId) && memberIds(c).includes(targetId),
    );
    const relation_kind: KnowledgeRelationKind =
      sharedCollection || anchorCollections.size === 0 ? 'related_for_review' : 'collection_opportunity';

    const why: string[] = [];
    if (s.basis.includes('same_source')) why.push('出自同一份来源');
    if (s.basis.includes('shared_terms')) why.push('讨论的术语有重合');
    if (s.basis.includes('shared_applicability')) why.push('适用情境相近');
    if (s.basis.includes('practice_relevance')) why.push('实践情境有关联');
    const basisText = why.length > 0 ? why.join('、') : '存在一定关联';

    out.push({
      candidate_id: knowledgeDeterministicUuid(
        ['kb-relation', anchorId, targetId, relation_kind, [...s.basis].sort().join('+')].join(':'),
      ),
      anchor_unit_id: anchorId,
      target_unit_id: targetId,
      relation_kind,
      basis: [...s.basis],
      explanation:
        `这条知识与当前知识${basisText}，建议一并查看、核对理解是否一致。` +
        '这只是基于现有记录的整理建议，并不代表两者之间已经确立某种关系。',
    });
  }
  return out;
}
