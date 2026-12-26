'use strict';
/**
 * D3a-3-3B：B 类「既有三层影子」库的离线只读校验/晋升准备/缺失补建协调器（设计 v0.2.1 §5.2/§9，只准备、不激活）。
 *
 * 为什么不走正常业务 StorageAdapter：正常 JsonFileStorage 加载时对缺失影子已 fail-closed，
 * B 类恰恰要在「部分影子缺失、需要离线补建」的维护态工作，可能根本构造不出正常 adapter。
 * 因此本模块直接、只读地解析冻结的原始文件，调用 kernel bundle 的纯函数 planShadowPromotion，
 * 并把**仅缺失项（backfilled）**写入一个独立 staging 目录，供 D3a-3-4 唯一激活协调器消费。
 *
 * 严格边界（3-3B 不越界；hardening 后形成可验证信任边界）：
 *   - 只读源目录：绝不修改/删除/重命名任何源文件；规划前后各采一次源快照，读取窗口内任一源文件或
 *     storage-meta 的 generation/nextEventSeq 变化即 ERR_OFFLINE_SOURCE_MUTATED 整规划阻断（TOCTOU）。
 *   - 三桶同生共死，且 stubs 只能在完整三层存在时出现：孤立 stubs 一律 fail-closed。
 *   - 不创建 activation journal、不写 ledger_mode/激活元组、不迁出在线内联桶、不要求重启；
 *   - 不读时钟、不随机（backfill 身份由 activation_id+legacy_event_id 经 RFC4122 v5 确定性派生）；
 *   - staging 与源经 realpath 双向隔离：不得相等、不得互为祖先、junction/symlink 别名同样拒绝；
 *   - staging 只允许本模块的 4 个最终文件 + 自有 .prepare 暂存目录，任何其他文件/目录零修改拒绝；
 *     首次规划把 activation_id 持久化进计划清单，换 activation_id 重跑拒绝，同 id 产物必须逐字节一致；
 *   - 四文件在 .prepare 内全部写好后才提升，计划清单最后落位（提交标记）；任意提交点崩溃只留下
 *     不可消费的半成品（缺提交标记或校验不符），重跑安全重建，绝不产生可被 3-4 消费的混合 staging。
 *   - promoted/carried_stub 的三层仍留在冻结源里，本模块不复制其正文到 staging。
 */
const fs = require('fs');
const Gate = require('../erasure/persistence-gate.cjs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');

const DATA_FILE_VERSION = 2; // 与 JsonFileStorage 磁盘包装一致
const INLINE_FILE = 'event-ledger.json';
const ENVELOPES_FILE = 'event-envelopes.json';
const LINKS_FILE = 'event-links.json';
const BODIES_FILE = 'event-bodies.json';
const STUBS_FILE = 'event-alignment-stubs.json';
const META_FILE = 'storage-meta.json';
const PLAN_FILE = 'shadow-promotion-plan.json';
const PREPARE_DIR = '.prepare';
// 提升顺序：三份数据先落，计划清单（提交标记）最后
const DATA_STAGING_FILES = [ENVELOPES_FILE, LINKS_FILE, BODIES_FILE];
const STAGING_FILES = DATA_STAGING_FILES.concat([PLAN_FILE]);
const SOURCE_FILES = [INLINE_FILE, ENVELOPES_FILE, LINKS_FILE, BODIES_FILE, STUBS_FILE, META_FILE];
const PLAN_KIND = 'd3a-3-3b-shadow-promotion-staging';
const IDENTITY_SEMANTICS = 'deterministic-rfc4122-v5-no-clock-no-random';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const COUNT_KEYS = [
  'inline_count', 'existing_envelope_count', 'stub_count', 'promoted_count',
  'backfilled_count', 'carried_stub_count', 'expected_envelopes', 'expected_links',
  'expected_content_bodies', 'inline_actual_envelopes', 'inline_actual_links',
  'inline_actual_content_bodies',
];
const DISPOSITIONS = ['promoted', 'backfilled', 'carried_stub'];

function isNonNegInt(x) { return Number.isInteger(x) && x >= 0; }
function hasOnlyKeys(o, keys) {
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return false;
  const ks = Object.keys(o);
  return ks.length === keys.length && ks.every((k) => keys.includes(k));
}

/**
 * 严格校验计划清单（提交标记），默认拒绝未知字段。任何不符都返回 {ok:false,reason}，
 * 使 inspectStaging 不可能对宽松/伪造 manifest 给出 complete=true。
 */
