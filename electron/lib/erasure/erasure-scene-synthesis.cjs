'use strict';
/**
 * P8：growth-data/scene-synthesis.json 严格读写与汇总擦除收敛
 * （契约 docs/MULTI-SCENE-SYNTHESIS-CONTRACT.md v1；对齐 erasure-capability-evidence.cjs 的 D3b 纪律）。
 *
 * 擦除协调器只允许引用本模块：
 *  - readSynthesesStrict：文件不存在→{present:false,syntheses:[]}；JSON 损坏/信封形状错/
 *    条目字段集合错一律 ERR_STORAGE_CORRUPT fail-closed，绝不自动重写或修复；
 *  - 汇总**无 TTL**（用户问过的问题不是临时物），所以没有 TTL 排除；
 *  - 归属依据（synthesisReferences）：**只有** `instance_ids`。汇总是一份「跨场景的观察」，
 *    场景被擦才谈得上这份观察还在不在；
 *  - 三类动作分开，不混：
 *      1) dropErasedInstances：场景被擦 → 摘掉对应视角卡与 instance_ids；剩余视角 <2
 *         则整份汇总删除（只剩一个场景的「多视角汇总」不再成立，留着是骗自己）；
 *      2) scrubErasedObjects：被擦对象出现在 evidence/judgment 里 → 清掉 title 与
 *         summary_excerpt（**不能让被擦内容的文本在本文件里存活**），引用本身留着，
 *         读取时判 invalid 并只说原因；
 *      3) applySubsetFilter / applyGlobalFileDelete：整份删除与整文件删除。
 *  - 只收结构化 ID——禁止读 question_text / adoption_note / title / summary_excerpt 自由文本。
 *
 * 本模块不做任何业务写路径；应用侧 CRUD 在 electron/lib/scene/scene-synthesis.cjs，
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

const SCENE_SYNTHESIS_FILE = 'scene-synthesis.json';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** 汇总记录固定键（与 kernel SceneSynthesisSchema 一致），未知键拒绝 */
const SYNTHESIS_KEYS = [
  'synthesis_id',
  'question_text',
  'question_id',
  'instance_ids',
  // 用户为这个问题指定的「每个场景用哪一次运行」。是用户判断，不是可推导事实，
  // 因此必须落盘；缺了它冷重启后就只能退回「自动挑最近一次」，那等于替用户改主意。
  'run_bindings',
  'views',
  // P8 第四轮：按 {instance_id, run_id} 归档的历史快照，换绑往返后绑回靠它恢复。
  // 旧档没有此字段，readSynthesesStrict 读时补 default([]) 后统一校验与写回。
  'snapshot_archive',
  'adopted_refs',
  'adoption_note',
  'revision',
  'refreshed_at',
  'created_at',
  'updated_at',
];
/** 归档条目固定键（与 kernel SynthesisSnapshotArchiveEntrySchema 一致） */
const ARCHIVE_ENTRY_KEYS = ['instance_id', 'run_id', 'view', 'archived_at'];
/** P8 第四轮之前的旧档没有 snapshot_archive：校验时允许这套旧键集合，读时不猜写。 */
const SYNTHESIS_LEGACY_KEYS = SYNTHESIS_KEYS.filter((k) => k !== 'snapshot_archive');
/** 视角卡恰好 14 个固定键（与 kernel SynthesisViewSchema 一致） */
const VIEW_KEYS = [
  'view_id',
  'instance_id',
  'instance_title',
  'run_id',
  'run_status',
  'started_at',
  'finished_at',
  'receipt_available',
  'evidence',
  'judgment',
  'limitation',
  'unavailable_reason',
];
const LIMITATION_KEYS = [
  'delivered_count',
  'blocked_count',
  'filtered_out_count',
  'permission_denied_count',
  'invoked_capability_ids',
  'error_code',
  'note',
];
const EVIDENCE_KEYS = ['object_id', 'object_type', 'title', 'state', 'invalid_reason'];
const JUDGMENT_KEYS = [
  'candidate_id',
  'statement_kind',
  'title',
  'summary_excerpt',
  'source_object_ids',
  'state',
  'invalid_reason',
  'judgment_source',
];
const ADOPTED_KEYS = ['view_id', 'kind', 'ref_id'];
const BINDING_KEYS = ['instance_id', 'run_id', 'bound_at'];

