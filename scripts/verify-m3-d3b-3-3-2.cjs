'use strict';
/**
 * verify-m3-d3b-3-3-2：归档结算文件端事务（设计 v0.2.2 §4–§7 / §12 归档相关条目）。
 *
 * 覆盖：
 *  - v1→v2 双 purpose（none / revoke_whole / reseed_filtered）；
 *  - hard_delete 双 DEK 同事务吊销（enc 不动、wrapped_dek=null、settlement/凭证闭合、不可 reseed）；
 *  - 范围 reseed：可信开封 + 冻结计划派生过滤（无 reseedPlaintext 旁路），双过滤器同步，
 *    固定切换顺序 enc→keys→manifest→pointer，旧 DEK 同事务吊销；
 *  - 哈希域=解码 ciphertext 字节；manifest/pointer/transaction 三方绑定；
 *  - prepare→begin(CAS,prepared→committing)→commit(commit-forward) 三段；
 *  - 崩溃各窗口由 transaction.json commit-forward 收敛；.discard/空目录直接收敛；
 *  - 负向探针：prepared 不自动 forward、CAS 漂移、enc stage iv/tag/key_id 篡改、
 *    removed 账实不符、双过滤器不同步、伪造 acceptance、已吊销再动作 → fail-closed、零写入。
 *
 * 纯 node 可跑（测试内存 KEK），不依赖 Electron。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const B = require('../electron/vendor/kernel-main.cjs');
const Legacy = require('../electron/lib/migration/legacy-event-archive.cjs');
const Store = require('../electron/lib/migration/archive-settlement-store.cjs');
const Efs = require('../electron/lib/erasure/erasure-fs.cjs');
const { createTestKeyProtector, gcmDecrypt } = require('../electron/lib/migration/key-protector.cjs');

const P0 = Legacy.PURPOSE_INLINE;
const P1 = Legacy.PURPOSE_PROVENANCE;
const PURPOSES = Legacy.PURPOSES;
const AT = '2026-09-26T08:00:00.000Z';
const HEX = 'a'.repeat(64);
const uuid = () => crypto.randomUUID();
const txnSlug = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, '_');
const sha256Buf = (b) => crypto.createHash('sha256').update(b).digest('hex');
/** 语义 JSON 相等（重密封后空白/缩进可能变化）。 */
const sameJson = (a, b) => JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));

const ACTIVATION_ID = uuid();
const REQUEST_ID = uuid();
const CREDENTIAL_ID = uuid();
const KEEP_ID = 'bbbbbbbb-0000-4000-8000-000000000001';
const EV1_ID = 'bbbbbbbb-0000-4000-8000-000000000002';

let pass = 0;
function check(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
  pass += 1;
}
function expectThrow(fn, codePart, msg) {
  let threw = null;
  try {
    fn();
  } catch (e) {
    threw = e;
  }
  check(threw && (codePart ? threw.code === codePart || String(threw.code || '').includes(codePart) : true), msg);
  return threw;
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/* ------------------------------ 真实内层 fixture ------------------------------ */

/** 构造一条满足 LedgerEventSchema 的事件（真实生产主键 id，非自造 event_id）。 */
function ledgerEvent(id, text) {
  return {
    id,
    event_type: 'created',
    object_id: id,
    object_type: 'note',
    timestamp: AT,
    actor: 'user',
    source: 'user',
    payload: { text },
  };
}

// 真实 event-ledger.json 磁盘形态 = DataFile `{version:2, data:[LedgerEvent]}`（pretty）。
const INLINE_ORIGINAL = JSON.stringify(
  {
    version: 2,
    data: [
      ledgerEvent(KEEP_ID, 'keep this event'),
      ledgerEvent(EV1_ID, 'SECRET target body to be erased'),
    ],
  },
  null,
  2,
);
const INLINE_FILTERED = JSON.stringify(
  { version: 2, data: [ledgerEvent(KEEP_ID, 'keep this event')] },
  null,
  2,
);

// 真实溯源正文 = buildMigrationProvenanceBody + canonical（与 activation-coordinator 一致）。
const PROV_BODY_ORIGINAL = B.buildMigrationProvenanceBody({
  activation_id: ACTIVATION_ID,
  entries: [
    { legacy_event_id: 'legacy-1', target_event_id: KEEP_ID, legacy_index: 0, source_checksum: null },
    { legacy_event_id: 'legacy-2', target_event_id: EV1_ID, legacy_index: 1, source_checksum: null },
  ],
});
const PROVENANCE_ORIGINAL = B.canonicalJson(PROV_BODY_ORIGINAL);
// 过滤后预期与 store 同构：经 Schema 解析（键序随 Schema 声明）后 spread + JSON.stringify。
const PROV_FILTERED_BODY = B.MigrationProvenanceBodySchema.parse({
  ...PROV_BODY_ORIGINAL,
  entries: PROV_BODY_ORIGINAL.entries.slice(0, 1),
});
const PROVENANCE_FILTERED = JSON.stringify({
  ...PROV_FILTERED_BODY,
  entries: PROV_FILTERED_BODY.entries,
});

function seedV1Archive(dir, protector, activationId, inlineText, provenanceText) {
  const sealed = Legacy.sealArchiveBundle(protector, {
    activationId,
    inlineLedger: inlineText,
    provenance: provenanceText,
    now: () => new Date(AT),
  });
  for (const [name, text] of Object.entries(sealed.files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  return sealed;
}

/** 与 kernel buildPlanBody 对齐：最小空业务字段 + archive_plan 注入；承诺由冻结字段现算。 */
function buildPlanBody(archivePlan, opts = {}) {
  const body = {
    schema: 'gp-erasure-plan-v1',
    erasure_request_id: opts.requestId ?? REQUEST_ID,
    erasure_credential_id: opts.credentialId ?? CREDENTIAL_ID,
    execution_version: 0,
    cutoff: { event_seq: 20, generation: 11 },
    expected_head: { generation: 10, next_event_seq: 20 },
    scope_descriptor: { scope_kind: 'global' },
    coverage: {
      target_kinds: ['growth_object'],
      expanded_target_kinds: ['growth_object', 'content_body'],
      coverage_matrix_version: 'gp-erasure-matrix-v1',
      target_policy_version: 'gp-erasure-v1',
      hard_delete: opts.hardDelete ?? false,
    },
    target_groups: [
      {
        group: 'authoritative_business_content',
        kinds: ['growth_object', 'content_body'],
        object_ids: [],
        expected_count: 0,
        event_ids: [],
        command_keys: [],
        draft_ids: [],
        unlink_instructions: [],
        proposal_ids: [],
        reminder_keys: [],
      },
      {
        group: 'event_content',
        kinds: ['event_content_bodies', 'event_derived_payloads'],
        object_ids: [],
        expected_count: 0,
        event_ids: [],
        command_keys: [],
        draft_ids: [],
        unlink_instructions: [],
        proposal_ids: [],
        reminder_keys: [],
      },
    ],
    candidate_backup_ids: [],
    archive_purposes: [],
    archive_plan: archivePlan,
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
    business_plan_commitment: HEX,
    stage_bitmap: B.createInitialStageBitmap(),
    stage_results: B.createInitialStageResults(AT),
    hmac: { key_id: null, alg: null },
    created_at: AT,
    updated_at: AT,
  };
  body.execution_plan_commitment = B.computeErasurePlanExecutionCommitment(
    B.executionPlanFromPlanBody(body),
  );
  return body;
}

/** 从 v1 formal 读取旧 key_id / enc ciphertext sha，构造双 purpose 前像。 */
function oldFormalInfo(dir) {
  const keysDoc = JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8'));
  const info = {};
  for (const p of PURPOSES) {
    const entry = keysDoc.entries.find((e) => e.purpose === p && e.status === 'active');
    const enc = JSON.parse(fs.readFileSync(path.join(dir, Store.ENC_FILE[p]), 'utf8'));
    info[p] = {
      old_key_id: entry.key_id,
      old_sha: sha256Buf(Buffer.from(enc.ciphertext, 'base64')),
    };
  }
  return info;
}

function planEntry(purpose, action, old, extra = {}) {
  return {
    purpose,
    action,
    removed_event_ids: extra.removed_event_ids || [],
    removed_provenance_refs: extra.removed_provenance_refs || 0,
    old_key_id: old.old_key_id,
    old_ciphertext_sha256: old.old_sha,
  };
}

function snapshot(dir) {
  const out = {};
  (function walk(d, rel) {
    for (const name of fs.readdirSync(d)) {
      const fp = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (fs.statSync(fp).isDirectory()) walk(fp, r);
      else out[r] = Efs.sha256File(fp);
    }
  })(dir, '');
  return out;
}

/** prepare → begin(CAS)，返回 prepared/begun（committing acceptance）。 */
function stageSettlement(dir, protector, plan, sid, txid) {
  const prepared = Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: sid, transactionId: txid,
  });
  const begun = Store.beginArchiveCommit({
    dir, protector, planBody: plan, acceptance: prepared.acceptance, at: AT,
  });
  return { prepared, begun };
}

function pointerFromManifest(manifest) {
  return {
    schema: 'gp-archive-settlement-current-v1',
    current_settlement_id: manifest.settlement_id,
    current_commitment: B.computeSettlementManifestCommitment(manifest),
    previous_settlement_id: manifest.previous_settlement_id,
    previous_settlement_commitment: manifest.previous_settlement_commitment,
    updated_at: manifest.updated_at,
  };
}

/** v2 正式态开封某 purpose；revoked 返回 {revoked:true}。 */
function openV2(dir, protector, purpose) {
  const keysDoc = JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8'));
  const cur = keysDoc.current[purpose];
  const entry = keysDoc.entries.find((e) => e.key_id === cur.key_id && e.purpose === purpose);
  if (entry.status !== 'active') return { revoked: true };
  const enc = JSON.parse(fs.readFileSync(path.join(dir, Store.ENC_FILE[purpose]), 'utf8'));
  const aad = Legacy.aadFor(entry.activation_id, purpose);
  const dek = protector.unprotectBuffer(entry.wrapped_dek, aad);
  const plain = gcmDecrypt(dek, { iv: enc.iv, tag: enc.tag, ct: enc.ciphertext }, aad);
  return { revoked: false, plain: plain.toString('utf8') };
}

/* ====================================================================== */
/* A. v1 播种与基线读取                                                      */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-a-');
  const protector = createTestKeyProtector('a');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);

  const formal = Store.readFormalState(dir);
  check(typeof formal.keysText === 'string', 'A1 v1 keys 文本在场');
  check(typeof formal.encText[P0] === 'string', 'A1 P0 enc 在场');
  check(typeof formal.encText[P1] === 'string', 'A1 P1 enc 在场');
  check(formal.pointerText === null, 'A1 首次无 pointer');

  check(/^[0-9a-f]{64}$/.test(formal.encCiphertextSha[P0]), 'A2 enc ciphertext sha 为 hex64');
  check(/^[0-9a-f]{64}$/.test(formal.encCiphertextSha[P1]), 'A2 P1 sha hex64');
}