function validateManifest(m) {
  if (typeof m !== 'object' || m === null || Array.isArray(m)) return { ok: false, reason: 'manifest_not_object' };
  const topKeys = ['kind', 'activation_id', 'identity_semantics', 'source_snapshot', 'counts', 'gate_ok', 'file_sha256', 'items'];
  if (!hasOnlyKeys(m, topKeys)) return { ok: false, reason: 'manifest_unknown_field' };
  if (m.kind !== PLAN_KIND) return { ok: false, reason: 'manifest_bad_kind' };
  if (m.identity_semantics !== IDENTITY_SEMANTICS) return { ok: false, reason: 'manifest_bad_identity_semantics' };
  if (typeof m.activation_id !== 'string' || !UUID_RE.test(m.activation_id)) return { ok: false, reason: 'manifest_bad_activation_id' };
  if (m.gate_ok !== true) return { ok: false, reason: 'manifest_gate_not_ok' };
  // file_sha256：恰好三份数据文件，各 64 位 hex
  if (!hasOnlyKeys(m.file_sha256, DATA_STAGING_FILES.slice())) return { ok: false, reason: 'manifest_bad_file_sha_keys' };
  for (const name of DATA_STAGING_FILES) {
    if (typeof m.file_sha256[name] !== 'string' || !HEX64_RE.test(m.file_sha256[name])) {
      return { ok: false, reason: 'manifest_bad_file_sha_' + name };
    }
  }
  // source_snapshot：hashes 必须恰好包含全部源文件键（缺失文件记 null，不允许悄悄缺键）
  // + generation/nextEventSeq（null|非负整数）
  const ss = m.source_snapshot;
  if (!hasOnlyKeys(ss, ['hashes', 'generation', 'nextEventSeq'])) return { ok: false, reason: 'manifest_bad_snapshot_shape' };
  if (typeof ss.hashes !== 'object' || ss.hashes === null || Array.isArray(ss.hashes)) return { ok: false, reason: 'manifest_bad_snapshot_hashes' };
  if (!hasOnlyKeys(ss.hashes, SOURCE_FILES.slice())) return { ok: false, reason: 'manifest_snapshot_hashes_keys' };
  for (const name of SOURCE_FILES) {
    const v = ss.hashes[name];
    if (v !== null && !(typeof v === 'string' && HEX64_RE.test(v))) return { ok: false, reason: 'manifest_snapshot_bad_hash_' + name };
  }
  for (const g of ['generation', 'nextEventSeq']) {
    if (ss[g] !== null && !isNonNegInt(ss[g])) return { ok: false, reason: 'manifest_snapshot_bad_' + g };
  }
  // counts：恰好 12 个非负整数
  if (!hasOnlyKeys(m.counts, COUNT_KEYS.slice())) return { ok: false, reason: 'manifest_bad_counts_keys' };
  for (const k of COUNT_KEYS) {
    if (!isNonNegInt(m.counts[k])) return { ok: false, reason: 'manifest_bad_count_' + k };
  }
  // items：逐条封闭
  if (!Array.isArray(m.items)) return { ok: false, reason: 'manifest_items_not_array' };
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    const itemKeys = ['disposition', 'legacy_index', 'legacy_event_id', 'target_seq', 'identity', 'identity_unchanged'];
    if (!hasOnlyKeys(it, itemKeys)) return { ok: false, reason: `manifest_item_${i}_unknown_field` };
    if (!DISPOSITIONS.includes(it.disposition)) return { ok: false, reason: `manifest_item_${i}_bad_disposition` };
    if (!Number.isInteger(it.legacy_index) || it.legacy_index < -1) return { ok: false, reason: `manifest_item_${i}_bad_legacy_index` };
    if (typeof it.legacy_event_id !== 'string' || !it.legacy_event_id) return { ok: false, reason: `manifest_item_${i}_bad_legacy_event_id` };
    if (!isNonNegInt(it.target_seq)) return { ok: false, reason: `manifest_item_${i}_bad_target_seq` };
    if (typeof it.identity_unchanged !== 'boolean') return { ok: false, reason: `manifest_item_${i}_bad_identity_unchanged` };
    const id = it.identity;
    if (!hasOnlyKeys(id, ['event_id', 'audit_token', 'body_id', 'ledger_seq'])) return { ok: false, reason: `manifest_item_${i}_bad_identity_keys` };
    if (typeof id.event_id !== 'string' || !UUID_RE.test(id.event_id)) return { ok: false, reason: `manifest_item_${i}_bad_event_id` };
    if (typeof id.audit_token !== 'string' || !UUID_RE.test(id.audit_token)) return { ok: false, reason: `manifest_item_${i}_bad_audit_token` };
    if (id.body_id !== null && !(typeof id.body_id === 'string' && UUID_RE.test(id.body_id))) return { ok: false, reason: `manifest_item_${i}_bad_body_id` };
    if (!isNonNegInt(id.ledger_seq)) return { ok: false, reason: `manifest_item_${i}_bad_ledger_seq` };
  }
  return { ok: true };
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 严格读取 {version:2,data} 包装；allowLedgerHead 时信封清单允许额外 ledger_format_version。 */
function readWrapped(file, dataKind, allowLedgerHead) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', `无法解析 ${path.basename(file)}: ${e.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', `${path.basename(file)} 必须是 {version,data} 对象`);
  }
  const allowed = allowLedgerHead ? ['version', 'data', 'ledger_format_version'] : ['version', 'data'];
  for (const k of Object.keys(parsed)) {
    if (!allowed.includes(k)) {
      throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', `${path.basename(file)} 出现未知外层字段 ${k}`);
    }
  }
  if (parsed.version !== DATA_FILE_VERSION) {
    throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', `${path.basename(file)} 包装版本必须为 ${DATA_FILE_VERSION}`);
  }
  if (dataKind === 'array' && !Array.isArray(parsed.data)) {
    throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', `${path.basename(file)} 的 data 必须是数组`);
  }
  if (dataKind === 'record' && (typeof parsed.data !== 'object' || parsed.data === null || Array.isArray(parsed.data))) {
    throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', `${path.basename(file)} 的 data 必须是对象记录`);
  }
  return parsed;
}

