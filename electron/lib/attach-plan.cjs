'use strict';
/**
 * attach-plan — S4 对话附件落库计划（纯函数，可离线校验）。
 *
 * 附件只有一种形态：document（全文，可回溯/可擦除/可检索）+ 一条 context_input（指路，供当轮携带）。
 * 不引入「临时上下文」第二形态。
 *
 * 关键契约：
 * - document.id 由内容摘要派生 → 同一份文件重复附加命中同一个 document，不重复入库。
 * - context_input 正文 = 文件名 + 前 200 字，`source_ref` 指向 document；全文不进情境（情境正文上限 2000）。
 * - context_input 的 `is_current` 恒为 false：附件不参与「当前情境」互斥，只在用户显式携带时进入当轮。
 * - 幂等键与指纹**不带原始内容摘要**：擦除后命令键会以墓碑形式长期留在 storage-meta 的 idemErased 里，
 *   带上摘要等于泄露已擦文档的内容摘要。
 * - 同 scope 已存在 active 附件情境 → 直接复用（reused=true），零写入；已归档/被取代的不算有效，另起新情境。
 * - 幂等键按「新建的那条情境」定身份（attach:<ctxId>），重试对同一 store 状态算出同一键。
 */

const MAX_CONTEXT_CONTENT = 2000;
const EXCERPT_CHARS = 200;
const ATTACH_SCOPE_RE = /^conversation_thread:[0-9a-fA-F-]{36}$/;

/** 归属是否合法：全局工作区，或某条对话线程。不猜、不兜底。 */
function isValidAttachScope(scopeRef) {
  return typeof scopeRef === 'string' && (scopeRef === 'global_workspace' || ATTACH_SCOPE_RE.test(scopeRef));
}

/** 文件名归一：去目录、去控制字符、限长，空则给默认名。 */
function normalizeAttachFileName(rawName) {
  const base = String(rawName || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f]/g, '')
    .split(/[\\/]/)
    .pop() || '';
  return base.trim().slice(0, 260) || '对话附件';
}

/** 格式归一：小写、去前导点、限长 20（对齐 document_imported.format 的 max(20)）。 */
function normalizeAttachFormat(rawFormat) {
  return String(rawFormat || 'txt').toLowerCase().replace(/^\./, '').slice(0, 20) || 'txt';
}

/**
 * 找出该文档在该 scope 下仍然有效的附件情境（已归档/被取代的不算）。
 * 不能只按确定性 id 查：同一份文件可能被归档后重新附加，旧 id 已是终态。
 */
function findActiveAttachment(store, docId, scopeRef) {
  const all = typeof store.getAllObjects === 'function' ? store.getAllObjects() : [];
  return all.filter((o) => (
    o && o.type === 'context_input'
    && o.source_ref === docId
    && o.scope_ref === scopeRef
    && o.status === 'active'
    && Array.isArray(o.tags) && o.tags.includes('chat-attachment')
  )).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0] || null;
}

/**
 * 生成落库计划。
 * @param {{ bundle: object, store: object, fileName: string, format: string, text: string, scopeRef: string, now?: string }} input
 * @returns {{ reused: boolean, documentId: string, contextId: string, fileName: string, chars: number, excerpt: string,
 *            objects: object[], events: object[], idempotencyKey: string, fingerprint: string }}
 */
