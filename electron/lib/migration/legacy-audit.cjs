'use strict';
/**
 * Legacy 只读审计（M3·D2-0）。纯函数、无 Electron 依赖、不修改任何数据、不回显正文/密钥。
 *  - inventoryLegacy：盘点 localStorage（计数/字节/校验和/可解析性），发现未登记 gp:* 键与 backup-*；
 *  - detectPlaintextSecrets：扫描历史明文密钥，只返回位置与长度类别，绝不返回密钥值；
 *  - assessFinalStoreEmpty / assessStagingReusable：cutover 目标为空守卫（v0.2 §8，不做隐式两库合并）。
 */
const crypto = require('crypto');
const { LEGACY_ASSETS, getLegacyAsset, STORAGE_KEYS } = require('./legacy-asset-registry.cjs');

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function safeParse(raw) {
  if (typeof raw !== 'string') return { ok: false, kind: 'non-string', value: null };
  const t = raw.trim();
  if (t === '') return { ok: true, kind: 'empty', value: null };
  if (!(t.startsWith('{') || t.startsWith('['))) return { ok: true, kind: 'string', value: t };
  try { return { ok: true, kind: 'json', value: JSON.parse(t) }; }
  catch { return { ok: false, kind: 'parse-error', value: null }; }
}

/** 统计 JSON 顶层条目数（数组=长度，对象=自有键数，标量=1） */
function countTop(value, kind) {
  if (value == null) return 0;
  if (Array.isArray(value)) return value.length;
  if (kind === 'json' && typeof value === 'object') return Object.keys(value).length;
  return 1;
}

/**
 * 盘点 legacy。入参：
 *   listKeys: () => string[]           枚举全部存储键（如 Object.keys(localStorage)）
 *   getItem : (key:string)=>string|null
 * 返回每项 {key,registered,kind,domain,disposition,present,bytes,sha256,parseKind,itemCount}，
 * 另含 unknownKeys（未登记的 gp:* 键）与 backupSnapshots（gp:backup-* 明细）。**不含任何值。**
 */
function inventoryLegacy(listKeys, getItem) {
  if (typeof listKeys !== 'function' || typeof getItem !== 'function') {
    throw new TypeError('inventoryLegacy 需要 listKeys() 与 getItem()');
  }
  const all = (listKeys() || []).slice().sort();
  const registeredStorage = new Set(STORAGE_KEYS.map((a) => a.key));
  const items = [];
  const unknownKeys = [];
  const backupSnapshots = [];

  const inspect = (key, meta) => {
    let raw = null;
    try { raw = getItem(key); } catch { raw = null; }
    const present = typeof raw === 'string' && raw.length > 0;
    const parsed = present ? safeParse(raw) : { ok: true, kind: 'absent', value: null };
    return {
      key,
      registered: !!meta,
      kind: meta ? meta.kind : 'unknown',
      domain: meta ? meta.domain : 'unknown',
      disposition: meta ? meta.disposition : 'unregistered',
      present,
      bytes: present ? Buffer.byteLength(raw, 'utf8') : 0,
      sha256: present ? sha256Hex(raw) : null,
      parseOk: parsed.ok,
      parseKind: parsed.kind,
      itemCount: present ? countTop(parsed.value, parsed.kind) : 0,
    };
  };

  // 1) 注册表中的固定键
  for (const asset of LEGACY_ASSETS.filter((a) => a.kind === 'storage' || a.kind === 'deprecated-storage')) {
    items.push(inspect(asset.key, asset));
  }

  // 2) 实际存在的键：动态 backup 前缀 + 未登记 gp:* 键
  for (const key of all) {
    if (key.startsWith('gp:backup-')) {
      const it = inspect(key, getLegacyAsset('gp:backup-'));
      backupSnapshots.push(it);
      if (!items.some((x) => x.key === key)) items.push(it);
    } else if (key.startsWith('gp:') && !getLegacyAsset(key)) {
      unknownKeys.push(key);
      items.push(inspect(key, null));
    }
  }

  const presentCount = items.filter((i) => i.present).length;
  const totalBytes = items.reduce((n, i) => n + i.bytes, 0);
  const parseErrors = items.filter((i) => i.present && !i.parseOk).map((i) => i.key);
  return {
    schema: 'gp-legacy-inventory-v1',
    totalKeysScanned: all.length,
    presentCount,
    totalBytes,
    parseErrors,
    unknownKeys,
    backupSnapshotCount: backupSnapshots.length,
    items,
  };
}

// ── 明文密钥扫描 ────────────────────────────────────────────────
// 历史上可能存放密钥的字段名（小写、去下划线/连字符后比较）
const SECRET_FIELD_NAMES = new Set([
  'deepseekapikey', 'apikey', 'api_secret', 'appsecret', 'clientsecret',
  'secret', 'token', 'accesstoken', 'refreshtoken', 'oauthtoken',
  'password', 'passwd', 'authorization', 'auth', 'bearer', 'privatekey',
]);
// 高置信密钥值形态（只用于判断类别，绝不回显原值）
const VALUE_PATTERNS = [
  { name: 'openai-sk', re: /^sk-[A-Za-z0-9_-]{12,}$/ },
  { name: 'bearer', re: /^Bearer\s+[A-Za-z0-9._-]{12,}$/i },
  { name: 'long-hex', re: /^[A-Fa-f0-9]{32,}$/ },
  { name: 'long-b64', re: /^[A-Za-z0-9+/_-]{32,}={0,2}$/ },
];

function normField(name) { return String(name).toLowerCase().replace(/[_-]/g, ''); }