/* ====================================================================== */
/* B. both-none：v1→v2 无动作，enc 身份保持                                  */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-b-');
  const protector = createTestKeyProtector('b');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const before = snapshot(dir);

  const sid = uuid();
  const txid = 'gp-archive-txn:none';
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const { prepared, begun } = stageSettlement(dir, protector, plan, sid, txid);

  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  check(!fs.existsSync(path.join(txnDir, `${P0}.enc.stage`)), 'B1 none 无 P0 enc stage');
  check(!fs.existsSync(path.join(txnDir, `${P1}.enc.stage`)), 'B1 none 无 P1 enc stage');
  check(prepared.transaction.phase === 'prepared', 'B1 prepared transaction.phase=prepared');
  check(begun.transaction.phase === 'committing', 'B1 begin 后 phase=committing');
  check(prepared.manifest.actions.length === 0, 'B1 无 actions');

  // begin 后正式 keys 仍 v1、pointer 缺（CAS 只翻转 transaction）
  check(JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8')).version === 1, 'B2 begin 后 keys 仍 v1');
  check(!fs.existsSync(path.join(dir, Store.POINTER_FILE)), 'B2 begin 后无 pointer');

  Store.commitArchiveSettlement({ dir, protector, planBody: plan, acceptance: begun.acceptance });

  const keysDoc = JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8'));
  check(keysDoc.version === 2, 'B3 commit 后 keys=v2');
  for (const p of PURPOSES) {
    check(keysDoc.current[p].status === 'active', `B3 ${p} current active`);
    check(keysDoc.current[p].key_id === old[p].old_key_id, `B3 ${p} key_id 保持`);
  }
  check(fs.existsSync(path.join(dir, Store.POINTER_FILE)), 'B3 pointer 在场');
  check(!fs.existsSync(txnDir), 'B3 txn 已清空');
  check(fs.existsSync(path.join(dir, Store.SETTLEMENTS_DIR, `${sid}.json`)), 'B3 不可变 manifest 落位');

  const after = snapshot(dir);
  check(after[Store.ENC_FILE[P0]] === before[Store.ENC_FILE[P0]], 'B4 P0 enc 字节不变');
  check(after[Store.ENC_FILE[P1]] === before[Store.ENC_FILE[P1]], 'B4 P1 enc 字节不变');

  check(openV2(dir, protector, P0).plain === INLINE_ORIGINAL, 'B5 P0 可开封且原文一致');
  check(openV2(dir, protector, P1).plain === PROVENANCE_ORIGINAL, 'B5 P1 原文一致');
}