const REF_STATES = ['live', 'invalid'];
const INVALID_REASONS = ['object_removed', 'object_inactive', 'sources_removed'];
const UNAVAILABLE_REASONS = ['no_run', 'run_unbound', 'instance_missing', 'instance_closed'];
const JUDGMENT_SOURCES = ['live', 'snapshot'];

const MAX_SYNTHESES = 50;
const MAX_VIEWS = 4;
const MAX_EVIDENCE = 40;
const MAX_JUDGMENT = 20;
const MAX_ADOPTED = 60;
const MAX_SOURCE_REFS = 20;
const MAX_ARCHIVE = 20;

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}
function isIso(v) {
  return typeof v === 'string' && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
}
function isIsoOrNull(v) {
  return v === null || isIso(v);
}
function hasExactKeys(obj, keys) {
  const actual = Object.keys(obj).sort();
  const expected = keys.slice().sort();
  if (actual.length !== expected.length) return false;
  return actual.every((k, i) => k === expected[i]);
}
function isNonNegInt(v) {
  return Number.isInteger(v) && v >= 0;
}

function validateEvidence(entry, i) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `evidence[${i}] 必须是对象`;
  if (!hasExactKeys(entry, EVIDENCE_KEYS)) {
    return `evidence[${i}] 字段集合非法（必须恰好 ${EVIDENCE_KEYS.length} 个固定键，未知键拒绝）`;
  }
  if (!isUuid(entry.object_id)) return `evidence[${i}].object_id 必须是 UUID`;
  if (typeof entry.object_type !== 'string' || entry.object_type.length < 1 || entry.object_type.length > 40) {
    return `evidence[${i}].object_type 必须是 1..40 字符`;
  }
  if (typeof entry.title !== 'string' || entry.title.length > 200) return `evidence[${i}].title 必须是 ≤200 字符`;
  if (!REF_STATES.includes(entry.state)) return `evidence[${i}].state 非法`;
  if (entry.invalid_reason !== null && !INVALID_REASONS.includes(entry.invalid_reason)) {
    return `evidence[${i}].invalid_reason 非法`;
  }
  return null;
}

function validateJudgment(entry, i) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `judgment[${i}] 必须是对象`;
  if (!hasExactKeys(entry, JUDGMENT_KEYS)) {
    return `judgment[${i}] 字段集合非法（必须恰好 ${JUDGMENT_KEYS.length} 个固定键，未知键拒绝）`;
  }
  if (typeof entry.candidate_id !== 'string' || entry.candidate_id.length < 1 || entry.candidate_id.length > 80) {
    return `judgment[${i}].candidate_id 必须是 1..80 字符`;
  }
  if (
    typeof entry.statement_kind !== 'string' ||
    entry.statement_kind.length < 1 ||
    entry.statement_kind.length > 40
  ) {
    return `judgment[${i}].statement_kind 必须是 1..40 字符`;
  }
  if (typeof entry.title !== 'string' || entry.title.length > 200) return `judgment[${i}].title 必须是 ≤200 字符`;
  if (typeof entry.summary_excerpt !== 'string' || entry.summary_excerpt.length > 400) {
    return `judgment[${i}].summary_excerpt 必须是 ≤400 字符`;
  }
  if (!Array.isArray(entry.source_object_ids) || entry.source_object_ids.length > MAX_SOURCE_REFS) {
    return `judgment[${i}].source_object_ids 必须是 ≤${MAX_SOURCE_REFS} 的数组`;
  }
  for (const id of entry.source_object_ids) {
    if (!isUuid(id)) return `judgment[${i}].source_object_ids 含非 UUID`;
  }
  if (!REF_STATES.includes(entry.state)) return `judgment[${i}].state 非法`;
  if (entry.invalid_reason !== null && !INVALID_REASONS.includes(entry.invalid_reason)) {
    return `judgment[${i}].invalid_reason 非法`;
  }
  if (!JUDGMENT_SOURCES.includes(entry.judgment_source)) return `judgment[${i}].judgment_source 非法`;
  return null;
}