/**
 * 采集源目录只读快照：每个源文件的 SHA-256（缺失记 null）+ storage-meta 的 generation/nextEventSeq。
 * 任一文件无法读取即 fail-closed。用于读取窗口前后的 TOCTOU 比对。
 */
function captureSourceSnapshot(dataDir) {
  const hashes = {};
  for (const name of SOURCE_FILES) {
    const p = path.join(dataDir, name);
    if (fs.existsSync(p)) {
      let buf;
      try { buf = fs.readFileSync(p); } catch (e) {
        throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', `源文件 ${name} 无法读取: ${e.message}`);
      }
      hashes[name] = sha256Bytes(buf);
    } else {
      hashes[name] = null;
    }
  }
  let generation = null;
  let nextEventSeq = null;
  const metaP = path.join(dataDir, META_FILE);
  if (fs.existsSync(metaP)) {
    const meta = readWrapped(metaP, 'record').data;
    generation = Number.isInteger(meta.generation) ? meta.generation : null;
    nextEventSeq = Number.isInteger(meta.nextEventSeq) ? meta.nextEventSeq : null;
  }
  return { hashes, generation, nextEventSeq };
}

function snapshotsEqual(a, b) {
  if (!a || !b) return false;
  if (a.generation !== b.generation || a.nextEventSeq !== b.nextEventSeq) return false;
  const ka = Object.keys(a.hashes).sort();
  const kb = Object.keys(b.hashes).sort();
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (a.hashes[k] !== b.hashes[k]) return false;
  return true;
}

/**
 * 只读采集冻结影子。返回 {inlineEvents, existing, sourceSnapshot}，不构造业务 adapter。
 * 三桶同生共死：envelopes/links/bodies 要么都在，要么都不在（全缺=A 类首迁，规划器判 no_existing_shadow）。
 * stubs 只允许在完整三层存在时出现；孤立 stubs fail-closed。
 */
function readFrozenShadow(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', '缺少 dataDir');
  const inlinePath = path.join(dataDir, INLINE_FILE);
  if (!fs.existsSync(inlinePath)) {
    throw fail('ERR_OFFLINE_SHADOW_NO_INLINE', `B 类晋升需要在线内联账本 ${INLINE_FILE}，未找到`);
  }
  const inlineEvents = readWrapped(inlinePath, 'array').data;

  const envP = path.join(dataDir, ENVELOPES_FILE);
  const linkP = path.join(dataDir, LINKS_FILE);
  const bodyP = path.join(dataDir, BODIES_FILE);
  const stubP = path.join(dataDir, STUBS_FILE);
  const has = [envP, linkP, bodyP].map((p) => fs.existsSync(p));
  const anyDual = has.some(Boolean);
  const allDual = has.every(Boolean);
  if (anyDual && !allDual) {
    throw fail('ERR_OFFLINE_SHADOW_UNREADABLE', '三层影子文件不完整（envelopes/links/bodies 必须同生共死）');
  }
  const stubExists = fs.existsSync(stubP);
  if (stubExists && !allDual) {
    throw fail('ERR_OFFLINE_SHADOW_UNREADABLE',
      `孤立 ${STUBS_FILE}：存根只能在完整三层（envelopes/links/bodies 齐备）时出现`);
  }
  const existing = { envelopes: [], links: {}, bodies: {}, stubs: {} };
  if (allDual) {
    existing.envelopes = readWrapped(envP, 'array', true).data;
    existing.links = readWrapped(linkP, 'record').data;
    existing.bodies = readWrapped(bodyP, 'record').data;
    if (stubExists) existing.stubs = readWrapped(stubP, 'record').data;
  }
  const sourceSnapshot = captureSourceSnapshot(dataDir);
  return { inlineEvents, existing, sourceSnapshot };
}

