/**
 * M3·D3a-3-4 验收：唯一激活提交器 + 启动决策树（设计 v0.2.2 §14）。
 *
 * 全部在隔离 tmp 目录运行，node 侧直调 CJS/bundle，不触网、不起 Electron；
 * 真实 Electron 纵向链（preload→IPC→主进程→bootstrap→triple 导出→重启）由
 * verify-m3-d3a-3-2-electron-export.cjs 覆盖（其夹具已改为走真实协调器激活）。
 *
 * 覆盖：
 *  A 协调器：A/B 单事务 10 写 1 删、Receipt/双密文/meta/信封头、committed 重入与拒 abort、
 *           prepared abort 六源零修改、shadow 漂移零产物、平台门、新产物归属冲突；
 *  B 启动决策树：no_activation / activation_prepared / malformed→recovery /
 *           committed→activated 删 journal / 无 journal 二次重启仍 activated /
 *           8 类三证负向全部 recovery 且零写入；
 *  C 激活后：首业务事务 generation=g+2、首事件 seq=n、不重建 event-ledger；
 *           归档不进普通导出；A 身份确定性、B 身份零改动。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const Sess = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-session.cjs'));
const { StagingStore } = require(path.join(ROOT, 'electron', 'lib', 'migration', 'staging-store.cjs'));
const FC = require(path.join(ROOT, 'electron', 'lib', 'migration', 'finalize-cutover.cjs'));
const O = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const Archive = require(path.join(ROOT, 'electron', 'lib', 'migration', 'legacy-event-archive.cjs'));
const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
const Boot = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'));
const R = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-receipt.cjs'));
const SettlementStore = require(path.join(ROOT, 'electron', 'lib', 'migration', 'archive-settlement-store.cjs'));
const { buildAPayloadFromCutover } = require(path.join(ROOT, 'electron', 'lib', 'migration', 'a-payload-from-cutover.cjs'));

const FIXED_NOW = '2026-09-16T08:00:00.000Z';
const TEN_TARGETS = ['event-envelopes.json', 'event-links.json', 'event-bodies.json', 'event-alignment-stubs.json',
  'storage-meta.json', 'activation-journal.json', 'gp-activation-receipt.json', 'legacy-event-archive.enc',
  'migration-provenance.enc', 'archive-keys.json'];
const SIX_SOURCES_A = ['raw-materials.json', 'event-ledger.json', 'storage-meta.json',
  'event-envelopes.json', 'event-links.json', 'event-bodies.json'];

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass++;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3a34-'));
const sha64 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function snapshot(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      if (fs.statSync(p).isDirectory()) walk(p, r);
      else out[r] = sha64(fs.readFileSync(p));
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}
function assertZeroWrite(dir, before, label) {
  const after = snapshot(dir);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (before[k] !== after[k]) throw new Error(`${label}：bootstrap 修改了文件 ${k}`);
  }
}
function note(id, content) {
  return { id, type: 'note', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    source: 'user', confidence: null, tags: [], status: 'active', content };
}
function cutoverFixture(root, migrationId) {
  migrationId = migrationId || crypto.randomUUID();
  const o1 = note(crypto.randomUUID(), 'PROBE-SECRET-甲');
  const o2 = note(crypto.randomUUID(), 'PROBE-SECRET-乙');
  const rawEvents = [
    { id: 'old-1', event_type: 'created', object_id: o1.id, object_type: 'note', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', payload: { object: o1 } },
    { id: 'old-2', event_type: 'created', object_id: o2.id, object_type: 'note', timestamp: '2026-09-02T00:00:00Z', actor: 'user', source: 'user', payload: { object: o2 } },
  ];
  const stage = new StagingStore(path.join(root, 'stage'), migrationId);
  const session = Sess.createMigrationSession({ migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'] });
  Sess.ackWindow(session, 'w', 1);
  const send = (key, items) => stage.ingestChunk({
    token: session.token, key, chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen' });
  send('gp:raw-materials', [o1, o2]);
  send('gp:event-ledger', rawEvents);
  const assembled = stage.assemble({ quarantineCount: 0 });
  const finalDir = path.join(root, 'final');
  FC.materializeFinal(finalDir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
    { migrationId, archive: stage.loadArchiveForFinal() });
  return { finalDir, migrationId, stage };
}
function commitA(dir, fx, protector, activationId) {
  return Coord.commitActivation({
    route: 'a_first_cutover', dataDir: dir, protector, activationId,
    migrationId: fx.migrationId,
    liveEvents: fx.stage.loadLiveEventsForFinal(),
    archive: fx.stage.loadArchiveForFinal(),
    now: () => FIXED_NOW,
  });
}
function activatedAFixture(root, activationId) {
  const fx = cutoverFixture(root);
  const dir = fx.finalDir;
  const inlineShaBefore = sha64(fs.readFileSync(path.join(dir, 'event-ledger.json')));
  const protector = KP.createTestKeyProtector('verify-seed');
  const r = commitA(dir, fx, protector, activationId);
  if (r.status !== 'committed_restart_required') throw new Error('A 激活失败: ' + JSON.stringify(r));
  return { fx, dir, protector, r, inlineShaBefore };
}

function main() {
  // ── A1：A 路由单事务激活全要素 ──
  {
    const root = mkTmp();
    const a = activatedAFixture(root);
    const dir = a.dir;
    ok('A：event-ledger.json 唯一删除', !fs.existsSync(path.join(dir, 'event-ledger.json')));
    for (const f of TEN_TARGETS) ok('A：10 写目标齐备 ' + f, fs.existsSync(path.join(dir, f)));
    const receiptEnv = JSON.parse(fs.readFileSync(path.join(dir, 'gp-activation-receipt.json'), 'utf8'));
    ok('A：Receipt 封套验封', B.verifyReceiptEnvelope(receiptEnv).ok === true);
    const receipt = receiptEnv.receipt;
    ok('A：Receipt 路由/结果/边界',
      receipt.route === 'a_first_cutover' &&
      receipt.ledger_mode_result === 'triple_authoritative' &&
      receipt.boundary.activation_generation_exclusive === 1 &&
      receipt.boundary.activation_event_seq_exclusive === 2,
      JSON.stringify(receipt.boundary));
    ok('A：post_head g+1/n 与首业务 g+2',
      a.r.post_head.generation === 1 && a.r.post_head.next_event_seq === 2 &&
      a.r.post_head.first_business_generation === 2);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'storage-meta.json'), 'utf8')).data;
    ok('A：meta 激活元组完整、旧 dual_body 字段清空',
      meta.ledger_mode === 'triple_authoritative' && meta.ledger_format_version === 2 &&
      meta.activation_id === a.r.activation_id && meta.activated_at === FIXED_NOW &&
      meta.activation_generation_exclusive === 1 && meta.activation_event_seq_exclusive === 2 &&
      meta.dual_body_activation_generation === null && meta.dual_body_activated_at === null);
    const envelopesWrap = JSON.parse(fs.readFileSync(path.join(dir, 'event-envelopes.json'), 'utf8'));
    ok('A：envelopes 信封层 ledger_format_version=2', envelopesWrap.ledger_format_version === 2);
    // 双密文：同 seed protector 可开封，内联字节与提交前一致
    const files = {
      [Archive.INLINE_ARCHIVE_FILE]: fs.readFileSync(path.join(dir, Archive.INLINE_ARCHIVE_FILE), 'utf8'),
      [Archive.PROVENANCE_ARCHIVE_FILE]: fs.readFileSync(path.join(dir, Archive.PROVENANCE_ARCHIVE_FILE), 'utf8'),
      [Archive.ARCHIVE_KEYS_FILE]: fs.readFileSync(path.join(dir, Archive.ARCHIVE_KEYS_FILE), 'utf8'),
    };
    ok('A：密文无明文秘密', !files[Archive.INLINE_ARCHIVE_FILE].includes('PROBE-SECRET'));
    const opened = Archive.openArchiveBundle(a.protector, { activationId: a.r.activation_id, files });
    ok('A：归档内联账本开封字节逐字节一致', sha64(opened.inlineLedger) === a.inlineShaBefore);
    const provenance = JSON.parse(opened.provenance.toString('utf8'));
    ok('A：provenance 密文独立 DEK 且 schema/activation 正确',
      provenance.schema === 'gp-migration-provenance-body-v1' && provenance.activation_id === a.r.activation_id);
    const keysDoc = JSON.parse(files[Archive.ARCHIVE_KEYS_FILE]);
    ok('A：archive-keys 双 entry 独立 DEK、同归属',
      keysDoc.version === 1 && keysDoc.entries.length === 2 &&
      new Set(keysDoc.entries.map((e) => e.key_id)).size === 2 &&
      keysDoc.entries.every((e) => e.activation_id === a.r.activation_id));
  }

  // ── A2：B 路由激活，既有 shadow 身份零改动 ──
  {
    const root = mkTmp();
    const dir = path.join(root, 'live');
    const store = new B.JsonFileStorage(dir);
    const commitAction = (title, key) => {
      const b = B.buildCreateAction({ title });
      b.event.idempotency_key = key + ':0';
      const rr = store.commitDomain({
        command: 'CreateAction', idempotencyKey: key,
        fingerprint: B.checksumOf({ title }),
        upsertObjects: [b.object], appendEvents: [b.event],
      });
      if (!rr.receipt.ok) throw new Error('commit 失败: ' + JSON.stringify(rr.receipt));
      return b;
    };
    commitAction('PROBE-SECRET-行动甲', 'k1');
    commitAction('PROBE-SECRET-行动乙', 'k2');
    // 激活前三层身份快照
    const beforeEnvs = JSON.parse(fs.readFileSync(path.join(dir, 'event-envelopes.json'), 'utf8')).data;
    const beforeIdentity = beforeEnvs.map((e) => ({
      event_id: e.event_id, audit_token: e.audit_token, ledger_seq: e.ledger_seq,
      body_id: JSON.parse(fs.readFileSync(path.join(dir, 'event-bodies.json'), 'utf8')).data[e.event_id]?.body_id,
    }));
    const activationId = crypto.randomUUID();
    const stagingDir = path.join(root, 'staging-b');
    O.materializeBackfillStaging(dir, activationId, stagingDir);
    ok('B：3-3B staging complete', O.inspectStaging(stagingDir).complete === true);
    const protector = KP.createTestKeyProtector('verify-seed');
    const r = Coord.commitActivation({
      route: 'b_shadow_promotion', dataDir: dir, stagingDir, protector,
      activationId, now: () => FIXED_NOW,
    });
    ok('B：单事务激活 committed_restart_required', r.status === 'committed_restart_required');
    ok('B：边界 g+1=3 / n=2',
      r.post_head.boundary.activation_generation_exclusive === 3 &&
      r.post_head.boundary.activation_event_seq_exclusive === 2,
      JSON.stringify(r.post_head.boundary));
    const afterEnvs = JSON.parse(fs.readFileSync(path.join(dir, 'event-envelopes.json'), 'utf8')).data;
    const afterIdentity = afterEnvs.map((e) => ({
      event_id: e.event_id, audit_token: e.audit_token, ledger_seq: e.ledger_seq,
      body_id: JSON.parse(fs.readFileSync(path.join(dir, 'event-bodies.json'), 'utf8')).data[e.event_id]?.body_id,
    }));
    ok('B：既有 shadow 身份（event_id/audit_token/body_id/seq）零改动',
      JSON.stringify(afterIdentity) === JSON.stringify(beforeIdentity));
    ok('B：无 stubs 文件时幂等补空包装',
      JSON.parse(fs.readFileSync(path.join(dir, 'event-alignment-stubs.json'), 'utf8')).data.constructor === Object &&
      Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'event-alignment-stubs.json'), 'utf8')).data).length === 0);
  }

  // ── A3：committed 重入 / committed 拒 abort / prepared abort 零修改 / 空操作 ──
  {
    const root = mkTmp();
    const a = activatedAFixture(root);
    const dir = a.dir;
    const r2 = commitA(dir, a.fx, a.protector, a.r.activation_id);
    ok('committed journal 存在时重入 = already_committed', r2.status === 'already_committed');
    expectThrow(() => Coord.abortActivation(dir, a.r.activation_id), 'ERR_ACTIVATION_CANNOT_ABORT_COMMITTED');
    ok('committed 拒绝 abort', true);

    const root2 = mkTmp();
    const fx2 = cutoverFixture(root2);
    const dir2 = fx2.finalDir;
    const before = {};
    for (const f of SIX_SOURCES_A) before[f] = sha64(fs.readFileSync(path.join(dir2, f)));
    const aid2 = crypto.randomUUID();
    R.acquirePreparedActivation(dir2, aid2);
    expectThrow(() => Coord.abortActivation(dir2, crypto.randomUUID()), 'ERR_ACTIVATION_IDENTITY_CONFLICT');
    const ab = Coord.abortActivation(dir2, aid2);
    ok('prepared abort 成功且清 journal/txn',
      ab.aborted === true && !fs.existsSync(path.join(dir2, 'activation-journal.json')) &&
      !fs.existsSync(path.join(dir2, 'txn-activation')));
    for (const f of SIX_SOURCES_A) {
      ok('prepared abort 六源逐字节不变 ' + f, sha64(fs.readFileSync(path.join(dir2, f))) === before[f]);
    }
    for (const f of ['gp-activation-receipt.json', Archive.INLINE_ARCHIVE_FILE, Archive.PROVENANCE_ARCHIVE_FILE, Archive.ARCHIVE_KEYS_FILE]) {
      ok('abort 无新产物 ' + f, !fs.existsSync(path.join(dir2, f)));
    }
    const ab2 = Coord.abortActivation(dir2);
    ok('无现场 abort 空操作', ab2.aborted === true && ab2.activation_id === null);
  }

  // ── A4：shadow 漂移零产物；平台门；新产物归属冲突 ──
  {
    const root = mkTmp();
    const fx = cutoverFixture(root);
    const dir = fx.finalDir;
    const bodiesPath = path.join(dir, 'event-bodies.json');
    const wrap = JSON.parse(fs.readFileSync(bodiesPath, 'utf8'));
    wrap.data[Object.keys(wrap.data)[0]].payload = { tampered: true };
    fs.writeFileSync(bodiesPath, JSON.stringify(wrap, null, 2));
    const protector = KP.createTestKeyProtector('verify-seed');
    expectThrow(() => commitA(dir, fx, protector), 'ERR_ACTIVATION_SHADOW_DRIFT');
    ok('shadow 漂移：内联仍在、四件新产物零创建',
      fs.existsSync(path.join(dir, 'event-ledger.json')) &&
      !fs.existsSync(path.join(dir, 'gp-activation-receipt.json')) &&
      !fs.existsSync(path.join(dir, Archive.INLINE_ARCHIVE_FILE)));

    // 无 protector（Web/Memory 平台门）
    const fx2 = cutoverFixture(mkTmp());
    const e = expectThrow(() => Coord.commitActivation({
      route: 'a_first_cutover', dataDir: fx2.finalDir,
      migrationId: fx2.migrationId, liveEvents: fx2.stage.loadLiveEventsForFinal(),
      archive: fx2.stage.loadArchiveForFinal(),
    }), 'ERR_ACTIVATION_UNSUPPORTED_PLATFORM');
    ok('无安全密钥后端 → ERR_ACTIVATION_UNSUPPORTED_PLATFORM', !!e);

    // 新产物归属冲突：全新 cutover 预置外来 receipt，guard 必须零修改拒绝
    const root3 = mkTmp();
    const fx3 = cutoverFixture(root3);
    const dir3 = fx3.finalDir;
    const foreignEnv = JSON.parse(JSON.stringify(
      (() => {
        const tmpA = activatedAFixture(mkTmp());
        return JSON.parse(fs.readFileSync(path.join(tmpA.dir, 'gp-activation-receipt.json'), 'utf8'));
      })()));
    fs.writeFileSync(path.join(dir3, 'gp-activation-receipt.json'), JSON.stringify(foreignEnv, null, 2));
    const before3 = {};
    for (const f of SIX_SOURCES_A) before3[f] = sha64(fs.readFileSync(path.join(dir3, f)));
    expectThrow(() => commitA(dir3, fx3, KP.createTestKeyProtector('verify-seed'), crypto.randomUUID()),
      'ERR_ACTIVATION_PRODUCT_CONFLICT');
    ok('外来 receipt 残留 → PRODUCT_CONFLICT 六源零修改', SIX_SOURCES_A.every(
      (f) => sha64(fs.readFileSync(path.join(dir3, f))) === before3[f]));
    ok('PRODUCT_CONFLICT 不产生密文/keys',
      !fs.existsSync(path.join(dir3, Archive.INLINE_ARCHIVE_FILE)) &&
      !fs.existsSync(path.join(dir3, Archive.PROVENANCE_ARCHIVE_FILE)) &&
      !fs.existsSync(path.join(dir3, Archive.ARCHIVE_KEYS_FILE)));
  }

  // ── B1：bootstrap 决策矩阵（no_activation / prepared / malformed，零写入） ──
  {
    const empty = mkTmp();
    const s0 = snapshot(empty);
    ok('空目录 → no_activation', Boot.bootstrapActivation(empty).action === 'no_activation');
    assertZeroWrite(empty, s0, 'no_activation');
    ok('no_activation 零写入', true);

    const fx = cutoverFixture(mkTmp());
    const dir = fx.finalDir;
    const aid = crypto.randomUUID();
    R.acquirePreparedActivation(dir, aid);
    const s1 = snapshot(dir);
    const bp = Boot.bootstrapActivation(dir);
    ok('prepared journal → activation_prepared', bp.action === 'activation_prepared' && bp.activation_id === aid);
    assertZeroWrite(dir, s1, 'prepared');
    ok('activation_prepared 零写入（不自动续跑）', true);

    fs.writeFileSync(path.join(dir, 'activation-journal.json'), '{"version":9,"data":{"phase":"prepared"}}');
    const s2 = snapshot(dir);
    const bm = Boot.bootstrapActivation(dir);
    ok('malformed journal → recovery_required(journal_malformed)',
      bm.action === 'recovery_required' && bm.mismatches.includes('journal_malformed'));
    assertZeroWrite(dir, s2, 'malformed');
    ok('malformed 零写入（不删坏 journal）', fs.existsSync(path.join(dir, 'activation-journal.json')));
  }

  // ── B2：committed → activated 删 journal；二次重启无 journal 仍 activated ──
  {
    const root = mkTmp();
    const a = activatedAFixture(root);
    const dir = a.dir;
    ok('删 journal 前 recognizeLedgerMode=activating',
      new B.JsonFileStorage(dir).recognizeLedgerMode().mode === 'activating');
    const sBefore = snapshot(dir);
    const boot = Boot.bootstrapActivation(dir);
    ok('bootstrap 删 committed journal 并 activated',
      boot.action === 'activated' && boot.journal_removed === true &&
      boot.activation_id === a.r.activation_id && !fs.existsSync(path.join(dir, 'activation-journal.json')));
    ok('删 journal 后 recognizeLedgerMode=triple_authoritative',
      new B.JsonFileStorage(dir).recognizeLedgerMode().mode === 'triple_authoritative');
    const boot2 = Boot.bootstrapActivation(dir);
    ok('二次重启（无 journal）仍 activated 且幂等',
      boot2.action === 'activated' && boot2.journal_removed === false);
    // 除 journal 被删外，其余产物逐字节不变
    for (const [f, h] of Object.entries(sBefore)) {
      if (f === 'activation-journal.json') continue;
      const now = sha64(fs.readFileSync(path.join(dir, f)));
      ok('bootstrap 不改动激活产物 ' + f, now === h);
    }
  }

  // ── B3：三证负向矩阵（独立副本，全部 recovery 且零写入） ──
  {
    const root = mkTmp();
    const a = activatedAFixture(root);
    // 先让 bootstrap 删 journal，得到稳态 triple 库作为母本
    Boot.bootstrapActivation(a.dir);
    const mother = a.dir;

    function corruptClone(label, mutate, expectCodes) {
      const cp = path.join(root, 'cp-' + label);
      fs.cpSync(mother, cp, { recursive: true });
      mutate(cp);
      const snap = snapshot(cp);
      const r = Boot.bootstrapActivation(cp);
      const codes = Array.isArray(r.mismatches) ? r.mismatches : [];
      ok(`负向 ${label} → recovery_required`, r.action === 'recovery_required', JSON.stringify(codes));
      ok(`负向 ${label} 含预期 mismatch`, expectCodes.some((c) => codes.includes(c)), JSON.stringify(codes));
      assertZeroWrite(cp, snap, label);
      ok(`负向 ${label} 零写入`, true);
    }
    corruptClone('receipt_missing', (d) => fs.rmSync(path.join(d, 'gp-activation-receipt.json')),
      ['receipt_missing']);
    corruptClone('receipt_digest', (d) => {
      const p = path.join(d, 'gp-activation-receipt.json');
      const env = JSON.parse(fs.readFileSync(p, 'utf8'));
      env.receipt.activated_at = '2000-01-01T00:00:00.000Z'; // 改 Receipt 正文但不重算 digest
      fs.writeFileSync(p, JSON.stringify(env, null, 2));
    }, ['receipt_digest_mismatch', 'receipt_missing']);
    corruptClone('header_not_v2', (d) => {
      const p = path.join(d, 'event-envelopes.json');
      const w = JSON.parse(fs.readFileSync(p, 'utf8'));
      w.ledger_format_version = 1;
      fs.writeFileSync(p, JSON.stringify(w, null, 2));
    }, ['triple_header_not_v2']);
    corruptClone('layers_not_closed', (d) => {
      const p = path.join(d, 'event-links.json');
      const w = JSON.parse(fs.readFileSync(p, 'utf8'));
      delete w.data[Object.keys(w.data)[0]];
      fs.writeFileSync(p, JSON.stringify(w, null, 2));
    }, ['layers_not_closed', 'counts_mismatch']);
    corruptClone('inline_still_online', (d) => {
      fs.writeFileSync(path.join(d, 'event-ledger.json'), JSON.stringify({ version: 2, data: [] }, null, 2));
    }, ['inline_still_online']);
    corruptClone('archives_missing', (d) => {
      fs.rmSync(path.join(d, Archive.PROVENANCE_ARCHIVE_FILE));
    }, ['archives_missing']);
    corruptClone('tuple_incomplete', (d) => {
      const p = path.join(d, 'storage-meta.json');
      const w = JSON.parse(fs.readFileSync(p, 'utf8'));
      w.data.receipt_ref = null;
      fs.writeFileSync(p, JSON.stringify(w, null, 2));
    }, ['meta_activation_tuple_incomplete']);
    corruptClone('journal_id_mismatch', (d) => {
      fs.writeFileSync(path.join(d, 'activation-journal.json'),
        JSON.stringify({ version: 1, data: { phase: 'committed', activation_id: crypto.randomUUID() } }, null, 2));
    }, ['journal_activation_id_mismatch']);
  }

  // ── C1：激活后首业务事务 generation=g+2、首事件 seq=n，不重建 event-ledger ──
  {
    const root = mkTmp();
    const a = activatedAFixture(root);
    Boot.bootstrapActivation(a.dir); // 模拟受控重启后新主进程
    const store = new B.JsonFileStorage(a.dir);
    ok('激活后存储识别 triple_authoritative', store.recognizeLedgerMode().mode === 'triple_authoritative');
    const b = B.buildCreateAction({ title: '激活后首个行动' });
    b.event.idempotency_key = 'post:0';
    const rr = store.commitDomain({
      command: 'CreateAction', idempotencyKey: 'post',
      fingerprint: B.checksumOf({ title: '激活后首个行动' }),
      upsertObjects: [b.object], appendEvents: [b.event],
    });
    ok('激活后首笔领域事务成功', rr.receipt.ok === true, JSON.stringify(rr.receipt));
    const meta = JSON.parse(fs.readFileSync(path.join(a.dir, 'storage-meta.json'), 'utf8')).data;
    ok('首业务事务 generation=g+2=2', meta.generation === 2, 'gen=' + meta.generation);
    const envs = JSON.parse(fs.readFileSync(a.dir + '/event-envelopes.json', 'utf8')).data;
    const last = envs[envs.length - 1];
    ok('首业务事件 ledger_seq=n=2 且三层原生', last.ledger_seq === 2 && envs.length === 3,
      'seq=' + last.ledger_seq + ' n=' + envs.length);
    ok('绝不重建 event-ledger.json', !fs.existsSync(path.join(a.dir, 'event-ledger.json')));
    // 业务增长后重启 bootstrap 仍 activated（单调前进被接受）
    const again = Boot.bootstrapActivation(a.dir);
    ok('业务增长后重启仍 activated', again.action === 'activated' && again.head.generation === 2);
  }

  // ── C2：归档不进普通导出（portable/full_audit 均不含归档文件名/key_id） ──
  {
    const root = mkTmp();
    const a = activatedAFixture(root);
    Boot.bootstrapActivation(a.dir);
    const keysText = fs.readFileSync(path.join(a.dir, Archive.ARCHIVE_KEYS_FILE), 'utf8');
    const keyIds = JSON.parse(keysText).entries.map((e) => e.key_id);
    const store = new B.JsonFileStorage(a.dir);
    const kernel = new B.Kernel({ storage: store });
    for (const mode of ['portable', 'full_audit']) {
      const pkg = kernel.exportAll(mode);
      const text = JSON.stringify(pkg);
      ok(`${mode} 导出不含归档文件名`, !text.includes('legacy-event-archive') && !text.includes('migration-provenance.enc'));
      ok(`${mode} 导出不含归档 key_id`, keyIds.every((id) => !text.includes(id)));
    }
  }

  // ── C3：A 身份确定性（同 migrationId + 同 activationId → receipt_id/事件身份一致） ──
  {
    const migrationId = crypto.randomUUID();
    const activationId = crypto.randomUUID();
    const fx1 = cutoverFixture(mkTmp(), migrationId);
    const fx2 = cutoverFixture(mkTmp(), migrationId);
    const p1 = KP.createTestKeyProtector('det');
    const p2 = KP.createTestKeyProtector('det');
    const r1 = commitA(fx1.finalDir, fx1, p1, activationId);
    const r2 = commitA(fx2.finalDir, fx2, p2, activationId);
    const rc1 = JSON.parse(fs.readFileSync(path.join(fx1.finalDir, 'gp-activation-receipt.json'), 'utf8')).receipt;
    const rc2 = JSON.parse(fs.readFileSync(path.join(fx2.finalDir, 'gp-activation-receipt.json'), 'utf8')).receipt;
    ok('A 确定性：receipt_id 一致', rc1.receipt_id === rc2.receipt_id, rc1.receipt_id);
    const ids1 = JSON.parse(fs.readFileSync(path.join(fx1.finalDir, 'event-envelopes.json'), 'utf8')).data.map((e) => e.event_id);
    const ids2 = JSON.parse(fs.readFileSync(path.join(fx2.finalDir, 'event-envelopes.json'), 'utf8')).data.map((e) => e.event_id);
    ok('A 确定性：三层事件身份集合一致', JSON.stringify(ids1) === JSON.stringify(ids2));
    void r1; void r2;
  }

  // ── D：hardening P0-1，B 缺 stubs 绝不预写，空包装只随激活事务生成 ──
  {
    function bLive(root) {
      const dir = path.join(root, 'live');
      const store = new B.JsonFileStorage(dir);
      const commitAction = (title, key) => {
        const b = B.buildCreateAction({ title });
        b.event.idempotency_key = key + ':0';
        const rr = store.commitDomain({
          command: 'CreateAction', idempotencyKey: key,
          fingerprint: B.checksumOf({ title }),
          upsertObjects: [b.object], appendEvents: [b.event],
        });
        if (!rr.receipt.ok) throw new Error('commit 失败: ' + JSON.stringify(rr.receipt));
      };
      commitAction('PROBE-SECRET-行动甲', 'k1');
      commitAction('PROBE-SECRET-行动乙', 'k2');
      const activationId = crypto.randomUUID();
      const stagingDir = path.join(root, 'staging-b');
      O.materializeBackfillStaging(dir, activationId, stagingDir);
      return { dir, activationId, stagingDir };
    }
    const SIX_B = B.B_ROUTE_SOURCE_FILES;

    // D1：冻结后源漂移 → 协调器在事务前抛错；prepared journal 已落盘但 stubs 绝不预写
    {
      const root = mkTmp();
      const { dir, activationId } = bLive(root);
      ok('D：起点无 stubs', !fs.existsSync(path.join(dir, B.STUBS_FILE)));
      const before = {};
      for (const f of SIX_B) {
        const p = path.join(dir, f);
        if (fs.existsSync(p)) before[f] = sha64(fs.readFileSync(p));
      }
      // 篡改 bodies（模拟规划冻结后源漂移）
      const bodiesPath = path.join(dir, B.BODIES_FILE);
      const w = JSON.parse(fs.readFileSync(bodiesPath, 'utf8'));
      const firstKey = Object.keys(w.data)[0];
      w.data[firstKey].payload = { tampered: true };
      fs.writeFileSync(bodiesPath, JSON.stringify(w, null, 2));
      const e = expectThrow(() => Coord.commitActivation({
        route: 'b_shadow_promotion', dataDir: dir,
        stagingDir: path.join(root, 'staging-b'),
        protector: KP.createTestKeyProtector('verify-seed'),
        activationId, now: () => FIXED_NOW,
      }));
      ok('D：漂移在事务前被拒（ERR_ACTIVATION_*）', String(e.code).startsWith('ERR_ACTIVATION_'), e.code);
      ok('D：失败后无 stubs 预写', !fs.existsSync(path.join(dir, B.STUBS_FILE)));
      ok('D：失败后无 txn-activation', !fs.existsSync(path.join(dir, 'txn-activation')));
      ok('D：prepared journal 已落盘（意图被记录）', fs.existsSync(path.join(dir, 'activation-journal.json')));
      const ab = Coord.abortActivation(dir, activationId);
      ok('D：abort 成功', ab.aborted === true);
      ok('D：abort 后仍无 stubs', !fs.existsSync(path.join(dir, B.STUBS_FILE)));
      // bodies 被测试自身改过，其余五源（含缺失 stubs）必须保持失败时刻状态，无额外文件
      for (const f of SIX_B) {
        if (f === B.BODIES_FILE || f === B.STUBS_FILE) continue;
        ok('D：abort 后源文件不变 ' + f, sha64(fs.readFileSync(path.join(dir, f))) === before[f]);
      }
      ok('D：abort 后无激活新产物',
        !fs.existsSync(path.join(dir, 'gp-activation-receipt.json')) &&
        !fs.existsSync(path.join(dir, Archive.INLINE_ARCHIVE_FILE)) &&
        !fs.existsSync(path.join(dir, Archive.PROVENANCE_ARCHIVE_FILE)) &&
        !fs.existsSync(path.join(dir, Archive.ARCHIVE_KEYS_FILE)));
    }

    // D2：正常 B 激活，空 stubs 包装只作为事务目标出现且文本精确
    {
      const root = mkTmp();
      const { dir, activationId, stagingDir } = bLive(root);
      const r = Coord.commitActivation({
        route: 'b_shadow_promotion', dataDir: dir, stagingDir,
        protector: KP.createTestKeyProtector('verify-seed'),
        activationId, now: () => FIXED_NOW,
      });
      ok('D：无 stubs 起点 B 激活成功', r.status === 'committed_restart_required', JSON.stringify(r));
      const stubsText = fs.readFileSync(path.join(dir, B.STUBS_FILE), 'utf8');
      ok('D：stubs 空包装精确等于 wrappedDataText({})',
        stubsText === R.wrappedDataText({}));
      const stubsWrap = JSON.parse(stubsText);
      ok('D：stubs 为空 data', stubsWrap.version === 2 && Object.keys(stubsWrap.data).length === 0);
    }
  }

  // ── E：hardening P0-2，前 5 目标落位、committing 中断 → 单次 bootstrap 收敛 activated ──
  {
    const FIXID = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
    const root = mkTmp();
    // 同一份 cutover final 复制两份：gold 走完整激活，crash 手工摆放崩溃中途现场
    const fx = cutoverFixture(root);
    const goldPre = path.join(root, 'gold');
    const crashDir = path.join(root, 'crash');
    fs.cpSync(fx.finalDir, goldPre, { recursive: true });
    fs.cpSync(fx.finalDir, crashDir, { recursive: true });
    const protector = KP.createTestKeyProtector('verify-seed');
    const goldFx = { migrationId: fx.migrationId, stage: fx.stage };
    const gr = commitA(goldPre, goldFx, protector, FIXID);
    ok('E：gold 激活完成', gr.status === 'committed_restart_required');
    // gold 十件产品文本（含 committed persistent journal）
    const goldText = {};
    for (const f of TEN_TARGETS) goldText[f] = fs.readFileSync(path.join(goldPre, f), 'utf8');

    // 只读计算 source_snapshot_digest（崩溃现场必须与 gold 同一 digest）
    const ro = buildAPayloadFromCutover({
      dataDir: crashDir, migrationId: fx.migrationId, activationId: FIXID,
      liveEvents: fx.stage.loadLiveEventsForFinal(), archive: fx.stage.loadArchiveForFinal(),
    });
    const digest = ro.payload.source_snapshot_digest;

    // 摆放崩溃现场：前 5 目标已落位为 gold 文本
    const firstFive = TEN_TARGETS.slice(0, 5);
    for (const f of firstFive) {
      fs.writeFileSync(path.join(crashDir, f), goldText[f]);
    }
    // persistent journal 仍是 prepared
    R.acquirePreparedActivation(crashDir, FIXID);
    // txn 目录：10 个 stage（gold 文本）+ committing 事务 journal
    const stageDir = path.join(crashDir, 'txn-activation', 'activation-' + FIXID);
    fs.mkdirSync(stageDir, { recursive: true });
    for (const f of TEN_TARGETS) {
      fs.writeFileSync(path.join(stageDir, f + '.stage'), goldText[f]);
    }
    const targets = TEN_TARGETS.map((f) => ({ file: f, sha: 'sha256:' + sha64(Buffer.from(goldText[f], 'utf8')) }));
    targets.push({ file: 'event-ledger.json', sha: null });
    const txnJournal = {
      activation_id: FIXID,
      created_at: FIXED_NOW,
      source_snapshot_digest: digest,
      state: 'committing',
      targets,
      txid: 'activation-' + FIXID,
      updated_at: FIXED_NOW,
    };
    fs.writeFileSync(path.join(crashDir, 'txn-activation', 'activation-' + FIXID + '.journal.json'),
      JSON.stringify(txnJournal, null, 2));
    // event-ledger 仍在；receipt/双 enc/keys 尚不存在
    ok('E：崩溃现场 event-ledger 仍在', fs.existsSync(path.join(crashDir, 'event-ledger.json')));
    ok('E：崩溃现场无 receipt/enc/keys',
      !fs.existsSync(path.join(crashDir, 'gp-activation-receipt.json')) &&
      !fs.existsSync(path.join(crashDir, Archive.INLINE_ARCHIVE_FILE)) &&
      !fs.existsSync(path.join(crashDir, Archive.PROVENANCE_ARCHIVE_FILE)) &&
      !fs.existsSync(path.join(crashDir, Archive.ARCHIVE_KEYS_FILE)));

    // 单次 bootstrap 必须收敛为 activated（旧实现会误报 activation_prepared，需要二次启动）
    const boot = Boot.bootstrapActivation(crashDir);
    ok('E：单次 bootstrap 收敛 activated',
      boot.action === 'activated' && boot.journal_removed === true && boot.activation_id === FIXID,
      JSON.stringify(boot));
    ok('E：event-ledger 已删', !fs.existsSync(path.join(crashDir, 'event-ledger.json')));
    ok('E：receipt/双 enc/keys 落位',
      fs.existsSync(path.join(crashDir, 'gp-activation-receipt.json')) &&
      fs.existsSync(path.join(crashDir, Archive.INLINE_ARCHIVE_FILE)) &&
      fs.existsSync(path.join(crashDir, Archive.PROVENANCE_ARCHIVE_FILE)) &&
      fs.existsSync(path.join(crashDir, Archive.ARCHIVE_KEYS_FILE)));
    // persistent journal 已删；其余 9 件与 gold 逐字节一致
    ok('E：persistent journal 已删', !fs.existsSync(path.join(crashDir, 'activation-journal.json')));
    for (const f of TEN_TARGETS) {
      if (f === 'activation-journal.json') continue;
      ok('E：收敛产物与 gold 逐字节一致 ' + f,
        fs.readFileSync(path.join(crashDir, f), 'utf8') === goldText[f]);
    }
    ok('E：txn-activation 已清理', !fs.existsSync(path.join(crashDir, 'txn-activation')));
    // 再启动一次仍稳定 activated（幂等）
    const again = Boot.bootstrapActivation(crashDir);
    ok('E：二次启动仍 activated', again.action === 'activated' && again.journal_removed === false);
  }

  // ── F：hardening P0-3，归档内容篡改 → archives_integrity 且零写入 ──
  {
    const root = mkTmp();
    const a = activatedAFixture(root);
    Boot.bootstrapActivation(a.dir); // 稳态 triple 母本（无 journal）
    const mother = a.dir;
    function tamperClone(label, mutate, expectCodes) {
      const cp = path.join(root, 'cp-' + label);
      fs.cpSync(mother, cp, { recursive: true });
      mutate(cp);
      const snap = snapshot(cp);
      const r = Boot.bootstrapActivation(cp);
      const codes = Array.isArray(r.mismatches) ? r.mismatches : [];
      ok(`F：${label} → recovery_required`, r.action === 'recovery_required', JSON.stringify(codes));
      ok(`F：${label} 含 archives_integrity`, expectCodes.some((c) => codes.includes(c)), JSON.stringify(codes));
      assertZeroWrite(cp, snap, label);
      ok(`F：${label} 零写入`, true);
    }
    const flipCiphertext = (d, name) => {
      const p = path.join(d, name);
      const enc = JSON.parse(fs.readFileSync(p, 'utf8'));
      const head = enc.ciphertext.slice(0, -3);
      const tail = enc.ciphertext.slice(-3);
      enc.ciphertext = head + (head.endsWith('A') ? 'B' : 'A') + tail;
      fs.writeFileSync(p, JSON.stringify(enc, null, 2));
    };
    tamperClone('enc密文字节翻转', (d) => flipCiphertext(d, Archive.INLINE_ARCHIVE_FILE), ['archives_integrity']);
    tamperClone('enc key_id 替换为外来值', (d) => {
      const p = path.join(d, Archive.INLINE_ARCHIVE_FILE);
      const enc = JSON.parse(fs.readFileSync(p, 'utf8'));
      enc.key_id = crypto.randomUUID();
      fs.writeFileSync(p, JSON.stringify(enc, null, 2));
    }, ['archives_integrity']);
    tamperClone('两份密文 key_id 互换', (d) => {
      const li = JSON.parse(fs.readFileSync(path.join(d, Archive.INLINE_ARCHIVE_FILE), 'utf8'));
      const pr = JSON.parse(fs.readFileSync(path.join(d, Archive.PROVENANCE_ARCHIVE_FILE), 'utf8'));
      const tmp = li.key_id; li.key_id = pr.key_id; pr.key_id = tmp;
      fs.writeFileSync(path.join(d, Archive.INLINE_ARCHIVE_FILE), JSON.stringify(li, null, 2));
      fs.writeFileSync(path.join(d, Archive.PROVENANCE_ARCHIVE_FILE), JSON.stringify(pr, null, 2));
    }, ['archives_integrity']);
    tamperClone('keys purpose/activation_id 错配', (d) => {
      const p = path.join(d, Archive.ARCHIVE_KEYS_FILE);
      const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
      doc.entries[0].purpose = 'gp-migration-provenance';
      doc.entries[0].activation_id = crypto.randomUUID();
      fs.writeFileSync(p, JSON.stringify(doc, null, 2));
    }, ['archives_integrity']);
    // 对照：合法母本仍 activated（证明核对不误伤）
    ok('F：未篡改母本仍 activated', Boot.bootstrapActivation(mother).action === 'activated');
  }

  // ── G：hardening-8 P0-1，keys v2 启动三证严格化（合法 v2 放行 + 四类篡改 fail-closed）──
  {
    const root = mkTmp();
    const a = activatedAFixture(root);
    Boot.bootstrapActivation(a.dir); // 稳态 triple 母本（无 journal），v1 归档
    const mother = a.dir;

    // 在合法激活库上跑一笔 both-none 归档结算（enc/key_id 不变，keys 升 v2 + pointer + manifest）
    const P0 = Archive.PURPOSE_INLINE;
    const P1 = Archive.PURPOSE_PROVENANCE;
    const oldInfo = {};
    {
      const keysDoc = JSON.parse(fs.readFileSync(path.join(mother, Archive.ARCHIVE_KEYS_FILE), 'utf8'));
      for (const p of [P0, P1]) {
        const entry = keysDoc.entries.find((e) => e.purpose === p && e.status === 'active');
        const enc = JSON.parse(fs.readFileSync(path.join(mother, SettlementStore.ENC_FILE[p]), 'utf8'));
        oldInfo[p] = {
          old_key_id: entry.key_id,
          old_sha: crypto.createHash('sha256').update(Buffer.from(enc.ciphertext, 'base64')).digest('hex'),
        };
      }
    }
    const SETTLE_AT = FIXED_NOW;
    function buildNonePlan() {
      const body = {
        schema: 'gp-erasure-plan-v1',
        erasure_request_id: crypto.randomUUID(),
        erasure_credential_id: crypto.randomUUID(),
        execution_version: 0,
        cutoff: { event_seq: 20, generation: 11 },
        expected_head: { generation: 10, next_event_seq: 20 },
        scope_descriptor: { scope_kind: 'global' },
        coverage: {
          target_kinds: ['growth_object'], expanded_target_kinds: ['growth_object', 'content_body'],
          coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-v1', hard_delete: false,
        },
        target_groups: [
          {
            group: 'authoritative_business_content',
            kinds: ['growth_object', 'content_body'],
            object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
            draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
          },
          {
            group: 'event_content',
            kinds: ['event_content_bodies', 'event_derived_payloads'],
            object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
            draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
          },
        ],
        candidate_backup_ids: [],
        archive_purposes: [],
        archive_plan: [
          { purpose: P0, action: 'none', removed_event_ids: [], removed_provenance_refs: 0,
            old_key_id: oldInfo[P0].old_key_id, old_ciphertext_sha256: oldInfo[P0].old_sha },
          { purpose: P1, action: 'none', removed_event_ids: [], removed_provenance_refs: 0,
            old_key_id: oldInfo[P1].old_key_id, old_ciphertext_sha256: oldInfo[P1].old_sha },
        ],
        quarantine_locators: [],
        governance_self_cleanup_event_ids: [],
        preallocated_events: {
          existing_request_governance_event_ids: [],
          request_processing_event_id: 'aaaaaaaa-0000-4000-8000-000000000001',
          request_completed_event_id: 'aaaaaaaa-0000-4000-8000-000000000002',
          request_failed_event_id: 'aaaaaaaa-0000-4000-8000-000000000003',
          abort_recorded_event_id: 'aaaaaaaa-0000-4000-8000-000000000004',
          abort_withdrawn_event_id: 'aaaaaaaa-0000-4000-8000-000000000005',
          business_audit_event_id: 'aaaaaaaa-0000-4000-8000-000000000006',
          redaction_audit_event_ids: [],
        },
        drafts_plan: null,
        unmapped_keys_policy: 'blocking',
        redaction_batch_size: 200,
        redaction_batch_ids: [],
        redaction_batch_changed_counts: [],
        redaction_changed_event_ids: [],
        redaction_target_dispositions: [],
        business_plan_commitment: 'a'.repeat(64),
        stage_bitmap: B.createInitialStageBitmap(),
        stage_results: B.createInitialStageResults(SETTLE_AT),
        hmac: { key_id: null, alg: null },
        created_at: SETTLE_AT,
        updated_at: SETTLE_AT,
      };
      body.execution_plan_commitment = B.computeErasurePlanExecutionCommitment(B.executionPlanFromPlanBody(body));
      return body;
    }
    const plan = buildNonePlan();
    const sid = crypto.randomUUID();
    const txid = 'gp-archive-txn:g-none';
    const prepared = SettlementStore.prepareArchiveSettlement({
      dir: mother, protector: a.protector, planBody: plan, at: SETTLE_AT, settlementId: sid, transactionId: txid,
    });
    const begun = SettlementStore.beginArchiveCommit({
      dir: mother, protector: a.protector, planBody: plan, acceptance: prepared.acceptance, at: SETTLE_AT,
    });
    SettlementStore.commitArchiveSettlement({
      dir: mother, protector: a.protector, planBody: plan, acceptance: begun.acceptance,
    });
    ok('G：合法 v2（both-none）母本 keys=v2',
      JSON.parse(fs.readFileSync(path.join(mother, Archive.ARCHIVE_KEYS_FILE), 'utf8')).version === 2);
    ok('G：合法 v2 母本启动三证 activated', Boot.bootstrapActivation(mother).action === 'activated');

    function v2TamperClone(label, mutate) {
      const cp = path.join(root, 'cp-g-' + label);
      fs.cpSync(mother, cp, { recursive: true });
      mutate(cp);
      const snap = snapshot(cp);
      const r = Boot.bootstrapActivation(cp);
      const codes = Array.isArray(r.mismatches) ? r.mismatches : [];
      ok(`G：${label} → recovery_required`, r.action === 'recovery_required', JSON.stringify(codes));
      ok(`G：${label} 含 archives_integrity`, codes.includes('archives_integrity'), JSON.stringify(codes));
      assertZeroWrite(cp, snap, label);
      ok(`G：${label} 零写入`, true);
    }
    const flipEncCiphertext = (d) => {
      const p = path.join(d, Archive.INLINE_ARCHIVE_FILE);
      const enc = JSON.parse(fs.readFileSync(p, 'utf8'));
      const head = enc.ciphertext.slice(0, -3);
      const tail = enc.ciphertext.slice(-3);
      enc.ciphertext = head + (head.endsWith('A') ? 'B' : 'A') + tail;
      fs.writeFileSync(p, JSON.stringify(enc, null, 2));
    };
    // 1) 根级未知字段（.strict 拒绝）
    v2TamperClone('keys根未知字段', (d) => {
      const p = path.join(d, Archive.ARCHIVE_KEYS_FILE);
      const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
      doc.rogue_root_field = 1;
      fs.writeFileSync(p, JSON.stringify(doc, null, 2));
    });
    // 2) 重复 key_id（全局唯一 refine 拒绝）
    v2TamperClone('keys重复key_id', (d) => {
      const p = path.join(d, Archive.ARCHIVE_KEYS_FILE);
      const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
      doc.entries.push(JSON.parse(JSON.stringify(doc.entries[0])));
      fs.writeFileSync(p, JSON.stringify(doc, null, 2));
    });
    // 3) current.activation_id 漂移（current 三字段须逐字匹配唯一 entry）
    v2TamperClone('current激活id漂移', (d) => {
      const p = path.join(d, Archive.ARCHIVE_KEYS_FILE);
      const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
      doc.current[P0].activation_id = crypto.randomUUID();
      fs.writeFileSync(p, JSON.stringify(doc, null, 2));
    });
    // 4) 保 key_id 替换 ciphertext（链尾密文承诺不符）
    v2TamperClone('保key_id换密文', flipEncCiphertext);

    // 对照：合法 v2 母本仍 activated
    ok('G：未篡改 v2 母本仍 activated', Boot.bootstrapActivation(mother).action === 'activated');
  }

  console.log(`\nD3a-3-4 ALL PASS (${pass} checks)`);
  console.log('注：真实 Electron 纵向链由 verify-m3-d3a-3-2-electron-export.cjs 覆盖（真实协调器激活 + 启动 bootstrap）。');
}

main();