/* ====================================================================== */
/* C. hard_delete：双 purpose revoke_whole 同事务，enc 不动、DEK 不可恢复    */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-c-');
  const protector = createTestKeyProtector('c');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const before = snapshot(dir);

  const sid = uuid();
  const txid = 'gp-archive-txn:harddelete';
  const plan = buildPlanBody(
    [planEntry(P0, 'revoke_whole', old[P0]), planEntry(P1, 'revoke_whole', old[P1])],
    { hardDelete: true },
  );
  const { prepared, begun } = stageSettlement(dir, protector, plan, sid, txid);

  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  check(!fs.existsSync(path.join(txnDir, `${P0}.enc.stage`)), 'C1 revoke 无 enc stage');
  check(prepared.manifest.actions.length === 2, 'C1 双 revoke actions');
  check(prepared.manifest.actions.every((a) => a.new_key_id === null), 'C1 全 revoke_whole 无新 key');

  Store.commitArchiveSettlement({ dir, protector, planBody: plan, acceptance: begun.acceptance });

  const keysDoc = JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8'));
  for (const p of PURPOSES) {
    const cur = keysDoc.current[p];
    const entry = keysDoc.entries.find((e) => e.key_id === cur.key_id && e.purpose === p);
    check(cur.status === 'key_revoked', `C2 ${p} current key_revoked`);
    check(entry.wrapped_dek === null, `C2 ${p} wrapped_dek=null`);
    check(entry.settlement_id === sid, `C2 ${p} settlement_id 闭合`);
    check(
      Array.isArray(entry.related_erasure_credentials) &&
        entry.related_erasure_credentials.length === 1 &&
        entry.related_erasure_credentials[0] === CREDENTIAL_ID,
      `C2 ${p} 凭证数组非空且闭合`,
    );
  }
  check(fs.existsSync(path.join(dir, Store.POINTER_FILE)), 'C2 pointer 在场');
  check(!fs.existsSync(txnDir), 'C2 txn 清空');

  const after = snapshot(dir);
  check(after[Store.ENC_FILE[P0]] === before[Store.ENC_FILE[P0]], 'C3 P0 enc 不动');
  check(after[Store.ENC_FILE[P1]] === before[Store.ENC_FILE[P1]], 'C3 P1 enc 不动');
  check(openV2(dir, protector, P0).revoked === true, 'C3 P0 不可开封');
  check(openV2(dir, protector, P1).revoked === true, 'C3 P1 不可开封');
}

/* ====================================================================== */
/* D. 范围双 reseed：可信开封派生过滤、双过滤器同步、固定顺序 + 旧 DEK 吊销   */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-d-');
  const protector = createTestKeyProtector('d');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);

  const sid = uuid();
  const txid = 'gp-archive-txn:reseed';
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'reseed_filtered', old[P1], { removed_provenance_refs: 1 }),
  ]);
  const { prepared, begun } = stageSettlement(dir, protector, plan, sid, txid);

  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  check(fs.existsSync(path.join(txnDir, `${P0}.enc.stage`)), 'D1 P0 enc stage 在场');
  check(fs.existsSync(path.join(txnDir, `${P1}.enc.stage`)), 'D1 P1 enc stage 在场');

  // begin 后未推进观测 → 固定顺序步骤。
  const observed0 = {
    enc_ciphertext: { [P0]: old[P0].old_sha, [P1]: old[P1].old_sha },
    archive_keys: Efs.sha256File(path.join(dir, Legacy.ARCHIVE_KEYS_FILE)),
    manifest_written: false,
    pointer_switched: false,
    txn_cleaned: false,
  };
  const steps0 = B.nextArchiveForwardSteps(begun.acceptance, observed0);
  check(
    JSON.stringify(steps0) ===
      JSON.stringify([`rename_enc:${P0}`, `rename_enc:${P1}`, 'rename_keys', 'write_manifest', 'switch_pointer']),
    'D2 未推进固定顺序步骤',
  );

  Store.commitArchiveSettlement({ dir, protector, planBody: plan, acceptance: begun.acceptance });

  const keysDoc = JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8'));
  // P0：旧 revoked + 新 active
  const p0Entries = keysDoc.entries.filter((e) => e.purpose === P0);
  check(p0Entries.length === 2, 'D3 P0 含旧 revoked + 新 active 两条');
  const oldRevoked = p0Entries.find((e) => e.key_id === old[P0].old_key_id);
  check(oldRevoked.status === 'key_revoked' && oldRevoked.wrapped_dek === null, 'D3 旧 P0 DEK 吊销');
  check(keysDoc.current[P0].status === 'active', 'D3 P0 current 指向新 active');
  check(keysDoc.current[P0].key_id !== old[P0].old_key_id, 'D3 P0 current 为新 key');
  // P1 同样 reseed：旧 revoked + 新 active
  const p1Entries = keysDoc.entries.filter((e) => e.purpose === P1);
  check(p1Entries.length === 2, 'D3 P1 含旧 revoked + 新 active');
  check(keysDoc.current[P1].status === 'active' && keysDoc.current[P1].key_id !== old[P1].old_key_id, 'D3 P1 新 active');

  check(fs.existsSync(path.join(dir, Store.POINTER_FILE)), 'D3 pointer 在场');
  check(fs.existsSync(path.join(dir, Store.SETTLEMENTS_DIR, `${sid}.json`)), 'D3 manifest 落位');
  check(!fs.existsSync(txnDir), 'D3 txn 清空');

  // P0/P1 新内容=过滤后（EV1/对应溯源条目消失，无旁路复活）。
  check(sameJson(openV2(dir, protector, P0).plain, INLINE_FILTERED), 'D4 P0 开封为过滤后内容');
  check(sameJson(openV2(dir, protector, P1).plain, PROVENANCE_FILTERED), 'D4 P1 开封为过滤后内容');

  // reseedPlaintext 旁路已移除：传入也被忽略，过滤结果仍由可信开封派生（上面已证无 SECRET）。
  check(prepared.manifest.phase === 'committed', 'D5 manifest 为 committed 形态');
}

/* ====================================================================== */
/* E. 崩溃窗口：transaction.json 锚定 commit-forward 收敛（双 reseed）        */
/* ====================================================================== */

function buildReseedReady(dir, protector, txid) {
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const sid = uuid();
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'reseed_filtered', old[P1], { removed_provenance_refs: 1 }),
  ]);
  const { prepared, begun } = stageSettlement(dir, protector, plan, sid, txid);
  return { plan, sid, prepared, begun, old };
}

function assertConverged(dir, sid, old, protector, label) {
  const keysDoc = JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8'));
  check(keysDoc.version === 2, `${label} keys=v2`);
  check(keysDoc.current[P0].status === 'active' && keysDoc.current[P0].key_id !== old[P0].old_key_id, `${label} P0 新 active`);
  check(keysDoc.current[P1].status === 'active' && keysDoc.current[P1].key_id !== old[P1].old_key_id, `${label} P1 新 active`);
  const pointer = JSON.parse(fs.readFileSync(path.join(dir, Store.POINTER_FILE), 'utf8'));
  check(pointer.current_settlement_id === sid, `${label} pointer 锚定 sid`);
  check(fs.existsSync(path.join(dir, Store.SETTLEMENTS_DIR, `${sid}.json`)), `${label} manifest 在场`);
  check(fs.readdirSync(path.join(dir, Store.SETTLEMENTS_DIR)).length === 1, `${label} 恰好一份 manifest`);
  const txnRoot = path.join(dir, Store.TXN_ROOT);
  check(!fs.existsSync(txnRoot) || fs.readdirSync(txnRoot).length === 0, `${label} txn 根为空`);
  check(sameJson(openV2(dir, protector, P0).plain, INLINE_FILTERED), `${label} P0 内容收敛`);
  check(sameJson(openV2(dir, protector, P1).plain, PROVENANCE_FILTERED), `${label} P1 内容收敛`);
}

