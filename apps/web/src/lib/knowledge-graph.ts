/**
 * knowledge-graph — T5 知识地图的只读关系图。
 *
 * 图上的每条线都必须能指回档案里的真实字段，不靠词面相似度猜关系：
 *   ① document → knowledge_unit        （unit.source_document_ids / source_locations）
 *   ② knowledge_unit ↔ knowledge_unit  （同一 knowledge_collection 的成员）
 *   ③ knowledge_unit ↔ knowledge_unit  （共享同一份来源资料）
 *   ④ knowledge_unit → question        （question.answer_ref_ids 里挂了这条知识）
 *   ⑤ knowledge_unit → knowledge_practice （practice.knowledge_unit_id）
 *   ⑥ knowledge_practice → action / reflection （practice.action_id / practice.reflection_id）
 *   ⑦ reflection → action              （reflection.action_ref_id）
 *   ⑧ model（个人认识） → 依据/反证     （model.supporting_evidence_ids / counter_evidence_ids）
 *
 * 已擦除或找不到的对象一律不画：宁可少一条线，也不留一条指不回出处的关系。
 */

type Rec = Record<string, unknown>;

export type KnowledgeLayer =
  | 'document'
  | 'knowledge'
  | 'question'
  | 'practice'
  | 'action'
  | 'reflection'
  | 'understanding';

export type KnowledgeRelation =
  | 'source'
  | 'collection'
  | 'shared_source'
  | 'question_ref'
  | 'practice_evidence'
  | 'practice_action'
  | 'practice_reflection'
  | 'reflection_action'
  | 'understanding_evidence';

export interface KnowledgeSourceView {
  documentId: string;
  title: string;
  excerpt: string;
  charPosition: number | null;
  lineNumber: number | null;
}

export interface KnowledgeGraphNode {
  id: string;
  layer: KnowledgeLayer;
  /** 知识节点用 knowledge_kind；其它层用自身状态标签。 */
  kind: string;
  label: string;
  status: string;
  at: string | null;
  version: number;
  collectionIds: string[];
  documentIds: string[];
  practiceCount: number;
  /** 详情里展示的正文（截断，不整段塞进图）。 */
  excerpt: string;
  sources: KnowledgeSourceView[];
}

export interface KnowledgeGraphEdge {
  id: string;
  source: string;
  target: string;
  relation: KnowledgeRelation;
  label: string;
}

export interface KnowledgeGraph {
  nodes: KnowledgeGraphNode[];
  edges: KnowledgeGraphEdge[];
  collections: Array<{ id: string; title: string; memberCount: number }>;
  kinds: Array<{ kind: string; count: number }>;
  layers: Array<{ layer: KnowledgeLayer; count: number }>;
  timeline: Array<{ id: string; label: string; layer: KnowledgeLayer; at: string }>;
}

export const KNOWLEDGE_KIND_LABEL: Record<string, string> = {
  fact: '事实',
  concept: '概念',
  method: '方法',
  viewpoint: '观点',
  question: '问题',
  term: '术语',
};

export const KNOWLEDGE_STATUS_LABEL: Record<string, string> = {
  confirmed: '已确认',
  proposed: '待确认',
  rejected: '已拒绝',
  superseded: '已被取代',
  active: '有效',
  expired: '已过期',
  tried: '试过',
  contextually_effective: '情境有效',
  revised_by_evidence: '被证据修正',
  hypothesis: '待验证',
  accepted: '已确认',
  challenged: '有反证',
  open: '开放',
  exploring: '探索中',
  resolved: '已解决',
};

export const KNOWLEDGE_LAYER_LABEL: Record<KnowledgeLayer, string> = {
  document: '资料来源',
  knowledge: '知识单元',
  question: '问题',
  practice: '实践记录',
  action: '行动',
  reflection: '复盘',
  understanding: '个人认识',
};

export const KNOWLEDGE_RELATION_LABEL: Record<KnowledgeRelation, string> = {
  source: '出自这份资料',
  collection: '同一分组',
  shared_source: '同一来源资料',
  question_ref: '被这个问题引用',
  practice_evidence: '用于这次实践',
  practice_action: '实践的是一次行动',
  practice_reflection: '留下这份复盘',
  reflection_action: '复盘的这次行动',
  understanding_evidence: '认识取自这里',
};

const MAX_LABEL = 28;

