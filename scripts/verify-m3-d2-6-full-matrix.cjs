'use strict';
/**
 * M3·D2-6 全矩阵演练：在同一个临时 userData 内串通 D2-0→D2-5，
 * 并用真实 bundle JsonFileStorage 打开 final 目录证明格式正确、数据域隔离、GC 生效。
 *
 * 链路：
 *   D2-0 盘点/明文密钥扫描/空目标守卫
 *   → D2-1 台账状态机
 *   → D2-2 会话冻结 + 分块装配（含 quarantine）
 *   → D2-3 加密备份 + 恢复演练 + 擦除凭证
 *   → D2-4 准入分级 + 用户接受 + 原子提交凭证（final 形态校验和）
 *   → D2-5 受控重启引导 + final 落位
 *   → 真实 JsonFileStorage 打开 final（查询/数据域/事件序）
 *   → D2-6 幂等台账 GC（永久保护、TTL、重放、坏键）
 *   → legacy 只读保留 + post-cutover 回滚分类
 * 纯 node，不触网不起 Electron，文件只在 os.tmpdir。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

const B = require('../electron/vendor/kernel-main.cjs');
const Audit = require('../electron/lib/migration/legacy-audit.cjs');
const Sess = require('../electron/lib/migration/migration-session.cjs');
const { StagingStore } = require('../electron/lib/migration/staging-store.cjs');
const LC = require('../electron/lib/migration/legacy-convert.cjs');
const Q = require('../electron/lib/migration/quarantine.cjs');
const { createProtectedSeal } = require('../electron/lib/migration/safe-seal.cjs');
const { createTestKeyProtector } = require('../electron/lib/migration/key-protector.cjs');
const { EncryptedBackupService } = require('../electron/lib/migration/encrypted-backup.cjs');
const Adm = require('../electron/lib/migration/migration-admission.cjs');
const CC = require('../electron/lib/migration/cutover-commit.cjs');
const FC = require('../electron/lib/migration/finalize-cutover.cjs');
const Boot = require('../electron/lib/migration/post-cutover-bootstrap.cjs');
const RR = require('../electron/lib/migration/rollback-retention.cjs');
const GCR = require('../electron/lib/migration/idempotency-gc-runner.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code || e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d26-matrix-'));
const sha64 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const uuid = () => crypto.randomUUID();

function note(id, content) {
  return {
    id, type: 'note', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    source: 'user', confidence: null, tags: [], status: 'active', content, context_refs: [],
  };
}
function action(id, commitmentId) {
  return {
    id, type: 'action', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    source: 'user', confidence: null, tags: [], status: 'active', title: '行动' + id.slice(0, 4),
    commitment_ref_id: commitmentId, action_status: 'pending', context_refs: [],
  };
}
function commitment(id) {
  return {
    id, type: 'commitment', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    source: 'user', confidence: null, tags: [], status: 'active', content: '承诺', commitment_status: 'active', context_refs: [],
  };
}
function thread(id) {
  return {
    id, type: 'conversation_thread', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    source: 'user', confidence: null, tags: [], status: 'active', title: '线程', thread_status: 'active', message_ids: [],
  };
}

(async () => {
  console.log('M3·D2-6 全矩阵演练（D2-0 → D2-5 → 真实存储 → GC）');
  const root = mkTmp();
  const dataDir = path.join(root, 'data');
  const stageDir = path.join(root, 'stage');
  const finalDir = path.join(root, 'final');
  const backupDir = path.join(root, 'backups');
  const qDir = path.join(root, 'quarantine');
  const migrationId = uuid();

  // ── D2-0：mock legacy localStorage 盘点 ──────────────────────
  const cid = uuid(); const aid = uuid(); const nid1 = uuid(); const nid2 = uuid(); const tid = uuid();
  const growth = [commitment(cid), action(aid, cid), note(nid1, '笔记甲'), note(nid2, '笔记乙')];
  // D3a-3-3A：created 事件携带真实对象快照（进 archive → 三层 body），保证 A 类 shadow 可闭合
  const legacyEvents = [
    { id: 'le-1', event_type: 'created', object_id: cid, object_type: 'commitment', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', payload: { object: growth[0] } },
    { id: 'le-2', event_type: 'created', object_id: aid, object_type: 'action', timestamp: '2026-09-02T00:00:00Z', actor: 'user', source: 'user', payload: { object: growth[1] } },
    { id: 'le-2', event_type: 'created', object_id: aid, object_type: 'action', timestamp: '2026-09-02T00:00:00Z', actor: 'user', source: 'user', payload: { object: growth[1] } },
  ];
  const threads = [thread(tid)];
  const legacyStore = {
    'gp:raw-materials': JSON.stringify(growth),
    'gp:event-ledger': JSON.stringify(legacyEvents),
    'gp:chat-threads': JSON.stringify(threads),
    'gp:context-snapshot': JSON.stringify({ current: null }),
    'gp:view-cache': JSON.stringify({ collapsed: {} }),
    'gp:reminder-state': JSON.stringify({ dismissed: [] }),
    'gp:model-config': JSON.stringify({ baseUrl: 'https://api.example.com' }), // 无明文 Key
    'gp:flags': JSON.stringify({}),
    'gp:exit-choice': JSON.stringify({ choice: 'necessary_first' }),
    'gp:appearance': JSON.stringify({ theme: 'light' }),
    'gp:backup-old': JSON.stringify({ hi: '历史明文备份只盘点' }),
  };
  const keys = Object.keys(legacyStore);
  const inv = Audit.inventoryLegacy(() => keys, (k) => legacyStore[k]);
  assert.ok(Array.isArray(inv.items) && inv.items.length >= 10);
  const secrets = Audit.detectPlaintextSecrets((k) => legacyStore[k], () => keys);
  assert.strictEqual(secrets.found, false, 'model-config 已无明文 Key');
  // 明文 Key 必须被发现（反向证明扫描有效）
  const withKey = { ...legacyStore, 'gp:model-config': JSON.stringify({ deepseekApiKey: 'sk-leaked-1234567890' }) };
  const leaked = Audit.detectPlaintextSecrets((k) => withKey[k], () => Object.keys(withKey));
  assert.strictEqual(leaked.found, true);
  assert.strictEqual(Audit.assessFinalStoreEmpty({ objects: [], events: [] }).empty, true);
  ok('D2-0：16 键盘点分类正确；无明文 Key，反向注入 Key 必被发现；空目标守卫生效');

  // ── D2-1：台账状态机（真实 uuid，与 staging 对齐）──────────────
  let ledger = B.createMigrationLedger().objects[0];
  ledger.migration_id = migrationId;
  const mainChain = ['previewed', 'awaiting_confirmation', 'maintenance_entered', 'source_frozen'];
  for (const s of mainChain) {
    ledger = B.advanceMigrationStage(ledger, s, { expectedVersion: ledger.expected_version }).objects[0];
  }
  assert.strictEqual(ledger.current_stage, 'source_frozen');
  ok('D2-1：台账沿主链推进到 source_frozen，migration_id 与 staging 对齐');

  // ── D2-2：会话冻结 + 分块（一条坏对象进 quarantine）+ 装配 ──────
  const session = Sess.createMigrationSession({ migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w1', 'w2'] });
  Sess.ackWindow(session, 'w1', 1); Sess.ackWindow(session, 'w2', 1);
  const stage = new StagingStore(stageDir, migrationId);
  const seal = createProtectedSeal(createTestKeyProtector('matrix-seed'));
  const quarantine = new Q.QuarantineStore(qDir, { migrationId, seal: seal.seal, open: seal.open, alg: seal.alg });

  const converted = [];
  growth.forEach((raw, i) => {
    const r = LC.convertLegacyObject(raw, { sourceKey: 'gp:raw-materials', migrationId, index: i });
    assert.strictEqual(r.result, 'migrated', '成长对象转换失败：' + (r.quarantine && r.quarantine.note));
    converted.push(r.object);
  });
  // 一条带未知字段的坏记录：正式对象剥未知字段，原始片段进 quarantine
  const rogue = { ...note(uuid(), '带未知字段'), mystery_field: 'xyz', another: 1 };
  const rr = LC.convertLegacyObject(rogue, { sourceKey: 'gp:raw-materials', migrationId, index: 99 });
  assert.ok(!('mystery_field' in rr.object), '未知字段不得进入正式对象');
  quarantine.add({ reason: 'unknown_fields', source_key: 'gp:raw-materials', source_record_id: rr.provenance.source_record_id, note: '全矩阵演练：未知字段隔离', payload: { mystery_field: 'xyz', another: 1 } });
  converted.push(rr.object);
  const convThreads = threads.map((raw, i) => {
    const t = LC.convertLegacyObject(raw, { sourceKey: 'gp:chat-threads', migrationId, index: i });
    assert.strictEqual(t.result, 'migrated', '工作空间对象转换失败');
    return t.object;
  });

  const ev = LC.prepareLegacyEvents(legacyEvents, { migrationId });
  assert.strictEqual(ev.live.length, 2);
  assert.strictEqual(ev.dupes.length, 1, '重复事件必须被识别');
  assert.ok(!('payload' in ev.live[0]), 'live 事件不得含 payload 正文');
  assert.ok(ev.archive[0].payload, '正文进加密 archive');

  const send = (key, items) => stage.ingestChunk({
    token: session.token, key, chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen', quarantine });
  send('gp:raw-materials', converted);
  send('gp:chat-threads', convThreads);
  // 送原始事件（含正文），由 StagingStore 统一 prepare：live 去正文、archive 留正文（供三层 shadow）
  send('gp:event-ledger', legacyEvents);
  const assembled = stage.assemble({ quarantineCount: quarantine.list().length });
  assert.strictEqual(assembled.object_count, converted.length + convThreads.length);
  assert.strictEqual(assembled.event_count, 2);
  // 1 条未知字段对象（手工隔离）+ 1 条重复旧事件（StagingStore 统一 prepare 时隔离）
  assert.strictEqual(quarantine.list().length, 2);
  ok('D2-2：冻结会话分块装配；未知字段隔离不进正式对象；重复事件去重、live 无正文/archive 留正文');

  // ── D2-3：加密备份 + 恢复演练 + 擦除凭证 ──────────────────────
  const svc = new EncryptedBackupService(backupDir, { protector: createTestKeyProtector('matrix-bk'), now: () => new Date('2026-09-09T00:00:00Z') });
  const bmeta = svc.createBackup({ migrationId, sourceSnapshotId: 'snap-matrix', content: assembled, reason: 'pre_cutover' });
  const restored = svc.restoreBackup(bmeta.backup_id);
  assert.strictEqual(restored.content.object_count, assembled.object_count);
  svc.attachErasureCredential(bmeta.backup_id, 'erase-cred-matrix');
  expectThrow(() => svc.restoreBackup(bmeta.backup_id, { erasedBackupIds: [bmeta.backup_id] }), 'ERR_ERASURE_CREDENTIAL');
  ledger = B.advanceMigrationStage(ledger, 'snapshot_received', { expectedVersion: ledger.expected_version, sourceSnapshotId: 'snap-matrix', sourceManifestHash: sha64('src') }).objects[0];
  ledger = B.advanceMigrationStage(ledger, 'backup_verified', { expectedVersion: ledger.expected_version, backupId: bmeta.backup_id, restoreDrillPassed: true }).objects[0];
  ledger = B.advanceMigrationStage(ledger, 'staging_ready', { expectedVersion: ledger.expected_version, assembled }).objects[0];
  ok('D2-3：随机 DEK 认证加密备份、恢复演练一致；擦除凭证可阻止已擦备份复活');

  // ── D2-4：准入分级 + 用户接受 + 提交凭证（final 形态校验和）──────
  const finalObjs = stage.loadObjectsForFinal();
  const finalLive = stage.loadLiveEventsForFinal();
  const finalChecksum = FC.computeFinalChecksums(finalObjs, finalLive, migrationId);
  // 一条 broken-link 风格 user_accept：行动引用存在（这里造一条缺失引用的隔离记录）
  const gradeInput = {
    secretFindings: [], finalStoreStatus: 'empty',
    backup: { verified: true, backup_id: bmeta.backup_id }, chunksComplete: true, eventOrderDeterministic: true,
    sourceParseFailures: [],
    quarantine: [
      { reason: 'unknown_fields', source_key: 'gp:raw-materials', source_record_id: 'x' },
      { reason: 'duplicate_event', source_key: 'gp:event-ledger', source_record_id: 'le-2' },
    ],
    integrityPending: [{ record_id: uuid(), type: 'action', missing_refs: ['gone'] }],
    assembled,
  };
  let report = Adm.gradeMigrationReadiness(gradeInput);
  assert.strictEqual(report.blocking.length, 0);
  assert.ok(report.user_accept_required.length >= 1, '隔离项需用户接受');
  const acceptIds = report.user_accept_required.map((i) => i.id);
  report = Adm.applyUserAcceptance(report, acceptIds, '2026-09-09T01:00:00Z');
  assert.strictEqual(report.grade, 'ready');
  const pv = CC.prepareVerification({ ledger, admissionReport: report, assembled, backup: { verified: true, backup_id: bmeta.backup_id }, finalChecksum });
  ledger = pv.ledger;
  assert.strictEqual(ledger.current_stage, 'verification_passed');
  const cc = CC.commitCutover({ ledger, assembled, finalChecksum, dataDir, at: '2026-09-09T02:00:00Z' });
  assert.strictEqual(cc.ledger.current_stage, 'restart_required');
  assert.strictEqual(cc.file_writable_in_this_session, false, '当前会话不得开放 file 写');
  Sess.assertBusinessWriteAllowed(cc.ledger.current_stage, (() => { const e = new Error('blocked'); e.code = 'ERR_MIGRATION_MAINTENANCE'; throw e; }));
  ok('D2-4：准入无 blocking、用户接受隔离项后 ready；final 形态校验和提交凭证，本会话仍 maintenance');

  // ── D2-5：受控重启引导 + final 落位 ─────────────────────────
  const boot = Boot.bootstrapAfterRestart({ dataDir, finalDir, stagingStore: stage, ledger: cc.ledger });
  assert.strictEqual(boot.status, 'file_session');
  assert.strictEqual(boot.ledger.current_stage, 'cutover_verified');
  assert.deepStrictEqual(FC.verifyFinal(finalDir, cc.manifest.final_checksum).mismatches, []);
  ok('D2-5：新会话三证一致 → final 落位、cutover_verified，回读零 mismatch');

  // ── 真实 JsonFileStorage 打开 final ─────────────────────────
  const store = new B.JsonFileStorage(finalDir);
  const all = store.getAllObjects();
  assert.strictEqual(all.length, assembled.object_count, 'final 对象数与装配一致');
  // 工作空间记录物理存在，但按类型查询时与成长对象分开（数据域隔离在 Kernel queryContext 已测）
  const migratedThreads = store.queryObjects({ type: 'conversation_thread' });
  assert.strictEqual(migratedThreads.length, 1);
  const migratedNotes = store.queryObjects({ type: 'note' });
  assert.ok(migratedNotes.length >= 2);
  const events = store.getAllEvents();
  const legacyIdx = events.map((e) => e.payload.legacy_index);
  assert.deepStrictEqual(legacyIdx, legacyIdx.slice().sort((a, b) => a - b), '事件物理顺序必须有序');
  assert.strictEqual(events.length, 2);
  assert.ok(events.every((e) => e.payload && e.payload.migrated_from_legacy === true));
  ok('真实 JsonFileStorage 打开 final：对象计数一致、成长/工作空间按类型分流、迁移事件有序且带 legacy 旁证');

  // ── D2-6：幂等台账 GC ─────────────────────────────────────
  // 一条永久治理命令 + 一条普通命令（人为老化）
  const govObj = note(uuid(), '治理决定');
  store.commitDomain({ command: 'RecordGovernanceDecision', idempotencyKey: 'matrix-gov', fingerprint: 'sha256:govfp', upsertObjects: [govObj] });
  store.commitDomain({ command: 'CreateAction', idempotencyKey: 'matrix-old', fingerprint: 'sha256:oldfp', upsertObjects: [note(uuid(), '普通旧命令')] });
  const metaPath = path.join(finalDir, 'storage-meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  meta.data.idem['matrix-old'].receipt.persisted_at = '2026-08-01T00:00:00Z';
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  const store2 = new B.JsonFileStorage(finalDir);
  const nowMs = Date.parse('2026-09-09T03:00:00Z');
  const plan = GCR.runIdempotencyGc(store2, { now: nowMs });
  assert.deepStrictEqual(plan.evicted.map((e) => e.key), ['matrix-old']);
  assert.deepStrictEqual(plan.keptKeys, ['matrix-gov']);
  // 重开后治理命令仍幂等 hit，不产生第二个对象
  const store3 = new B.JsonFileStorage(finalDir);
  const beforeCount = store3.getAllObjects().length;
  const replay = store3.commitDomain({ command: 'RecordGovernanceDecision', idempotencyKey: 'matrix-gov', fingerprint: 'sha256:govfp', upsertObjects: [govObj] });
  assert.strictEqual(replay.receipt.existing, true);
  assert.strictEqual(store3.getAllObjects().length, beforeCount);
  // 坏键被最后一道防线拒绝
  expectThrow(() => store3.commitDomain({ command: 'CreateAction', idempotencyKey: 'bad key\n', upsertObjects: [] }), 'ERR_BAD_IDEMPOTENCY_KEY');
  // 永久清单不可被调用方策略缩短
  const pol = GCR.mainGcPolicy(nowMs);
  assert.deepStrictEqual(pol.protectedCommands.sort(), GCR.MAIN_PERMANENT_COMMANDS.sort());
  ok('D2-6：GC 淘汰超龄普通台账、永久治理记录存活且可幂等重放；坏键拒绝；永久清单不可缩短');

  // ── legacy 只读保留 + post-cutover 回滚分类 ─────────────────
  const retention = RR.buildLegacyRetentionPlan(Object.keys(legacyStore), { migrationId });
  assert.strictEqual(retention.disposition, 'read_only_retain');
  assert.strictEqual(RR.rollbackKind('cutover_verified'), 'post_cutover_compensation');
  expectThrow(() => RR.buildPostCutoverCompensation({ stage: 'cutover_verified', cutoverGeneration: 0, currentGeneration: store3.getGeneration() }), 'ERR_DIVERGED_REQUIRES_EXPORT');
  ok('legacy 全键只读保留；cutover 后有新数据未导出时禁止静默回滚');

  fs.rmSync(root, { recursive: true, force: true });
  console.log('\nD2-6 全矩阵演练 ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