// 标准 UUID 是标识符不是密钥（D2-6 全矩阵发现：否则所有对象 id 都会被 long-b64 误报并阻断迁移）
const UUID_VALUE_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
function classifyValue(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t) return null;
  if (UUID_VALUE_RE.test(t)) return null;
  for (const p of VALUE_PATTERNS) if (p.re.test(t)) return p.name;
  return null;
}

/**
 * 递归扫描一个已解析 JSON 中的明文凭据。返回 [{key,path,match,length}]，
 * match='field-name'（可疑字段名且值非空）或 'value-pattern:<类>'；只给长度，不给值。
 */
function walkSecrets(node, key, path, out) {
  if (node == null) return;
  if (typeof node === 'string') {
    // 到达叶子：父字段名由 path 末段表达，这里在 object 遍历处判断字段名；
    // 字符串内部再查值形态（覆盖把 key 塞进普通字符串的情况）
    const pat = classifyValue(node);
    if (pat) out.push({ key, path: path.join('.'), match: 'value-pattern:' + pat, length: node.length });
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((child, i) => walkSecrets(child, key, path.concat(String(i)), out));
    return;
  }
  if (typeof node === 'object') {
    for (const [field, value] of Object.entries(node)) {
      const here = path.concat(field);
      const nf = normField(field);
      if (typeof value === 'string' && value.trim() && SECRET_FIELD_NAMES.has(nf)) {
        out.push({ key, path: here.join('.'), match: 'field-name', length: value.length });
        continue; // 已按字段名命中，不再重复按值形态报
      }
      walkSecrets(value, key, here, out);
    }
  }
}

/**
 * 扫描全部 legacy 存储键中的明文密钥。
 * @param {(key:string)=>string|null} getItem
 * @param {()=>string[]} [listKeys] 可选；提供则连未登记 gp:* 键一起扫，否则扫注册表存储键
 * @returns {{found:boolean, locations:Array<{key:string,path:string,match:string,length:number}>}}
 */
function detectPlaintextSecrets(getItem, listKeys) {
  const keys = typeof listKeys === 'function'
    ? listKeys().filter((k) => k.startsWith('gp:'))
    : LEGACY_ASSETS.filter((a) => a.kind === 'storage' || a.kind === 'deprecated-storage').map((a) => a.key);
  const locations = [];
  for (const key of Array.from(new Set(keys)).sort()) {
    let raw = null;
    try { raw = getItem(key); } catch { raw = null; }
    if (typeof raw !== 'string' || !raw) continue;
    const parsed = safeParse(raw);
    if (parsed.kind === 'json' && parsed.value != null) {
      walkSecrets(parsed.value, key, [], locations);
    } else {
      // 非 JSON 字符串：整串查值形态（path 用 '<raw>'）
      const pat = classifyValue(raw);
      if (pat) locations.push({ key, path: '<raw>', match: 'value-pattern:' + pat, length: raw.length });
    }
  }
  return { found: locations.length > 0, locations };
}

// ── cutover 目标为空守卫（v0.2 §8）──────────────────────────────
// D3a-3-2：按 ledger_mode 显式选源，不再笼统 getAllEvents——三层权威态的事件只存在于
// 信封/存根，导入对齐存根不进 getAllEvents；任一形态非空都算 target_not_empty。
function eventCountOf(target) {
  if (!target) return 0;
  // 三层端口优先：getEventTriples 是内联影子 + 导入对齐存根的超集，避免重复计数
  if (typeof target.getEventTriples === 'function') return (target.getEventTriples() || []).length;
  if (typeof target.getAllEvents === 'function') return (target.getAllEvents() || []).length;
  let n = 0;
  if (Array.isArray(target.events)) n += target.events.length;
  if (Array.isArray(target.envelopes)) n += target.envelopes.length;
  return n;
}

function asSnapshot(target) {
  if (!target) return { objects: [], events: [] };
  if (typeof target.getAllObjects === 'function') {
    return { objects: target.getAllObjects() || [], events: [] , eventCount: eventCountOf(target) };
  }
  return { objects: target.objects || [], events: target.events || [], eventCount: eventCountOf(target) };
}

/**
 * 正式 file 最终存储必须为空（staging 在独立区域，不与 final 混存；对象保持纯净、provenance 独立）。
 * 任一业务对象/内联事件/三层信封/导入存根存在即 target_not_empty，正式迁移不做隐式两库合并。
 */
function assessFinalStoreEmpty(target) {
  const { objects, eventCount } = asSnapshot(target);
  const objectCount = objects.length;
  const empty = objectCount === 0 && eventCount === 0;
  return empty
    ? { empty: true, code: 'empty', objectCount, eventCount }
    : { empty: false, code: 'target_not_empty', objectCount, eventCount };
}

/**
 * staging 区可否复用：空→fresh；存在且 migration_id 与本次一致→resumable（断点续传）；
 * 存在但属于其他 migration_id→stale（须先清理/另立合并协议，不得覆盖）。
 */
function assessStagingReusable(staging, expectedMigrationId) {
  if (!staging) return { state: 'fresh', migrationId: expectedMigrationId };
  const id = staging.migration_id || (staging.meta && staging.meta.migration_id) || null;
  const hasData = (staging.objects && staging.objects.length > 0)
    || (staging.events && staging.events.length > 0)
    || (staging.chunks && staging.chunks.length > 0);
  if (!hasData && !id) return { state: 'fresh', migrationId: expectedMigrationId };
  if (id && id === expectedMigrationId) return { state: 'resumable', migrationId: id };
  return { state: 'stale', code: 'staging_migration_mismatch', foundMigrationId: id, expectedMigrationId };
}

module.exports = {
  sha256Hex,
  safeParse,
  inventoryLegacy,
  detectPlaintextSecrets,
  walkSecrets,
  assessFinalStoreEmpty,
  assessStagingReusable,
  SECRET_FIELD_NAMES,
};
