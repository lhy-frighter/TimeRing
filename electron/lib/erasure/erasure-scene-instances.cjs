'use strict';
/**
 * P2-2：growth-data/scene-instances.json 严格读写与长期场景擦除收敛
 * （契约 docs/SCENE-INSTANCE-CONTRACT.md v1；对齐 erasure-workbench-sessions.cjs 的 D3b 纪律）。
 *
 * 单一权威文件同时承载**实例**与**运行摘要**：同一写者、同一次原子写、同一擦除闭包。
 * 决策理由：两文件会引入写入顺序与擦除漂移（实例删了摘要留、摘要引用了已删实例），
 * 而同档信封把「实例与其运行历史」变成一次可原子化的整体。
 *
 * 擦除协调器只允许引用本模块：
 *  - readStoreStrict：文件不存在→{present:false,instances:[],run_summaries:[]}；
 *    JSON 损坏/信封形状错/条目字段集合错一律 ERR_STORAGE_CORRUPT fail-closed，
 *    绝不自动重写或修复；
 *  - 实例**无 TTL**（长期对象），因此没有 partitionLive 语义：全部在盘实例都参与擦除归属；
 *  - 引用集（instanceReferences）含资料授权 document_id、成果引用三类 ID、能力 ID；
 *    摘要引用其所属 instance_id 与 run_id（run_id 不指向正式对象，只用于对账）；
 *  - applySubsetFilter：按冻结 planned instance_id 删除实例，并**连带删除**这些实例的
 *    运行摘要（实例消失后摘要不得留成孤儿）；deleted+absent 恰为 planned；
 *    plan 时在、执行时缺且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）；
 *  - applyGlobalFileDelete：unlink 整个文件，幂等成功。
 *
 * 本模块不做任何业务写路径；应用侧 CRUD 在 electron/lib/scene/scene-instances.cjs，
 * 两者共用同一文件与同一校验口径。
 */
const fs = require('fs');
const path = require('path');
const {
  erasureError,
  writeFileAtomicFsync,
  removeFileAtomic,
  fsyncDir,
} = require('./erasure-fs.cjs');

const SCENE_INSTANCES_FILE = 'scene-instances.json';
/** 与 kernel SCENE_INSTANCES_MAX / SCENE_RUN_SUMMARIES_MAX 一致（信封上限）。 */
const SCENE_INSTANCES_MAX = 200;
const SCENE_RUN_SUMMARIES_MAX = 2000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const INSTANCE_PHASES = ['draft', 'active', 'paused', 'closed'];
const INSTANCE_PURPOSES = ['knowledge_review', 'world_exploration', 'external_signal_learning'];
const CADENCE_KINDS = ['manual', 'daily', 'weekly'];
const RUN_STATUSES = ['running', 'completed', 'stopped', 'cancelled', 'failed', 'interrupted'];
const RUN_KINDS = ['agent_run', 'scene_run'];
const CHANGE_INTENTS = ['create', 'update', 'enter', 'pause', 'resume', 'close'];

/** 实例记录固定键（与 kernel SceneInstanceSchema 一致），未知键拒绝。 */
const INSTANCE_KEYS = [
  'instance_id',
  'title',
  'purpose',
  'phase',
  'goal_text',
  'material_authorizations',
  'source_authorizations',
  'model_authorizations',
  'capability_bindings',
  'cadence',
  'outcome_refs',
  'last_entered_at',
  'entry_count',
  'created_at',
  'updated_at',
  'revision',
  'change_log',
  'closed_at',
  'close_reason',
  'failure_note',
];

/** 运行摘要记录恰好 14 个固定键（与 kernel SceneRunSummarySchema 一致）。 */
const RUN_SUMMARY_KEYS = [
  'summary_id',
  'instance_id',
  'run_id',
  'run_kind',
  'status',
  'started_at',
  'ended_at',
  'steps',
  'scope_summary',
  'receipt_available',
  'receipt_id',
  'receipt_view',
  'error_code',
  'note',
];

/**
 * 使用范围摘要恰好 9 个固定键（只存摘要值与计数，不存正文/模型提示/密钥）。
 * 定向收口第 1 项：配置数（configured_material_count）、实际送达（material_count /
 * delivered_knowledge_count）、参与与实际调用（capability_ids / invoked_capability_ids）分开。
 * P11 收口第 1 项：external_capability_evidence 记外部能力调用的版本/制品摘要/结果规模，
 * 让回执可核对（此前只有一个能力 ID，核对不了用了哪一版、改了哪些内容）。
 */
const SCOPE_SUMMARY_KEYS = [
  'request_digest',
  'capability_ids',
  'material_count',
  'selection_commitment',
  'projection_commitment',
  'configured_material_count',
  'delivered_knowledge_count',
  'invoked_capability_ids',
  'external_capability_evidence',
  'source_context',
  'model_context',
];

/** 场景来源上下文摘要条目的固定键（不含正文）。 */
const SOURCE_CONTEXT_KEYS = [
  'source_id',
  'version',
  'scopes',
  'item_count',
  'constraint_count',
  'digest',
];

/** P13 场景个人认识授权摘要条目的固定键（不含正文）。 */
const MODEL_CONTEXT_KEYS = [
  'model_id',
  'version',
  'dimension',
  'scope',
  'content_digest',
  'supporting_evidence_ids',
  'counter_evidence_count',
  'reason',
];