function asStr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function asNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
function asStrArr(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}
function clip(text: string, max = MAX_LABEL): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}
function atOf(obj: Rec): string | null {
  const raw = asStr(obj.confirmed_at) || asStr(obj.created_at) || asStr(obj.updated_at);
  return raw && !Number.isNaN(Date.parse(raw)) ? raw : null;
}
/** 擦除/删除的对象不进图：它们的正文与关系都已经被收回了。 */
function isLive(obj: Rec): boolean {
  const status = asStr(obj.status).toLowerCase();
  if (status === 'erased' || status === 'deleted' || status === 'tombstone') return false;
  if (obj.erased === true || obj.tombstoned === true) return false;
  return true;
}

function sourcesOf(unit: Rec, documentTitle: Map<string, string>): KnowledgeSourceView[] {
  const locations = Array.isArray(unit.source_locations) ? (unit.source_locations as Rec[]) : [];
  const out: KnowledgeSourceView[] = [];
  for (const location of locations) {
    const documentId = asStr(location?.source_document_id);
    if (!documentId) continue;
    const charPosition = location?.char_position;
    const lineNumber = location?.line_number;
    out.push({
      documentId,
      title: documentTitle.get(documentId) ?? '来源资料',
      excerpt: asStr(location?.excerpt),
      charPosition: typeof charPosition === 'number' ? charPosition : null,
      lineNumber: typeof lineNumber === 'number' ? lineNumber : null,
    });
  }
  if (out.length === 0) {
    for (const documentId of asStrArr(unit.source_document_ids)) {
      out.push({ documentId, title: documentTitle.get(documentId) ?? '来源资料', excerpt: '', charPosition: null, lineNumber: null });
    }
  }
  return out;
}