/**
 * 只读规划：读取窗口前后做源快照比对，任一源文件/generation 变动即整规划阻断。绝不写源目录。
 * hooks.afterFrozen 为内部测试缝：在冻结读取完成、二次快照采集前回调（测试可在此真实改写源文件，
 * 以模拟读取窗口内的并发写入），生产路径不传。
 */
function planOfflineShadowDetailed(dataDir, activationId, hooks) {
  const before = captureSourceSnapshot(dataDir);
  const { inlineEvents, existing, sourceSnapshot } = readFrozenShadow(dataDir);
  if (hooks && typeof hooks.afterFrozen === 'function') hooks.afterFrozen();
  const plan = B.planShadowPromotion({ activationId, inlineEvents, existing });
  const after = captureSourceSnapshot(dataDir);
  if (!snapshotsEqual(before, sourceSnapshot) || !snapshotsEqual(before, after)) {
    throw fail('ERR_OFFLINE_SOURCE_MUTATED', '规划读取窗口内源数据发生变化，整次规划阻断（请在维护态冻结源后重试）');
  }
  return { plan, sourceSnapshot: after };
}

/** 只读规划，返回 planShadowPromotion 的判别结果（ok:true/false），绝不写源目录。 */
function planOfflineShadow(dataDir, activationId) {
  return planOfflineShadowDetailed(dataDir, activationId).plan;
}

/** 解析已存在路径的 realpath；不存在时取最近的现存祖先 realpath 再拼回剩余段（识别 junction/symlink 别名）。 */
function resolveExistingAware(p) {
  const abs = path.resolve(p);
  let cur = abs;
  const tail = [];
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let real;
    try { real = fs.realpathSync.native ? fs.realpathSync.native(cur) : fs.realpathSync(cur); }
    catch (e) { real = null; }
    if (real) return path.join(real, ...tail.slice().reverse());
    const parent = path.dirname(cur);
    if (parent === cur) return abs; // 到盘符根仍不存在，退回绝对路径
    tail.push(path.basename(cur));
    cur = parent;
  }
}

function isWithin(maybeInside, outer) {
  const rel = path.relative(outer, maybeInside);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** staging 与源经 realpath 双向隔离：相等、stg 在源内、源在 stg 内（stg 是祖先）全部拒绝。 */
function ensureStagingSeparate(dataDir, stagingDir) {
  const realSrc = resolveExistingAware(dataDir);
  const realStg = resolveExistingAware(stagingDir);
  if (realStg === realSrc) {
    throw fail('ERR_OFFLINE_STAGING_INVALID', 'staging 目录不得等于源数据目录（含 junction/symlink 别名）');
  }
  if (isWithin(realStg, realSrc)) {
    throw fail('ERR_OFFLINE_STAGING_INVALID', 'staging 目录不得位于源数据目录内部（含 junction/symlink 别名）');
  }
  if (isWithin(realSrc, realStg)) {
    throw fail('ERR_OFFLINE_STAGING_INVALID', 'staging 目录不得是源数据目录的祖先（含 junction/symlink 别名）');
  }
}

function readJsonFileOrNull(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw fail('ERR_OFFLINE_STAGING_DIRTY', `staging 文件无法解析 ${path.basename(file)}: ${e.message}`); }
}

/**
 * 只读检查 staging 现状，严格默认拒绝。complete=true 仅当：
 *   目录条目全在白名单（4 最终文件 + .prepare）、最终计划清单存在且通过严格 Schema（
 *   kind/activation_id(UUID)/gate_ok/source_snapshot/file_sha256/counts/items 全封闭）、
 *   4 个最终文件齐备、三份数据文件 SHA-256 与清单一致。任何半成品/未知条目/宽松 manifest 都不可消费。
 */