function buildAttachPlan(input) {
  const { bundle, store, text, scopeRef } = input;
  const fileName = normalizeAttachFileName(input.fileName);
  const format = normalizeAttachFormat(input.format);
  const now = input.now || new Date().toISOString();

  const digest = bundle.sha256Text(text);
  const docId = bundle.deterministicUuid(`${digest}:attach:document`);

  // 同一份文件、同一 scope 已有有效附件情境：复用，零写入。
  const existingCtx = findActiveAttachment(store, docId, scopeRef);
  if (existingCtx) {
    return {
      reused: true,
      documentId: docId,
      contextId: existingCtx.id,
      fileName,
      chars: text.length,
      excerpt: String(existingCtx.content || '').slice(0, 400),
      objects: [],
      events: [],
      idempotencyKey: '',
      fingerprint: '',
    };
  }

  const structure = bundle.parseDocumentStructure(text, format);
  const contentHash = bundle.simpleHash(text);
  const fileSize = Buffer.byteLength(text, 'utf8');
  const baseTitle = fileName.replace(/\.[^.]+$/, '').trim().slice(0, 200) || '对话附件';

  const objects = [];
  const events = [];

  if (!store.getObject(docId)) {
    objects.push(bundle.AnyObjectSchema.parse({
      id: docId,
      type: 'document',
      created_at: now,
      updated_at: now,
      source: 'tool',
      status: 'active',
      confidence: null,
      tags: ['chat-attachment'],
      title: baseTitle,
      content: text,
      source_type: 'imported',
      original_format: format,
      metadata: {
        filename: fileName,
        imported_at: now,
        imported_via: 'chat_attachment',
        content_hash: contentHash,
      },
      structure,
      file_size: fileSize,
      privacy_level: 'personal',
    }));
    // document_imported 负载严格：仅 filename/format/file_size/content_hash/heading_count/paragraph_count。
    events.push(bundle.LedgerEventSchema.parse({
      id: bundle.deterministicUuid(`${digest}:attach:event:document`),
      event_type: 'document_imported',
      object_id: docId,
      object_type: 'document',
      timestamp: now,
      actor: 'user',
      source: 'tool',
      payload: {
        filename: fileName.slice(0, 400),
        format,
        file_size: fileSize,
        content_hash: contentHash,
        heading_count: structure.headings.length,
        paragraph_count: structure.paragraphs.length,
      },
    }));
  }

  // 同 scope 曾附加过但已归档/被取代：不复活（归档是终态意图），另起一条新情境。
  // 序号取「该文档在该 scope 下已有的附件情境条数」，对同一 store 状态确定，
  // 因此失败重试会算出同一个 ctxId / 幂等键，不会重复写库。
  const priorCount = (typeof store.getAllObjects === 'function' ? store.getAllObjects() : [])
    .filter((o) => o && o.type === 'context_input' && o.source_ref === docId && o.scope_ref === scopeRef
      && Array.isArray(o.tags) && o.tags.includes('chat-attachment')).length;
  const ctxId = bundle.deterministicUuid(`${digest}:attach:context:${scopeRef}:${priorCount}`);
  const excerpt = text.replace(/\s+/g, ' ').trim().slice(0, EXCERPT_CHARS);
  const ctxContent = `附件《${fileName}》：${excerpt}`.slice(0, MAX_CONTEXT_CONTENT) || `附件《${fileName}》`;
  const dataCategories = ['ordinary'];
  const sens = bundle.resolveContextSensitivity({ declared: 'personal', dataCategories });

  objects.push(bundle.AnyObjectSchema.parse({
    id: ctxId,
    type: 'context_input',
    created_at: now,
    updated_at: now,
    source: 'user',
    status: 'active',
    confidence: null,
    tags: ['chat-attachment'],
    scope_ref: scopeRef,
    origin: 'source_material',
    content: ctxContent,
    reference_kind: 'excerpt',
    source_ref: docId,
    derived_from: null,
    data_categories: dataCategories,
    declared_sensitivity: 'personal',
    effective_sensitivity: sens.effective_sensitivity,
    classification_reason: sens.classification_reason,
    memory_policy: 'temporary',
    processing_location: 'local',
    transmission_authorization: 'not_requested',
    is_current: false,
    candidate_ref: null,
    model: null,
    provider: null,
    confirmed_at: null,
    effective_from: now,
    review_at: null,
    expires_at: null,
    superseded_by: null,
    archived_at: null,
  }));
  events.push(bundle.createEvent('created', ctxId, 'context_input', 'user', 'user', {
    scope_ref: scopeRef,
    origin: 'source_material',
    status: 'active',
    memory_policy: 'temporary',
    effective_sensitivity: sens.effective_sensitivity,
    data_categories: dataCategories,
    is_current: false,
    reference_kind: 'excerpt',
    source_ref: docId,
    is_ai_candidate: false,
  }));

  return {
    reused: false,
    documentId: docId,
    contextId: ctxId,
    fileName,
    chars: text.length,
    excerpt: ctxContent.slice(0, 400),
    objects,
    events,
    // 幂等键按「新建的那条情境」定身份：同一份文件在同一 scope 归档后重新附加会得到新情境，
    // 若键只带 docId+scope 会与上一次的键撞车（内容不同 → ERR_IDEMPOTENCY_CONFLICT）。
    // 键里不含原始摘要；ctxId 是 UUID 形态的确定性派生，不回显 digest。
    idempotencyKey: `attach:${ctxId}`,
    fingerprint: bundle.checksumOf({ docId, ctxId, scope: scopeRef }),
  };
}

module.exports = { buildAttachPlan, isValidAttachScope, normalizeAttachFileName, normalizeAttachFormat };
