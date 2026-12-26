'use strict';
/**
 * M3·D2-5 验证：final 事件确定性映射、staging→final 原子落位与崩溃恢复、
 * 新会话三证一致才冻结 file（否则 recovery）、幂等再启、legacy 只读保留、pre/post-cutover 回滚纪律。
 * 纯 node，不触网不起 Electron，文件只在 os.tmpdir。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const B = require('../electron/vendor/kernel-main.cjs');
const Sess = require('../electron/lib/migration/migration-session.cjs');
const { StagingStore } = require('../electron/lib/migration/staging-store.cjs');
const FC = require('../electron/lib/migration/finalize-cutover.cjs');
const CC = require('../electron/lib/migration/cutover-commit.cjs');
const Boot = require('../electron/lib/migration/post-cutover-bootstrap.cjs');
const RR = require('../electron/lib/migration/rollback-retention.cjs');
const CM = require('../electron/lib/migration/cutover-manifest.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code || e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d25-'));
const sha64 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function buildStaging(root, migrationId, objects, events) {
  const stage = new StagingStore(path.join(root, 'stage'), migrationId);
  const session = Sess.createMigrationSession({ migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'] });
  Sess.ackWindow(session, 'w', 1);
  const send = (key, items) => stage.ingestChunk({
    token: session.token, key, chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen' });
  send('gp:raw-materials', objects);
  if (events) send('gp:event-ledger', events);
  const assembled = stage.assemble({ quarantineCount: 0 });
  return { stage, assembled };
}
function note(id, content) {
  return {
    id, type: 'note', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    source: 'user', confidence: null, tags: [], status: 'active', content,
  };
}
function evt(id, objId, ts, payload) {
  return { id, event_type: 'created', object_id: objId, object_type: 'note', timestamp: ts, actor: 'user', source: 'user', payload: payload === undefined ? {} : payload };
}
function newLedger(migrationId) {
  const l = B.createMigrationLedger().objects[0];
  if (migrationId) l.migration_id = migrationId;
  return l;
}
function walkTo(ledger, target, extra = {}) {
  const chain = ['previewed', 'awaiting_confirmation', 'maintenance_entered', 'source_frozen',
    'snapshot_received', 'backup_verified', 'staging_ready', 'verification_passed',
    'cutover_manifest_committed', 'restart_required'];
  let l = ledger;
  for (const s of chain.slice(0, chain.indexOf(target) + 1)) {
    l = B.advanceMigrationStage(l, s, { expectedVersion: l.expected_version, ...(extra[s] || {}) }).objects[0];
  }
  return l;
}

(async () => {
  console.log('M3·D2-5 新会话三证验证/final 落位/回滚纪律');

  // ── 1. final 事件确定性：同输入同 id、schema 合法、旁存 legacy 索引、数字时间转 ISO ─
  const oid = crypto.randomUUID();
  const live = [
    { legacy_event_id: 'old-1', legacy_index: 0, event_type: 'created', object_id: oid, object_type: 'note', timestamp: 0, actor: 'user', source: 'user' },
    { legacy_event_id: 'old-2', legacy_index: 1, event_type: 'updated', object_id: oid, object_type: 'note', timestamp: '2026-09-02T00:00:00Z', actor: 'user', source: 'user' },
  ];
  const f1 = FC.buildFinalEvents(live, 'mig-D');
  const f1again = FC.buildFinalEvents(live, 'mig-D');
  assert.deepStrictEqual(f1.map((e) => e.id), f1again.map((e) => e.id), 'target id 必须确定');
  assert.notStrictEqual(f1[0].id, f1[1].id);
  assert.ok(B.LedgerEventSchema.safeParse(f1[0]).success);
  assert.strictEqual(f1[0].payload.legacy_event_id, 'old-1');
  assert.strictEqual(f1[0].payload.legacy_index, 0);
  assert.strictEqual(f1[0].timestamp, '1970-01-01T00:00:00.000Z');
  // 不同 migration 派生不同 id（隔离）
  const fOther = FC.buildFinalEvents(live, 'mig-X');
  assert.notStrictEqual(fOther[0].id, f1[0].id);
  // 坏事件（object_id 非 uuid）阻断，不静默丢
  expectThrow(() => FC.buildFinalEvents([{ ...live[0], object_id: 'not-uuid' }], 'mig-D'), 'ERR_FINAL_EVENT_INVALID');
  ok('final 事件 v5 确定性映射（同输入同 id、旁存 legacy 索引、时间归一、坏事件阻断）');

  // ── 2. staging→final 原子落位：文件格式 v2、校验和可复算、非空目标拒绝 ──
  // D3a-3-3A：materialize 现在同步生成三层 shadow，migrationId 必须是合法 UUID（first_cutover 身份），
  // 且 created 事件需带对象快照正文（进 archive → 三层 body）。
  const migUuid = crypto.randomUUID();
  const root = mkTmp();
  const objs = [note(crypto.randomUUID(), '对象甲'), note(crypto.randomUUID(), '对象乙')];
  const evs = [
    { id: 'old-1', event_type: 'created', object_id: objs[0].id, object_type: 'note', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', payload: { object: objs[0] } },
    { id: 'old-2', event_type: 'created', object_id: objs[1].id, object_type: 'note', timestamp: '2026-09-02T00:00:00Z', actor: 'user', source: 'user', payload: { object: objs[1] } },
  ];
  const { stage, assembled } = buildStaging(root, migUuid, objs, evs);
  const finalDir = path.join(root, 'final');
  const finalObjs = stage.loadObjectsForFinal();
  const finalLive = stage.loadLiveEventsForFinal();
  const finalChecksum = FC.computeFinalChecksums(finalObjs, finalLive, migUuid);
  assert.strictEqual(finalChecksum.object_count, 2);
  assert.strictEqual(finalChecksum.event_count, 2);
  const mat = FC.materializeFinal(finalDir, finalObjs, finalLive, assembled, { migrationId: migUuid, archive: stage.loadArchiveForFinal() });
  assert.ok(mat.files.includes('raw-materials.json') && mat.files.includes('event-ledger.json') && mat.files.includes('storage-meta.json'));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(finalDir, 'raw-materials.json'), 'utf8')).version, 2);
  assert.deepStrictEqual(FC.verifyFinal(finalDir, finalChecksum, FC.shadowTextHashes(FC.shadowTexts(FC.buildCutoverShadow(finalLive, stage.loadArchiveForFinal(), migUuid)))).mismatches, []);
  // 非空目标拒绝
  const dir2 = mkTmp();
  fs.mkdirSync(dir2, { recursive: true });
  fs.writeFileSync(path.join(dir2, 'raw-materials.json'), JSON.stringify({ version: 2, data: [note(crypto.randomUUID(), '已存在')] }));
  expectThrow(() => FC.materializeFinal(dir2, finalObjs, finalLive, assembled, { migrationId: migUuid, archive: stage.loadArchiveForFinal() }), 'target_not_empty');
  ok('staging→final 原子落位（v2 信封、三文件、回读校验和一致），非空 final 拒绝隐式合并');

  // ── 3. 崩溃恢复：半成品清理后可重落；committed 直接收敛 ──
  // 模拟 prepared 但文件缺失：写状态文件 + 删除一个正式文件
  const stateFile = path.join(finalDir, '.finalize-state.json');
  const savedState = fs.readFileSync(stateFile, 'utf8');
  fs.rmSync(path.join(finalDir, 'event-ledger.json'));
  fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(savedState), phase: 'prepared' }));
  const rec1 = FC.recoverFinalize(finalDir);
  assert.strictEqual(rec1.phase, 'incomplete_cleared');
  assert.ok(!fs.existsSync(path.join(finalDir, 'raw-materials.json')), '半成品应被清掉');
  FC.materializeFinal(finalDir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled, { migrationId: migUuid, archive: stage.loadArchiveForFinal() });
  const rec2 = FC.recoverFinalize(finalDir);
  assert.strictEqual(rec2.phase, 'committed');
  ok('finalize 崩溃恢复：半成品清理后可重落，齐全时收敛 committed');

  // ── 4. 新会话引导：三证一致才 file_session 并推进 cutover_verified；再启幂等；异常进 recovery ──
  // 用 D2-4 流程把凭证写到 dataDir，台账停在 restart_required
  const root2 = mkTmp();
  const migB = crypto.randomUUID();
  const objs2 = [note(crypto.randomUUID(), '引导对象')];
  const evs2 = [{ id: 'e-1', event_type: 'created', object_id: objs2[0].id, object_type: 'note', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', payload: { object: objs2[0] } }];
  const built2 = buildStaging(root2, migB, objs2, evs2);
  const fc2 = FC.computeFinalChecksums(built2.stage.loadObjectsForFinal(), built2.stage.loadLiveEventsForFinal(), migB);
  let ledger = walkTo(newLedger(migB), 'staging_ready', {
    snapshot_received: { sourceSnapshotId: 'snap-B', sourceManifestHash: sha64('src-B') },
  });
  ledger = B.advanceMigrationStage(ledger, 'verification_passed', { expectedVersion: ledger.expected_version }).objects[0];
  const dataDir = path.join(root2, 'data');
  const finalDir2 = path.join(root2, 'final');
  const cc = CC.commitCutover({ ledger, assembled: built2.assembled, finalChecksum: fc2, dataDir });
  assert.strictEqual(cc.ledger.current_stage, 'restart_required');
  // 重启后引导
  const boot = Boot.bootstrapAfterRestart({ dataDir, finalDir: finalDir2, stagingStore: built2.stage, ledger: cc.ledger });
  assert.strictEqual(boot.status, 'file_session');
  assert.deepStrictEqual(boot.advanced, ['cutover_verified']);
  assert.strictEqual(boot.ledger.current_stage, 'cutover_verified');
  assert.deepStrictEqual(FC.verifyFinal(finalDir2, cc.manifest.final_checksum).mismatches, []);
  // 再次启动：幂等，不再推进
  const boot2 = Boot.bootstrapAfterRestart({ dataDir, finalDir: finalDir2, stagingStore: built2.stage, ledger: boot.ledger });
  assert.strictEqual(boot2.status, 'file_session');
  assert.deepStrictEqual(boot2.advanced, []);
  // 无凭证 → no_manifest（维持 legacy）
  const noMan = Boot.bootstrapAfterRestart({ dataDir: mkTmp(), finalDir: mkTmp(), stagingStore: built2.stage, ledger: cc.ledger });
  assert.strictEqual(noMan.status, 'no_manifest');
  // 篡改 final 内容 → recovery
  const rmPath = path.join(finalDir2, 'raw-materials.json');
  const rmEnv = JSON.parse(fs.readFileSync(rmPath, 'utf8'));
  rmEnv.data[0].content = '被篡改';
  fs.writeFileSync(rmPath, JSON.stringify(rmEnv));
  const tampered = Boot.bootstrapAfterRestart({ dataDir, finalDir: finalDir2, stagingStore: built2.stage, ledger: boot.ledger });
  assert.strictEqual(tampered.status, 'recovery');
  assert.ok(tampered.mismatches.includes('objects_sha256'));
  // 凭证与台账 migration 不一致 → recovery
  const wrongLedger = { ...cc.ledger, migration_id: crypto.randomUUID() };
  const bad = Boot.bootstrapAfterRestart({ dataDir, finalDir: mkTmp(), stagingStore: built2.stage, ledger: wrongLedger });
  assert.strictEqual(bad.status, 'recovery');
  ok('新会话：三证一致才冻结 file 并推进、再启幂等；无凭证维持 legacy；篡改/错配一律 recovery 不猜源');

  // ── 5. legacy 只读保留 + pre/post-cutover 回滚纪律 ──
  const plan = RR.buildLegacyRetentionPlan(['gp:raw-materials', 'gp:chat-threads'], { migrationId: migB });
  assert.strictEqual(plan.disposition, 'read_only_retain');
  assert.ok(plan.retained_keys.every((k) => k.writable === false && k.cleanup_requires_user_confirmation));
  const ret = RR.enterLegacyRetention(boot.ledger, {});
  assert.strictEqual(ret.objects[0].current_stage, 'legacy_retention');
  // pre-cutover：staging_ready 可回滚到 rolled_back
  let rb = walkTo(B.createMigrationLedger().objects[0], 'staging_ready');
  assert.strictEqual(RR.rollbackKind('staging_ready'), 'pre_cutover');
  rb = RR.beginRollback(rb, {}).objects[0];
  assert.strictEqual(rb.current_stage, 'rollback_required');
  rb = RR.finishRollback(rb, {}).objects[0];
  assert.strictEqual(rb.current_stage, 'rolled_back');
  assert.strictEqual(rb.terminal, true);
  // post-cutover：cutover_verified 有新数据但未导出 → 拒绝静默降级
  assert.strictEqual(RR.rollbackKind('cutover_verified'), 'post_cutover_compensation');
  expectThrow(() => RR.buildPostCutoverCompensation({
    stage: 'cutover_verified', cutoverGeneration: 0, currentGeneration: 3,
  }), 'ERR_DIVERGED_REQUIRES_EXPORT');
  const comp = RR.buildPostCutoverCompensation({
    stage: 'cutover_verified', cutoverGeneration: 0, currentGeneration: 3, divergedExported: true, backupId: 'bk-1',
  });
  assert.ok(comp.steps.includes('export_new_file_data'));
  assert.ok(comp.forbidden.includes('silent_switch_to_legacy'));
  // 终态不可再回滚
  expectThrow(() => RR.beginRollback(rb, {}), 'ERR_INVALID_STATE');
  ok('legacy 只读保留（不删不写、清理需用户确认）；pre-cutover 可回滚终态，post-cutover 分叉必须先导出、禁止无损降级谎言');

  for (const d of [root, root2, dir2]) fs.rmSync(d, { recursive: true, force: true });
  console.log('\nD2-5 bootstrap+finalize ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