export function buildKnowledgeGraph(input: {
  units: Rec[];
  collections: Rec[];
  documents: Rec[];
  practices: Rec[];
  questions?: Rec[];
  actions?: Rec[];
  reflections?: Rec[];
  models?: Rec[];
}): KnowledgeGraph {
  const liveUnits = input.units.filter(isLive);
  const liveDocuments = input.documents.filter(isLive);
  const livePractices = input.practices.filter(isLive);
  const liveQuestions = (input.questions ?? []).filter(isLive);
  const liveActions = (input.actions ?? []).filter(isLive);
  const liveReflections = (input.reflections ?? []).filter(isLive);
  const liveModels = (input.models ?? []).filter(isLive);

  const documentTitle = new Map<string, string>();
  for (const document of liveDocuments) {
    const id = asStr(document.id);
    if (id) documentTitle.set(id, asStr(document.title) || asStr(document.filename) || '来源资料');
  }

  const practicesByUnit = new Map<string, number>();
  for (const practice of livePractices) {
    const unitId = asStr(practice.knowledge_unit_id);
    if (!unitId) continue;
    practicesByUnit.set(unitId, (practicesByUnit.get(unitId) ?? 0) + 1);
  }

  const collectionTitle = new Map<string, string>();
  const collectionIdsByUnit = new Map<string, string[]>();
  for (const collection of input.collections.filter(isLive)) {
    const id = asStr(collection.id);
    if (!id) continue;
    collectionTitle.set(id, asStr(collection.title) || '未命名分组');
    for (const unitId of asStrArr(collection.member_unit_ids)) {
      const list = collectionIdsByUnit.get(unitId) ?? [];
      list.push(id);
      collectionIdsByUnit.set(unitId, list);
    }
  }

  const nodes: KnowledgeGraphNode[] = [];
  const nodeById = new Map<string, KnowledgeGraphNode>();
  const push = (node: KnowledgeGraphNode) => {
    if (nodeById.has(node.id)) return;
    nodeById.set(node.id, node);
    nodes.push(node);
  };

  // 资料来源
  for (const document of liveDocuments) {
    const id = asStr(document.id);
    if (!id) continue;
    push({
      id,
      layer: 'document',
      kind: 'document',
      label: clip(asStr(document.title) || asStr(document.filename) || '来源资料'),
      status: 'active',
      at: atOf(document),
      version: asNum(document.version) || 1,
      collectionIds: [],
      documentIds: [],
      practiceCount: 0,
      excerpt: clip(asStr(document.content), 160),
      sources: [],
    });
  }

  // 知识单元
  for (const unit of liveUnits) {
    const id = asStr(unit.id);
    if (!id) continue;
    push({
      id,
      layer: 'knowledge',
      kind: asStr(unit.knowledge_kind) || 'concept',
      label: clip(asStr(unit.content)) || '（没有正文的知识）',
      status: asStr(unit.knowledge_status) || 'confirmed',
      at: atOf(unit),
      version: asNum(unit.version) || 1,
      collectionIds: collectionIdsByUnit.get(id) ?? [],
      documentIds: asStrArr(unit.source_document_ids),
      practiceCount: practicesByUnit.get(id) ?? 0,
      excerpt: asStr(unit.content),
      sources: sourcesOf(unit, documentTitle),
    });
  }

  // 问题
  for (const question of liveQuestions) {
    const id = asStr(question.id);
    if (!id) continue;
    push({
      id,
      layer: 'question',
      kind: asStr(question.question_kind) || 'unknown',
      label: clip(asStr(question.content)) || '（没有正文的问题）',
      status: asStr(question.question_status) || 'open',
      at: atOf(question),
      version: asNum(question.version) || 1,
      collectionIds: [],
      documentIds: [],
      practiceCount: 0,
      excerpt: asStr(question.content),
      sources: [],
    });
  }

  // 实践记录
  for (const practice of livePractices) {
    const id = asStr(practice.id);
    if (!id) continue;
    push({
      id,
      layer: 'practice',
      kind: 'practice',
      label: clip(asStr(practice.practice_result)) || '一次实践',
      status: asStr(practice.practice_status) || 'tried',
      at: atOf(practice),
      version: 1,
      collectionIds: [],
      documentIds: [],
      practiceCount: 0,
      excerpt: asStr(practice.practice_result),
      sources: [],
    });
  }

  // 行动 / 复盘
  for (const action of liveActions) {
    const id = asStr(action.id);
    if (!id) continue;
    push({
      id,
      layer: 'action',
      kind: 'action',
      label: clip(asStr(action.title)) || '一次行动',
      status: asStr(action.action_status) || 'active',
      at: atOf(action),
      version: asNum(action.version) || 1,
      collectionIds: [],
      documentIds: [],
      practiceCount: 0,
      excerpt: asStr(action.description),
      sources: [],
    });
  }
  for (const reflection of liveReflections) {
    const id = asStr(reflection.id);
    if (!id) continue;
    push({
      id,
      layer: 'reflection',
      kind: asStr(reflection.reflection_kind) || 'full-reflection',
      label: clip(asStr(reflection.content)) || '一次复盘',
      status: 'active',
      at: atOf(reflection),
      version: asNum(reflection.version) || 1,
      collectionIds: [],
      documentIds: [],
      practiceCount: 0,
      excerpt: asStr(reflection.content),
      sources: [],
    });
  }

  // 个人认识
  for (const model of liveModels) {
    const id = asStr(model.id);
    if (!id) continue;
    const dimension = asStr(model.dimension);
    push({
      id,
      layer: 'understanding',
      kind: dimension || 'model',
      label: clip(dimension ? `${dimension}：${asStr(model.content)}` : asStr(model.content)) || '一条个人认识',
      status: asStr(model.model_status) || 'hypothesis',
      at: atOf(model),
      version: asNum(model.version) || 1,
      collectionIds: [],
      documentIds: [],
      practiceCount: 0,
      excerpt: asStr(model.content),
      sources: [],
    });
  }

  const edges: KnowledgeGraphEdge[] = [];
  const seen = new Set<string>();
  const addEdge = (source: string, target: string, relation: KnowledgeRelation, label: string) => {
    if (source === target) return;
    if (!nodeById.has(source) || !nodeById.has(target)) return;
    const key = [source, target].sort().join('|') + '|' + relation;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ id: key, source, target, relation, label });
  };

  // ① 资料 → 知识单元
  for (const unit of liveUnits) {
    const unitId = asStr(unit.id);
    if (!unitId) continue;
    for (const documentId of asStrArr(unit.source_document_ids)) {
      addEdge(documentId, unitId, 'source', documentTitle.get(documentId) ?? '来源资料');
    }
  }

  // ② 同组（成对，最多 12 条成员） ③ 同源（成对，最多 8 条成员）
  for (const collection of input.collections.filter(isLive)) {
    const members = asStrArr(collection.member_unit_ids).filter((id) => nodeById.has(id)).slice(0, 12);
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        addEdge(members[i], members[j], 'collection', asStr(collection.title) || '同一分组');
      }
    }
  }
  const unitsByDocument = new Map<string, string[]>();
  for (const unit of liveUnits) {
    const unitId = asStr(unit.id);
    if (!unitId || !nodeById.has(unitId)) continue;
    for (const documentId of asStrArr(unit.source_document_ids)) {
      const list = unitsByDocument.get(documentId) ?? [];
      list.push(unitId);
      unitsByDocument.set(documentId, list);
    }
  }
  for (const [documentId, unitIds] of unitsByDocument) {
    const group = unitIds.slice(0, 8);
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        addEdge(group[i], group[j], 'shared_source', documentTitle.get(documentId) ?? '同一来源资料');
      }
    }
  }

  // ④ 知识单元 → 问题
  for (const question of liveQuestions) {
    const questionId = asStr(question.id);
    if (!questionId) continue;
    for (const refId of asStrArr(question.answer_ref_ids)) {
      if (!nodeById.has(refId)) continue;
      addEdge(refId, questionId, 'question_ref', clip(asStr(question.content), 20) || '这条问题');
    }
  }

  // ⑤⑥ 知识单元 → 实践 → 行动 / 复盘
  for (const practice of livePractices) {
    const practiceId = asStr(practice.id);
    if (!practiceId) continue;
    const unitId = asStr(practice.knowledge_unit_id);
    if (unitId) addEdge(unitId, practiceId, 'practice_evidence', clip(asStr(practice.practice_result), 20) || '这次实践');
    const actionId = asStr(practice.action_id);
    if (actionId) addEdge(practiceId, actionId, 'practice_action', '这次实践对应的行动');
    const reflectionId = asStr(practice.reflection_id);
    if (reflectionId) addEdge(practiceId, reflectionId, 'practice_reflection', '这次实践留下的复盘');
  }

  // ⑦ 复盘 → 行动
  for (const reflection of liveReflections) {
    const reflectionId = asStr(reflection.id);
    const actionRef = asStr(reflection.action_ref_id);
    if (reflectionId && actionRef) addEdge(reflectionId, actionRef, 'reflection_action', '复盘的是这次行动');
  }

  // ⑧ 个人认识 → 依据/反证
  for (const model of liveModels) {
    const modelId = asStr(model.id);
    if (!modelId) continue;
    for (const evidenceId of asStrArr(model.supporting_evidence_ids)) {
      addEdge(modelId, evidenceId, 'understanding_evidence', '这条认识取自这里');
    }
    for (const counterId of asStrArr(model.counter_evidence_ids)) {
      addEdge(modelId, counterId, 'understanding_evidence', '反证记录在这里');
    }
  }

  const knowledgeNodes = nodes.filter((node) => node.layer === 'knowledge');
  const kindCount = new Map<string, number>();
  for (const node of knowledgeNodes) kindCount.set(node.kind, (kindCount.get(node.kind) ?? 0) + 1);
  const layerCount = new Map<KnowledgeLayer, number>();
  for (const node of nodes) layerCount.set(node.layer, (layerCount.get(node.layer) ?? 0) + 1);

  const timeline = nodes
    .filter((node): node is KnowledgeGraphNode & { at: string } => typeof node.at === 'string')
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.label < b.label ? -1 : 1))
    .map((node) => ({ id: node.id, label: node.label, layer: node.layer, at: node.at }));

  return {
    nodes,
    edges,
    collections: input.collections
      .filter(isLive)
      .map((collection) => ({
        id: asStr(collection.id),
        title: asStr(collection.title) || '未命名分组',
        memberCount: asStrArr(collection.member_unit_ids).length,
      }))
      .filter((collection) => collection.id),
    kinds: Array.from(kindCount.entries())
      .map(([kind, count]) => ({ kind, count }))
      .sort((a, b) => b.count - a.count || (a.kind < b.kind ? -1 : 1)),
    layers: (Object.keys(KNOWLEDGE_LAYER_LABEL) as KnowledgeLayer[])
      .map((layer) => ({ layer, count: layerCount.get(layer) ?? 0 }))
      .filter((entry) => entry.count > 0),
    timeline,
  };
}