/** 外部能力执行证据的固定键（不含正文；kept_digest 是 sha256，removed_sample 只留前几个词）。 */
const EXTERNAL_EVIDENCE_KEYS = [
  'capability_id',
  'capability_version',
  'artifact_sha256',
  'rule_version',
  'token_count',
  'source_char_count',
  'removed_token_count',
  'removed_sample',
  'kept_digest',
];

/** 定向收口前写入的旧摘要只有这 5 个键，读入时按契约升级补默认值。 */
const LEGACY_SCOPE_SUMMARY_KEYS = [
  'request_digest',
  'capability_ids',
  'material_count',
  'selection_commitment',
  'projection_commitment',
];

/** 定向收口后、P11 收口前写入的摘要：8 键，缺 external_capability_evidence / source_context / model_context。 */
const P11_PREVIOUS_SCOPE_SUMMARY_KEYS = SCOPE_SUMMARY_KEYS.filter(
  (k) => k !== 'external_capability_evidence' && k !== 'source_context' && k !== 'model_context',
);
/** P11 收口后、P12 收口前写入的摘要：9 键，缺 source_context / model_context。 */
const P12_PREVIOUS_SCOPE_SUMMARY_KEYS = SCOPE_SUMMARY_KEYS.filter(
  (k) => k !== 'source_context' && k !== 'model_context',
);
/** P12 收口后、P13 收口前写入的摘要：10 键，缺 model_context。 */
const P13_PREVIOUS_SCOPE_SUMMARY_KEYS = SCOPE_SUMMARY_KEYS.filter((k) => k !== 'model_context');

/** 脱敏回执视图的固定键（不含正文/提示/密钥/候选内容）。 */
const RECEIPT_VIEW_KEYS = [
  'status',
  'started_at',
  'finished_at',
  'duration_ms',
  'model_mode',
  'engine_verified',
  'worker_pid',
  'steps',
  'candidates',
  'permissions',
  'context',
  'temp_dir_cleaned',
  'error_code',
];
const RECEIPT_STEP_KEYS = ['provider_requests', 'tool_calls'];
const RECEIPT_CANDIDATE_KEYS = ['emitted', 'accepted', 'rejected'];
const RECEIPT_PERMISSION_KEYS = ['requested', 'denied', 'consumed'];
const RECEIPT_CONTEXT_KEYS = ['anchor_id', 'generation', 'selection_commitment', 'delivered_count', 'blocked_count'];

