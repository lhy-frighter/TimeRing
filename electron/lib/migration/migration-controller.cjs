'use strict';
/**
 * 迁移控制器（M3·D2 cutover 接线）——**本片只实现只读部分**（M0 仪表盘）。
 *
 * 设计边界（docs/ROUND-1-EXPERIENCE-CLOSURE-DESIGN.md §1.2 M0）：
 *  - 只读、不写盘、不构造业务存储：legacy 会话下绝不会因为"看一眼状态"就创建
 *    growth-data 影子文件事实源（评审 P0）；file 会话下则从**已存在的** storage 读同一份事实。
 *  - 不加载 encryption/backup/staging 模块：M0 不产生任何密钥、不写备份、不动 staging。
 *  - 明文密钥扫描**不在 M0**：值不出 renderer（也不该进主进程），M1 的 stage 分块上传
 *    落地后才在主进程内对快照做 detectPlaintextSecrets，并据此产出 blocking 项。
 *    M0 显式返回 `plaintextSecrets.scanned=false`，不假装"扫过且干净"。
 *  - 阶段名直接沿用 MigrationLedger.current_stage 词汇，不另造一套；UI 负责翻译文案。
 *
 * 输出（gp-migration-state-v1）：
 *   stage / cutover_state / can_migrate / blockers[]
 *   final:{empty,code,objectCount,eventCount}  ledger:{...}|null
 *   cutover:{present,ok,reason,digest,migration_id}|null  legacy:{...}
 */
const fs = require('fs');
const path = require('path');
const { readCutoverManifest } = require('./cutover-manifest.cjs');
const { assessFinalStoreEmpty } = require('./legacy-audit.cjs');
const { getLegacyAsset } = require('./legacy-asset-registry.cjs');

const MIGRATION_STATE_SCHEMA = 'gp-migration-state-v1';
const RAW_MATERIALS_FILE = 'raw-materials.json';
const EVENT_LEDGER_FILE = 'event-ledger.json';
const EVENT_ENVELOPES_FILE = 'event-envelopes.json';

/** 读 DataFile 信封并取出 data 数组；任何异常都降级为 null（只读仪表盘不许抛） */
function readDataArray(dataDir, filename) {
  const p = path.join(dataDir, filename);
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return null; }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'data' in parsed) {
      return Array.isArray(parsed.data) ? parsed.data : (parsed.data == null ? [] : []);
    }
    return Array.isArray(parsed) ? parsed : [];
  } catch { return null; }
}

/**
 * file 缺失 → 目标为空；存在则按对象/事件计数判定（绝不构造 storage）。
 * businessObjectCount 排除 migration_ledger：台账是迁移工作痕迹，不是用户业务数据。
 * （emptiness 本身仍按"任何对象/事件"从严判断——迁移闸门宁可保守，但提示必须说实话。）
 */
function probeFinalFromDisk(dataDir) {
  const objects = readDataArray(dataDir, RAW_MATERIALS_FILE);
  if (objects == null) {
    return { empty: true, code: 'empty', objectCount: 0, businessObjectCount: 0, eventCount: 0 };
  }
  const inlineEvents = readDataArray(dataDir, EVENT_LEDGER_FILE) || [];
  const envelopes = readDataArray(dataDir, EVENT_ENVELOPES_FILE) || [];
  const eventCount = Math.max(inlineEvents.length, envelopes.length);
  const businessObjectCount = objects.filter((o) => o && o.type !== 'migration_ledger').length;
  const empty = objects.length === 0 && eventCount === 0;
  return empty
    ? { empty: true, code: 'empty', objectCount: 0, businessObjectCount: 0, eventCount: 0 }
    : { empty: false, code: 'target_not_empty', objectCount: objects.length, businessObjectCount, eventCount };
}

/** 取最新一条 migration_ledger（按 started_at/updated_at 倒序，同版本取后写） */
function latestLedger(objects) {
  const rows = (objects || []).filter((o) => o && o.type === 'migration_ledger');
  if (!rows.length) return null;
  const key = (o) => String(o.updated_at || o.started_at || '');
  rows.sort((a, b) => key(b).localeCompare(key(a)));
  return rows[0];
}

