'use strict';

/**
 * M6A A2 closeout P0-1 · 活体知识投影编译器（非持久化）。
 *
 * 职责：Broker 在三重 CAS 通过后，按实际送达 ID（锚点优先、去重、有序）从
 * 权威存储**现读现编**一份 AgentKnowledgeProjection——把所选知识的正文、
 * 适用边界与必要出处摘要带进本次运行（正文级 commitment 绑定）。
 *
 * 硬边界（M5 交接 + A2 closeout 卡 + final closeout P0-1）：
 * - 只读 knowledge_unit / knowledge_practice 的允许字段；knowledge_collection
 *   是容器（无正文），不产生投影条目，因此**不在 projected_ids 内、不可被候选引用**；
 * - blocked（失效/错型/超预算）对象同样不进 projected_ids，绝不可作为候选来源；
 * - 禁止 document / ICS / Evidence Vault 原文、其他行动/复盘与个人模型正文
 *   进入投影（本编译器只触碰上述两类对象的白名单字段）；
 * - 不静默截断：单对象超预算或总预算放不下 → 该对象进 blocked（理由码落盘审计）；
 * - projection_commitment 覆盖 entries 全部正文——对象 ID 不变但正文被改，
 *   commitment 必变，旧投影/旧 CAS 随之失效；
 * - 投影是运行期内存物：不写 kernel、不落盘，运行结束即弃。
 */

const crypto = require('crypto');

const KERNEL = require('../../vendor/kernel-main.cjs');

const PROJECTION_VERSION = KERNEL.AGENT_PROJECTION_VERSION;
const DEFAULT_BUDGET_BYTES = KERNEL.AGENT_PROJECTION_MAX_BYTES;
const DEFAULT_OBJECT_BUDGET_BYTES = KERNEL.AGENT_PROJECTION_OBJECT_MAX_BYTES;
const PROVENANCE_SUMMARY_MAX_CHARS = 4000;

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function isActiveObject(obj) {
  return !!obj && typeof obj === 'object' && obj.status === 'active';
}

/** 有界出处摘要：excerpt（≤400/条）+ digest 指纹；超长整体放弃该对象（不截断）。 */
function buildUnitProvenance(unit) {
  const locations = Array.isArray(unit.source_locations) ? unit.source_locations : [];
  const parts = locations.map((loc) => {
    const digest = typeof loc.source_digest === 'string' ? loc.source_digest.slice(0, 12) : '';
    const line = Number.isInteger(loc.line_number) ? `L${loc.line_number}` : '—';
    return `${String(loc.excerpt || '')}（${digest}·${line}）`;
  });
  const summary = parts.join('；') || '（无原文定位）';
  if (Buffer.byteLength(summary, 'utf8') > PROVENANCE_SUMMARY_MAX_CHARS) {
    return null; // 超界 → 调用方把该对象判 blocked，绝不静默截断。
  }
  return summary;
}

function buildEntryForObject(obj) {
  if (obj.type === 'knowledge_unit') {
    return {
      object_id: obj.id,
      object_type: 'knowledge_unit',
      content: String(obj.content || ''),
      knowledge_kind: obj.knowledge_kind,
      applicability: String(obj.applicability || ''),
      limitations: String(obj.limitations || ''),
      provenance_summary: buildUnitProvenance(obj) ?? '',
      source_document_ids: Array.isArray(obj.source_document_ids) ? obj.source_document_ids.map(String) : [],
    };
  }
  if (obj.type === 'knowledge_practice') {
    return {
      object_id: obj.id,
      object_type: 'knowledge_practice',
      content: String(obj.practice_result || ''),
      knowledge_kind: undefined,
      applicability: String(obj.applicable_context || ''),
      limitations: '',
      provenance_summary: `knowledge_unit=${obj.knowledge_unit_id}; action=${obj.action_id}; reflection=${obj.reflection_id}`,
      source_document_ids: [],
    };
  }
  return null; // knowledge_collection 等容器：授权范围内，但无正文条目。
}