const MATERIAL_AUTH_KEYS = ['document_id', 'authorized_at', 'source_digest'];
const SOURCE_AUTH_KEYS = ['source_id', 'content_version', 'scopes', 'authorized_at'];
const MODEL_AUTH_KEYS = ['model_id', 'version', 'authorized_at', 'evidence_ids'];
/** P13 首片写入的 model 授权没有 evidence_ids：就地补空集，其余键仍严格校验。 */
const P13_PREVIOUS_MODEL_AUTH_KEYS = ['model_id', 'version', 'authorized_at'];
const CAPABILITY_BINDING_KEYS = ['capability_id', 'capability_version', 'bound_at'];
const CADENCE_KEYS = ['enabled', 'kind', 'weekday', 'note'];
const OUTCOME_REF_KEYS = ['action_ids', 'reflection_ids', 'knowledge_ids'];
const CHANGE_LOG_KEYS = ['seq', 'at', 'actor', 'intent', 'fields', 'detail'];

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}
function isIso(v) {
  return typeof v === 'string' && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
}
function isUuidArray(v, max) {
  return Array.isArray(v) && v.length <= max && v.every(isUuid);
}
function isCapabilityId(v) {
  return typeof v === 'string' && v.trim().length >= 1 && v.length <= 120;
}
function isCapabilityArray(v, max) {
  return Array.isArray(v) && v.length <= max && v.every(isCapabilityId);
}
function isNullableString(v, max) {
  return v === null || (typeof v === 'string' && v.length <= max);
}
function hasExactKeys(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  return keys.length <= allowed.length && keys.every((k) => allowed.includes(k));
}
/** 记录必须含全部固定键（读入时不做静默补键；旧档兼容只在 validateStoreEnvelope 显式处理）。 */
function hasAllKeys(obj, allowed) {
  return hasExactKeys(obj, allowed) && allowed.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

function validateMaterialAuthorization(item, label) {
  if (!hasAllKeys(item, MATERIAL_AUTH_KEYS)) return `${label} 字段集合非法（需要 ${MATERIAL_AUTH_KEYS.join('/')}）`;
  if (!isUuid(item.document_id)) return `${label}.document_id 必须是 UUID`;
  if (!isIso(item.authorized_at)) return `${label}.authorized_at 必须是 ISO UTC 时间`;
  if (item.source_digest !== null && (typeof item.source_digest !== 'string' || item.source_digest.length < 8 || item.source_digest.length > 128)) {
    return `${label}.source_digest 必须是 8..128 字符或 null`;
  }
  return null;
}

function validateSourceAuthorization(item, label) {
  if (!hasAllKeys(item, SOURCE_AUTH_KEYS)) return `${label} 字段集合非法（需要 ${SOURCE_AUTH_KEYS.join('/')}）`;
  if (typeof item.source_id !== 'string' || item.source_id.length < 1 || item.source_id.length > 200) {
    return `${label}.source_id 必须是 1..200 字符`;
  }
  if (!/^[0-9a-f]{64}$/.test(item.content_version)) return `${label}.content_version 必须是 64 位 hex`;
  if (!isIso(item.authorized_at)) return `${label}.authorized_at 必须是 ISO UTC 时间`;
  return null;
}

function validateModelAuthorization(item, label) {
  // 旧档（P13 首片）没有 evidence_ids：先补空数组再走严格键校验。
  if (item && typeof item === 'object' && !Array.isArray(item) && item.evidence_ids === undefined
    && hasAllKeys(item, P13_PREVIOUS_MODEL_AUTH_KEYS)) {
    item.evidence_ids = [];
  }
  if (!hasAllKeys(item, MODEL_AUTH_KEYS)) return `${label} 字段集合非法（需要 ${MODEL_AUTH_KEYS.join('/')}）`;
  if (!isUuid(item.model_id)) return `${label}.model_id 必须是 UUID`;
  if (!Number.isInteger(item.version) || item.version < 1) return `${label}.version 必须是 ≥1 整数`;
  if (!isIso(item.authorized_at)) return `${label}.authorized_at 必须是 ISO UTC 时间`;
  if (!isUuidArray(item.evidence_ids, 50)) return `${label}.evidence_ids 必须是 ≤50 的 UUID 数组`;
  return null;
}

function validateCapabilityBinding(item, label) {
  if (!hasAllKeys(item, CAPABILITY_BINDING_KEYS)) {
    return `${label} 字段集合非法（需要 ${CAPABILITY_BINDING_KEYS.join('/')}）`;
  }
  if (!isCapabilityId(item.capability_id)) return `${label}.capability_id 必须是 1..120 字符`;
  if (typeof item.capability_version !== 'string' || item.capability_version.trim().length < 1 || item.capability_version.length > 40) {
    return `${label}.capability_version 必须是 1..40 字符`;
  }
  if (!isIso(item.bound_at)) return `${label}.bound_at 必须是 ISO UTC 时间`;
  return null;
}

function validateCadence(item, label) {
  if (!hasAllKeys(item, CADENCE_KEYS)) return `${label} 字段集合非法（需要 ${CADENCE_KEYS.join('/')}）`;
  if (typeof item.enabled !== 'boolean') return `${label}.enabled 必须是布尔`;
  if (!CADENCE_KINDS.includes(item.kind)) return `${label}.kind 非法`;
  if (item.weekday !== null && (!Number.isInteger(item.weekday) || item.weekday < 1 || item.weekday > 7)) {
    return `${label}.weekday 必须是 1..7 整数或 null`;
  }
  if (typeof item.note !== 'string' || item.note.length > 200) return `${label}.note 必须是 ≤200 字符`;
  return null;
}

function validateOutcomeRefs(item, label) {
  if (!hasAllKeys(item, OUTCOME_REF_KEYS)) return `${label} 字段集合非法（需要 ${OUTCOME_REF_KEYS.join('/')}）`;
  if (!isUuidArray(item.action_ids, 50)) return `${label}.action_ids 必须是 ≤50 的 UUID 数组`;
  if (!isUuidArray(item.reflection_ids, 50)) return `${label}.reflection_ids 必须是 ≤50 的 UUID 数组`;
  if (!isUuidArray(item.knowledge_ids, 50)) return `${label}.knowledge_ids 必须是 ≤50 的 UUID 数组`;
  return null;
}

function validateChangeLog(item, label) {
  if (!Array.isArray(item) || item.length > 200) return `${label} 必须是 ≤200 的数组`;
  for (let i = 0; i < item.length; i++) {
    const entry = item[i];
    const where = `${label}[${i}]`;
    if (!hasAllKeys(entry, CHANGE_LOG_KEYS)) return `${where} 字段集合非法`;
    if (!Number.isInteger(entry.seq) || entry.seq < 1) return `${where}.seq 必须是 ≥1 整数`;
    if (!isIso(entry.at)) return `${where}.at 必须是 ISO UTC 时间`;
    if (entry.actor !== 'user' && entry.actor !== 'system') return `${where}.actor 非法`;
    if (!CHANGE_INTENTS.includes(entry.intent)) return `${where}.intent 非法`;
    if (!Array.isArray(entry.fields) || entry.fields.length > 32) return `${where}.fields 必须是 ≤32 数组`;
    if (typeof entry.detail !== 'string' || entry.detail.length > 500) return `${where}.detail 必须是 ≤500 字符`;
  }
  return null;
}

/** 严格校验单条实例；返回错误描述或 null。 */
function validateInstanceItem(item, i) {
  const label = `instances[${i}]`;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return `${label} 必须是对象`;
  const keys = Object.keys(item).sort();
  if (keys.length > INSTANCE_KEYS.length || keys.some((k) => !INSTANCE_KEYS.includes(k))) {
    return `${label} 字段集合非法（最多允许 ${INSTANCE_KEYS.length} 个固定键，未知键拒绝）`;
  }
  if (!isUuid(item.instance_id)) return `${label}.instance_id 必须是 UUID`;
  if (typeof item.title !== 'string' || item.title.length < 1 || item.title.length > 200) {
    return `${label}.title 必须是 1..200 字符`;
  }
  if (!INSTANCE_PURPOSES.includes(item.purpose)) return `${label}.purpose 非法`;
  if (!INSTANCE_PHASES.includes(item.phase)) return `${label}.phase 非法`;
  if (typeof item.goal_text !== 'string' || item.goal_text.length > 4000) {
    return `${label}.goal_text 必须是 ≤4000 字符（关闭后清空为空串）`;
  }
  if (!Array.isArray(item.material_authorizations) || item.material_authorizations.length > 100) {
    return `${label}.material_authorizations 必须是 ≤100 的数组`;
  }
  for (let k = 0; k < item.material_authorizations.length; k++) {
    const err = validateMaterialAuthorization(item.material_authorizations[k], `${label}.material_authorizations[${k}]`);
    if (err) return err;
  }
  // 旧档（本片前写入）缺 source_authorizations：就地补空集，其余字段仍严格校验。
  if (item.source_authorizations === undefined) item.source_authorizations = [];
  if (!Array.isArray(item.source_authorizations) || item.source_authorizations.length > 20) {
    return `${label}.source_authorizations 必须是 ≤20 的数组`;
  }
  for (let k = 0; k < item.source_authorizations.length; k++) {
    const err = validateSourceAuthorization(item.source_authorizations[k], `${label}.source_authorizations[${k}]`);
    if (err) return err;
  }
  // 旧档（P13 前写入）缺 model_authorizations：就地补空集。
  if (item.model_authorizations === undefined) item.model_authorizations = [];
  if (!Array.isArray(item.model_authorizations) || item.model_authorizations.length > 20) {
    return `${label}.model_authorizations 必须是 ≤20 的数组`;
  }
  for (let k = 0; k < item.model_authorizations.length; k++) {
    const err = validateModelAuthorization(item.model_authorizations[k], `${label}.model_authorizations[${k}]`);
    if (err) return err;
  }
  if (!Array.isArray(item.capability_bindings) || item.capability_bindings.length > 20) {
    return `${label}.capability_bindings 必须是 ≤20 的数组`;
  }
  for (let k = 0; k < item.capability_bindings.length; k++) {
    const err = validateCapabilityBinding(item.capability_bindings[k], `${label}.capability_bindings[${k}]`);
    if (err) return err;
  }
  const cadenceErr = validateCadence(item.cadence, `${label}.cadence`);
  if (cadenceErr) return cadenceErr;
  const outcomeErr = validateOutcomeRefs(item.outcome_refs, `${label}.outcome_refs`);
  if (outcomeErr) return outcomeErr;
  if (item.last_entered_at !== null && !isIso(item.last_entered_at)) {
    return `${label}.last_entered_at 必须是 ISO UTC 时间或 null`;
  }
  if (!Number.isInteger(item.entry_count) || item.entry_count < 0) return `${label}.entry_count 必须是 ≥0 整数`;
  if (!isIso(item.created_at)) return `${label}.created_at 必须是 ISO UTC 时间`;
  if (!isIso(item.updated_at)) return `${label}.updated_at 必须是 ISO UTC 时间`;
  if (!Number.isInteger(item.revision) || item.revision < 1) return `${label}.revision 必须是 ≥1 整数`;
  const logErr = validateChangeLog(item.change_log, `${label}.change_log`);
  if (logErr) return logErr;
  if (item.closed_at !== null && !isIso(item.closed_at)) return `${label}.closed_at 必须是 ISO UTC 时间或 null`;
  if (!isNullableString(item.close_reason, 500)) return `${label}.close_reason 必须是 ≤500 字符或 null`;
  if (!isNullableString(item.failure_note, 500)) return `${label}.failure_note 必须是 ≤500 字符或 null`;
  return null;
}

function validateReceiptCountGroup(item, keys, label) {
  if (!hasAllKeys(item, keys)) return `${label} 字段集合非法（需要 ${keys.join('/')}）`;
  for (const key of keys) {
    const value = item[key];
    if (!Number.isInteger(value) || value < 0) return `${label}.${key} 必须是 ≥0 整数`;
  }
  return null;
}

/** 脱敏回执视图严格校验；返回错误描述或 null。 */
function validateReceiptView(item, label) {
  if (item === null || item === undefined) return null;
  if (!hasAllKeys(item, RECEIPT_VIEW_KEYS)) {
    return `${label} 字段集合非法（需要 ${RECEIPT_VIEW_KEYS.join('/')}）`;
  }
  if (typeof item.status !== 'string' || item.status.trim().length < 1 || item.status.length > 40) {
    return `${label}.status 必须是 1..40 字符`;
  }
  if (!isIso(item.started_at)) return `${label}.started_at 必须是 ISO UTC 时间`;
  if (item.finished_at !== null && !isIso(item.finished_at)) return `${label}.finished_at 必须是 ISO UTC 时间或 null`;
  if (!Number.isInteger(item.duration_ms) || item.duration_ms < 0) return `${label}.duration_ms 必须是 ≥0 整数`;
  if (item.model_mode !== null && (typeof item.model_mode !== 'string' || item.model_mode.length < 1 || item.model_mode.length > 60)) {
    return `${label}.model_mode 必须是 1..60 字符或 null`;
  }
  if (typeof item.engine_verified !== 'boolean') return `${label}.engine_verified 必须是布尔`;
  if (item.worker_pid !== null && (!Number.isInteger(item.worker_pid) || item.worker_pid < 0)) {
    return `${label}.worker_pid 必须是 ≥0 整数或 null`;
  }
  const stepErr = validateReceiptCountGroup(item.steps, RECEIPT_STEP_KEYS, `${label}.steps`);
  if (stepErr) return stepErr;
  const candidateErr = validateReceiptCountGroup(item.candidates, RECEIPT_CANDIDATE_KEYS, `${label}.candidates`);
  if (candidateErr) return candidateErr;
  const permissionErr = validateReceiptCountGroup(item.permissions, RECEIPT_PERMISSION_KEYS, `${label}.permissions`);
  if (permissionErr) return permissionErr;
  if (!hasAllKeys(item.context, RECEIPT_CONTEXT_KEYS)) {
    return `${label}.context 字段集合非法（需要 ${RECEIPT_CONTEXT_KEYS.join('/')}）`;
  }
  if (item.context.anchor_id !== null && !isUuid(item.context.anchor_id)) {
    return `${label}.context.anchor_id 必须是 UUID 或 null`;
  }
  if (!Number.isInteger(item.context.generation) || item.context.generation < 0) {
    return `${label}.context.generation 必须是 ≥0 整数`;
  }
  const digestLikeCtx = (v) => v === null || (typeof v === 'string' && v.length >= 8 && v.length <= 128);
  if (!digestLikeCtx(item.context.selection_commitment)) {
    return `${label}.context.selection_commitment 必须是 8..128 字符或 null`;
  }
  if (!Number.isInteger(item.context.delivered_count) || item.context.delivered_count < 0) {
    return `${label}.context.delivered_count 必须是 ≥0 整数`;
  }
  if (!Number.isInteger(item.context.blocked_count) || item.context.blocked_count < 0) {
    return `${label}.context.blocked_count 必须是 ≥0 整数`;
  }
  if (typeof item.temp_dir_cleaned !== 'boolean') return `${label}.temp_dir_cleaned 必须是布尔`;
  if (item.error_code !== null && (typeof item.error_code !== 'string' || item.error_code.length < 1 || item.error_code.length > 120)) {
    return `${label}.error_code 必须是 1..120 字符或 null`;
  }
  return null;
}

function validateScopeSummary(item, label) {
  if (!hasAllKeys(item, SCOPE_SUMMARY_KEYS)) return `${label} 字段集合非法（需要 ${SCOPE_SUMMARY_KEYS.join('/')}）`;
  const digestLike = (v) => v === null || (typeof v === 'string' && v.length >= 8 && v.length <= 128);
  if (!digestLike(item.request_digest)) return `${label}.request_digest 必须是 8..128 字符或 null`;
  if (!isCapabilityArray(item.capability_ids, 20)) return `${label}.capability_ids 必须是 ≤20 的能力 ID 数组`;
  if (!Number.isInteger(item.material_count) || item.material_count < 0 || item.material_count > 1000) {
    return `${label}.material_count 必须是 0..1000 整数`;
  }
  if (!digestLike(item.selection_commitment)) return `${label}.selection_commitment 必须是 8..128 字符或 null`;
  if (!digestLike(item.projection_commitment)) return `${label}.projection_commitment 必须是 8..128 字符或 null`;
  if (
    !Number.isInteger(item.configured_material_count) ||
    item.configured_material_count < 0 ||
    item.configured_material_count > 1000
  ) {
    return `${label}.configured_material_count 必须是 0..1000 整数`;
  }
  if (
    !Number.isInteger(item.delivered_knowledge_count) ||
    item.delivered_knowledge_count < 0 ||
    item.delivered_knowledge_count > 1000
  ) {
    return `${label}.delivered_knowledge_count 必须是 0..1000 整数`;
  }
  if (!isCapabilityArray(item.invoked_capability_ids, 20)) {
    return `${label}.invoked_capability_ids 必须是 ≤20 的能力 ID 数组`;
  }
  const evidenceErr = validateExternalEvidence(item.external_capability_evidence, `${label}.external_capability_evidence`);
  if (evidenceErr) return evidenceErr;
  const sourceErr = validateSourceContext(item.source_context, `${label}.source_context`);
  if (sourceErr) return sourceErr;
  const modelErr = validateModelContext(item.model_context, `${label}.model_context`);
  if (modelErr) return modelErr;
  return null;
}

/** P13 场景个人认识上下文摘要：≤20 条，逐条固定键 + 类型；不含正文。 */
function validateModelContext(list, label) {
  if (!Array.isArray(list) || list.length > 20) return `${label} 必须是 ≤20 的数组`;
  const uuidArray = (v, max) =>
    Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && isUuid(x));
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!hasAllKeys(item, MODEL_CONTEXT_KEYS)) return `${label}[${i}] 字段集合非法（需要 ${MODEL_CONTEXT_KEYS.join('/')}）`;
    if (!isUuid(item.model_id)) return `${label}[${i}].model_id 必须是 UUID`;
    if (!Number.isInteger(item.version) || item.version < 1) return `${label}[${i}].version 必须是 ≥1 整数`;
    if (typeof item.dimension !== 'string' || item.dimension.length < 1 || item.dimension.length > 200) {
      return `${label}[${i}].dimension 必须是 1..200 字符`;
    }
    if (item.scope !== null && (typeof item.scope !== 'string' || item.scope.length > 200)) {
      return `${label}[${i}].scope 必须是 ≤200 字符或 null`;
    }
    if (typeof item.content_digest !== 'string' || item.content_digest.length < 8 || item.content_digest.length > 200) {
      return `${label}[${i}].content_digest 必须是 8..200 字符`;
    }
    if (!uuidArray(item.supporting_evidence_ids, 20)) return `${label}[${i}].supporting_evidence_ids 必须是 ≤20 的 UUID 数组`;
    if (!Number.isInteger(item.counter_evidence_count) || item.counter_evidence_count < 0) {
      return `${label}[${i}].counter_evidence_count 必须是 ≥0 整数`;
    }
    if (typeof item.reason !== 'string' || item.reason.length < 1 || item.reason.length > 500) {
      return `${label}[${i}].reason 必须是 1..500 字符`;
    }
  }
  return null;
}