// E1：rename P0 enc 后崩溃
{
  const dir = mkTmp('gp-d3b332-e1-');
  const protector = createTestKeyProtector('e1');
  const txid = 'gp-archive-txn:e1';
  const { plan, sid, old } = buildReseedReady(dir, protector, txid);
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  Efs.renameWithRetry(path.join(txnDir, `${P0}.enc.stage`), path.join(dir, Store.ENC_FILE[P0]));
  Efs.fsyncDir(dir);

  const r = Store.recoverArchiveSettlements({ dir, protector, planBody: plan });
  check(r.recovered.length === 1 && r.recovered[0].settlementId === sid, 'E1 recover 收敛一笔');
  check(!fs.existsSync(txnDir), 'E1 txn 清空');
  assertConverged(dir, sid, old, protector, 'E1');
}

// E2：rename 双 enc + keys 后崩溃
{
  const dir = mkTmp('gp-d3b332-e2-');
  const protector = createTestKeyProtector('e2');
  const txid = 'gp-archive-txn:e2';
  const { plan, sid, old } = buildReseedReady(dir, protector, txid);
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  Efs.renameWithRetry(path.join(txnDir, `${P0}.enc.stage`), path.join(dir, Store.ENC_FILE[P0]));
  Efs.renameWithRetry(path.join(txnDir, `${P1}.enc.stage`), path.join(dir, Store.ENC_FILE[P1]));
  Efs.renameWithRetry(path.join(txnDir, 'archive-keys.stage'), path.join(dir, Legacy.ARCHIVE_KEYS_FILE));
  Efs.fsyncDir(dir);

  const r = Store.recoverArchiveSettlements({ dir, protector, planBody: plan });
  check(r.recovered.length === 1, 'E2 recover 收敛');
  check(!fs.existsSync(txnDir), 'E2 txn 清空');
  assertConverged(dir, sid, old, protector, 'E2');
}

// E3：enc + keys + manifest 落位，pointer 未切
{
  const dir = mkTmp('gp-d3b332-e3-');
  const protector = createTestKeyProtector('e3');
  const txid = 'gp-archive-txn:e3';
  const { plan, sid, old } = buildReseedReady(dir, protector, txid);
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  Efs.renameWithRetry(path.join(txnDir, `${P0}.enc.stage`), path.join(dir, Store.ENC_FILE[P0]));
  Efs.renameWithRetry(path.join(txnDir, `${P1}.enc.stage`), path.join(dir, Store.ENC_FILE[P1]));
  Efs.renameWithRetry(path.join(txnDir, 'archive-keys.stage'), path.join(dir, Legacy.ARCHIVE_KEYS_FILE));
  const sDir = path.join(dir, Store.SETTLEMENTS_DIR);
  fs.mkdirSync(sDir, { recursive: true });
  Efs.renameWithRetry(path.join(txnDir, 'settlement.stage'), path.join(sDir, `${sid}.json`));
  Efs.fsyncDir(dir);

  const r = Store.recoverArchiveSettlements({ dir, protector, planBody: plan });
  check(r.recovered.length === 1, 'E3 recover 仅补 pointer+cleanup');
  check(!fs.existsSync(txnDir), 'E3 txn 清空');
  assertConverged(dir, sid, old, protector, 'E3');
  check(fs.readdirSync(sDir).length === 1, 'E3 无重复 manifest');
}

// E4：pointer 已切，txn 未清 → 仅 cleanup
{
  const dir = mkTmp('gp-d3b332-e4-');
  const protector = createTestKeyProtector('e4');
  const txid = 'gp-archive-txn:e4';
  const { plan, sid, old } = buildReseedReady(dir, protector, txid);
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  Efs.renameWithRetry(path.join(txnDir, `${P0}.enc.stage`), path.join(dir, Store.ENC_FILE[P0]));
  Efs.renameWithRetry(path.join(txnDir, `${P1}.enc.stage`), path.join(dir, Store.ENC_FILE[P1]));
  Efs.renameWithRetry(path.join(txnDir, 'archive-keys.stage'), path.join(dir, Legacy.ARCHIVE_KEYS_FILE));
  const sDir = path.join(dir, Store.SETTLEMENTS_DIR);
  fs.mkdirSync(sDir, { recursive: true });
  Efs.renameWithRetry(path.join(txnDir, 'settlement.stage'), path.join(sDir, `${sid}.json`));
  const manifest = JSON.parse(fs.readFileSync(path.join(sDir, `${sid}.json`), 'utf8'));
  Efs.writeFileAtomicFsync(path.join(dir, Store.POINTER_FILE), JSON.stringify(pointerFromManifest(manifest), null, 2));
  check(fs.existsSync(txnDir), 'E4 崩溃时 txn 仍在');

  const r = Store.recoverArchiveSettlements({ dir, protector, planBody: plan });
  check(r.recovered.length === 1, 'E4 recover 收敛');
  check(!fs.existsSync(txnDir), 'E4 txn 最后清空');
  assertConverged(dir, sid, old, protector, 'E4');

  // 幂等：再次 recover 无 txn，状态不变
  const snapA = snapshot(dir);
  const r2 = Store.recoverArchiveSettlements({ dir, protector, planBody: plan });
  check(r2.recovered.length === 0 && r2.prepared.length === 0, 'E4 二次 recover 无事务');
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(snapA), 'E4 二次 recover 状态不变');
}

/* ====================================================================== */
/* G. P0-1：prepared 不自动 forward + begin CAS 漂移拒绝                     */
/* ====================================================================== */

// G1：仅 prepare（未 begin），recover 不 forward、不建 pointer
{
  const dir = mkTmp('gp-d3b332-g1-');
  const protector = createTestKeyProtector('g1');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const sid = uuid();
  const txid = 'gp-archive-txn:g1';
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  Store.prepareArchiveSettlement({ dir, protector, planBody: plan, at: AT, settlementId: sid, transactionId: txid });

  const before = snapshot(dir);
  const r = Store.recoverArchiveSettlements({ dir, protector, planBody: plan });
  check(r.prepared.length === 1 && r.recovered.length === 0, 'G1 prepared 仅列出不 forward');
  check(!fs.existsSync(path.join(dir, Store.POINTER_FILE)), 'G1 未建 pointer');
  check(fs.existsSync(path.join(dir, Store.TXN_ROOT, txnSlug(txid))), 'G1 prepared txn 保留');
  // 正式态零变化
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'G1 recover 零写入');
}

// G2：prepare 后篡改正式 enc → begin CAS 拒绝、不翻转
{
  const dir = mkTmp('gp-d3b332-g2-');
  const protector = createTestKeyProtector('g2');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const txid = 'gp-archive-txn:g2';
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const prepared = Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: txid,
  });
  // 篡改正式 enc 密文（追加 1 字节 → ciphertext 指纹漂移；保持可解析）
  const encPath = path.join(dir, Store.ENC_FILE[P0]);
  const enc = JSON.parse(fs.readFileSync(encPath, 'utf8'));
  enc.ciphertext = Buffer.concat([Buffer.from(enc.ciphertext, 'base64'), Buffer.from([0])]).toString('base64');
  fs.writeFileSync(encPath, JSON.stringify(enc, null, 2));
  expectThrow(
    () => Store.beginArchiveCommit({ dir, protector, planBody: plan, acceptance: prepared.acceptance, at: AT }),
    'ERR_ERASURE_RECOVERY',
    'G2 enc 漂移 begin CAS 拒绝',
  );
  const txnJson = path.join(dir, Store.TXN_ROOT, txnSlug(txid), 'transaction.json');
  check(JSON.parse(fs.readFileSync(txnJson, 'utf8')).phase === 'prepared', 'G2 transaction 仍 prepared');
}

