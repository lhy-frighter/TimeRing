'use strict';
/**
 * M3·D3b-2 步骤 3 验收：CJS PlanBody 双槽密封 / 最小 journal 严格读写 / 草稿严格读写双模式
 * （设计 v0.2.2 §2.1–§2.7、§3.2、§4.1.2/4.1.3、§8 验收 #5/#6/#16/#26/#28/#29）。
 *
 * 全部在隔离 tmp 目录运行，node 侧直调 bundle/erasure CJS，不触网、不起 Electron、
 * 不触碰生产自用库；步骤 3 只建存储原语，不建 maintenance/bootstrap/coordinator，
 * 不新增 IPC/UI/preload，hardDelete 保持 BLOCKED。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const PBS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'plan-body-store.cjs'));
const JS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-journal-store.cjs'));
const DR = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-drafts.cjs'));
const EFS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-fs.cjs'));

const FIXED_NOW = '2026-09-22T08:00:00.000Z';
const LATER = '2026-09-22T08:05:00.000Z';
const H64 = 'a'.repeat(64);
const RID = '77777777-7777-4777-8777-777777777777';
const SECRET_SENTINEL = '用户私人原话哨兵句-step3-不得落明文';
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass++;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function expectThrow(fn, code) {
  try {
    fn();
  } catch (e) {
    if (code && e.code !== code) {
      throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    }
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b2-step3-'));
const sha64 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function snapshotDir(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) continue;
    out[name] = sha64(fs.readFileSync(p));
  }
  return out;
}
function assertDirUnchanged(dir, before, label) {
  const after = snapshotDir(dir);
  ok(label + '（目录逐文件 SHA 不变）', JSON.stringify(after) === JSON.stringify(before),
    'before=' + JSON.stringify(before) + ' after=' + JSON.stringify(after));
}
function writeRaw(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

/** 构造通过 kernel 严格 Schema 的最小合法 PlanBody（步骤 3 verify 专用，协调器在步骤 6 真正生产） */
const EXECUTION_PLAN_KEYS = [
  'erasure_request_id', 'execution_version', 'scope_descriptor', 'cutoff', 'coverage',
  'target_groups', 'candidate_backup_ids', 'archive_purposes', 'quarantine_locators',
  'governance_self_cleanup_event_ids', 'preallocated_events', 'drafts_plan',
  'unmapped_keys_policy', 'redaction_batch_size', 'redaction_batch_ids',
  'redaction_batch_changed_counts', 'redaction_changed_event_ids', 'redaction_target_dispositions',
  'business_plan_commitment',
];
function makePlanBody(overrides) {
  const basePlan = {
    erasure_request_id: RID,
    execution_version: 1,
    scope_descriptor: { scope_kind: 'single_object', subject_ref: 'growth_object:' + U(101) },
    cutoff: { event_seq: 5, generation: 5 },
    coverage: {
      target_kinds: ['action'],
      expanded_target_kinds: [],
      coverage_matrix_version: 'm-v1',
      target_policy_version: 'p-v1',
      hard_delete: false,
    },
    target_groups: [
      {
        group: 'authoritative_business_content', kinds: ['growth_object', 'content_body'], object_ids: [],
        expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
        unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      },
      {
        group: 'event_content', kinds: ['event_content_bodies', 'event_derived_payloads'], object_ids: [],
        expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
        unlink_instructions: [], proposal_ids: [], reminder_keys: [],
      },
    ],
    candidate_backup_ids: [],
    archive_purposes: [],
    quarantine_locators: [],
    governance_self_cleanup_event_ids: [],
    preallocated_events: {
      existing_request_governance_event_ids: [],
      request_processing_event_id: U(1),
      request_completed_event_id: U(2),
      request_failed_event_id: U(3),
      abort_recorded_event_id: U(4),
      abort_withdrawn_event_id: U(5),
      business_audit_event_id: U(6),
      redaction_audit_event_ids: [],
    },
    drafts_plan: null,
    unmapped_keys_policy: 'blocking',
    redaction_batch_size: 200,
    redaction_batch_ids: [],
    redaction_batch_changed_counts: [],
    redaction_changed_event_ids: [],
    redaction_target_dispositions: [],
    business_plan_commitment: H64,
  };
  const merged = Object.assign({}, basePlan, overrides || {});
  const plan = {};
  for (const k of EXECUTION_PLAN_KEYS) plan[k] = merged[k];
  const executionCommitment = B.computeErasurePlanExecutionCommitment(plan);
  const body = {
    ...plan,
    schema: 'gp-erasure-plan-v1',
    execution_plan_commitment: executionCommitment,
    expected_head: { generation: 5, next_event_seq: 5 },
    stage_bitmap: B.createInitialStageBitmap(),
    stage_results: B.createInitialStageResults(FIXED_NOW),
    hmac: { key_id: null, alg: null },
    created_at: FIXED_NOW,
    updated_at: FIXED_NOW,
  };
  // 运行时字段覆盖（updated_at 等）在承诺计算之后应用；执行计划字段覆盖会自动重算承诺
  const planKeySet = new Set(EXECUTION_PLAN_KEYS);
  for (const k of Object.keys(overrides || {})) {
    if (!planKeySet.has(k)) body[k] = overrides[k];
  }
  return body;
}

function freshStore() {
  const dir = mkTmp();
  const protector = KP.createTestKeyProtector('step3-seed');
  const store = PBS.createPlanBodyStore(dir, protector);
  return { dir, protector, store };
}

/** 完整 prepare 三件套（槽 a + keys + prepared journal），返回上下文 */
function prepareSlotA(overrides) {
  const ctx = freshStore();
  const body = makePlanBody(overrides);
  const dek = ctx.store.generateDek();
  const keyId = crypto.randomUUID();
  const sealed = ctx.store.sealToSlot({
    slot: 'a', body, dek, keyId, requestId: RID, executionVersion: 1,
  });
  ctx.store.registerKeyEntry({ requestId: RID, dek, createdAt: FIXED_NOW, keyId });
  JS.createPreparedJournal(ctx.dir, {
    requestId: RID, commitment: sealed.commitment, baseline: 1,
    createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  });
  return { ...ctx, body, dek, keyId, sealed };
}

