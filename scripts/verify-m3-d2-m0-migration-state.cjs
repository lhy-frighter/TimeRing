'use strict';
/**
 * M3·D2-M0 档案迁移只读投影（S5）：控制器语义 + 静态门。
 *
 * A 控制器（真跑 readMigrationState，不触网、不构造生产库）：
 *   A1 目录不存在 → not_started / 空目标 / 可迁移 / 无凭证
 *   A2 目录存在但无文件 → 同上且 data_dir_exists=true
 *   A3 目标有业务对象 → 空判定为 false + target_not_empty + 不可迁移
 *   A4 目标只有 migration_ledger → target_ledger_only（不误导成"已有两库"）
 *   A5 台账 + 有效切换凭证 → stage 取台账、cutover_state=committed、converging
 *   A6 凭证被篡改 → cutover_state=invalid、stage=recovery、blocker 带具体 reason
 *   A7 台账带 error → blocker ledger_error（阶段不猜）
 *   A8 rollback_required 折叠成 recovery
 *   A9 legacy 摘要只回计数与未登记键，不含任何值
 *   A10 storage 注入路径与磁盘探测一致（businessObjectCount 过滤台账）
 *   A11 只读：两次调用前后目录文件清单/大小/mtime 完全不变；legacy 会话不建目录
 * B 静态门：
 *   B1 gp:migration:state 只读注册（isTrustedSender、无文件可写门、无写入调用）
 *   B2 preload 只暴露 gpMigration.state，没有任何迁移写方法
 *   B3 legacy 资产登记含 gp:migration
 *   B4 gp:data:session 两个分支都回传 migration 投影
 *   B5 web 侧只读：bridge 无写 IPC、徽标与「我的」页都挂上了阶段文案
 *   B6 M0 不改模式：MIGRATION_COMPLETE 仍为 false（切换是 M1 的事）
 *
 * 运行：node scripts/verify-m3-d2-m0-migration-state.cjs
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const CTRL = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-controller.cjs'));
const CUT = require(path.join(ROOT, 'electron', 'lib', 'migration', 'cutover-manifest.cjs'));
const REGISTRY = require(path.join(ROOT, 'electron', 'lib', 'migration', 'legacy-asset-registry.cjs'));

let passed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('[PASS] ' + name + (detail ? '  ' + detail : ''));
  } else {
    failures.push(name + (detail ? '  → ' + detail : ''));
    console.log('[FAIL] ' + name + (detail ? '  ' + detail : ''));
  }
}

function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function mkTmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m0-' + tag + '-')); }
const NOW = '2026-12-11T10:00:00.000Z';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** 手写 DataFile 信封（控制器只做磁盘探测，不校验业务 schema） */
function writeEnvelope(dir, file, data) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), JSON.stringify({ version: 1, data }, null, 2), 'utf8');
}

function ledgerObject(over) {
  const { objects } = B.createMigrationLedger(NOW);
  return { ...objects[0], ...over, updated_at: over.updated_at || NOW };
}

/** 目录快照（判断"只读"用）：文件名 + 大小 + mtimeMs */
function snapshotDir(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).sort(); } catch { return 'absent'; }
  return names.map((n) => {
    const st = fs.statSync(path.join(dir, n));
    return n + ':' + st.size + ':' + st.mtimeMs;
  }).join('|');
}

// ── A1/A2 空档案 ──
console.log('\n── A 控制器语义 ──');
{
  const missing = path.join(mkTmp('missing'), 'growth-data');
  const s1 = CTRL.readMigrationState({ dataDir: missing, storage: null, legacy: null });
  ok('A1 目录不存在 → not_started / 空目标 / 可迁移 / 无凭证',
    s1.schema === 'gp-migration-state-v1'
    && s1.stage === 'not_started'
    && s1.final.empty === true && s1.final.objectCount === 0 && s1.final.businessObjectCount === 0
    && s1.cutover_state === 'none' && s1.cutover.present === false
    && s1.can_migrate === true && s1.converging === false && s1.blockers.length === 0
    && s1.legacy === null && s1.data_dir_exists === false
    && typeof s1.checked_at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(s1.checked_at),
    JSON.stringify({ stage: s1.stage, can: s1.can_migrate, exists: s1.data_dir_exists }));

  const emptyDir = path.join(mkTmp('emptydir'), 'growth-data');
  fs.mkdirSync(emptyDir, { recursive: true });
  const s2 = CTRL.readMigrationState({ dataDir: emptyDir });
  ok('A2 目录存在但无文件 → 同 A1 且 data_dir_exists=true',
    s2.stage === 'not_started' && s2.final.empty === true
    && s2.can_migrate === true && s2.data_dir_exists === true);
}