function validateLimitation(lim, i) {
  if (!lim || typeof lim !== 'object' || Array.isArray(lim)) return `views[${i}].limitation 必须是对象`;
  if (!hasExactKeys(lim, LIMITATION_KEYS)) {
    return `views[${i}].limitation 字段集合非法（必须恰好 ${LIMITATION_KEYS.length} 个固定键）`;
  }
  for (const k of ['delivered_count', 'blocked_count', 'filtered_out_count', 'permission_denied_count']) {
    if (!isNonNegInt(lim[k])) return `views[${i}].limitation.${k} 必须是非负整数`;
  }
  if (!Array.isArray(lim.invoked_capability_ids) || lim.invoked_capability_ids.length > 20) {
    return `views[${i}].limitation.invoked_capability_ids 非法`;
  }
  for (const id of lim.invoked_capability_ids) {
    if (typeof id !== 'string' || id.length < 1 || id.length > 120) {
      return `views[${i}].limitation.invoked_capability_ids 含非法值`;
    }
  }
  if (lim.error_code !== null && (typeof lim.error_code !== 'string' || lim.error_code.length > 120)) {
    return `views[${i}].limitation.error_code 非法`;
  }
  if (lim.note !== null && (typeof lim.note !== 'string' || lim.note.length > 500)) {
    return `views[${i}].limitation.note 非法`;
  }
  return null;
}

function validateView(view, i) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) return `views[${i}] 必须是对象`;
  if (!hasExactKeys(view, VIEW_KEYS)) {
    return `views[${i}] 字段集合非法（必须恰好 ${VIEW_KEYS.length} 个固定键，未知键拒绝）`;
  }
  if (!isUuid(view.view_id)) return `views[${i}].view_id 必须是 UUID`;
  if (!isUuid(view.instance_id)) return `views[${i}].instance_id 必须是 UUID`;
  if (typeof view.instance_title !== 'string' || view.instance_title.length > 200) {
    return `views[${i}].instance_title 必须是 ≤200 字符`;
  }
  if (view.run_id !== null && (typeof view.run_id !== 'string' || view.run_id.length > 120)) {
    return `views[${i}].run_id 非法`;
  }
  if (view.run_status !== null && (typeof view.run_status !== 'string' || view.run_status.length > 40)) {
    return `views[${i}].run_status 非法`;
  }
  if (!isIsoOrNull(view.started_at)) return `views[${i}].started_at 必须是 ISO 或 null`;
  if (!isIsoOrNull(view.finished_at)) return `views[${i}].finished_at 必须是 ISO 或 null`;
  if (typeof view.receipt_available !== 'boolean') return `views[${i}].receipt_available 必须是布尔`;
  if (!Array.isArray(view.evidence) || view.evidence.length > MAX_EVIDENCE) {
    return `views[${i}].evidence 必须是 ≤${MAX_EVIDENCE} 的数组`;
  }
  for (let j = 0; j < view.evidence.length; j += 1) {
    const err = validateEvidence(view.evidence[j], j);
    if (err) return `views[${i}].${err}`;
  }
  if (!Array.isArray(view.judgment) || view.judgment.length > MAX_JUDGMENT) {
    return `views[${i}].judgment 必须是 ≤${MAX_JUDGMENT} 的数组`;
  }
  for (let j = 0; j < view.judgment.length; j += 1) {
    const err = validateJudgment(view.judgment[j], j);
    if (err) return `views[${i}].${err}`;
  }
  const limErr = validateLimitation(view.limitation, i);
  if (limErr) return limErr;
  if (view.unavailable_reason !== null && !UNAVAILABLE_REASONS.includes(view.unavailable_reason)) {
    return `views[${i}].unavailable_reason 非法`;
  }
  return null;
}

