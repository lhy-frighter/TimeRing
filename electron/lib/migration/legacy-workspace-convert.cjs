/**
 * legacy-workspace-convert — `gp:chat-threads` / `gp:context-snapshot` 的迁移转换器。
 *
 * 这两个键是 UI 工作数据，不是内核对象：
 *   gp:chat-threads    = { threads:[{id,title,createdAt,updatedAt,messages:[...]}], activeId }
 *   gp:context-snapshot= 裸字符串（用户自述当前情境）
 *
 * docs/M3-D2-MIGRATION-DESIGN.md § 表 54-55 的目标形态：
 *   threads → conversation_thread + message（workspace 域）
 *   snapshot → context_input（scope_ref='global_workspace', origin='user_statement'）
 *
 * 本模块只做**确定性纯转换**：同输入 → 同输出（ID 用 uuidV5 派生，重跑幂等）。
 * 不做任何 IO；不读文件；不产生事件。坏数据不猜，进 quarantine（oversize/schema_invalid）。
 */
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');

const CHAT_THREADS_KEY = 'gp:chat-threads';
const CONTEXT_SNAPSHOT_KEY = 'gp:context-snapshot';

const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_CONTEXT_CHARS = 2000;
const MAX_THREADS = 200;
const MAX_MESSAGES_PER_THREAD = 400;

function sha256Tag(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

/** 8 hex 的 fnv1a（与内核 content_fingerprint 口径一致：低熵去重，不是哈希承诺） */
function fnv1a8(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function uuidFor(migrationId, kind, legacyId) {
  return B.uuidV5(B.LEGACY_MIGRATION_ID_NAMESPACE, `${migrationId}:${kind}:${String(legacyId)}`);
}

function isoOr(value, fallback) {
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return fallback;
}

function common(migrationId, kind, legacyId, createdAt, updatedAt, tags) {
  return {
    id: uuidFor(migrationId, kind, legacyId),
    created_at: createdAt,
    updated_at: updatedAt,
    source: 'user',
    status: 'active',
    confidence: null,
    tags: tags || [],
  };
}

function convertThread(raw, ctx, skipped) {
  const at = ctx.at;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    skipped.push({ reason: 'schema_invalid', source_record_id: String(raw && raw.id || 'unknown'), note: '线程不是对象' });
    return [];
  }
  const legacyId = raw.id;
  if (typeof legacyId !== 'string' || !legacyId) {
    skipped.push({ reason: 'schema_invalid', source_record_id: 'unknown', note: '线程缺少 id' });
    return [];
  }
  const createdAt = isoOr(raw.createdAt, at);
  const updatedAt = isoOr(raw.updatedAt, createdAt);
  const threadUuid = uuidFor(ctx.migrationId, 'chat-thread', legacyId);
  const messages = Array.isArray(raw.messages) ? raw.messages.slice(-MAX_MESSAGES_PER_THREAD) : [];
  const messageObjects = [];
  const messageIds = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'tool' ? 'tool' : 'user';
    if (typeof m.content !== 'string' || !m.content) continue;
    const bytes = Buffer.byteLength(m.content, 'utf8');
    if (bytes > MAX_MESSAGE_BYTES) {
      skipped.push({
        reason: 'oversize',
        source_record_id: String(m.id || (legacyId + ':msg')),
        note: `消息正文 ${bytes} 字节，超过 ${MAX_MESSAGE_BYTES}`,
      });
      continue;
    }
    const msgUuid = uuidFor(ctx.migrationId, 'message', legacyId + ':' + String(m.id || messageObjects.length));
    messageIds.push(msgUuid);
    messageObjects.push({
      ...common(ctx.migrationId, 'message', legacyId + ':' + String(m.id || messageObjects.length), isoOr(m.createdAt, createdAt), isoOr(m.createdAt, createdAt), ['legacy-chat-message']),
      id: msgUuid,
      type: 'message',
      thread_id: threadUuid,
      role,
      provenance: {
        source: role === 'assistant' ? 'model' : role === 'tool' ? 'tool' : 'user',
        provider: typeof m.provider === 'string' && m.provider ? m.provider.slice(0, 120) : null,
        model: null,
      },
      content: m.content,
      message_status: 'complete',
      content_fingerprint: fnv1a8(m.content),
      context_used_ref: null,
      reply_to: null,
      turn_id: null,
      sensitivity: 'personal',
    });
  }
  const title = typeof raw.title === 'string' ? raw.title.slice(0, 300) : '';
  const thread = {
    ...common(ctx.migrationId, 'chat-thread', legacyId, createdAt, updatedAt, ['legacy-chat-thread']),
    id: threadUuid,
    type: 'conversation_thread',
    title,
    thread_status: 'active',
    entry_mode: null,
    message_ids: messageIds,
    archived_at: null,
  };
  return [thread, ...messageObjects];
}

function convertContextSnapshot(raw, ctx, skipped) {
  const at = ctx.at;
  if (typeof raw !== 'string') {
    skipped.push({ reason: 'schema_invalid', source_record_id: 'gp:context-snapshot', note: '情境快照不是字符串' });
    return [];
  }
  const content = raw.trim();
  if (!content) return [];
  if (content.length > MAX_CONTEXT_CHARS) {
    skipped.push({
      reason: 'oversize',
      source_record_id: 'gp:context-snapshot',
      note: `情境 ${content.length} 字符，超过 ${MAX_CONTEXT_CHARS}`,
    });
    return [];
  }
  return [{
    ...common(ctx.migrationId, 'context-input', 'global', at, at, ['legacy-context-snapshot']),
    type: 'context_input',
    scope_ref: 'global_workspace',
    origin: 'user_statement',
    content,
    reference_kind: 'none',
    source_ref: null,
    derived_from: null,
    data_categories: [],
    declared_sensitivity: 'personal',
    effective_sensitivity: 'personal',
    classification_reason: 'legacy 情境快照（用户自述）；迁移不自动设为当前、不自动进入模型请求',
    memory_policy: 'temporary',
    processing_location: 'local',
    transmission_authorization: 'not_requested',
    is_current: false,
    candidate_ref: null,
    model: null,
    provider: null,
    confirmed_at: null,
    effective_from: at,
    review_at: null,
    expires_at: null,
    superseded_by: null,
    archived_at: null,
  }];
}

/**
 * @param {string} key  只接受 gp:chat-threads / gp:context-snapshot
 * @param {any[]} items renderer 上报的该键内容（chat-threads 为线程数组；context-snapshot 为 [string]）
 * @param {{migrationId:string, at:string}} ctx
 * @returns {{objects:any[], skipped:{reason:string,source_record_id:string,note:string}[]}}
 */
function convertWorkspaceItems(key, items, ctx) {
  const skipped = [];
  const objects = [];
  const list = Array.isArray(items) ? items : [];
  if (key === CHAT_THREADS_KEY) {
    for (const raw of list.slice(0, MAX_THREADS)) {
      for (const obj of convertThread(raw, ctx, skipped)) objects.push(obj);
    }
    return { objects, skipped };
  }
  if (key === CONTEXT_SNAPSHOT_KEY) {
    for (const raw of list.slice(0, 1)) {
      for (const obj of convertContextSnapshot(raw, ctx, skipped)) objects.push(obj);
    }
    return { objects, skipped };
  }
  return { objects: list, skipped };
}

module.exports = {
  CHAT_THREADS_KEY,
  CONTEXT_SNAPSHOT_KEY,
  MAX_CONTEXT_CHARS,
  MAX_MESSAGE_BYTES,
  fnv1a8,
  convertWorkspaceItems,
  sha256Tag,
};