// ── A3 目标有业务对象 ──
{
  const dir = mkTmp('biz');
  writeEnvelope(dir, 'raw-materials.json', [
    { id: 'u-1', type: 'note', title: '既有笔记' },
    { id: 'u-2', type: 'action', title: '既有行动' },
  ]);
  writeEnvelope(dir, 'event-ledger.json', [{ id: 'e-1', event_type: 'created', object_id: 'u-1' }]);
  const s = CTRL.readMigrationState({ dataDir: dir });
  ok('A3 目标有业务对象 → empty=false + target_not_empty + 不可迁移',
    s.final.empty === false && s.final.objectCount === 2 && s.final.businessObjectCount === 2
    && s.final.eventCount === 1
    && s.final.code === 'target_not_empty'
    && s.blockers.length === 1 && s.blockers[0].code === 'target_not_empty'
    && s.can_migrate === false && s.stage === 'not_started',
    JSON.stringify(s.blockers));
}

// ── A4 目标只有迁移台账 ──
{
  const dir = mkTmp('ledgeronly');
  writeEnvelope(dir, 'raw-materials.json', [ledgerObject({ current_stage: 'maintenance_entered' })]);
  const s = CTRL.readMigrationState({ dataDir: dir });
  ok('A4 目标只有 migration_ledger → target_ledger_only（不谎称已有两库）',
    s.final.empty === false && s.final.objectCount === 1 && s.final.businessObjectCount === 0
    && s.blockers.length === 1 && s.blockers[0].code === 'target_ledger_only'
    && s.can_migrate === false && s.stage === 'maintenance_entered' && s.converging === true,
    JSON.stringify(s.blockers));
}

// ── A5 台账 + 有效凭证 ──
{
  const dir = mkTmp('committed');
  fs.mkdirSync(dir, { recursive: true });
  const fc = { objects_sha256: sha('objs'), events_sha256: sha('evs'), object_count: 7, event_count: 9 };
  const manifest = CUT.buildCutoverManifest({
    migrationId: '11111111-1111-4111-8111-111111111111',
    sourceSnapshotId: '22222222-2222-4222-8222-222222222222',
    sourceManifestHash: sha('manifest'),
    finalChecksum: fc,
    now: NOW,
  });
  const w = CUT.writeCutoverManifestAtomic(dir, manifest);
  writeEnvelope(dir, 'raw-materials.json', [ledgerObject({
    current_stage: 'restart_required',
    migration_id: manifest.migration_id,
  })]);
  const s = CTRL.readMigrationState({ dataDir: dir });
  ok('A5 台账 + 有效凭证 → stage=restart_required / committed / converging',
    w.ok === true && typeof w.digest === 'string' && w.digest.startsWith('sha256:')
    && s.stage === 'restart_required' && s.cutover_state === 'committed'
    && s.cutover.present === true && s.cutover.ok === true && s.cutover.reason === null
    && s.cutover.digest === w.digest
    && s.cutover.object_count === 7 && s.cutover.event_count === 9
    && s.ledger && s.ledger.current_stage === 'restart_required'
    && s.ledger.migration_id === manifest.migration_id
    && s.converging === true && s.can_migrate === false
    && !s.blockers.some((b) => b.code === 'cutover_manifest_invalid'),
    JSON.stringify({ stage: s.stage, cut: s.cutover_state }));
}