/** 归档条目：外层固定键 + 内嵌一整张合法视角卡。 */
function validateArchiveEntry(entry, i) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return `snapshot_archive[${i}] 必须是对象`;
  }
  if (!hasExactKeys(entry, ARCHIVE_ENTRY_KEYS)) {
    return `snapshot_archive[${i}] 字段集合非法（必须恰好 ${ARCHIVE_ENTRY_KEYS.length} 个固定键）`;
  }
  if (!isUuid(entry.instance_id)) return `snapshot_archive[${i}].instance_id 必须是 UUID`;
  if (typeof entry.run_id !== 'string' || entry.run_id.length < 1 || entry.run_id.length > 120) {
    return `snapshot_archive[${i}].run_id 必须是 1..120 字符`;
  }
  if (!isIso(entry.archived_at)) return `snapshot_archive[${i}].archived_at 必须是 ISO 时间`;
  // 内嵌视角卡：validateView 的错误前缀是 views[i]，这里改成归档路径便于定位。
  const viewErr = validateView(entry.view, i);
  if (viewErr) return `snapshot_archive[${i}].${viewErr}`;
  return null;
}

function validateSynthesis(entry, i) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `syntheses[${i}] 必须是对象`;
  // 新旧两套键集合都接受：旧档缺 snapshot_archive（readSynthesesStrict 读时补默认），
  // 新档必须有。除此之外任何未知键/缺键仍拒绝。
  if (!hasExactKeys(entry, SYNTHESIS_KEYS) && !hasExactKeys(entry, SYNTHESIS_LEGACY_KEYS)) {
    return `syntheses[${i}] 字段集合非法（必须恰好 ${SYNTHESIS_KEYS.length} 个固定键，未知键拒绝）`;
  }
  if (!isUuid(entry.synthesis_id)) return `syntheses[${i}].synthesis_id 必须是 UUID`;
  if (
    typeof entry.question_text !== 'string' ||
    entry.question_text.length < 1 ||
    entry.question_text.length > 500
  ) {
    return `syntheses[${i}].question_text 必须是 1..500 字符`;
  }
  if (entry.question_id !== null && !isUuid(entry.question_id)) {
    return `syntheses[${i}].question_id 必须是 UUID 或 null`;
  }
  if (
    !Array.isArray(entry.instance_ids) ||
    entry.instance_ids.length < 2 ||
    entry.instance_ids.length > MAX_VIEWS
  ) {
    return `syntheses[${i}].instance_ids 必须是 2..${MAX_VIEWS} 个`;
  }
  for (const id of entry.instance_ids) {
    if (!isUuid(id)) return `syntheses[${i}].instance_ids 含非 UUID`;
  }
  if (!Array.isArray(entry.run_bindings) || entry.run_bindings.length > MAX_VIEWS) {
    return `syntheses[${i}].run_bindings 必须是 ≤${MAX_VIEWS} 的数组`;
  }
  const boundInstances = new Set();
  for (const binding of entry.run_bindings) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
      return `syntheses[${i}].run_bindings 含非对象`;
    }
    if (!hasExactKeys(binding, BINDING_KEYS)) {
      return `syntheses[${i}].run_bindings 字段集合非法（必须恰好 ${BINDING_KEYS.length} 个固定键）`;
    }
    if (!isUuid(binding.instance_id)) {
      return `syntheses[${i}].run_bindings.instance_id 必须是 UUID`;
    }
    if (!entry.instance_ids.includes(binding.instance_id)) {
      return `syntheses[${i}].run_bindings.instance_id 不在 instance_ids 里`;
    }
    if (boundInstances.has(binding.instance_id)) {
      return `syntheses[${i}].run_bindings 同一个场景绑定了两次`;
    }
    boundInstances.add(binding.instance_id);
    if (typeof binding.run_id !== 'string' || binding.run_id.length < 1 || binding.run_id.length > 120) {
      return `syntheses[${i}].run_bindings.run_id 必须是 1..120 字符`;
    }
    if (!isIso(binding.bound_at)) {
      return `syntheses[${i}].run_bindings.bound_at 必须是 ISO 时间`;
    }
  }
  if (!Array.isArray(entry.views) || entry.views.length > MAX_VIEWS) {
    return `syntheses[${i}].views 必须是 ≤${MAX_VIEWS} 的数组`;
  }
  for (let j = 0; j < entry.views.length; j += 1) {
    const err = validateView(entry.views[j], j);
    if (err) return `syntheses[${i}].${err}`;
  }
  // 新档才有 snapshot_archive；旧档缺该键时按空处理（校验接受，后续写回会补上）。
  if (entry.snapshot_archive !== undefined) {
    if (!Array.isArray(entry.snapshot_archive) || entry.snapshot_archive.length > MAX_ARCHIVE) {
      return `syntheses[${i}].snapshot_archive 必须是 ≤${MAX_ARCHIVE} 的数组`;
    }
    const seenArchive = new Set();
    for (let j = 0; j < entry.snapshot_archive.length; j += 1) {
      const err = validateArchiveEntry(entry.snapshot_archive[j], j);
      if (err) return `syntheses[${i}].${err}`;
      const a = entry.snapshot_archive[j];
      const key = `${a.instance_id}:${a.run_id}`;
      if (seenArchive.has(key)) return `syntheses[${i}].snapshot_archive 同一运行归档了两次：${key}`;
      seenArchive.add(key);
    }
  }
  if (!Array.isArray(entry.adopted_refs) || entry.adopted_refs.length > MAX_ADOPTED) {
    return `syntheses[${i}].adopted_refs 必须是 ≤${MAX_ADOPTED} 的数组`;
  }
  for (const ref of entry.adopted_refs) {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
      return `syntheses[${i}].adopted_refs 含非对象`;
    }
    if (!hasExactKeys(ref, ADOPTED_KEYS)) return `syntheses[${i}].adopted_refs 字段集合非法`;
    if (!isUuid(ref.view_id)) return `syntheses[${i}].adopted_refs.view_id 必须是 UUID`;
    if (ref.kind !== 'evidence' && ref.kind !== 'judgment') {
      return `syntheses[${i}].adopted_refs.kind 非法`;
    }
    if (typeof ref.ref_id !== 'string' || ref.ref_id.length < 1 || ref.ref_id.length > 120) {
      return `syntheses[${i}].adopted_refs.ref_id 非法`;
    }
  }
  if (typeof entry.adoption_note !== 'string' || entry.adoption_note.length > 2000) {
    return `syntheses[${i}].adoption_note 必须是 ≤2000 字符`;
  }
  if (!Number.isInteger(entry.revision) || entry.revision < 1) return `syntheses[${i}].revision 必须 ≥1`;
  if (!isIso(entry.refreshed_at)) return `syntheses[${i}].refreshed_at 必须是 ISO 时间`;
  if (!isIso(entry.created_at)) return `syntheses[${i}].created_at 必须是 ISO 时间`;
  if (!isIso(entry.updated_at)) return `syntheses[${i}].updated_at 必须是 ISO 时间`;
  return null;
}