/** 场景来源上下文摘要：≤20 条，逐条固定键 + 类型；不含正文。 */
function validateSourceContext(list, label) {
  if (!Array.isArray(list) || list.length > 20) return `${label} 必须是 ≤20 的数组`;
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!hasAllKeys(item, SOURCE_CONTEXT_KEYS)) return `${label}[${i}] 字段集合非法（需要 ${SOURCE_CONTEXT_KEYS.join('/')}）`;
    if (typeof item.source_id !== 'string' || item.source_id.length < 1 || item.source_id.length > 200) {
      return `${label}[${i}].source_id 必须是 1..200 字符`;
    }
    if (typeof item.version !== 'string' || item.version.length < 1 || item.version.length > 64) {
      return `${label}[${i}].version 必须是 1..64 字符`;
    }
    if (!isCapabilityArray(item.scopes, 20)) return `${label}[${i}].scopes 必须是 ≤20 的字符串数组`;
    if (!Number.isInteger(item.item_count) || item.item_count < 0) return `${label}[${i}].item_count 必须是 ≥0 整数`;
    if (!Number.isInteger(item.constraint_count) || item.constraint_count < 0) {
      return `${label}[${i}].constraint_count 必须是 ≥0 整数`;
    }
    if (typeof item.digest !== 'string' || item.digest.length < 8 || item.digest.length > 200) {
      return `${label}[${i}].digest 必须是 8..200 字符`;
    }
  }
  return null;
}

