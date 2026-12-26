import { z } from 'zod';
import type { AnyObject } from './objects';
import {
  ProposalRecordSchema,
  transitionProposalRecord,
  type ProposalRecord,
} from './proposal-record';
import {
  KnowledgeUnitSchema,
  KnowledgeCollectionSchema,
  KnowledgePracticeSchema,
} from './objects';
import { createEvent, type LedgerEvent } from './events';
import { StorageError } from '../storage/errors';
import type { StorageErrorCode } from '../storage/errors';
import { sha256Text } from '../storage/receipt';
import { extractKnowledgePoints } from '../services/source-knowledge';

/* ══════════════════════════════════════════════════════════════
   M4 Step 4A · 知识枝条（K0→K1→K2→K3→K4）
   纯函数 builder + 队列内活体核验。不触碰存储。
   事件负载为 content-free：只记录 ID、类型和状态变化，
   不复制知识正文、原文摘录或实践结果（卡片 3.3）。
   ══════════════════════════════════════════════════════════════ */

/** 队列内按 id 读权威对象的读取器（零写入核验用）。 */
export type KnowledgeReader = (id: string) => unknown;

/** 确定性 UUID：sha256(seed) 前 32 hex 置 v4 位（与 syllabus 候选同法，保证同来源同位置同内容稳定身份）。 */
export function knowledgeDeterministicUuid(seed: string): string {
  const { createHash } = require('crypto') as typeof import('crypto');
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toLowerCase();
}

export const KNOWLEDGE_MODEL_USED = 'knowledge-extract-v1';

/* ────────────── 1. K1 预览与候选登记 ────────────── */

export const KnowledgeSourceLocationSchema = z.object({
  source_document_id: z.string().uuid(),
  line_number: z.number().int().positive().nullable().optional(),
  paragraph_index: z.number().int().nonnegative().nullable().optional(),
  char_position: z.number().int().nonnegative().nullable().optional(),
  excerpt: z.string().min(1).max(400),
  source_digest: z.string().min(8).max(128),
});

export const KnowledgeUnitCandidateSchema = z.object({
  candidate_id: z.string().min(1).max(200),
  content: z.string().min(1).max(4000),
  knowledge_kind: z.enum(['fact', 'concept', 'method', 'viewpoint', 'question', 'term']),
  source_document_ids: z.array(z.string().uuid()).min(1),
  source_locations: z.array(KnowledgeSourceLocationSchema).min(1),
});

export type KnowledgeUnitCandidate = z.infer<typeof KnowledgeUnitCandidateSchema>;

/** K1：用户从原文挑选并确认一条原子知识（不含「全部接受」）。 */
export const ProposeKnowledgeUnitInputSchema = z.object({
  source_document_id: z.string().uuid(),
  // 来源文档内容摘要（sha256 64hex）：K3 原文追溯要求 candidate 与 document 的 digest 一致。
  source_digest: z.string().min(8).max(128),
  content: z.string().min(1).max(4000),
  knowledge_kind: z.enum(['fact', 'concept', 'method', 'viewpoint', 'question', 'term']).default('method'),
  line_number: z.number().int().positive().nullable().optional(),
  paragraph_index: z.number().int().nonnegative().nullable().optional(),
  char_position: z.number().int().nonnegative().nullable().optional(),
  excerpt: z.string().min(1).max(400).optional(),
});

/** K2：创建知识集合。 */
export const CreateKnowledgeCollectionInputSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(4000).optional(),
  member_unit_ids: z.array(z.string().uuid()).max(0).optional(),
});

/** K2：把知识单元加入集合（幂等）。 */
export const AddKnowledgeUnitToCollectionInputSchema = z.object({
  collection_id: z.string().uuid(),
  knowledge_unit_id: z.string().uuid(),
});

/** K2：把知识单元移出集合。 */
export const RemoveKnowledgeUnitFromCollectionInputSchema = z.object({
  collection_id: z.string().uuid(),
  knowledge_unit_id: z.string().uuid(),
});