// ── A6 凭证被篡改 ──
{
  const dir = mkTmp('tamper');
  fs.mkdirSync(dir, { recursive: true });
  const manifest = CUT.buildCutoverManifest({
    migrationId: '33333333-3333-4333-8333-333333333333',
    sourceSnapshotId: '44444444-4444-4444-8444-444444444444',
    sourceManifestHash: sha('manifest-2'),
    finalChecksum: { objects_sha256: sha('o2'), events_sha256: sha('e2'), object_count: 1, event_count: 1 },
    now: NOW,
  });
  CUT.writeCutoverManifestAtomic(dir, manifest);
  const p = path.join(dir, CUT.CUTOVER_MANIFEST_FILE);
  const tampered = JSON.parse(fs.readFileSync(p, 'utf8'));
  // 改内容但不改 digest 字段 → 摘要对不上
  const envKey = Object.keys(tampered).find((k) => k === 'manifest') || null;
  if (envKey) tampered.manifest.final_checksum.object_count = 999;
  fs.writeFileSync(p, JSON.stringify(tampered), 'utf8');
  const s = CTRL.readMigrationState({ dataDir: dir });
  ok('A6 凭证被篡改 → invalid / recovery / blocker 带具体 reason',
    s.cutover_state === 'invalid' && s.cutover.ok === false && s.stage === 'recovery'
    && s.blockers.some((b) => b.code === 'cutover_manifest_invalid'
      && /digest_mismatch|bad_envelope|undigestable|bad_manifest_schema/.test(b.message))
    && s.can_migrate === false && s.converging === true,
    JSON.stringify({ cut: s.cutover, blockers: s.blockers }));
}

// ── A7 台账 error ──
{
  const dir = mkTmp('ledgererr');
  writeEnvelope(dir, 'raw-materials.json', [ledgerObject({
    current_stage: 'maintenance_entered',
    error: {
      code: 'ERR_MIGRATION_CHUNK_FAILED', step: 'load-chunk-3',
      sanitized_summary: '分块装载失败', occurred_at: NOW, resume_to: 'staging_in_progress',
    },
  })]);
  const s = CTRL.readMigrationState({ dataDir: dir });
  ok('A7 台账带 error → blocker ledger_error 且阶段不猜',
    s.stage === 'maintenance_entered'
    && s.blockers.some((b) => b.code === 'ledger_error' && /load-chunk-3/.test(b.message))
    && s.ledger.error && s.ledger.error.code === 'ERR_MIGRATION_CHUNK_FAILED'
    && s.ledger.error.step === 'load-chunk-3' && s.ledger.error.resume_to === 'staging_in_progress',
    JSON.stringify(s.blockers));
}

// ── A8 rollback_required → recovery ──
{
  const dir = mkTmp('rollback');
  writeEnvelope(dir, 'raw-materials.json', [ledgerObject({ current_stage: 'rollback_required' })]);
  const s = CTRL.readMigrationState({ dataDir: dir });
  ok('A8 rollback_required 折叠为 recovery 且不可迁移',
    s.stage === 'recovery' && s.converging === true && s.can_migrate === false);
}

// ── A9 legacy 摘要 ──
{
  const legacy = [
    { key: 'gp:raw-materials', bytes: 1000, parseOk: true },
    { key: 'gp:chat-threads', bytes: 2000, parseOk: false },
    { key: 'gp:view-cache', bytes: 300, parseOk: true },
    { key: 'gp:backup-2026-12-01', bytes: 4096, parseOk: true },
    { key: 'gp:weird-unknown', bytes: 7, parseOk: true },
    { key: 'gp:raw-materials', bytes: 1000, parseOk: true }, // 重复键按一次算
    { key: 'not-gp:x', bytes: 9999, parseOk: true },          // 非 gp: 前缀忽略
  ];
  const s = CTRL.readMigrationState({ dataDir: path.join(mkTmp('legacy'), 'growth-data'), legacy });
  const L = s.legacy;
  ok('A9 legacy 摘要只回计数/未登记键/解析失败，不含值',
    L && L.scanned === true
    && L.presentCount === 5
    && L.knownCount === 4
    && JSON.stringify(L.unknownKeys) === JSON.stringify(['gp:weird-unknown'])
    && JSON.stringify(L.parseErrors) === JSON.stringify(['gp:chat-threads'])
    && L.backupSnapshotCount === 1
    && L.totalBytes === 1000 + 2000 + 300 + 4096 + 7
    && L.plaintextSecrets.scanned === false && L.plaintextSecrets.found === null
    && JSON.stringify(L).indexOf('"value"') === -1,
    JSON.stringify(L));
  const s0 = CTRL.readMigrationState({ dataDir: L ? '' : '', legacy: [] });
  ok('A9b legacy 传空数组 → scanned=true 且 presentCount=0（区分"没上报"与"上报为空"）',
    s0.legacy && s0.legacy.scanned === true && s0.legacy.presentCount === 0,
    JSON.stringify(s0.legacy && { p: s0.legacy.presentCount, s: s0.legacy.scanned }));
}