/* ============================ A. PlanBody 双槽与 keys ============================ */

function sectionA() {
  // A1 密封→登记→journal→解封 round-trip
  const ctx = prepareSlotA();
  const journal = JS.readErasureJournal(ctx.dir);
  ok('A1 journal prepared 命名槽 a', journal.ok && journal.data.plan_body_ref === PBS.SLOT_A
    && journal.data.plan_body_commitment === ctx.sealed.commitment);
  const opened = ctx.store.openSlot({
    slot: 'a', requestId: RID, executionVersion: 1, commitment: ctx.sealed.commitment,
  });
  ok('A1 解封 PlanBody 与原文逐字段一致',
    JSON.stringify(opened.body) === JSON.stringify(ctx.body));
  ok('A1 openSlot 返回同一 DEK（重密封复用）', opened.dek.equals(ctx.dek) && opened.keyId === ctx.keyId);

  // A2 错 requestId：keys 中无 entry
  const dirSnap = snapshotDir(ctx.dir);
  expectThrow(() => ctx.store.openSlot({
    slot: 'a', requestId: U(999), executionVersion: 1, commitment: ctx.sealed.commitment,
  }), 'ERR_ERASURE_DEK_MISSING');
  assertDirUnchanged(ctx.dir, dirSnap, 'A2 错 requestId 零写入');

  // A3 错 execution_version：AAD 不符，GCM 解密失败
  expectThrow(() => ctx.store.openSlot({
    slot: 'a', requestId: RID, executionVersion: 2, commitment: ctx.sealed.commitment,
  }), 'ERR_ERASURE_PLAN_DECRYPT_FAILED');
  assertDirUnchanged(ctx.dir, snapshotDir(ctx.dir), 'A3 错版本零写入');

  // A4 密文单字节篡改：journal 承诺先拦截
  const slotFile = path.join(ctx.dir, PBS.SLOT_A);
  const validBytes = fs.readFileSync(slotFile);
  const tampered = Buffer.from(validBytes);
  tampered[tampered.length - 3] ^= 0x01;
  fs.writeFileSync(slotFile, tampered);
  expectThrow(() => ctx.store.openSlot({
    slot: 'a', requestId: RID, executionVersion: 1, commitment: ctx.sealed.commitment,
  }), 'ERR_ERASURE_PLAN_SLOT_MISMATCH');
  // 即使调用方传入重算承诺，GCM 也必须失败（不能绕过承诺外的解密）：
  // 恢复原文件后篡改 ct base64 中部字符，保持信封 JSON 形状合法，失败必须落在 GCM 验签
  fs.writeFileSync(slotFile, validBytes);
  const envTampered = JSON.parse(validBytes.toString('utf8'));
  const ct = envTampered.ct;
  const mid = Math.floor(ct.length / 2);
  envTampered.ct = ct.slice(0, mid) + (ct[mid] === 'A' ? 'B' : 'A') + ct.slice(mid + 1);
  const tampered2 = Buffer.from(JSON.stringify(envTampered, null, 2), 'utf8');
  fs.writeFileSync(slotFile, tampered2);
  expectThrow(() => ctx.store.openSlot({
    slot: 'a', requestId: RID, executionVersion: 1, commitment: sha64(tampered2),
  }), 'ERR_ERASURE_PLAN_DECRYPT_FAILED');

  // A5 keys 严格信封负向矩阵（openSlot 路径）
  const keysBad = [
    { version: 2, data: { keys: [] } },
    { version: 1, data: { keys: [], extra: 1 } },
    { version: 1, data: {} },
    'not-json-envelope',
    { version: 1, data: { keys: [{ key_id: U(1), erasure_request_id: RID, alg: 'x', wrapped_dek: 'd', created_at: FIXED_NOW, extra: 1 }] } },
    { version: 1, data: { keys: [{ key_id: 'not-uuid', erasure_request_id: RID, alg: 'x', wrapped_dek: 'd', created_at: FIXED_NOW }] } },
  ];
  for (const [i, bad] of keysBad.entries()) {
    const c2 = prepareSlotA();
    writeRaw(c2.dir, PBS.KEYS_FILE, bad);
    const snap = snapshotDir(c2.dir);
    expectThrow(() => c2.store.openSlot({
      slot: 'a', requestId: RID, executionVersion: 1, commitment: c2.sealed.commitment,
    }), 'ERR_ERASURE_KEYS_MALFORMED');
    assertDirUnchanged(c2.dir, snap, 'A5 keys 坏形状[' + i + '] 不触发任何写');
  }

  // A6 已有 entry 时再次登记 → RESIDUE 拒绝
  const c3 = prepareSlotA();
  const snap3 = snapshotDir(c3.dir);
  expectThrow(() => c3.store.registerKeyEntry({
    requestId: crypto.randomUUID(), dek: c3.store.generateDek(), createdAt: FIXED_NOW,
  }), 'ERR_ERASURE_KEYS_RESIDUE');
  assertDirUnchanged(c3.dir, snap3, 'A6 重复登记 DEK 零写入');

  // A7 密文信封严格形状（纯函数级负向矩阵）
  const envBad = [
    { alg: 'other', key_id: U(1), iv: 'AA==', tag: 'AA==', ct: 'AA==' },
    { alg: PBS.PLAN_ENVELOPE_ALG, key_id: 'nope', iv: 'AA==', tag: 'AA==', ct: 'AA==' },
    { alg: PBS.PLAN_ENVELOPE_ALG, key_id: U(1), iv: '***', tag: 'AA==', ct: 'AA==' },
    { alg: PBS.PLAN_ENVELOPE_ALG, key_id: U(1), iv: 'AA==', tag: 'AA==', ct: 'AA==', x: 1 },
    { alg: PBS.PLAN_ENVELOPE_ALG, key_id: U(1), iv: 'AA==', tag: 'AA==' },
  ];
  for (const [i, env] of envBad.entries()) {
    ok('A7 密文信封[' + i + '] 被严格拒绝', PBS.validatePlanEnvelope(env) !== null);
  }
  ok('A7 keys 信封未知外层键被拒',
    PBS.validateKeysEnvelope({ version: 1, data: { keys: [] }, x: 1 }) !== null);

  // A8 吊销后密文不可解；唯一 entry 吊销后 keys 文件删除
  const c4 = prepareSlotA();
  const rev = c4.store.revokeKeyEntry(RID);
  ok('A8 吊销返回 revoked 且空 keys 文件被删',
    rev.revoked === true && rev.keys_file_deleted === true && !fs.existsSync(path.join(c4.dir, PBS.KEYS_FILE)));
  expectThrow(() => c4.store.openSlot({
    slot: 'a', requestId: RID, executionVersion: 1, commitment: c4.sealed.commitment,
  }), 'ERR_ERASURE_DEK_MISSING');
  ok('A8 重复吊销幂等 false', c4.store.revokeKeyEntry(RID).revoked === false);

  // A9 重密封必须切槽：a→b 同 DEK 新 IV，新承诺；GC 旧槽；禁止原地
  const c5 = prepareSlotA();
  const body2 = makePlanBody({ updated_at: LATER });
  const sealedB = c5.store.reseal({
    fromSlot: 'a', toSlot: 'b', body: body2, dek: c5.dek, keyId: c5.keyId,
    requestId: RID, executionVersion: 1,
  });
  ok('A9 重密封落到槽 b 且承诺变化',
    sealedB.ref === PBS.SLOT_B && sealedB.commitment !== c5.sealed.commitment);
  const openedB = c5.store.openSlot({
    slot: 'b', requestId: RID, executionVersion: 1, commitment: sealedB.commitment,
  });
  ok('A9 槽 b 解封得到更新后的 body', openedB.body.updated_at === LATER);
  expectThrow(() => c5.store.reseal({
    fromSlot: 'a', toSlot: 'a', body: body2, dek: c5.dek, keyId: c5.keyId,
    requestId: RID, executionVersion: 1,
  }), 'ERR_ERASURE_SLOT_IN_PLACE');
  const gc = c5.store.collectInactiveSlot('b');
  ok('A9 GC 删除未命名旧槽 a', gc.removed === true && gc.slot === 'a'
    && !fs.existsSync(path.join(c5.dir, PBS.SLOT_A)));
  ok('A9 GC 幂等', c5.store.collectInactiveSlot('b').removed === false);

  // A10 清点
  const c6 = prepareSlotA();
  const art = c6.store.listArtifacts();
  ok('A10 listArtifacts 正确（a+keys，无 b）',
    art.slot_a === true && art.slot_b === false && art.keys === true);

  // A11 命名槽缺失
  const c7 = freshStore();
  expectThrow(() => c7.store.openSlot({
    slot: 'a', requestId: RID, executionVersion: 1, commitment: H64,
  }), 'ERR_ERASURE_PLAN_SLOT_MISSING');

  // A12 冻结字段被改写（即使同步改其他派生值）→ execution 承诺重算不符
  const c8 = freshStore();
  const mutated = makePlanBody();
  mutated.cutoff = { event_seq: 999, generation: 999 };
  const snap8 = snapshotDir(c8.dir);
  expectThrow(() => c8.store.sealToSlot({
    slot: 'a', body: mutated, dek: c8.store.generateDek(), keyId: crypto.randomUUID(),
    requestId: RID, executionVersion: 1,
  }), 'ERR_ERASURE_PLAN_CONFLICT');
  assertDirUnchanged(c8.dir, snap8, 'A12 冻结字段变异零写入');

  // A13 明文哨兵：槽密文与 keys 中都不得出现 PlanBody 明文片段
  const c9 = prepareSlotA({
    scope_descriptor: { scope_kind: 'single_object', subject_ref: SECRET_SENTINEL },
  });
  const slotBytes = fs.readFileSync(path.join(c9.dir, PBS.SLOT_A), 'utf8');
  const keysBytes = fs.readFileSync(path.join(c9.dir, PBS.KEYS_FILE), 'utf8');
  ok('A13 密文槽不含明文哨兵', !slotBytes.includes(SECRET_SENTINEL));
  ok('A13 keys 不含明文哨兵', !keysBytes.includes(SECRET_SENTINEL));
}