/** 外部能力执行证据：≤20 条，逐条固定键 + 类型；摘要字段必须是 64 位十六进制。 */
function validateExternalEvidence(list, label) {
  if (!Array.isArray(list) || list.length > 20) return `${label} 必须是 ≤20 的数组`;
  const hex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!hasAllKeys(item, EXTERNAL_EVIDENCE_KEYS)) return `${label}[${i}] 字段集合非法（需要 ${EXTERNAL_EVIDENCE_KEYS.join('/')}）`;
    if (!isCapabilityId(item.capability_id)) return `${label}[${i}].capability_id 非法`;
    if (typeof item.capability_version !== 'string' || item.capability_version.length < 1 || item.capability_version.length > 40) {
      return `${label}[${i}].capability_version 必须是 1..40 字符`;
    }
    if (!hex64(item.artifact_sha256)) return `${label}[${i}].artifact_sha256 必须是 64 位十六进制`;
    if (typeof item.rule_version !== 'string' || item.rule_version.length < 1 || item.rule_version.length > 80) {
      return `${label}[${i}].rule_version 必须是 1..80 字符`;
    }
    for (const key of ['token_count', 'source_char_count', 'removed_token_count']) {
      if (!Number.isInteger(item[key]) || item[key] < 0) return `${label}[${i}].${key} 必须是 ≥0 整数`;
    }
    if (
      !Array.isArray(item.removed_sample) ||
      item.removed_sample.length > 16 ||
      item.removed_sample.some((t) => typeof t !== 'string' || t.length < 1 || t.length > 64)
    ) {
      return `${label}[${i}].removed_sample 必须是 ≤16 的短词数组`;
    }
    if (!hex64(item.kept_digest)) return `${label}[${i}].kept_digest 必须是 64 位十六进制`;
  }
  return null;
}