/** K4：记录知识实践证据。 */
export const RecordKnowledgePracticeInputSchema = z.object({
  knowledge_unit_id: z.string().uuid(),
  action_id: z.string().uuid(),
  reflection_id: z.string().uuid(),
  practice_result: z.string().min(1).max(4000),
  applicable_context: z.string().max(2000).optional(),
  practice_status: z.enum(['tried', 'contextually_effective', 'revised_by_evidence']),
});

/** 候选裁决（拒绝）。 */
export const DecideKnowledgeProposalInputSchema = z.object({
  proposal_id: z.string().uuid(),
  decision: z.enum(['rejected', 'deferred']),
  reason: z.string().max(2000).optional(),
});

/* ────────────── 2. 队列内活体核验 ────────────── */

function requireLive(
  reader: KnowledgeReader,
  id: string,
  expectedType: string,
  missingCode: StorageErrorCode,
  label: string,
): AnyObject {
  let raw: unknown;
  try {
    raw = reader(id);
  } catch {
    throw new StorageError(missingCode, `${label}不可用（${id}）`);
  }
  const obj = raw as AnyObject | null | undefined;
  if (!obj || typeof obj !== 'object') {
    throw new StorageError(missingCode, `${label}不存在或已失效（${id}）`);
  }
  const rec = obj as Record<string, unknown>;
  if (rec.type !== expectedType) {
    throw new StorageError('ERR_WEEKLY_REF_MISMATCH', `${label}类型不符（期望 ${expectedType}，实际 ${String(rec.type)}）`);
  }
  if (rec.status !== 'active') {
    throw new StorageError(missingCode, `${label}已失效（${id}）`);
  }
  return obj;
}

/**
 * K1/K3 出处活体核验：来源文档必须存在且 active。
 * 来源被擦除/失效后，候选不可确认（卡片 K7）。
 * 若提供 expectedDigest（候选登记时绑定的来源内容摘要），它必须与来源文档
 * **当前正文**的 SHA 一致——来源被改写后旧候选过期，拒绝确认。
 * P0-2：metadata.source_digest 只是登记时的辅助记录，绝不是可用来放行的第二判据；
 * 它若存在且与当前正文不一致，即判来源版本漂移（fail-closed），绝不放行旧摘要。
 */
export function assertKnowledgeSourceLive(
  reader: KnowledgeReader,
  sourceDocumentId: string,
  expectedDigest?: string | null,
): void {
  const doc = requireLive(reader, sourceDocumentId, 'document', 'ERR_KNOWLEDGE_SOURCE_UNAVAILABLE', '来源文档') as Record<string, unknown>;
  const meta = (doc.metadata && typeof doc.metadata === 'object') ? doc.metadata as Record<string, unknown> : {};
  const registered = typeof meta.source_digest === 'string' ? meta.source_digest : null;
  const current = sha256Text(String(doc.content ?? ''));
  if (registered && registered !== current) {
    throw new StorageError('ERR_KNOWLEDGE_SOURCE_UNAVAILABLE', '来源文档内容与其登记摘要不一致（来源版本漂移），该知识候选已过期，请重新提取');
  }
  if (expectedDigest && expectedDigest !== current) {
    throw new StorageError('ERR_KNOWLEDGE_SOURCE_UNAVAILABLE', '来源文档已变更，该知识候选已过期，请重新提取');
  }
}

/**
 * K1 登记内容与来源原文逐项核对（P0-2）：提交的正文、excerpt、行号、字符偏移、
 * 知识类型必须能与「用同一算法从当前原文重新提取的候选」之一完全匹配。
 * 防止「合法 digest + 伪造正文/位置」绕过。
 */