// G3：prepare 后伪造 pointer → begin pointer CAS 拒绝
{
  const dir = mkTmp('gp-d3b332-g3-');
  const protector = createTestKeyProtector('g3');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const txid = 'gp-archive-txn:g3';
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const prepared = Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: txid,
  });
  fs.writeFileSync(
    path.join(dir, Store.POINTER_FILE),
    JSON.stringify({ schema: 'gp-archive-settlement-current-v1', current_settlement_id: uuid(), current_commitment: HEX }, null, 2),
  );
  expectThrow(
    () => Store.beginArchiveCommit({ dir, protector, planBody: plan, acceptance: prepared.acceptance, at: AT }),
    'ERR_ERASURE_RECOVERY',
    'G3 伪造 pointer begin 拒绝',
  );
}

/* ====================================================================== */
/* H. P0-3：enc stage iv/tag/key_id 篡改 → rename 前拒绝、正式 enc 不变      */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-h-');
  const protector = createTestKeyProtector('h');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const txid = 'gp-archive-txn:h';
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'reseed_filtered', old[P1], { removed_provenance_refs: 1 }),
  ]);
  const { begun } = stageSettlement(dir, protector, plan, uuid(), txid);
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  const stagePath = path.join(txnDir, `${P0}.enc.stage`);
  const originalStage = fs.readFileSync(stagePath);
  const beforeFormalSha = Efs.sha256File(path.join(dir, Store.ENC_FILE[P0]));

  function tamperThenCommit(mutate, label) {
    const obj = JSON.parse(originalStage.toString('utf8'));
    mutate(obj);
    fs.writeFileSync(stagePath, JSON.stringify(obj, null, 2));
    expectThrow(
      () => Store.commitArchiveSettlement({ dir, protector, planBody: plan, acceptance: begun.acceptance }),
      null,
      `${label} enc stage 篡改 rename 前拒绝`,
    );
    check(Efs.sha256File(path.join(dir, Store.ENC_FILE[P0])) === beforeFormalSha, `${label} 正式 enc 不变`);
    fs.writeFileSync(stagePath, originalStage); // 还原 stage
  }

  tamperThenCommit((o) => { o.iv = Buffer.alloc(12, 7).toString('base64'); }, 'H1 iv');
  tamperThenCommit((o) => { o.tag = Buffer.alloc(16, 9).toString('base64'); }, 'H2 tag');
  tamperThenCommit((o) => { o.key_id = uuid(); }, 'H3 key_id');
}

/* ====================================================================== */
/* I. P0-2 / F10：过滤账实不符 + 双过滤器不同步 → mkdir 前拒绝、零写入       */
/* ====================================================================== */

// I1：removed_event_ids 列了实际不存在的事件 → 过滤计数不符，拒绝、无 txn
{
  const dir = mkTmp('gp-d3b332-i1-');
  const protector = createTestKeyProtector('i1');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const before = snapshot(dir);
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [uuid()] }),
    planEntry(P1, 'none', old[P1]),
  ]);
  expectThrow(
    () => Store.prepareArchiveSettlement({
      dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-archive-txn:i1',
    }),
    null,
    'I1 removed 账实不符拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'I1 零写入');
  check(!fs.existsSync(path.join(dir, Store.TXN_ROOT)), 'I1 无 txn');
}

// I2（F10）：内联 reseed 删除 EV1，但 provenance 误设 none 且仍引用 EV1 → 双过滤器不同步拒绝
{
  const dir = mkTmp('gp-d3b332-i2-');
  const protector = createTestKeyProtector('i2');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const before = snapshot(dir);
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'none', old[P1]),
  ]);
  expectThrow(
    () => Store.prepareArchiveSettlement({
      dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-archive-txn:i2',
    }),
    null,
    'I2 provenance none 仍引用目标拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'I2 零写入');
  check(!fs.existsSync(path.join(dir, Store.TXN_ROOT)), 'I2 无 txn');
}

// I3：provenance reseed 但声明 removed_provenance_refs 与实际不符 → 拒绝
{
  const dir = mkTmp('gp-d3b332-i3-');
  const protector = createTestKeyProtector('i3');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'reseed_filtered', old[P1], { removed_provenance_refs: 0 }),
  ]);
  expectThrow(
    () => Store.prepareArchiveSettlement({
      dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-archive-txn:i3',
    }),
    null,
    'I3 provenance removed refs 账实不符拒绝',
  );
}

/* ====================================================================== */
/* J. P0-4：hard_delete 后第二 settlement，none 透传 / 再动作拒绝            */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-j-');
  const protector = createTestKeyProtector('j');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);

  // 第一次 hard_delete
  const plan1 = buildPlanBody(
    [planEntry(P0, 'revoke_whole', old[P0]), planEntry(P1, 'revoke_whole', old[P1])],
    { hardDelete: true },
  );
  const s1 = stageSettlement(dir, protector, plan1, uuid(), 'gp-archive-txn:j1');
  Store.commitArchiveSettlement({ dir, protector, planBody: plan1, acceptance: s1.begun.acceptance });

  // 第二 settlement：双 none（旧 revoked key / 未变 enc sha）
  const keysNow = JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8'));
  const cur = {
    [P0]: { old_key_id: keysNow.current[P0].key_id, old_sha: old[P0].old_sha },
    [P1]: { old_key_id: keysNow.current[P1].key_id, old_sha: old[P1].old_sha },
  };
  const plan2 = buildPlanBody([planEntry(P0, 'none', cur[P0]), planEntry(P1, 'none', cur[P1])]);
  const sid2 = uuid();
  const s2 = stageSettlement(dir, protector, plan2, sid2, 'gp-archive-txn:j2');
  Store.commitArchiveSettlement({ dir, protector, planBody: plan2, acceptance: s2.begun.acceptance });

  const keysAfter = JSON.parse(fs.readFileSync(path.join(dir, Legacy.ARCHIVE_KEYS_FILE), 'utf8'));
  check(keysAfter.current[P0].status === 'key_revoked', 'J1 第二 settlement 后 P0 仍 revoked');
  check(keysAfter.current[P1].status === 'key_revoked', 'J1 P1 仍 revoked');
  check(fs.readdirSync(path.join(dir, Store.SETTLEMENTS_DIR)).length === 2, 'J1 累计两份 manifest');

  // 负向：对已吊销 purpose 再 revoke_whole → 拒绝
  const plan3 = buildPlanBody([
    planEntry(P0, 'revoke_whole', cur[P0]),
    planEntry(P1, 'none', cur[P1]),
  ]);
  expectThrow(
    () => Store.prepareArchiveSettlement({
      dir, protector, planBody: plan3, at: AT, settlementId: uuid(), transactionId: 'gp-archive-txn:j3',
    }),
    null,
    'J2 已吊销 purpose 不可再 revoke',
  );
}