/* ============================== B. journal 严格读写 ============================== */

function sectionB() {
  // B1 首次 prepared 落位
  const ctx = prepareSlotA();
  const ev = JS.readErasureJournal(ctx.dir);
  ok('B1 prepared journal 六字段严格', ev.ok && ev.phase === 'prepared'
    && ev.erasure_request_id === RID
    && ev.data.created_at === FIXED_NOW && ev.data.updated_at === FIXED_NOW
    && ev.data.plan_body_ref === PBS.SLOT_A);

  // B2 已存在再 create → RESIDUE；损坏文件 → JOURNAL_UNREADABLE
  const snap = snapshotDir(ctx.dir);
  expectThrow(() => JS.createPreparedJournal(ctx.dir, {
    requestId: RID, commitment: H64, baseline: 1,
    createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  }), 'ERR_ERASURE_JOURNAL_RESIDUE');
  assertDirUnchanged(ctx.dir, snap, 'B2 重复 create 零写入');
  const c2b = mkTmp();
  writeRaw(c2b, JS.JOURNAL_FILE, { version: 1, data: { broken: true } });
  expectThrow(() => JS.createPreparedJournal(c2b, {
    requestId: RID, commitment: H64, baseline: 1,
    createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  }), 'JOURNAL_UNREADABLE');

  // B3 坏 journal 原文矩阵：read 返回 JOURNAL_UNREADABLE，CAS 拒绝且文件逐字节不变
  const badJournals = [
    { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW },
    { version: 9, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
    { version: 1, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW }, x: 1 },
    { version: 1, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW, x: 1 } },
    { version: 1, data: { phase: 'nope', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
    { version: 1, data: { phase: 'prepared', erasure_request_id: '', plan_body_ref: PBS.SLOT_A, plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
    { version: 1, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
    { version: 1, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: '../erasure-plan-a.enc', plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
    { version: 1, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: 'erasure-plan-c.enc', plan_body_commitment: H64, created_at: FIXED_NOW, updated_at: FIXED_NOW } },
    { version: 1, data: { phase: 'prepared', erasure_request_id: RID, plan_body_ref: PBS.SLOT_A, plan_body_commitment: 'xyz', created_at: FIXED_NOW, updated_at: FIXED_NOW } },
  ];
  for (const [i, bad] of badJournals.entries()) {
    const dir = mkTmp();
    writeRaw(dir, JS.JOURNAL_FILE, bad);
    const before = snapshotDir(dir);
    const read = JS.readErasureJournal(dir);
    ok('B3 坏 journal[' + i + '] 解析为 JOURNAL_UNREADABLE', read.ok === false && read.reason === 'JOURNAL_UNREADABLE');
    expectThrow(() => JS.rewriteJournalCAS(dir, {
      expected: { phase: 'prepared', plan_body_commitment: H64 },
      patch: { phase: 'committing', updated_at: LATER },
    }), 'JOURNAL_UNREADABLE');
    assertDirUnchanged(dir, before, 'B3 坏 journal[' + i + '] CAS 零写入');
  }
  // 截断 JSON 同样 JOURNAL_UNREADABLE
  const dirTrunc = mkTmp();
  fs.writeFileSync(path.join(dirTrunc, JS.JOURNAL_FILE), '{"version":1,"data":{');
  ok('B3 截断 JSON → JOURNAL_UNREADABLE',
    JS.readErasureJournal(dirTrunc).ok === false);

  // B4 phase 翻转 CAS：成功路径 + 旧承诺/旧 updated_at 不匹配零写入
  const c4 = prepareSlotA();
  const flip = JS.rewriteJournalCAS(c4.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c4.sealed.commitment },
    patch: { phase: 'committing', updated_at: LATER },
  });
  ok('B4 prepared→committing，ref/commitment 不变',
    flip.ok && flip.data.phase === 'committing'
    && flip.data.plan_body_ref === PBS.SLOT_A
    && flip.data.plan_body_commitment === c4.sealed.commitment
    && flip.data.created_at === FIXED_NOW && flip.data.updated_at === LATER);
  const snap4 = snapshotDir(c4.dir);
  expectThrow(() => JS.rewriteJournalCAS(c4.dir, {
    expected: { phase: 'committing', plan_body_commitment: 'b'.repeat(64) },
    patch: { phase: 'committed', updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_CAS');
  assertDirUnchanged(c4.dir, snap4, 'B4 旧承诺不符零写入');
  expectThrow(() => JS.rewriteJournalCAS(c4.dir, {
    expected: { phase: 'committing', plan_body_commitment: c4.sealed.commitment, updated_at: FIXED_NOW },
    patch: { phase: 'committed', updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_CAS');
  assertDirUnchanged(c4.dir, snapshotDir(c4.dir), 'B4 旧 updated_at 不符零写入');

  // B5 命名槽切换 CAS：成对、换槽、承诺变化
  const c5 = prepareSlotA();
  const C2 = 'c'.repeat(64);
  const snap5 = snapshotDir(c5.dir);
  expectThrow(() => JS.rewriteJournalCAS(c5.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c5.sealed.commitment },
    patch: { plan_body_ref: PBS.SLOT_B, updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_INVALID');
  expectThrow(() => JS.rewriteJournalCAS(c5.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c5.sealed.commitment },
    patch: { plan_body_commitment: C2, updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_INVALID');
  expectThrow(() => JS.rewriteJournalCAS(c5.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c5.sealed.commitment },
    patch: { plan_body_ref: PBS.SLOT_A, plan_body_commitment: C2, updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_INVALID');
  expectThrow(() => JS.rewriteJournalCAS(c5.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c5.sealed.commitment },
    patch: { plan_body_ref: PBS.SLOT_B, plan_body_commitment: c5.sealed.commitment, updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_INVALID');
  assertDirUnchanged(c5.dir, snap5, 'B5 非法槽切换零写入');
  const switched = JS.rewriteJournalCAS(c5.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c5.sealed.commitment },
    patch: { plan_body_ref: PBS.SLOT_B, plan_body_commitment: C2, updated_at: LATER },
  });
  ok('B5 合法切换后命名槽 b、phase 不变',
    switched.data.phase === 'prepared' && switched.data.plan_body_ref === PBS.SLOT_B
    && switched.data.plan_body_commitment === C2);

  // B6 非法 phase 跳转 / phase+槽同提交
  const c6 = prepareSlotA();
  const snap6 = snapshotDir(c6.dir);
  expectThrow(() => JS.rewriteJournalCAS(c6.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c6.sealed.commitment },
    patch: { phase: 'committed', updated_at: LATER },
  }), 'ERR_ERASURE_PHASE');
  expectThrow(() => JS.rewriteJournalCAS(c6.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c6.sealed.commitment },
    patch: { phase: 'committing', plan_body_ref: PBS.SLOT_B, plan_body_commitment: C2, updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_INVALID');
  assertDirUnchanged(c6.dir, snap6, 'B6 非法跳转零写入');
  // committed 后不可再翻转
  JS.rewriteJournalCAS(c6.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c6.sealed.commitment },
    patch: { phase: 'committing', updated_at: LATER },
  });
  JS.rewriteJournalCAS(c6.dir, {
    expected: { phase: 'committing', plan_body_commitment: c6.sealed.commitment },
    patch: { phase: 'committed', updated_at: LATER },
  });
  expectThrow(() => JS.rewriteJournalCAS(c6.dir, {
    expected: { phase: 'committed', plan_body_commitment: c6.sealed.commitment },
    patch: { phase: 'committing', updated_at: LATER },
  }), 'ERR_ERASURE_PHASE');

  // B7 无变化改写拒绝
  const c7 = prepareSlotA();
  expectThrow(() => JS.rewriteJournalCAS(c7.dir, {
    expected: { phase: 'prepared', plan_body_commitment: c7.sealed.commitment },
    patch: { updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_INVALID');

  // B8 删除幂等；B9 CAS 无 journal 报错
  const c8 = prepareSlotA();
  ok('B8 首次删除 journal true', JS.removeErasureJournal(c8.dir) === true);
  ok('B8 二次删除 false', JS.removeErasureJournal(c8.dir) === false);
  ok('B8 删除后 read 为 null', JS.readErasureJournal(c8.dir) === null);
  const c9 = mkTmp();
  expectThrow(() => JS.rewriteJournalCAS(c9, {
    expected: { phase: 'prepared', plan_body_commitment: H64 },
    patch: { phase: 'committing', updated_at: LATER },
  }), 'ERR_ERASURE_JOURNAL_MISSING');
}

/* ============================ C. growth-drafts 严格读写 ============================ */

function draftItem(id, over) {
  return Object.assign({
    draft_id: id,
    title: '草稿-' + id,
    due_date: null,
    status: 'draft',
    submission_idempotency_key: null,
    submission_fingerprint: null,
    supersedes_submission_key: null,
    source_action_ref: null, // P7 复验 R4：来源依赖随草稿身份保留（新档字段）
    created_at: FIXED_NOW,
    updated_at: FIXED_NOW,
    expires_at: null,
  }, over || {});
}

function sectionC() {
  // C1 不存在→present:false；写后严格读
  const dir = mkTmp();
  ok('C1 空目录读取 present=false', DR.readDraftsStrict(dir).present === false);
  const d1 = draftItem(U(1)), d2 = draftItem(U(2));
  DR.rewriteDraftsStrict(dir, [d1, d2]);
  const read = DR.readDraftsStrict(dir);
  ok('C1 严格写后读回两条', read.present === true && read.drafts.length === 2);

  // C2 损坏矩阵 fail-closed 且不重写
  const badFiles = [
    'not json{',
    '{"a":1}',
    '[1]',
    '[null]',
    [{}],
    [{ draft_id: 'not-uuid' }],
    [{ ...draftItem(U(1)), title: 1 }],
    [{ ...draftItem(U(1)), extra: 1 }],
    [{ ...draftItem(U(1)), created_at: 'not-time' }],
    [draftItem(U(1)), draftItem(U(1))],
  ];
  for (const [i, bad] of badFiles.entries()) {
    const d = mkTmp();
    fs.writeFileSync(path.join(d, DR.DRAFTS_FILE), typeof bad === 'string' ? bad : JSON.stringify(bad));
    const before = snapshotDir(d);
    expectThrow(() => DR.readDraftsStrict(d), 'ERR_STORAGE_CORRUPT');
    assertDirUnchanged(d, before, 'C2 损坏草稿[' + i + '] 读取零副作用');
  }

  // C3 TTL 只读排除：过期草稿不进 live_ids，但文件原样保留
  const d3 = mkTmp();
  const expired = draftItem(U(3), { expires_at: '2020-01-01T00:00:00.000Z' });
  const live = draftItem(U(4), { expires_at: '2099-01-01T00:00:00.000Z' });
  DR.rewriteDraftsStrict(d3, [expired, live]);
  const snap = DR.snapshotDraftIds(d3, new Date('2026-09-22T08:00:00.000Z'));
  ok('C3 过期草稿只读排除', snap.file_present === true
    && snap.live_ids.length === 1 && snap.live_ids[0] === U(4) && snap.expired_count === 1);
  ok('C3 TTL 不触发重写（仍两条）', DR.readDraftsStrict(d3).drafts.length === 2);

  // C4 subset 双轨迹：首次删除 + 重放 absent
  const d4 = mkTmp();
  DR.rewriteDraftsStrict(d4, [draftItem(U(1)), draftItem(U(2)), draftItem(U(3)), draftItem(U(4))]);
  const r1 = DR.applySubsetFilter(d4, [U(1), U(2)]);
  ok('C4 首次 deleted=2', r1.deleted_ids.length === 2 && r1.already_absent_ids.length === 0
    && r1.deleted_ids.join(',') === [U(1), U(2)].join(','));
  ok('C4 删除后剩两条', DR.readDraftsStrict(d4).drafts.map((x) => x.draft_id).sort().join(',')
    === [U(3), U(4)].sort().join(','));
  const r2 = DR.applySubsetFilter(d4, [U(1), U(2), U(9)]);
  ok('C4 重放 deleted=0、absent=3（含本来就不存在的）',
    r2.deleted_ids.length === 0 && r2.already_absent_ids.length === 3);

  // C5 subset planned 非空 + 文件缺失 → drift；空 planned + 缺失合法
  const d5 = mkTmp();
  expectThrow(() => DR.applySubsetFilter(d5, [U(1)]), 'ERR_ERASURE_DRAFTS_DRIFT');
  const r5 = DR.applySubsetFilter(d5, []);
  ok('C5 空 planned + 文件缺失合法', r5.file_present === false);

  // C6 global 删除幂等
  const d6 = mkTmp();
  DR.rewriteDraftsStrict(d6, [draftItem(U(1))]);
  const g1 = DR.applyGlobalFileDelete(d6);
  ok('C6 global 首次删除', g1.deleted === true && g1.file_present_before === true
    && !fs.existsSync(path.join(d6, DR.DRAFTS_FILE)));
  const g2 = DR.applyGlobalFileDelete(d6);
  ok('C6 global 重放幂等成功', g2.deleted === false && g2.file_present_before === false);

  // C7 严格写拒绝坏列表（零写入）
  const d7 = mkTmp();
  const snap7 = snapshotDir(d7);
  expectThrow(() => DR.rewriteDraftsStrict(d7, [{}]), 'ERR_STORAGE_CORRUPT');
  assertDirUnchanged(d7, snap7, 'C7 坏列表不写盘');

  // C8 planned 非 UUID 拒绝
  const d8 = mkTmp();
  expectThrow(() => DR.applySubsetFilter(d8, ['nope']), 'ERR_ERASURE_DRAFTS_PLAN_INVALID');
}

/* ====================== E. hardening：槽残留 / keys 单 entry / fsync / 时间 ====================== */

function keysEntry(over) {
  return Object.assign({
    key_id: U(1),
    erasure_request_id: RID,
    alg: 'test-memory-kek-aes-256-gcm-not-for-production',
    wrapped_dek: Buffer.from('wrapped-dek-bytes').toString('base64'),
    created_at: FIXED_NOW,
  }, over || {});
}

function sectionE() {
  // E1 journal 已命名 A 后再次密封 A → 槽残留拒绝，槽/keys/journal SHA 全不变
  const e1 = prepareSlotA();
  const snapE1 = snapshotDir(e1.dir);
  expectThrow(() => e1.store.sealToSlot({
    slot: 'a', body: e1.body, dek: e1.dek, keyId: e1.keyId,
    requestId: RID, executionVersion: 1,
  }), 'ERR_ERASURE_PLAN_SLOT_RESIDUE');
  assertDirUnchanged(e1.dir, snapE1, 'E1 重复密封活动槽 A 零写入');

  // E2 非活动槽 B 存在残留时 reseal 到 B → 拒绝且不得覆盖残留
  const e2 = prepareSlotA();
  const residueB = Buffer.from('orphan-slot-b-residue');
  fs.writeFileSync(path.join(e2.dir, PBS.SLOT_B), residueB);
  const snapE2 = snapshotDir(e2.dir);
  const bodyLater = makePlanBody({ updated_at: LATER });
  expectThrow(() => e2.store.reseal({
    fromSlot: 'a', toSlot: 'b', body: bodyLater, dek: e2.dek, keyId: e2.keyId,
    requestId: RID, executionVersion: 1,
  }), 'ERR_ERASURE_PLAN_SLOT_RESIDUE');
  assertDirUnchanged(e2.dir, snapE2, 'E2 reseal 到残留槽 B 零写入');
  ok('E2 槽 B 残留字节原样保留',
    fs.readFileSync(path.join(e2.dir, PBS.SLOT_B)).equals(residueB));

  // E3 空 keys 信封文件存在时登记 → 拒绝且原文件逐字节不变
  const e3 = freshStore();
  const emptyKeys = { version: 1, data: { keys: [] } };
  writeRaw(e3.dir, PBS.KEYS_FILE, emptyKeys);
  const emptyKeysBytes = fs.readFileSync(path.join(e3.dir, PBS.KEYS_FILE));
  const snapE3 = snapshotDir(e3.dir);
  expectThrow(() => e3.store.registerKeyEntry({
    requestId: RID, dek: e3.store.generateDek(), createdAt: FIXED_NOW,
  }), 'ERR_ERASURE_KEYS_RESIDUE');
  assertDirUnchanged(e3.dir, snapE3, 'E3 空 keys 信封登记零写入');
  ok('E3 空 keys 文件逐字节不变',
    fs.readFileSync(path.join(e3.dir, PBS.KEYS_FILE)).equals(emptyKeysBytes));

  // E4 keys 0 条 / 2 条 / 重复 request / 重复 key_id：读取、解封、吊销全部 fail-closed
  const malformedKeysSets = [
    { version: 1, data: { keys: [] } },
    { version: 1, data: { keys: [keysEntry(), keysEntry({ key_id: U(2), erasure_request_id: U(2) })] } },
    { version: 1, data: { keys: [keysEntry(), keysEntry({ key_id: U(2) })] } },
    { version: 1, data: { keys: [keysEntry(), keysEntry({ erasure_request_id: U(2) })] } },
  ];
  for (const [i, badKeys] of malformedKeysSets.entries()) {
    const c = prepareSlotA();
    writeRaw(c.dir, PBS.KEYS_FILE, badKeys);
    const snap = snapshotDir(c.dir);
    expectThrow(() => c.store.readKeys(), 'ERR_ERASURE_KEYS_MALFORMED');
    expectThrow(() => c.store.openSlot({
      slot: 'a', requestId: RID, executionVersion: 1, commitment: c.sealed.commitment,
    }), 'ERR_ERASURE_KEYS_MALFORMED');
    expectThrow(() => c.store.revokeKeyEntry(RID), 'ERR_ERASURE_KEYS_MALFORMED');
    assertDirUnchanged(c.dir, snap, 'E4 keys 坏形状[' + i + '] 读/解封/吊销零写入');
  }

  // E5 父目录 fsync：open 成功后 fsyncSync 的真实 IO 错误必须传播，不得误报 durable
  const realOpen = fs.openSync;
  const realFsync = fs.fsyncSync;
  const realClose = fs.closeSync;
  const FAKE_DIR_FD = 7777;
  const eio = new Error('EIO injected');
  eio.code = 'EIO';
  fs.openSync = (p, flags, ...rest) => (flags === 'r' ? FAKE_DIR_FD : realOpen(p, flags, ...rest));
  fs.fsyncSync = (fd) => {
    if (fd === FAKE_DIR_FD) throw eio;
    return realFsync(fd);
  };
  fs.closeSync = (fd) => {
    if (fd === FAKE_DIR_FD) return;
    return realClose(fd);
  };
  try {
    const e5 = mkTmp();
    const target = path.join(e5, 'erasure-keys.json');
    const thrown = expectThrow(() => EFS.writeFileAtomicFsync(target, '{}'), 'EIO');
    ok('E5 writeFileAtomicFsync 遇目录 fsync EIO 不返回成功', thrown.code === 'EIO');
    fs.writeFileSync(target, '{}');
    expectThrow(() => EFS.removeFileAtomic(target), 'EIO');
  } finally {
    fs.openSync = realOpen;
    fs.fsyncSync = realFsync;
    fs.closeSync = realClose;
  }
  // Windows 无法 fsync 目录（EPERM/EACCES/ENOTSUP）是唯一允许的降级：
  // 无论错误暴露在 openSync 还是 fsyncSync，rename 已落盘即成功；EIO 不在白名单
  const winCodes = ['EPERM', 'EACCES', 'ENOTSUP'];
  for (const code of winCodes) {
    for (const surface of ['open', 'fsync']) {
      const winErr = new Error(code + ' dir ' + surface);
      winErr.code = code;
      fs.openSync = (p, flags, ...rest) => {
        if (flags === 'r') {
          if (surface === 'open') throw winErr;
          return FAKE_DIR_FD;
        }
        return realOpen(p, flags, ...rest);
      };
      fs.fsyncSync = (fd) => {
        if (fd === FAKE_DIR_FD) {
          if (surface === 'fsync') throw winErr;
          return;
        }
        return realFsync(fd);
      };
      fs.closeSync = (fd) => {
        if (fd === FAKE_DIR_FD) return;
        return realClose(fd);
      };
      try {
        const d = mkTmp();
        const f = path.join(d, 'k.json');
        if (process.platform === 'win32') {
          EFS.writeFileAtomicFsync(f, '{"ok":1}');
          ok('E5 Windows 型 ' + code + '（' + surface + ' 失败）可降级且文件落盘',
            fs.readFileSync(f, 'utf8') === '{"ok":1}');
        } else {
          expectThrow(() => EFS.writeFileAtomicFsync(f, '{}'), code);
        }
      } finally {
        fs.openSync = realOpen;
        fs.fsyncSync = realFsync;
        fs.closeSync = realClose;
      }
    }
  }

  // E6 非法/缺失 createdAt 稳定拒绝，不调用时钟补值，不产生 keys 文件
  const e6 = freshStore();
  const snapE6 = snapshotDir(e6.dir);
  expectThrow(() => e6.store.registerKeyEntry({
    requestId: RID, dek: e6.store.generateDek(), createdAt: 'not-a-time',
  }), 'ERR_ERASURE_DEK_INVALID');
  expectThrow(() => e6.store.registerKeyEntry({
    requestId: RID, dek: e6.store.generateDek(),
  }), 'ERR_ERASURE_DEK_INVALID');
  assertDirUnchanged(e6.dir, snapE6, 'E6 非法/缺失 createdAt 零写入');
  ok('E6 未生成 keys 文件', !fs.existsSync(path.join(e6.dir, PBS.KEYS_FILE)));
}

/* ============================ D. 静态/范围门 ============================ */

function sectionD() {
  const erasureDir = path.join(ROOT, 'electron', 'lib', 'erasure');
  // D1 步骤 3 只允许 4 个文件（3 模块 + 共享 fs 原语）；步骤 4 起 maintenance 加入白名单，
  //    步骤 5 起 bootstrap、步骤 6 起 coordinator、步骤 7 起 plan-body-store 加入白名单；
  //    D3b-4（9f39ca6）起再加 evidence-body-store / hmac-key-store / receipt-store /
  //    copy-group-settlement 四个收口模块；D3b-5（0f68a28）起再加 erasure-runtime.cjs
  //    生产运行时接线、hardening-3（d53af5e）起再加 erasure-background.cjs 后台执行器；
  //    D3b-6-5b-2 closeout（P0）起再加 persistence-write-classifier.cjs 持久化写点分类器、
  //    hardening-2 起再加 persistence-gate.cjs 写点自声明门；
  //    W4 收口（2026-11-24）起再加 erasure-workbench-sessions.cjs 工作台会话闭包；
  //    P2-2（2026-11-25）起再加 erasure-scene-instances.cjs 长期场景实例与运行摘要闭包；
  //    P5（2026-12-02）起再加 erasure-capability-evidence.cjs 能力证据集闭包；
  //    P8（2026-12-04）起再加 erasure-scene-synthesis.cjs 跨场景汇总闭包
  //    （共二十文件，白名单逐个显式列出，不做前缀放行）
  const files = fs.readdirSync(erasureDir).sort();
  const step3Expected = ['erasure-confirmation.cjs', 'copy-group-settlement.cjs', 'erasure-background.cjs', 'erasure-bootstrap.cjs',
    'erasure-capability-evidence.cjs', 'erasure-coordinator.cjs', 'erasure-drafts.cjs', 'erasure-fs.cjs', 'erasure-journal-store.cjs',
    'erasure-maintenance.cjs', 'erasure-runtime.cjs', 'erasure-scene-instances.cjs', 'erasure-scene-synthesis.cjs', 'erasure-workbench-sessions.cjs',
    'evidence-body-store.cjs', 'hmac-key-store.cjs',
    'persistence-gate.cjs', 'persistence-write-classifier.cjs', 'plan-body-store.cjs',
    'receipt-store.cjs'].sort();
  ok('D1 erasure 目录不越界（P8 起二十文件）',
    files.join(',') === step3Expected.join(','), files.join(','));
  // D2 不引用通用 FileTransaction / main.cjs 旧草稿函数；通用事务白名单不含 erasure 文件
  const srcs = files.map((f) => fs.readFileSync(path.join(erasureDir, f), 'utf8')).join('\n');
  // 静态门只扫代码、不扫注释：剥除块注释与行注释后再匹配
  const codeOnly = srcs
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const i = line.indexOf('//');
      return i >= 0 ? line.slice(0, i) : line;
    })
    .join('\n');
  ok('D2 新模块不 require/实例化通用 FileTransaction',
    !/new FileTransaction/.test(codeOnly) && !/require\([^)]*transaction[^)]*\)/i.test(codeOnly));
  ok('D2 新模块不调用 main.cjs 旧 loadDrafts/writeDrafts', !/\b(loadDrafts|writeDrafts)\s*\(/.test(codeOnly));
  ok('D2 新模块不引用 electron app/safeStorage（由调用方注入保护器）',
    !/require\(['"]electron['"]\)/.test(codeOnly));
  const jfs = fs.readFileSync(path.join(ROOT, 'packages', 'kernel', 'src', 'storage', 'json-file-storage.ts'), 'utf8');
  ok('D2 通用 FileTransaction 白名单不含 erasure 固定根文件',
    !/erasure-journal\.json|erasure-plan-[ab]\.enc|erasure-keys\.json/.test(jfs));
  // D4 hardDelete 无可达入口（只扫代码，不扫注释）。步骤 6 coordinator 合法透传
  //    coverage.hard_delete 数据字段，因此对前六模块扫全量、对 coordinator 只扫方法/端口定义
  const stripComments = (s) => s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const i = line.indexOf('//');
      return i >= 0 ? line.slice(0, i) : line;
    })
    .join('\n');
  const ORIGINAL_SIX = ['erasure-bootstrap.cjs', 'erasure-coordinator.cjs', 'erasure-drafts.cjs',
    'erasure-fs.cjs', 'erasure-journal-store.cjs', 'erasure-maintenance.cjs'];
  const sixCode = stripComments(files
    .filter((f) => ORIGINAL_SIX.includes(f) && f !== 'erasure-coordinator.cjs')
    .map((f) => fs.readFileSync(path.join(erasureDir, f), 'utf8'))
    .join('\n'));
  ok('D4 步骤 3/4/5 六模块无 hardDelete 路径', !/hardDelete|hard_delete/.test(sixCode));
  // D3b-4（9f39ca6）新增四个收口模块：它们必须能**读** coverage.hard_delete 数据字段
  // （归档 revoke_whole、证据 DEK 吊销等分支），但不因此获得执行入口——真正的闸门在
  // kernel validateHardDeleteGroupCoverage（所需组未齐时 prepare 直接拒绝）。故本门拆两条：
  // ①原六模块仍零 hardDelete 字样；②D3b-4 四模块不得出现方法/端口定义形态。
  const d3b4Code = stripComments(['copy-group-settlement.cjs', 'evidence-body-store.cjs',
    'hmac-key-store.cjs', 'receipt-store.cjs']
    .map((f) => fs.readFileSync(path.join(erasureDir, f), 'utf8'))
    .join('\n'));
  ok('D4 D3b-4 收口模块无 hardDelete 执行入口（只读数据字段）',
    !/function\s+hardDelete|hardDelete\s*[(]|hardDelete\s*:/.test(d3b4Code));
  const coordCode = stripComments(
    fs.readFileSync(path.join(erasureDir, 'erasure-coordinator.cjs'), 'utf8'));
  // D3b-6 合法语义演进（2026-10-09，D3b-6-1 接线）：coordinator 现在会把
  // `hard_delete: true` 这个**能力位**显式传给 kernel 的 validateHardDeleteGroupCoverage。
  // 这不是"出现执行入口"，而是能力门的输入数据；但执行边界必须继续禁止：
  //  ① 不得定义/调用 hardDelete 执行方法或存储端口；
  //  ②  coordinator 只读 hard_delete 这个数据字段，不得提供 hardDelete(...) 可执行面。
  // 因此这里的正则从"任何 hardDelete 字面量"收紧为"hardDelete 作为可执行标识"
  // （函数定义/方法调用/存取属性调用），数据字段 `hard_delete:`（下划线形态）本身放行。
  ok('D4 coordinator 无 hardDelete 执行方法/端口（hard_delete 数据字段合法，D3b-6 语义演进）',
    !/function\s+hardDelete|\.\s*hardDelete\s*\(|hardDelete\s*\(/.test(coordCode));
  // 反向锁定：不得绕过能力报告直接执行 hard_delete（能力门必须被调用）
  ok('D4b coordinator 的 hard_delete 必须经过能力门（validateHardDeleteGroupCoverage）',
    /validateHardDeleteGroupCoverage/.test(coordCode)
    && /buildHardDeleteAvailableGroups\s*\(/.test(coordCode));
  // 三个新 CJS 纯 LF、无 BOM
  for (const f of files) {
    const b = fs.readFileSync(path.join(erasureDir, f));
    ok('D5 ' + f + ' 纯 LF 无 BOM',
      !b.toString('utf8').includes('\r\n') && b[0] !== 0xef && b[1] !== 0xbb);
  }
  // 本 verify 自身纯 LF
  const self = fs.readFileSync(__filename);
  ok('D5 verify 脚本纯 LF', !self.toString('utf8').includes('\r\n'));
  // erasureError 工具 sanity
  const e = EFS.erasureError('X_CODE', 'm');
  ok('D6 erasureError 带 code', e.code === 'X_CODE' && e.message === 'm');
}

try {
  sectionA();
  sectionB();
  sectionC();
  sectionE();
  sectionD();
  console.log(`\nALL PASS: ${pass} checks (D3b-2 step3 plan-body/journal/drafts primitives)`);
} catch (e) {
  console.error('\n[FAIL]', e.stack || e.message);
  process.exit(1);
}