/** 只把台账里"给用户/给仪表盘看"的字段挑出来，不下发 counts 明细与内部校验材料 */
function projectLedger(ledger) {
  if (!ledger) return null;
  return {
    migration_id: ledger.migration_id || null,
    current_stage: ledger.current_stage || null,
    expected_version: typeof ledger.expected_version === 'number' ? ledger.expected_version : null,
    terminal: ledger.terminal === true,
    source_snapshot_id: ledger.source_snapshot_id || null,
    started_at: ledger.started_at || null,
    updated_at: ledger.updated_at || null,
    completed_at: ledger.completed_at || null,
    rolled_back_at: ledger.rolled_back_at || null,
    retries: typeof ledger.retries === 'number' ? ledger.retries : 0,
    error: ledger.error
      ? { code: ledger.error.code, step: ledger.error.step, resume_to: ledger.error.resume_to || null }
      : null,
  };
}

const MANIFEST_REASONS = new Set(['unreadable', 'bad_envelope', 'bad_manifest_schema', 'undigestable', 'digest_mismatch']);
/**
 * 台账里这些阶段意味着"已经离开原地、必须先把现场收敛"，一律按需恢复/续跑呈现。
 * 取值必须与内核 MIGRATION_MAIN_STAGES 的真实阶段名一致（旧词汇
 * preflight_previewed / staging_in_progress / verified 已废弃，会让 UI 落到 unknown）。
 */
const CONVERGING_STAGES = new Set([
  'previewed', 'awaiting_confirmation',
  'maintenance_entered', 'source_frozen', 'snapshot_received', 'backup_verified',
  'staging_ready', 'verification_passed', 'cutover_manifest_committed', 'restart_required',
  'cutover_verified',
]);

/**
 * 引擎：给出当前档案的迁移可用性投影。
 * @param {object} input
 * @param {string} input.dataDir             growth-data 绝对路径
 * @param {object|null} [input.storage]      已存在的业务存储（file 会话）；legacy 传 null
 * @param {Array<{key:string,bytes?:number}>|null} [input.legacy] renderer 传来的 localStorage 键清单（只有键与字节，无值）
 * @param {object|null} [input.sidecar]      M1 侧车台账（<userData>/migration/ledger.json 的读取结果）
 * @returns {object} gp-migration-state-v1
 */