/** 严格校验信封；返回错误描述或 null */
function validateEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '信封必须是对象';
  if (!hasExactKeys(raw, ['schema_version', 'syntheses'])) {
    return '信封字段集合非法（只允许 schema_version 与 syntheses）';
  }
  if (raw.schema_version !== 1) return 'schema_version 必须是 1';
  if (!Array.isArray(raw.syntheses) || raw.syntheses.length > MAX_SYNTHESES) {
    return `syntheses 必须是 ≤${MAX_SYNTHESES} 的数组`;
  }
  for (let i = 0; i < raw.syntheses.length; i += 1) {
    const err = validateSynthesis(raw.syntheses[i], i);
    if (err) return err;
  }
  return null;
}

function synthesesPath(growthDataDir) {
  return path.join(growthDataDir, SCENE_SYNTHESIS_FILE);
}

/** 严格读取；不存在→{present:false,syntheses:[]}；任何损坏 fail-closed */
function readSynthesesStrict(growthDataDir) {
  const file = synthesesPath(growthDataDir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { present: false, syntheses: [] };
    throw erasureError('ERR_STORAGE_CORRUPT', 'scene-synthesis.json 无法读取：' + e.message);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw erasureError('ERR_STORAGE_CORRUPT', 'scene-synthesis.json 无法解析：' + e.message);
  }
  // P8 第四轮：本闭包必须字节保真读，绝不在读时为旧档补 snapshot_archive。
  // 原因：擦除的 plan 承诺与 apply 后 reverify 都基于读到的对象算字节承诺；
  // 读时补 default 会让 apply 把"补过的对象"写回磁盘，reverify 的承诺对不上，
  // 收敛卡在 persistent、维护门无法释放（p22 S6 实测稳定复现 ERR_ERASURE_IN_PROGRESS）。
  // 旧档兼容改由两处承担：validateSynthesis 接受无 snapshot_archive 的旧键集；
  // kernel 的 apply* 与业务侧读取一律对缺失字段按空数组处理，任何写操作会自然补全。
  const err = validateEnvelope(raw);
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', err);
  return { present: true, syntheses: raw.syntheses };
}