/**
 * 编译活体知识投影。
 * @returns {{ projection: object, byteCount: number, commitment: string, blockedCount: number }}
 */
function buildKnowledgeProjection({
  store,
  purpose,
  preview,
  deliveredIds,
  budgetBytes = DEFAULT_BUDGET_BYTES,
  objectBudgetBytes = DEFAULT_OBJECT_BUDGET_BYTES,
}) {
  if (!store || typeof store.getObject !== 'function') {
    throw codeError('ERR_PAYLOAD', 'knowledge projection requires a storage with getObject');
  }
  const entries = [];
  const blocked = [];
  let entriesBytes = 0;

  for (const id of deliveredIds) {
    const obj = store.getObject(id) ?? null;
    if (!isActiveObject(obj)) {
      blocked.push({ object_id: id, reason_code: 'source_not_active' });
      continue;
    }
    if (obj.type === 'knowledge_collection') {
      continue; // 容器对象：授权范围内，无正文条目。
    }
    const entry = buildEntryForObject(obj);
    if (!entry || !entry.content) {
      blocked.push({ object_id: id, reason_code: 'unsupported_object_type' });
      continue;
    }
    if (entry.provenance_summary === '' && obj.type === 'knowledge_unit') {
      // 出处摘要超界（buildUnitProvenance 返回 null 被置空）→ 整对象落选，不截断。
      blocked.push({ object_id: id, reason_code: 'provenance_over_budget' });
      continue;
    }
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (entryBytes > objectBudgetBytes) {
      blocked.push({ object_id: id, reason_code: 'object_over_budget' });
      continue;
    }
    if (entriesBytes + entryBytes > budgetBytes) {
      blocked.push({ object_id: id, reason_code: 'projection_budget_exceeded' });
      continue;
    }
    entries.push(entry);
    entriesBytes += entryBytes;
  }

  // FINAL closeout P0-1（零投影边界）：requested（deliveredIds 原集，含 blocked/容器）
  // 与 delivered（entries 实际带正文的 ID）在 DTO 内显式分离。后者才是票据、Worker
  // 来源门、候选 source_refs 子集与 Receipt delivered_count 的唯一依据；blocked 对象
  // 与 knowledge_collection（容器，无正文条目）一律不在内，永不可被引用。
  const projectedIds = entries.map((entry) => entry.object_id);

  // commitment 覆盖投影全部实质内容（含正文）；byte_count 度量同一载荷。
  const payload = {
    version: PROJECTION_VERSION,
    purpose,
    anchor: { type: preview.anchor.type, id: preview.anchor.id },
    generation: preview.generation,
    requested_ids: [...deliveredIds],
    delivered_ids: [...projectedIds],
    entries,
    blocked,
  };
  const payloadJson = JSON.stringify(payload);
  const byteCount = Buffer.byteLength(payloadJson, 'utf8');
  const commitment = `sha256:${sha256Hex(payloadJson)}`;

  const projection = {
    ...payload,
    byte_count: byteCount,
    projection_commitment: commitment,
  };
  const parsed = KERNEL.AgentKnowledgeProjectionSchema.safeParse(projection);
  if (!parsed.success) {
    throw codeError('ERR_AGENT_PROJECTION_INVALID', 'built knowledge projection failed schema validation');
  }
  // FINAL closeout P0-1：requested（deliveredIds 原集，含 blocked/容器）与 projected
  // （entries 实际带正文的 ID）必须区分——后者才是票据、Worker 来源门、候选
  // source_refs 子集与 Receipt delivered_count 的唯一依据。blocked 对象与
  // knowledge_collection（容器，无正文条目）一律不在 projectedIds 内，永不可被引用。
  return {
    projection: parsed.data,
    byteCount,
    commitment,
    blockedCount: blocked.length,
    projectedIds,
    requestedIds: [...deliveredIds],
  };
}

module.exports = { buildKnowledgeProjection, DEFAULT_BUDGET_BYTES, DEFAULT_OBJECT_BUDGET_BYTES };