/* ====================================================================== */
/* K. P0-5：.discard / 空目录收敛，非空无身份目录 fail-closed                */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-k-');
  const protector = createTestKeyProtector('k');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const root = path.join(dir, Store.TXN_ROOT);
  fs.mkdirSync(root, { recursive: true });

  // .discard 目录含未知/损坏内容（旧"直接收敛"已收紧为身份核验）→ fail-closed、不删除。
  const discard = path.join(root, 'orphan' + Store.DISCARD_SUFFIX);
  fs.mkdirSync(discard);
  fs.writeFileSync(path.join(discard, 'transaction.json'), '{}');
  fs.writeFileSync(path.join(discard, `${P0}.enc.stage`), 'junk');
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: plan }),
    'ERR_ERASURE_RECOVERY',
    'K1 含未知文件 .discard fail-closed',
  );
  check(fs.existsSync(discard), 'K1 discard 目录保留');
  fs.rmSync(discard, { recursive: true, force: true }); // 人工清理后继续 K2/K3

  // 空目录（无 transaction.json）→ rmdir
  const empty = path.join(root, 'empty-txn');
  fs.mkdirSync(empty);
  Store.recoverArchiveSettlements({ dir, protector, planBody: plan });
  check(!fs.existsSync(empty), 'K2 空目录收敛');

  // 非空目录无 transaction.json → ERR_ERASURE_RECOVERY
  const bad = path.join(root, 'bad-txn');
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, `${P0}.enc.stage`), 'junk');
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: plan }),
    'ERR_ERASURE_RECOVERY',
    'K3 非空无身份目录 fail-closed',
  );
}

/* ====================================================================== */
/* L. 伪造 acceptance（深克隆丢失 WeakSet 身份）→ commit 拒绝                 */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-l-');
  const protector = createTestKeyProtector('l');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'reseed_filtered', old[P1], { removed_provenance_refs: 1 }),
  ]);
  const { begun } = stageSettlement(dir, protector, plan, uuid(), 'gp-archive-txn:l');
  // 深克隆同形 acceptance（WeakSet 身份丢失）
  const forged = {
    transaction: JSON.parse(JSON.stringify(begun.acceptance.transaction)),
    manifest: JSON.parse(JSON.stringify(begun.acceptance.manifest)),
  };
  expectThrow(
    () => Store.commitArchiveSettlement({ dir, protector, planBody: plan, acceptance: forged }),
    'ERR_ARCHIVE_SETTLEMENT',
    'L 伪造 acceptance commit 拒绝',
  );
}

/* ====================================================================== */
/* M. hardening-2 P0-1：begin 前 enc stage IV 篡改 → begin 拒绝、不进 committing、零写入 */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-m-');
  const protector = createTestKeyProtector('m');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const txid = 'gp-archive-txn:m';
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'reseed_filtered', old[P1], { removed_provenance_refs: 1 }),
  ]);
  const prepared = Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: txid,
  });
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  // 篡改 P0 enc stage IV（磁盘 stage 无法再用新 DEK 验封）。
  const stagePath = path.join(txnDir, `${P0}.enc.stage`);
  const s = JSON.parse(fs.readFileSync(stagePath, 'utf8'));
  s.iv = Buffer.alloc(12, 7).toString('base64');
  fs.writeFileSync(stagePath, JSON.stringify(s, null, 2));

  const before = snapshot(dir);
  expectThrow(
    () => Store.beginArchiveCommit({ dir, protector, planBody: plan, acceptance: prepared.acceptance, at: AT }),
    null,
    'M begin 前 stage IV 篡改拒绝提交',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'M begin 拒绝零写入');
  check(JSON.parse(fs.readFileSync(path.join(txnDir, 'transaction.json'), 'utf8')).phase === 'prepared', 'M transaction 仍 prepared');
  check(!fs.existsSync(path.join(txnDir, 'transaction.json.erasure.tmp')), 'M 无残留 tmp');
}

/* ====================================================================== */
/* N. hardening-2 P0-3：单笔事务冻结——第二笔 prepare 拒绝；两目录 recover 零修改拒绝 */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-n-');
  const protector = createTestKeyProtector('n');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  // 第一笔 prepare 成功。
  Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-archive-txn:n1',
  });
  // 第二笔 prepare → txn 根非空拒绝。
  expectThrow(
    () => Store.prepareArchiveSettlement({
      dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-archive-txn:n2',
    }),
    'ERR_ERASURE_RECOVERY',
    'N 第二笔 prepare 根非空拒绝',
  );

  // 造第二目录：放入第一笔 transaction.json（其 transaction_id 与新目录 slug 不符）。
  const root = path.join(dir, Store.TXN_ROOT);
  const dir2 = path.join(root, txnSlug('gp-archive-txn:n2'));
  fs.mkdirSync(dir2);
  fs.writeFileSync(
    path.join(dir2, 'transaction.json'),
    fs.readFileSync(path.join(root, txnSlug('gp-archive-txn:n1'), 'transaction.json')),
  );
  const before = snapshot(dir);
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: plan }),
    'ERR_ERASURE_RECOVERY',
    'N 两目录 recover 零修改拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'N recover 拒绝零写入');
}

/* ====================================================================== */
/* O. hardening-2 P0-4：hard_delete + 双 none → prepare 文件端拒绝、零写入 */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-o-');
  const protector = createTestKeyProtector('o');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const before = snapshot(dir);
  const plan = buildPlanBody(
    [planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])],
    { hardDelete: true },
  );
  expectThrow(
    () => Store.prepareArchiveSettlement({
      dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-archive-txn:o',
    }),
    'ERR_ARCHIVE_SETTLEMENT',
    'O hard_delete 双 none prepare 拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'O 零写入');
  check(!fs.existsSync(path.join(dir, Store.TXN_ROOT)), 'O 无 txn 根');
}

/* ====================================================================== */
/* P. hardening-2 P0-1：phase 原子翻转注入 EIO → 不留截断 transaction、原 prepared 完好 */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-p-');
  const protector = createTestKeyProtector('p');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const txid = 'gp-archive-txn:p';
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const prepared = Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: txid,
  });
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  const txnFile = path.join(txnDir, 'transaction.json');
  const preparedBytes = fs.readFileSync(txnFile);

  // 注入：phase 翻转 tmp 打开即 EIO（writeFileAtomicFsync 无法创建 tmp）。
  const origOpen = fs.openSync;
  fs.openSync = function (p) {
    if (typeof p === 'string' && p.endsWith('transaction.json.erasure.tmp')) {
      const e = new Error('injected EIO');
      e.code = 'EIO';
      throw e;
    }
    return origOpen.apply(this, arguments);
  };
  const before = snapshot(dir);
  expectThrow(
    () => Store.beginArchiveCommit({ dir, protector, planBody: plan, acceptance: prepared.acceptance, at: AT }),
    'EIO',
    'P phase 翻转 tmp EIO 传播',
  );
  fs.openSync = origOpen;

  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'P 失败零写入');
  check(fs.readFileSync(txnFile).equals(preparedBytes), 'P 原 transaction prepared 完好无截断');
  check(JSON.parse(preparedBytes.toString('utf8')).phase === 'prepared', 'P transaction 仍 prepared');
  check(!fs.existsSync(txnFile + '.erasure.tmp'), 'P 无残留 tmp');
}