/** plan 时全量快照（无 TTL：汇总不是临时物，全部在盘记录都算存活） */
function snapshotSynthesisIds(growthDataDir) {
  const { present, syntheses } = readSynthesesStrict(growthDataDir);
  if (!present) return { file_present: false, live_ids: [], expired_count: 0 };
  return { file_present: true, live_ids: syntheses.map((s) => s.synthesis_id), expired_count: 0 };
}

/**
 * 归属依据：**只有** `instance_ids`。
 *
 * 汇总是一份「跨场景的观察」，它的存在前提是那几个场景。被擦对象出现在
 * evidence / judgment 里只做 scrub（清文本），不作为删除依据——一条证据没了
 * 不代表用户不想要这份汇总。只收结构化 ID，禁止读自由文本。
 */
function synthesisReferences(synthesis) {
  const refs = [];
  if (synthesis && Array.isArray(synthesis.instance_ids)) {
    for (const id of synthesis.instance_ids) if (id) refs.push(id);
  }
  return refs.map((id) => String(id).toLowerCase());
}

/** 严格校验后原子重写信封（tmp→fsync→回读→rename→父目录 fsync） */
function rewriteSynthesesStrict(growthDataDir, syntheses) {
  const err = validateEnvelope({ schema_version: 1, syntheses });
  if (err) throw erasureError('ERR_STORAGE_CORRUPT', '待写汇总列表不合法：' + err);
  writeFileAtomicFsync(
    synthesesPath(growthDataDir),
    JSON.stringify({ schema_version: 1, syntheses }, null, 2),
  );
}

/**
 * 场景被擦 → 摘掉对应视角卡与 instance_ids。
 *
 * 剩余场景 <2 时整份汇总删除：只剩一个场景的「多视角汇总」不再成立，
 * 留着会让用户以为还有别的视角可看。返回 `{dropped_syntheses, dropped_views}`。
 */
