'use strict';
/**
 * M3·D2-1 验证：MigrationLedger 严格状态机（经 vendor bundle）+ CutoverManifest 原子凭证与三证一致。
 * 不起 Electron、不触网、不接真实数据；文件操作只在 os.tmpdir 隔离目录。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');
const CM = require('../electron/lib/migration/cutover-manifest.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectThrow(fn, codePart) {
  try { fn(); } catch (e) {
    if (codePart && !String((e.code || '') + (e.message || '')).includes(codePart)) {
      throw new Error('错误不含 ' + codePart + '：' + (e.code || e.message));
    }
    return e;
  }
  throw new Error('应抛错但未抛');
}
/** 沿主链推进到目标阶段 */
function walk(ledger, target, bind) {
  const stages = B.MIGRATION_MAIN_STAGES;
  let l = ledger;
  for (let i = stages.indexOf(l.current_stage) + 1; i <= stages.indexOf(target); i++) {
    const opts = Object.assign({ expectedVersion: l.expected_version }, bind && bind(stages[i], l));
    l = B.advanceMigrationStage(l, stages[i], opts).objects[0];
  }
  return l;
}
const sha = (s) => B.checksumOf(s);

(async () => {
  console.log('M3·D2-1 MigrationLedger 状态机 + CutoverManifest 启动凭证');

  // ── 1. 状态机基础 ─────────────────────────────────────
  const created = B.createMigrationLedger();
  let l = created.objects[0];
  assert.strictEqual(l.type, 'migration_ledger');
  assert.strictEqual(l.current_stage, 'not_started');
  assert.strictEqual(B.isGovernanceRecordType('migration_ledger'), true, '迁移台账属治理域');
  // 主链一路到 completed
  l = walk(l, 'completed');
  assert.strictEqual(l.current_stage, 'completed');
  assert.strictEqual(l.terminal, true);
  // 14 段：init + 13 次转移
  assert.strictEqual(l.stage_history.length, B.MIGRATION_MAIN_STAGES.length);
  // 版本从 1 走到 14
  assert.strictEqual(l.expected_version, B.MIGRATION_MAIN_STAGES.length);
  ok('主链 14 段相邻推进到 completed，版本逐段 +1、终态、治理域');

  // ── 2. 非法跳跃 / 版本冲突 / 终态不可变 ─────────────────
  let l2 = B.createMigrationLedger().objects[0];
  expectThrow(() => B.advanceMigrationStage(l2, 'source_frozen', { expectedVersion: 1 }), 'ERR_INVALID_STATE');
  expectThrow(() => B.advanceMigrationStage(l2, 'previewed', { expectedVersion: 5 }), 'ERR_VERSION_CONFLICT');
  expectThrow(() => B.advanceMigrationStage(l, 'failed', { expectedVersion: l.expected_version }), 'ERR_INVALID_STATE');
  ok('跨段跳跃/乐观锁冲突/终态再转移全部拒绝');

  // ── 3. fail→retry 只能回失败前阶段；回退分前后 cutover ──
  let l3 = walk(B.createMigrationLedger().objects[0], 'staging_ready');
  const v3 = l3.expected_version;
  let failed = B.failMigrationStage(l3, {
    expectedVersion: v3, code: 'ERR_BACKUP_UNREADABLE', step: 'backup_verify', sanitizedSummary: '脱敏',
  }).objects[0];
  assert.strictEqual(failed.current_stage, 'failed');
  assert.strictEqual(failed.error.resume_to, 'staging_ready');
  expectThrow(() => B.advanceMigrationStage(failed, 'verification_passed', {
    expectedVersion: failed.expected_version,
  }), '失败前阶段');
  let retried = B.advanceMigrationStage(failed, 'staging_ready', { expectedVersion: failed.expected_version }).objects[0];
  assert.strictEqual(retried.current_stage, 'staging_ready');
  assert.strictEqual(retried.retries, 1);
  assert.strictEqual(retried.error, null);
  // pre/post cutover 回退标记
  const pre = walk(B.createMigrationLedger().objects[0], 'source_frozen');
  const preRb = B.advanceMigrationStage(pre, 'rollback_required', { expectedVersion: pre.expected_version }).objects[0];
  assert.strictEqual(preRb.stage_history.at(-1).rollback_kind, 'pre_cutover');
  const post = walk(B.createMigrationLedger().objects[0], B.CUTOVER_COMMITTED_STAGE);
  const postRb = B.advanceMigrationStage(post, 'rollback_required', { expectedVersion: post.expected_version }).objects[0];
  assert.strictEqual(postRb.stage_history.at(-1).rollback_kind, 'post_cutover_compensation');
  ok('failed 只可回失败前阶段并累计 retry；cutover 前后回退正确标记');

  // ── 4. CutoverManifest 构造与规范化确定性 ───────────────
  const fc = {
    objects_sha256: sha({ a: 1 }), events_sha256: sha([{ id: 'e1' }]),
    object_count: 1, event_count: 1,
  };
  const m1 = CM.buildCutoverManifest({
    migrationId: 'mig-1', sourceSnapshotId: 'snap-1', sourceManifestHash: 'a'.repeat(64), finalChecksum: fc,
    now: '2026-01-01T00:00:00.000Z',
  });
  const m2 = CM.buildCutoverManifest({
    migrationId: 'mig-1', sourceSnapshotId: 'snap-1', sourceManifestHash: 'A'.repeat(64), finalChecksum: fc,
    now: '2026-01-01T00:00:00.000Z',
  });
  assert.strictEqual(CM.digestOf(m1), CM.digestOf(m2), '大小写不影响 hash（统一小写）');
  // 键插入顺序不同也同 digest（canonical）
  const reordered = Object.fromEntries(Object.entries(m1).reverse());
  assert.strictEqual(CM.digestOf(reordered), CM.digestOf(m1), 'canonicalJson 消除键序差异');
  assert.strictEqual(m1.checksum_algorithm, 'sha256');
  assert.strictEqual(m1.canonicalization_version, 1);
  expectThrow(() => CM.buildCutoverManifest({ migrationId: 'x', sourceSnapshotId: 's', sourceManifestHash: 'bad', finalChecksum: fc }));
  ok('凭证构造校验严格，canonical 序列化对大小写/键序确定');

  // ── 5. 原子写 + 回读验签 + 篡改检测 + 无 tmp 残留 ────────
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d21-'));
  const receipt = CM.writeCutoverManifestAtomic(dir, m1);
  assert.ok(receipt.ok && /^sha256:[a-f0-9]{64}$/.test(receipt.digest));
  assert.ok(!fs.existsSync(path.join(dir, CM.CUTOVER_MANIFEST_FILE + '.tmp')), '不得残留 .tmp');
  const read = CM.readCutoverManifest(dir);
  assert.strictEqual(read.ok, true);
  assert.strictEqual(read.digest, receipt.digest);
  // 篡改一个字节 → digest_mismatch
  const fp = path.join(dir, CM.CUTOVER_MANIFEST_FILE);
  const tampered = fs.readFileSync(fp, 'utf8').replace('mig-1', 'mig-2');
  fs.writeFileSync(fp, tampered);
  assert.strictEqual(CM.readCutoverManifest(dir).reason, 'digest_mismatch');
  // 缺失 / 坏文件
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d21b-'));
  assert.strictEqual(CM.readCutoverManifest(dir2).reason, 'absent');
  fs.writeFileSync(path.join(dir2, CM.CUTOVER_MANIFEST_FILE), '{bad json');
  assert.strictEqual(CM.readCutoverManifest(dir2).reason, 'unreadable');
  ok('原子落盘（tmp→回读校验→rename→再验签），篡改/缺失/损坏安全失败且无 tmp 残留');

  // ── 6. 三证一致：新会话启动校验 ─────────────────────────
  // 台账走到 restart_required，并在 source_frozen→snapshot_received 绑定同一 snapshot/hash
  let ledger = walk(B.createMigrationLedger().objects[0], 'source_frozen');
  ledger = B.advanceMigrationStage(ledger, 'snapshot_received', {
    expectedVersion: ledger.expected_version,
    sourceSnapshotId: 'snap-1', sourceManifestHash: 'a'.repeat(64),
  }).objects[0];
  ledger = walk(ledger, 'restart_required');
  const manifest = CM.buildCutoverManifest({
    migrationId: ledger.migration_id, sourceSnapshotId: ledger.source_snapshot_id,
    sourceManifestHash: ledger.source_manifest_hash, finalChecksum: fc,
  });
  const good = CM.verifyCutoverTriple(manifest, ledger, {
    objects_sha256: fc.objects_sha256, events_sha256: fc.events_sha256,
    object_count: 1, event_count: 1,
  });
  assert.strictEqual(good.ok, true, '一致时应通过：' + JSON.stringify(good.mismatches));
  // 各类不一致都能定位
  const bad1 = CM.verifyCutoverTriple(manifest, { ...ledger, migration_id: 'other' }, fc);
  assert.deepStrictEqual(bad1.mismatches, ['migration_id']);
  const bad2 = CM.verifyCutoverTriple(manifest, ledger, { ...fc, objects_sha256: 'b'.repeat(64) });
  assert.ok(bad2.mismatches.includes('objects_checksum'));
  const bad3 = CM.verifyCutoverTriple(manifest, { ...ledger, current_stage: 'previewed' }, fc);
  assert.ok(bad3.mismatches.some((x) => x.startsWith('ledger_stage')));
  const bad4 = CM.verifyCutoverTriple(manifest, ledger, null);
  assert.deepStrictEqual(bad4.mismatches, ['staging_missing']);
  ok('三证一致通过，migration_id/校验和/台账阶段/staging 缺失任一不符都可定位且不放行');

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
  console.log('\nD2-1 ledger+cutover ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