export function assertKnowledgeCandidateMatchesSource(
  reader: KnowledgeReader,
  sourceDocumentId: string,
  candidate: {
    content: string;
    excerpt: string;
    line_number: number;
    char_position: number;
    knowledge_kind: string;
  },
): void {
  const doc = requireLive(reader, sourceDocumentId, 'document', 'ERR_KNOWLEDGE_SOURCE_UNAVAILABLE', '来源文档') as Record<string, unknown>;
  const digest = sha256Text(String(doc.content ?? ''));
  const structure = (doc.structure ?? null) as never;
  const points = extractKnowledgePoints(
    String(doc.content ?? ''),
    digest,
    sourceDocumentId,
    typeof doc.filename === 'string' ? doc.filename : (typeof doc.title === 'string' ? doc.title : ''),
    structure,
    true,
  );
  const norm = (s: unknown) => String(s ?? '').trim();
  const matched = points.some((p) =>
    norm(p.content) === norm(candidate.content)
    && norm(p.excerpt) === norm(candidate.excerpt)
    && Number(p.lineNumber) === Number(candidate.line_number)
    && Number(p.charPosition) === Number(candidate.char_position)
    && norm(p.kind) === norm(candidate.knowledge_kind));
  if (!matched) {
    throw new StorageError('ERR_KNOWLEDGE_REF_MISMATCH', '知识候选与来源原文不符（正文/摘录/位置/类型任一不匹配），拒绝登记');
  }
}

/**
 * K2 集合成员活体核验（P0-3）：必须是 active 且已确认的 knowledge_unit。
 * 缺失、类型错误、已失效、未确认均拒绝，零写入。
 */