function dropErasedInstances(growthDataDir, removedInstanceIds) {
  const gone = new Set(
    (Array.isArray(removedInstanceIds) ? removedInstanceIds : []).map((v) => String(v).toLowerCase()),
  );
  if (gone.size === 0) return { dropped_syntheses: 0, dropped_views: 0 };
  const { present, syntheses } = readSynthesesStrict(growthDataDir);
  if (!present) return { dropped_syntheses: 0, dropped_views: 0 };
  const now = new Date().toISOString();
  let droppedSyntheses = 0;
  let droppedViews = 0;
  const kept = [];
  for (const s of syntheses) {
    const keptInstanceIds = (s.instance_ids || []).filter((id) => !gone.has(String(id).toLowerCase()));
    if (keptInstanceIds.length === s.instance_ids.length) {
      kept.push(s);
      continue;
    }
    const keptViews = (s.views || []).filter(
      (v) => v && !gone.has(String(v.instance_id).toLowerCase()),
    );
    droppedViews += (s.views || []).length - keptViews.length;
    if (keptInstanceIds.length < 2) {
      droppedSyntheses += 1;
      continue;
    }
    // 采纳集合里指向被摘视角的条目一并去掉（那条视角已经不在，留着是悬挂引用）。
    const keptViewIds = new Set(keptViews.map((v) => v.view_id));
    kept.push({
      ...s,
      instance_ids: keptInstanceIds,
      // 场景被擦，它那条运行绑定也一并摘掉：留着就是指向不存在场景的悬挂引用。
      run_bindings: (s.run_bindings || []).filter(
        (b) => b && !gone.has(String(b.instance_id).toLowerCase()),
      ),
      views: keptViews,
      // 归档里属于被擦场景的快照同步摘除：留着就是能凭空复活一个已不存在场景的旧内容。
      snapshot_archive: (s.snapshot_archive || []).filter(
        (a) => a && !gone.has(String(a.instance_id).toLowerCase()),
      ),
      adopted_refs: (s.adopted_refs || []).filter((ref) => keptViewIds.has(ref.view_id)),
      revision: (s.revision || 1) + 1,
      updated_at: now,
    });
  }
  if (droppedSyntheses > 0 || droppedViews > 0) rewriteSynthesesStrict(growthDataDir, kept);
  return { dropped_syntheses: droppedSyntheses, dropped_views: droppedViews };
}

/**
 * 被擦对象出现在视角卡里 → 清掉它自己的文本（title / summary_excerpt）。
 *
 * 这一条是擦除纪律的核心：**不能让被擦内容的文本在本文件里存活**。
 * 引用（object_id / source_object_ids）留着，读取时判 invalid 并只说原因，
 * 用户仍能看出「这里原本有一条，现在没了」，但看不到任何原文。
 * 返回 `{changed_syntheses, scrubbed_refs}`。
 */
/** 清洗一张视角卡里被擦对象的文本（引用保留、原文清空）；返回 {view, touched}。 */
function scrubViewText(view, gone) {
  let touched = 0;
  const evidence = (view.evidence || []).map((ref) => {
    if (!gone.has(String(ref.object_id).toLowerCase())) return ref;
    if (ref.title === '') return ref;
    touched += 1;
    return { ...ref, title: '', state: 'invalid', invalid_reason: 'object_removed' };
  });
  const judgment = (view.judgment || []).map((item) => {
    const hit = (item.source_object_ids || []).some((id) => gone.has(String(id).toLowerCase()));
    if (!hit) return item;
    if (item.summary_excerpt === '' && item.title === '') return item;
    touched += 1;
    return { ...item, title: '', summary_excerpt: '' };
  });
  return { view: { ...view, evidence, judgment }, touched };
}