function inspectStaging(stagingDir) {
  const result = { exists: fs.existsSync(stagingDir), complete: false, activationId: null, entries: [], reason: null };
  if (!result.exists) return result;
  let entries;
  try { entries = fs.readdirSync(stagingDir); } catch (e) {
    throw fail('ERR_OFFLINE_STAGING_DIRTY', `无法读取 staging 目录: ${e.message}`);
  }
  result.entries = entries.slice().sort();
  const allowed = new Set(STAGING_FILES.concat([PREPARE_DIR]));
  for (const e of entries) {
    if (!allowed.has(e)) { result.reason = 'unknown_entry:' + e; return result; }
  }
  const planPath = path.join(stagingDir, PLAN_FILE);
  const planWrap = readJsonFileOrNull(planPath);
  if (!planWrap) { result.reason = 'missing_commit_marker'; return result; }
  if (planWrap.version !== DATA_FILE_VERSION || typeof planWrap.data !== 'object' || planWrap.data === null) {
    result.reason = 'bad_commit_marker'; return result;
  }
  const v = validateManifest(planWrap.data);
  if (!v.ok) { result.reason = v.reason; return result; }
  const manifest = planWrap.data;
  result.activationId = manifest.activation_id;
  for (const name of STAGING_FILES) {
    if (!fs.existsSync(path.join(stagingDir, name))) { result.reason = 'missing_' + name; return result; }
  }
  for (const name of DATA_STAGING_FILES) {
    const actual = sha256Bytes(fs.readFileSync(path.join(stagingDir, name)));
    if (manifest.file_sha256[name] !== actual) { result.reason = 'checksum_mismatch_' + name; return result; }
  }
  result.complete = true;
  result.reason = 'complete';
  return result;
}

/**
 * 识别 staging 现有归属（即使不完整）：同时读取最终计划清单与 .prepare 内计划清单（崩溃半成品）。
 * 写 .prepare 时计划清单最先落位，因此任何非空半成品都带 activation 绑定。
 * 两处清单 id 不一致（两个 activation 交错）或任一处损坏 → conflict/malformed，零修改 fail-closed，
 * 绝不静默只信第一个。返回 {activationId, unownedData, conflict, malformed}。
 */
function bindingAt(p) {
  if (!fs.existsSync(p)) return { present: false };
  const wrap = readJsonFileOrNull(p); // JSON 无法解析直接抛 ERR_OFFLINE_STAGING_DIRTY（fail-closed）
  if (!wrap || wrap.version !== DATA_FILE_VERSION || !wrap.data || typeof wrap.data !== 'object') {
    return { present: true, malformed: true };
  }
  const id = wrap.data.activation_id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) return { present: true, malformed: true };
  return { present: true, id };
}

function readStagingBinding(stagingDir) {
  const fin = bindingAt(path.join(stagingDir, PLAN_FILE));
  const pre = bindingAt(path.join(stagingDir, PREPARE_DIR, PLAN_FILE));
  if (fin.malformed || pre.malformed) {
    return { activationId: null, unownedData: false, conflict: false, malformed: true };
  }
  if (fin.present && pre.present && fin.id !== pre.id) {
    return { activationId: fin.id, unownedData: false, conflict: true, malformed: false, otherId: pre.id };
  }
  const activationId = (fin.present && fin.id) || (pre.present && pre.id) || null;
  // 有最终数据文件却找不到任何归属计划清单：无法证明所有权，按无主数据处理（不得自动清理）
  const unownedData = !activationId && DATA_STAGING_FILES.some((name) => fs.existsSync(path.join(stagingDir, name)));
  return { activationId, unownedData, conflict: false, malformed: false };
}

/** staging 只允许 4 个最终文件 + 自有 .prepare；任何其他条目零修改拒绝。 */
function assertStagingEntriesKnown(stagingDir) {
  if (!fs.existsSync(stagingDir)) return;
  const allowed = new Set(STAGING_FILES.concat([PREPARE_DIR]));
  const entries = fs.readdirSync(stagingDir);
  for (const e of entries) {
    if (!allowed.has(e)) {
      throw fail('ERR_OFFLINE_STAGING_DIRTY', `staging 目录存在未知条目 ${e}，零修改拒绝（不自动清理非本模块产物）`);
    }
  }
}

function writeFsync(file, text) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

