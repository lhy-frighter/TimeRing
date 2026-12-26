'use strict';
/**
 * M3·D2-2 验证：维护态门控/会话令牌、可信分块传输、schema 重校验与未知字段隔离、
 * 旧事件保序最小化、broken-link、staging 断点续传/外 id stale、目标非空守卫。
 * 纯 node、不触网、不起 Electron；全部文件操作在 os.tmpdir 隔离目录。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');
const Sess = require('../electron/lib/migration/migration-session.cjs');
const { QuarantineStore, testSealAdapter } = require('../electron/lib/migration/quarantine.cjs');
const { convertLegacyObject, prepareLegacyEvents } = require('../electron/lib/migration/legacy-convert.cjs');
const { StagingStore } = require('../electron/lib/migration/staging-store.cjs');
const { assessFinalStoreEmpty } = require('../electron/lib/migration/legacy-audit.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code && !String(e.message).includes(code)) {
      throw new Error(`期望 ${code}，得到 ${e.code || e.message}`);
    }
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const sha = (x) => crypto.createHash('sha256').update(B.canonicalJson(x), 'utf8').digest('hex');
let CURRENT_TOKEN = null;
const chunkOf = (key, idx, total, items) => ({ token: CURRENT_TOKEN, key, chunk_index: idx, chunk_total: total, items, checksum: sha(items) });
const nowIso = () => new Date().toISOString();
function note(id, extra) {
  return Object.assign({
    id, type: 'note', created_at: nowIso(), updated_at: nowIso(),
    source: 'user', confidence: null, tags: [], content: '笔记内容 ' + id,
  }, extra || {});
}
function action(id, extra) {
  return Object.assign({
    id, type: 'action', created_at: nowIso(), updated_at: nowIso(),
    source: 'user', confidence: null, tags: [], title: '行动 ' + id,
  }, extra || {});
}
function mkTmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d22-')); }

(async () => {
  console.log('M3·D2-2 维护态/冻结分块/staging/quarantine');

  // ── 1. 维护态业务写门 + 窗口确认 ─────────────────────
  assert.strictEqual(Sess.assertBusinessWriteAllowed('previewed').allowed, true);
  for (const s of ['maintenance_entered', 'source_frozen', 'staging_ready', 'restart_required']) {
    const g = Sess.assertBusinessWriteAllowed(s);
    assert.strictEqual(g.allowed, false); assert.strictEqual(g.code, 'ERR_MIGRATION_MAINTENANCE');
  }
  assert.strictEqual(Sess.assertBusinessWriteAllowed('failed').allowed, true);
  assert.strictEqual(Sess.assertBusinessWriteAllowed('rolled_back').allowed, true);
  const sess = Sess.createMigrationSession({ migrationId: 'm1', now: 1000, ttlMs: 5000, windows: ['w1', 'w2'] });
  assert.deepStrictEqual(Sess.allWindowsAcknowledged(sess).pending, ['w1', 'w2']);
  Sess.ackWindow(sess, 'w1', 1100);
  assert.deepStrictEqual(Sess.allWindowsAcknowledged(sess).pending, ['w2']);
  assert.strictEqual(Sess.ackWindow(sess, 'wx', 1).ok, false); // 未知窗口不能 ack
  Sess.ackWindow(sess, 'w2', 1200);
  assert.strictEqual(Sess.allWindowsAcknowledged(sess).ok, true);
  ok('维护态阶段门阻断业务写（不排队、直接拒绝），窗口须全部确认停写');

  // ── 2. 会话令牌：状态/过期/撤销/伪造 ─────────────────
  assert.strictEqual(Sess.validateChunkToken(sess, sess.token, 'source_frozen', 2000).ok, true);
  assert.strictEqual(Sess.validateChunkToken(sess, 'bad', 'source_frozen', 2000).code, 'ERR_BAD_MIGRATION_TOKEN');
  assert.strictEqual(Sess.validateChunkToken(sess, sess.token, 'previewed', 2000).code, 'ERR_STAGE_NOT_FROZEN');
  assert.strictEqual(Sess.validateChunkToken(sess, sess.token, 'source_frozen', 9000).code, 'ERR_MIGRATION_SESSION_EXPIRED');
  Sess.revokeSession(sess);
  assert.strictEqual(Sess.validateChunkToken(sess, sess.token, 'source_frozen', 2000).code, 'ERR_SESSION_REVOKED');
  ok('分块令牌绑定冻结状态与有效期：错令/错阶段/过期/撤销全部拒绝');

  // ── 3. 转换器：合法迁移、未知字段剥离、非法枚举隔离、provenance 不带正文 ──
  const good = convertLegacyObject(note('11111111-1111-4111-8111-111111111111', { rogue_field: { secret: 'PLAINMARKER-XYZ' }, content: 'c' }),
    { sourceKey: 'gp:raw-materials', migrationId: 'm1', index: 0 });
  assert.strictEqual(good.result, 'migrated');
  assert.strictEqual('rogue_field' in good.object, false, '未知字段不得进入正式对象');
  assert.strictEqual(good.quarantine.reason, 'unknown_fields');
  assert.strictEqual(good.provenance.target_record_id, good.object.id);
  assert.ok(/^sha256:[a-f0-9]{64}$/.test(good.provenance.source_checksum));
  assert.strictEqual(JSON.stringify(good.provenance).includes('PLAINMARKER-XYZ'), false, 'provenance 不复制正文');
  const bad = convertLegacyObject(note('22222222-2222-4222-8222-222222222222', { status: 'not-a-status' }),
    { sourceKey: 'gp:raw-materials', migrationId: 'm1', index: 1 });
  assert.strictEqual(bad.result, 'quarantined');
  assert.ok(['invalid_enum', 'schema_invalid'].includes(bad.quarantine.reason));
  assert.strictEqual(bad.object, undefined);
  // 旧 goal 状态归一（achieved→completed）
  const g3 = convertLegacyObject({
    id: '33333333-3333-4333-8333-333333333333', type: 'goal', created_at: nowIso(), updated_at: nowIso(),
    source: 'user', confidence: null, title: 'g', goal_status: 'achieved',
  }, { sourceKey: 'gp:raw-materials', migrationId: 'm1', index: 2 });
  assert.strictEqual(g3.object.goal_status, 'completed');
  ok('逐条内核 schema 重校验：未知字段剥离进隔离、非法值隔离不迁移、旧枚举归一、provenance 只存校验');

  // ── 4. 隔离区密封落盘（测试适配器，磁盘无明文） ─────────
  const qdir = mkTmp();
  const q = new QuarantineStore(path.join(qdir, 'q'), {
    migrationId: 'm1', seal: testSealAdapter.seal, open: testSealAdapter.open, alg: testSealAdapter.alg,
  });
  q.add(good.quarantine); q.add(bad.quarantine); q.flush();
  q.assertNoPlaintext('PLAINMARKER-XYZ');
  const q2 = new QuarantineStore(path.join(qdir, 'q'), {
    migrationId: 'm1', seal: testSealAdapter.seal, open: testSealAdapter.open, alg: testSealAdapter.alg,
  });
  assert.strictEqual(q2.length, 2);
  expectThrow(() => new QuarantineStore(path.join(qdir, 'q'), {
    migrationId: 'other', seal: testSealAdapter.seal, open: testSealAdapter.open,
  }));
  expectThrow(() => new QuarantineStore(path.join(qdir, 'q2'), { migrationId: 'm1' })); // 无 seal 适配器禁止落盘
  ok('quarantine 与正式区物理分离且密封落盘（无明文标记），外 migration_id/缺适配器拒绝');

  // ── 5. 分块传输：校验和/序号/键白名单/重复/冲突 ─────────
  const root = mkTmp();
  const session = Sess.createMigrationSession({ migrationId: 'mig-A', now: 1000, ttlMs: Number.MAX_SAFE_INTEGER - 2000, windows: ['w'] });
  Sess.ackWindow(session, 'w', 1);
  CURRENT_TOKEN = session.token;
  const mkStore = () => new StagingStore(path.join(root, 'stage'), 'mig-A');
  let st = mkStore();
  const itemsA = [note(crypto.randomUUID()), note(crypto.randomUUID())];
  // 校验和错
  const badChunk = chunkOf('gp:raw-materials', 0, 2, itemsA); badChunk.checksum = '0'.repeat(64);
  expectThrow(() => st.ingestChunk(badChunk, { session, stage: 'source_frozen', quarantine: q }), 'ERR_CHUNK_CHECKSUM');
  // 非分块键
  expectThrow(() => st.ingestChunk(chunkOf('gp:view-cache', 0, 1, []), { session, stage: 'source_frozen', quarantine: q }),
    'ERR_KEY_NOT_CHUNKABLE');
  // 序号越界
  expectThrow(() => st.ingestChunk(chunkOf('gp:raw-materials', 3, 2, []), { session, stage: 'source_frozen', quarantine: q }),
    'ERR_BAD_CHUNK_RANGE');
  // 正常块 0
  const r0 = st.ingestChunk(chunkOf('gp:raw-materials', 0, 2, itemsA), { session, stage: 'source_frozen', quarantine: q });
  assert.strictEqual(r0.migrated, 2);
  // 重复块同内容=幂等
  const rDup = st.ingestChunk(chunkOf('gp:raw-materials', 0, 2, itemsA), { session, stage: 'source_frozen', quarantine: q });
  assert.strictEqual(rDup.duplicate, true);
  // 重复块异内容=冲突
  const conflict = chunkOf('gp:raw-materials', 0, 2, [note(crypto.randomUUID())]);
  expectThrow(() => st.ingestChunk(conflict, { session, stage: 'source_frozen', quarantine: q }), 'ERR_CHUNK_CONFLICT');
  // 未齐不能装配
  expectThrow(() => st.assemble({ quarantineCount: q.length }), 'ERR_CHUNKS_INCOMPLETE');
  // 同 ID 异内容冲突
  const sameId = note(itemsA[0].id, { content: '被改过的不同正文' });
  expectThrow(() => st.ingestChunk(chunkOf('gp:raw-materials', 1, 2, [sameId]), { session, stage: 'source_frozen', quarantine: q }),
    'ERR_DUPLICATE_ID_CONFLICT');
  ok('分块：校验和/序号/键白名单强校验，重复块幂等、异内容与同 ID 异内容冲突，未齐禁装配');

  // ── 6. 断点续传：新实例同 id 续传 + 外 id stale ─────────
  const itemsB = [note(crypto.randomUUID()), action(crypto.randomUUID(), {
    commitment_ref_id: '99999999-9999-4999-8999-999999999999', // 悬空引用 → broken-link
  })];
  st = mkStore(); // 模拟崩溃后重建（同 migration_id）
  const r1 = st.ingestChunk(chunkOf('gp:raw-materials', 1, 2, itemsB), { session, stage: 'source_frozen', quarantine: q });
  assert.strictEqual(r1.migrated, 2);
  assert.strictEqual(st.allChunksReceived(), true);
  expectThrow(() => new StagingStore(path.join(root, 'stage'), 'mig-FOREIGN'), 'staging_migration_mismatch');
  const report = st.assemble({ quarantineCount: q.length });
  assert.strictEqual(report.object_count, 4);
  assert.strictEqual(report.integrity_pending.length, 1);
  assert.strictEqual(report.integrity_pending[0].status, 'integrity_pending');
  // 装配确定性
  const report2 = st.assemble({ quarantineCount: q.length });
  assert.strictEqual(report.objects_sha256, report2.objects_sha256);
  const prov = st.loadProvenance();
  assert.ok(prov.length >= 4, '每条对象有 provenance');
  ok('崩溃后同 id 续传不重复、外 id 判 stale；装配计数正确、悬空引用 integrity_pending、校验和确定');

  // ── 7. 旧事件保序最小化：物理顺序不按时间戳，live 无正文，重复隔离 ──
  const ev = (id, ts, payload) => ({
    id, event_type: 'updated', object_id: crypto.randomUUID(), object_type: 'note',
    timestamp: ts, actor: 'user', source: 'user',
    payload: payload === undefined ? { secret: 'EVENT-BODY-SECRET' } : payload,
  });
  const rawEvents = [
    ev('e3', '2026-01-03T00:00:00.000Z'),
    ev('e1', '2026-01-01T00:00:00.000Z'),
    ev('e3', '2026-01-03T00:00:00.000Z'), // 重复
    ev('e2', '2026-01-02T00:00:00.000Z', null),
  ];
  const stE = mkStore();
  stE.ingestChunk(chunkOf('gp:event-ledger', 0, 1, rawEvents), { session, stage: 'source_frozen', quarantine: q });
  const repE = stE.assemble({ quarantineCount: q.length });
  const liveEvents = JSON.parse(fs.readFileSync(path.join(stE.dir, 'events-live.json'), 'utf8'));
  assert.deepStrictEqual(liveEvents.map((e) => e.legacy_event_id), ['e3', 'e1', 'e2'], '保留物理顺序');
  assert.strictEqual(liveEvents.some((e) => 'payload' in e), false, 'live 事件无 payload 正文');
  assert.strictEqual(JSON.stringify(liveEvents).includes('EVENT-BODY-SECRET'), false);
  const archive = JSON.parse(fs.readFileSync(path.join(stE.dir, 'events-archive.json'), 'utf8'));
  assert.strictEqual(archive.length, 2, '有正文的进独立 archive');
  assert.strictEqual(repE.event_count, 3);
  assert.ok(q.byReason('duplicate_event').length >= 1, '重复事件进隔离');
  ok('旧事件保留原物理顺序（不按时间戳）、live 仅最小信封、正文独立归档、重复事件隔离');

  // ── 8. 正式 final 必须空（target_not_empty 守卫，不隐式合并） ──
  const finalDir = mkTmp();
  const storage = new B.JsonFileStorage(finalDir);
  storage.commitDomain({
    command: 'create:note', idempotencyKey: 'k1', fingerprint: 'f1', baseGeneration: 0,
    upsertObjects: [note(crypto.randomUUID())], updateObjects: [], appendEvents: [],
  });
  const guard = assessFinalStoreEmpty(storage);
  assert.strictEqual(guard.empty, false); assert.strictEqual(guard.code, 'target_not_empty');
  const emptyDir = mkTmp();
  assert.strictEqual(assessFinalStoreEmpty(new B.JsonFileStorage(emptyDir)).empty, true);
  ok('正式 final 非空即 target_not_empty，正式迁移不做隐式两库合并');

  for (const d of [qdir, root, finalDir, emptyDir]) fs.rmSync(d, { recursive: true, force: true });
  console.log('\nD2-2 freeze+staging ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