/**
 * 旧档兼容（两级）：读入时就地补齐缺失键的默认值，其余字段仍严格校验。
 * - 定向收口前：只有 5 键 → 补 configured_material_count / delivered_knowledge_count /
 *   invoked_capability_ids（旧数据只能诚实近似：配置数与送达数取 material_count）。
 * - P11 收口前：8 键 → 补 external_capability_evidence = []（旧数据确实没有外部调用证据，
 *   补空数组是如实表示「当时没有外部能力执行」，不是编造）。
 */
function upgradeLegacyScopeSummary(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return;
  const keys = Object.keys(scope);
  const isLegacy =
    keys.length <= LEGACY_SCOPE_SUMMARY_KEYS.length && keys.every((k) => LEGACY_SCOPE_SUMMARY_KEYS.includes(k));
  const isPrevious =
    keys.length <= P11_PREVIOUS_SCOPE_SUMMARY_KEYS.length &&
    keys.every((k) => P11_PREVIOUS_SCOPE_SUMMARY_KEYS.includes(k));
  const isP12Previous =
    keys.length <= P12_PREVIOUS_SCOPE_SUMMARY_KEYS.length &&
    keys.every((k) => P12_PREVIOUS_SCOPE_SUMMARY_KEYS.includes(k));
  const isP13Previous =
    keys.length <= P13_PREVIOUS_SCOPE_SUMMARY_KEYS.length &&
    keys.every((k) => P13_PREVIOUS_SCOPE_SUMMARY_KEYS.includes(k));
  if (!isLegacy && !isPrevious && !isP12Previous && !isP13Previous) return;
  if (isLegacy) {
    if (!Object.prototype.hasOwnProperty.call(scope, 'configured_material_count')) {
      scope.configured_material_count = Number.isInteger(scope.material_count) ? scope.material_count : 0;
    }
    if (!Object.prototype.hasOwnProperty.call(scope, 'delivered_knowledge_count')) {
      scope.delivered_knowledge_count = Number.isInteger(scope.material_count) ? scope.material_count : 0;
    }
    if (!Object.prototype.hasOwnProperty.call(scope, 'invoked_capability_ids')) {
      scope.invoked_capability_ids = [];
    }
  }
  if (!Object.prototype.hasOwnProperty.call(scope, 'external_capability_evidence')) {
    scope.external_capability_evidence = [];
  }
  if (!Object.prototype.hasOwnProperty.call(scope, 'source_context')) {
    scope.source_context = [];
  }
  if (!Object.prototype.hasOwnProperty.call(scope, 'model_context')) {
    scope.model_context = [];
  }
}