/**
 * 作废本次 staging。**顺序是 fail-closed 的关键**：先原子撤销提交标记/归属绑定，
 * 确认 staging 已不可消费，再 best-effort 清理三份数据。即使后续数据删除发生文件锁/IO 错误，
 * 也绝不留下 complete=true 的可消费 staging。
 *  - 最终提交标记 PLAN_FILE 先同目录原子改名为非白名单名（立即脱离提交标记名与白名单），再 best-effort 删除；
 *  - .prepare（含半成品绑定与暂存数据）整体移除；
 *  - 三份最终数据最后 best-effort 删除，单项失败只记录、不影响「已不可消费」结论。
 * hooks（仅本地 verify）：afterMarkerRevoked() 在标记撤销后、数据清理前回调；
 * faultDataCleanup(name) 返回 true 时模拟该数据文件清理 IO 失败（文件保留）。
 * 返回 { revoked:boolean, cleanupErrors:[{name,message}] }。
 */
function invalidateStaging(stagingDir, hooks) {
  const cleanupErrors = [];
  let revoked = false;
  // 1) 先撤销最终提交标记：同目录原子改名（rename 同卷是原子的），立刻不可消费。
  const marker = path.join(stagingDir, PLAN_FILE);
  if (fs.existsSync(marker)) {
    const tomb = path.join(stagingDir, '.' + PLAN_FILE + '.abandoned');
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（migration_artifacts 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('migration_artifacts'), marker, tomb);
    revoked = true;
    try { fs.rmSync(tomb, { force: true }); } catch (e) { /* 残留 .abandoned 是非白名单条目，本身已使 staging 不可消费 */ }
  }
  // 2) 撤销 .prepare 内的半成品归属绑定与其暂存数据。
  const prepareDir = path.join(stagingDir, PREPARE_DIR);
  if (fs.existsSync(prepareDir)) {
    try { rmrf(prepareDir); revoked = true; } catch (e) { /* 最终标记已不在即不可消费；记录由上层 fail-closed */ }
  }
  if (hooks && typeof hooks.afterMarkerRevoked === 'function') hooks.afterMarkerRevoked();
  // 3) 最后 best-effort 清三份最终数据；任何单项失败都不得让 staging 重新变得可消费。
  for (const name of DATA_STAGING_FILES) {
    try {
      if (hooks && typeof hooks.faultDataCleanup === 'function' && hooks.faultDataCleanup(name)) {
        throw new Error('injected cleanup IO failure: ' + name);
      }
      rmrf(path.join(stagingDir, name));
    } catch (e) {
      cleanupErrors.push({ name, message: e && e.message ? e.message : String(e) });
    }
  }
  return { revoked, cleanupErrors };
}

/**
 * 规划通过后，把**仅 backfilled 缺失项**原子物化到独立 staging，并写一份不含正文的计划清单（提交标记）。
 * 规划不通过（任何 blocking）直接抛错，不写任何文件。
 * opts.faultAfterFile：测试钩子，在 .prepare 写好/提升指定文件后注入一次崩溃（保留现场，不清理）。
 * 返回 {plan, stagingFiles, idempotent}。
 */