/* ====================================================================== */
/* Q. hardening-3 P0-1：enc stage 未知字段 → strict Schema 拒绝、不进 committing、零写入 */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-q-');
  const protector = createTestKeyProtector('q');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const txid = 'gp-archive-txn:q';
  const plan = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'reseed_filtered', old[P1], { removed_provenance_refs: 1 }),
  ]);
  const prepared = Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: txid,
  });
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  const stagePath = path.join(txnDir, `${P0}.enc.stage`);
  const s = JSON.parse(fs.readFileSync(stagePath, 'utf8'));
  s.probe_unknown_field = 'enc_unknown_field';
  fs.writeFileSync(stagePath, JSON.stringify(s, null, 2));

  const before = snapshot(dir);
  expectThrow(
    () => Store.beginArchiveCommit({ dir, protector, planBody: plan, acceptance: prepared.acceptance, at: AT }),
    null,
    'Q enc stage 未知字段 strict 拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'Q begin 拒绝零写入');
  check(JSON.parse(fs.readFileSync(path.join(txnDir, 'transaction.json'), 'utf8')).phase === 'prepared', 'Q transaction 仍 prepared');
}

/* ====================================================================== */
/* R. hardening-3 P0-2：keys stage 追加换行（语义不变、原始字节漂移）→ 拒绝、零写入 */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-r-');
  const protector = createTestKeyProtector('r');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const txid = 'gp-archive-txn:r';
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const prepared = Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: txid,
  });
  const txnDir = path.join(dir, Store.TXN_ROOT, txnSlug(txid));
  const keysStagePath = path.join(txnDir, 'archive-keys.stage');
  fs.appendFileSync(keysStagePath, '\n'); // 语义对象不变，仅原始字节漂移。

  const before = snapshot(dir);
  expectThrow(
    () => Store.beginArchiveCommit({ dir, protector, planBody: plan, acceptance: prepared.acceptance, at: AT }),
    'ERR_ERASURE_RECOVERY',
    'R keys stage 原始字节漂移拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'R begin 拒绝零写入');
  check(JSON.parse(fs.readFileSync(path.join(txnDir, 'transaction.json'), 'utf8')).phase === 'prepared', 'R transaction 仍 prepared');
}

/* ====================================================================== */
/* S. hardening-4：.discard 完整身份——外来/跨请求/异计划/未提交零修改拒绝，
 *    仅"pointer 已切换、manifest 已落位"的真实清理尾态收敛。               */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-s-');
  const protector = createTestKeyProtector('s');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const root = path.join(dir, Store.TXN_ROOT);
  fs.mkdirSync(root, { recursive: true });

  // S1 外来 discard 含哨兵文件 → 零修改拒绝、哨兵保留。
  const foreign = path.join(root, 'gp-foreign.discard');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'sentinel.txt'), 'x');
  let before = snapshot(dir);
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: plan }),
    'ERR_ERASURE_RECOVERY',
    'S1 外来 discard 哨兵零修改拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'S1 零写入');
  check(fs.existsSync(path.join(foreign, 'sentinel.txt')), 'S1 哨兵仍在');
  fs.rmSync(foreign, { recursive: true, force: true });

  // S2 跨请求 discard（恰含 transaction.json 但 request 不符）→ 零修改拒绝。
  Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-txn-s2',
  });
  const td2 = path.join(root, txnSlug('gp-txn-s2'));
  for (const f of fs.readdirSync(td2)) {
    if (f !== 'transaction.json') fs.unlinkSync(path.join(td2, f));
  }
  const disc2 = path.join(root, txnSlug('gp-txn-s2') + Store.DISCARD_SUFFIX);
  fs.renameSync(td2, disc2);
  const tj2 = JSON.parse(fs.readFileSync(path.join(disc2, 'transaction.json'), 'utf8'));
  tj2.erasure_request_id = uuid();
  fs.writeFileSync(path.join(disc2, 'transaction.json'), JSON.stringify(tj2, null, 2));
  before = snapshot(dir);
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: plan }),
    'ERR_ERASURE_RECOVERY',
    'S2 跨请求 discard 零修改拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'S2 零写入');
  check(fs.existsSync(disc2), 'S2 discard 目录仍在');
  fs.rmSync(disc2, { recursive: true, force: true });

  // S3 同请求、不同 execution commitment 的 discard → 零修改拒绝（旧计划不得被新计划删）。
  Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-txn-s3',
  });
  const td3 = path.join(root, txnSlug('gp-txn-s3'));
  for (const f of fs.readdirSync(td3)) {
    if (f !== 'transaction.json') fs.unlinkSync(path.join(td3, f));
  }
  const disc3 = path.join(root, txnSlug('gp-txn-s3') + Store.DISCARD_SUFFIX);
  fs.renameSync(td3, disc3);
  const tj3 = JSON.parse(fs.readFileSync(path.join(disc3, 'transaction.json'), 'utf8'));
  tj3.execution_plan_commitment = 'b'.repeat(64);
  fs.writeFileSync(path.join(disc3, 'transaction.json'), JSON.stringify(tj3, null, 2));
  before = snapshot(dir);
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: plan }),
    'ERR_ERASURE_RECOVERY',
    'S3 同请求异 commitment discard 零修改拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'S3 零写入');
  check(fs.existsSync(disc3), 'S3 discard 目录仍在');
  fs.rmSync(disc3, { recursive: true, force: true });

  // S4 prepared 事务人工改名 discard（非合法崩溃窗口）→ 零修改拒绝。
  Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-txn-s4',
  });
  const td4 = path.join(root, txnSlug('gp-txn-s4'));
  for (const f of fs.readdirSync(td4)) {
    if (f !== 'transaction.json') fs.unlinkSync(path.join(td4, f));
  }
  const disc4 = path.join(root, txnSlug('gp-txn-s4') + Store.DISCARD_SUFFIX);
  fs.renameSync(td4, disc4); // phase 仍 prepared、无 pointer
  before = snapshot(dir);
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: plan }),
    'ERR_ERASURE_RECOVERY',
    'S4 prepared 改名 discard 零修改拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'S4 零写入');
  check(fs.existsSync(disc4), 'S4 discard 目录仍在');
  fs.rmSync(disc4, { recursive: true, force: true });

  // S5 真实合法尾态：reseed 计划完成 pointer 切换后，txnDir 已改名 discard、
  // transaction.json 尚未删除（cleanupTxn 步骤②后、③前崩溃）→ recover 收敛。
  const plan5 = buildPlanBody([
    planEntry(P0, 'reseed_filtered', old[P0], { removed_event_ids: [EV1_ID] }),
    planEntry(P1, 'reseed_filtered', old[P1], { removed_provenance_refs: 1 }),
  ]);
  const sid5 = uuid();
  const prepared5 = Store.prepareArchiveSettlement({
    dir, protector, planBody: plan5, at: AT, settlementId: sid5, transactionId: 'gp-txn-s5',
  });
  const td5 = path.join(root, txnSlug('gp-txn-s5'));
  Store.beginArchiveCommit({
    dir, protector, planBody: plan5, acceptance: prepared5.acceptance, at: AT,
  });
  // commit-forward 至 pointer 切换：rename enc/keys、落 manifest、写 pointer。
  Efs.renameWithRetry(path.join(td5, `${P0}.enc.stage`), path.join(dir, Store.ENC_FILE[P0]));
  Efs.renameWithRetry(path.join(td5, `${P1}.enc.stage`), path.join(dir, Store.ENC_FILE[P1]));
  Efs.renameWithRetry(path.join(td5, 'archive-keys.stage'), path.join(dir, Legacy.ARCHIVE_KEYS_FILE));
  const sDir = path.join(dir, Store.SETTLEMENTS_DIR);
  fs.mkdirSync(sDir, { recursive: true });
  Efs.renameWithRetry(path.join(td5, 'settlement.stage'), path.join(sDir, `${sid5}.json`));
  const manifest5 = JSON.parse(fs.readFileSync(path.join(sDir, `${sid5}.json`), 'utf8'));
  Efs.writeFileAtomicFsync(
    path.join(dir, Store.POINTER_FILE),
    JSON.stringify(pointerFromManifest(manifest5), null, 2),
  );
  // 模拟 cleanup 改名完成、transaction.json 未删。
  const disc5 = path.join(root, txnSlug('gp-txn-s5') + Store.DISCARD_SUFFIX);
  fs.renameSync(td5, disc5);
  const res5 = Store.recoverArchiveSettlements({ dir, protector, planBody: plan5 });
  check(!fs.existsSync(disc5), 'S5 合法非空 discard 收敛');
  check(res5.discarded.includes(txnSlug('gp-txn-s5') + Store.DISCARD_SUFFIX), 'S5 discarded 登记');
  // 仅清理 discard：pointer 与 manifest 保留。
  check(fs.existsSync(path.join(dir, Store.POINTER_FILE)), 'S5 pointer 保留');
  check(fs.existsSync(path.join(sDir, `${sid5}.json`)), 'S5 manifest 保留');
}