function readMigrationState(input) {
  const dataDir = String(input.dataDir || '');
  const storage = input.storage || null;
  const legacyKeys = Array.isArray(input.legacy) ? input.legacy : null;
  const sidecar = input.sidecar && typeof input.sidecar === 'object' ? input.sidecar : null;

  const objects = storage && typeof storage.getAllObjects === 'function'
    ? storage.getAllObjects()
    : readDataArray(dataDir, RAW_MATERIALS_FILE);

  const final = storage ? assessFinalStoreEmpty(storage) : probeFinalFromDisk(dataDir);
  const businessObjectCount = typeof final.businessObjectCount === 'number'
    ? final.businessObjectCount
    : (objects || []).filter((o) => o && o.type !== 'migration_ledger').length;
  // M1：台账落在独立侧车区域（治理记录不能被它正在迁移的数据覆盖）。侧车存在就以它为准；
  // 兼容早期把台账写在 raw-materials.json 里的形态（M0 及 D2-6 矩阵）。
  const ledger = (sidecar && sidecar.ledger && sidecar.ledger.type === 'migration_ledger')
    ? sidecar.ledger
    : latestLedger(objects);
  const ledgerView = projectLedger(ledger);
  const cutoverRead = dataDir ? readCutoverManifest(dataDir) : { ok: false, reason: 'absent' };

  const blockers = [];
  if (!final.empty) {
    blockers.push(businessObjectCount === 0
      ? {
        code: 'target_ledger_only',
        message: '正式档案里只有迁移台账残迹（没有业务数据），要先收敛现场或按恢复路径续跑，不能直接重新开始',
      }
      : {
        code: 'target_not_empty',
        message: '正式档案里已经有独立业务数据，正式迁移不做两库合并',
      });
  }
  let cutoverView = null;
  if (cutoverRead.ok) {
    cutoverView = {
      present: true, ok: true, reason: null,
      digest: cutoverRead.digest,
      migration_id: cutoverRead.manifest.migration_id,
      source_snapshot_id: cutoverRead.manifest.source_snapshot_id,
      object_count: cutoverRead.manifest.final_checksum.object_count,
      event_count: cutoverRead.manifest.final_checksum.event_count,
      committed_at: cutoverRead.manifest.committed_at || null,
    };
  } else if (cutoverRead.reason !== 'absent') {
    cutoverView = { present: true, ok: false, reason: cutoverRead.reason };
    blockers.push({
      code: 'cutover_manifest_invalid',
      message: '切换凭证存在但校验不通过（' + cutoverRead.reason + '），不猜用哪个数据源',
    });
  } else {
    cutoverView = { present: false, ok: true, reason: null };
  }
  if (ledgerView && ledgerView.error) {
    blockers.push({
      code: 'ledger_error',
      message: '上次迁移停在失败阶段（' + ledgerView.error.code + ' @ ' + ledgerView.error.step + '），需先收敛现场',
    });
  }

  // ── 阶段推导（只用台账与凭证两个事实源，不猜）──
  let stage;
  if (cutoverRead.ok && cutoverView && cutoverView.present) {
    stage = ledgerView && ledgerView.current_stage ? ledgerView.current_stage : 'restart_required';
  } else if (cutoverView && cutoverView.present && !cutoverRead.ok) {
    stage = 'recovery';
  } else if (ledgerView && ledgerView.current_stage) {
    stage = ledgerView.current_stage === 'rollback_required' ? 'recovery' : ledgerView.current_stage;
  } else {
    stage = 'not_started';
  }
  if (stage === 'rollback_required') stage = 'recovery';

  const canMigrate = stage === 'not_started' && final.empty && !blockers.length;

  // ── legacy 清单：renderer 只给键与字节，注册状态由主进程判（值不跨越 IPC）──
  let legacy = null;
  if (legacyKeys) {
    const unknownKeys = [];
    const parseErrors = [];
    let presentCount = 0;
    let knownCount = 0;
    let totalBytes = 0;
    const seen = new Set();
    for (const item of legacyKeys) {
      const key = item && typeof item.key === 'string' ? item.key : null;
      if (!key || !key.startsWith('gp:') || seen.has(key)) continue;
      seen.add(key);
      const bytes = Number.isFinite(item.bytes) && item.bytes > 0 ? Math.trunc(item.bytes) : 0;
      presentCount += 1;
      totalBytes += bytes;
      const asset = getLegacyAsset(key);
      if (asset || key.startsWith('gp:backup-')) knownCount += 1;
      else unknownKeys.push(key);
      if (item.parseOk === false) parseErrors.push(key);
    }
    legacy = {
      scanned: true,
      presentCount,
      knownCount,
      unknownKeys,
      parseErrors,
      backupSnapshotCount: Array.from(seen).filter((k) => k.startsWith('gp:backup-')).length,
      totalBytes,
      // M1 才在主进程内对 stage 快照做值级扫描；这里必须如实标注"没扫过"
      plaintextSecrets: { scanned: false, found: null, count: null },
    };
  }

  return {
    schema: MIGRATION_STATE_SCHEMA,
    stage,
    cutover_state: cutoverView && cutoverView.present
      ? (cutoverRead.ok ? 'committed' : 'invalid')
      : 'none',
    can_migrate: canMigrate,
    converging: CONVERGING_STAGES.has(stage) || stage === 'recovery',
    blockers,
    ledger: ledgerView,
    cutover: cutoverView,
    final: {
      empty: final.empty === true,
      code: final.code,
      objectCount: final.objectCount || 0,
      businessObjectCount,
      eventCount: final.eventCount || 0,
    },
    legacy,
    data_dir_exists: !!dataDir && fs.existsSync(dataDir),
    checked_at: new Date().toISOString(),
  };
}

module.exports = {
  MIGRATION_STATE_SCHEMA,
  CONVERGING_STAGES,
  readMigrationState,
  probeFinalFromDisk,
  latestLedger,
  projectLedger,
};