function scrubErasedObjects(growthDataDir, removedObjectIds) {
  const gone = new Set(
    (Array.isArray(removedObjectIds) ? removedObjectIds : []).map((v) => String(v).toLowerCase()),
  );
  if (gone.size === 0) return { changed_syntheses: 0, scrubbed_refs: 0 };
  const { present, syntheses } = readSynthesesStrict(growthDataDir);
  if (!present) return { changed_syntheses: 0, scrubbed_refs: 0 };
  const now = new Date().toISOString();
  let changedSyntheses = 0;
  let scrubbedRefs = 0;
  const next = syntheses.map((s) => {
    let touched = 0;
    const views = (s.views || []).map((view) => {
      const r = scrubViewText(view, gone);
      touched += r.touched;
      return r.view;
    });
    // 归档快照里的视角卡同样是被持久化保存的文本——被擦对象不能在这里复活原文。
    const snapshotArchive = (s.snapshot_archive || []).map((entry) => {
      const r = scrubViewText(entry.view, gone);
      touched += r.touched;
      return r.touched === 0 ? entry : { ...entry, view: r.view };
    });
    if (touched === 0) return s;
    changedSyntheses += 1;
    scrubbedRefs += touched;
    return { ...s, views, snapshot_archive: snapshotArchive, revision: (s.revision || 1) + 1, updated_at: now };
  });
  if (changedSyntheses > 0) rewriteSynthesesStrict(growthDataDir, next);
  return { changed_syntheses: changedSyntheses, scrubbed_refs: scrubbedRefs };
}

function assertUuidSet(ids, label) {
  if (!Array.isArray(ids)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 必须是数组');
  for (const id of ids) {
    if (!isUuid(id)) throw erasureError('ERR_ERASURE_DRAFTS_PLAN_INVALID', label + ' 含非 UUID：' + String(id));
  }
}

/**
 * subset_filter 执行：按冻结 planned synthesis_id 过滤删除。
 * 成功判定 deleted_ids + already_absent_ids 恰为 planned_ids；
 * plan 时文件在、执行时缺失且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT（recovery）。
 */
function applySubsetFilter(growthDataDir, plannedIds) {
  assertUuidSet(plannedIds, 'planned_ids');
  const planned = [...new Set(plannedIds)];
  const { present, syntheses } = readSynthesesStrict(growthDataDir);
  if (!present) {
    if (planned.length === 0) {
      return { file_present: false, deleted_ids: [], already_absent_ids: [] };
    }
    throw erasureError(
      'ERR_ERASURE_DRAFTS_DRIFT',
      'plan 时汇总文件存在但执行时缺失，且 planned_ids 非空，进入 recovery，不猜写文件',
    );
  }
  const presentIds = new Set(syntheses.map((s) => s.synthesis_id));
  const deletedIds = [];
  const alreadyAbsentIds = [];
  for (const id of planned) {
    if (presentIds.has(id)) deletedIds.push(id);
    else alreadyAbsentIds.push(id);
  }
  if (deletedIds.length > 0) {
    const deletedSet = new Set(deletedIds);
    rewriteSynthesesStrict(
      growthDataDir,
      syntheses.filter((s) => !deletedSet.has(s.synthesis_id)),
    );
  }
  return { file_present: true, deleted_ids: deletedIds, already_absent_ids: alreadyAbsentIds };
}

/** global_file_delete 执行：unlink 整个文件 + 父目录 fsync，幂等成功。 */
function applyGlobalFileDelete(growthDataDir) {
  const file = synthesesPath(growthDataDir);
  const presentBefore = fs.existsSync(file);
  const deleted = removeFileAtomic(file);
  if (!deleted && presentBefore) {
    throw erasureError('ERR_WRITE_FAILED', 'scene-synthesis.json 删除失败（global 闭包未完成）');
  }
  if (presentBefore) fsyncDir(growthDataDir);
  return { deleted, file_present_before: presentBefore };
}

module.exports = {
  SCENE_SYNTHESIS_FILE,
  SYNTHESIS_KEYS,
  SYNTHESIS_LEGACY_KEYS,
  VIEW_KEYS,
  ARCHIVE_ENTRY_KEYS,
  MAX_SYNTHESES,
  MAX_VIEWS,
  MAX_ARCHIVE,
  validateEnvelope,
  validateSynthesis,
  validateView,
  synthesesPath,
  readSynthesesStrict,
  snapshotSynthesisIds,
  synthesisReferences,
  rewriteSynthesesStrict,
  dropErasedInstances,
  scrubErasedObjects,
  applySubsetFilter,
  applyGlobalFileDelete,
};