// ── A10 storage 注入路径 ──
{
  const dir = mkTmp('storage');
  const store = new B.JsonFileStorage(dir);
  const { objects, events } = B.createMigrationLedger(NOW);
  const ledger = { ...objects[0], current_stage: 'not_started' };
  store.commitDomain({
    command: 'seed-m0-verify',
    idempotencyKey: 'm0-verify-seed-1',
    fingerprint: sha('m0-verify-seed-1'),
    upsertObjects: [ledger],
    appendEvents: [],
  });
  const s = CTRL.readMigrationState({ dataDir: dir, storage: store });
  const onDisk = CTRL.readMigrationState({ dataDir: dir, storage: null });
  ok('A10 storage 注入与磁盘探测一致（台账不计入业务对象）',
    s.final.objectCount === 1 && s.final.businessObjectCount === 0
    && s.blockers.length === 1 && s.blockers[0].code === 'target_ledger_only'
    && onDisk.final.objectCount === s.final.objectCount
    && onDisk.stage === s.stage && onDisk.cutover_state === s.cutover_state,
    JSON.stringify({ store: s.final, disk: onDisk.final }));
}

// ── A11 只读 ──
{
  const dir = mkTmp('readonly');
  writeEnvelope(dir, 'raw-materials.json', [ledgerObject({ current_stage: 'staging_in_progress' })]);
  const before = snapshotDir(dir);
  CTRL.readMigrationState({ dataDir: dir });
  CTRL.readMigrationState({ dataDir: dir, legacy: [{ key: 'gp:raw-materials', bytes: 10, parseOk: true }] });
  const after = snapshotDir(dir);
  ok('A11 两次读取前后目录文件清单/大小/mtime 完全不变（纯只读）',
    before === after, before === after ? '' : before + ' → ' + after);

  const phantom = path.join(mkTmp('phantom'), 'growth-data');
  CTRL.readMigrationState({ dataDir: phantom, storage: null });
  ok('A11b legacy 会话读状态不会创建 growth-data 目录',
    fs.existsSync(phantom) === false);
}

// ── B 静态门 ──
console.log('\n── B 静态门 ──');
{
  const mainSrc = read('electron/main.cjs');
  const preloadSrc = read('electron/preload.cjs');
  const sessionStart = mainSrc.indexOf("ipcMain.handle('gp:data:session'");
  const sessionEnd = mainSrc.indexOf('// ── D2·M0 档案迁移只读投影', sessionStart);
  const sessionBody = sessionStart > -1 && sessionEnd > sessionStart
    ? mainSrc.slice(sessionStart, sessionEnd) : '';

  const migStart = mainSrc.indexOf("ipcMain.handle('gp:migration:state'");
  const migEnd = migStart > -1 ? mainSrc.indexOf('});', migStart) : -1;
  const migBody = migStart > -1 ? mainSrc.slice(migStart, migEnd + 3) : '';

  ok('B1 gp:migration:state 只读注册（trusted sender / 无文件写门 / 无写入调用）',
    migStart > -1
    && migBody.includes('isTrustedSender(e)')
    && migBody.includes('computeMigrationState(')
    && !/requireFileWritable|assertErasureIdleForBusiness|commitDomain|insertObject|appendEvent|fs\.(write|mkdir|rename|unlink)/.test(migBody)
    && !migBody.includes('enqueue('),
    migBody ? migBody.replace(/\s+/g, ' ').slice(0, 130) : 'handler missing');

  ok('B1b computeMigrationState 只在 file 会话下碰存储，且异常降级为 stage=unknown',
    /function computeMigrationState\(legacy\)/.test(mainSrc)
    && /STORAGE_SESSION\.fileWritable/.test(mainSrc.slice(mainSrc.indexOf('function computeMigrationState'), mainSrc.indexOf('function computeMigrationState') + 1600))
    && /stage: 'unknown'/.test(mainSrc.slice(mainSrc.indexOf('function computeMigrationState'), mainSrc.indexOf('function computeMigrationState') + 1600)));

  ok('B2 preload 暴露 gpMigration 的 state/status + M1 八动作（十通道齐备，无任意通道透传）',
    preloadSrc.includes('gpMigration:')
    && (preloadSrc.match(/'gp:migration:/g) || []).length >= 10
    && ['state', 'status', 'preview', 'accept', 'begin', 'stage', 'backup', 'verify', 'commit', 'abort']
      .every((name) => new RegExp('\\b' + name + ':\\s*\\(').test(preloadSrc))
    && !/ipcRenderer\.invoke\([^)]*\+/.test(preloadSrc));

  ok('B3 legacy 资产登记含 gp:migration（ipc-channel，非存储）',
    !!REGISTRY.getLegacyAsset('gp:migration')
    && REGISTRY.getLegacyAsset('gp:migration').kind === 'ipc-channel'
    && REGISTRY.getLegacyAsset('gp:migration').disposition === 'n/a');

  ok('B4 gp:data:session 两个分支都回传 migration 投影',
    sessionBody.length > 0
    && (sessionBody.match(/migration_state: migration\.stage/g) || []).length >= 2
    && /mode: 'legacy',[^}]*migration\s*}/.test(sessionBody)
    && /\n\s*migration,\r?\n/.test(sessionBody),
    'len=' + sessionBody.length
      + ' stageHits=' + (sessionBody.match(/migration_state: migration\.stage/g) || []).length);
}