/** 环形布局：不引入图形库，也不假装做力导向；同一份数据每次画在同一个位置。 */
export function layoutKnowledgeGraph(nodes: KnowledgeGraphNode[], width: number, height: number) {
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.max(80, Math.min(width, height) / 2 - 56);
  return nodes.map((node, index) => {
    const angle = (Math.PI * 2 * index) / Math.max(1, nodes.length) - Math.PI / 2;
    return {
      ...node,
      x: cx + radius * Math.cos(angle),
      y: cy + radius * Math.sin(angle),
    };
  });
}

/** 在原文里给摘录定位：先按字符位置切，退化为按摘录首段找，都找不到就从开头给一屏。 */
export function excerptWindow(content: string, source: KnowledgeSourceView, limit = 400): string {
  const text = content || '';
  if (!text) return '';
  const excerpt = source.excerpt.replace(/\s+/g, ' ').trim();
  let start = typeof source.charPosition === 'number' ? Math.max(0, source.charPosition - 60) : -1;
  if (start < 0 && excerpt) {
    const flat = text.replace(/\s+/g, ' ');
    const hit = flat.indexOf(excerpt.slice(0, Math.min(24, excerpt.length)));
    if (hit >= 0) start = Math.max(0, hit - 60);
  }
  if (start < 0) start = 0;
  return text.slice(start, start + limit);
}