/** 旧档兼容：定向收口前写入的摘要缺 receipt_view 键，读入时补 null（如实表示「无脱敏回执视图」）。 */
function upgradeLegacyRunSummary(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return;
  upgradeLegacyScopeSummary(item.scope_summary);
  if (!Object.prototype.hasOwnProperty.call(item, 'receipt_view')) item.receipt_view = null;
}

/** 严格校验单条运行摘要；返回错误描述或 null。 */
function validateRunSummaryItem(item, i) {
  const label = `run_summaries[${i}]`;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return `${label} 必须是对象`;
  // 旧档兼容先于键集合校验：定向收口前写入的摘要缺 receipt_view、范围摘要缺 3 个新键。
  upgradeLegacyRunSummary(item);
  const keys = Object.keys(item).sort();
  if (keys.length > RUN_SUMMARY_KEYS.length || keys.some((k) => !RUN_SUMMARY_KEYS.includes(k))) {
    return `${label} 字段集合非法（最多允许 ${RUN_SUMMARY_KEYS.length} 个固定键，未知键拒绝）`;
  }
  if (!isUuid(item.summary_id)) return `${label}.summary_id 必须是 UUID`;
  if (!isUuid(item.instance_id)) return `${label}.instance_id 必须是 UUID`;
  if (typeof item.run_id !== 'string' || item.run_id.trim().length < 1 || item.run_id.length > 120) {
    return `${label}.run_id 必须是 1..120 字符`;
  }
  if (!RUN_KINDS.includes(item.run_kind)) return `${label}.run_kind 非法`;
  if (!RUN_STATUSES.includes(item.status)) return `${label}.status 非法`;
  if (!isIso(item.started_at)) return `${label}.started_at 必须是 ISO UTC 时间`;
  if (item.ended_at !== null && !isIso(item.ended_at)) return `${label}.ended_at 必须是 ISO UTC 时间或 null`;
  if (!Number.isInteger(item.steps) || item.steps < 0) return `${label}.steps 必须是 ≥0 整数`;
  const scopeErr = validateScopeSummary(item.scope_summary, `${label}.scope_summary`);
  if (scopeErr) return scopeErr;
  if (typeof item.receipt_available !== 'boolean') return `${label}.receipt_available 必须是布尔`;
  if (item.receipt_id !== null && (typeof item.receipt_id !== 'string' || item.receipt_id.length < 1 || item.receipt_id.length > 120)) {
    return `${label}.receipt_id 必须是 1..120 字符或 null`;
  }
  const receiptErr = validateReceiptView(item.receipt_view, `${label}.receipt_view`);
  if (receiptErr) return receiptErr;
  if (item.error_code !== null && (typeof item.error_code !== 'string' || item.error_code.length < 1 || item.error_code.length > 120)) {
    return `${label}.error_code 必须是 1..120 字符或 null`;
  }
  if (!isNullableString(item.note, 500)) return `${label}.note 必须是 ≤500 字符或 null`;
  return null;
}

/** 严格校验信封 {schema_version:1, instances:[], run_summaries:[]}；返回错误描述或 null。 */
function validateStoreEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'scene-instances.json 顶层必须是对象';
  const keys = Object.keys(raw).sort();
  if (keys.length > 3 || keys.some((k) => !['schema_version', 'instances', 'run_summaries'].includes(k))) {
    return 'scene-instances.json 顶层字段集合非法（仅允许 schema_version/instances/run_summaries）';
  }
  if (raw.schema_version !== 1) return 'scene-instances.json schema_version 必须 === 1';
  if (!Array.isArray(raw.instances)) return 'scene-instances.json instances 必须是数组';
  if (raw.instances.length > SCENE_INSTANCES_MAX) return `scene-instances.json instances 超过上限 ${SCENE_INSTANCES_MAX}`;
  // v1 早期草稿（同 schema_version:1）可能缺 run_summaries 键——按契约升级规则归一补空数组，
  // 其余字段仍严格校验；实例与摘要各自的上限分别判定。
  if (!Object.prototype.hasOwnProperty.call(raw, 'run_summaries')) raw.run_summaries = [];
  if (!Array.isArray(raw.run_summaries)) return 'scene-instances.json run_summaries 必须是数组';
  if (raw.run_summaries.length > SCENE_RUN_SUMMARIES_MAX) {
    return `scene-instances.json run_summaries 超过上限 ${SCENE_RUN_SUMMARIES_MAX}`;
  }
  for (let i = 0; i < raw.instances.length; i++) {
    const err = validateInstanceItem(raw.instances[i], i);
    if (err) return err;
  }
  const ids = new Set();
  for (const item of raw.instances) {
    if (ids.has(item.instance_id)) return `instance_id 重复：${item.instance_id}`;
    ids.add(item.instance_id);
  }
  for (let i = 0; i < raw.run_summaries.length; i++) {
    const err = validateRunSummaryItem(raw.run_summaries[i], i);
    if (err) return err;
  }
  const summaryIds = new Set();
  for (const item of raw.run_summaries) {
    if (summaryIds.has(item.summary_id)) return `summary_id 重复：${item.summary_id}`;
    summaryIds.add(item.summary_id);
  }
  return null;
}

function storePath(growthDataDir) {
  return path.join(growthDataDir, SCENE_INSTANCES_FILE);
}

/**
 * 严格只读场景实例文件（无任何副作用）。
 * @returns {{present:false,instances:[],run_summaries:[]}|{present:true,instances:object[],run_summaries:object[]}}
 */
