'use strict';
/**
 * legacy → staging 逐条转换器（M3·D2-2，D2 v0.2 §6/§8/§12）。
 *
 * 原则：
 *  - renderer 提交一律不可信：每条都过内核 AnyObjectSchema 重校验，敏感等级由内核决定（转换器不抬不降）；
 *  - 已知字段映射进 staging 对象；未知字段剥离进 quarantine（绝不静默丢弃、也不进正式对象）；
 *  - 每条产出独立 MigrationProvenanceRecord（只存校验与映射，不复制正文，不污染对象本体/内容指纹）；
 *  - 旧事件严格保留物理顺序，live 侧只留最小审计字段，正文进独立 content archive（D3a 再转双体），
 *    不按时间戳重排、不重放覆盖对象当前态。
 */
const B = require('../../vendor/kernel-main.cjs');

const TRANSFORM_VERSION = 'gp-legacy-transform-v1';
const LEGACY_SOURCE_SCHEMA = 'gp-localstorage-v0';

function issueReason(issues) {
  return (issues || []).some((i) => i.code === 'invalid_enum_value' || i.code === 'invalid_type')
    ? 'invalid_enum'
    : 'schema_invalid';
}

/** 取该类型 schema 的已知字段名（zod shape；取不到时退回解析结果键集） */
function knownFieldsFor(type) {
  const schema = B.ObjectSchemas && B.ObjectSchemas[type];
  const shape = schema && (schema.shape || (schema._def && schema._def.shape));
  if (shape && typeof shape === 'object') return new Set(Object.keys(shape));
  return null;
}

/**
 * 转换一条候选对象。
 * @returns {{result:'migrated'|'quarantined', object?, unknownFields?, issues?, provenance}}
 */
function convertLegacyObject(input, ctx) {
  const sourceKey = ctx.sourceKey;
  const migrationId = ctx.migrationId;
  const index = ctx.index;
  const at = ctx.at || new Date().toISOString();
  const baseProvenance = {
    provenance_id: require('crypto').randomUUID(),
    migration_id: migrationId,
    source_key: sourceKey,
    source_record_id: input && input.id != null ? String(input.id) : `#${index}`,
    target_record_id: null,
    source_schema_version: ctx.sourceSchemaVersion || LEGACY_SOURCE_SCHEMA,
    transform_version: TRANSFORM_VERSION,
    migrated_at: at,
  };

  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.type !== 'string') {
    return {
      result: 'quarantined',
      quarantine: {
        reason: 'schema_invalid', source_key: sourceKey,
        source_record_id: baseProvenance.source_record_id,
        note: '非对象或缺 type',
        payload: { index, typeofInput: typeof input },
      },
      provenance: Object.assign(baseProvenance, { source_checksum: null, result: 'quarantined', note: '非对象或缺 type' }),
    };
  }

  const normalized = B.normalizeLegacyObject({ ...input });
  let sourceChecksum;
  try { sourceChecksum = B.checksumOf(normalized); } catch { sourceChecksum = null; }

  const parsed = B.AnyObjectSchema.safeParse(normalized);
  if (!parsed.success) {
    const issues = (parsed.error.issues || []).map((i) => ({
      code: i.code, path: i.path.map(String).join('.'), message: i.message, // 不含 value，避免正文泄漏
    }));
    return {
      result: 'quarantined',
      quarantine: {
        reason: issueReason(parsed.error.issues), source_key: sourceKey,
        source_record_id: baseProvenance.source_record_id,
        note: 'schema 重校验失败：' + issues.slice(0, 3).map((i) => i.path).join(','),
        payload: { issues, raw_type: normalized.type }, // 隔离区密封保存，不进正式区
      },
      provenance: Object.assign(baseProvenance, {
        source_checksum: sourceChecksum, result: 'quarantined',
        note: issues.slice(0, 2).map((i) => `${i.path}:${i.code}`).join(';').slice(0, 160),
      }),
    };
  }

  const obj = parsed.data;
  const known = knownFieldsFor(obj.type) || new Set(Object.keys(obj));
  const unknownFields = {};
  for (const k of Object.keys(normalized)) {
    if (!known.has(k)) unknownFields[k] = normalized[k];
  }

  return {
    result: 'migrated',
    object: obj,
    unknownFields: Object.keys(unknownFields).length ? unknownFields : null,
    quarantine: Object.keys(unknownFields).length ? {
      reason: 'unknown_fields', source_key: sourceKey, source_record_id: String(obj.id),
      note: '未知字段已从正式对象剥离', payload: { type: obj.type, fields: unknownFields },
    } : null,
    provenance: Object.assign(baseProvenance, {
      target_record_id: String(obj.id),
      source_checksum: sourceChecksum, result: 'migrated',
    }),
  };
}

/**
 * 旧事件账本保序最小化。输入为 gp:event-ledger 的物理顺序数组；
 * 输出 { live: 最小 staging 事件（无 payload 正文）, archive: 正文归档条目（D3a 转双体）, dupes: 重复 ID }。
 */
function prepareLegacyEvents(rawEvents, ctx) {
  const at = (ctx && ctx.at) || new Date().toISOString();
  const list = Array.isArray(rawEvents) ? rawEvents : [];
  const seen = new Set();
  const live = [];
  const archive = [];
  const dupes = [];
  list.forEach((ev, physicalIndex) => {
    if (!ev || typeof ev !== 'object') {
      dupes.push({ physicalIndex, reason: 'non-object' });
      return;
    }
    const legacyId = ev.id || `legacy-idx-${physicalIndex}`;
    if (seen.has(legacyId)) {
      dupes.push({ legacy_event_id: legacyId, physicalIndex, reason: 'duplicate_event' });
      return;
    }
    seen.add(legacyId);
    let bodySha = null;
    try { bodySha = B.checksumOf(ev.payload || {}); } catch { bodySha = null; }
    live.push({
      legacy_event_id: legacyId,
      legacy_index: physicalIndex, // 原物理顺序，新 seq 在 cutover 时连续重分配
      event_type: ev.event_type || null,
      object_id: ev.object_id || null,
      object_type: ev.object_type || null,
      timestamp: ev.timestamp || null,
      actor: ev.actor || null,
      source: ev.source || null,
      has_payload: ev.payload != null,
      body_ref: ev.payload != null ? legacyId : null,
    });
    if (ev.payload != null) {
      archive.push({
        legacy_event_id: legacyId,
        legacy_index: physicalIndex,
        body_sha256: bodySha,
        payload: ev.payload, // 独立正文区，D3a 转可擦内容体；不进入 live
        captured_at: at,
      });
    }
  });
  return { live, archive, dupes };
}

/**
 * broken-link 交叉检测（对象全集就绪后）：
 * action.commitment_id 指向不存在的 commitment 等；返回 integrity_pending 清单，不删不补。
 */
function detectBrokenLinks(objects) {
  const byId = new Map(objects.map((o) => [String(o.id), o]));
  const pending = [];
  for (const o of objects) {
    const missing = [];
    if (o.type === 'action' && o.commitment_ref_id && !byId.has(String(o.commitment_ref_id))) {
      missing.push('commitment_ref_id:' + o.commitment_ref_id);
    }
    if (missing.length) {
      pending.push({
        record_id: String(o.id), type: o.type, missing_refs: missing,
        status: 'integrity_pending',
      });
    }
  }
  return pending;
}

module.exports = {
  TRANSFORM_VERSION,
  LEGACY_SOURCE_SCHEMA,
  convertLegacyObject,
  prepareLegacyEvents,
  detectBrokenLinks,
};