function materializeBackfillStaging(dataDir, activationId, stagingDir, opts) {
  const fault = opts && opts.faultAfterFile ? String(opts.faultAfterFile) : null;
  if (typeof stagingDir !== 'string' || !stagingDir) {
    throw fail('ERR_OFFLINE_STAGING_INVALID', '缺少 stagingDir');
  }
  ensureStagingSeparate(dataDir, stagingDir);

  // 1) 先看 staging 现状：未知条目零修改拒绝；任何能识别归属（含 .prepare 半成品）的异 activation
  //    一律零修改拒绝——绝不把别的 activation 的崩溃半成品当自有 scratch 清掉；无主数据也拒绝自动清理。
  let prior = null;
  if (fs.existsSync(stagingDir)) {
    assertStagingEntriesKnown(stagingDir);
    prior = inspectStaging(stagingDir);
    const binding = readStagingBinding(stagingDir);
    if (binding.malformed) {
      throw fail('ERR_OFFLINE_STAGING_DIRTY',
        'staging 最终/.prepare 计划清单损坏或 activation_id 非法，零修改拒绝（不自动清理）');
    }
    if (binding.conflict) {
      throw fail('ERR_OFFLINE_STAGING_CONFLICT',
        `staging 最终清单(${binding.activationId}) 与 .prepare 清单(${binding.otherId}) 归属冲突，零修改拒绝`);
    }
    if (binding.activationId && binding.activationId !== activationId) {
      throw fail('ERR_OFFLINE_STAGING_CONFLICT',
        `staging 已绑定 activation_id=${binding.activationId}（含崩溃半成品），换 id=${activationId} 被拒绝（零修改）`);
    }
    if (!binding.activationId && binding.unownedData) {
      throw fail('ERR_OFFLINE_STAGING_DIRTY',
        'staging 存在无归属计划清单的数据文件，无法证明所有权，零修改拒绝（不自动清理）');
    }
  }

  // 2) 只读规划（内含 TOCTOU）
  const { plan, sourceSnapshot } = planOfflineShadowDetailed(dataDir, activationId,
    opts && opts.__planHooks ? opts.__planHooks : undefined);
  if (!plan.ok) {
    throw fail('ERR_OFFLINE_PLAN_BLOCKED',
      `B 类晋升规划存在阻断，不写 staging: ${plan.blocking.map((x) => x.reason_code).join(',')}`);
  }

  // 3) 在内存中确定性序列化四份产物（无时钟无随机）
  const backfilled = plan.backfilled;
  const envelopes = backfilled.map((it) => it.triple.envelope);
  const links = {};
  const bodies = {};
  for (const it of backfilled) {
    if (it.triple.link) links[it.triple.link.event_id] = it.triple.link;
    if (it.triple.body) bodies[it.triple.body.body_id] = it.triple.body;
  }
  const dataText = {
    [ENVELOPES_FILE]: JSON.stringify({ version: DATA_FILE_VERSION, data: envelopes }, null, 2),
    [LINKS_FILE]: JSON.stringify({ version: DATA_FILE_VERSION, data: links }, null, 2),
    [BODIES_FILE]: JSON.stringify({ version: DATA_FILE_VERSION, data: bodies }, null, 2),
  };
  const fileSha = {};
  for (const name of DATA_STAGING_FILES) fileSha[name] = sha256Bytes(Buffer.from(dataText[name], 'utf8'));
  // 计划清单只保留处置/身份/计数/数据文件校验，不复制任何正文/payload
  const manifest = {
    kind: PLAN_KIND,
    activation_id: plan.activation_id,
    identity_semantics: IDENTITY_SEMANTICS,
    source_snapshot: sourceSnapshot,
    counts: plan.counts,
    gate_ok: plan.gate.ok,
    file_sha256: fileSha,
    items: plan.items.map((it) => ({
      disposition: it.disposition,
      legacy_index: it.legacy_index,
      legacy_event_id: it.legacy_event_id,
      target_seq: it.target_seq,
      identity: it.identity,
      identity_unchanged: it.identity_unchanged,
    })),
  };
  const planText = JSON.stringify({ version: DATA_FILE_VERSION, data: manifest }, null, 2);

  // 4) 同 activation 已完整：必须逐字节幂等，不一致即冲突（源在同 id 下分叉）。
  if (prior && prior.complete && prior.activationId === activationId) {
    for (const name of DATA_STAGING_FILES) {
      const onDisk = fs.readFileSync(path.join(stagingDir, name), 'utf8');
      if (onDisk !== dataText[name]) {
        throw fail('ERR_OFFLINE_STAGING_CONFLICT', `同 activation_id 但 ${name} 内容分叉，拒绝覆盖（零修改）`);
      }
    }
    const onDiskPlan = fs.readFileSync(path.join(stagingDir, PLAN_FILE), 'utf8');
    if (onDiskPlan !== planText) {
      // source_snapshot 可能因无关元数据变化而不同：只在数据文件一致时宽容计划清单重写差异，
      // 但 items/身份/计数必须一致。
      const oldManifest = JSON.parse(onDiskPlan).data;
      const sameCore = JSON.stringify(oldManifest.items) === JSON.stringify(manifest.items) &&
        JSON.stringify(oldManifest.counts) === JSON.stringify(manifest.counts) &&
        oldManifest.activation_id === manifest.activation_id;
      if (!sameCore) throw fail('ERR_OFFLINE_STAGING_CONFLICT', '同 activation_id 但计划核心分叉，拒绝覆盖（零修改）');
    }
    return { plan, stagingFiles: STAGING_FILES, idempotent: true };
  }

  // 5) 半成品（本模块自有命名 + 自有 .prepare）安全清掉重建；未知条目已在前面零修改拒绝。
  // D3b-6-5b-2 hardening-2：经 PersistenceGate mkdir 入口（migration_artifacts 组）
  Gate.getDefaultPersistenceGate().mkdirP(
      Gate.getTarget('migration_artifacts'), stagingDir);
  const prepareDir = path.join(stagingDir, PREPARE_DIR);
  rmrf(prepareDir);
  for (const name of STAGING_FILES) rmrf(path.join(stagingDir, name));
  Gate.getDefaultPersistenceGate().mkdirP(
      Gate.getTarget('migration_artifacts'), prepareDir);

  // 6) 计划清单（带 activation 绑定）最先写进 .prepare，使任何非空半成品都可识别归属；
  //    再写三份数据（均带 fsync）。.prepare 永不可消费。
  writeFsync(path.join(prepareDir, PLAN_FILE), planText);
  if (fault === 'prepare:' + PLAN_FILE) {
    throw fail('ERR_OFFLINE_FAULT_INJECTED', '故障注入：.prepare 写入计划清单（绑定）后中断（模拟崩溃，保留现场）');
  }
  for (const name of DATA_STAGING_FILES) {
    writeFsync(path.join(prepareDir, name), dataText[name]);
    if (fault === 'prepare:' + name) {
      throw fail('ERR_OFFLINE_FAULT_INJECTED', `故障注入：.prepare 写入 ${name} 后中断（模拟崩溃，保留现场）`);
    }
  }

  // 7) 提升：三份数据先 rename 到位，计划清单最后落位（提交标记）。任一提升点崩溃都缺提交标记，不可消费。
  for (const name of DATA_STAGING_FILES) {
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（migration_artifacts 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('migration_artifacts'), path.join(prepareDir, name), path.join(stagingDir, name),
    );
    if (fault === 'promote:' + name) {
      throw fail('ERR_OFFLINE_FAULT_INJECTED', `故障注入：提升 ${name} 后中断（模拟崩溃，保留现场）`);
    }
  }
  // 提交数据文件期间允许测试真实改写源（内部测试缝），随后在提交标记落位「之前」复核源未变。
  if (opts && opts.__commitHooks && typeof opts.__commitHooks.beforeCommitMarker === 'function') {
    opts.__commitHooks.beforeCommitMarker();
  }
  const preCommitSnap = captureSourceSnapshot(dataDir);
  if (!snapshotsEqual(sourceSnapshot, preCommitSnap)) {
    // 源在提交窗口内变化：先撤销归属绑定（.prepare）、再 best-effort 清已提升数据；最终提交标记本就未落位。
    invalidateStaging(stagingDir, opts && opts.__commitHooks);
    throw fail('ERR_OFFLINE_SOURCE_MUTATED', '提交数据文件期间源数据变化，已丢弃本次半成品，未落下提交标记（不可消费）');
  }
  if (fault === 'promote:' + PLAN_FILE) {
    throw fail('ERR_OFFLINE_FAULT_INJECTED', '故障注入：提升计划清单前中断（模拟崩溃，保留现场，提交标记不落位）');
  }
  // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（migration_artifacts 组）
  Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('migration_artifacts'), path.join(prepareDir, PLAN_FILE), path.join(stagingDir, PLAN_FILE),
  );
  rmrf(prepareDir);

  // 提交标记刚落位后允许测试真实改写源（内部测试缝），随后做最后一次源复核。
  if (opts && opts.__commitHooks && typeof opts.__commitHooks.afterCommitMarker === 'function') {
    opts.__commitHooks.afterCommitMarker();
  }
  // 8) 防御性收尾复核源未变。正常同步执行下不应触发；一旦在标记落位后才发现源变化，
  //    必须先原子撤销提交标记、确认不可消费，再 best-effort 清数据（见 invalidateStaging）。
  const finalSnap = captureSourceSnapshot(dataDir);
  if (!snapshotsEqual(sourceSnapshot, finalSnap)) {
    invalidateStaging(stagingDir, opts && opts.__commitHooks);
    if (inspectStaging(stagingDir).complete) {
      // 理论不可达：提交标记已改名撤销；若仍 complete 说明出现未预期状态，明确报错而不是静默。
      throw fail('ERR_OFFLINE_STAGING_DIRTY', '作废后 staging 仍可消费（提交标记撤销失败），拒绝继续');
    }
    throw fail('ERR_OFFLINE_SOURCE_MUTATED', '提交标记落位后检测到源变化，已先撤销提交标记并作废 staging（不可消费）');
  }
  const inspected = inspectStaging(stagingDir);
  if (!inspected.complete) {
    throw fail('ERR_OFFLINE_STAGING_DIRTY', '提升后 staging 未通过完整性校验: ' + inspected.reason);
  }
  return { plan, stagingFiles: STAGING_FILES, idempotent: false };
}

module.exports = {
  INLINE_FILE, ENVELOPES_FILE, LINKS_FILE, BODIES_FILE, STUBS_FILE,
  PLAN_FILE, PREPARE_DIR, STAGING_FILES, DATA_STAGING_FILES,
  readFrozenShadow,
  captureSourceSnapshot,
  snapshotsEqual,
  planOfflineShadow,
  planOfflineShadowDetailed,
  inspectStaging,
  validateManifest,
  readStagingBinding,
  invalidateStaging,
  materializeBackfillStaging,
  resolveExistingAware,
};