function readStoreStrict(growthDataDir) {
  const file = storePath(growthDataDir);
  if (!fs.existsSync(file)) return { present: false, instances: [], run_summaries: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw erasureError('ERR_STORAGE_CORRUPT', 'scene-instances.json 无法解析：' + e.message);
  }
  const err = validateStoreEnvelope(raw);
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', err);
  return { present: true, instances: raw.instances, run_summaries: raw.run_summaries };
}

/** plan 时全量快照（实例无 TTL，因此没有 expired 概念）。 */
function snapshotInstanceIds(growthDataDir) {
  const { present, instances, run_summaries } = readStoreStrict(growthDataDir);
  if (!present) return { file_present: false, instance_ids: [], summary_count: 0 };
  return {
    file_present: true,
    instance_ids: instances.map((item) => item.instance_id),
    summary_count: run_summaries.length,
  };
}

/**
 * 实例引用的对象 ID 全集（子集归属依据）：资料授权 document_id、成果引用三类 ID。
 * 能力 ID 不是正式对象，不参与擦除归属。id 统一小写比较。
 */
function instanceReferences(instance) {
  const refs = [];
  for (const item of instance.material_authorizations || []) {
    if (item && item.document_id) refs.push(item.document_id);
  }
  const outcome = instance.outcome_refs || {};
  for (const id of outcome.action_ids || []) refs.push(id);
  for (const id of outcome.reflection_ids || []) refs.push(id);
  for (const id of outcome.knowledge_ids || []) refs.push(id);
  return refs.map((id) => String(id).toLowerCase());
}

/** 严格校验后原子重写信封（tmp→fsync→回读→rename→父目录 fsync）。 */
function rewriteStoreStrict(growthDataDir, instances, runSummaries) {
  const envelope = { schema_version: 1, instances, run_summaries: runSummaries };
  const err = validateStoreEnvelope(envelope);
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', '待写场景实例文件不合法：' + err);
  writeFileAtomicFsync(storePath(growthDataDir), JSON.stringify(envelope, null, 2));
}

function assertUuidSet(ids, label) {
  if (!Array.isArray(ids)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 必须是数组');
  for (const id of ids) {
    if (!isUuid(id)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 含非 UUID：' + String(id));
  }
}

/**
 * subset_filter 执行：按冻结 planned instance_id 过滤删除实例，并连带删除其运行摘要。
 * 成功判定 deleted_ids + already_absent_ids 恰为 planned_ids；
 * plan 时文件在、执行时缺失且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）。
 */
function applySubsetFilter(growthDataDir, plannedIds) {
  assertUuidSet(plannedIds, 'planned_ids');
  const planned = [...new Set(plannedIds)];
  const { present, instances, run_summaries } = readStoreStrict(growthDataDir);
  if (!present) {
    if (planned.length === 0) {
      return { file_present: false, deleted_ids: [], already_absent_ids: [], deleted_summary_ids: [] };
    }
    throw erasureError(
      'ERR_ERASURE_DRAFTS_DRIFT',
      'plan 时场景实例文件存在但执行时缺失，且 planned_ids 非空，进入 recovery，不猜写文件',
    );
  }
  const presentIds = new Set(instances.map((item) => item.instance_id));
  const deletedIds = [];
  const alreadyAbsentIds = [];
  for (const id of planned) {
    if (presentIds.has(id)) deletedIds.push(id);
    else alreadyAbsentIds.push(id);
  }
  const deletedSet = new Set(deletedIds);
  const deletedSummaryIds = [];
  if (deletedIds.length > 0) {
    const remainingInstances = instances.filter((item) => !deletedSet.has(item.instance_id));
    const remainingSummaries = [];
    for (const summary of run_summaries) {
      if (deletedSet.has(summary.instance_id)) deletedSummaryIds.push(summary.summary_id);
      else remainingSummaries.push(summary);
    }
    rewriteStoreStrict(growthDataDir, remainingInstances, remainingSummaries);
  }
  return {
    file_present: true,
    deleted_ids: deletedIds,
    already_absent_ids: alreadyAbsentIds,
    deleted_summary_ids: deletedSummaryIds,
  };
}

/** global_file_delete 执行：unlink 整个文件 + 父目录 fsync，幂等成功。 */
function applyGlobalFileDelete(growthDataDir) {
  const file = storePath(growthDataDir);
  const presentBefore = fs.existsSync(file);
  const deleted = removeFileAtomic(file);
  if (!deleted && presentBefore) {
    throw erasureError('ERR_WRITE_FAILED', 'scene-instances.json 删除失败（global 闭包未完成）');
  }
  if (presentBefore) fsyncDir(growthDataDir);
  return { deleted, file_present_before: presentBefore };
}

module.exports = {
  SCENE_INSTANCES_FILE,
  SCENE_INSTANCES_MAX,
  SCENE_RUN_SUMMARIES_MAX,
  INSTANCE_KEYS,
  RUN_SUMMARY_KEYS,
  SCOPE_SUMMARY_KEYS,
  EXTERNAL_EVIDENCE_KEYS,
  SOURCE_CONTEXT_KEYS,
  MODEL_CONTEXT_KEYS,
  MODEL_AUTH_KEYS,
  validateInstanceItem,
  validateRunSummaryItem,
  validateStoreEnvelope,
  storePath,
  readStoreStrict,
  snapshotInstanceIds,
  instanceReferences,
  rewriteStoreStrict,
  applySubsetFilter,
  applyGlobalFileDelete,
};