{
  const bridge = read('apps/web/src/services/migration-bridge.ts');
  const badge = read('apps/web/src/components/StorageBadge.tsx');
  const page = read('apps/web/src/pages/ProfilePage.tsx');
  const section = read('apps/web/src/components/ArchiveLocationSection.tsx');

  ok('B5 web 侧桥：读写都经 gpMigration，不碰 ipcRenderer / 文件路径 / 明文密钥',
    !bridge.includes('ipcRenderer')
    && !/require\(|fs\.|path\.join\(/.test(bridge)
    && bridge.includes('export function readLegacyKeyDigests')
    && bridge.includes('buildLegacyMigrationPayload')
    && ['runMigrationPreview', 'acceptMigrationItems', 'beginMigration', 'stageMigrationChunks',
      'runMigrationBackup', 'runMigrationVerify', 'runMigrationCommit', 'runMigrationAbort']
      .every((fn) => bridge.includes('export async function ' + fn)));

  ok('B5b 徽标显示档案状态文案（与设置页共用同一翻译口径）',
    badge.includes('migrationStageCopy')
    && badge.includes('gp-storage-badge-stage')
    && badge.includes('session(readLegacyKeyDigests())'));

  ok('B5c 「我的 → 模型与数据」挂上档案位置区块，且 M1 四态与八动作按钮齐备',
    page.includes("import { ArchiveLocationSection } from '../components/ArchiveLocationSection';")
    && page.includes('data-testid="gp-profile-archive"')
    && section.includes('data-testid="gp-archive-stage"')
    && section.includes('readMigrationState')
    && !/invoke\(|ipcRenderer/.test(section)
    && section.includes('data-testid="gp-migration-overlay"')
    && ['gp-migration-preview', 'gp-migration-accept', 'gp-migration-begin',
      'gp-migration-commit', 'gp-migration-abort'].every((id) => section.includes('testid="' + id + '"'))
    && section.includes('不要关闭应用'));

  ok('B5d 阶段文案覆盖 M0 全部阶段且迁移中提示不要关闭应用',
    ['not_started', 'restart_required', 'cutover_verified', 'legacy_retention', 'completed', 'recovery']
      .every((s) => bridge.includes(s + ':'))
    && bridge.includes('不要关闭应用')
    && /isConvergingStage/.test(bridge));
}

{
  const mainSrc = read('electron/main.cjs');
  ok('B6 M1 启动快照：MIGRATION_COMPLETE 由 probeCutoverComplete 一次性求值（不再是常量 false）',
    /const MIGRATION_COMPLETE = \(\(\) => \{/.test(mainSrc)
    && mainSrc.includes('migrationOrchestrator.probeCutoverComplete(')
    && !/const MIGRATION_COMPLETE = false/.test(mainSrc));
}

console.log('');
if (failures.length) {
  console.log('VERIFY_M3_D2_M0_MIGRATION_STATE_FAIL: ' + failures.length + ' 组断言未通过');
  for (const f of failures) console.log('  · ' + f);
  process.exitCode = 1;
} else {
  console.log('VERIFY_M3_D2_M0_MIGRATION_STATE_PASS (' + passed + ' assertions)');
}