export function assertKnowledgeUnitLive(
  reader: KnowledgeReader,
  knowledgeUnitId: string,
): void {
  const unit = requireLive(reader, knowledgeUnitId, 'knowledge_unit', 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '知识单元') as Record<string, unknown>;
  if (unit.knowledge_status !== 'confirmed') {
    throw new StorageError('ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '只有已确认知识才能加入集合');
  }
}

/**
 * K4 实践证据活体核验（卡片：只接受 active 已确认知识 + done 行动 + 属于该行动的 active 复盘）。
 * 任一不满足即抛稳定码，调用方零写入。
 */
export function assertKnowledgePracticeProvenance(
  reader: KnowledgeReader,
  spec: { knowledgeUnitId: string; actionId: string; reflectionId: string },
): void {
  const unit = requireLive(reader, spec.knowledgeUnitId, 'knowledge_unit', 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '知识单元');
  const u = unit as Record<string, unknown>;
  if (u.knowledge_status !== 'confirmed') {
    throw new StorageError('ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '只有已确认知识才能记录实践证据');
  }
  const action = requireLive(reader, spec.actionId, 'action', 'ERR_KNOWLEDGE_ACTION_UNAVAILABLE', '行动');
  const a = action as Record<string, unknown>;
  if (a.action_status !== 'done') {
    throw new StorageError('ERR_KNOWLEDGE_PHASE_INVALID', '只有已完成的行动才能作为知识实践证据');
  }
  const reflection = requireLive(reader, spec.reflectionId, 'reflection', 'ERR_KNOWLEDGE_REFLECTION_UNAVAILABLE', '复盘');
  const r = reflection as Record<string, unknown>;
  if (r.action_ref_id !== spec.actionId) {
    throw new StorageError('ERR_KNOWLEDGE_REF_MISMATCH', '复盘不属于该行动，拒绝记录实践证据');
  }
}

/**
 * weekly/knowledge 通道门：只放行本片产生的知识候选 ProposalRecord。
 * 非 knowledge 候选一律拒绝，防止误改其他链路候选。
 */
export function assertKnowledgeProposalLive(
  record: ProposalRecord | null | undefined,
  reader: KnowledgeReader,
): ProposalRecord {
  if (!record) {
    throw new StorageError('ERR_NOT_FOUND', '知识候选不存在');
  }
  if (record.object_type !== 'knowledge_unit') {
    throw new StorageError('ERR_KNOWLEDGE_NOT_KNOWLEDGE', '该候选不是知识候选，拒绝在此通道裁决');
  }
  if (record.model_used !== KNOWLEDGE_MODEL_USED) {
    throw new StorageError('ERR_KNOWLEDGE_NOT_KNOWLEDGE', '该候选不是本知识链路产生的候选，拒绝在此通道裁决');
  }
  // P0-1：只有待决（pending）候选可被裁决。rejected/confirmed/deferred 候选
  // 不得换一个幂等键绕过首次回执再次确认或拒绝（状态机不可逆）。
  if (record.proposal_status !== 'pending') {
    throw new StorageError('ERR_PROPOSAL_INVALID_STATE', `该知识候选已处于 ${record.proposal_status} 状态，不可再次裁决`);
  }
  const proposed = record.proposed_object as Record<string, unknown> | undefined;
  const locs = (proposed?.source_locations ?? []) as Array<Record<string, unknown>>;
  const ids = Array.isArray(proposed?.source_document_ids) ? (proposed!.source_document_ids as unknown[]) : [];
  const firstId = ids.length > 0 ? ids[0] : undefined;
  const locId = locs.length > 0 ? locs[0].source_document_id : undefined;
  const srcId = typeof firstId === 'string' ? firstId : (typeof locId === 'string' ? locId : null);
  if (!srcId) {
    throw new StorageError('ERR_KNOWLEDGE_SOURCE_UNAVAILABLE', '知识候选缺少来源文档出处');
  }
  // K3：候选登记时绑定的来源摘要，确认时必须仍与来源文档当前内容一致。
  const expectedDigest = locs.length > 0 && typeof locs[0].source_digest === 'string' ? locs[0].source_digest : null;
  assertKnowledgeSourceLive(reader, srcId, expectedDigest);
  return record;
}

/* ────────────── 3. 写结果形状 ────────────── */

export interface KnowledgeDomainWrite {
  objects: AnyObject[];
  events: LedgerEvent[];
  record?: ProposalRecord;
}

/* ────────────── 4. K1：提议知识候选（只写 ProposalRecord） ────────────── */

export function buildProposeKnowledgeUnit(rawInput: unknown, now: Date = new Date()): KnowledgeDomainWrite {
  const input = ProposeKnowledgeUnitInputSchema.parse(rawInput);
  const at = now.toISOString();
  const sourceDocumentId = input.source_document_id;
  const excerpt = (input.excerpt ?? input.content).slice(0, 400);
  // K3 原文追溯：source_digest 必须是来源文档的内容摘要（sha256 64hex），与 document 一致，
  // 不能用按位置派生的伪摘要替代（否则无法核验 excerpt 确实来自该版本原文）。
  const sourceDigest = input.source_digest;
  // 候选身份确定性：同来源同位置同内容 → 同一候选（卡片 K1「稳定候选身份」）
  const candidateSeed = `${sourceDocumentId}:${input.line_number ?? 0}:${input.char_position ?? 0}:${input.content}`;
  const candidateId = knowledgeDeterministicUuid(candidateSeed);

  const proposedObject = {
    id: candidateId,
    type: 'knowledge_unit' as const,
    created_at: at,
    updated_at: at,
    source: 'ai-proposal' as const,
    status: 'active' as const,
    confidence: null,
    tags: ['knowledge-candidate'],
    content: input.content,
    knowledge_kind: input.knowledge_kind,
    source_document_ids: [sourceDocumentId],
    source_locations: [{
      source_document_id: sourceDocumentId,
      line_number: input.line_number ?? null,
      paragraph_index: input.paragraph_index ?? null,
      char_position: input.char_position ?? null,
      excerpt,
      source_digest: sourceDigest,
    }],
    knowledge_status: 'confirmed' as const,
    series_id: candidateId,
    version: 1,
    applicability: '',
    limitations: '',
    counter_evidence_ids: [] as string[],
  };

  const record: ProposalRecord = ProposalRecordSchema.parse({
    id: candidateId,
    type: 'proposal_record',
    schema_version: 'gp-proposal-record-v1',
    record_domain: 'workspace_candidate',
    object_type: 'knowledge_unit',
    proposed_object: proposedObject,
    rationale: '用户从原文定位并挑选的原子知识',
    impact: 'low',
    proposal_status: 'pending',
    triggered_by: sourceDocumentId,
    model_used: KNOWLEDGE_MODEL_USED,
    created_at: at,
    updated_at: at,
  });

  // 事件只记录 ID/类型/状态（content-free），不复制正文与摘录；
  // proposed 负载形状固定为 { proposal }，内嵌候选的元数据摘要（无 content/excerpt）。
  const event = createEvent('proposed', candidateId, 'knowledge_unit', 'user', 'user', {
    proposal: {
      id: candidateId,
      object_type: 'knowledge_unit',
      proposal_status: 'pending',
      model_used: KNOWLEDGE_MODEL_USED,
      knowledge_kind: input.knowledge_kind,
      source_document_ids: [sourceDocumentId],
      source_location_count: 1,
    },
  }, candidateId);

  return { objects: [], events: [event], record };
}

/* ────────────── 5. K1→K3：确认知识（单事务：候选 confirmed + knowledge_unit 写入 + 事件） ────────────── */

export const ConfirmKnowledgeInputSchema = z.object({
  proposal_id: z.string().uuid(),
});

export interface KnowledgeConfirmResult extends KnowledgeDomainWrite {
  promoted: { type: 'knowledge_unit'; id: string };
}

export function buildConfirmKnowledgeUnit(
  existingRecord: ProposalRecord | null | undefined,
  reader: KnowledgeReader,
  rawInput: unknown,
  now: Date = new Date(),
): KnowledgeConfirmResult {
  // 解析即校验：proposal_id 必须是合法 UUID（结果不用，候选以 existingRecord 为准）
  ConfirmKnowledgeInputSchema.parse(rawInput);
  const at = now.toISOString();
  const record = assertKnowledgeProposalLive(existingRecord, reader);

  // P0-1：状态机统一走 transitionProposalRecord（只允许 pending→confirmed）。
  // rejected/confirmed/deferred 候选再确认会在同一队列内抛 ERR_PROPOSAL_INVALID_STATE，零写入。
  const confirmed = transitionProposalRecord(record, 'confirmed', at);
  const unit = KnowledgeUnitSchema.parse({
    ...record.proposed_object,
    confirmed_at: at,
    updated_at: at,
  });

  // confirmed 负载形状固定为 { proposal_id, object }；object 只带元数据（无 content/excerpt）
  const event = createEvent('confirmed', unit.id, 'knowledge_unit', 'user', 'user', {
    proposal_id: record.id,
    object: {
      id: unit.id,
      type: 'knowledge_unit',
      knowledge_kind: (unit as Record<string, unknown>).knowledge_kind,
      knowledge_status: (unit as Record<string, unknown>).knowledge_status,
      version: (unit as Record<string, unknown>).version,
      series_id: (unit as Record<string, unknown>).series_id,
      source_document_ids: (unit as Record<string, unknown>).source_document_ids,
    },
  }, record.id);

  return {
    objects: [unit],
    events: [event],
    record: confirmed,
    promoted: { type: 'knowledge_unit', id: unit.id },
  };
}

/* ────────────── 6. K1：拒绝/暂缓知识候选 ────────────── */

export function buildDecideKnowledgeProposal(
  existingRecord: ProposalRecord | null | undefined,
  reader: KnowledgeReader,
  rawInput: unknown,
  now: Date = new Date(),
): KnowledgeDomainWrite {
  const input = DecideKnowledgeProposalInputSchema.parse(rawInput);
  const at = now.toISOString();
  const record = assertKnowledgeProposalLive(existingRecord, reader);

  // P0-1：状态机统一走 transitionProposalRecord（只允许 pending→rejected/deferred）。
  // confirmed/rejected 候选再裁决会在同一队列内抛 ERR_PROPOSAL_INVALID_STATE，零写入。
  // reason 只进事件负载（ProposalRecord 无 reason 字段；deferred 用 defer_reason）。
  const decided = transitionProposalRecord(record, input.decision, at, input.decision === 'deferred'
    ? { defer_reason: input.reason ?? '用户暂缓该知识候选' }
    : {});

  const event = createEvent(
    input.decision === 'rejected' ? 'rejected' : 'deferred',
    record.id,
    'knowledge_unit',
    'user',
    'user',
    {
      proposal_id: record.id,
      reason: input.reason ?? (input.decision === 'rejected' ? '用户不采纳该知识候选' : '用户暂缓该知识候选'),
    },
    record.id,
  );

  return { objects: [], events: [event], record: decided };
}

/* ────────────── 7. K2：知识集合 ────────────── */

export function buildCreateKnowledgeCollection(rawInput: unknown, now: Date = new Date()): KnowledgeDomainWrite {
  const input = CreateKnowledgeCollectionInputSchema.parse(rawInput);
  const at = now.toISOString();
  const id = knowledgeDeterministicUuid(`collection:${input.title}:${at}`);
  const collection = KnowledgeCollectionSchema.parse({
    id,
    type: 'knowledge_collection',
    created_at: at,
    updated_at: at,
    source: 'user',
    status: 'active',
    confidence: null,
    tags: ['knowledge-collection'],
    title: input.title,
    description: input.description ?? '',
    // P0-3：创建集合只允许空集合。成员必须经 AddKnowledgeUnitToCollection 在
    // 队列内做活体核验（active + confirmed knowledge_unit）后加入，防止把
    // 随机 UUID / 已擦除 unit / 非 knowledge_unit 对象直接写进 member_unit_ids。
    member_unit_ids: [],
    collection_status: 'active',
  });
  // 事件只记录 ID/类型/状态（卡片 3.3）；member_count 可由 member_unit_ids 推导，不入事件负载
  const event = createEvent('created', id, 'knowledge_collection', 'user', 'user', {});
  return { objects: [collection], events: [event] };
}

export function buildAddKnowledgeUnitToCollection(
  existingCollection: AnyObject | null | undefined,
  rawInput: unknown,
  now: Date = new Date(),
): KnowledgeDomainWrite {
  const input = AddKnowledgeUnitToCollectionInputSchema.parse(rawInput);
  const at = now.toISOString();
  if (!existingCollection || (existingCollection as Record<string, unknown>).type !== 'knowledge_collection') {
    throw new StorageError('ERR_NOT_FOUND', '知识集合不存在');
  }
  const col = existingCollection as Record<string, unknown>;
  if (col.status !== 'active') {
    throw new StorageError('ERR_KNOWLEDGE_COLLECTION_UNAVAILABLE', '知识集合已失效');
  }
  const members = Array.isArray(col.member_unit_ids) ? (col.member_unit_ids as string[]) : [];
  if (members.includes(input.knowledge_unit_id)) {
    // 幂等：重复加入不产生第二个成员，也不追加事件
    return { objects: [], events: [] };
  }
  const updated = KnowledgeCollectionSchema.parse({
    ...col,
    member_unit_ids: [...members, input.knowledge_unit_id],
    updated_at: at,
  });
  const event = createEvent('updated', input.collection_id, 'knowledge_collection', 'user', 'user', {
    added_knowledge_unit_id: input.knowledge_unit_id,
  });
  return { objects: [updated], events: [event] };
}

export function buildRemoveKnowledgeUnitFromCollection(
  existingCollection: AnyObject | null | undefined,
  rawInput: unknown,
  now: Date = new Date(),
): KnowledgeDomainWrite {
  const input = RemoveKnowledgeUnitFromCollectionInputSchema.parse(rawInput);
  const at = now.toISOString();
  if (!existingCollection || (existingCollection as Record<string, unknown>).type !== 'knowledge_collection') {
    throw new StorageError('ERR_NOT_FOUND', '知识集合不存在');
  }
  const col = existingCollection as Record<string, unknown>;
  const members = Array.isArray(col.member_unit_ids) ? (col.member_unit_ids as string[]) : [];
  if (!members.includes(input.knowledge_unit_id)) {
    return { objects: [], events: [] };
  }
  const updated = KnowledgeCollectionSchema.parse({
    ...col,
    member_unit_ids: members.filter((m) => m !== input.knowledge_unit_id),
    updated_at: at,
  });
  const event = createEvent('updated', input.collection_id, 'knowledge_collection', 'user', 'user', {
    removed_knowledge_unit_id: input.knowledge_unit_id,
  });
  return { objects: [updated], events: [event] };
}

/* ────────────── 8. K4：知识实践证据 ────────────── */

export function buildRecordKnowledgePractice(rawInput: unknown, now: Date = new Date()): KnowledgeDomainWrite {
  const input = RecordKnowledgePracticeInputSchema.parse(rawInput);
  const at = now.toISOString();
  const id = knowledgeDeterministicUuid(`practice:${input.knowledge_unit_id}:${input.action_id}:${input.reflection_id}`);
  const practice = KnowledgePracticeSchema.parse({
    id,
    type: 'knowledge_practice',
    created_at: at,
    updated_at: at,
    source: 'user',
    status: 'active',
    confidence: null,
    tags: ['knowledge-practice'],
    knowledge_unit_id: input.knowledge_unit_id,
    action_id: input.action_id,
    reflection_id: input.reflection_id,
    practice_result: input.practice_result,
    applicable_context: input.applicable_context ?? '',
    practice_status: input.practice_status,
    confirmed_at: at,
  });
  // 事件不复制 practice_result（content-free），只记录 ID/类型/状态
  const event = createEvent('created', id, 'knowledge_practice', 'user', 'user', {
    knowledge_unit_id: input.knowledge_unit_id,
    action_id: input.action_id,
    practice_status: input.practice_status,
  });
  return { objects: [practice], events: [event] };
}

/* ────────────── 9. B1：反证登记（关系候选确认后的真实落点之一） ────────────── */

export const AddKnowledgeCounterEvidenceInputSchema = z
  .object({
    anchor_unit_id: z.string().uuid(),
    target_unit_id: z.string().uuid(),
  })
  .strict();

/**
 * 把 target 登记为 anchor 的反证（counter_evidence_ids 幂等追加）。
 * 两个单元都必须是 active + confirmed 的 knowledge_unit（由调用方在单写队列内活体读取传入）；
 * 禁止自指；重复登记幂等（不追加、不产生事件）。
 * 事件 content-free：只记录两个 ID 与操作类型，不复制知识正文（卡片 3.3 / B1）。
 */
export function buildAddKnowledgeCounterEvidence(
  existingAnchor: AnyObject | null | undefined,
  existingTarget: AnyObject | null | undefined,
  rawInput: unknown,
  now: Date = new Date(),
): KnowledgeDomainWrite {
  const input = AddKnowledgeCounterEvidenceInputSchema.parse(rawInput);
  const at = now.toISOString();
  const anchor = existingAnchor as Record<string, unknown> | null | undefined;
  const target = existingTarget as Record<string, unknown> | null | undefined;

  if (!anchor || anchor.type !== 'knowledge_unit') {
    throw new StorageError('ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '反证锚点知识不存在');
  }
  if (anchor.status !== 'active' || anchor.knowledge_status !== 'confirmed') {
    throw new StorageError('ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '反证锚点知识未确认或已失效');
  }
  if (!target || target.type !== 'knowledge_unit') {
    throw new StorageError('ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '反证知识不存在');
  }
  if (target.status !== 'active' || target.knowledge_status !== 'confirmed') {
    throw new StorageError('ERR_KNOWLEDGE_UNIT_UNAVAILABLE', '反证知识未确认或已失效');
  }
  if (input.anchor_unit_id === input.target_unit_id) {
    throw new StorageError('ERR_KNOWLEDGE_REF_MISMATCH', '反证不能指向知识自身');
  }

  const existing = Array.isArray(anchor.counter_evidence_ids)
    ? (anchor.counter_evidence_ids as string[])
    : [];
  if (existing.includes(input.target_unit_id)) {
    // 幂等：重复登记不追加、不产生事件
    return { objects: [], events: [] };
  }

  const updated = KnowledgeUnitSchema.parse({
    ...anchor,
    counter_evidence_ids: [...existing, input.target_unit_id],
    updated_at: at,
  });
  const event = createEvent('updated', input.anchor_unit_id, 'knowledge_unit', 'user', 'user', {
    changed_fields: ['counter_evidence_ids'],
    counter_evidence_target_id: input.target_unit_id,
  });
  return { objects: [updated], events: [event] };
}
