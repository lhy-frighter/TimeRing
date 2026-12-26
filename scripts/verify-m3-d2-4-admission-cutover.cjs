'use strict';
/**
 * M3·D2-4 验证：准入三档分级与用户逐条接受、verification 推进前提、
 * CutoverManifest 原子提交后本会话仍维护态（不在线切 file）、幂等重提、三证一致、缺凭证进 recovery。
 * 纯 node（内存测试保护器），不触网不起 Electron，文件只在 os.tmpdir。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const B = require('../electron/vendor/kernel-main.cjs');
const Adm = require('../electron/lib/migration/migration-admission.cjs');
const CC = require('../electron/lib/migration/cutover-commit.cjs');
const CM = require('../electron/lib/migration/cutover-manifest.cjs');
const Sess = require('../electron/lib/migration/migration-session.cjs');
const { StagingStore } = require('../electron/lib/migration/staging-store.cjs');
const { EncryptedBackupService } = require('../electron/lib/migration/encrypted-backup.cjs');
const { createTestKeyProtector } = require('../electron/lib/migration/key-protector.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code || e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d24-'));
const sha64 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const cleanInput = () => ({
  secretFindings: [], finalStoreStatus: 'empty',
  backup: { verified: true, backup_id: 'bk-1' }, chunksComplete: true,
  eventOrderDeterministic: true, sourceParseFailures: [], quarantine: [], integrityPending: [],
});
function walkTo(ledger, target, extra = {}) {
  const chain = ['previewed', 'awaiting_confirmation', 'maintenance_entered', 'source_frozen',
    'snapshot_received', 'backup_verified', 'staging_ready', 'verification_passed',
    'cutover_manifest_committed', 'restart_required'];
  let l = ledger;
  for (const s of chain.slice(0, chain.indexOf(target) + 1)) {
    const opts = { expectedVersion: l.expected_version, at: '2026-09-09T00:00:00Z', ...(extra[s] || {}) };
    l = B.advanceMigrationStage(l, s, opts).objects[0];
  }
  return l;
}

(async () => {
  console.log('M3·D2-4 准入分级 + cutover 提交/重启边界');

  // ── 1. 准入分级：干净即 ready；各类问题归到正确档位 ─────────
  let r = Adm.gradeMigrationReadiness(cleanInput());
  assert.strictEqual(r.grade, 'ready');
  let blk = Adm.gradeMigrationReadiness({ ...cleanInput(), secretFindings: [{ key: 'gp:model-config', path: 'deepseekApiKey' }] });
  assert.strictEqual(blk.grade, 'blocked');
  assert.ok(blk.blocking.some((i) => i.code === 'plaintext_secret_present'));
  blk = Adm.gradeMigrationReadiness({ ...cleanInput(), finalStoreStatus: 'target_not_empty' });
  assert.ok(blk.blocking.some((i) => i.code === 'target_not_empty'));
  blk = Adm.gradeMigrationReadiness({ ...cleanInput(), backup: { verified: false } });
  assert.ok(blk.blocking.some((i) => i.code === 'backup_not_verified'));
  blk = Adm.gradeMigrationReadiness({ ...cleanInput(), chunksComplete: false });
  assert.ok(blk.blocking.some((i) => i.code === 'chunks_incomplete'));
  blk = Adm.gradeMigrationReadiness({ ...cleanInput(), eventOrderDeterministic: false });
  assert.ok(blk.blocking.some((i) => i.code === 'event_order_undeterminable'));
  // 成长对象源整体损坏=阻断；工作空间源损坏=待接受；可重建展示态=非阻断
  let mix = Adm.gradeMigrationReadiness({
    ...cleanInput(),
    sourceParseFailures: [
      { source_key: 'gp:raw-materials', note: 'JSON 截断' },
      { source_key: 'gp:chat-threads', note: '坏' },
      { source_key: 'gp:view-cache', note: '坏' },
    ],
  });
  assert.ok(mix.blocking.some((i) => i.code === 'core_source_unparseable'));
  assert.ok(mix.user_accept_required.some((i) => i.code === 'workspace_source_unparseable'));
  assert.ok(mix.non_blocking.some((i) => i.code === 'rebuildable_source_skipped'));
  // 隔离记录分级
  mix = Adm.gradeMigrationReadiness({
    ...cleanInput(),
    quarantine: [
      { reason: 'unknown_fields', source_key: 'gp:raw-materials', source_record_id: 'r1' },
      { reason: 'invalid_enum', source_key: 'gp:raw-materials', source_record_id: 'r2' },
      { reason: 'duplicate_event', source_key: 'gp:event-ledger', source_record_id: 'e3' },
    ],
    integrityPending: [{ record_id: 'a1', type: 'action', missing_refs: ['c-missing'] }],
  });
  assert.strictEqual(mix.grade, 'awaiting_user_acceptance');
  assert.ok(mix.non_blocking.some((i) => i.code === 'unknown_fields_quarantined'));
  assert.ok(mix.non_blocking.some((i) => i.code === 'duplicate_event_deduped'));
  assert.ok(mix.user_accept_required.some((i) => i.code === 'quarantine_invalid_enum'));
  assert.ok(mix.user_accept_required.some((i) => i.code === 'integrity_pending_link'));
  ok('准入三档分级正确：blocking/user_accept/non_blocking 各归其位');

  // ── 2. 用户逐条接受：显式 id 才放行；未知 id 报错；blocking 不能被接受掉 ─
  const pendingIds = mix.user_accept_required.map((i) => i.id);
  const half = Adm.applyUserAcceptance(mix, [pendingIds[0]], '2026-09-09T01:00:00Z');
  assert.strictEqual(half.grade, 'awaiting_user_acceptance');
  assert.strictEqual(half.summary.accepted, 1);
  expectThrow(() => Adm.applyUserAcceptance(mix, ['nope-id']), 'ERR_UNKNOWN_ACCEPT_ITEM');
  const full = Adm.applyUserAcceptance(mix, pendingIds, '2026-09-09T01:00:00Z');
  assert.strictEqual(full.grade, 'ready');
  assert.ok(full.user_accept_required.every((i) => i.accepted && i.accepted_at));
  const blockedReport = Adm.gradeMigrationReadiness({ ...cleanInput(), chunksComplete: false });
  const stillBlocked = Adm.applyUserAcceptance(blockedReport, [], '2026-09-09T01:00:00Z');
  assert.strictEqual(stillBlocked.grade, 'blocked');
  ok('用户接受逐条显式：部分接受仍 pending、全接受才 ready、未知 id 拒绝、blocking 不可接受掉');

  // ── 3. prepareVerification：阶段/准入/备份前提齐全才推进，counts 落账 ──
  let ledger = walkTo(B.createMigrationLedger('2026-09-09T00:00:00Z').objects[0], 'staging_ready', {
    snapshot_received: { sourceSnapshotId: 'snap-1', sourceManifestHash: sha64('source-manifest') },
  });
  expectThrow(() => CC.prepareVerification({
    ledger, admissionReport: half, // 仍有 pending
    assembled: { object_count: 1, event_count: 1 }, backup: { verified: true, backup_id: 'bk-1' },
  }), 'ERR_ADMISSION_NOT_READY');
  expectThrow(() => CC.prepareVerification({
    ledger, admissionReport: Adm.gradeMigrationReadiness(cleanInput()),
    assembled: { object_count: 1, event_count: 1 }, backup: { verified: false },
  }), 'ERR_BACKUP_NOT_VERIFIED');
  const assembled = {
    object_count: 2, event_count: 3, event_archive_count: 2,
    objects_sha256: sha64('objs'), events_sha256: sha64('evts'), integrity_pending: [],
  };
  const pv = CC.prepareVerification({
    ledger, admissionReport: Adm.gradeMigrationReadiness(cleanInput()),
    assembled, backup: { verified: true, backup_id: 'bk-1' }, at: '2026-09-09T02:00:00Z',
  });
  assert.strictEqual(pv.ledger.current_stage, 'verification_passed');
  assert.deepStrictEqual(pv.ledger.counts, { objects: 2, events: 3 });
  assert.ok(pv.ledger.backup_refs.includes('bk-1'));
  ledger = pv.ledger;
  ok('verification 推进前提严格（阶段/准入/备份），counts 与 backup_refs 落账');

  // ── 4. commitCutover：凭证原子落盘→restart_required，本会话仍拒绝业务写、不开放 file ─
  const dir = mkTmp();
  const dataDir = path.join(dir, 'data');
  expectThrow(() => CC.commitCutover({
    ledger: walkTo(B.createMigrationLedger().objects[0], 'staging_ready'),
    assembled, dataDir,
  }), 'ERR_INVALID_STATE');
  const cc = CC.commitCutover({
    ledger, assembled, dataDir, at: '2026-09-09T03:00:00Z',
  });
  assert.strictEqual(cc.idempotent, false);
  assert.strictEqual(cc.ledger.current_stage, 'restart_required');
  assert.strictEqual(cc.restart_required, true);
  assert.strictEqual(cc.file_writable_in_this_session, false);
  assert.strictEqual(Sess.assertBusinessWriteAllowed('restart_required').allowed, false, 'restart_required 仍在维护门内');
  // 磁盘凭证可独立读取验签
  const read = CM.readCutoverManifest(dataDir);
  assert.ok(read.ok); assert.strictEqual(read.digest, cc.digest);
  // 三证一致（D2-5 新会话启动用同一函数）
  const triple = CM.verifyCutoverTriple(cc.manifest, cc.ledger, assembled);
  assert.deepStrictEqual(triple.mismatches, []);
  // 幂等重提：不推进版本、不重写
  const again = CC.commitCutover({ ledger: cc.ledger, assembled, dataDir, at: '2026-09-09T03:00:00Z' });
  assert.strictEqual(again.idempotent, true);
  assert.strictEqual(again.ledger.expected_version, cc.ledger.expected_version);
  assert.strictEqual(again.digest, cc.digest);
  // 凭证被删而台账已过提交点 → recovery，不猜数据源
  fs.rmSync(path.join(dataDir, CM.CUTOVER_MANIFEST_FILE));
  expectThrow(() => CC.commitCutover({ ledger: cc.ledger, assembled, dataDir }), 'ERR_CUTOVER_MANIFEST_MISSING');
  ok('凭证原子提交后止于 restart_required（本会话不切 file），三证一致、重提幂等、缺凭证进 recovery');

  // ── 5. 与真实 staging/加密备份串通：装配结果→备份→准入→提交，计数贯通 ──
  const root = mkTmp();
  const stage = new StagingStore(path.join(root, 'stage'), 'mig-X');
  const session = Sess.createMigrationSession({ migrationId: 'mig-X', now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'] });
  Sess.ackWindow(session, 'w', 1);
  const note = (id, content) => ({
    id, type: 'note', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    source: 'user', confidence: null, tags: [], status: 'active', content,
  });
  const items = [note(crypto.randomUUID(), '贯通对象一'), note(crypto.randomUUID(), '贯通对象二')];
  stage.ingestChunk({
    token: session.token, key: 'gp:raw-materials', chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen' });
  const evs = [
    { id: 'e1', event_type: 'created', object_id: items[0].id, object_type: 'note', timestamp: 1, actor: 'user', source: 'user', payload: { x: 1 } },
    { id: 'e2', event_type: 'updated', object_id: items[1].id, object_type: 'note', timestamp: 2, actor: 'user', source: 'user', payload: null },
  ];
  stage.ingestChunk({
    token: session.token, key: 'gp:event-ledger', chunk_index: 0, chunk_total: 1, items: evs,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(evs)).digest('hex'),
  }, { session, stage: 'source_frozen' });
  const realAssembled = stage.assemble({ quarantineCount: 0 });
  const svc = new EncryptedBackupService(path.join(root, 'bk'), { protector: createTestKeyProtector('d24') });
  const bmeta = svc.createBackup({ migrationId: 'mig-X', sourceSnapshotId: 'snap-X', content: { items } });
  let lx = walkTo(B.createMigrationLedger().objects[0], 'staging_ready', {
    snapshot_received: { sourceSnapshotId: 'snap-X', sourceManifestHash: sha64('src-X') },
  });
  const pvx = CC.prepareVerification({
    ledger: lx, admissionReport: Adm.gradeMigrationReadiness(cleanInput()),
    assembled: realAssembled, backup: { verified: true, backup_id: bmeta.backup_id },
  });
  const ccx = CC.commitCutover({ ledger: pvx.ledger, assembled: realAssembled, dataDir: path.join(root, 'data') });
  assert.strictEqual(ccx.ledger.counts.objects, 2);
  assert.strictEqual(ccx.ledger.counts.events, 2);
  assert.strictEqual(ccx.manifest.final_checksum.object_count, 2);
  assert.deepStrictEqual(CM.verifyCutoverTriple(ccx.manifest, ccx.ledger, realAssembled).mismatches, []);
  ok('真实 staging 装配 + 加密备份 + 准入 + 提交全链贯通，台账计数与凭证校验和一致');

  for (const d of [dir, root]) fs.rmSync(d, { recursive: true, force: true });
  console.log('\nD2-4 admission+cutover ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
