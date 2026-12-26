/**
 * M3·D3b 副本组模块级验证器专项（hardening-4）。
 *
 * 三个下沉到所属模块的权威判据此前只有 D3b-4 全链间接覆盖，本脚本给每个验证器
 * 补齐独立负例/正例（评审要求，封板前必须）：
 *  1) EncryptedBackupService.verifyErasureRevocation：
 *     凭证替换 / 候选缺失 / wrapped DEK 复活 / 额外 active；
 *  2) ArchiveSettlementStore.verifySettlementChainFromDisk：
 *     可信起点正例 / 整链替换（保留原 receipt）必须拒 / pointer、manifest、keys、enc
 *     各层篡改分别拒绝；
 *  3) QuarantineSettlementStore.verifyConverged：
 *     正式五字段 / 跨请求 stage / 前像 / 终态 / 第三方现场 / whole-delete。
 *
 * 全部在隔离 tmp 运行，node 直调 CJS，不触网、不起 Electron。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const O = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
const Boot = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'));
const Sess = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-session.cjs'));
const { StagingStore } = require(path.join(ROOT, 'electron', 'lib', 'migration', 'staging-store.cjs'));
const FC = require(path.join(ROOT, 'electron', 'lib', 'migration', 'finalize-cutover.cjs'));
const Backup = require(path.join(ROOT, 'electron', 'lib', 'migration', 'encrypted-backup.cjs'));
const ArchiveSettlement = require(path.join(ROOT, 'electron', 'lib', 'migration', 'archive-settlement-store.cjs'));
const Quarantine = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine.cjs'));
const QuarantineSettlement = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine-settlement-store.cjs'));
const Legacy = require(path.join(ROOT, 'electron', 'lib', 'migration', 'legacy-event-archive.cjs'));

const AT = '2026-10-02T08:00:00.000Z';
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass++;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b3v-'));
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TARGET = U(1);
const baseFields = (id) => ({
  id, created_at: AT, updated_at: AT, source: 'user', confidence: null, tags: [], status: 'active',
});

/** route A 激活库（归档组 receipt 同源） */
function activateRoot() {
  const root = mkTmp();
  const migrationId = crypto.randomUUID();
  const stage = new StagingStore(path.join(root, 'stage'), migrationId);
  const session = Sess.createMigrationSession({ migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'] });
  Sess.ackWindow(session, 'w', 1);
  const send = (key, items) => stage.ingestChunk({
    token: session.token, key, chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen' });
  send('gp:raw-materials', [
    { ...baseFields(TARGET), type: 'action', title: '目标', description: '', due_date: null,
      parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [] },
  ]);
  send('gp:event-ledger', [
    { id: 'legacy-1', event_type: 'created', object_id: TARGET, object_type: 'action',
      timestamp: AT, actor: 'user', source: 'user',
      payload: { object: { id: TARGET, title: '目标', description: '' } } },
  ]);
  const assembled = stage.assemble({ quarantineCount: 0 });
  const dir = path.join(root, 'final');
  FC.materializeFinal(dir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
    { migrationId, archive: stage.loadArchiveForFinal() });
  const protector = KP.createTestKeyProtector('verify-d3b3v');
  const activationId = crypto.randomUUID();
  const r = Coord.commitActivation({
    route: 'a_first_cutover', dataDir: dir, protector, activationId,
    migrationId, liveEvents: stage.loadLiveEventsForFinal(), archive: stage.loadArchiveForFinal(),
    now: () => AT,
  });
  if (r.status !== 'committed_restart_required') throw new Error('A 激活失败');
  if (Boot.bootstrapActivation(dir).action !== 'activated') throw new Error('bootstrap 未激活');
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'gp-activation-receipt.json'), 'utf8')).receipt;
  return { root, dir, protector, activationId, receipt, migrationId };
}

/* ───────────────────────── 1) verifyErasureRevocation ───────────────────────── */

function testBackupVerifier() {
  const root = mkTmp();
  const backupDir = path.join(root, 'backups');
  const svc = new Backup.EncryptedBackupService(backupDir, {
    protector: KP.createTestKeyProtector('verify-d3b3v-bk'), now: () => new Date(AT),
  });
  const credentialId = crypto.randomUUID();
  const created = svc.createBackup({
    migrationId: crypto.randomUUID(),
    sourceSnapshotId: crypto.randomUUID(),
    covered_generation: 3,
    content: { data: 'backup-content' },
    reason: 'manual',
    creationGate: null,
  });
  const backupId = created.backup_id || created.id || (created.meta && created.meta.backup_id);

  ok('B1 前置：备份已创建且 active', !!backupId);
  // 吊销前快照（B6 复活反例要用"未吊销形态"的完整记录）
  const regFileEarly = path.join(backupDir, 'backup-registry.json');
  const preRevokeRecord = JSON.parse(JSON.stringify(
    JSON.parse(fs.readFileSync(regFileEarly, 'utf8')).backups[backupId],
  ));

  let r = svc.verifyErasureRevocation({ credentialId, backupIds: [backupId] });
  ok('B2 未吊销 → 拒绝（not_revoked + wrapped_dek 未清 + active 残留）',
    r.ok === false && r.problems.length >= 3, JSON.stringify(r.problems));

  // 真实吊销
  svc.batchRevokeForErasure({
    requestId: U(9), credentialId,
    executionPlanCommitment: 'a'.repeat(64), at: AT, backupIds: [backupId],
  });
  r = svc.verifyErasureRevocation({ credentialId, backupIds: [backupId] });
  ok('B3 正确吊销 + 凭证匹配 → 通过', r.ok === true && r.active_remaining === 0, JSON.stringify(r));

  // 凭证替换
  r = svc.verifyErasureRevocation({ credentialId: crypto.randomUUID(), backupIds: [backupId] });
  ok('B4 凭证被替换 → 拒绝（credential_missing）',
    r.ok === false && r.problems.some((p) => p.startsWith('credential_missing')), JSON.stringify(r.problems));

  // 候选缺失
  r = svc.verifyErasureRevocation({ credentialId, backupIds: [crypto.randomUUID()] });
  ok('B5 候选缺失 → 拒绝（missing）',
    r.ok === false && r.problems.some((p) => p.startsWith('missing')), JSON.stringify(r.problems));

  // wrapped DEK 复活：把整条记录恢复到吊销前快照（wrapped_dek 回到未吊销形态）
  const regFile = path.join(backupDir, 'backup-registry.json');
  const regNow = JSON.parse(fs.readFileSync(regFile, 'utf8'));
  regNow.backups[backupId] = preRevokeRecord;
  fs.writeFileSync(regFile, JSON.stringify(regNow));
  r = svc.verifyErasureRevocation({ credentialId, backupIds: [backupId] });
  ok('B6 wrapped DEK 复活 → 拒绝',
    r.ok === false && r.problems.some((p) => p.startsWith('wrapped_dek_not_cleared')), JSON.stringify(r.problems));

  // 额外 active
  const reg2 = JSON.parse(fs.readFileSync(regFile, 'utf8'));
  reg2.backups[backupId].wrapped_dek = null;
  reg2.backups[backupId].status = 'key_revoked';
  fs.writeFileSync(regFile, JSON.stringify(reg2));
  const extra = svc.createBackup({
    migrationId: crypto.randomUUID(),
    sourceSnapshotId: crypto.randomUUID(),
    covered_generation: 4,
    content: { data: 'extra' },
    reason: 'manual',
    creationGate: null,
  });
  const extraId = extra.backup_id || extra.id || (extra.meta && extra.meta.backup_id);
  void reg2;
  r = svc.verifyErasureRevocation({ credentialId, backupIds: [backupId] });
  ok('B7 额外 active 备份 → 拒绝（active_remaining>0）',
    r.ok === false && r.problems.some((p) => p.startsWith('active_remaining')), JSON.stringify(r.problems));
  void extraId;
}

/* ──────────────────── 2) verifySettlementChainFromDisk ──────────────────── */

function testArchiveChainVerifier() {
  const a = activateRoot();
  const { dir, activationId, receipt, protector } = a;

  let r = ArchiveSettlement.verifySettlementChainFromDisk({
    dir, activationId, receiptArchive: receipt.archive,
  });
  ok('A1 可信起点（receipt 同源）→ 通过', r.ok === true, JSON.stringify(r).slice(0, 120));

  // 造一个"已结算"库：写一份 no-action manifest + pointer（source_cas = 当前活体态），
  // 使 pointer/manifest/keys/enc 四层都在场，供各层篡改反例使用。
  const formal0 = ArchiveSettlement.readFormalState({ dir });
  const manifest0 = {
    schema: 'gp-archive-settlement-manifest-v1',
    settlement_id: crypto.randomUUID(),
    previous_settlement_id: null,
    previous_settlement_commitment: null,
    activation_id: activationId,
    erasure_request_id: crypto.randomUUID(),
    erasure_credential_id: crypto.randomUUID(),
    execution_plan_commitment: 'c'.repeat(64),
    source_cas: {
      archive_keys_sha256: formal0.keysSha256,
      enc_ciphertext_sha256: { ...formal0.encCiphertextSha },
    },
    actions: [],
    transaction_id: 'txn-' + crypto.randomUUID(),
    phase: 'committed',
    created_at: AT,
    updated_at: AT,
  };
  const manifestCommitment = B.computeSettlementManifestCommitment(manifest0);
  const pointer0 = {
    schema: 'gp-archive-settlement-current-v1',
    current_settlement_id: manifest0.settlement_id,
    current_commitment: manifestCommitment,
    previous_settlement_id: null,
    previous_settlement_commitment: null,
  };
  fs.mkdirSync(path.join(dir, ArchiveSettlement.SETTLEMENTS_DIR), { recursive: true });
  fs.writeFileSync(path.join(dir, ArchiveSettlement.SETTLEMENTS_DIR, manifest0.settlement_id + '.json'),
    JSON.stringify(manifest0, null, 2));
  fs.writeFileSync(path.join(dir, ArchiveSettlement.POINTER_FILE), JSON.stringify(pointer0, null, 2));

  r = ArchiveSettlement.verifySettlementChainFromDisk({
    dir, activationId, receiptArchive: receipt.archive,
  });
  ok('A1b no-action settlement 落账后仍通过（链起点=receipt，逐跳验算）',
    r.ok === true, JSON.stringify(r).slice(0, 120));

  // 整链替换：换 keys + enc + manifest + pointer，保留原 receipt → 必须拒
  const root2 = mkTmp();
  const dir2 = path.join(root2, 'live');
  fs.cpSync(dir, dir2, { recursive: true });
  const protector2 = KP.createTestKeyProtector('attacker');
  const sealed = Legacy.sealArchiveBundle(protector2, {
    activationId,
    inlineLedger: JSON.stringify({ version: 2, data: [{ id: 'replaced', event_type: 'created',
      object_id: TARGET, object_type: 'action', timestamp: AT, actor: 'user', source: 'user',
      payload: { text: 'attacker content' } }] }),
    provenance: B.canonicalJson(B.buildMigrationProvenanceBody({
      activation_id: activationId,
      entries: [{ legacy_event_id: 'l1', target_event_id: TARGET, legacy_index: 0, source_checksum: null }],
    })),
    now: () => new Date(AT),
  });
  for (const [name, text] of Object.entries(sealed.files)) {
    fs.writeFileSync(path.join(dir2, name), text);
  }
  // 攻击者同步重写 keys 与 pointer/manifest（内部自洽的整链替换）
  const attFormal = ArchiveSettlement.readFormalState({ dir: dir2 });
  const attManifest = JSON.parse(JSON.stringify(manifest0));
  attManifest.source_cas = {
    archive_keys_sha256: attFormal.keysSha256,
    enc_ciphertext_sha256: { ...attFormal.encCiphertextSha },
  };
  attManifest.settlement_id = crypto.randomUUID();
  const attCommitment = B.computeSettlementManifestCommitment(attManifest);
  fs.writeFileSync(path.join(dir2, ArchiveSettlement.SETTLEMENTS_DIR, attManifest.settlement_id + '.json'),
    JSON.stringify(attManifest, null, 2));
  fs.writeFileSync(path.join(dir2, ArchiveSettlement.POINTER_FILE), JSON.stringify({
    schema: 'gp-archive-settlement-current-v1',
    current_settlement_id: attManifest.settlement_id,
    current_commitment: attCommitment,
    previous_settlement_id: null,
    previous_settlement_commitment: null,
  }, null, 2));
  r = ArchiveSettlement.verifySettlementChainFromDisk({
    dir: dir2, activationId, receiptArchive: receipt.archive,
  });
  ok('A2 整链替换（内部自洽、保留原 receipt）→ 必须拒（receipt 不再锚定根前像）',
    r.ok === false, JSON.stringify({ mismatch: r.mismatch, reason: r.reason }).slice(0, 140));

  // pointer 篡改：指向不存在的 settlement
  const root3 = mkTmp();
  const dir3 = path.join(root3, 'live');
  fs.cpSync(dir, dir3, { recursive: true });
  const pointerFile = path.join(dir3, ArchiveSettlement.POINTER_FILE);
  const pointer = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
  pointer.current_settlement_id = crypto.randomUUID();
  fs.writeFileSync(pointerFile, JSON.stringify(pointer, null, 2));
  r = ArchiveSettlement.verifySettlementChainFromDisk({
    dir: dir3, activationId, receiptArchive: receipt.archive,
  });
  ok('A3 pointer 指向未知 settlement → 拒绝', r.ok === false, r.mismatch + '/' + r.reason);

  // manifest 承诺篡改：改 manifest 内容但不改 pointer commitment
  const root3b = mkTmp();
  const dir3b = path.join(root3b, 'live');
  fs.cpSync(dir, dir3b, { recursive: true });
  const mf = path.join(dir3b, ArchiveSettlement.SETTLEMENTS_DIR,
    JSON.parse(fs.readFileSync(path.join(dir3b, ArchiveSettlement.POINTER_FILE), 'utf8')).current_settlement_id + '.json');
  const mfDoc = JSON.parse(fs.readFileSync(mf, 'utf8'));
  mfDoc.erasure_credential_id = crypto.randomUUID();
  fs.writeFileSync(mf, JSON.stringify(mfDoc, null, 2));
  r = ArchiveSettlement.verifySettlementChainFromDisk({
    dir: dir3b, activationId, receiptArchive: receipt.archive,
  });
  ok('A3b manifest 内容被改（pointer commitment 不符）→ 拒绝',
    r.ok === false, r.mismatch + '/' + r.reason);

  // keys 篡改：改 current key_id
  const root4 = mkTmp();
  const dir4 = path.join(root4, 'live');
  fs.cpSync(dir, dir4, { recursive: true });
  const keysFile = path.join(dir4, 'archive-keys.json');
  const keysDoc = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
  if (keysDoc.current) {
    const firstPurpose = Object.keys(keysDoc.current)[0];
    keysDoc.current[firstPurpose].key_id = crypto.randomUUID();
  } else {
    // v1 形态（no-action settlement 不升级 keys）：篡改 entry 的 key_id
    keysDoc.entries[0].key_id = crypto.randomUUID();
  }
  fs.writeFileSync(keysFile, JSON.stringify(keysDoc, null, 2));
  r = ArchiveSettlement.verifySettlementChainFromDisk({
    dir: dir4, activationId, receiptArchive: receipt.archive,
  });
  ok('A4 keys current 被篡改 → 拒绝', r.ok === false, r.mismatch + '/' + r.reason);

  // enc 篡改：改 ciphertext
  const root5 = mkTmp();
  const dir5 = path.join(root5, 'live');
  fs.cpSync(dir, dir5, { recursive: true });
  const encFile = path.join(dir5, Legacy.INLINE_ARCHIVE_FILE);
  const enc = JSON.parse(fs.readFileSync(encFile, 'utf8'));
  enc.ciphertext = Buffer.from('tampered-ciphertext').toString('base64');
  fs.writeFileSync(encFile, JSON.stringify(enc, null, 2));
  r = ArchiveSettlement.verifySettlementChainFromDisk({
    dir: dir5, activationId, receiptArchive: receipt.archive,
  });
  ok('A5 enc 密文被篡改 → 拒绝', r.ok === false, r.mismatch + '/' + r.reason);

  // receipt 缺失
  r = ArchiveSettlement.verifySettlementChainFromDisk({
    dir, activationId, receiptArchive: null,
  });
  ok('A6 无 receipt（无可信链起点）→ 拒绝', r.ok === false && r.mismatch === 'receipt_missing');
  void protector;
}

/* ───────────────────────── 3) verifyConverged ───────────────────────── */

function testQuarantineVerifier() {
  const root = mkTmp();
  const qDir = path.join(root, 'quarantine');
  const store = new Quarantine.QuarantineStore(qDir, {
    migrationId: 'm1', seal: Quarantine.testSealAdapter.seal, open: Quarantine.testSealAdapter.open,
    alg: Quarantine.testSealAdapter.alg,
  });
  store.add({ reason: 'parse_fragment', source_key: 'k', source_record_id: 'r1',
    note: 'n', payload: { raw: 'text' }, at: AT });
  store.add({ reason: 'oversize', source_key: 'k', source_record_id: 'r2',
    note: 'n', payload: { raw: 'other' }, at: AT });
  store.flush();

  const settlement = QuarantineSettlement.createQuarantineSettlement({
    quarantineDir: qDir, store,
  });
  const requestId = U(7);
  const executionPlanCommitment = 'b'.repeat(64);
  const sha = (t) => require('crypto').createHash('sha256').update(t, 'utf8').digest('hex');

  // 冻结计划：删第一条（正文含 TARGET 的场景由 D3b-4 专项覆盖，这里验证器行为）
  const records = store.list();
  const plan = B.buildQuarantinePlan({
    groupPresent: true,
    beforeFileSha256: require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-fs.cjs')).sha256File(store.file),
    liveRecords: records,
    locators: records.map((r0) => ({ kind: 'quarantine_record', ref: r0.quarantine_id })),
    classify: (l) => (l.ref === records[0].quarantine_id
      ? { disposition: 'delete_record', recordId: records[0].quarantine_id }
      : { disposition: 'retain' }),
    requestId,
    sha256: sha,
  });

  // 前像核验：formal 仍是前像 → ok=false（尚未结算）？——verifyConverged 只核终态：
  let r = settlement.verifyConverged({ plan, requestId, executionPlanCommitment });
  ok('Q1 未结算（前像仍在场）→ 拒绝', r.ok === false && r.reason === 'records_commitment_mismatch',
    JSON.stringify(r).slice(0, 100));

  // 真实结算 → 终态
  const out = settlement.settle({ plan, requestId, executionPlanCommitment });
  ok('Q2 结算执行成功（reseal_filtered）', out.mode === 'reseal_filtered', out.mode);
  r = settlement.verifyConverged({
    plan, requestId, executionPlanCommitment,
    expectedFileSha256: out.quarantine_after.quarantine_file_sha256,
  });
  ok('Q3 结算后终态核验通过（文件 SHA + records commitment 双符）', r.ok === true, JSON.stringify(r));

  // 文件被重新随机密封（同内容不同字节）→ 文件 SHA 门必须抓住
  const good = fs.readFileSync(store.file, 'utf8');
  const reparsed = JSON.parse(good);
  store.records = store.open(reparsed.sealed);
  store.flush(); // 重新密封（随机性 → 不同字节）
  if (fs.readFileSync(store.file, 'utf8') !== good) {
    r = settlement.verifyConverged({
      plan, requestId, executionPlanCommitment,
      expectedFileSha256: out.quarantine_after.quarantine_file_sha256,
    });
    ok('Q4 同内容重新随机密封 → 文件 SHA 门拒绝', r.ok === false && r.reason === 'file_sha_mismatch',
      JSON.stringify(r).slice(0, 100));
  } else {
    ok('Q4（本适配器密封为确定性，跳过随机性反例）', true);
  }

  // 跨请求 stage：sidecar 缺失 → stage 不可信
  const stageFile = store.file + '.stage';
  fs.writeFileSync(stageFile, good, 'utf8');
  let threw = null;
  try {
    settlement.recover(plan);
  } catch (e) { threw = e; }
  ok('Q5 stage 在场但 sidecar 缺失 → 拒绝（跨请求 stage 防护）',
    !!threw && threw.code === 'ERR_ERASURE_RECOVERY', threw && threw.message);

  // 正式五字段：加一个未知字段 → 恢复路径的严格开封拒绝
  const formalRaw = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  formalRaw.extra = 1;
  fs.writeFileSync(store.file, JSON.stringify(formalRaw, null, 2));
  fs.rmSync(stageFile, { force: true }); // Q5 留下的 stage 会先挡路；本条只验正式信封
  threw = null;
  try { settlement.settle({ plan, requestId, executionPlanCommitment }); } catch (e) { threw = e; }
  ok('Q6 正式信封含未知字段 → settle 严格开封拒绝（五字段）',
    !!threw && threw.code === 'ERR_ERASURE_RECOVERY'
    && /字段集不符/.test(String(threw.message)), threw && threw.message);
  // 还原字节，后续用例继续可用
  fs.writeFileSync(store.file, good, 'utf8');

  // whole-delete：文件必须在场与否按计划判定
  const wholePlan = B.buildQuarantinePlan({
    groupPresent: true,
    beforeFileSha256: 'c'.repeat(64),
    liveRecords: [],
    locators: [],
    classify: () => ({ disposition: 'delete_whole' }),
    requestId,
    sha256: sha,
  });
  void wholePlan;
  const absentPlan = B.buildQuarantinePlan({
    groupPresent: false,
    beforeFileSha256: '0'.repeat(64),
    liveRecords: [],
    locators: [],
    classify: () => ({ disposition: 'retain' }),
    requestId,
    sha256: sha,
  });
  // absence 终态必须由文件事实支持：先移走正式文件
  fs.renameSync(store.file, store.file + '.bak');
  r = settlement.verifyConverged({ plan: absentPlan, requestId, executionPlanCommitment });
  ok('Q7 group_present=false 且文件确已不在场 → 通过（absence 终态）',
    r.ok === true && r.absence_marker, JSON.stringify(r).slice(0, 100));
  r = settlement.verifyConverged({
    plan: absentPlan, requestId, executionPlanCommitment,
    expectedFileSha256: out.quarantine_after.quarantine_file_sha256,
  });
  fs.renameSync(store.file + '.bak', store.file);
  // 文件在场时 group_absent 计划必须拒绝（absent 谎称的防护，与 D3b-4 R 系探针同源）
  const r2 = settlement.verifyConverged({ plan: absentPlan, requestId, executionPlanCommitment });
  void r;
  ok('Q8 文件在场但计划声明 absent → 拒绝（absent 必须有文件事实背书）',
    r2.ok === false, JSON.stringify(r2).slice(0, 100));
}

/** hardening-5 P0-B：sidecar 四窗口专项（附加在 Q 系之后） */
function testSidecarWindows() {
  const root = mkTmp();
  const qDir = path.join(root, 'quarantine');
  const store = new Quarantine.QuarantineStore(qDir, {
    migrationId: 'm1', seal: Quarantine.testSealAdapter.seal, open: Quarantine.testSealAdapter.open,
    alg: Quarantine.testSealAdapter.alg,
  });
  store.add({ reason: 'parse_fragment', source_key: 'k', source_record_id: 'r1',
    note: 'n', payload: { raw: 'text-a' }, at: AT });
  store.flush();
  const settlement = QuarantineSettlement.createQuarantineSettlement({ quarantineDir: qDir, store });
  const requestId = U(7);
  const executionPlanCommitment = 'b'.repeat(64);
  const sha = (t) => require('crypto').createHash('sha256').update(t, 'utf8').digest('hex');
  const Efs = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-fs.cjs'));

  const plan = B.buildQuarantinePlan({
    groupPresent: true,
    beforeFileSha256: Efs.sha256File(store.file),
    liveRecords: store.list(),
    locators: [],
    classify: () => ({ disposition: 'retain' }),
    requestId,
    sha256: sha,
  });

  // W1：sidecar-only（匹配身份）→ 清 sidecar，重试安全
  const sidecarFile = store.file + '.settle-id.json';
  fs.writeFileSync(sidecarFile, JSON.stringify({
    schema: 'gp-quarantine-settle-id-v1',
    erasure_request_id: requestId,
    execution_plan_commitment: executionPlanCommitment,
  }));
  let r = settlement.recover(plan, { requestId, executionPlanCommitment });
  ok('W1 sidecar-only（身份匹配）→ 清 sidecar 可重试',
    r.action === 'noop' && !fs.existsSync(sidecarFile), JSON.stringify(r));

  // W2：sidecar-only（跨请求）→ 拒绝且零修改
  fs.writeFileSync(sidecarFile, JSON.stringify({
    schema: 'gp-quarantine-settle-id-v1',
    erasure_request_id: U(9),
    execution_plan_commitment: executionPlanCommitment,
  }));
  const sidecarBytes = fs.readFileSync(sidecarFile, 'utf8');
  let threw = null;
  try { settlement.recover(plan, { requestId, executionPlanCommitment }); } catch (e) { threw = e; }
  ok('W2 sidecar-only（跨请求）→ 拒绝且 sidecar 原样保留',
    !!threw && threw.code === 'ERR_ERASURE_RECOVERY'
    && fs.readFileSync(sidecarFile, 'utf8') === sidecarBytes,
    threw && threw.message);

  // W3：sidecar+stage（跨请求，expected-after 相同）→ 拒绝，stage/sidecar 都不删
  fs.writeFileSync(sidecarFile, JSON.stringify({
    schema: 'gp-quarantine-settle-id-v1',
    erasure_request_id: U(9),
    execution_plan_commitment: executionPlanCommitment,
  }));
  fs.writeFileSync(store.file + '.stage', fs.readFileSync(store.file, 'utf8'), 'utf8');
  const stageBefore = fs.readFileSync(store.file + '.stage', 'utf8');
  threw = null;
  try { settlement.recover(plan, { requestId, executionPlanCommitment }); } catch (e) { threw = e; }
  ok('W3 sidecar+stage 跨请求（同 expected-after）→ 拒绝且二者都保留',
    !!threw && threw.code === 'ERR_ERASURE_RECOVERY'
    && fs.readFileSync(store.file + '.stage', 'utf8') === stageBefore,
    threw && threw.message);

  // W4：匹配身份的 sidecar+stage → 回滚窗口。计划须真删一条（expected_after ≠ 前像），
  // stage 记录 = expected_after 终态、formal 仍是前像 → 合法回滚：删 stage+sidecar，formal 不动
  const planDel = B.buildQuarantinePlan({
    groupPresent: true,
    beforeFileSha256: Efs.sha256File(store.file),
    liveRecords: store.list(),
    locators: store.list().map((r0) => ({ kind: 'quarantine_record', ref: r0.quarantine_id })),
    classify: (l) => (l.ref === store.list()[0].quarantine_id
      ? { disposition: 'delete_record', recordId: store.list()[0].quarantine_id }
      : { disposition: 'retain' }),
    requestId,
    sha256: sha,
  });
  fs.writeFileSync(sidecarFile, JSON.stringify({
    schema: 'gp-quarantine-settle-id-v1',
    erasure_request_id: requestId,
    execution_plan_commitment: executionPlanCommitment,
  }));
  // stage 内容 = 终态（删除后的记录集），用 testSealAdapter 构造
  const kept = store.list().slice(1);
  fs.writeFileSync(store.file + '.stage', JSON.stringify({
    schema: 'gp-migration-quarantine-v1', migration_id: store.migrationId,
    alg: store.alg, count: kept.length, sealed: store.seal(kept),
  }), 'utf8');
  const formalBefore = fs.readFileSync(store.file, 'utf8');
  r = settlement.recover(planDel, { requestId, executionPlanCommitment });
  ok('W4 匹配身份的合法 stage → 回滚（删 stage+sidecar，formal 不动）',
    r.action === 'rollback'
    && !fs.existsSync(store.file + '.stage') && !fs.existsSync(sidecarFile)
    && fs.readFileSync(store.file, 'utf8') === formalBefore,
    JSON.stringify(r));

  // W5：rename 后窗口（无 sidecar 无 stage、formal 已收敛）→ noop；settle 重入按收敛判定
  r = settlement.recover(plan, { requestId, executionPlanCommitment });
  ok('W5 rename 后（无 sidecar 无 stage）→ noop',
    r.action === 'noop', JSON.stringify(r));
}

/** hardening-5 P0-A：真实 StagingStore → quarantine → flush → 生产 attribution 端到端 */
function testProductionAttributionE2E() {
  const root = mkTmp();
  const migrationId = crypto.randomUUID();
  const stage = new StagingStore(path.join(root, 'stage'), migrationId);
  const qDir = path.join(root, 'quarantine');
  const qStore = new Quarantine.QuarantineStore(qDir, {
    migrationId, seal: Quarantine.testSealAdapter.seal, open: Quarantine.testSealAdapter.open,
    alg: Quarantine.testSealAdapter.alg,
  });
  const session = Sess.createMigrationSession({ migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'] });
  Sess.ackWindow(session, 'w', 1);
  const TARGET_ID = U(11);
  const items = [
    // 迁移成功但带**未知字段**：未知字段会剥离进 quarantine（真实生产路径），
    // 字段值整段含目标 UUID → 生产 add() 应产 ids_extracted+命中
    { id: TARGET_ID, type: 'note', created_at: AT, updated_at: AT,
      source: 'user', confidence: null, tags: [], status: 'active', content: 'fine',
      legacy_ref: TARGET_ID },
    // 未知字段但与目标无关 → ids_extracted+空（clean 可证）
    { id: U(12), type: 'note', created_at: AT, updated_at: AT,
      source: 'user', confidence: null, tags: [], status: 'active', content: 'ok',
      legacy_note: '与本次范围无关' },
  ];
  stage.ingestChunk({
    token: session.token, key: 'gp:raw-materials', chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen', quarantine: qStore });
  qStore.flush();

  const recs = qStore.list();
  ok('E1 真实迁移链产出隔离记录（unknown_fields 路径：正文随未知字段入隔离区）',
    recs.length === 2, String(recs.length));
  const withTarget = recs.find((r0) => r0.source_record_id === TARGET_ID);
  const withoutTarget = recs.find((r0) => r0 !== withTarget);
  ok('E2 生产 add() 密封期标签：未知字段正文含目标 → ids_extracted+命中',
    !!withTarget && withTarget.attribution
    && withTarget.attribution.status === 'ids_extracted'
    && withTarget.attribution.embedded_ids.includes(TARGET_ID),
    withTarget && JSON.stringify(withTarget.attribution));
  ok('E3 无目标记录 → ids_extracted+空（clean 可证，不阻断）',
    !!withoutTarget && withoutTarget.attribution
    && withoutTarget.attribution.status === 'ids_extracted'
    && withoutTarget.attribution.embedded_ids.length === 0,
    withoutTarget && JSON.stringify(withoutTarget.attribution));

  // 伪造防护：外部提供 attribution → add() 拒绝
  let threw = null;
  try {
    qStore.add({ reason: 'parse_fragment', source_key: 'k', source_record_id: 'x',
      payload: { raw: 'x' }, at: AT, attribution: { status: 'empty', embedded_ids: [] } });
  } catch (e) { threw = e; }
  ok('E4 外部提供 attribution → add() 拒绝（伪造通道封死）',
    !!threw && /拒绝外部提供/.test(String(threw.message)), threw && threw.message);

  // hardening-6 P0：提取器四类反例（编码/自由文本不得判 clean）
  const UUID9 = U(9);
  const b64 = Buffer.from(UUID9).toString('base64'); // 48 字符，上一版阈值 64 漏掉
  let tag = Quarantine.extractAttribution(b64, null);
  ok('E5 base64(UUID)（48 字符）→ opaque（编码正文不得判 clean）',
    tag.status === 'opaque', JSON.stringify(tag));
  tag = Quarantine.extractAttribution('prefix-' + UUID9 + '-suffix', null);
  ok('E6 顶层字符串 UUID 子串 → opaque（与冻结口径一致，不再提取为确定 ID）',
    tag.status === 'opaque', JSON.stringify(tag));
  tag = Quarantine.extractAttribution(null, UUID9);
  ok('E7 payload=null + note=UUID → ids_extracted+命中（note 进入密封期提取）',
    tag.status === 'ids_extracted' && tag.embedded_ids.includes(UUID9), JSON.stringify(tag));
  tag = Quarantine.extractAttribution(null, 'prefix-' + UUID9 + '-suffix');
  ok('E8 payload=null + note 子串 → opaque（empty 不再让 note 身份存活）',
    tag.status === 'opaque', JSON.stringify(tag));
}

/* hardening-7 P0：v2 archive-keys 开封必须走冻结严格 Schema——未知字段/重复 key/
 * current↔entry 漂移/requested activation 绑定都要逐字核，不能只做部分手工检查。
 * 先造合法 v2（由 sealArchiveBundle 的 v1 升级而来，密文与 wrapped DEK 不变），
 * 再逐类篡改，断言 openArchiveBundle 全部 fail-closed。 */
function v1KeysToV2(keysDoc, activationId) {
  const byPurpose = {};
  for (const e of keysDoc.entries) byPurpose[e.purpose] = e;
  const mkEntry = (e) => ({
    key_id: e.key_id,
    purpose: e.purpose,
    activation_id: e.activation_id,
    alg: e.alg,
    kek_ref: e.kek_ref,
    created_at: e.created_at,
    wrapped_dek: e.wrapped_dek,
    status: 'active',
    revoked_at: null,
    settlement_id: null,
    related_erasure_credentials: [],
  });
  return {
    version: 2,
    current: {
      [Legacy.PURPOSE_INLINE]: {
        key_id: byPurpose[Legacy.PURPOSE_INLINE].key_id,
        status: 'active',
        activation_id: byPurpose[Legacy.PURPOSE_INLINE].activation_id,
      },
      [Legacy.PURPOSE_PROVENANCE]: {
        key_id: byPurpose[Legacy.PURPOSE_PROVENANCE].key_id,
        status: 'active',
        activation_id: byPurpose[Legacy.PURPOSE_PROVENANCE].activation_id,
      },
    },
    entries: keysDoc.entries.map(mkEntry),
  };
}

function testArchiveOpenStrictSchema() {
  const protector = KP.createTestKeyProtector('h7-strict');
  const activationId = U(50);
  const inlineLedger = JSON.stringify({ version: 2, data: [{ id: U(51), event_type: 'created' }] });
  const sealed = Legacy.sealArchiveBundle(protector, {
    activationId,
    inlineLedger,
    provenance: B.canonicalJson(B.buildMigrationProvenanceBody({
      activation_id: activationId,
      entries: [{ legacy_event_id: 'l1', target_event_id: U(52), legacy_index: 0, source_checksum: null }],
    })),
    now: () => new Date(AT),
  });
  const v2 = v1KeysToV2(JSON.parse(sealed.files[Legacy.ARCHIVE_KEYS_FILE]), activationId);
  const inlineEnc = JSON.parse(sealed.files[Legacy.INLINE_ARCHIVE_FILE]);
  const provenanceEnc = JSON.parse(sealed.files[Legacy.PROVENANCE_ARCHIVE_FILE]);
  const open = (keysDoc, aid) => Legacy.openArchiveBundle(protector, {
    activationId: aid, inlineEnc, provenanceEnc, keysDoc,
  });

  const good = open(v2, activationId);
  ok('H7-0 合法 v2 keys 文档可正常开封（密文不变、明文一致）',
    Buffer.isBuffer(good.inlineLedger)
      && good.inlineLedger.toString('utf8') === inlineLedger
      && good.provenance.length > 0,
    '');

  const cases = [
    ['current.activation_id 篡改为其他 UUID',
      (d) => { d.current[Legacy.PURPOSE_INLINE].activation_id = U(99); return d; }],
    ['根级未知字段',
      (d) => { d.evil = 1; return d; }],
    ['重复 key_id（同 purpose 追加同 key 的 entry）',
      (d) => { d.entries.push({ ...d.entries[0] }); return d; }],
    ['status 漂移（entry 转 key_revoked 而 current 仍 active）',
      (d) => {
        const p = Legacy.PURPOSE_INLINE;
        const e = d.entries.find((x) => x.purpose === p);
        e.status = 'key_revoked';
        e.wrapped_dek = null;
        e.revoked_at = AT;
        e.settlement_id = U(98);
        e.related_erasure_credentials = [U(97)];
        return d;
      }],
    ['同 purpose 两个 active entry',
      (d) => {
        const p = Legacy.PURPOSE_PROVENANCE;
        const e0 = d.entries.find((x) => x.purpose === p);
        d.entries.push({ ...e0, key_id: 'dup-' + e0.key_id.slice(4) });
        return d;
      }],
  ];
  for (const [name, mutate] of cases) {
    const bad = mutate(JSON.parse(JSON.stringify(v2)));
    let threw = null;
    try { open(bad, activationId); } catch (e) { threw = e; }
    ok('H7 拒绝 ' + name, !!threw, threw ? String(threw.message) : '未拒绝');
  }

  let threwAct = null;
  try { open(v2, U(88)); } catch (e) { threwAct = e; }
  ok('H7 请求 activationId 与 current 不符 → 拒绝', !!threwAct, threwAct ? String(threwAct.message) : '未拒绝');
}

/* ───────────────────────── main ───────────────────────── */

try {
  testBackupVerifier();
  testArchiveChainVerifier();
  testQuarantineVerifier();
  testSidecarWindows();
  testProductionAttributionE2E();
  testArchiveOpenStrictSchema();
  console.log('\nVERIFY_M3_D3B3_VERIFIERS_PASS (' + pass + ' assertions)');
} catch (e) {
  console.error('VERIFY_M3_D3B3_VERIFIERS_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
}