/* ====================================================================== */
/* T. hardening-5 P0-1：discard-only 路径拒绝伪 PlanBody（入口权威验证）   */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-t-');
  const protector = createTestKeyProtector('t');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const root = path.join(dir, Store.TXN_ROOT);
  fs.mkdirSync(root, { recursive: true });

  // 放一个非空 discard（prepared，本会被尝试处理）。
  Store.prepareArchiveSettlement({
    dir, protector, planBody: plan, at: AT, settlementId: uuid(), transactionId: 'gp-txn-t',
  });
  const td = path.join(root, txnSlug('gp-txn-t'));
  for (const f of fs.readdirSync(td)) {
    if (f !== 'transaction.json') fs.unlinkSync(path.join(td, f));
  }
  const disc = path.join(root, txnSlug('gp-txn-t') + Store.DISCARD_SUFFIX);
  fs.renameSync(td, disc);

  // T1 仅含三个从 transaction 抄出的字符串字段的伪 PlanBody → 入口即拒。
  const realTxn = JSON.parse(fs.readFileSync(path.join(disc, 'transaction.json'), 'utf8'));
  const forged = {
    erasure_request_id: realTxn.erasure_request_id,
    erasure_credential_id: realTxn.erasure_credential_id,
    execution_plan_commitment: realTxn.execution_plan_commitment,
  };
  const before = snapshot(dir);
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: forged }),
    null,
    'T1 伪 PlanBody（仅3字段）入口拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'T1 零写入');
  check(fs.existsSync(path.join(disc, 'transaction.json')), 'T1 discard 未被删除');

  // T2 结构完整但冻结字段被改写（execution_version 改值、承诺未同步）：
  // Schema 自身的承诺 refine 即 fail-closed（ZodError，不要求稳定码）。
  const tampered = JSON.parse(JSON.stringify(plan));
  tampered.execution_version = (tampered.execution_version || 0) + 2;
  const before2 = snapshot(dir);
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: tampered }),
    null,
    'T2 完整但改写的 PlanBody 被拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before2), 'T2 零写入');
  check(fs.existsSync(path.join(disc, 'transaction.json')), 'T2 discard 未被删除');

  // 权威 PlanBody 下 recover 不再被伪体阻塞（prepared discard 按 S4 语义拒绝，
  // 但抛错来自状态门而非入口验证；这里仅确认入口验证通过、不伪造成功）。
  fs.rmSync(disc, { recursive: true, force: true });
  const res = Store.recoverArchiveSettlements({ dir, protector, planBody: plan });
  check(Array.isArray(res.discarded), 'T 权威 PlanBody 入口验证通过');
}

/* ====================================================================== */
/* U. hardening-5 P0-2：containment——junction 越界零修改，外部哨兵保留     */
/* ====================================================================== */

{
  const dir = mkTmp('gp-d3b332-u-');
  const protector = createTestKeyProtector('u');
  seedV1Archive(dir, protector, ACTIVATION_ID, INLINE_ORIGINAL, PROVENANCE_ORIGINAL);
  const old = oldFormalInfo(dir);
  const plan = buildPlanBody([planEntry(P0, 'none', old[P0]), planEntry(P1, 'none', old[P1])]);
  const root = path.join(dir, Store.TXN_ROOT);
  fs.mkdirSync(root, { recursive: true });

  // 外部目录（固定根之外）放一个伪装 discard 与哨兵。
  const external = mkTmp('gp-d3b332-ext-');
  const extDiscard = path.join(external, 'gp-junction.discard');
  fs.mkdirSync(extDiscard);
  fs.writeFileSync(path.join(extDiscard, 'transaction.json'), JSON.stringify({ x: 1 }));
  const externalTxn = path.join(extDiscard, 'transaction.json');

  // root 下建立指向外部 discard 的 junction（同名）。
  const link = path.join(root, 'gp-junction.discard');
  fs.symlinkSync(extDiscard, link, 'junction');
  check(fs.lstatSync(link).isSymbolicLink(), 'U junction 已建立');

  const before = snapshot(dir);
  expectThrow(
    () => Store.recoverArchiveSettlements({ dir, protector, planBody: plan }),
    'ERR_ERASURE_RECOVERY',
    'U junction 越界零修改拒绝',
  );
  check(JSON.stringify(snapshot(dir)) === JSON.stringify(before), 'U 零写入');
  check(fs.existsSync(externalTxn), 'U 外部 transaction.json 保留（未越界删除）');
  check(fs.lstatSync(link).isSymbolicLink(), 'U junction 链接保留');

  // 人工清理：先删 junction 链接（unlink 只移除 reparse 点，不触外部目标）。
  fs.unlinkSync(link);
  check(fs.existsSync(externalTxn), 'U 删 junction 后外部目标仍在');
  fs.rmSync(external, { recursive: true, force: true });
}

console.log(`\nverify-m3-d3b-3-3-2: ALL PASS (${pass} assertions)\n`);
